-- 015 · Откъде идва заявката
--
-- Сайтът записва източника при създаване на преписката, а панелът го показва
-- в „Откъде идват заявките“. Колоните липсваха: таблицата стоеше празна, а
-- страницата съобщаваше погрешно, че черновата не е записана.
-- Приложено в живата база на 22.12.2026. По-старите преписки остават без източник.

alter table app.matters
  add column if not exists src_source   text,
  add column if not exists src_medium   text,
  add column if not exists src_campaign text,
  add column if not exists src_referrer text;
notify pgrst, 'reload schema';
