-- ==============================================================================
-- MH EL MAHDY Store — Migration 00029: Profit Accounting System Foundation (Stage 1)
-- Version   : 00029
-- Created   : 2026-12-07
-- Purpose   : Additive, non-breaking SQL foundation for frozen-cost profit accounting:
--   1. Cost snapshot & returned_quantity columns on order_items
--   2. Append-only profit_events ledger with immutability trigger & strict RLS
--   3. Blocking cost-freeze function fn_freeze_order_item_costs() (rejects <=0/null cost)
--   4. Updated handle_order_lifecycle(): freezes cost on pending->preparation,
--      writes 'sale' event on shipping->delivered (Africa/Cairo), writes 'return'
--      event for remaining unreturned qty when transitioning to 'returned'
--   5. Updated generate_order_number() & sp_create_pending_order(): server-side
--      authoritative prices/totals and sequential ORD-YYYYMMDD-NNNNN numbers
--   6. sp_update_order_items(): preserves existing line costs, freezes new lines,
--      locks edits after shipping, handles deleted product_id safely via LEFT JOIN/nullif
--   7. sp_record_return(): partial/full line-level returns using original sale cost,
--      keeps operational status 'delivered' on partial return, sets 'returned' only
--      when all quantities across the order are returned
--   8. rpt_profit(), rpt_profit_invoices(), rpt_profit_by_agent(),
--      rpt_sales_agent_revenue() (Saturday-start weeks, Africa/Cairo, event/sale basis)
--   9. Backfill existing delivered/in-flight orders safely (LEFT JOIN -> estimated)
-- ==============================================================================

-- ── 1. Extend order_items with frozen cost & returned quantity ─────────────────
alter table public.order_items
  add column if not exists cost_unit         numeric(10,2) check (cost_unit >= 0),
  add column if not exists cost_captured_at  timestamptz,
  add column if not exists cost_source       text not null default 'product',
  add column if not exists returned_quantity integer not null default 0;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'order_items_cost_source_check'
  ) then
    alter table public.order_items
      add constraint order_items_cost_source_check
      check (cost_source in ('product', 'manual', 'estimated'));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'order_items_returned_nonneg_check'
  ) then
    alter table public.order_items
      add constraint order_items_returned_nonneg_check
      check (returned_quantity >= 0);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'order_items_returned_le_qty'
  ) then
    alter table public.order_items
      add constraint order_items_returned_le_qty
      check (returned_quantity <= quantity);
  end if;
end $$;

-- ── 2. Create append-only profit_events table ──────────────────────────────────
create table if not exists public.profit_events (
  id             uuid primary key default gen_random_uuid(),
  order_id       uuid not null references public.orders(id)      on delete restrict,
  order_item_id  uuid not null references public.order_items(id) on delete restrict,
  event_kind     text not null check (event_kind in ('sale', 'return')),
  quantity       integer not null check (quantity > 0),
  unit_price     numeric(10,2) not null check (unit_price >= 0),
  unit_cost      numeric(10,2) not null check (unit_cost >= 0),
  revenue_delta  numeric(12,2) not null,
  cost_delta     numeric(12,2) not null,
  profit_delta   numeric(12,2) generated always as (revenue_delta - cost_delta) stored,
  occurred_at    timestamptz not null,
  occurred_on    date not null,
  sale_date      date not null,
  cost_source    text not null check (cost_source in ('product', 'manual', 'estimated')),
  sales_agent_id uuid references public.user_profiles(id) on delete set null,
  note           text,
  created_at     timestamptz not null default now(),
  created_by     uuid,
  constraint profit_events_sign check (
       (event_kind = 'sale'   and revenue_delta >= 0 and cost_delta >= 0)
    or (event_kind = 'return' and revenue_delta <= 0 and cost_delta <= 0)
  )
);

create unique index if not exists profit_events_one_sale_per_line
  on public.profit_events (order_item_id) where event_kind = 'sale';
create index if not exists profit_events_occurred_on on public.profit_events (occurred_on);
create index if not exists profit_events_sale_date   on public.profit_events (sale_date);
create index if not exists profit_events_order       on public.profit_events (order_id);
create index if not exists profit_events_sales_agent on public.profit_events (sales_agent_id);

-- Immutability trigger: forbid UPDATE or DELETE on profit_events
create or replace function public.fn_profit_events_immutable()
returns trigger
language plpgsql
as $$
begin
  raise exception 'profit_events ملحق فقط: التعديل والحذف ممنوع (عملية %)', tg_op;
end;
$$;

drop trigger if exists trg_profit_events_immutable on public.profit_events;
create trigger trg_profit_events_immutable
before update or delete on public.profit_events
for each row execute function public.fn_profit_events_immutable();

alter table public.profit_events enable row level security;
revoke all on public.profit_events from anon, authenticated;

