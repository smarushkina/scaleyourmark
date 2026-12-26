-- 018 · Панел: редактиране, изтриване с възстановяване и данни за статуса
--
-- Изтриването е отбелязване: преписката изчезва за клиента и от списъците, но
-- данните, пълномощното, плащанията и дневникът остават и може да се върне.

alter table app.matters
  add column if not exists deleted_at    timestamptz,
  add column if not exists deleted_by    uuid,
  add column if not exists delete_reason text;

-- ——— 1. Клиентът не вижда и не пипа изтрита преписка ————————————————————
alter policy matters_client_read on app.matters
  using ((user_id = app.current_user_id() and deleted_at is null) or app.is_lawyer());
alter policy matters_client_update on app.matters
  using ((user_id = app.current_user_id() and deleted_at is null) or app.is_lawyer())
  with check ((user_id = app.current_user_id() and deleted_at is null) or app.is_lawyer());
alter policy matters_client_delete on app.matters
  using (user_id = app.current_user_id() and locked_at is null and deleted_at is null);
alter policy matters_client_insert on app.matters
  with check (user_id = app.current_user_id() and deleted_at is null);

create or replace function app.owns_matter(m uuid)
returns boolean language sql stable security definer set search_path to 'app', 'pg_catalog' as $$
  select exists (
    select 1 from app.matters x
    where x.id = m and x.user_id = app.current_user_id() and x.deleted_at is null
  )
$$;

create or replace view app.my_matters with (security_invoker = true) as
 select id, ref, route, status, mark_text, mark_kind, current_step, step_state,
        locked_at, sla_due_at, created_at, updated_at,
        (select count(*) from app.field_flags f where f.matter_id = m.id and f.resolved_at is null) as open_flags,
        colour_claimed, priority_kind, search_option,
        (select count(distinct t.nice_class) from app.matter_terms t where t.matter_id = m.id) as class_count
   from app.matters m
  where m.deleted_at is null;

-- Сървърните функции работят със service role и заобикалят политиките горе:
-- по изтрита преписка не се плаща, не се подписва и не се пише.
create or replace function app.guard_deleted_matter()
returns trigger language plpgsql security definer set search_path = app, pg_catalog as $$
begin
  if exists (select 1 from app.matters m where m.id = new.matter_id and m.deleted_at is not null) then
    raise exception 'matter_deleted' using errcode = 'P0001';
  end if;
  return new;
end $$;
create or replace trigger t_guard_deleted before insert on app.vpos_orders
  for each row execute function app.guard_deleted_matter();
create or replace trigger t_guard_deleted before insert on app.poa_sign_codes
  for each row execute function app.guard_deleted_matter();
create or replace trigger t_guard_deleted before insert on app.matter_messages
  for each row execute function app.guard_deleted_matter();

-- ——— 2. Списъкът за панела ————————————————————————————————————————
create or replace function app.admin_matters()
returns jsonb language plpgsql stable security definer set search_path = app, pg_catalog as $$
begin
  if not app.is_lawyer() then raise exception 'forbidden' using errcode = '42501'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', m.id, 'ref', m.ref, 'route', m.route, 'status', m.status,
      'mark_text', m.mark_text, 'mark_kind', m.mark_kind, 'colour', m.colour_claimed,
      'current_step', m.current_step, 'step_state', m.step_state - 'sigPng',
      'created_at', m.created_at, 'updated_at', m.updated_at, 'locked_at', m.locked_at,
      'deleted_at', m.deleted_at, 'delete_reason', m.delete_reason,
      'search_option', m.search_option,
      'source', m.src_source, 'campaign', m.src_campaign,
      'client', jsonb_build_object('name', p.full_name, 'email', p.email, 'phone', p.phone),
      'applicant', (select jsonb_build_object('kind', a.kind, 'name', a.legal_name, 'id', a.reg_number,
                       'country', a.country, 'addr', a.address)
                      from app.applicants a where a.matter_id = m.id order by a.position limit 1),
      'terms', coalesce((select jsonb_agg(jsonb_build_object('c', t.nice_class, 't', t.term_text,
                       'src', t.source, 'id', case when t.source = 'hdb' then 'hdb:' || t.hdb_id end,
                       'lang', t.language) order by t.nice_class, t.position)
                      from app.matter_terms t where t.matter_id = m.id), '[]'::jsonb),
      'orders', coalesce((select jsonb_agg(jsonb_build_object('env', v.env, 'status', v.status,
                       'amount', v.amount_minor / 100.0, 'refunded', v.napdesk_refunded_minor / 100.0,
                       'paid_at', v.paid_at) order by v.created_at desc)
                      from app.vpos_orders v where v.matter_id = m.id), '[]'::jsonb)
    ) order by m.created_at desc)
    from app.matters m left join app.profiles p on p.id = m.user_id), '[]'::jsonb);
