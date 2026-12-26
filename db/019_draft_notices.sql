-- 019 · Известие до кантората за недовършена или неплатена чернова
--
-- Черновата се записва на всеки няколко секунди, затова писмо не тръгва при
-- запис, а когато клиентът е спрял да пипа 30 минути. Най-много две писма за
-- една заявка: „недовършена“ и „попълнена, но неплатена“. До клиента не се
-- праща нищо.
--
-- Пуска се СЛЕД новата версия на send-notifications: старата не познава вида
-- matter_draft и би пратила грешен текст.

alter type app.notification_kind add value if not exists 'matter_draft';

-- Отделна таблица, за да не се променя updated_at на самата заявка.
create table if not exists app.draft_notices (
  matter_id uuid not null references app.matters(id) on delete cascade,
  stage     text not null check (stage in ('unfinished', 'unpaid')),
  sent_at   timestamptz not null default now(),
  primary key (matter_id, stage)
);
alter table app.draft_notices enable row level security;
revoke all on app.draft_notices from public, anon, authenticated;

create or replace function app.queue_draft_notices()
returns integer language plpgsql security definer set search_path = app, pg_catalog as $$
declare r record; v_to text; n integer := 0;
begin
  select practice_email into v_to from app.notification_settings limit 1;
  if v_to is null then return 0; end if;
  for r in
    select x.* from (
      select m.id, m.ref, m.route, m.mark_text, m.mark_kind, m.current_step, m.created_at, m.updated_at,
             p.full_name, p.email::text as email, p.phone,
             case when m.current_step >= 8 and coalesce(m.step_state->>'poa_signed_at', '') <> ''
                  then 'unpaid' else 'unfinished' end as stage,
             (select v.status from app.vpos_orders v where v.matter_id = m.id and v.env = 'prod'
               order by v.created_at desc limit 1) as pay
        from app.matters m join app.profiles p on p.id = m.user_id
       where m.status = 'draft' and m.deleted_at is null and not coalesce(p.is_lawyer, false)
         and m.updated_at < now() - interval '30 minutes'
         and (m.mark_text is not null or m.current_step > 1)
         and not exists (select 1 from app.vpos_orders v
                          where v.matter_id = m.id and v.env = 'prod' and v.status = 'paid')
    ) x
    where not exists (select 1 from app.draft_notices d
                       where d.matter_id = x.id and (d.stage = x.stage or d.stage = 'unpaid'))
    order by x.updated_at limit 20
  loop
    insert into app.draft_notices (matter_id, stage) values (r.id, r.stage) on conflict do nothing;
    if found then
      insert into app.notifications (kind, recipient, subject, payload, matter_id)
      values ('matter_draft', v_to,
              case r.stage when 'unpaid' then 'Неплатена заявка ' else 'Недовършена заявка ' end
                || r.ref || ' · ' || coalesce(r.mark_text, '(без словен елемент)'),
              jsonb_build_object('stage', r.stage, 'ref', r.ref, 'route', r.route, 'mark_text', r.mark_text,
                'mark_kind', r.mark_kind, 'step', r.current_step, 'pay', r.pay,
                'created_at', to_char(r.created_at at time zone 'Europe/Sofia', 'DD.MM.YYYY HH24:MI'),
                'updated_at', to_char(r.updated_at at time zone 'Europe/Sofia', 'DD.MM.YYYY HH24:MI'),
                'client', jsonb_build_object('name', r.full_name, 'email', r.email, 'phone', r.phone)),
              r.id);
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;
revoke all on function app.queue_draft_notices() from public, anon, authenticated;

-- Старите чернови са пробни: за тях не се праща нищо със задна дата.
insert into app.draft_notices (matter_id, stage)
select id, 'unpaid' from app.matters where status = 'draft' and created_at < '2026-12-26 14:00+00'
on conflict do nothing;

select cron.schedule('queue-draft-notices', '*/10 * * * *', 'select app.queue_draft_notices()');

-- ——— Връщане назад ————————————————————————————————————————————
--   select cron.unschedule('queue-draft-notices');
--   drop function app.queue_draft_notices(); drop table app.draft_notices;
