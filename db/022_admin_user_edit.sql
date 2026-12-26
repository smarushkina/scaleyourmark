-- 022 · Панел: редактиране, изтриване и закриване на потребител
--
-- Правилата следват публикуваните текстове:
--  · т. 4.4 от Общите условия: чернова се заличава след 1 месец без активност и предизвестие;
--  · т. 11 от Политиката: предадена заявка, пълномощно и приемане на условията се пазят
--    (срокът на регистрацията + 5 години), затова профил с такава заявка само се закрива;
--  · платените поръчки и дневникът им не се трият (Наредба Н-18).

-- Дневник без имена и имейли: само кой профил, какво, на какво основание и кога.
create table if not exists app.user_events (
  id       bigint generated always as identity primary key,
  user_id  uuid not null,
  actor_id uuid,
  action   text not null check (action in ('edited','email_changed','deleted','closed','reopened','idle_notice','drafts_erased')),
  basis    text check (basis in ('request','test','inactive')),
  detail   jsonb not null default '{}',
  at       timestamptz not null default now()
);
create index if not exists user_events_user on app.user_events (user_id, at desc);
alter table app.user_events enable row level security;
revoke all on app.user_events from public, anon, authenticated;
create or replace trigger t_user_events_immutable before update or delete on app.user_events
  for each row execute function app.forbid_change();

-- Файлове, които чакат заличаване през Storage API (заедно с резервните копия).
create table if not exists app.erase_files (
  bucket text not null, name text not null, created_at timestamptz not null default now(),
  primary key (bucket, name)
);
alter table app.erase_files enable row level security;
revoke all on app.erase_files from public, anon, authenticated;
grant select, delete on app.erase_files to service_role;

-- Дневникът на преписките остава само за добавяне. Единствено изключение:
-- app.erase_draft(), и то само за конкретната чернова, която заличава.
create or replace function app.guard_event_delete()
returns trigger language plpgsql set search_path = app, pg_catalog as $$
begin
  if current_user = 'postgres' and current_setting('app.erase_matter', true) = old.matter_id::text
     and exists (select 1 from app.matters m where m.id = old.matter_id and m.status = 'draft') then
    return old;
  end if;
  raise exception 'Таблица app.matter_events е само за добавяне: DELETE не е позволено.' using errcode = 'restrict_violation';
end $$;
create or replace trigger t_matter_events_no_delete before delete on app.matter_events
  for each row execute function app.guard_event_delete();

create or replace function app.draft_erasable(p_matter uuid)
returns boolean language sql stable security definer set search_path = app, pg_catalog as $$
  select exists (select 1 from app.matters m where m.id = p_matter and m.status = 'draft')
     and not exists (select 1 from app.payments x where x.matter_id = p_matter)
     and not exists (select 1 from app.vpos_orders o where o.matter_id = p_matter
                      and (o.paid_at is not null or o.status in ('paid','refunded','reversed') or o.napdesk_doc_n is not null));
$$;
revoke all on function app.draft_erasable(uuid) from public, anon, authenticated;

create or replace function app.erase_draft(p_matter uuid)
returns void language plpgsql security definer set search_path = app, pg_catalog as $$
begin
  perform 1 from app.matters where id = p_matter for update;
  if not app.draft_erasable(p_matter) then raise exception 'not_erasable' using errcode = 'P0001'; end if;
  if exists (select 1 from app.vpos_orders where matter_id = p_matter and status = 'registered' and updated_at > now() - interval '1 day') then
    raise exception 'payment_pending' using errcode = 'P0001';
  end if;
  insert into app.erase_files (bucket, name)
    select bucket_id, name from storage.objects
     where name like p_matter::text || '/%' or name like '%/' || p_matter::text || '/%'
    on conflict do nothing;
  perform set_config('app.erase_matter', p_matter::text, true);
  delete from app.notifications       where matter_id = p_matter;
  delete from app.field_flags         where matter_id = p_matter;
  delete from app.review_tasks        where matter_id = p_matter;
  delete from app.conflict_checks     where matter_id = p_matter;
  delete from app.engagements         where matter_id = p_matter;
  delete from app.fee_lines           where matter_id = p_matter;
  delete from app.office_events       where matter_id = p_matter;
  delete from app.powers_of_attorney  where matter_id = p_matter;
  delete from app.documents           where matter_id = p_matter;
  delete from app.vpos_orders         where matter_id = p_matter;
  delete from app.matter_events       where matter_id = p_matter;
  delete from app.matters             where id = p_matter;
  perform set_config('app.erase_matter', '', true);