end $$;

-- ——— 3. Редактиране ——————————————————————————————————————————————
-- p_base е updated_at, както панелът го е видял: ако клиентът е писал
-- междувременно, отказваме, вместо да презапишем работата му.
create or replace function app.admin_update_matter(p_matter uuid, p_base timestamptz, p_patch jsonb, p_reason text)
returns jsonb language plpgsql security definer set search_path = app, pg_catalog as $$
declare
  m app.matters%rowtype;
  ss jsonb; old_ap jsonb; new_ap jsonb; old_terms jsonb; new_terms jsonb;
  v_mark text; v_colour boolean; v_status app.matter_status; v_pr jsonb;
  d jsonb := '{}'::jsonb; resign boolean := false; v_updated timestamptz;
begin
  if not app.is_lawyer() then raise exception 'forbidden' using errcode = '42501'; end if;
  select * into m from app.matters where id = p_matter for update;
  if not found then raise exception 'not_found'; end if;
  if m.deleted_at is not null then raise exception 'matter_deleted'; end if;
  if m.updated_at is distinct from p_base then raise exception 'conflict'; end if;

  ss := coalesce(m.step_state, '{}'::jsonb);
  v_mark := m.mark_text; v_colour := m.colour_claimed; v_status := m.status;

  if p_patch ? 'mark' then
    v_mark := nullif(btrim(p_patch->>'mark'), '');
    if m.mark_kind = 'word' and v_mark is null then raise exception 'mark_required'; end if;
    if v_mark is distinct from m.mark_text then
      d := d || jsonb_build_object('mark_text', jsonb_build_object('from', m.mark_text, 'to', v_mark));
      ss := ss || jsonb_build_object('mark', coalesce(v_mark, ''));
      resign := true;
    end if;
  end if;

  if p_patch ? 'colour' then
    v_colour := (p_patch->>'colour')::boolean;
    if v_colour is distinct from m.colour_claimed then
      d := d || jsonb_build_object('colour', jsonb_build_object('from', m.colour_claimed, 'to', v_colour));
      ss := ss || jsonb_build_object('colour', v_colour);
    end if;
  end if;

  if p_patch ? 'madridCountries' and m.route = 'madrid'
     and coalesce(ss->>'madridCountries', '') <> coalesce(p_patch->>'madridCountries', '') then
    d := d || jsonb_build_object('madridCountries',
           jsonb_build_object('from', ss->>'madridCountries', 'to', p_patch->>'madridCountries'));
    ss := ss || jsonb_build_object('madridCountries', coalesce(p_patch->>'madridCountries', ''));
    resign := true;
  end if;

  if p_patch ? 'priority' then
    v_pr := coalesce(ss->'priority', '{}'::jsonb) || (p_patch->'priority');
    if v_pr is distinct from ss->'priority' then
      d := d || jsonb_build_object('priority', jsonb_build_object('from', ss->'priority', 'to', v_pr));
      ss := ss || jsonb_build_object('priority', v_pr);
      resign := true;
    end if;
  end if;

  if p_patch ? 'applicant' then
    old_ap := coalesce(ss->'applicant', '{}'::jsonb);
    new_ap := old_ap || (p_patch->'applicant');
    if new_ap->>'kind' not in ('legal', 'natural') then raise exception 'applicant_kind'; end if;
    if new_ap is distinct from old_ap then
      if m.status <> 'draft' then
        if btrim(coalesce(new_ap->>'name', '')) = '' then raise exception 'applicant_name'; end if;
        if new_ap->>'kind' = 'legal' and btrim(coalesce(new_ap->>'id', '')) = '' then raise exception 'applicant_id'; end if;
        update app.applicants set kind = (new_ap->>'kind')::app.applicant_kind, legal_name = btrim(new_ap->>'name'),
               reg_number = nullif(btrim(coalesce(new_ap->>'id', '')), ''), country = coalesce(new_ap->>'country', 'BG'),
               address = nullif(btrim(coalesce(new_ap->>'addr', '')), '')
         where id = (select id from app.applicants where matter_id = p_matter order by position limit 1);
      end if;
      d := d || jsonb_build_object('applicant', jsonb_build_object('from', old_ap - 'vies', 'to', new_ap - 'vies'));
      ss := ss || jsonb_build_object('applicant', new_ap);
      resign := true;
    end if;
  end if;

  if p_patch ? 'terms' then
    new_terms := p_patch->'terms';
    if exists (select 1 from jsonb_array_elements(new_terms) x
                where (x->>'c')::int not between 1 and 45 or btrim(coalesce(x->>'t', '')) = '') then
      raise exception 'terms_invalid';
    end if;
    if m.status <> 'draft' and jsonb_array_length(new_terms) = 0 then raise exception 'terms_required'; end if;
    old_terms := ss->'terms';
    if new_terms is distinct from old_terms then
      if m.status <> 'draft' then
        delete from app.matter_terms where matter_id = p_matter;
        insert into app.matter_terms (matter_id, nice_class, term_text, source, hdb_id, language, position)
        select p_matter, (x->>'c')::int, btrim(x->>'t'),
               (case when x->>'src' = 'hdb' and x->>'id' like 'hdb:%' then 'hdb' else 'free' end)::app.term_source,
               case when x->>'src' = 'hdb' and x->>'id' like 'hdb:%' then substr(x->>'id', 5) end,
               case when x->>'lang' = 'en' then 'en' else 'bg' end, (n - 1)::int
          from jsonb_array_elements(new_terms) with ordinality as e(x, n);
      end if;
      d := d || jsonb_build_object('terms', jsonb_build_object('from', old_terms, 'to', new_terms));
      ss := ss || jsonb_build_object('terms', new_terms);
      resign := true;
    end if;
  end if;

  if p_patch ? 'status' and p_patch->>'status' <> m.status::text then
    if m.status = 'draft' then raise exception 'draft_status'; end if;
    if p_patch->>'status' not in ('in_review','ready','filed','published','opposed','registered','declined','abandoned') then
      raise exception 'status_invalid';
    end if;
    v_status := (p_patch->>'status')::app.matter_status;
    d := d || jsonb_build_object('status', jsonb_build_object('from', m.status, 'to', v_status));
    ss := ss || jsonb_build_object('status', v_status);
  end if;

  if d = '{}'::jsonb then
    return jsonb_build_object('changed', false, 'updated_at', m.updated_at);
  end if;

  -- Подписът важи само за данните, с които е положен (същото правило като в сайта).
  resign := resign and m.status = 'draft' and coalesce(ss->>'poa_signed_at', '') <> '' and coalesce(ss->>'paid_at', '') = '';
  if resign then
    ss := ss || jsonb_build_object('poa_signed_at', null, 'poa_hash', null, 'poa_fp', null, 'signed_at', null,
                                   'poa_resign', now(), 'done', coalesce(ss->'done', '{}'::jsonb) - '7');
  end if;

  update app.matters set mark_text = v_mark, colour_claimed = v_colour, status = v_status, step_state = ss,
         priority_kind = coalesce(ss#>>'{priority,claim}', priority_kind),
         priority_number = nullif(ss#>>'{priority,number}', '')
   where id = p_matter returning updated_at into v_updated;
  insert into app.matter_events (matter_id, actor_id, actor_role, action, diff)
  values (p_matter, app.current_user_id(), 'lawyer', 'admin_edited',
          d || jsonb_build_object('reason', nullif(btrim(coalesce(p_reason, '')), ''), 'poa_reset', resign));
  return jsonb_build_object('changed', true, 'updated_at', v_updated, 'poa_reset', resign);
end $$;

-- ——— 4. Изтриване и възстановяване ————————————————————————————————
create or replace function app.admin_set_deleted(p_matter uuid, p_deleted boolean, p_reason text)
returns void language plpgsql security definer set search_path = app, pg_catalog as $$
declare v_was timestamptz;
begin
  if not app.is_lawyer() then raise exception 'forbidden' using errcode = '42501'; end if;
  select deleted_at into v_was from app.matters where id = p_matter for update;
  if not found then raise exception 'not_found'; end if;
  if (v_was is not null) = p_deleted then return; end if;
  update app.matters set deleted_at = case when p_deleted then now() end,
         deleted_by = case when p_deleted then app.current_user_id() end,
         delete_reason = case when p_deleted then nullif(btrim(coalesce(p_reason, '')), '') end
   where id = p_matter;
  insert into app.matter_events (matter_id, actor_id, actor_role, action, diff)
  values (p_matter, app.current_user_id(), 'lawyer', case when p_deleted then 'admin_deleted' else 'admin_restored' end,
          jsonb_build_object('reason', nullif(btrim(coalesce(p_reason, '')), '')));
end $$;

revoke all on function app.admin_matters() from public, anon;
revoke all on function app.admin_update_matter(uuid, timestamptz, jsonb, text) from public, anon;
revoke all on function app.admin_set_deleted(uuid, boolean, text) from public, anon;
grant execute on function app.admin_matters() to authenticated;
grant execute on function app.admin_update_matter(uuid, timestamptz, jsonb, text) to authenticated;
grant execute on function app.admin_set_deleted(uuid, boolean, text) to authenticated;
