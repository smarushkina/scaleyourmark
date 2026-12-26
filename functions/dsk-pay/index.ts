/* Плащане с карта през виртуалния ПОС на „Банка ДСК“ АД.

   Интеграция „Redirect by API“: сървърът регистрира поръчката в банката
   (register.do), клиентът въвежда картата на страницата на банката, после
   се връща на сайта. Картови данни НЕ минават през този сървър (SAQ-A).

   Действия (POST, с жетона на влезлия клиент):
     {action:"start",  matter_id, lang, expect?} → {formUrl} | {paid:true}
                                           | 409 {error:"price_changed", total, vies}
                                           | 503 {error:"vies_unavailable"}
     {action:"status", matter_id}        → {paid, status, message, ...}
     {action:"vies",   vat, country}     → {key, valid, name, address, checked_at, request_id}
                                           | 503 {error:"vies_unavailable"}

   ДДС се смята според заявителя от стъпка 5 — виж vatFor() по-долу.
   VIES: REST услугата на Европейската комисия (check-vat-number), с
   ДДС номера на дружеството като запитващ, за да се получи номер на
   консултация. Тайна VIES_REQUESTER (по желание, по подразбиране
   BG208978671) го сменя.

   Обратно известие от банката (GET или POST, без жетон):
     ?callback=1&mdOrder=…&orderNumber=…&operation=…&status=…&checksum=…
   Известието само ПОДСКАЗВА, че нещо се е случило. Истината винаги се взема
   с getOrderStatusExtended.do — затова подправено известие не може да
   отбележи преписка като платена (риск P4 в спецификацията).

   Сумата се смята ТУК, от записаната чернова, а не се приема от браузъра.

   Тайни (Supabase → Edge Functions → Secrets):
     DSK_ENV            test | prod           (по подразбиране test)
     DSK_USER           API потребител, завършва на „-api“
     DSK_PASS           паролата му
     DSK_CALLBACK_KEY   общ ключ за checksum (по желание; иска се от банката)
     DSK_GATEWAY        друг адрес на API-то (по желание)
     SITE_URL           https://scaleyourmark.com (по подразбиране)
     NAPDESK_KEY_ID     ndk_test_… / ndk_live_…  (Наредба Н-18, документ по чл. 52о)
     NAPDESK_SECRET     nds_…                    (показва се веднъж в NAPdesk)

   Наредба Н-18 (чл. 3, ал. 17 и чл. 52о): при всяко платено с карта
   плащане NAPdesk издава електронния документ с QR код, праща го на
   клиента и включва продажбата в месечния одиторски файл. Виж раздел
   „NAPdesk“ по-долу и db/011_napdesk.sql.                               */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY     = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const ENV          = (Deno.env.get("DSK_ENV") ?? "test").trim() === "prod" ? "prod" : "test";
const DSK_USER     = (Deno.env.get("DSK_USER") ?? "").trim();
const DSK_PASS     = Deno.env.get("DSK_PASS") ?? "";
const CB_KEY       = (Deno.env.get("DSK_CALLBACK_KEY") ?? "").trim();
const SITE         = (Deno.env.get("SITE_URL") ?? "https://scaleyourmark.com").replace(/\/+$/, "");

