-- 021 · Адвокатът вписва оттеглено съгласие
-- Политиката profiles_lawyer_all е за роля app_lawyer, а сайтът влиза като
-- authenticated, затова пряката промяна на чужд профил не засяга нито един ред.
create or replace function app.admin_marketing_optout(p_user uuid)
returns boolean language plpgsql security definer set search_path = app, pg_catalog as $$
begin
  if not app.is_lawyer() then raise exception 'forbidden' using errcode = '42501'; end if;
  update app.profiles set marketing_optin = false where id = p_user and marketing_optin;
  return found;
end $$;
revoke all on function app.admin_marketing_optout(uuid) from public, anon;
grant execute on function app.admin_marketing_optout(uuid) to authenticated;
