-- PDD import v2: настройки расчёта, черновики карточек, скриншоты и ключи.
-- Доступ только через Edge Functions (service role); клиентских политик нет.
create table if not exists public.pdd_settings (
  id int primary key check (id = 1),
  data jsonb not null default '{}'::jsonb
);

create table if not exists public.pdd_imports (
  id bigint generated always as identity primary key,
  goods_id bigint unique,
  source text not null check (source in ('tmapi','jina','screenshot')),
  raw jsonb not null,
  ai jsonb,
  card jsonb,
  weight_kg numeric(8,3) check (weight_kg is null or weight_kg > 0),
  weight_source text check (weight_source in ('ai','category','manual')),
  product_id bigint references public.products(id) on delete set null,
  status text not null default 'draft' check (status in ('draft','published','deleted','error')),
  error text,
  created_by bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists pdd_imports_status_idx on public.pdd_imports(status, created_at desc);
create index if not exists pdd_imports_product_idx on public.pdd_imports(product_id);

-- Альбом Telegram приходит отдельными сообщениями; обрабатывает последнее.
create table if not exists public.pdd_shots (
  id bigint generated always as identity primary key,
  chat_id bigint not null,
  message_id bigint not null,
  media_group_id text,
  file_id text not null,
  caption text not null default '',
  processed boolean not null default false,
  created_at timestamptz not null default now(),
  unique(chat_id, message_id)
);
create index if not exists pdd_shots_pending_idx on public.pdd_shots(chat_id, processed, created_at);

-- Ключи TMAPI/Gemini. Env функции имеет приоритет; таблица нужна, чтобы менять ключ без redeploy.
create table if not exists public.pdd_secrets (
  name text primary key,
  value text not null
);

alter table public.pdd_settings enable row level security;
alter table public.pdd_imports enable row level security;
alter table public.pdd_shots enable row level security;
alter table public.pdd_secrets enable row level security;
revoke all on public.pdd_settings, public.pdd_imports, public.pdd_shots, public.pdd_secrets from anon, authenticated;
grant all on public.pdd_settings, public.pdd_imports, public.pdd_shots, public.pdd_secrets to service_role;
grant usage, select on sequence public.pdd_imports_id_seq to service_role;
grant usage, select on sequence public.pdd_shots_id_seq to service_role;

insert into public.pdd_settings(id, data) values (1, '{
  "rateCny": null,
  "rateUsd": null,
  "markupPct": 30,
  "cargoUsdPerKg": 9,
  "roundTo": 1000,
  "geminiModels": ["gemini-3.5-flash", "gemini-3.1-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-2.5-flash", "gemini-2.0-flash"],
  "visionModels": ["gemini-3.5-flash", "gemini-3.1-flash", "gemini-2.5-flash", "gemini-2.0-flash"]
}'::jsonb) on conflict (id) do nothing;

-- Ответ на предпросмотр PDD (например «вес 1.2») должен находить черновик.
alter table public.admin_messages drop constraint if exists admin_messages_kind_check;
alter table public.admin_messages add constraint admin_messages_kind_check check (kind in ('order','photo','receipt','pdd'));