end $$;
revoke all on function app.erase_draft(uuid) from public, anon, authenticated;

-- Черновите без активност и дали предизвестието за тях е изтекло (14 дни, без нова активност).
create or replace function app.idle_drafts(p_user uuid)
returns table (matter_id uuid, ref text, mark text, notice_at timestamptz, ready boolean)
language sql stable security definer set search_path = app, pg_catalog as $$
  select m.id, m.ref, m.mark_text, n.at, coalesce(n.at <= now() - interval '14 days', false)
    from app.matters m
    left join lateral (select max(e.at) at from app.user_events e
                        where e.user_id = p_user and e.action = 'idle_notice'
                          and e.detail->'matters' ? m.id::text and e.at > m.updated_at) n on true
   where m.user_id = p_user and m.updated_at < now() - interval '1 month' and app.draft_erasable(m.id);
$$;
revoke all on function app.idle_drafts(uuid) from public, anon, authenticated;

create or replace function app.admin_users()
returns jsonb language plpgsql stable security definer set search_path = app, pg_catalog as $$
begin
  if not app.is_lawyer() then raise exception 'forbidden' using errcode = '42501'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', p.id, 'name', p.full_name, 'email', p.email, 'phone', p.phone, 'locale', p.locale,
      'admin', p.is_lawyer, 'created_at', p.created_at,
      'confirmed', u.email_confirmed_at is not null, 'last_login', u.last_sign_in_at,
      'optin', p.marketing_optin, 'optin_at', p.marketing_optin_at, 'optout_at', p.marketing_optout_at,
      'newsletter', exists (select 1 from app.newsletter_subscribers n
                             where lower(n.email) = lower(p.email::text) and n.status = 'confirmed'),
      'matters', (select count(*) from app.matters m where m.user_id = p.id and m.deleted_at is null),
      'submitted', (select count(*) from app.matters m where m.user_id = p.id and m.deleted_at is null and m.status <> 'draft'),
      'closed', coalesce(u.banned_until > now(), false),
      'erasable', (select count(*) from app.matters m where m.user_id = p.id and app.draft_erasable(m.id)),
      'kept', (select count(*) from app.matters m where m.user_id = p.id and not app.draft_erasable(m.id)),
      'idle', (select count(*) from app.idle_drafts(p.id)),
      'idle_new', (select count(*) from app.idle_drafts(p.id) d where d.notice_at is null),
      'idle_ready', (select count(*) from app.idle_drafts(p.id) d where d.ready),
      'notice_at', (select max(d.notice_at) from app.idle_drafts(p.id) d)
    ) order by p.created_at desc)
    from app.profiles p left join auth.users u on u.id = p.id), '[]'::jsonb);
end $$;
revoke all on function app.admin_users() from public, anon;
grant execute on function app.admin_users() to authenticated;

