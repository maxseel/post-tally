// Pull the latest numbers for every connected account.
// Called by the scheduled job (x-sync-key header) or by the app with the team code.
import { admin, cors, json, syncAll } from "./tiktok.ts";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* empty body is fine */ }
  const db = admin();
  const { data: s } = await db.from("tally_settings").select("team_code,sync_key").eq("id", 1).single();
  const key = req.headers.get("x-sync-key");
  const byKey = !!(s && key && key === s.sync_key);
  const byCode = !!(s && body.team_code && String(body.team_code).trim().toUpperCase() === s.team_code);
  if (!byKey && !byCode) return json({ error: "Not allowed" }, 403);
  try {
    return json(await syncAll(db));
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
