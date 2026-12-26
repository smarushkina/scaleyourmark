-- 020 · Панел: регистрирани потребители и съгласие за маркетинг
--
-- Политиката за личните данни допуска маркетингови съобщения само със съгласие.
-- Затова се пази кога е дадено и кога е оттеглено, а часът се слага от базата.

alter table app.profiles
  add column if not exists marketing_optin_at  timestamptz,
  add column if not exists marketing_optout_at timestamptz;

create or replace function app.stamp_marketing_consent()
returns trigger language plpgsql security definer set search_path = app, pg_catalog as $$
begin
  if tg_op = 'INSERT' then
    new.marketing_optin_at  := case when new.marketing_optin then now() end;
    new.marketing_optout_at := null;
    return new;
  end if;
  new.marketing_optin_at  := old.marketing_optin_at;
  new.marketing_optout_at := old.marketing_optout_at;
  if new.marketing_optin is distinct from old.marketing_optin then
    -- Съгласие дава само самият човек; адвокатът може само да впише оттегляне.
    if new.marketing_optin and app.current_user_id() is distinct from new.id then
      raise exception 'consent_only_by_user' using errcode = 'P0001';
    end if;
    if new.marketing_optin then new.marketing_optin_at := now(); new.marketing_optout_at := null;
    else new.marketing_optout_at := now(); end if;
  end if;
  return new;
end $$;
create or replace trigger t_profiles_marketing before insert or update on app.profiles
  for each row execute function app.stamp_marketing_consent();

create or replace function app.handle_new_auth_user()
returns trigger language plpgsql security definer set search_path to 'app', 'pg_catalog' as $$
begin
  insert into app.profiles (id, email, full_name, phone, locale, marketing_optin)
  values (
    new.id,
    new.email,
    nullif(new.raw_user_meta_data ->> 'full_name', ''),
    nullif(new.raw_user_meta_data ->> 'phone', ''),
    coalesce(nullif(new.raw_user_meta_data ->> 'locale', ''), 'bg'),
    coalesce(new.raw_user_meta_data ->> 'marketing_optin', '') = 'true'
  )
  on conflict (id) do nothing;
  return new;
end $$;

-- Списъкът за панела. Пароли няма: базата пази само техен отпечатък и той не се чете тук.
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
      'submitted', (select count(*) from app.matters m where m.user_id = p.id and m.deleted_at is null and m.status <> 'draft')
    ) order by p.created_at desc)
    from app.profiles p left join auth.users u on u.id = p.id), '[]'::jsonb);
end $$;
revoke all on function app.admin_users() from public, anon;
grant execute on function app.admin_users() to authenticated;