-- Името, телефонът и езикът не променят заявителя в заявките, нито подписаното пълномощно.
create or replace function app.admin_update_user(p_user uuid, p jsonb)
returns jsonb language plpgsql security definer set search_path = app, pg_catalog as $$
declare o app.profiles%rowtype; v_name text; v_phone text; v_loc text; v_email text; ch text[] := '{}';
begin
  if not app.is_lawyer() then raise exception 'forbidden' using errcode = '42501'; end if;
  select * into o from app.profiles where id = p_user for update;
  if not found then raise exception 'not_found' using errcode = 'P0001'; end if;
  v_name  := case when p ? 'name'   then left(btrim(regexp_replace(p->>'name', '\s+', ' ', 'g')), 160) else o.full_name end;
  v_phone := case when p ? 'phone'  then nullif(left(btrim(p->>'phone'), 40), '') else o.phone end;
  v_loc   := case when p ? 'locale' then p->>'locale' else o.locale end;
  v_email := case when p ? 'email'  then lower(btrim(p->>'email')) else o.email::text end;
  if coalesce(v_name, '') = '' and p ? 'name' then raise exception 'name_required' using errcode = 'P0001'; end if;
  if p ? 'phone' and v_phone is not null and v_phone !~ '^[0-9+() -]{6,}$' then raise exception 'phone_invalid' using errcode = 'P0001'; end if;
  if v_loc not in ('bg','en') then raise exception 'locale_invalid' using errcode = 'P0001'; end if;

  if v_email is distinct from lower(o.email::text) then
    if o.is_lawyer then raise exception 'admin_protected' using errcode = 'P0001'; end if;
    if coalesce(p->>'by_request', '') <> 'true' then raise exception 'email_needs_request' using errcode = 'P0001'; end if;
    if v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$' then raise exception 'email_invalid' using errcode = 'P0001'; end if;
    if exists (select 1 from auth.users where lower(email) = v_email and id <> p_user)
       or exists (select 1 from app.profiles where lower(email::text) = v_email and id <> p_user) then
      raise exception 'email_taken' using errcode = 'P0001';
    end if;
    update auth.users set email = v_email, email_change = '', email_change_token_new = '', email_change_token_current = '',
           recovery_token = '', updated_at = now(),
           raw_user_meta_data = case when raw_user_meta_data ? 'email' then jsonb_set(raw_user_meta_data, '{email}', to_jsonb(v_email)) else raw_user_meta_data end
     where id = p_user;
    update auth.identities set identity_data = jsonb_set(identity_data, '{email}', to_jsonb(v_email)), updated_at = now()
     where user_id = p_user and provider = 'email';
    -- Кодове, пратени на стария адрес, и отворени влизания спират да важат.
    delete from auth.one_time_tokens where user_id = p_user;
    delete from auth.sessions where user_id = p_user;
    -- Известието за регистрация следва профила, за да се заличи с него.
    update app.notifications set payload = jsonb_set(payload, '{email}', to_jsonb(v_email))
     where matter_id is null and lower(payload->>'email') = lower(o.email::text);
    ch := ch || 'email'::text;
  end if;
  if v_name  is distinct from o.full_name then ch := ch || 'name'::text;  end if;
  if v_phone is distinct from o.phone     then ch := ch || 'phone'::text; end if;
  if v_loc   is distinct from o.locale    then ch := ch || 'locale'::text; end if;
  if cardinality(ch) = 0 then return jsonb_build_object('changed', '[]'::jsonb); end if;
  update app.profiles set full_name = v_name, phone = v_phone, locale = v_loc, email = v_email where id = p_user;
  insert into app.user_events (user_id, actor_id, action, basis, detail)
  values (p_user, app.current_user_id(), case when 'email' = any(ch) then 'email_changed' else 'edited' end,
          case when 'email' = any(ch) then 'request' end, jsonb_build_object('fields', to_jsonb(ch)));
  return jsonb_build_object('changed', to_jsonb(ch), 'old_email', o.email, 'new_email', v_email, 'locale', v_loc);
end $$;