-- ── 3. Cost Freeze Helper (blocks confirmation if any product has cost <= 0/null) ──
create or replace function public.fn_freeze_order_item_costs(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_missing_title text;
begin
  -- Block confirmation if any unfrozen line item lacks a valid product or cost_price > 0
  select coalesce(oi.product_title, p.title_ar, coalesce(oi.product_id::text, 'بند غير معروف'))
    into v_missing_title
    from public.order_items oi
    left join public.products p on p.id = oi.product_id
   where oi.order_id = p_order_id
     and oi.cost_captured_at is null
     and (p.id is null or p.cost_price is null or p.cost_price <= 0)
   limit 1;

  if v_missing_title is not null then
    raise exception
      'لا يمكن تأكيد الطلب: المنتج (%) ليس له تكلفة شراء صالحة (يجب أن تكون التكلفة أكبر من 0). يرجى تحديث تكلفة المنتج أولاً.',
      v_missing_title;
  end if;

  update public.order_items oi
     set cost_unit        = p.cost_price,
         cost_captured_at = now(),
         cost_source      = 'product'
    from public.products p
   where oi.order_id = p_order_id
     and oi.product_id = p.id
     and oi.cost_captured_at is null;
end;
$$;

revoke all on function public.fn_freeze_order_item_costs(uuid) from public, anon, authenticated;
grant execute on function public.fn_freeze_order_item_costs(uuid) to service_role;

-- ── 4. Order Lifecycle Trigger: Freeze Cost, Sale Event, and Return Event ─────
create or replace function public.handle_order_lifecycle()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item      record;
  v_sale      record;
  v_remaining integer;
  v_valid     boolean;
  v_ret_ts    timestamptz;
  v_ret_date  date;
begin
  -- Guard: reject same-status no-ops silently
  if old.status = new.status then
    return new;
  end if;

  -- Validate allowed transitions (5 operational statuses only)
  v_valid := case
    when old.status = 'pending'     and new.status = 'preparation' then true
    when old.status = 'pending'     and new.status = 'returned'    then true
    when old.status = 'preparation' and new.status = 'shipping'    then true
    when old.status = 'preparation' and new.status = 'returned'    then true
    when old.status = 'shipping'    and new.status = 'delivered'   then true
    when old.status = 'shipping'    and new.status = 'returned'    then true
    when new.status = 'returned'                                   then true
    else false
  end;

  if not v_valid then
    raise exception
      'انتقال حالة طلب غير مسموح: % -> %.',
      old.status, new.status;
  end if;

  -- A. pending -> preparation: Stamp confirmed_at, freeze item costs, deduct matrix stock
  if old.status = 'pending' and new.status = 'preparation' then
    new.confirmed_at := coalesce(new.confirmed_at, now());
    perform public.fn_freeze_order_item_costs(new.id);

    for v_item in
      select product_id, model_id, quantity
        from public.order_items
       where order_id = new.id
    loop
      if v_item.model_id is not null then
        update public.product_model_matrix
           set stock_quantity = greatest(0, stock_quantity - v_item.quantity),
               stock_status   = case
                 when greatest(0, stock_quantity - v_item.quantity) = 0   then 'out_of_stock'
                 when greatest(0, stock_quantity - v_item.quantity) <= 10 then 'limited'
                 else 'in_stock'
               end,
               updated_at     = now()
         where product_id = v_item.product_id
           and model_id   = v_item.model_id;
      end if;
    end loop;
  end if;

  -- B. preparation -> shipping: Stamp shipped_at
  if old.status = 'preparation' and new.status = 'shipping' then
    new.shipped_at := coalesce(new.shipped_at, now());
  end if;

  -- C. shipping -> delivered: Stamp delivered_at & record 'sale' profit_events
  if old.status = 'shipping' and new.status = 'delivered' then
    new.delivered_at := coalesce(new.delivered_at, now());

    insert into public.profit_events (
      order_id, order_item_id, event_kind, quantity,
      unit_price, unit_cost, revenue_delta, cost_delta,
      occurred_at, occurred_on, sale_date, cost_source,
      sales_agent_id, created_by
    )
    select
      oi.order_id,
      oi.id,
      'sale',
      oi.quantity,
      oi.unit_price,
      coalesce(oi.cost_unit, 0),
      oi.quantity * oi.unit_price,
      oi.quantity * coalesce(oi.cost_unit, 0),
      new.delivered_at,
      (new.delivered_at at time zone 'Africa/Cairo')::date,
      (new.delivered_at at time zone 'Africa/Cairo')::date,
      coalesce(oi.cost_source, 'estimated'),
      new.sales_agent_id,
      auth.uid()
      from public.order_items oi
     where oi.order_id = new.id
    on conflict (order_item_id) where event_kind = 'sale' do nothing;
  end if;

  -- D. -> returned: Stamp returned_at, record remaining 'return' events (if delivered),
  --    and replenish only remaining unreturned stock (never double-returns after sp_record_return)
  if new.status = 'returned' and old.status <> 'returned' then
    v_ret_ts   := coalesce(new.returned_at, now());
    new.returned_at := v_ret_ts;
    v_ret_date := (v_ret_ts at time zone 'Africa/Cairo')::date;

    for v_item in
      select id, product_id, model_id, quantity, coalesce(returned_quantity, 0) as returned_quantity
        from public.order_items
       where order_id = new.id
    loop
      v_remaining := v_item.quantity - v_item.returned_quantity;

      if v_remaining > 0 then
        -- Check if a 'sale' profit event was recorded for this line
        select *
          into v_sale
          from public.profit_events
         where order_item_id = v_item.id
           and event_kind = 'sale'
         limit 1;

        if found then
          insert into public.profit_events (
            order_id, order_item_id, event_kind, quantity,
            unit_price, unit_cost, revenue_delta, cost_delta,
            occurred_at, occurred_on, sale_date, cost_source,
            sales_agent_id, note, created_by
          ) values (
            v_sale.order_id,
            v_sale.order_item_id,
            'return',
            v_remaining,
            v_sale.unit_price,
            v_sale.unit_cost,
            -1 * v_remaining * v_sale.unit_price,
            -1 * v_remaining * v_sale.unit_cost,
            v_ret_ts,
            v_ret_date,
            v_sale.sale_date,
            v_sale.cost_source,
            coalesce(v_sale.sales_agent_id, new.sales_agent_id),
            coalesce(nullif(trim(new.return_notes), ''), nullif(trim(new.return_reason), ''), 'مرتجع طلب كامل'),
            auth.uid()
          );
        end if;

        -- Replenish stock only if previously deducted (past pending) and model_id is used
        if old.status in ('preparation', 'shipping', 'delivered') and v_item.model_id is not null then
          update public.product_model_matrix
             set stock_quantity = stock_quantity + v_remaining,
                 stock_status   = case
                   when (stock_quantity + v_remaining) = 0   then 'out_of_stock'
                   when (stock_quantity + v_remaining) <= 10 then 'limited'
                   else 'in_stock'
                 end,
                 updated_at     = now()
           where product_id = v_item.product_id
             and model_id   = v_item.model_id;
        end if;

        -- Mark line fully returned if stock was deducted or sale event existed
        if old.status in ('preparation', 'shipping', 'delivered') or found then
          update public.order_items
             set returned_quantity = quantity
           where id = v_item.id;
        end if;
      end if;
    end loop;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_order_lifecycle on public.orders;
create trigger trg_order_lifecycle
before update on public.orders
for each row execute function public.handle_order_lifecycle();

-- ── 5. Sequential Cairo-date order numbering + server-side sp_create_pending_order ──
create or replace function public.generate_order_number()
returns trigger
language plpgsql
as $$
declare
  v_date_part text;
  v_seq       integer;
begin
  if new.order_number is null or trim(new.order_number) = '' then
    v_date_part := to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD');
    perform pg_advisory_xact_lock(hashtext('order_number_' || v_date_part));

    select coalesce(max(
      (regexp_match(order_number, 'ORD-\d{8}-(\d+)'))[1]::integer
    ), 0) + 1
      into v_seq
      from public.orders
     where order_number like 'ORD-' || v_date_part || '-%';

    new.order_number := 'ORD-' || v_date_part || '-' || lpad(v_seq::text, 5, '0');
  end if;
  return new;
end;
$$;

create or replace function public.sp_create_pending_order(
  p_customer_name    text,
  p_customer_phone   text,
  p_customer_company text default null,
  p_shipping_address text default null,
  p_notes            text default null,
  p_total_amount     numeric default 0,
  p_sales_agent_id   uuid default null,
  p_items            jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_customer_id     uuid;
  v_order_id        uuid;
  v_order_number    text;
  v_item            jsonb;
  v_final_rep_id    uuid;
  v_existing_rep_id uuid;
  v_prod_id         uuid;
  v_prod_price      numeric(10,2);
  v_prod_title      text;
  v_prod_sku        text;
  v_qty             integer;
  v_total           numeric(12,2);
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    return jsonb_build_object('success', false, 'message', 'لا يمكن إنشاء طلبية فارغة بدون منتجات');
  end if;

  -- 1. Find or create customer profile by phone
  select id, assigned_sales_rep_id
    into v_customer_id, v_existing_rep_id
    from public.user_profiles
   where phone = trim(p_customer_phone)
   limit 1;

  if v_existing_rep_id is not null then
    v_final_rep_id := v_existing_rep_id;
  elsif p_sales_agent_id is not null then
    v_final_rep_id := p_sales_agent_id;
  else
    v_final_rep_id := public.fn_get_least_loaded_sales_rep();
  end if;

  if v_customer_id is null then
    v_customer_id := gen_random_uuid();
    insert into public.user_profiles (
      id, full_name, phone, company_name, role, assigned_sales_rep_id, is_active
    ) values (
      v_customer_id,
      trim(p_customer_name),
      trim(p_customer_phone),
      nullif(trim(p_customer_company), ''),
      'customer',
      v_final_rep_id,
      true
    );
  else
    update public.user_profiles
       set full_name             = coalesce(nullif(trim(p_customer_name), ''), full_name),
           company_name          = coalesce(nullif(trim(p_customer_company), ''), company_name),
           assigned_sales_rep_id = coalesce(assigned_sales_rep_id, v_final_rep_id)
     where id = v_customer_id;
  end if;

  -- 2. Insert order with order_number = '' so trg_order_number assigns sequential ORD-YYYYMMDD-NNNNN
  v_order_id := gen_random_uuid();
  insert into public.orders (
    id, order_number, customer_id, sales_agent_id, status,
    total_amount, shipping_address, notes, created_at, updated_at
  ) values (
    v_order_id,
    '',
    v_customer_id,
    v_final_rep_id,
    'pending',
    0,
    p_shipping_address,
    p_notes,
    now(),
    now()
  )
  returning order_number into v_order_number;

  -- 3. Insert order items using authoritative products.price from DB (ignoring client price/total)
  for v_item in select * from jsonb_array_elements(p_items)
  loop
    v_prod_id := nullif(v_item->>'product_id', '')::uuid;
    v_qty     := greatest(1, coalesce((v_item->>'quantity')::integer, 1));

    select price, title_ar, sku
      into v_prod_price, v_prod_title, v_prod_sku
      from public.products
     where id = v_prod_id;

    if not found then
      raise exception 'المنتج غير موجود في قاعدة البيانات: %', coalesce(v_prod_id::text, 'null');
    end if;

    insert into public.order_items (
      id, order_id, product_id, model_id,
      product_title, product_sku,
      quantity, unit_price, subtotal
    ) values (
      coalesce(nullif(v_item->>'id', '')::uuid, gen_random_uuid()),
      v_order_id,
      v_prod_id,
      nullif(v_item->>'model_id', '')::uuid,
      v_prod_title,
      v_prod_sku,
      v_qty,
      v_prod_price,
      v_qty * v_prod_price
    );
  end loop;

  -- 4. Calculate total from inserted items
  select coalesce(sum(subtotal), 0)
    into v_total
    from public.order_items
   where order_id = v_order_id;

  update public.orders
     set total_amount = v_total,
         updated_at   = now()
   where id = v_order_id;

  return jsonb_build_object(
    'success', true,
    'order_id', v_order_id,
    'order_number', v_order_number,
    'customer_id', v_customer_id,
    'sales_agent_id', v_final_rep_id,
    'total_amount', v_total
  );
end;
$$;

-- ── 6. Single Authoritative Order Items Edit Function (pending & preparation only) ──
create or replace function public.sp_update_order_items(
  p_order_id uuid,
  p_items    jsonb,
  p_reason   text,
  p_actor    uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status       text;
  v_order_number text;
  v_prev_total   numeric(12,2);
  v_prev_count   integer;
  v_total        numeric(12,2);
  v_new_count    integer;
  v_bad_qty      boolean;
  v_bad_price    boolean;
  v_note_line    text;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    return jsonb_build_object('success', false, 'message', 'لا يمكن حفظ فاتورة فارغة بدون بنود');
  end if;

  select status, order_number, total_amount
    into v_status, v_order_number, v_prev_total
    from public.orders
   where id = p_order_id
     for update;

  if v_status is null then
    return jsonb_build_object('success', false, 'message', 'الطلب غير موجود');
  end if;

  if v_status not in ('pending', 'preparation') then
    return jsonb_build_object(
      'success', false,
      'message', 'لا يمكن تعديل بنود طلب بعد الشحن. سجّل مرتجعًا بدلًا من ذلك.'
    );
  end if;

  -- Validate quantities >= 1 and unit_price >= 0
  select exists (
    select 1 from jsonb_array_elements(p_items) x
     where coalesce((x->>'quantity')::integer, 0) < 1
  ) into v_bad_qty;
  if v_bad_qty then
    return jsonb_build_object('success', false, 'message', 'الكمية يجب أن تكون 1 على الأقل لكل بند');
  end if;

  select exists (
    select 1 from jsonb_array_elements(p_items) x
     where coalesce((x->>'unit_price')::numeric, -1) < 0
  ) into v_bad_price;
  if v_bad_price then
    return jsonb_build_object('success', false, 'message', 'سعر الوحدة لا يمكن أن يكون سالباً');
  end if;

  select count(*)::integer into v_prev_count
    from public.order_items where order_id = p_order_id;

  -- Drop removed lines
  delete from public.order_items oi
   where oi.order_id = p_order_id
     and not exists (
       select 1 from jsonb_array_elements(p_items) x
        where nullif(x->>'id', '')::uuid = oi.id
     );

  -- Upsert lines; preserve cost_unit & cost_captured_at on existing lines
  insert into public.order_items as oi (
    id, order_id, product_id, model_id,
    product_title, product_sku,
    quantity, unit_price, subtotal
  )
  select
    coalesce(nullif(x->>'id', '')::uuid, gen_random_uuid()),
    p_order_id,
    nullif(x->>'product_id', '')::uuid,
    nullif(x->>'model_id', '')::uuid,
    coalesce(nullif(x->>'product_title', ''), p.title_ar, 'منتج'),
    coalesce(nullif(x->>'product_sku', ''), p.sku, ''),
    (x->>'quantity')::integer,
    round((x->>'unit_price')::numeric, 2),
    (x->>'quantity')::integer * round((x->>'unit_price')::numeric, 2)
    from jsonb_array_elements(p_items) x
    left join public.products p on p.id = nullif(x->>'product_id', '')::uuid
  on conflict (id) do update
     set quantity   = excluded.quantity,
         unit_price = excluded.unit_price,
         subtotal   = excluded.subtotal;

  -- If already confirmed ('preparation'), freeze costs for newly added items (and block if cost <= 0/null)
  if v_status = 'preparation' then
    perform public.fn_freeze_order_item_costs(p_order_id);
  end if;

  select coalesce(sum(subtotal), 0), count(*)::integer
    into v_total, v_new_count
    from public.order_items
   where order_id = p_order_id;

  v_note_line := null;
  if nullif(trim(p_reason), '') is not null then
    v_note_line := '[تعديل فاتورة ' || to_char(now() at time zone 'Africa/Cairo', 'YYYY-MM-DD') || ']: ' || trim(p_reason);
  end if;

  update public.orders
     set total_amount = v_total,
         notes        = case
           when v_note_line is null then notes
           when notes is null or trim(notes) = '' then v_note_line
           else notes || E'\n' || v_note_line
         end,
         updated_at   = now()
   where id = p_order_id;

  -- Audit log inside transaction
  insert into public.audit_logs (
    action, actor_id, target_id, target_type, metadata, severity
  ) values (
    'order_items_updated',
    p_actor,
    p_order_id,
    'order',
    jsonb_build_object(
      'order_id', p_order_id,
      'order_number', v_order_number,
      'status', v_status,
      'previous_total', v_prev_total,
      'new_total', v_total,
      'previous_items_count', v_prev_count,
      'new_items_count', v_new_count,
      'edit_reason', coalesce(nullif(trim(p_reason), ''), 'تعديل فاتورة من لوحة التحكم')
    ),
    'info'
  );

  return jsonb_build_object(
    'success', true,
    'total_amount', v_total,
    'previous_total', v_prev_total
  );
end;
$$;

revoke all on function public.sp_update_order_items(uuid, jsonb, text, uuid) from public, anon, authenticated;
grant execute on function public.sp_update_order_items(uuid, jsonb, text, uuid) to service_role;

-- ── 7. Partial & Full Return Recording Procedure (negative events, Cairo date) ─
create or replace function public.sp_record_return(
  p_order_id uuid,
  p_lines    jsonb, -- [{order_item_id, qty}]
  p_reason   text,
  p_actor    uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order        record;
  v_line         record;
  v_item         record;
  v_sale         record;
  v_now          timestamptz := now();
  v_cairo_date   date := (now() at time zone 'Africa/Cairo')::date;
  v_unreturned   integer;
  v_total_ret_rev numeric(12,2) := 0;
  v_total_ret_prf numeric(12,2) := 0;
  v_reason_text  text;
  v_note_line    text;
begin
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    return jsonb_build_object('success', false, 'message', 'يرجى تحديد بند واحد على الأقل للمرتجع');
  end if;

  select * into v_order
    from public.orders
   where id = p_order_id
     for update;

  if not found then
    return jsonb_build_object('success', false, 'message', 'الطلب غير موجود');
  end if;

  if v_order.status <> 'delivered' then
    return jsonb_build_object(
      'success', false,
      'message', 'يمكن تسجيل مرتجع مالي جزئي أو كلي فقط للطلبات التي تم تسليمها.'
    );
  end if;

  v_reason_text := coalesce(nullif(trim(p_reason), ''), 'مرتجع على الفاتورة');

  for v_line in
    select
      order_item_id,
      sum(qty)::integer as qty
      from jsonb_to_recordset(p_lines) as r(order_item_id uuid, qty integer)
     group by order_item_id
  loop
    if v_line.order_item_id is null or coalesce(v_line.qty, 0) <= 0 then
      raise exception 'كمية المرتجع يجب أن تكون أكبر من صفر لكل بند محدد';
    end if;

    select * into v_item
      from public.order_items
     where id = v_line.order_item_id
       and order_id = p_order_id
       for update;

    if not found then
      raise exception 'البند (%) غير تابع لهذا الطلب', v_line.order_item_id;
    end if;

    if (coalesce(v_item.returned_quantity, 0) + v_line.qty) > v_item.quantity then
      raise exception 'كمية المرتجع المطلوبة تتجاوز المتاح للاسترجاع للبند (%)', coalesce(v_item.product_title, v_item.id::text);
    end if;

    select * into v_sale
      from public.profit_events
     where order_item_id = v_item.id
       and event_kind = 'sale'
     limit 1;

    if not found then
      raise exception 'لا يوجد حدث بيع مسجل للبند (%)', coalesce(v_item.product_title, v_item.id::text);
    end if;

    -- Write negative return event using original sale price, frozen cost, and original sale_date
    insert into public.profit_events (
      order_id, order_item_id, event_kind, quantity,
      unit_price, unit_cost, revenue_delta, cost_delta,
      occurred_at, occurred_on, sale_date, cost_source,
      sales_agent_id, note, created_by
    ) values (
      v_sale.order_id,
      v_sale.order_item_id,
      'return',
      v_line.qty,
      v_sale.unit_price,
      v_sale.unit_cost,
      -1 * v_line.qty * v_sale.unit_price,
      -1 * v_line.qty * v_sale.unit_cost,
      v_now,
      v_cairo_date,
      v_sale.sale_date,
      v_sale.cost_source,
      coalesce(v_sale.sales_agent_id, v_order.sales_agent_id),
      v_reason_text,
      p_actor
    );

    v_total_ret_rev := v_total_ret_rev + (v_line.qty * v_sale.unit_price);
    v_total_ret_prf := v_total_ret_prf + (v_line.qty * (v_sale.unit_price - v_sale.unit_cost));

    update public.order_items
       set returned_quantity = returned_quantity + v_line.qty
     where id = v_item.id;

    -- Replenish matrix stock ONLY if model_id is not null
    if v_item.model_id is not null then
      update public.product_model_matrix
         set stock_quantity = stock_quantity + v_line.qty,
             stock_status   = case
               when (stock_quantity + v_line.qty) = 0   then 'out_of_stock'
               when (stock_quantity + v_line.qty) <= 10 then 'limited'
               else 'in_stock'
             end,
             updated_at     = now()
       where product_id = v_item.product_id
         and model_id   = v_item.model_id;
    end if;
  end loop;

  -- Check if ANY quantity remains unreturned on the order
  select coalesce(sum(quantity - returned_quantity), 0)::integer
    into v_unreturned
    from public.order_items
   where order_id = p_order_id;

  v_note_line := '[مرتجع ' || to_char(v_cairo_date, 'YYYY-MM-DD') || ']: ' || v_reason_text;

  if v_unreturned = 0 then
    -- All items returned -> transition operational status to 'returned'
    -- (Trigger sees remaining=0 for all lines, so no duplicate events/stock)
    update public.orders
       set status       = 'returned',
           returned_at  = coalesce(returned_at, v_now),
           return_notes = case
             when return_notes is null or trim(return_notes) = '' then v_note_line
             else return_notes || E'\n' || v_note_line
           end,
           updated_at   = v_now
     where id = p_order_id;
  else
    -- Partial return -> keep operational status 'delivered' so financial filters/status don't double-count
    update public.orders
       set return_notes = case
             when return_notes is null or trim(return_notes) = '' then v_note_line
             else return_notes || E'\n' || v_note_line
           end,
           updated_at   = v_now
     where id = p_order_id;
  end if;

  insert into public.audit_logs (
    action, actor_id, target_id, target_type, metadata, severity
  ) values (
    'order_return_recorded',
    p_actor,
    p_order_id,
    'order',
    jsonb_build_object(
      'order_id', p_order_id,
      'order_number', v_order.order_number,
      'returned_all', (v_unreturned = 0),
      'returned_revenue', v_total_ret_rev,
      'returned_profit', v_total_ret_prf,
      'reason', v_reason_text,
      'lines', p_lines
    ),
    'info'
  );

  return jsonb_build_object(
    'success', true,
    'returned_all', (v_unreturned = 0),
    'order_status', case when v_unreturned = 0 then 'returned' else 'delivered' end,
    'returned_revenue', v_total_ret_rev,
    'returned_profit', v_total_ret_prf
  );
end;
$$;

revoke all on function public.sp_record_return(uuid, jsonb, text, uuid) from public, anon, authenticated;
grant execute on function public.sp_record_return(uuid, jsonb, text, uuid) to service_role;

-- ── 8. Profit Reporting Functions (called with user JWT session, not service key) ──

-- 8A. Main Period Aggregation Report (Admin or can_manage_orders only)
create or replace function public.rpt_profit(
  p_from   date,
  p_to     date,
  p_bucket text default 'month',   -- day | week | month | year
  p_basis  text default 'event'    -- event | sale
)
returns table (
  period_start      date,
  revenue           numeric,
  cost              numeric,
  profit            numeric,
  invoices          integer,
  estimated_revenue numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not (
    public.current_user_role() = 'admin'
    or public.current_user_custom_role_permission('can_manage_orders')
  ) then
    raise exception 'تقرير الربح متاح للمدير أو لمن عنده صلاحية إدارة الطلبات';
  end if;

  if p_bucket not in ('day', 'week', 'month', 'year') then
    raise exception 'قيمة التجميع غير صالحة: %', p_bucket;
  end if;

  if p_basis not in ('event', 'sale') then
    raise exception 'أساس التاريخ غير صالح: %', p_basis;
  end if;

  return query
  with scoped as (
    select
      case p_basis when 'sale' then e.sale_date else e.occurred_on end as d,
      e.revenue_delta,
      e.cost_delta,
      e.order_id,
      case when e.cost_source = 'estimated' then e.revenue_delta else 0 end as est
      from public.profit_events e
     where case p_basis when 'sale' then e.sale_date else e.occurred_on end
           between p_from and p_to
  )
  select
    case p_bucket
      when 'day'   then d
      when 'week'  then d - ((extract(dow from d)::integer + 1) % 7) -- Saturday week start
      when 'month' then date_trunc('month', d)::date
      when 'year'  then date_trunc('year',  d)::date
    end as period_start,
    sum(revenue_delta) as revenue,
    sum(cost_delta)    as cost,
    sum(revenue_delta) - sum(cost_delta) as profit,
    count(distinct order_id)::integer as invoices,
    sum(est)           as estimated_revenue
    from scoped
   group by 1
   order by 1;
end;
$$;

revoke all on function public.rpt_profit(date, date, text, text) from public, anon;
grant execute on function public.rpt_profit(date, date, text, text) to authenticated;

-- 8B. Invoice-level Profit Breakdown (Admin or can_manage_orders only)
create or replace function public.rpt_profit_invoices(
  p_from  date,
  p_to    date,
  p_basis text default 'event'
)
returns table (
  order_id          uuid,
  order_number      text,
  customer_name     text,
  sales_agent_name  text,
  status            text,
  delivered_at      timestamptz,
  returned_at       timestamptz,
  deposit_amount    numeric,
  revenue           numeric,
  cost              numeric,
  profit            numeric,
  estimated_revenue numeric,
  return_events     integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not (
    public.current_user_role() = 'admin'
    or public.current_user_custom_role_permission('can_manage_orders')
  ) then
    raise exception 'تقرير تفصيل الفواتير متاح للمدير أو لمن عنده صلاحية إدارة الطلبات';
  end if;

  return query
  select
    o.id as order_id,
    o.order_number,
    coalesce(cust.full_name, 'عميل') as customer_name,
    coalesce(rep.full_name, 'غير معين') as sales_agent_name,
    o.status,
    o.delivered_at,
    o.returned_at,
    coalesce(o.deposit_amount, 0) as deposit_amount,
    sum(e.revenue_delta) as revenue,
    sum(e.cost_delta)    as cost,
    sum(e.profit_delta)  as profit,
    sum(case when e.cost_source = 'estimated' then e.revenue_delta else 0 end) as estimated_revenue,
    count(*) filter (where e.event_kind = 'return')::integer as return_events
    from public.profit_events e
    join public.orders o on o.id = e.order_id
    left join public.user_profiles cust on cust.id = o.customer_id
    left join public.user_profiles rep  on rep.id  = coalesce(e.sales_agent_id, o.sales_agent_id)
   where case p_basis when 'sale' then e.sale_date else e.occurred_on end
         between p_from and p_to
   group by o.id, o.order_number, cust.full_name, rep.full_name, o.status, o.delivered_at, o.returned_at, o.deposit_amount
   order by o.delivered_at desc nulls last;
end;
$$;

revoke all on function public.rpt_profit_invoices(date, date, text) from public, anon;
grant execute on function public.rpt_profit_invoices(date, date, text) to authenticated;

-- 8C. Sales-Agent Profit Breakdown (Admin or can_manage_orders only)
create or replace function public.rpt_profit_by_agent(
  p_from  date,
  p_to    date,
  p_basis text default 'event'
)
returns table (
  sales_agent_id   uuid,
  sales_agent_name text,
  revenue          numeric,
  cost             numeric,
  profit           numeric,
  invoices         integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not (
    public.current_user_role() = 'admin'
    or public.current_user_custom_role_permission('can_manage_orders')
  ) then
    raise exception 'تقرير ربح المناديب متاح للمدير أو لمن عنده صلاحية إدارة الطلبات';
  end if;

  return query
  select
    e.sales_agent_id,
    coalesce(rep.full_name, 'غير مخصص لمندوب') as sales_agent_name,
    sum(e.revenue_delta) as revenue,
    sum(e.cost_delta)    as cost,
    sum(e.profit_delta)  as profit,
    count(distinct e.order_id)::integer as invoices
    from public.profit_events e
    left join public.user_profiles rep on rep.id = e.sales_agent_id
   where case p_basis when 'sale' then e.sale_date else e.occurred_on end
         between p_from and p_to
   group by e.sales_agent_id, rep.full_name
   order by profit desc;
end;
$$;

revoke all on function public.rpt_profit_by_agent(date, date, text) from public, anon;
grant execute on function public.rpt_profit_by_agent(date, date, text) to authenticated;

-- 8D. Sales-Agent Own Revenue Summary (for sales_agent / can_receive_customers — NO cost or profit!)
create or replace function public.rpt_sales_agent_revenue(
  p_from   date,
  p_to     date,
  p_bucket text default 'month',
  p_basis  text default 'event'
)
returns table (
  period_start date,
  revenue      numeric,
  invoices     integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_my_id uuid;
begin
  if not (
    public.current_user_role() in ('admin', 'sales_agent')
    or public.current_user_custom_role_permission('can_manage_orders')
    or public.current_user_custom_role_permission('can_receive_customers')
  ) then
    raise exception 'غير مصرح لك بعرض ملخص المبيعات';
  end if;

  select id into v_my_id
    from public.user_profiles
   where auth_user_id = auth.uid()
     and is_active = true
   limit 1;

  if v_my_id is null then
    raise exception 'ملف الموظف غير مفعّل';
  end if;

  return query
  with scoped as (
    select
      case p_basis when 'sale' then e.sale_date else e.occurred_on end as d,
      e.revenue_delta,
      e.order_id
      from public.profit_events e
     where e.sales_agent_id = v_my_id
       and case p_basis when 'sale' then e.sale_date else e.occurred_on end
           between p_from and p_to
  )
  select
    case p_bucket
      when 'day'   then d
      when 'week'  then d - ((extract(dow from d)::integer + 1) % 7)
      when 'month' then date_trunc('month', d)::date
      when 'year'  then date_trunc('year',  d)::date
    end as period_start,
    sum(revenue_delta) as revenue,
    count(distinct order_id)::integer as invoices
    from scoped
   group by 1
   order by 1;
end;
$$;

revoke all on function public.rpt_sales_agent_revenue(date, date, text, text) from public, anon;
grant execute on function public.rpt_sales_agent_revenue(date, date, text, text) to authenticated;

-- ── 9. Backfill Existing Orders & Delivered Profit Events ─────────────────────
-- A. Freeze cost on existing 'delivered' orders (marked 'estimated' per Decision #3;
--    LEFT JOIN handles orphan items whose product_id became NULL safely -> cost 0)
update public.order_items oi
   set cost_unit        = coalesce(src.prod_cost, 0),
       cost_captured_at = coalesce(src.cap_at, now()),
       cost_source      = 'estimated'
  from (
    select
      oi2.id as item_id,
      p.cost_price as prod_cost,
      coalesce(o.confirmed_at, o.delivered_at, o.created_at, now()) as cap_at
      from public.order_items oi2
      join public.orders o on o.id = oi2.order_id
      left join public.products p on p.id = oi2.product_id
     where o.status = 'delivered'
       and oi2.cost_captured_at is null
  ) src
 where oi.id = src.item_id;

-- B. Freeze cost on existing in-flight 'preparation' / 'shipping' orders so upcoming deliveries work
update public.order_items oi
   set cost_unit        = coalesce(src.prod_cost, 0),
       cost_captured_at = coalesce(src.cap_at, now()),
       cost_source      = case
         when src.has_valid_cost then 'product'
         else 'estimated'
       end
  from (
    select
      oi2.id as item_id,
      p.cost_price as prod_cost,
      (p.id is not null and coalesce(p.cost_price, 0) > 0) as has_valid_cost,
      coalesce(o.confirmed_at, o.created_at, now()) as cap_at
      from public.order_items oi2
      join public.orders o on o.id = oi2.order_id
      left join public.products p on p.id = oi2.product_id
     where o.status in ('preparation', 'shipping')
       and oi2.cost_captured_at is null
  ) src
 where oi.id = src.item_id;

-- C. Insert 'sale' profit_events for all existing 'delivered' orders (Cairo date)
insert into public.profit_events (
  order_id, order_item_id, event_kind, quantity,
  unit_price, unit_cost, revenue_delta, cost_delta,
  occurred_at, occurred_on, sale_date, cost_source,
  sales_agent_id, note
)
select
  oi.order_id,
  oi.id,
  'sale',
  oi.quantity,
  oi.unit_price,
  coalesce(oi.cost_unit, 0),
  oi.quantity * oi.unit_price,
  oi.quantity * coalesce(oi.cost_unit, 0),
  coalesce(o.delivered_at, o.created_at, now()),
  (coalesce(o.delivered_at, o.created_at, now()) at time zone 'Africa/Cairo')::date,
  (coalesce(o.delivered_at, o.created_at, now()) at time zone 'Africa/Cairo')::date,
  coalesce(oi.cost_source, 'estimated'),
  o.sales_agent_id,
  'ترحيل تاريخي لفاتورة سابقة (estimated)'
  from public.order_items oi
  join public.orders o on o.id = oi.order_id
 where o.status = 'delivered'
on conflict (order_item_id) where event_kind = 'sale' do nothing;

notify pgrst, 'reload schema';
