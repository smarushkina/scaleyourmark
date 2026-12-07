-- 012 · Наредба Н-18, приложение № 29, т. 2 и т. 7 (по чл. 52с, ал. 1)
--
-- т. 2 — пълнота и интегритет на данните:
--   • платена (или върната) поръчка не може да бъде изтрита;
--   • сумата, номерът, калкулацията, датата на плащане и останалите
--     данни за продажбата не могат да бъдат променени след плащането;
--   • платена поръчка може да премине само в „върната“ или „сторнирана“;
--   • номерът на бележката от NAPdesk и моментът на изпращане не се
--     променят, щом веднъж са записани.
-- т. 7 — еднозначна автентикация: всяка промяна се записва в дневник
--   с това КОЙ я е направил (потребител на сайта, сървърната функция
--   или потребител на базата) и какво е било преди и след нея.
--   Дневникът не може да бъде променян или изтриван.
--
-- Ограничение: собственикът на базата (postgres / supabase_admin) може
-- технически да изключи тригерите. Затова достъпът до таблото на
-- Supabase трябва да е само с лични профили и двуфакторна защита.

-- ——— Дневник ————————————————————————————————————————————————
create table if not exists app.vpos_orders_audit (
  id          bigint generated always as identity primary key,
  order_id    bigint not null,
  op          text not null check (op in ('INSERT','UPDATE','DELETE')),
  at          timestamptz not null default clock_timestamp(),
  db_user     text not null default current_user,           -- роля в базата
  auth_uid    uuid,                                         -- потребител на сайта, ако има
  jwt_role    text,                                         -- anon | authenticated | service_role
  jwt_email   text,
  old_row     jsonb,
  new_row     jsonb
);
create index if not exists vpos_orders_audit_order on app.vpos_orders_audit (order_id, at);

alter table app.vpos_orders_audit enable row level security;
drop policy if exists vpos_orders_audit_read on app.vpos_orders_audit;
create policy vpos_orders_audit_read on app.vpos_orders_audit
  for select using (app.is_lawyer());
-- Политики за вписване, промяна и изтриване няма: пише само тригерът.

create or replace function app.vpos_audit_immutable()
returns trigger language plpgsql as $$
begin
  raise exception 'vpos_audit_immutable' using errcode = 'P0001',
    hint = 'Дневникът на плащанията не се променя и не се изтрива (Наредба Н-18, прил. 29, т. 2).';
end $$;

drop trigger if exists t_vpos_audit_immutable on app.vpos_orders_audit;
create trigger t_vpos_audit_immutable before update or delete on app.vpos_orders_audit
  for each row execute function app.vpos_audit_immutable();

drop trigger if exists t_vpos_audit_no_truncate on app.vpos_orders_audit;
create trigger t_vpos_audit_no_truncate before truncate on app.vpos_orders_audit
  for each statement execute function app.vpos_audit_immutable();

create or replace function app.vpos_orders_log()
returns trigger language plpgsql security definer set search_path = app, public as $$
declare
  claims jsonb;
  uid    uuid;
begin
  begin
    claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  exception when others then claims := null;
  end;
  begin
    uid := nullif(claims->>'sub', '')::uuid;
  exception when others then uid := null;
  end;
  insert into app.vpos_orders_audit (order_id, op, db_user, auth_uid, jwt_role, jwt_email, old_row, new_row)
  values (coalesce(new.id, old.id), tg_op, session_user, uid,
          claims->>'role', claims->>'email',
          case when tg_op <> 'INSERT' then to_jsonb(old) end,
          case when tg_op <> 'DELETE' then to_jsonb(new) end);
  return coalesce(new, old);
end $$;

-- ——— Защита на продажбата ————————————————————————————————————————
create or replace function app.vpos_orders_guard()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.paid_at is not null or old.status in ('paid','refunded','reversed') then
      raise exception 'vpos_paid_delete' using errcode = 'P0001',
        hint = 'Платена поръчка не се изтрива (Наредба Н-18, прил. 29, т. 2).';
    end if;
    return old;
  end if;

  -- UPDATE
  if old.paid_at is not null or old.status in ('paid','refunded','reversed') then
    if new.order_number     is distinct from old.order_number
    or new.matter_id        is distinct from old.matter_id
    or new.user_id          is distinct from old.user_id
    or new.env              is distinct from old.env
    or new.amount_minor     is distinct from old.amount_minor
    or new.currency         is distinct from old.currency
    or new.breakdown        is distinct from old.breakdown
    or new.gateway_order_id is distinct from old.gateway_order_id
    or new.created_at       is distinct from old.created_at
    or (old.paid_at is not null and new.paid_at is distinct from old.paid_at) then
      raise exception 'vpos_paid_locked' using errcode = 'P0001',
        hint = 'Данните за платена продажба не се променят (Наредба Н-18, прил. 29, т. 2).';
    end if;

    if old.status = 'paid' and new.status not in ('paid','refunded','reversed') then
      raise exception 'vpos_paid_status' using errcode = 'P0001',
        hint = 'Платена поръчка може да стане само „върната“ или „сторнирана“.';
    end if;
    if old.status in ('refunded','reversed') and new.status not in ('refunded','reversed') then
      raise exception 'vpos_refunded_status' using errcode = 'P0001',
        hint = 'Върната поръчка не се връща в предишно състояние.';
    end if;

    -- Данните от банката: попълват се, но не се заличават и не се подменят.
    new.rrn           := coalesce(old.rrn, new.rrn);
    new.pan_masked    := coalesce(old.pan_masked, new.pan_masked);
    new.approval_code := coalesce(old.approval_code, new.approval_code);
  end if;

  -- Документът от NAPdesk: веднъж записан, не се променя.
  if old.napdesk_sent_at is not null and new.napdesk_sent_at is distinct from old.napdesk_sent_at then
    raise exception 'vpos_napdesk_locked' using errcode = 'P0001',
      hint = 'Моментът на изпращане към NAPdesk не се променя.';
  end if;
  if old.napdesk_doc_n is not null and new.napdesk_doc_n is distinct from old.napdesk_doc_n then
    raise exception 'vpos_napdesk_locked' using errcode = 'P0001',
      hint = 'Номерът на издадената бележка не се променя.';
  end if;
  if new.napdesk_refunded_minor < old.napdesk_refunded_minor then
    raise exception 'vpos_napdesk_locked' using errcode = 'P0001',
      hint = 'Отчетената върната сума не намалява.';
  end if;

  return new;
end $$;

drop trigger if exists t_vpos_orders_guard on app.vpos_orders;
create trigger t_vpos_orders_guard before update or delete on app.vpos_orders
  for each row execute function app.vpos_orders_guard();

drop trigger if exists t_vpos_orders_no_truncate on app.vpos_orders;
create trigger t_vpos_orders_no_truncate before truncate on app.vpos_orders
  for each statement execute function app.vpos_audit_immutable();

drop trigger if exists t_vpos_orders_log on app.vpos_orders;
create trigger t_vpos_orders_log after insert or update or delete on app.vpos_orders
  for each row execute function app.vpos_orders_log();

-- Начален запис: текущото състояние на всички поръчки влиза в дневника.
insert into app.vpos_orders_audit (order_id, op, db_user, old_row, new_row)
select o.id, 'INSERT', session_user, null, to_jsonb(o)
  from app.vpos_orders o
 where not exists (select 1 from app.vpos_orders_audit a where a.order_id = o.id);

-- Проверка след пускане:
--   select tgname from pg_trigger where tgname like 't_vpos%' order by 1;   -- 5 реда
--   select count(*) from app.vpos_orders_audit;                            -- = броя поръчки