/* Адресът може да се подмени с тайна DSK_GATEWAY, ако банката даде друг. */
const GW_OVERRIDE = (Deno.env.get("DSK_GATEWAY") ?? "").trim();
const GATEWAY = GW_OVERRIDE
  ? GW_OVERRIDE.replace(/\/*$/, "/")
  : ENV === "prod" ? "https://epg.dskbank.bg/payment/rest/" : "https://uat.dskbank.bg/payment/rest/";
const SELF_URL = `${SUPABASE_URL}/functions/v1/dsk-pay`;
const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";

const EUR = "978";                // ISO 4217, цифров код
const MAX_EUR = 4000;             // т. 8.5.5 от Общите условия

/* ——— Цени: огледало на index.html (ROUTES, SERVICE, MONITOR).
   При промяна на цените се сменят и на двете места.                     */
const ROUTES = {
  bg_nat: { base: 265.87, extra: 15.34, cert: 25.56 },
  eutm:   { base: 850, second: 50, third: 150 },
  madrid: { base: 653, colour: 903, party: 100, overclass: 100 },
} as const;
const SERVICE: Record<string, number> = { bg_nat: 365, eutm: 465, madrid: 465 };  // с включено проучване (от 26.12.2026)
const MONITOR: Record<string, number> = { m6: 350, y1: 650 };

/* ——— ДДС според клиента (огледало на vatInfo() в index.html) ————————
   Клиентът е заявителят от стъпка 5. Мястото на изпълнение на правните
   услуги зависи от това дали е данъчно задължено лице и къде е установен:
     България                                  → 20%  (чл. 21, ал. 1 и 2)
     дружество от ЕС с валиден ДДС номер (VIES) → 0%   обратно начисляване (чл. 21, ал. 2)
     физическо лице или дружество без валиден
       ДДС номер от друга държава от ЕС         → 20%  (чл. 21, ал. 1)
     дружество извън ЕС                         → 0%   (чл. 21, ал. 2)
     физическо лице извън ЕС                    → 0%   (чл. 21, ал. 5, т. 2, б. „в“)
   ДДС номерът се проверява във VIES тук, при всяко започване на плащане —
   отметка „валиден“ от браузъра не се приема. Резултатът с номера на
   консултацията остава в breakdown, който след плащането не се променя. */
const EU = ["AT","BE","BG","HR","CY","CZ","DK","EE","FI","FR","DE","GR","HU","IE","IT",
            "LV","LT","LU","MT","NL","PL","PT","RO","SK","SI","ES","SE"];
const VIES_URL = "https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number";
const VIES_REQUESTER = (Deno.env.get("VIES_REQUESTER") ?? "BG208978671").trim().toUpperCase();

type Vies = { key: string; valid: boolean; name: string; address: string;
              request_date: string; request_id: string | null };
type Vat = {
  code: "bg" | "eu_b2b" | "eu_b2c" | "non_eu_b2b" | "non_eu_b2c";
  rate: number;                 // 0 или 20
  basis: string;                // основание за фактурата
  client: { kind: string; country: string; name: string; id: string; vat_id: string | null };
  vies?: Vies | null;
};

/* „de 123 456 789“, „EL-094…“, „123456789“ (държавата от седалището) → {cc, num, key}. */
function vatIdParse(raw: unknown, country: string) {
  let s = String(raw ?? "").toUpperCase().replace(/[\s.\-\/_,]/g, "");
  if (!s) return null;
  let cc = country;
  const m = s.match(/^([A-Z]{2})(.+)$/);
  if (m) {
    const p = m[1] === "EL" ? "GR" : m[1];
    if (EU.includes(p)) { cc = p; s = m[2]; }
  }
  if (!/^[0-9A-Z+*]{2,14}$/.test(s)) return null;
  return { cc, num: s, key: (cc === "GR" ? "EL" : cc) + s };
}

class ViesDown extends Error {}

async function viesCall(key: string, requester: boolean) {
  const body: Record<string, string> = { countryCode: key.slice(0, 2), vatNumber: key.slice(2) };
  if (requester && VIES_REQUESTER.length > 4) {
    body.requesterMemberStateCode = VIES_REQUESTER.slice(0, 2);
    body.requesterNumber = VIES_REQUESTER.slice(2);
  }
  const r = await fetch(VIES_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  let j: any = null;
  try { j = await r.json(); } catch { /* празен отговор */ }
  return { ok: r.ok, j };
}
const viesErr = (j: any) =>
  String((j && (j.userError || (Array.isArray(j.errorWrappers) && j.errorWrappers[0]?.error))) || "");

/* Проверка във VIES. Невалиден номер → valid:false. VIES не отговаря → ViesDown. */
async function viesCheck(key: string): Promise<Vies> {
  let res;
  try {
    res = await viesCall(key, true);
    /* Номерът на запитващия не се приема (напр. още няма регистрация) —
       проверката се прави без него, само без номер на консултация. */
    if (/REQUESTER/i.test(viesErr(res.j))) res = await viesCall(key, false);
  } catch (e) { throw new ViesDown(String(e)); }
  const j = res.j || {};
  const err = viesErr(j);
  if (typeof j.valid !== "boolean") {
    if (/^INVALID(_INPUT)?$/.test(err)) {
      return { key, valid: false, name: "", address: "", request_date: new Date().toISOString(), request_id: null };
    }
    throw new ViesDown(err || `HTTP ${res.ok ? 200 : "error"}`);
  }
  const clean = (x: unknown) => { const s = String(x ?? "").trim(); return s === "---" ? "" : s.slice(0, 300); };
  return {
    key, valid: j.valid === true,
    name: clean(j.name), address: clean(j.address),
    request_date: String(j.requestDate ?? new Date().toISOString()),
    request_id: j.requestIdentifier ? String(j.requestIdentifier) : null,
  };
}

async function vatFor(st: Record<string, any>): Promise<Vat> {
  const a = (st && typeof st.applicant === "object" && st.applicant) || {};
  const country = String(a.country || "BG").toUpperCase();
  const legal = a.kind !== "natural";
  const client = {
    kind: legal ? "legal" : "natural", country,
    name: String(a.name ?? "").trim().slice(0, 200),
    id: String(a.id ?? "").trim().slice(0, 40),
    vat_id: String(a.vat ?? "").trim().slice(0, 30) || null,
  };
  if (country === "BG") return { code: "bg", rate: 20, basis: "чл. 21, ал. 1 и ал. 2 ЗДДС", client };
  if (!EU.includes(country)) {
    /* Дружествата извън ЕС посочват данъчния си номер като идентификатор (стъпка 5). */
    if (legal && !client.vat_id) client.vat_id = client.id || null;
    return legal
      ? { code: "non_eu_b2b", rate: 0, basis: "чл. 21, ал. 2 ЗДДС — място на изпълнение извън ЕС", client }
      : { code: "non_eu_b2c", rate: 0, basis: "чл. 21, ал. 5, т. 2, б. „в“ ЗДДС — място на изпълнение извън ЕС", client };
  }
  const v = legal ? vatIdParse(a.vat, country) : null;
  if (v && v.cc !== "BG") {
    const r = await viesCheck(v.key);
    client.vat_id = v.key;
    if (r.valid) {
      return { code: "eu_b2b", rate: 0, basis: "чл. 21, ал. 2 ЗДДС — обратно начисляване (чл. 196 от Директива 2006/112/ЕО)", client, vies: r };
    }
    return { code: "eu_b2c", rate: 20, basis: "чл. 21, ал. 1 ЗДДС — ДДС номерът не е валиден във VIES", client, vies: r };
  }
  return { code: "eu_b2c", rate: 20, basis: "чл. 21, ал. 1 ЗДДС", client };
}

type Breakdown = {
  route: string; classes: number; service: number; search: number; monitor: number;
  net: number; vat: number; vat_rate: number; vat_code: string; vat_basis: string;
  client: Vat["client"]; vies: Vies | null;
  official: number; official_currency: string;
  total_eur: number;
};

function price(st: Record<string, any>, tax: Vat): Breakdown | null {
  const route = String(st.route ?? "");
  if (!(route in SERVICE)) return null;
  const terms = Array.isArray(st.terms) ? st.terms : [];
  const n = Math.max(1, new Set(terms.map((t: any) => t && t.c)).size);
  const r: any = (ROUTES as any)[route];
  let official = 0, cur = "EUR";
  if (route === "bg_nat") official = r.base + Math.max(0, n - 3) * r.extra + r.cert;
  else if (route === "eutm") official = r.base + (n >= 2 ? r.second : 0) + Math.max(0, n - 2) * r.third;
  else { official = (st.colour ? r.colour : r.base) + r.party + Math.max(0, n - 3) * r.overclass; cur = "CHF"; }
  const service = SERVICE[route];
  const search  = 0;   // включено във възнаграждението; полето остава заради старите поръчки
  const monitor = st.monitor && MONITOR[st.monitor] ? MONITOR[st.monitor] : 0;
  const net = service + search + monitor;
  const vat = net * tax.rate / 100;
  /* При Мадрид таксата на СОИС не се плаща сега — само възнаграждението. */
  const total = (route === "madrid" ? 0 : official) + net + vat;
  const c = (x: number) => Math.round(x * 100) / 100;
  return { route, classes: n, service, search, monitor, net: c(net), vat: c(vat),
           vat_rate: tax.rate, vat_code: tax.code, vat_basis: tax.basis,
           client: tax.client, vies: tax.vies ?? null,
           official: c(official), official_currency: cur, total_eur: c(total) };
}

/* ——— Общи помощни ———————————————————————————————————————————— */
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
async function rows(path: string): Promise<any[]> {
  const r = await db(path);
  if (!r.ok) throw new Error(`db ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
  return await r.json();
}
async function insert(table: string, body: unknown) {
  const r = await db(table, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`db ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
  return (await r.json())[0];
}
async function patch(table: string, filter: string, body: unknown) {
  const r = await db(`${table}?${filter}`, { method: "PATCH", body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`db ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
}

async function caller(req: Request) {
  const auth = req.headers.get("authorization") || "";
  if (!/^Bearer\s+\S+/i.test(auth)) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: auth, apikey: ANON_KEY || SERVICE_KEY },
  });
  if (!r.ok) return null;
  try { const u = await r.json(); return u && u.id ? { id: String(u.id) } : null; } catch { return null; }
}

/* ——— Банката ————————————————————————————————————————————————— */
async function gw(method: string, params: Record<string, string>) {
  const body = new URLSearchParams({ userName: DSK_USER, password: DSK_PASS, ...params });
  const r = await fetch(GATEWAY + method, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`gateway ${method} HTTP ${r.status}`);
  try { return JSON.parse(text); } catch { throw new Error(`gateway ${method}: bad JSON`); }
}
const gwOk = (j: any) => j && (j.success === true || String(j.errorCode ?? "0") === "0");

/* orderStatus: 0 регистрирана, 1 задържана (двуфазно), 2 платена,
   3 сторнирана, 4 върната, 5 в 3-D Secure, 6 отказана.                   */
function mapStatus(j: any): string {
  const s = Number(j.orderStatus);
  const ps = j.paymentAmountInfo && j.paymentAmountInfo.paymentState;
  if (s === 2 || ps === "DEPOSITED") return "paid";
  if (s === 1 || ps === "APPROVED")  return "approved";
  if (s === 3 || ps === "REVERSED")  return "reversed";
  if (s === 4 || ps === "REFUNDED")  return "refunded";
  if (s === 6 || ps === "DECLINED")  return "declined";
  return "registered";
}

/* ——— NAPdesk (Наредба Н-18) ————————————————————————————————————
   Документацията: https://napdesk.bg/dokumentaciya/api/spravochnik
   Подпис: base64(HMAC-SHA256(NAPDESK_SECRET, timestamp + "." + тяло)).

   Правила тук:
   • Пращаме само платени поръчки (код 2 — собствен ПОС на банка) и
     върнатите суми. NAPdesk номерира бележките и прави одиторския файл.
   • id към NAPdesk е „dsk-<id на реда>“, затова повторна заявка не
     издава втора бележка (replayed: true).
   • Тестов ПОС (DSK_ENV=test) + истински ключ (ndk_live_) = НЕ пращаме:
     иначе тестово плащане би получило истинска бележка и би влязло
     във файла за НАП.
   • Грешка в NAPdesk никога не спира плащането. Неизпратеното се
     опитва отново от reconcile всяка минута (napdesk_sent_at is null). */
const NAPDESK_KEY_ID = (Deno.env.get("NAPDESK_KEY_ID") ?? "").trim();
const NAPDESK_SECRET = (Deno.env.get("NAPDESK_SECRET") ?? "").trim();
const NAPDESK_API = "https://app.napdesk.bg/api/v1";
const NAPDESK_LIVE = NAPDESK_KEY_ID.startsWith("ndk_live_");
let napdeskPinged = false;

function napdeskEnabled() {
  if (!NAPDESK_KEY_ID || !NAPDESK_SECRET) return false;
  if (ENV === "test" && NAPDESK_LIVE) {
    console.error("napdesk: тестов ПОС с истински ключ — не се праща");
    return false;
  }
  return true;
}

async function napdesk(path: string, body?: unknown) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000).toString();
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(NAPDESK_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${raw}`)));
  let bin = ""; for (const b of mac) bin += String.fromCharCode(b);
  const r = await fetch(NAPDESK_API + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      "x-napdesk-key-id": NAPDESK_KEY_ID,
      "x-napdesk-timestamp": ts,
      "x-napdesk-signature": btoa(bin),
    },
    body: body === undefined ? undefined : raw,
  });
  let data: any = null;
  try { data = await r.json(); } catch { /* празен отговор */ }
  return { status: r.status, data };
}

