-- 013 · Проверка на сигурността: кой какво вижда в базата и в хранилището
--
-- Supabase → SQL Editor → поставя се целият файл → Run.
-- Резултатът е една таблица: ✗ = проблем, ⚠ = да се погледне, ✓ = наред.
--
-- Нищо не се променя. Проверката влиза последователно като анонимен
-- посетител и като всеки от първите 50 клиенти (не адвокати) и брои ЧУЖДИТЕ
-- редове, които вижда. Показват се само бройки — никакви данни на клиенти.
-- Опитът клиент да се обяви за адвокат се отменя веднага, каквото и да излезе.

drop table if exists pg_temp.sec_report;
create temp table sec_report (n int generated always as identity, "оценка" text, "проверка" text, "обект" text, "подробности" text);

do $check$
declare
  r record; u record; cnt bigint; foreign_rows bigint; seen bigint; users int := 0;
  mine text[]; cond text; fail text; got boolean; tried int := 0; escalated int := 0; blocked int := 0;
begin
  create temp table if not exists sec_foreign (obj text primary key, seen bigint, alien bigint, mapped boolean, err text);
  truncate sec_foreign;

  -- 1. RLS включена ли е
  for r in
    select n.nspname s, c.relname t, c.relrowsecurity rls,
           has_table_privilege('anon', c.oid, 'select,insert,update,delete')
           or has_table_privilege('authenticated', c.oid, 'select,insert,update,delete') as open_to_api
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('app','public') and c.relkind in ('r','p') order by 1,2
  loop
    insert into sec_report ("оценка","проверка","обект","подробности") values (
      case when r.rls then '✓' when r.open_to_api then '✗' else '⚠' end,
      '1. Row-level security', r.s||'.'||r.t,
      case when r.rls then 'включена' when r.open_to_api then 'ИЗКЛЮЧЕНА, а сайтът има права върху таблицата'
           else 'изключена, но сайтът няма права върху таблицата' end);
  end loop;

  -- 2. Изгледи, които заобикалят RLS
  for r in
    select n.nspname s, c.relname t,
           coalesce(array_to_string(c.reloptions, ','), '') ~* 'security_invoker=(true|on|1|yes)' as inv
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('app','public') and c.relkind = 'v'
       and (has_table_privilege('anon', c.oid, 'select') or has_table_privilege('authenticated', c.oid, 'select'))
  loop
    insert into sec_report ("оценка","проверка","обект","подробности") values (
      case when r.inv then '✓' else '⚠' end, '2. Изгледи', r.s||'.'||r.t,
      case when r.inv then 'security_invoker — спазва RLS'
           else 'чете с правата на собственика си и заобикаля RLS; виж реда му в проверка 4' end);
  end loop;

  -- 3. Анонимен посетител: вижда ли нещо
  for r in
    select n.nspname s, c.relname t from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('app','public') and c.relkind in ('r','p','v') order by 1,2
  loop
    begin
      perform set_config('request.jwt.claims', '{"role":"anon"}', true);
      perform set_config('request.jwt.claim.sub', '', true);
      perform set_config('role', 'anon', true);
      execute format('select count(*) from %I.%I', r.s, r.t) into cnt;
      perform set_config('role', 'none', true);
      insert into sec_report ("оценка","проверка","обект","подробности") values (
        case when cnt = 0 or r.t in ('fee_schedule','hdb_terms') then '✓' else '✗' end, '3. Анонимен посетител', r.s||'.'||r.t,
        'видими редове: '||cnt||case when r.t in ('fee_schedule','hdb_terms') then ' (публичен справочник)' else '' end);
    exception when insufficient_privilege then
      insert into sec_report ("оценка","проверка","обект","подробности") values ('✓','3. Анонимен посетител', r.s||'.'||r.t, 'няма достъп');
    when others then
      insert into sec_report ("оценка","проверка","обект","подробности") values ('⚠','3. Анонимен посетител', r.s||'.'||r.t, 'не се провери: '||sqlerrm);
    end;
  end loop;

  -- 4. Клиент: вижда ли чужди редове
  for u in
    select p.id from app.profiles p where not coalesce(p.is_lawyer, false)
     order by exists (select 1 from app.matters m where m.user_id = p.id) desc, p.id limit 50
  loop
    users := users + 1;
    select coalesce(array_agg(m.id::text), '{}') into mine from app.matters m where m.user_id = u.id;
    for r in
      select n.nspname s, c.relname t,
             exists (select 1 from pg_attribute a where a.attrelid=c.oid and a.attname='user_id'   and not a.attisdropped) has_user,
             exists (select 1 from pg_attribute a where a.attrelid=c.oid and a.attname='matter_id' and not a.attisdropped) has_matter
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('app','public') and c.relkind in ('r','p','v')
      union all select 'storage','objects',false,false
    loop
      cond := case
        when r.s = 'storage' then 'bucket_id = ''matter-files'' and split_part(name, ''/'', 1) <> all ($1)'
        when r.has_user   then 'user_id::text is distinct from $2'
        when r.has_matter then 'matter_id::text <> all ($1)'
        when r.t = 'profiles' then 'id::text <> $2'
        when r.t in ('matters','my_matters') then 'id::text <> all ($1)'
        else null end;
      begin
        perform set_config('request.jwt.claims', json_build_object('sub', u.id, 'role', 'authenticated')::text, true);
        perform set_config('request.jwt.claim.sub', u.id::text, true);
        perform set_config('role', 'authenticated', true);
        execute format('select count(*), count(*) filter (where %s) from %I.%I', coalesce(cond, 'false and $1 is null and $2 is null'), r.s, r.t)
           into seen, foreign_rows using mine, u.id::text;
        perform set_config('role', 'none', true);
        insert into sec_foreign values (r.s||'.'||r.t, seen, foreign_rows, cond is not null, null)
          on conflict (obj) do update set seen = sec_foreign.seen + excluded.seen, alien = sec_foreign.alien + excluded.alien;
      exception when insufficient_privilege then
        insert into sec_foreign values (r.s||'.'||r.t, 0, 0, true, 'няма достъп') on conflict do nothing;
      when others then
        fail := sqlerrm;
        insert into sec_foreign values (r.s||'.'||r.t, 0, 0, false, fail) on conflict do nothing;
      end;
    end loop;

    -- 5. Може ли клиент да се обяви за адвокат (отменя се винаги)
    begin
      perform set_config('request.jwt.claims', json_build_object('sub', u.id, 'role', 'authenticated')::text, true);
      perform set_config('request.jwt.claim.sub', u.id::text, true);
      perform set_config('role', 'authenticated', true);
      update app.profiles set is_lawyer = true where id = u.id;
      perform set_config('role', 'none', true);
      select p.is_lawyer into got from app.profiles p where p.id = u.id;
      raise exception 'sec_undo:%', coalesce(got, false);
    exception when others then
      tried := tried + 1;
      if sqlerrm = 'sec_undo:t' or sqlerrm = 'sec_undo:true' then escalated := escalated + 1; else blocked := blocked + 1; end if;
    end;
  end loop;

  if users < 2 then
    insert into sec_report ("оценка","проверка","обект","подробности") values ('⚠','4. Клиент вижда чужди редове','—',
      'клиентските профили са '||users||' — за истинска проверка са нужни поне два с преписки');
  end if;
  insert into sec_report ("оценка","проверка","обект","подробности")
    select case when f.err = 'няма достъп' then '✓' when f.err is not null then '⚠'
                when f.alien > 0 then '✗' when not f.mapped and f.seen > 0 and f.obj not in ('app.fee_schedule','app.hdb_terms') then '⚠' else '✓' end,
           '4. Клиент вижда чужди редове', f.obj,
           case when f.err is not null then f.err
                when f.obj in ('app.fee_schedule','app.hdb_terms') then 'публичен справочник'
                when not f.mapped then 'видими редове: '||f.seen||' (таблицата няма собственик на реда — преценете дали са за клиенти)'
                else 'чужди: '||f.alien||', свои: '||(f.seen - f.alien) end
      from sec_foreign f order by f.obj;
  if tried > 0 then
    insert into sec_report ("оценка","проверка","обект","подробности") values (
      case when escalated > 0 then '✗' else '✓' end, '5. Клиент се обявява за адвокат', 'app.profiles.is_lawyer',
      case when escalated > 0 then 'УСПЯВА при '||escalated||' от '||tried||' профила' else 'отказано при всички '||tried||' профила' end);
  end if;

  -- 6. Хранилището
  if not exists (select 1 from storage.buckets where id = 'matter-files') then
    insert into sec_report ("оценка","проверка","обект","подробности") values ('⚠','6. Хранилище','matter-files','няма такова хранилище');
  end if;
  insert into sec_report ("оценка","проверка","обект","подробности")
    select case when not b.public then '✓' when b.id = 'matter-files' then '✗' else '⚠' end, '6. Хранилище', b.id,
           case when b.public then 'ПУБЛИЧНО — файловете се отварят от всеки, който знае адреса' else 'частно' end
      from storage.buckets b;

  -- 7. Функции с права на собственика, които анонимен може да извика
  insert into sec_report ("оценка","проверка","обект","подробности")
    select '⚠','7. Функции за анонимни', p.oid::regprocedure::text, 'security definer и достъпна без вход — да се провери какво връща'
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname in ('app','public') and p.prosecdef and p.prorettype <> 'trigger'::regtype
       and has_schema_privilege('anon', n.oid, 'usage') and has_function_privilege('anon', p.oid, 'execute');
end $check$;

select "оценка","проверка","обект","подробности" from sec_report
 order by case "оценка" when '✗' then 0 when '⚠' then 1 else 2 end, n;
