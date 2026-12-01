-- Обычный срок доставки сокращён до 6–8 дней.
alter table public.products
  alter column delivery_min_days set default 6,
  alter column delivery_max_days set default 8;

-- Товары, которые не настраивали вручную (стояли прежние дефолты 8/10).
update public.products
  set delivery_min_days = 6,
      delivery_max_days = 8
  where delivery_min_days = 8
    and delivery_max_days = 10;
