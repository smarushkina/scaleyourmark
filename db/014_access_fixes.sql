-- 014 · Три пропуска в достъпа, открити с проверката от 22.12.2026
--
-- 1. app.matter_summary() връщаше цялото досие (имена, имейл, телефон, адрес,
--    стоки, документи) на всеки, който знае номера на преписката — и без вход.
-- 2. Клиент можеше да впише нова преписка направо като „получена“, без плащане:
--    проверката за плащане е само при промяна, не при вписване.
-- 3. След предаването клиентът вече не може да променя преписката, но можеше
--    да променя стоките, заявителя и пълномощното към нея.
--
-- Адвокатът и сървърните функции (service role) не са засегнати.

-- ——— 1. Досието ————————————————————————————————————————————————
-- Тялото остава същото; преименува се и се затваря, а отпред застава проверка.
do $$
begin
  if to_regprocedure('app.matter_summary_internal(uuid)') is null then
    alter function app.matter_summary(uuid) rename to matter_summary_internal;
  end if;
end $$;
revoke all on function app.matter_summary_internal(uuid) from public, anon, authenticated;

create or replace function app.matter_summary(p_matter uuid)
returns jsonb language sql stable security definer set search_path = app, pg_catalog as $$
  select case
    when coalesce(auth.role(), '') not in ('anon', 'authenticated')   -- сървърът и тригерите му
      or app.owns_matter(p_matter) or app.is_lawyer()
    then app.matter_summary_internal(p_matter)
  end
$$;
revoke all on function app.matter_summary(uuid) from public, anon;
grant execute on function app.matter_summary(uuid) to authenticated, service_role;

-- ——— 2. Нова преписка започва само като чернова ———————————————————————
create or replace function app.guard_new_matter()
returns trigger language plpgsql security definer set search_path = app, pg_catalog as $$
begin
  if coalesce(auth.role(), '') in ('anon', 'authenticated') and not app.is_lawyer()
     and (new.status::text <> 'draft' or new.locked_at is not null) then
    raise exception 'matter_must_start_as_draft' using errcode = 'P0001',
      hint = 'Новата преписка е чернова и се предава след потвърдено плащане.';
  end if;
  return new;
end $$;
drop trigger if exists t_matters_guard_new on app.matters;
create trigger t_matters_guard_new before insert on app.matters
  for each row execute function app.guard_new_matter();

-- ——— 3. Данните към предадена преписка са заключени ———————————————————
-- Върнатата за корекция преписка остава отворена за клиента.
create or replace function app.guard_locked_matter_data()
returns trigger language plpgsql security definer set search_path = app, pg_catalog as $$
begin
  if coalesce(auth.role(), '') in ('anon', 'authenticated') and not app.is_lawyer()
     and exists (select 1 from app.matters m
                  where m.locked_at is not null and m.status::text <> 'returned'
                    and ((tg_op <> 'INSERT' and m.id = old.matter_id)
                      or (tg_op <> 'DELETE' and m.id = new.matter_id))) then
    raise exception 'matter_locked' using errcode = 'P0001',
      hint = 'Преписката е предадена и данните към нея не се променят от клиента.';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
do $$
declare t text;
begin
  foreach t in array array['matter_terms', 'applicants', 'powers_of_attorney'] loop
    execute format('drop trigger if exists t_guard_locked_data on app.%I', t);
    execute format('create trigger t_guard_locked_data before insert or update or delete on app.%I
                      for each row execute function app.guard_locked_matter_data()', t);
  end loop;
end $$;

-- ——— Връщане назад ————————————————————————————————————————————
--   drop trigger t_matters_guard_new on app.matters;
--   drop trigger t_guard_locked_data on app.matter_terms;   (и на другите две)
--   drop function app.matter_summary(uuid);
--   alter function app.matter_summary_internal(uuid) rename to matter_summary;
--   grant execute on function app.matter_summary(uuid) to authenticated, service_role;