create or replace function app.admin_remove_user(p_user uuid, p_basis text)
returns jsonb language plpgsql security definer set search_path = app, pg_catalog as $$
declare o app.profiles%rowtype; r record; n int := 0; kept text[]; res text;
begin
  if not app.is_lawyer() then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_basis is null or p_basis not in ('request','test','inactive') then raise exception 'basis_required' using errcode = 'P0001'; end if;
  select * into o from app.profiles where id = p_user for update;
  if not found then raise exception 'not_found' using errcode = 'P0001'; end if;
  if o.is_lawyer or p_user = app.current_user_id() then raise exception 'admin_protected' using errcode = 'P0001'; end if;

  if p_basis = 'inactive' then
    for r in select matter_id from app.idle_drafts(p_user) where ready loop
      perform app.erase_draft(r.matter_id); n := n + 1;
    end loop;
    if n = 0 then raise exception 'notice_required' using errcode = 'P0001'; end if;
    res := 'drafts_erased';
  else
    for r in select id from app.matters where user_id = p_user and app.draft_erasable(id) loop
      perform app.erase_draft(r.id); n := n + 1;
    end loop;
    select array_agg(ref order by ref) into kept from app.matters where user_id = p_user;
    delete from app.newsletter_subscribers where lower(email) = lower(o.email::text);
    if kept is null then
      delete from app.notifications where matter_id is null
         and (lower(recipient) = lower(o.email::text) or lower(payload->>'email') = lower(o.email::text));
      delete from app.contact_messages where lower(email) = lower(o.email::text);
      delete from auth.users where id = p_user;   -- профилът пада с него
      res := 'deleted';
    else
      update app.profiles set marketing_optin = false where id = p_user and marketing_optin;
      update auth.users set banned_until = now() + interval '100 years', updated_at = now() where id = p_user;
      delete from auth.sessions where user_id = p_user;
      res := 'closed';
    end if;
  end if;
  insert into app.user_events (user_id, actor_id, action, basis, detail)
  values (p_user, app.current_user_id(), res, p_basis, jsonb_build_object('drafts', n, 'kept', coalesce(to_jsonb(kept), '[]'::jsonb)));
  return jsonb_build_object('outcome', res, 'drafts', n, 'kept', coalesce(to_jsonb(kept), '[]'::jsonb), 'email', o.email, 'locale', o.locale);
end $$;

create or replace function app.admin_reopen_user(p_user uuid)
returns void language plpgsql security definer set search_path = app, pg_catalog as $$
begin
  if not app.is_lawyer() then raise exception 'forbidden' using errcode = '42501'; end if;
  update auth.users set banned_until = null, updated_at = now() where id = p_user and banned_until > now();
  if not found then return; end if;
  insert into app.user_events (user_id, actor_id, action) values (p_user, app.current_user_id(), 'reopened');
end $$;

-- p_sent = null: какво да се напише в предизвестието; иначе: записва изпратеното.
create or replace function app.admin_idle_notice(p_user uuid, p_sent jsonb default null)
returns jsonb language plpgsql security definer set search_path = app, pg_catalog as $$
declare o app.profiles%rowtype; d jsonb;
begin
  if not app.is_lawyer() then raise exception 'forbidden' using errcode = '42501'; end if;
  select * into o from app.profiles where id = p_user;
  if not found then raise exception 'not_found' using errcode = 'P0001'; end if;
  select jsonb_agg(jsonb_build_object('id', matter_id, 'ref', ref, 'mark', mark) order by ref) into d
    from app.idle_drafts(p_user) where notice_at is null;
  if d is null then raise exception 'nothing_idle' using errcode = 'P0001'; end if;
  if p_sent is not null then
    insert into app.user_events (user_id, actor_id, action, basis, detail)
    values (p_user, app.current_user_id(), 'idle_notice', 'inactive', jsonb_build_object('matters', p_sent));
  end if;
  return jsonb_build_object('email', o.email, 'locale', o.locale, 'drafts', d,
    'until', to_char((now() + interval '14 days') at time zone 'Europe/Sofia', 'DD.MM.YYYY'));
end $$;

revoke all on function app.admin_update_user(uuid, jsonb), app.admin_remove_user(uuid, text),
  app.admin_reopen_user(uuid), app.admin_idle_notice(uuid, jsonb) from public, anon;
grant execute on function app.admin_update_user(uuid, jsonb), app.admin_remove_user(uuid, text),
  app.admin_reopen_user(uuid), app.admin_idle_notice(uuid, jsonb) to authenticated;
