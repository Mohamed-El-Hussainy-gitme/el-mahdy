-- ==============================================================================
-- MH EL MAHDY Store — Migration 00031: Financial Consistency & Reporting RPCs (Stage 1)
-- Version   : 00031
-- Created   : 2026-12-07
-- Purpose   : Additive SQL updates (run BEFORE Stage 2 Vercel deploy):
--   1. Fix rpt_profit() bucket invoice count so return events in a separate bucket
--      do not double-count invoices (adds separate return_invoices column)
--   2. Add rpt_top_models(), rpt_sales_rep_financials(), rpt_customer_spend()
--      reading strictly from profit_events
--   3. Update sp_get_customer_orders() to return realized_revenue from profit_events
--      and returned_quantity on items
--   4. Guard handle_order_lifecycle() against confirming/delivering empty-item orders
-- ==============================================================================

-- ── 1. Update rpt_profit(): separate sale invoices vs return invoices ──────────
drop function if exists public.rpt_profit(date, date, text, text);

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
  return_invoices   integer,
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
      e.event_kind,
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
    count(distinct order_id) filter (where event_kind = 'sale')::integer   as invoices,
    count(distinct order_id) filter (where event_kind = 'return')::integer as return_invoices,
    sum(est)           as estimated_revenue
    from scoped
   group by 1
   order by 1;
end;
$$;

revoke all on function public.rpt_profit(date, date, text, text) from public, anon;
grant execute on function public.rpt_profit(date, date, text, text) to authenticated;

-- Also update rpt_sales_agent_revenue() with distinct sale_invoices vs return_invoices
drop function if exists public.rpt_sales_agent_revenue(date, date, text, text);

