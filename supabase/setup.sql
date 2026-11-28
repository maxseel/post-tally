-- Post Tally: database setup
-- Run once in Supabase (SQL Editor > New query > paste > Run). Safe to run again.
--
-- How access works: the app never touches the tables directly. It calls the
-- tally_* functions below, and every one of them checks the team code first.
-- The public key in the app is useless without the team code.

-- ---------------------------------------------------------------- tables

create table if not exists public.tally_settings (
  id int primary key default 1 check (id = 1),
  team_code text not null
);

create table if not exists public.tally_members (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 40),
  goal_instagram int not null default 1 check (goal_instagram between 0 and 500),  -- posts per day
  goal_tiktok int not null default 1 check (goal_tiktok between 0 and 500),        -- posts per day
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.tally_posts (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references public.tally_members(id) on delete cascade,
  platform text not null check (platform in ('instagram', 'tiktok')),
  posted_at timestamptz not null default now(),
  -- Filled in later by the automatic Instagram / TikTok sync (step 2)
  external_id text,
  views bigint,
  likes bigint,
  comments bigint,
  shares bigint,
  saves bigint,
  engagement_updated_at timestamptz
);

create index if not exists tally_posts_posted_at_idx on public.tally_posts (posted_at desc);
create index if not exists tally_posts_member_idx on public.tally_posts (member_id);

-- Lock the tables. Row level security with no policies = no direct access.
alter table public.tally_settings enable row level security;
alter table public.tally_members enable row level security;
alter table public.tally_posts enable row level security;
revoke all on public.tally_settings, public.tally_members, public.tally_posts from anon, authenticated;

-- ---------------------------------------------------------------- functions

create or replace function public.tally_check(p_code text)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if p_code is null or not exists (
    select 1 from tally_settings where id = 1 and team_code = upper(btrim(p_code))
  ) then
    raise exception 'Wrong team code';
  end if;
end $$;

-- Everything the app needs in one call: people + their goals, and posts since p_since.
create or replace function public.tally_load(p_code text, p_since timestamptz)
returns json
language plpgsql security definer set search_path = public
as $$
begin
  perform tally_check(p_code);
  return json_build_object(
    'members', coalesce((
      select json_agg(m order by m.sort_order, m.created_at)
      from (select id, name, goal_instagram, goal_tiktok, sort_order, created_at from tally_members) m
    ), '[]'::json),
    'posts', coalesce((
      select json_agg(p order by p.posted_at)
      from (
        select id, member_id, platform, posted_at, views, likes, comments, shares, saves
        from tally_posts
        where posted_at >= greatest(p_since, now() - interval '62 days')
      ) p
    ), '[]'::json)
  );
end $$;

-- The one-tap action.
create or replace function public.tally_log_post(p_code text, p_member uuid, p_platform text)
returns json
language plpgsql security definer set search_path = public
as $$
declare r tally_posts;
begin
  perform tally_check(p_code);
  insert into tally_posts (member_id, platform) values (p_member, p_platform) returning * into r;
  return json_build_object('id', r.id, 'member_id', r.member_id, 'platform', r.platform, 'posted_at', r.posted_at);
end $$;

create or replace function public.tally_delete_post(p_code text, p_post uuid)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  perform tally_check(p_code);
  delete from tally_posts where id = p_post;
end $$;

create or replace function public.tally_save_member(
  p_code text, p_member uuid, p_name text, p_goal_instagram int, p_goal_tiktok int
)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  perform tally_check(p_code);
  update tally_members
     set name = coalesce(nullif(left(btrim(p_name), 40), ''), name),
         goal_instagram = p_goal_instagram,
         goal_tiktok = p_goal_tiktok
   where id = p_member;
end $$;

create or replace function public.tally_add_member(
  p_code text, p_name text, p_goal_instagram int, p_goal_tiktok int
)
returns json
language plpgsql security definer set search_path = public
as $$
declare r tally_members;
begin
  perform tally_check(p_code);
  insert into tally_members (name, goal_instagram, goal_tiktok, sort_order)
  values (
    left(btrim(p_name), 40), p_goal_instagram, p_goal_tiktok,
    (select coalesce(max(sort_order), 0) + 1 from tally_members)
  )
  returning * into r;
  return json_build_object('id', r.id, 'name', r.name, 'goal_instagram', r.goal_instagram,
                           'goal_tiktok', r.goal_tiktok, 'sort_order', r.sort_order, 'created_at', r.created_at);
end $$;

revoke execute on function public.tally_check(text) from public, anon, authenticated;
grant execute on function public.tally_load(text, timestamptz) to anon, authenticated;
grant execute on function public.tally_log_post(text, uuid, text) to anon, authenticated;
grant execute on function public.tally_delete_post(text, uuid) to anon, authenticated;
grant execute on function public.tally_save_member(text, uuid, text, int, int) to anon, authenticated;
grant execute on function public.tally_add_member(text, text, int, int) to anon, authenticated;

-- ---------------------------------------------------------------- starting data

insert into public.tally_settings (id, team_code) values (1, 'PUT-YOUR-TEAM-CODE-HERE')
on conflict (id) do nothing;

-- Daily goals are per platform. Weekly goal = daily x 7 (worked out in the app).
insert into public.tally_members (name, goal_instagram, goal_tiktok, sort_order)
select * from (values ('Maxim', 15, 15, 0), ('Jaden', 3, 3, 1)) v(name, gi, gt, so)
where not exists (select 1 from public.tally_members);

notify pgrst, 'reload schema';
