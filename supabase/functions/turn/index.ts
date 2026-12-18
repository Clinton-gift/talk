// Gives a logged-in phone short-lived relay (TURN) details, so voice in games and calls
// can connect even when both phones are on mobile networks that block direct connections.
// Uses a Cloudflare TURN key (CF_TURN_KEY_ID + CF_TURN_API_TOKEN) or a Metered link
// (METERED_TURN_URL). With neither set it returns an empty list and the app uses STUN only.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
function out(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const id = Deno.env.get("CF_TURN_KEY_ID"), tok = Deno.env.get("CF_TURN_API_TOKEN");
    if (id && tok) {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(id)}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: 43200 }),
      });
      if (r.ok) {
        const j = await r.json();
        const list = Array.isArray(j.iceServers) ? j.iceServers : j.iceServers ? [j.iceServers] : [];
        return out({ iceServers: list, ttl: 43200, from: "cloudflare" });
      }
      return out({ iceServers: [], error: "relay_unavailable" });
    }
    const m = Deno.env.get("METERED_TURN_URL");
    if (m) {
      const r = await fetch(m);
      if (r.ok) {
        const j = await r.json();
        return out({ iceServers: Array.isArray(j) ? j : (j.iceServers || []), ttl: 3600, from: "metered" });
      }
      return out({ iceServers: [], error: "relay_unavailable" });
    }
    return out({ iceServers: [], error: "not_set_up" });
  } catch (_e) {
    return out({ iceServers: [], error: "relay_unavailable" });
  }
});
