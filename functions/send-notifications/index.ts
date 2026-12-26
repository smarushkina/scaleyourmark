// ============================================================================
// ScaleYourMark · Edge Function „send-notifications"
//
// Изпразва опашката app.notifications: взема партида редове, прави временни
// връзки към документите, съставя писмото и го праща през Resend.
//
// Функцията не се вика от браузър — само от графика, с ключ на проекта или
// с CRON_KEY. Ключът service_role стои в средата на функцията и не напуска
// сървъра.
// ============================================================================

import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const RESEND_KEY   = Deno.env.get('RESEND_API_KEY')!;
const CRON_KEY     = Deno.env.get('CRON_KEY');   // по избор
const BATCH        = Number(Deno.env.get('BATCH_SIZE') ?? '20');

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

type Notification = {
  id: number;
  kind: 'user_registered' | 'matter_submitted' | 'matter_returned' | 'matter_filed' | 'matter_draft';
  recipient: string;
  subject: string;
  payload: Record<string, unknown>;
  matter_id: string | null;
  attempts: number;
};

type Settings = {
  from_email: string; from_name: string; reply_to: string | null;
  signed_url_ttl: number;
};

// --- дребни помощници -------------------------------------------------------
const esc = (v: unknown) =>
  String(v ?? '—').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

const KB = (n: unknown) => typeof n === 'number' ? `${Math.round(n / 1024)} kB` : '—';

const ROUTE: Record<string, string> = {
  bg_nat: 'Национална марка (България)',
  eutm:   'Марка на Европейския съюз',
  madrid: 'Международна регистрация (Мадрид)',
};
const KIND: Record<string, string> = {
  word: 'словна', figurative: 'фигуративна', combined: 'комбинирана', other: 'друга',
};
const DOC: Record<string, string> = {
  mark_image: 'Изображение на марката',
  power_of_attorney: 'Подписано пълномощно',
  poa_validation_report: 'Доклад за валидиране на подписа',
  id_document: 'Документ за самоличност',
  priority_document: 'Документ за приоритет',
  invoice: 'Фактура',
  other: 'Друг документ',
};

const row = (label: string, value: string) =>
  `<tr><td style="padding:7px 14px 7px 0;color:#6A6155;font:13px system-ui;vertical-align:top;white-space:nowrap">${esc(label)}</td>
       <td style="padding:7px 0;color:#0A1730;font:14px system-ui">${value}</td></tr>`;

const shell = (title: string, inner: string) => `
<div style="background:#F2ECE2;padding:24px">
 <div style="max-width:640px;margin:0 auto;background:#FCFAF6;border:1px solid #DFD5C4;border-radius:14px;overflow:hidden">
  <div style="background:#0A1730;padding:16px 22px">
   <div style="color:#BE9666;font:600 11px/1 system-ui;letter-spacing:.14em;text-transform:uppercase">ScaleYourMark</div>
   <div style="color:#fff;font:600 18px/1.3 system-ui;margin-top:6px">${esc(title)}</div>
  </div>
  <div style="padding:20px 22px">${inner}</div>
  <div style="padding:14px 22px;border-top:1px solid #E9E1D4;color:#6A6155;font:12px/1.5 system-ui">
   Автоматично известие от ScaleYourMark. Връзките към документите изтичат — изтеглете ги своевременно.
   Не препращайте това писмо: то съдържа данни по преписка.
  </div>
 </div>
</div>`;

// --- временни връзки към документите ---------------------------------------
async function signDocuments(
  docs: Array<Record<string, any>>, ttl: number,
): Promise<Array<Record<string, any>>> {
  const out: Array<Record<string, any>> = [];
  for (const d of docs) {
    const bucket = d.privileged ? 'privileged-files' : 'matter-files';
    const { data, error } = await db.storage.from(bucket)
      .createSignedUrl(d.storage_key, ttl);
    out.push({ ...d, url: error ? null : data?.signedUrl, bucket });
  }
  return out;
}