create or replace function public.rpt_sales_agent_revenue(
  p_from   date,
  p_to     date,
  p_bucket text default 'month',
  p_basis  text default 'event'
)
returns table (
  period_start    date,
  revenue         numeric,
  invoices        integer,
  return_invoices integer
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
      e.event_kind,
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
    count(distinct order_id) filter (where event_kind = 'sale')::integer   as invoices,
    count(distinct order_id) filter (where event_kind = 'return')::integer as return_invoices
    from scoped
   group by 1
   order by 1;
end;
$$;

revoke all on function public.rpt_sales_agent_revenue(date, date, text, text) from public, anon;
grant execute on function public.rpt_sales_agent_revenue(date, date, text, text) to authenticated;

-- ── 2. Top Ordered Models strictly from profit_events ──────────────────────────
create or replace function public.rpt_top_models(
  p_limit integer default 5
)
returns table (
  model_name text,
  quantity   integer,
  revenue    numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_role  text;
  v_my_id uuid;
  v_full  boolean;
begin
  v_role := public.current_user_role();
  v_full := (v_role = 'admin' or public.current_user_custom_role_permission('can_manage_orders'));

  if not (
    v_full
    or v_role = 'sales_agent'
    or public.current_user_custom_role_permission('can_receive_customers')
  ) then
    raise exception 'غير مصرح لك بعرض الموديلات الأكثر طلباً';
  end if;

  if not v_full then
    select id into v_my_id
      from public.user_profiles
     where auth_user_id = auth.uid() and is_active = true
     limit 1;
  end if;

  return query
  select
    mm.model_name,
    sum(case when e.event_kind = 'sale' then e.quantity else -e.quantity end)::integer as quantity,
    sum(e.revenue_delta) as revenue
    from public.profit_events e
    join public.order_items oi on oi.id = e.order_item_id
    join public.master_models mm on mm.id = oi.model_id
   where oi.model_id is not null
     and (v_full or e.sales_agent_id = v_my_id)
   group by mm.model_name
  having sum(case when e.event_kind = 'sale' then e.quantity else -e.quantity end) > 0
   order by quantity desc, revenue desc
   limit greatest(1, coalesce(p_limit, 5));
end;
$$;

revoke all on function public.rpt_top_models(integer) from public, anon;
grant execute on function public.rpt_top_models(integer) to authenticated;

-- ── 3. Sales Rep Financial Totals strictly from profit_events ──────────────────
create or replace function public.rpt_sales_rep_financials()
returns table (
  sales_agent_id uuid,
  net_revenue    numeric,
  sale_invoices  integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_role  text;
  v_my_id uuid;
  v_full  boolean;
begin
  v_role := public.current_user_role();
  v_full := (
    v_role = 'admin'
    or public.current_user_custom_role_permission('can_manage_orders')
    or public.current_user_custom_role_permission('can_manage_customers')
  );

  if not (
    v_full
    or v_role = 'sales_agent'
    or public.current_user_custom_role_permission('can_receive_customers')
  ) then
    raise exception 'غير مصرح لك بعرض مبيعات المناديب';
  end if;

  if not v_full then
    select id into v_my_id
      from public.user_profiles
     where auth_user_id = auth.uid() and is_active = true
     limit 1;
  end if;

  return query
  select
    e.sales_agent_id,
    sum(e.revenue_delta) as net_revenue,
    count(distinct e.order_id) filter (where e.event_kind = 'sale')::integer as sale_invoices
    from public.profit_events e
   where e.sales_agent_id is not null
     and (v_full or e.sales_agent_id = v_my_id)
   group by e.sales_agent_id;
end;
$$;

revoke all on function public.rpt_sales_rep_financials() from public, anon;
grant execute on function public.rpt_sales_rep_financials() to authenticated;

-- ── 4. Customer Realized Spend strictly from profit_events ─────────────────────
create or replace function public.rpt_customer_spend()
returns table (
  customer_id   uuid,
  net_revenue   numeric,
  sale_invoices integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_role  text;
  v_my_id uuid;
  v_full  boolean;
begin
  v_role := public.current_user_role();
  v_full := (
    v_role = 'admin'
    or public.current_user_custom_role_permission('can_manage_orders')
    or public.current_user_custom_role_permission('can_manage_customers')
  );

  if not (
    v_full
    or v_role = 'sales_agent'
    or public.current_user_custom_role_permission('can_receive_customers')
  ) then
    raise exception 'غير مصرح لك بعرض إنفاق العملاء';
  end if;

  if not v_full then
    select id into v_my_id
      from public.user_profiles
     where auth_user_id = auth.uid() and is_active = true
     limit 1;
  end if;

  return query
  select
    o.customer_id,
    sum(e.revenue_delta) as net_revenue,
    count(distinct e.order_id) filter (where e.event_kind = 'sale')::integer as sale_invoices
    from public.profit_events e
    join public.orders o on o.id = e.order_id
   where (v_full or e.sales_agent_id = v_my_id or o.sales_agent_id = v_my_id)
   group by o.customer_id;
end;
$$;

revoke all on function public.rpt_customer_spend() from public, anon;
grant execute on function public.rpt_customer_spend() to authenticated;

-- ── 5. Update sp_get_customer_orders() to return realized_revenue from profit_events ──
create or replace function public.sp_get_customer_orders(
  p_customer_id uuid,
  p_phone       text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_clean_phone text;
  v_orders      jsonb;
begin
  if p_customer_id is null or p_phone is null then
    return '[]'::jsonb;
  end if;

  v_clean_phone := public.normalize_phone(p_phone);

  if not exists (
    select 1 from public.user_profiles
    where id = p_customer_id
      and (phone = v_clean_phone or public.normalize_phone(phone) = v_clean_phone)
      and role = 'customer'
  ) then
    return '[]'::jsonb;
  end if;

  select coalesce(jsonb_agg(ord_json order by (ord_json->>'created_at') desc), '[]'::jsonb)
  into v_orders
  from (
    select jsonb_build_object(
      'id', o.id,
      'order_number', o.order_number,
      'customer_id', o.customer_id,
      'sales_agent_id', o.sales_agent_id,
      'status', o.status,
      'total_amount', o.total_amount,
      'realized_revenue', coalesce((
        select sum(pe.revenue_delta)
          from public.profit_events pe
         where pe.order_id = o.id
      ), 0),
      'shipping_address', o.shipping_address,
      'tracking_notes', o.tracking_notes,
      'carrier_name', o.carrier_name,
      'waybill_number', o.waybill_number,
      'notes', o.notes,
      'created_at', o.created_at,
      'confirmed_at', o.confirmed_at,
      'shipped_at', o.shipped_at,
      'delivered_at', o.delivered_at,
      'returned_at', o.returned_at,
      'items', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', oi.id,
          'order_id', oi.order_id,
          'product_id', oi.product_id,
          'product_title', coalesce(oi.product_title, p.title_ar, 'منتج'),
          'model_id', oi.model_id,
          'model_name', m.model_name,
          'quantity', oi.quantity,
          'returned_quantity', coalesce(oi.returned_quantity, 0),
          'unit_price', oi.unit_price,
          'subtotal', oi.subtotal
        ))
        from public.order_items oi
        left join public.products p on oi.product_id = p.id
        left join public.master_models m on oi.model_id = m.id
        where oi.order_id = o.id
      ), '[]'::jsonb)
    ) as ord_json
    from public.orders o
    where o.customer_id = p_customer_id
  ) sub;

  return v_orders;
end;
$$;

-- ── 6. Guard handle_order_lifecycle() against confirming/delivering 0-item orders ──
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
  if old.status = new.status then
    return new;
  end if;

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
    raise exception 'انتقال حالة طلب غير مسموح: % -> %.', old.status, new.status;
  end if;

  -- Prevent confirming or delivering an order with 0 items
  if (old.status = 'pending' and new.status = 'preparation')
     or (old.status = 'shipping' and new.status = 'delivered') then
    if not exists (select 1 from public.order_items where order_id = new.id) then
      raise exception 'لا يمكن تأكيد أو تسليم طلبية بدون بنود (0 أصناف). يرجى إضافة أصناف الطلبية أولاً.';
    end if;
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

  -- D. -> returned: Stamp returned_at, record remaining 'return' events, replenish remaining stock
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

notify pgrst, 'reload schema';
