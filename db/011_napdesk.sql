-- 011 · Наредба Н-18: бележка по чл. 52о чрез NAPdesk
--
-- При всяко платено с карта плащане dsk-pay праща поръчката на NAPdesk.
-- NAPdesk издава електронния документ с QR код, праща го на клиента и
-- включва продажбата в месечния одиторски файл (Приложение № 38).
-- Тук пазим какво е изпратено, за да няма двойни заявки и да се
-- повтори неизпратеното (reconcile всяка минута).

alter table app.vpos_orders
  add column if not exists napdesk_sent_at        timestamptz,   -- приета от NAPdesk
  add column if not exists napdesk_status         text,          -- issued | blocked | filed …
  add column if not exists napdesk_doc_n          text,          -- 10-цифреният номер на бележката
  add column if not exists napdesk_receipt_url    text,          -- публичната страница на бележката
  add column if not exists napdesk_refunded_minor integer not null default 0,
  add column if not exists napdesk_attempts       integer not null default 0,
  add column if not exists napdesk_error          text;

create index if not exists vpos_orders_napdesk_unsent
  on app.vpos_orders (env, paid_at)
  where status = 'paid' and napdesk_sent_at is null;

-- Проверка след пускане:
--   select id, order_number, status, napdesk_status, napdesk_doc_n, napdesk_error
--     from app.vpos_orders order by id desc limit 10;