const ROUTE_NAME: Record<string, string> = {
  bg_nat: "Национална марка (България)",
  eutm:   "Марка на Европейския съюз",
  madrid: "Международна регистрация (Мадрид)",
};
const OFFICE_NAME: Record<string, string> = {
  bg_nat: "Патентно ведомство на РБ",
  eutm:   "EUIPO",
};
const MONITOR_NAME: Record<string, string> = { m6: "6 месеца", y1: "1 година" };
const r2 = (x: number) => Math.round(x * 100) / 100;
const viesHits = new Map<string, number[]>();   // до 20 проверки за 10 минути на потребител

/* Редовете на документа от записаната при плащането калкулация.
   Цените в NAPdesk са С ДДС. Държавната такса се събира от името на
   клиента и е с vat_rate 0 (група „А“) — да се потвърди със счетоводителя.
   Услугите са с vat_rate от калкулацията: 20, или 0 при обратно начисляване
   и при клиент извън ЕС. Поръчки отпреди полето vat_rate са с 20.        */
function napdeskLines(o: any) {
  const br: Breakdown = o.breakdown;
  const rate = typeof br.vat_rate === "number" ? br.vat_rate : 20;
  const lines: any[] = [];
  const add = (name: string, net: number, vat_rate: number) => {
    if (net > 0) lines.push({ name, quantity: 1, unit_price: r2(vat_rate ? net * (1 + vat_rate / 100) : net), vat_rate });
  };
  add(`Заявяване на марка — ${ROUTE_NAME[br.route] ?? br.route}: адвокатско възнаграждение${br.service === SERVICE[br.route] ? " с включено проучване" : ""}`, br.service, rate);
  add("Проучване за сходни по-ранни марки", br.search, rate);
  if (br.monitor) {
    /* 600 и 1000 са цените до 26.12.2026 — за поръчки, започнати тогава. */
    const per = Object.entries(MONITOR).find(([, v]) => v === br.monitor)?.[0]
      ?? ({ 600: "m6", 1000: "y1" } as Record<number, string>)[br.monitor] ?? "";
    add(`Наблюдение на марката${MONITOR_NAME[per] ? " — " + MONITOR_NAME[per] : ""}`, br.monitor, rate);
  }
  if (br.route !== "madrid") add(`Държавна такса — ${OFFICE_NAME[br.route] ?? ""} (от името на клиента)`, br.official, 0);
  return lines;
}

