/* Съобщение от клиент по конкретна преписка (Профил → „Изпрати съобщение“).

   {matter_id, message, lang}

   Функцията сама проверява кой вика: жетонът се сверява през /auth/v1/user,
   а преписката трябва да е негова. Името, имейлът, номерът и марката се четат
   от базата, не от заявката. Съобщението се записва в app.matter_messages,
   отива на пощата на кантората, а клиентът получава копие.

   Записаното съобщение не е загубено, дори писмото да не тръгне: вижда се в
   „Панел“ с бележка. Затова тогава връщаме ok, иначе клиентът би го пратил
   повторно.                                                               */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY     = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const RESEND_KEY   = Deno.env.get("RESEND_API_KEY")!;
const OFFICE       = "office@scaleyourmark.com";
const FROM         = `ScaleYourMark <${OFFICE}>`;
const MAX_PER_10_MIN = 5;

const ALLOWED = ["https://scaleyourmark.com", "https://www.scaleyourmark.com"];
function cors(origin: string | null) {
  const o = origin && ALLOWED.includes(origin) ? origin : ALLOWED[0];
  return {
    "Access-Control-Allow-Origin": o,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

const esc = (s: string) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const clean = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const EMAIL = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;

function db(path: string, init: RequestInit = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      "Accept-Profile": "app",
      "Content-Profile": "app",
      ...(init.headers ?? {}),
    },
  });
}
async function rows(path: string) {
  const r = await db(path);
  if (!r.ok) throw new Error(`db ${r.status}`);
  return await r.json();
}

async function caller(req: Request) {
  const auth = req.headers.get("authorization") || "";
  if (!/^Bearer\s+\S+/i.test(auth)) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: auth, apikey: ANON_KEY || SERVICE_KEY },
  });
  if (!r.ok) return null;
  try {
    const u = await r.json();
    return u && u.id ? { id: u.id as string, email: String(u.email || "").toLowerCase() } : null;
  } catch { return null; }
}

async function sendMail(to: string, replyTo: string, subject: string, html: string, text: string) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: FROM, to: [to], reply_to: replyTo, subject, html, text }),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
  const out = await res.json().catch(() => ({}));
  return (out as { id?: string }).id ?? null;
}

const shell = (title: string, lines: string[], message: string, foot: string) =>
  `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#0A1730;line-height:1.5">
  <h2 style="font-size:17px;margin:0 0 14px">${esc(title)}</h2>
  ${lines.map((l) => `<p style="margin:0 0 6px">${esc(l)}</p>`).join("\n  ")}
  <div style="white-space:pre-wrap;border-left:3px solid #BE9666;padding-left:14px;margin-top:14px;color:#2C3C59">${esc(message)}</div>
  <p style="margin-top:20px;font-size:12px;color:#6A6155">${esc(foot)}</p>
</div>`;

Deno.serve(async (req) => {
  const H = cors(req.headers.get("origin"));
  const json = (b: unknown, s = 200) =>
    new Response(JSON.stringify(b), { status: s, headers: { ...H, "Content-Type": "application/json" } });

  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const me = await caller(req);
  if (!me) return json({ error: "auth" }, 401);

  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  if (!b || typeof b !== "object") return json({ error: "bad_json" }, 400);

  const matterId = String(b.matter_id ?? "");
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(matterId)) return json({ error: "matter" }, 422);
  const message = String(b.message ?? "").trim().slice(0, 5000);
  if (message.length < 5) return json({ error: "message" }, 422);
  const bg = b.lang !== "en";

  try {
    const matter = (await rows(`matters?select=id,ref,mark_text,user_id&id=eq.${matterId}&limit=1`))[0];
    if (!matter || matter.user_id !== me.id) return json({ error: "matter" }, 404);

    const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const recent = await rows(
      `matter_messages?select=id&sender_id=eq.${me.id}&created_at=gte.${encodeURIComponent(since)}&limit=${MAX_PER_10_MIN}`,
    );
    if (recent.length >= MAX_PER_10_MIN) return json({ error: "too_many" }, 429);

    const ins = await db("matter_messages", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ matter_id: matterId, sender_id: me.id, body: message }),
    });
    if (!ins.ok) throw new Error(`insert ${ins.status} ${(await ins.text().catch(() => "")).slice(0, 200)}`);
    const row = (await ins.json())[0];

    /* Оттук нататък съобщението е записано; грешка в пощата не го отменя. */
    let name = me.email, to = OFFICE;
    try {
      const p = (await rows(`profiles?select=full_name&id=eq.${me.id}&limit=1`))[0];
      name = clean(p?.full_name, 120) || me.email;
      const v = (await rows("notification_settings?select=practice_email&limit=1"))[0]?.practice_email;
      if (typeof v === "string" && EMAIL.test(v)) to = v;
    } catch { /* остават стойностите по подразбиране */ }

    const mark = clean(matter.mark_text, 80);
    const label = `${matter.ref}${mark ? ` — ${mark}` : ""}`;

    let status = "sent", providerId: string | null = null, mailError: string | null = null;
    try {
      const title = `Съобщение по преписка ${label}`;
      const lines = [`Клиент: ${name}`, `Имейл: ${me.email}`];
      const foot = "scaleyourmark.com · от профила на клиента. „Отговори“ пише направо на него. Съобщението стои и в досието на преписката.";
      providerId = await sendMail(to, me.email, title, shell(title, lines, message, foot),
        `${title}\n\n${lines.join("\n")}\n\n${message}\n\n— ${foot}`);
    } catch (e) {
      status = "failed";
      mailError = String((e as Error)?.message ?? e).slice(0, 300);
      console.error("practice mail", mailError);
    }

    /* Копието до клиента е удобство; неуспехът му само се отбелязва. */
    let copy = false;
    try {
      const title = bg ? `Получихме съобщението Ви по преписка ${label}` : `We have received your message on matter ${label}`;
      const line = bg ? "Отговаряме в рамките на един работен ден. Ето копие от съобщението Ви:"
                      : "We respond within one working day. Here is a copy of your message:";
      const foot = bg ? "ScaleYourMark · За допълнение отговорете на това писмо или пишете от профила си."
                      : "ScaleYourMark · To add something, reply to this email or write from your account.";
      await sendMail(me.email, to, title, shell(title, [line], message, foot), `${title}\n\n${line}\n\n${message}\n\n— ${foot}`);
      copy = true;
    } catch (e) { console.error("client copy", String((e as Error)?.message ?? e).slice(0, 300)); }

    try {
      await db(`matter_messages?id=eq.${row.id}`, {
        method: "PATCH",
        body: JSON.stringify({ mail_status: status, provider_id: providerId, mail_error: mailError }),
      });
    } catch { /* съобщението е записано; статусът е второстепенен */ }

    return json({ ok: true, copy });
  } catch (e) {
    console.error("matter-message", String((e as Error)?.message ?? e));
    return json({ error: "server" }, 500);
  }
});
