// Connect a TikTok account.
// POST {action:"start", team_code} -> {url} to send the person to TikTok's login.
// POST {action:"callback", code, state} -> saves the account and pulls its videos.
import { admin, authorizeUrl, cors, exchangeCode, json, saveTokens, syncTikTokAccount, userInfo } from "./tiktok.ts";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const db = admin();
  try {
    if (body.action === "start") {
      const code = String(body.team_code ?? "").trim().toUpperCase();
      const { data: s } = await db.from("tally_settings").select("team_code").eq("id", 1).single();
      if (!s || !code || code !== s.team_code) return json({ error: "That setup code doesn't match." }, 403);
      await db.from("oauth_states").delete().lt("created_at", new Date(Date.now() - 3600e3).toISOString());
      const state = crypto.randomUUID().replaceAll("-", "");
      const { error } = await db.from("oauth_states").insert({ state, platform: "tiktok" });
      if (error) throw error;
      return json({ url: authorizeUrl(state) });
    }

    if (body.action === "callback") {
      const state = String(body.state ?? "");
      const code = String(body.code ?? "");
      if (!state || !code) return json({ error: "TikTok didn't send a login code. Start again." }, 400);
      const { data: st } = await db.from("oauth_states").delete().eq("state", state).select().maybeSingle();
      if (!st || Date.now() - new Date(st.created_at).getTime() > 15 * 60e3) {
        return json({ error: "This login link expired. Start again." }, 400);
      }
      const tokens = await exchangeCode(code);
      let name: string | undefined;
      try { name = (await userInfo(tokens.access_token)).display_name; } catch { /* the name is optional */ }
      const acc = await saveTokens(db, tokens, name);
      let videos = 0;
      let syncError: string | null = null;
      try {
        videos = await syncTikTokAccount(db, acc);
        await db.rpc("tally_match_social_posts");
      } catch (e) {
        syncError = e instanceof Error ? e.message : String(e);
      }
      return json({ ok: true, account: acc.display_name || name || "TikTok account", videos, sync_error: syncError });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