// --- телата на писмата ------------------------------------------------------
function bodyUserRegistered(p: any) {
  return shell('Нов регистриран потребител', `
   <table style="border-collapse:collapse;width:100%">
    ${row('Име', esc(p.name))}
    ${row('Имейл', `<a href="mailto:${esc(p.email)}" style="color:#16294D">${esc(p.email)}</a>`)}
    ${row('Телефон', esc(p.phone))}
    ${row('Език', esc(p.locale))}
    ${row('Регистриран', esc(p.registered_at))}
   </table>`);
}

function bodyMatterSubmitted(p: any, docs: Array<Record<string, any>>) {
  const applicants = (p.applicants ?? []).map((a: any) =>
    `${esc(a.legal_name)}${a.reg_number ? ` · ЕИК ${esc(a.reg_number)}` : ''} · ${esc(a.country)}`
  ).join('<br>') || '—';

  const terms = (p.terms ?? []).map((t: any) =>
    `<tr><td style="padding:5px 12px 5px 0;font:13px ui-monospace,monospace;color:#7A5520;white-space:nowrap">Кл. ${esc(t.class)}</td>
         <td style="padding:5px 0;font:13.5px system-ui;color:#0A1730">${esc(t.term)}
         ${t.source === 'free' ? ' <span style="color:#8A5A06;font-size:12px">(свободен текст)</span>' : ''}</td></tr>`
  ).join('') || '<tr><td style="font:13px system-ui;color:#6A6155">—</td></tr>';

  const fees = (p.fees ?? []).map((f: any) =>
    `${esc(f.kind)}: ${esc(f.amount)} ${esc(f.currency)} → ${esc(f.payee)}`
  ).join('<br>') || '—';

  const files = docs.map(d => {
    const label = DOC[d.kind] ?? d.kind;
    return `<tr><td style="padding:6px 12px 6px 0;font:13.5px system-ui;color:#0A1730;white-space:nowrap">${esc(label)}</td>
      <td style="padding:6px 0;font:13px system-ui;color:#6A6155">${esc(d.filename)} · ${KB(d.bytes)}</td>
      <td style="padding:6px 0 6px 12px;text-align:right">${
        d.url ? `<a href="${d.url}" style="color:#16294D;font:600 13px system-ui">Изтегли</a>`
              : '<span style="color:#9B2C1E;font:13px system-ui">няма връзка</span>'}</td></tr>`;
  }).join('') || '<tr><td style="font:13px system-ui;color:#6A6155">Няма прикачени документи</td></tr>';

  const poa = p.power_of_attorney;

  return shell(`Нова преписка ${p.ref}`, `
   <table style="border-collapse:collapse;width:100%;margin-bottom:18px">
    ${row('Преписка', `<strong>${esc(p.ref)}</strong>`)}
    ${row('Марка', `<strong>${esc(p.mark_text ?? '(без словен елемент)')}</strong> · ${esc(KIND[p.mark_kind] ?? p.mark_kind)}${p.colour_claimed ? ' · цветна' : ''}`)}
    ${row('Маршрут', esc(ROUTE[p.route] ?? p.route))}
    ${row('Класове', esc((p.classes ?? []).join(', ')))}
    ${row('Клиент', `${esc(p.client?.name)}<br><a href="mailto:${esc(p.client?.email)}" style="color:#16294D">${esc(p.client?.email)}</a> · ${esc(p.client?.phone)}`)}
    ${row('Заявител', applicants)}
    ${row('Пълномощно', poa
      ? `${esc(poa.signatory)} · ${esc(poa.capacity)} · ${poa.method === 'qes' ? 'квалифициран подпис' : 'подписан скан'}`
      : '<span style="color:#9B2C1E">липсва</span>')}
    ${row('Плащане', fees)}
    ${row('Срок за преглед', esc(day(p.sla_due_at)))}
   </table>

   <div style="font:600 12px system-ui;letter-spacing:.12em;text-transform:uppercase;color:#6A6155;margin:0 0 6px">Стоки и услуги</div>
   <table style="border-collapse:collapse;width:100%;margin-bottom:18px">${terms}</table>

   <div style="font:600 12px system-ui;letter-spacing:.12em;text-transform:uppercase;color:#6A6155;margin:0 0 6px">Документи</div>
   <table style="border-collapse:collapse;width:100%">${files}</table>`);
}