async function customerEmail(userId: string): Promise<string | null> {
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${userId}`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
    });
    if (!r.ok) return null;
    const u = await r.json();
    return u && u.email ? String(u.email) : null;
  } catch { return null; }
}

/* Платена поръчка → NAPdesk. Записва номера на бележката или грешката. */
async function napdeskPaid(o: any) {
  if (!napdeskEnabled() || o.status !== "paid" || o.napdesk_sent_at) return;
  /* С тестов ключ всяка поръчка се праща само веднъж (napdesk_status = 'test').
     napdesk_sent_at остава празно, за да се изпрати наново с истинския ключ. */
  if (!NAPDESK_LIVE && o.napdesk_status === "test") return;
  const now = new Date().toISOString();
  try {
    const lines = napdeskLines(o);
    const total = r2(o.amount_minor / 100);
    const sum = r2(lines.reduce((s, l) => s + l.unit_price * l.quantity, 0));
    if (sum !== total) throw new Error(`сборът ${sum} ≠ платеното ${total}`);
    const email = await customerEmail(o.user_id);
    const r = await napdesk("/orders", {
      id: `dsk-${o.id}`,
      number: o.order_number,
      status: "paid",
      placed_at: new Date(o.created_at).toISOString(),
      paid_at: new Date(o.paid_at ?? now).toISOString(),
      ...(email ? { customer: { email } } : {}),
      lines,
      total,
      currency: "EUR",
      payment: {
        method: "card", provider: "ДСК", own_vpos: true,
        transaction_id: o.rrn || o.gateway_order_id,
      },
    });
    if (r.status >= 200 && r.status < 300) {
      const d = r.data || {};
      if (Array.isArray(d.warnings) && d.warnings.length) console.warn("napdesk warnings", o.id, d.warnings);
      if (d.test === true) {
        /* Тестов режим: нищо не е издадено и нищо не влиза във файла. */
        await patch("vpos_orders", `id=eq.${o.id}`, {
          napdesk_status: "test", napdesk_receipt_url: d.receipt?.url ?? null, napdesk_error: null,
        });
      } else {
        await patch("vpos_orders", `id=eq.${o.id}`, {
          napdesk_sent_at: now, napdesk_status: d.status ?? null, napdesk_doc_n: d.doc_n ?? null,
          napdesk_receipt_url: d.receipt?.url ?? null, napdesk_error: null,
        });
      }
    } else {
      const e = r.data?.error;
      throw new Error(`HTTP ${r.status} ${e?.code ?? ""} ${e?.field ?? ""} ${e?.message ?? ""}`.trim());
    }
  } catch (e) {
    console.error("napdesk order", o.id, e);
    await patch("vpos_orders", `id=eq.${o.id}`, {
      napdesk_error: String(e).slice(0, 300),
      napdesk_attempts: (o.napdesk_attempts ?? 0) + 1,
    }).catch(() => {});
  }
}

/* Върната или сторнирана сума → NAPdesk /refunds. Връщанията се правят от
   портала на банката; тук ги откриваме при проверката на статуса.
   Частични връщания: всяко ново увеличение на върнатата сума е отделно връщане. */
async function napdeskRefund(o: any, j: any) {
  if (!napdeskEnabled() || !o.napdesk_sent_at) return;
  const info = j.paymentAmountInfo || {};
  const refundedMinor = o.status === "reversed"
    ? Number(o.amount_minor)
    : Number(info.refundedAmount ?? o.amount_minor);
  const already = Number(o.napdesk_refunded_minor ?? 0);
  const delta = refundedMinor - already;
  if (!(delta > 0)) return;
  try {
    const r = await napdesk("/refunds", {
      id: `dsk-${o.id}-r${refundedMinor}`,
      order_id: `dsk-${o.id}`,
      amount: r2(delta / 100),
      refunded_at: new Date().toISOString(),
      method: "card",
    });
    if (r.status >= 200 && r.status < 300) {
      await patch("vpos_orders", `id=eq.${o.id}`, { napdesk_refunded_minor: refundedMinor, napdesk_error: null });
    } else {
      const e = r.data?.error;
      throw new Error(`refund HTTP ${r.status} ${e?.code ?? ""} ${e?.message ?? ""}`.trim());
    }
  } catch (e) {
    console.error("napdesk refund", o.id, e);
    await patch("vpos_orders", `id=eq.${o.id}`, { napdesk_error: String(e).slice(0, 300) }).catch(() => {});
  }
}

/* Пита банката за поръчката и записва резултата. Връща новия ред. */
async function refresh(order: any) {
  if (!order.gateway_order_id) return order;
  const j = await gw("getOrderStatusExtended.do", { orderId: order.gateway_order_id, language: "bg" });
  if (!gwOk(j) && j.orderStatus === undefined) {
    await patch("vpos_orders", `id=eq.${order.id}`, { error: String(j.errorMessage ?? "").slice(0, 300), updated_at: new Date().toISOString() });
    return order;
  }
  let status = mapStatus(j);
  /* Платено, но не за сумата, която сме поискали — не се приема. */
  if (status === "paid" && Number(j.amount) !== Number(order.amount_minor)) status = "error";
  const card = j.cardAuthInfo || {};
  const upd: Record<string, unknown> = {
    status,
    order_status: j.orderStatus ?? null,
    action_code: j.actionCode ?? null,
    action_code_description: String(j.actionCodeDescription ?? "").slice(0, 300) || null,
    pan_masked: card.maskedPan ?? card.pan ?? null,
    approval_code: card.approvalCode ?? null,
    rrn: j.authRefNum ?? null,
    error: status === "error" ? "amount mismatch" : null,
    updated_at: new Date().toISOString(),
  };
  if (status === "paid" && !order.paid_at) upd.paid_at = new Date().toISOString();
  await patch("vpos_orders", `id=eq.${order.id}`, upd);
  const next = { ...order, ...upd };
  /* Наредба Н-18: бележка при плащането, запис при връщане. */
  if (status === "paid") await napdeskPaid(next);
  else if ((status === "refunded" || status === "reversed") && order.paid_at) await napdeskRefund(next, j);
  return next;
}

/* ——— Проверка на checksum по документацията на ДСК:
   без checksum и sign_alias, имената по азбучен ред, „име;стойност;“,
   HMAC-SHA256 с общия ключ, главни шестнайсетични.                     */
async function checksumOk(p: URLSearchParams) {
  if (!CB_KEY) return true;                    // ключ не е издаден — разчитаме на повторната проверка
  const got = (p.get("checksum") ?? "").toUpperCase();
  if (!got) return false;
  const names = [...new Set([...p.keys()])].filter((k) => k !== "checksum" && k !== "sign_alias" && k !== "callback").sort();
  const s = names.map((k) => `${k};${p.get(k) ?? ""};`).join("");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(CB_KEY),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(s)));
  const hex = [...sig].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  if (hex.length !== got.length) return false;
  let d = 0; for (let i = 0; i < hex.length; i++) d |= hex.charCodeAt(i) ^ got.charCodeAt(i);
  return d === 0;
}

async function handleCallback(req: Request) {
  let p = new URL(req.url).searchParams;
  if (req.method === "POST") {
    const t = await req.text().catch(() => "");
    const b = new URLSearchParams(t);
    if ([...b.keys()].length) { b.set("callback", "1"); p = b; }
  }
  const md = p.get("mdOrder") ?? "";
  if (!/^[0-9a-f-]{20,40}$/i.test(md)) return new Response("bad", { status: 400 });
  if (!(await checksumOk(p))) return new Response("checksum", { status: 403 });
  const found = await rows(`vpos_orders?gateway_order_id=eq.${md}&select=*`);
  if (!found.length) return new Response("OK", { status: 200 });   // чужда или стара поръчка
  const o = found[0];
  await patch("vpos_orders", `id=eq.${o.id}`, {
    last_callback: Object.fromEntries([...p.entries()].filter(([k]) => k !== "checksum")),
  });
  await refresh(o);
  return new Response("OK", { status: 200 });
}

/* ——— Сверяване по график ———————————————————————————————————————
   Вика се всяка минута от pg_cron (задача dsk-reconcile) със секретния
   ключ на проекта в заглавие apikey — както drain-notifications.
   1) Неприключени поръчки от последните 48 часа се питат в банката.
   2) Платена поръчка, чиято преписка 15 минути по-късно още е чернова
      (клиентът не се е върнал на сайта), се съобщава на кантората по имейл.  */
function secretKeys(): string[] {
  const out = [SERVICE_KEY];
  try {
    const j = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    for (const v of Object.values(j)) if (typeof v === "string") out.push(v);
  } catch { /* няма */ }
  return out.filter(Boolean);
}
function isScheduler(req: Request) {
  const k = (req.headers.get("apikey") ?? "").trim()
    || (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  return !!k && secretKeys().includes(k);
}

async function alertPractice(o: any, ref: string) {
  if (!RESEND_KEY) return false;
  const st = (await rows("notification_settings?select=practice_email,from_email,from_name&limit=1"))[0] || {};
  const to = st.practice_email || "office@scaleyourmark.com";
  const from = `${st.from_name || "ScaleYourMark"} <${st.from_email || "office@scaleyourmark.com"}>`;
  const amount = (o.amount_minor / 100).toFixed(2).replace(".", ",");
  const text = `Получено е плащане, но преписката не е предадена.\n\n`
    + `Преписка: ${ref}\nПоръчка: ${o.order_number}\nСума: ${amount} €\n`
    + `Карта: ${o.pan_masked || "—"}\nПлатено: ${o.paid_at}\n\n`
    + `Клиентът не се е върнал на сайта след плащането. Плащането е отбелязано; `
    + `при следващото му влизане заявката ще бъде предадена автоматично, ако е попълнена. `
    + `Ако не влезе, свържете се с него или върнете сумата от портала на банката (vpos.dskbank.bg).`;
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], reply_to: to,
      subject: `Платено, но непредадено — ${ref}`, text,
      html: `<pre style="font:14px/1.5 sans-serif;white-space:pre-wrap">${text.replace(/[<&]/g, (c) => c === "<" ? "&lt;" : "&amp;")}</pre>` }),
  });
  return r.ok;
}

async function reconcile() {
  const since = new Date(Date.now() - 48 * 3600_000).toISOString();
  const open = await rows(`vpos_orders?env=eq.${ENV}&status=in.(registered,approved)&gateway_order_id=not.is.null&created_at=gte.${since}&select=*&order=created_at.asc&limit=25`);
  let checked = 0, paid = 0;
  for (const o of open) {
    try { const n = await refresh(o); checked++; if (n.status === "paid") paid++; } catch (e) { console.error("refresh", o.id, e); }
  }
  /* Платени, непредадени, без известие — поне 15 минути след плащането. */
  const cut = new Date(Date.now() - 15 * 60_000).toISOString();
  const stale = await rows(`vpos_orders?env=eq.${ENV}&status=eq.paid&alerted_at=is.null&paid_at=lte.${cut}&paid_at=gte.${since}&select=*,matters(ref,status)&limit=10`);
  let alerted = 0;
  for (const o of stale) {
    const m = o.matters || {};
    if (m.status !== "draft") {            // предадена — няма какво да се съобщава
      await patch("vpos_orders", `id=eq.${o.id}`, { alerted_at: new Date().toISOString() });
      continue;
    }
    if (await alertPractice(o, m.ref || "")) {
      await patch("vpos_orders", `id=eq.${o.id}`, { alerted_at: new Date().toISOString() });
      alerted++;
    }
  }
  /* NAPdesk: 1) платени, но още неизпратени (грешка или прекъсване);
              2) платени от последните 30 дни — по три на минута, най-дълго
                 непроверените първо — за да се хванат връщанията от портала. */
  let napdeskSent = 0, refundChecks = 0;
  if (napdeskEnabled()) {
    /* Една /ping заявка при всяко стартиране — NAPdesk показва „Свързано“. */
    if (!napdeskPinged) {
      napdeskPinged = true;
      try { const p = await napdesk("/ping"); if (p.status !== 200) console.error("napdesk ping", p.status, p.data); }
      catch (e) { console.error("napdesk ping", e); }
    }
    const month = new Date(Date.now() - 30 * 86400_000).toISOString();
    /* Тестов ключ: платени поръчки от двата ПОС режима, още непробвани.
       Истински ключ: само от текущия режим, включително пробваните с тестовия. */
    const filter = NAPDESK_LIVE
      ? `env=eq.${ENV}&status=eq.paid&napdesk_sent_at=is.null`
      : `status=eq.paid&napdesk_sent_at=is.null&napdesk_status=is.null`;
    const unsent = await rows(`vpos_orders?${filter}&napdesk_attempts=lt.20&paid_at=gte.${month}&select=*&order=paid_at.asc&limit=10`);
    for (const o of unsent) {
      await napdeskPaid(o);
      napdeskSent++;
    }
    const issued = await rows(`vpos_orders?env=eq.${ENV}&status=eq.paid&napdesk_sent_at=not.is.null&paid_at=gte.${month}&select=*&order=updated_at.asc&limit=3`);
    for (const o of issued) {
      try { await refresh(o); refundChecks++; } catch (e) { console.error("refund check", o.id, e); }
    }
  }
  return { env: ENV, open: open.length, checked, paid, alerted, napdeskSent, refundChecks };
}

/* ——— Вход ——————————————————————————————————————————————————— */
Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (url.searchParams.get("callback") === "1") {
    try { return await handleCallback(req); }
    catch (e) { console.error("callback", e); return new Response("retry", { status: 500 }); }
  }

  const H = cors(req.headers.get("origin"));
  const json = (b: unknown, s = 200) =>
    new Response(JSON.stringify(b), { status: s, headers: { ...H, "Content-Type": "application/json" } });
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  if (!DSK_USER || !DSK_PASS) return json({ error: "not_configured" }, 503);

  if (isScheduler(req)) {
    try { return json(await reconcile()); }
    catch (e) { console.error("reconcile", e); return json({ error: "server" }, 500); }
  }

  const me = await caller(req);
  if (!me) return json({ error: "auth" }, 401);

  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ error: "bad_json" }, 400); }

  /* Проверка на връзката и данните за достъп: несъществуваща поръчка.
     „Достъпът е отказан“ = грешен потребител/парола; „няма такава поръчка“ = всичко е наред. */
  if (b.action === "probe") {
    try {
      const j = await gw("getOrderStatusExtended.do", { orderNumber: "PROBE-" + Date.now(), language: "en" });
      /* NAPdesk /ping: първата заявка от сървъра отбелязва магазина като „Свързан“. */
      let nd: unknown = "not_configured";
      if (NAPDESK_KEY_ID && NAPDESK_SECRET) {
        try { const p = await napdesk("/ping"); nd = { status: p.status, live: NAPDESK_LIVE, enabled: napdeskEnabled() }; }
        catch (e) { nd = { error: String(e) }; }
      }
      return json({ env: ENV, gateway: GATEWAY, user: DSK_USER, errorCode: j.errorCode ?? null, errorMessage: j.errorMessage ?? null, napdesk: nd });
    } catch (e) { return json({ env: ENV, gateway: GATEWAY, error: String(e) }, 502); }
  }

  /* Проверка на ДДС номер във VIES за стъпка 5 — само за показване.
     Сумата за банката се смята от нова проверка при „start“.           */
  if (b.action === "vies") {
    const now = Date.now();
    const hits = (viesHits.get(me.id) ?? []).filter((t) => now - t < 600_000);
    if (hits.length >= 20) return json({ error: "too_many" }, 429);
    hits.push(now); viesHits.set(me.id, hits);
    const v = vatIdParse(b.vat, String(b.country ?? "").toUpperCase());
    if (!v) return json({ error: "format" }, 422);
    try {
      const r = await viesCheck(v.key);
      return json({ key: v.key, valid: r.valid, name: r.name, address: r.address,
                    checked_at: r.request_date, request_id: r.request_id });
    } catch (e) {
      console.error("vies", v.key, e);
      return json({ key: v.key, error: "vies_unavailable" }, 503);
    }
  }
  const matterId = String(b.matter_id ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(matterId)) return json({ error: "matter" }, 422);

  try {
    const m = (await rows(`matters?id=eq.${matterId}&select=id,ref,user_id,status,step_state`))[0];
    if (!m || m.user_id !== me.id) return json({ error: "matter" }, 404);

    const orders = await rows(`vpos_orders?matter_id=eq.${matterId}&env=eq.${ENV}&select=*&order=created_at.desc&limit=5`);
    const paidRow = orders.find((o) => o.status === "paid");

    if (b.action === "status") {
      let o = paidRow ?? orders[0];
      if (!o) return json({ paid: false, status: "none" });
      if (o.status !== "paid") o = await refresh(o);
      return json({
        paid: o.status === "paid", status: o.status, env: ENV,
        amount: o.amount_minor / 100, paid_at: o.paid_at ?? null,
        pan: o.pan_masked ?? null, order_number: o.order_number,
        message: o.action_code_description ?? null,
        receipt: o.napdesk_receipt_url ?? null,      // бележката по чл. 52о
      });
    }

    if (b.action === "start") {
      if (paidRow) return json({ paid: true });
      if (m.status !== "draft") return json({ error: "locked" }, 409);
      /* Последната поръчка може да е платена, а известието да не е дошло. */
      if (orders[0] && ["registered", "approved"].includes(orders[0].status)) {
        const o = await refresh(orders[0]);
        if (o.status === "paid") return json({ paid: true });
      }
      const recent = orders.filter((o) => Date.now() - Date.parse(o.created_at) < 3600_000).length;
      if (recent >= 5) return json({ error: "too_many" }, 429);

      let tax: Vat;
      try { tax = await vatFor(m.step_state || {}); }
      catch (e) {
        if (e instanceof ViesDown) { console.error("vies at start", e); return json({ error: "vies_unavailable" }, 503); }
        throw e;
      }
      const br = price(m.step_state || {}, tax);
      if (!br) return json({ error: "price" }, 422);
      if (br.total_eur <= 0) return json({ error: "price" }, 422);
      /* Страницата казва каква сума е показала. Ако сървърът стигне до друга
         (обикновено защото VIES даде друг отговор), поръчка не се регистрира —
         клиентът вижда новата сума и потвърждава отново. Стара страница без
         „expect“ минава, както досега.                                     */
      if (typeof b.expect === "number" && Math.abs(b.expect - br.total_eur) > 0.005) {
        return json({ error: "price_changed", total: br.total_eur, vat_rate: br.vat_rate,
                      vat_code: br.vat_code, vies: br.vies }, 409);
      }
      if (br.total_eur > MAX_EUR) return json({ error: "over_limit", total: br.total_eur }, 422);
      const amountMinor = Math.round(br.total_eur * 100);

      const n = (await rows(`vpos_orders?matter_id=eq.${matterId}&select=id`)).length + 1;
      const orderNumber = `${m.ref || "SYM"}-${ENV === "prod" ? "" : "T"}${n}`.slice(0, 36);
      const lang = b.lang === "en" ? "en" : "bg";

      const row = await insert("vpos_orders", {
        matter_id: matterId, user_id: me.id, order_number: orderNumber, env: ENV,
        amount_minor: amountMinor, currency: EUR, breakdown: br, status: "created",
      });

      const back = `${SITE}/?dsk=${matterId}`;
      const j = await gw("register.do", {
        orderNumber,
        amount: String(amountMinor),
        currency: EUR,
        returnUrl: back,
        failUrl: back,
        dynamicCallbackUrl: `${SELF_URL}?callback=1`,
        description: `ScaleYourMark ${m.ref || ""}`.trim(),   // без лични данни
        language: lang,
        sessionTimeoutSecs: "1200",
        jsonParams: JSON.stringify({ backToShopUrl: back, backToShopName: "ScaleYourMark" }),
      });
      if (!gwOk(j) || !j.formUrl || !j.orderId) {
        await patch("vpos_orders", `id=eq.${row.id}`, {
          status: "error", error: `${j.errorCode ?? "?"} ${String(j.errorMessage ?? "").slice(0, 250)}`,
          updated_at: new Date().toISOString(),
        });
        return json({ error: "gateway", code: j.errorCode ?? null }, 502);
      }
      await patch("vpos_orders", `id=eq.${row.id}`, {
        status: "registered", gateway_order_id: j.orderId, updated_at: new Date().toISOString(),
      });
      return json({ formUrl: j.formUrl, amount: br.total_eur, env: ENV });
    }

    return json({ error: "action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "server" }, 500);
  }
});
