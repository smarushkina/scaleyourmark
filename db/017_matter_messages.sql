-- 017 · Съобщенията на клиента, записани към самата преписка
--
-- Пише само Edge Function-ът matter-message (service role), след като провери,
-- че преписката е на влезлия потребител. От браузъра се само чете:
-- клиентът вижда съобщенията по своите преписки, адвокатът — всички.

create table if not exists app.matter_messages (
  id           bigint generated always as identity primary key,
  matter_id    uuid not null references app.matters(id) on delete cascade,
  sender_id    uuid,
  body         text not null check (char_length(body) between 5 and 5000),
  created_at   timestamptz not null default now(),
  mail_status  text not null default 'new' check (mail_status in ('new','sent','failed')),
  provider_id  text,
  mail_error   text
);
create index if not exists matter_messages_matter_idx on app.matter_messages (matter_id, created_at desc);
create index if not exists matter_messages_sender_idx on app.matter_messages (sender_id, created_at desc);

alter table app.matter_messages enable row level security;

revoke all on app.matter_messages from public, anon, authenticated;
grant select (id, matter_id, body, created_at, mail_status) on app.matter_messages to authenticated;
grant select, insert, update, delete on app.matter_messages to service_role;

drop policy if exists matter_messages_read on app.matter_messages;
create policy matter_messages_read on app.matter_messages
  for select to authenticated
  using (app.owns_matter(matter_id) or app.is_lawyer());

-- ——— Връщане назад ————————————————————————————————————————————
--   drop table app.matter_messages;
