/* Панел → Потребители: редактиране, изтриване, закриване, предизвестие.

   {action:'update', user, patch} · {action:'remove', user, basis}
   {action:'reopen', user}        · {action:'notice', user}

   Правата и правилата са в базата (db/022): функцията вика RPC с жетона на
   влезлия, затова app.is_lawyer() решава, не този код. Тук остават писмата и
   файловете, които се заличават през Storage API.                           */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY     = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const RESEND_KEY   = Deno.env.get("RESEND_API_KEY")!;
const OFFICE       = "office@scaleyourmark.com";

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

class RpcError extends Error {}
async function rpc(auth: string, fn: string, args: unknown) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: ANON_KEY || SERVICE_KEY, Authorization: auth, "Content-Type": "application/json", "Content-Profile": "app" },
    body: JSON.stringify(args),
  });
  const t = await r.text();
  if (!r.ok) {
    let m = `rpc ${r.status}`;
    try { m = JSON.parse(t).message || m; } catch { /* остава кодът */ }
    throw new RpcError(m);
  }
  return t ? JSON.parse(t) : null;
}

async function mail(to: string, subject: string, lines: string[]) {
  const foot = `ScaleYourMark · ${OFFICE}`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#0A1730;line-height:1.55">
${lines.map((l) => `<p style="margin:0 0 12px">${esc(l)}</p>`).join("\n")}
<p style="margin-top:20px;font-size:12px;color:#6A6155">${esc(foot)}</p></div>`;
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: `ScaleYourMark <${OFFICE}>`, to: [to], reply_to: OFFICE, subject, html, text: `${lines.join("\n\n")}\n\n— ${foot}` }),
  });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
}
async function tryMail(to: string, subject: string, lines: string[]) {
  try { await mail(to, subject, lines); return true; } catch (e) { console.error("mail", String((e as Error)?.message ?? e)); return false; }
}

/* Заличава чакащите файлове, вкл. останали от предишен неуспешен опит. */
async function sweepFiles() {
  const H = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" };
  const P = { ...H, "Accept-Profile": "app", "Content-Profile": "app" };
  const r = await fetch(`${SUPABASE_URL}/rest/v1/erase_files?select=bucket,name&limit=1000`, { headers: P });
  if (!r.ok) throw new Error(`files ${r.status}`);
  const list = await r.json() as { bucket: string; name: string }[];
  let left = 0;
  for (const bucket of new Set(list.map((x) => x.bucket))) {
    const names = list.filter((x) => x.bucket === bucket).map((x) => x.name);
    for (let i = 0; i < names.length; i += 100) {
      const part = names.slice(i, i + 100);
      const d = await fetch(`${SUPABASE_URL}/storage/v1/object/${bucket}`, { method: "DELETE", headers: H, body: JSON.stringify({ prefixes: part }) });
      if (!d.ok) { console.error("storage", bucket, d.status); left += part.length; continue; }
      for (const name of part) {
        const q = await fetch(`${SUPABASE_URL}/rest/v1/erase_files?bucket=eq.${encodeURIComponent(bucket)}&name=eq.${encodeURIComponent(name)}`, { method: "DELETE", headers: P });
        await q.body?.cancel();
        if (!q.ok) left++;
      }
    }
  }
  return left;
}

Deno.serve(async (req) => {
  const H = cors(req.headers.get("origin"));
  const json = (b: unknown, s = 200) =>
    new Response(JSON.stringify(b), { status: s, headers: { ...H, "Content-Type": "application/json" } });
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const auth = req.headers.get("authorization") || "";
  if (!/^Bearer\s+\S+/i.test(auth)) return json({ error: "auth" }, 401);
  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const user = String(b?.user ?? "");
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(user)) return json({ error: "not_found" }, 422);

  try {
    if (b.action === "update") {
      const r = await rpc(auth, "admin_update_user", { p_user: user, p: b.patch ?? {} });
      let mailed = true;
      if ((r.changed as string[]).includes("email")) {
        const bg = r.locale !== "en";
        const subj = bg ? "Имейлът на профила Ви е сменен" : "The email of your account has been changed";
        const a = await tryMail(r.new_email, subj, bg
          ? ["Здравейте,", "По Ваше искане сменихме имейла на профила Ви в ScaleYourMark. От сега нататък влизате с този адрес и на него получавате писмата по заявките си. Паролата остава същата.", "Ако не сте искали тази промяна, отговорете на това писмо."]
          : ["Hello,", "At your request we have changed the email of your ScaleYourMark account. From now on you sign in with this address and receive emails about your applications here. Your password stays the same.", "If you did not ask for this change, please reply to this email."]);
        const c = await tryMail(r.old_email, subj, bg
          ? ["Здравейте,", "По искане на клиента имейлът на профила Ви в ScaleYourMark е сменен и този адрес вече не се използва за вход.", "Ако не сте искали тази промяна, отговорете веднага на това писмо."]
          : ["Hello,", "At the client's request the email of your ScaleYourMark account has been changed and this address can no longer be used to sign in.", "If you did not ask for this change, please reply to this email immediately."]);
        mailed = a && c;
      }
      return json({ ok: true, changed: r.changed, mailed });
    }

    if (b.action === "remove") {
      const r = await rpc(auth, "admin_remove_user", { p_user: user, p_basis: b.basis ?? null });
      let files = 0;
      try { files = await sweepFiles(); } catch (e) { console.error("sweep", String((e as Error)?.message ?? e)); files = -1; }
      let mailed: boolean | null = null;
      if (b.basis === "request") {
        const bg = r.locale !== "en", refs = (r.kept as string[]).join(", ");
        mailed = r.outcome === "deleted"
          ? await tryMail(r.email, bg ? "Профилът Ви в ScaleYourMark е изтрит" : "Your ScaleYourMark account has been deleted", bg
            ? ["Здравейте,", "По Ваше искане изтрихме профила Ви в ScaleYourMark заедно с незавършените заявки и файловете към тях. Записите за опити за плащане, ако има такива, се пазят в сроковете по закон и не съдържат данни на банковата Ви карта освен скрития ѝ номер."]
            : ["Hello,", "At your request we have deleted your ScaleYourMark account together with the unfinished applications and their files. Records of payment attempts, if any, are kept for the periods required by law and contain no card data other than the masked card number."])
          : await tryMail(r.email, bg ? "Профилът Ви в ScaleYourMark е закрит" : "Your ScaleYourMark account has been closed", bg
            ? ["Здравейте,", "По Ваше искане закрихме профила Ви в ScaleYourMark. Входът е спрян, а незавършените заявки без плащане са изтрити.",
               `Данните по следните заявки остават при нас: ${refs}. Пазим ги, защото са необходими за изпълнение на законови задължения и за защита при правни претенции (чл. 17, § 3 от Регламент (ЕС) 2016/679), в сроковете по т. 11 от Политиката за защита на личните данни. Писмата по тези заявки ще продължат да идват на този адрес.`,
               "Ако не сте съгласни, можете да ни пишете, да подадете жалба до Комисията за защита на личните данни (www.cpdp.bg) или да потърсите съдебна защита."]
            : ["Hello,", "At your request we have closed your ScaleYourMark account. Sign-in is disabled and unfinished applications without a payment have been deleted.",
               `We retain the data for the following applications: ${refs}. It is needed to comply with legal obligations and for the defence of legal claims (Art. 17(3) of Regulation (EU) 2016/679), for the periods set out in section 11 of our Privacy Policy. Emails about these applications will continue to arrive at this address.`,
               "If you disagree, you can write to us, lodge a complaint with the Commission for Personal Data Protection (www.cpdp.bg) or seek a judicial remedy."]);
      }
      return json({ ok: true, outcome: r.outcome, drafts: r.drafts, kept: r.kept, files, mailed });
    }

    if (b.action === "reopen") {
      await rpc(auth, "admin_reopen_user", { p_user: user });
      return json({ ok: true });
    }

    if (b.action === "notice") {
      const r = await rpc(auth, "admin_idle_notice", { p_user: user });
      const bg = r.locale !== "en";
      const list = (r.drafts as { ref: string; mark: string | null }[]).map((d) => d.ref + (d.mark ? ` (${d.mark})` : "")).join(", ");
      /* Записва се само изпратено предизвестие; иначе срокът не тече. */
      try {
        await mail(r.email, bg ? "Незавършената Ви заявка ще бъде изтрита" : "Your unfinished application will be deleted", bg
          ? ["Здравейте,", `В профила Ви в ScaleYourMark има незавършена заявка без активност повече от един месец: ${list}.`,
             `Ако желаете да я запазите, влезте на https://scaleyourmark.com/profil/ и я продължете до ${r.until} г. След тази дата можем да я изтрием заедно с файловете към нея съгласно т. 4.4 от Общите условия.`, "Профилът Ви остава активен."]
          : ["Hello,", `Your ScaleYourMark account has an unfinished application with no activity for more than one month: ${list}.`,
             `If you wish to keep it, sign in at https://scaleyourmark.com/en/account/ and continue it by ${r.until}. After that date we may delete it together with its files under section 4.4 of the Terms and Conditions.`, "Your account remains active."]);
      } catch (e) { console.error("notice", String((e as Error)?.message ?? e)); return json({ error: "mail" }, 502); }
      await rpc(auth, "admin_idle_notice", { p_user: user, p_sent: (r.drafts as { id: string }[]).map((d) => d.id) });
      return json({ ok: true, until: r.until });
    }
    return json({ error: "action" }, 422);
  } catch (e) {
    const m = String((e as Error)?.message ?? e);
    if (e instanceof RpcError) return json({ error: m }, /forbidden|JWT/i.test(m) ? 403 : 422);
    console.error("admin-user", m);
    return json({ error: "server" }, 500);
  }
});
