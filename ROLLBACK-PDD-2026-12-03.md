# Откат импорта PDD — 03.12.2026

## 1. Удалить 14 товаров и записи импорта

Выполнить в Supabase SQL Editor файл:

```
ROLLBACK-PDD-2026-12-03.sql
```

Он удаляет только товары с ID 70–83 и их строки в `pdd_imports`. Остальные товары, заказы, отзывы и клиенты не затрагиваются.

Перед импортом сделана копия таблицы товаров:

- таблица `public.products_backup_20261203` (31 строка на момент копии);
- JSON-копия: `C:\Users\rizoe\Projects\sandbox\backups\pdd-import-2026-12-03\products-backup.json`.

Если нужно вернуть всю таблицу товаров к состоянию до импорта (осторожно, это перезапишет все товары, созданные после):

```sql
begin;
delete from public.products;
insert into public.products select * from public.products_backup_20261203;
commit;
```

## 2. Откатить схему БД

Импорт добавил таблицы `pdd_settings`, `pdd_imports`, `pdd_shots`, `pdd_secrets` и изменил `admin_messages`.
Старые таблицы удалённого бота сохранены как `pdd_imports_legacy_20261023` и `pdd_shots_legacy_20261023`.

Полный откат схемы (после удаления товаров):

```sql
begin;
drop table if exists public.pdd_secrets;
drop table if exists public.pdd_settings;
drop table if exists public.pdd_shots;
drop table if exists public.pdd_imports;
alter table public.pdd_imports_legacy_20261023 rename to public.pdd_imports;
alter table public.pdd_shots_legacy_20261023 rename to public.pdd_shots;
alter table public.admin_messages drop constraint if exists admin_messages_kind_check;
alter table public.admin_messages add constraint admin_messages_kind_check check (kind in ('order','photo','receipt'));
delete from supabase_migrations.schema_migrations where version = '20261203120000';
commit;
```

## 3. Откатить код

До изменений: тег `pre-pdd-import-20261203` (коммит `528f028`).
После изменений: тег `pdd-import-20261203`.

```sh
git checkout pre-pdd-import-20261203
npx supabase functions deploy bot --project-ref wtfeujuyklteisnrqksl --no-verify-jwt --yes
npx supabase functions deploy admin --project-ref wtfeujuyklteisnrqksl --no-verify-jwt --yes
```

Затем вернуться в рабочую ветку:

```sh
git checkout pdd-import-v2
```

`admin.html` на Vercel не менялся, поэтому фронтенд откатывать не нужно.

## 4. Ключи

Ключи TMAPI/Gemini не были заданы (старые значения пустые). `pdd_secrets` при откате удаляется.
