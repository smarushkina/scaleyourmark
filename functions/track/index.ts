/* Брояч на посещенията на scaleyourmark.com — без бисквитки.

   Браузърът изпраща само адреса на страницата, езика, вида устройство и
   източника (utm/препращащ сайт), които страницата вече държи в паметта си.
   Тук се добавят IP адресът и браузърът, но не се записват: базата прави
   от тях еднопосочен хеш с дневна сол (app.track_visit) и пази само хеша.
   Роботите не се броят. Ако браузърът изпраща Global Privacy Control или
   Do Not Track, страницата изобщо не вика функцията.                     */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const ALLOWED = ["https://scaleyourmark.com", "https://www.scaleyourmark.com"];
const BOT = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|facebookexternalhit|linkedinbot|whatsapp|curl|wget|python|go-http|java\//i;

function cors(origin: string | null) {
  const o = origin && ALLOWED.includes(origin) ? origin : ALLOWED[0];
  return {
    "Access-Control-Allow-Origin": o,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
const s = (v: unknown, n: number) => {
  const t = String(v ?? "").trim();
  return t ? t.slice(0, n) : null;
};

Deno.serve(async (req) => {
  const H = cors(req.headers.get("origin"));
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  if (req.method !== "POST") return new Response(null, { status: 405, headers: H });

  const origin = req.headers.get("origin");
  const ua = req.headers.get("user-agent") ?? "";
  if (!origin || !ALLOWED.includes(origin) || BOT.test(ua)) return new Response(null, { status: 204, headers: H });

  let b: Record<string, unknown> = {};
  try { b = JSON.parse(await req.text() || "{}"); } catch { /* празно тяло */ }
  const path = s(b.path, 200);
  if (!path || !path.startsWith("/")) return new Response(null, { status: 204, headers: H });

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || req.headers.get("x-real-ip") || "";

  await fetch(`${SUPABASE_URL}/rest/v1/rpc/track_visit`, {
    method: "POST",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      "Content-Profile": "app",
    },
    body: JSON.stringify({
      p_ip: ip, p_ua: ua, p_path: path,
      p_lang: s(b.lang, 5), p_device: /mobi|android|iphone|ipad/i.test(ua) ? "mobile" : "desktop",
      p_source: s(b.source, 60), p_medium: s(b.medium, 60),
      p_campaign: s(b.campaign, 120), p_referrer: s(b.referrer, 120),
    }),
  }).catch(() => {});

  return new Response(null, { status: 204, headers: H });
});
