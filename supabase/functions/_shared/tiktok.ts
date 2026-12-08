// Shared TikTok helpers: token exchange/refresh and pulling video stats into Supabase.
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2.45.4";

export const REDIRECT_URI = "https://maxseel.github.io/post-tally/connect.html";
export const TIKTOK_SCOPES = "user.info.basic,video.list";
const API = "https://open.tiktokapis.com";
const SYNC_DAYS = 60; // how far back to keep numbers fresh

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-sync-key, apikey, authorization",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

export function admin(): SupabaseClient {
  const url = Deno.env.get("SUPABASE_URL")!;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SECRET_KEY")!;
  return createClient(url, key, { auth: { persistSession: false } });
}

function clientCreds() {
  const key = Deno.env.get("TIKTOK_CLIENT_KEY");
  const secret = Deno.env.get("TIKTOK_CLIENT_SECRET");
  if (!key || !secret) throw new Error("TikTok client key/secret are not set yet");
  return { key, secret };
}

export function authorizeUrl(state: string) {
  const { key } = clientCreds();
  const p = new URLSearchParams({
    client_key: key, scope: TIKTOK_SCOPES, response_type: "code", redirect_uri: REDIRECT_URI, state,
    disable_auto_auth: "1", // always show TikTok's screen, so a second account can be chosen
  });
  return `https://www.tiktok.com/v2/auth/authorize/?${p}`;
}

async function tokenRequest(params: Record<string, string>) {
  const { key, secret } = clientCreds();
  const res = await fetch(`${API}/v2/oauth/token/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cache-Control": "no-cache" },
    body: new URLSearchParams({ client_key: key, client_secret: secret, ...params }),
  });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(`TikTok token error: ${data.error_description || data.error || res.status}`);
  return data as {
    access_token: string; expires_in: number; open_id: string;
    refresh_token: string; refresh_expires_in: number; scope: string;
  };
}

export const exchangeCode = (code: string) =>
  tokenRequest({ code, grant_type: "authorization_code", redirect_uri: REDIRECT_URI });

const expiry = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

export async function userInfo(accessToken: string) {
  const res = await fetch(`${API}/v2/user/info/?fields=open_id,display_name,avatar_url`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await res.json();
  if (data?.error?.code && data.error.code !== "ok") throw new Error(`TikTok user info error: ${data.error.message || data.error.code}`);
  return data.data.user as { open_id: string; display_name: string };
}

export async function saveTokens(db: SupabaseClient, t: Awaited<ReturnType<typeof tokenRequest>>, displayName?: string) {
  const row: Record<string, unknown> = {
    platform: "tiktok",
    external_user_id: t.open_id,
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    access_expires_at: expiry(t.expires_in),
    refresh_expires_at: expiry(t.refresh_expires_in),
    scopes: t.scope,
    updated_at: new Date().toISOString(),
    last_error: null,
  };
  if (displayName) row.display_name = displayName;
  const { data, error } = await db.from("social_accounts")
    .upsert(row, { onConflict: "platform,external_user_id" }).select().single();
  if (error) throw error;
  return data;
}

type Account = { id: string; access_token: string; refresh_token: string; access_expires_at: string; display_name: string | null };

async function freshToken(db: SupabaseClient, acc: Account) {
  if (acc.access_expires_at && new Date(acc.access_expires_at).getTime() - Date.now() > 60 * 60 * 1000) return acc.access_token;
  const t = await tokenRequest({ grant_type: "refresh_token", refresh_token: acc.refresh_token });
  await saveTokens(db, t);
  return t.access_token;
}

type Video = {
  id: string; create_time: number; title?: string; video_description?: string; duration?: number; share_url?: string;
  view_count?: number; like_count?: number; comment_count?: number; share_count?: number;
};

export async function syncTikTokAccount(db: SupabaseClient, acc: Account) {
  const token = await freshToken(db, acc);
  const fields = "id,create_time,title,video_description,duration,share_url,view_count,like_count,comment_count,share_count";
  const cutoff = Math.floor(Date.now() / 1000) - SYNC_DAYS * 86400;
  const videos: Video[] = [];
  let cursor: number | undefined;
  for (let page = 0; page < 40; page++) {
    const res = await fetch(`${API}/v2/video/list/?fields=${fields}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(cursor ? { max_count: 20, cursor } : { max_count: 20 }),
    });
    const data = await res.json();
    if (data?.error?.code && data.error.code !== "ok") throw new Error(`TikTok video list error: ${data.error.message || data.error.code}`);
    const batch: Video[] = data?.data?.videos ?? [];
    videos.push(...batch);
    const oldest = batch.length ? Math.min(...batch.map((v) => v.create_time)) : 0;
    if (!data?.data?.has_more || !batch.length || oldest < cutoff) break;
    cursor = data.data.cursor;
  }

  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const recent = videos.filter((v) => v.create_time >= cutoff);
  if (recent.length) {
    const rows = recent.map((v) => ({
      account_id: acc.id,
      platform: "tiktok",
      external_id: String(v.id),
      posted_at: new Date(v.create_time * 1000).toISOString(),
      title: v.title ?? null,
      description: v.video_description ?? null,
      share_url: v.share_url ?? null,
      duration_seconds: v.duration ?? null,
      views: v.view_count ?? null,
      likes: v.like_count ?? null,
      comments: v.comment_count ?? null,
      shares: v.share_count ?? null,
      updated_at: now,
    }));
    const { data: saved, error } = await db.from("social_posts")
      .upsert(rows, { onConflict: "platform,external_id" }).select("id,views,likes,comments,shares");
    if (error) throw error;
    const hist = (saved ?? []).map((s) => ({
      post_id: s.id, captured_on: today, views: s.views, likes: s.likes, comments: s.comments, shares: s.shares,
    }));
    if (hist.length) {
      const { error: hErr } = await db.from("social_post_history").upsert(hist, { onConflict: "post_id,captured_on" });
      if (hErr) throw hErr;
    }
  }
  await db.from("social_accounts").update({ last_synced_at: now, last_error: null }).eq("id", acc.id);
  return recent.length;
}

export async function syncAll(db: SupabaseClient) {
  const { data: accounts, error } = await db.from("social_accounts").select("*").eq("platform", "tiktok");
  if (error) throw error;
  const results: Record<string, unknown>[] = [];
  for (const acc of accounts ?? []) {
    try {
      const n = await syncTikTokAccount(db, acc);
      results.push({ account: acc.display_name, videos: n });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await db.from("social_accounts").update({ last_error: msg }).eq("id", acc.id);
      results.push({ account: acc.display_name, error: msg });
    }
  }
  const { data: matched } = await db.rpc("tally_match_social_posts");
  return { results, matched };
}