// Чернова, която клиентът е оставил. Само до кантората.
function bodyMatterDraft(p: any) {
  const unpaid = p.stage === 'unpaid';
  const pay = p.pay === 'declined' ? 'опит за плащане с карта, отказан от банката'
    : p.pay ? 'започнато, но незавършено' : 'няма опит за плащане';
  return shell(unpaid ? `Неплатена заявка ${p.ref}` : `Недовършена заявка ${p.ref}`, `
   <p style="font:15px/1.6 system-ui;color:#2C3C59;margin:0 0 14px">${unpaid
     ? 'Клиентът е попълнил заявката и е подписал пълномощното, но не е платил.'
     : 'Клиентът е започнал заявка и я е оставил недовършена.'}
     Няма промяна от поне 30 минути. До клиента не е изпратено нищо.</p>
   <table style="border-collapse:collapse;width:100%">
    ${row('Заявка', `<strong>${esc(p.ref)}</strong>`)}
    ${row('Марка', esc(p.mark_text ?? '(без словен елемент)'))}
    ${row('Процедура', esc(ROUTE[p.route] ?? p.route))}
    ${row('Стигнал до', `стъпка ${esc(p.step)} от 9`)}
    ${row('Плащане', esc(pay))}
    ${row('Клиент', `${esc(p.client?.name)}<br><a href="mailto:${esc(p.client?.email)}" style="color:#16294D">${esc(p.client?.email)}</a> · ${esc(p.client?.phone)}`)}
    ${row('Започната', esc(p.created_at))}
    ${row('Последна промяна', esc(p.updated_at))}
   </table>
   <p style="margin:18px 0 0"><a href="https://scaleyourmark.com/profil/" style="color:#16294D;font:600 14px system-ui">Отворете панела</a></p>`);
}

