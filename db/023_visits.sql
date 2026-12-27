-- 023 · Брояч на посещенията без бисквитки
--
-- Нищо не се записва в устройството на посетителя. Функцията `track`
-- подава IP адреса и браузъра; тук от тях се прави еднопосочен хеш с
-- дневна сол. Самият IP адрес не се пази никъде. Солта за предходните дни
-- се изтрива, затова хешовете от вчера и по-рано вече не могат да бъдат
-- свързани нито с адрес, нито с днешните посещения: един и същ човек е
-- „уникален посетител“ само в рамките на деня.
--
-- Редовете се пазят 13 месеца, после се изтриват автоматично.

create table if not exists app.visit_salts (
  day  date primary key,
  salt bytea not null
);
alter table app.visit_salts enable row level security;   -- без политики: само security definer

create table if not exists app.visits (
  id           bigint generated always as identity primary key,
  at           timestamptz not null default now(),
  day          date not null default (now() at time zone 'Europe/Sofia')::date,
  path         text not null,
  lang         text,
  device       text,          -- mobile | desktop
  visitor      text not null, -- 24 hex знака, валидни само за деня
  src_source   text,
  src_medium   text,
  src_campaign text,
  src_referrer text
);
create index if not exists visits_day_idx on app.visits (day);
alter table app.visits enable row level security;          -- без политики: само security definer

-- Вика се само от функцията `track` с ключа на услугата.
create or replace function app.track_visit(
  p_ip text, p_ua text, p_path text, p_lang text, p_device text,
  p_source text, p_medium text, p_campaign text, p_referrer text)
returns void
language plpgsql security definer
set search_path to 'app', 'extensions', 'pg_catalog'
as $$
declare
  d date := (now() at time zone 'Europe/Sofia')::date;
  s bytea;
begin
  insert into app.visit_salts(day, salt) values (d, extensions.gen_random_bytes(32))
    on conflict (day) do nothing;
  select salt into s from app.visit_salts where day = d;
  delete from app.visit_salts where day < d;

  insert into app.visits(day, path, lang, device, visitor,
                         src_source, src_medium, src_campaign, src_referrer)
  values (d, left(coalesce(p_path,'/'),200), left(p_lang,5), left(p_device,10),
          encode(substr(extensions.digest(s || convert_to(coalesce(p_ip,'') || '|' || coalesce(p_ua,''),'UTF8'),'sha256'),1,12),'hex'),
          left(p_source,60), left(p_medium,60), left(p_campaign,120), left(p_referrer,120));

  -- срок на съхранение: 13 месеца
  if random() < 0.02 then
    delete from app.visits where day < d - interval '13 months';
  end if;
end $$;
revoke all on function app.track_visit(text,text,text,text,text,text,text,text,text) from public, anon, authenticated;

-- Справка за панела на адвоката.
create or replace function app.admin_visit_stats(p_days int default 30)
returns jsonb
language plpgsql stable security definer
set search_path to 'app', 'pg_catalog'
as $$
declare d0 date := (now() at time zone 'Europe/Sofia')::date - greatest(1, least(p_days, 400)) + 1;
begin
  if not app.is_lawyer() then raise exception 'forbidden' using errcode = '42501'; end if;
  return jsonb_build_object(
    'from', d0,
    'totals', (select jsonb_build_object(
        'visits',   count(*),
        'visitors', count(distinct (day, visitor)),
        'matters',  (select count(*) from app.matters m where (m.created_at at time zone 'Europe/Sofia')::date >= d0))
      from app.visits where day >= d0),
    'days', coalesce((select jsonb_agg(x order by x->>'day') from (
        select jsonb_build_object('day', day, 'visits', count(*), 'visitors', count(distinct visitor)) x
        from app.visits where day >= d0 group by day) q), '[]'),
    'sources', coalesce((select jsonb_agg(x) from (
        select jsonb_build_object('source', coalesce(src_source,'direct'), 'medium', coalesce(src_medium,'none'),
               'campaign', src_campaign, 'visits', count(*), 'visitors', count(distinct (day, visitor))) x
        from app.visits where day >= d0
        group by coalesce(src_source,'direct'), coalesce(src_medium,'none'), src_campaign
        order by count(distinct (day, visitor)) desc limit 25) q), '[]'),
    'pages', coalesce((select jsonb_agg(x) from (
        select jsonb_build_object('path', path, 'visits', count(*)) x
        from app.visits where day >= d0
        group by path order by count(*) desc limit 15) q), '[]')
  );
end $$;
revoke all on function app.admin_visit_stats(int) from public, anon;
grant execute on function app.admin_visit_stats(int) to authenticated;

-- 023b: функцията `track` вика track_visit с ключа на услугата
grant execute on function app.track_visit(text,text,text,text,text,text,text,text,text) to service_role;
notify pgrst, 'reload schema';
