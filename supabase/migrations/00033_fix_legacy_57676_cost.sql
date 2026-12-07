-- ==============================================================================
-- MH EL MAHDY Store — Migration 00033: Record documented cost for legacy 0-item order
-- Version   : 00033
-- Created   : 2026-12-07
-- Purpose   : Populate the documented cost (10,150.00 EGP) for legacy order
--             ORD-20261106-57676 (order_id: 3ebbf571-5816-4518-a19c-f89f00e7b67b,
--             SKU: LEGACY-57676) across both order_items and profit_events
--             inside a single atomic transaction while keeping profit_events
--             immutability trigger active before and after the correction.
-- ==============================================================================

begin;

-- 1. Update the synthetic legacy line item cost & source
update public.order_items
   set cost_unit   = 10150.00,
       cost_source = 'manual'
 where id          = '5d227bee-9f76-4d20-a937-6fdc6903bc09'
   and order_id    = '3ebbf571-5816-4518-a19c-f89f00e7b67b'
   and product_sku = 'LEGACY-57676';

-- 2. Temporarily lift immutability trigger ONLY for this single synthetic backfill row
alter table public.profit_events disable trigger trg_profit_events_immutable;

update public.profit_events
   set unit_cost   = 10150.00,
       cost_delta  = 10150.00,
       cost_source = 'manual',
       note        = 'تسوية فاتورة سابقة 0 أصناف (ORD-20261106-57676) — الإيراد 11227.50 والتكلفة اليدوية الموثقة 10150.00'
 where id            = '073b74b0-24af-4191-819d-8f8111be57ad'
   and order_id      = '3ebbf571-5816-4518-a19c-f89f00e7b67b'
   and order_item_id = '5d227bee-9f76-4d20-a937-6fdc6903bc09'
   and event_kind    = 'sale';

alter table public.profit_events enable trigger trg_profit_events_immutable;

-- 3. Verify profit_delta recomputed to 1,077.50 and trigger is re-enabled
do $$
declare
  v_profit  numeric(12,2);
  v_enabled "char";
begin
  select profit_delta
    into v_profit
    from public.profit_events
   where id = '073b74b0-24af-4191-819d-8f8111be57ad';

  if v_profit is distinct from 1077.50 then
    raise exception 'فشل التحقق من profit_delta المتوقع (1077.50)، القيمة الفعلية: %', v_profit;
  end if;

  select tgenabled
    into v_enabled
    from pg_trigger
   where tgrelid = 'public.profit_events'::regclass
     and tgname  = 'trg_profit_events_immutable';

  if v_enabled <> 'O' then
    raise exception 'فشل التحقق من إعادة تفعيل trg_profit_events_immutable (tgenabled=%)', v_enabled;
  end if;
end $$;

commit;