/* 2026-12-30T10:00:00Z → 30.12.2026 (българско време) */
function day(v: any): string {
  const d = new Date(v ?? NaN);
  return isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat('bg-BG',
    { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Sofia' }).format(d).replace(/\s*г\.$/, '');
}

function bodyForClient(p: any) {
  return shell(`Получихме заявката ви ${p.ref}`, `
   <p style="font:15px/1.6 system-ui;color:#2C3C59;margin:0 0 12px">
    Здравейте${p.client?.name ? ', ' + esc(p.client.name) : ''},</p>
   <p style="font:15px/1.6 system-ui;color:#2C3C59;margin:0 0 12px">
    Заявката ви е получена и е заключена под номер <strong>${esc(p.ref)}</strong>.
    Адвокат ще я прегледа лично до ${esc(day(p.sla_due_at) || '3 работни дни')}.</p>
   <p style="font:15px/1.6 system-ui;color:#2C3C59;margin:0">
    Ако нещо трябва да се поправи, ще получите писмо с точно посочените полета
    и заявката ще се отвори само за тях. Държавната такса се плаща при подаването.</p>`);
}

function bodyReturned(p: any) {
  const flags = (p.flags ?? []).map((f: any) =>
    `<li style="margin-bottom:6px"><strong>${esc(f.field)}</strong> — ${esc(f.reason)}</li>`).join('')
    || '<li>—</li>';
  return shell(`Преписка ${p.ref} се нуждае от корекция`, `
   <p style="font:15px/1.6 system-ui;color:#2C3C59;margin:0 0 12px">
    Здравейте${p.client?.name ? ', ' + esc(p.client.name) : ''}, при прегледа на
    <strong>${esc(p.ref)}</strong> се нуждаем от поправка по следните полета:</p>
   <ul style="font:14.5px/1.6 system-ui;color:#2C3C59;padding-left:20px;margin:0 0 12px">${flags}</ul>
   <p style="font:14px/1.6 system-ui;color:#6A6155;margin:0">
    Влезте в профила си — отворени са само тези полета, останалото остава както сте го подали.</p>`);
}

function bodyFiled(p: any) {
  const ev = p.office_event ?? {};
  return shell(`Заявка ${p.ref} е подадена`, `
   <p style="font:15px/1.6 system-ui;color:#2C3C59;margin:0 0 12px">
    Здравейте${p.client?.name ? ', ' + esc(p.client.name) : ''}, заявката
    <strong>${esc(p.ref)}</strong> е подадена във ведомството.</p>
   <table style="border-collapse:collapse;width:100%">
    ${row('Входящ номер', esc(ev.file_number))}
    ${row('Дата на подаване', esc(ev.event_date))}
   </table>
   <p style="font:14px/1.6 system-ui;color:#6A6155;margin:12px 0 0">
    Следва формална експертиза, експертиза по същество и публикация, след която тече
    тримесечен опозиционен срок. Ще ви уведомим на всяка стъпка.</p>`);
}

// --- изпращане --------------------------------------------------------------
async function send(s: Settings, to: string, subject: string, html: string) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: `${s.from_name} <${s.from_email}>`,
      to: [to],
      reply_to: s.reply_to ?? undefined,
      subject,
      html,
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Resend ${res.status}: ${text.slice(0, 500)}`);
  try { return (JSON.parse(text).id as string) ?? null; } catch { return null; }
}

// --- входна точка -----------------------------------------------------------
// Пуска се само от графика. Приема само точно съвпадение с: CRON_KEY, таен
// ключ на проекта (графикът го слага в заглавието apikey) или service_role
// ключа. Съдържанието на JWT НЕ е доказателство: шлюзът не проверява подписа
// му (verify_jwt е изключено), затова ролята в него може да е подправена.
function validKeys(): string[] {
  const keys = [SERVICE_KEY, CRON_KEY ?? ''];
  try {
    const walk = (v: unknown) => {
      if (typeof v === 'string') keys.push(v);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk(JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}'));
  } catch {
    // няма нови ключове — остават горните два
  }
  return keys.filter(k => k && k.length >= 20);
}

function authorised(req: Request): boolean {
  const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const apikey = (req.headers.get('apikey') ?? '').trim();
  const keys = validKeys();
  return [apikey, bearer].some(k => k !== '' && keys.includes(k));
}

Deno.serve(async (req) => {
  if (!authorised(req)) {
    return new Response('forbidden', { status: 403 });
  }

  const { data: st, error: stErr } = await db.schema('app')
    .from('notification_settings').select('*').single();
  if (stErr || !st) return new Response(`no settings: ${stErr?.message}`, { status: 500 });
  const settings = st as Settings;

  const { data: batch, error } = await db.schema('app')
    .rpc('claim_notifications', { p_limit: BATCH });
  if (error) return new Response(`claim failed: ${error.message}`, { status: 500 });

  const items = (batch ?? []) as Notification[];
  let sent = 0, failed = 0;

  for (const n of items) {
    try {
      const p: any = n.payload ?? {};
      let html: string;

      if (n.kind === 'user_registered') {
        html = bodyUserRegistered(p);
      } else if (n.kind === 'matter_submitted' && p.for_client) {
        html = bodyForClient(p);
      } else if (n.kind === 'matter_submitted') {
        const docs = await signDocuments(p.documents ?? [], settings.signed_url_ttl);
        html = bodyMatterSubmitted(p, docs);
      } else if (n.kind === 'matter_returned') {
        html = bodyReturned(p);
      } else if (n.kind === 'matter_draft') {
        html = bodyMatterDraft(p);
      } else if (n.kind === 'matter_filed') {
        html = bodyFiled(p);
      } else {
        throw new Error(`непознат вид известие: ${n.kind}`);
      }

      const id = await send(settings, n.recipient, n.subject, html);
      await db.schema('app').rpc('notification_sent', { p_id: n.id, p_provider_id: id });
      sent++;
    } catch (e) {
      await db.schema('app').rpc('notification_failed',
        { p_id: n.id, p_error: e instanceof Error ? e.message : String(e) });
      failed++;
    }
  }

  return Response.json({ claimed: items.length, sent, failed });
});
