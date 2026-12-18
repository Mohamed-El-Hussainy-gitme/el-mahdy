-- ==============================================================================
-- MH EL MAHDY Store — Migration 00034: Independent Profit & Cost View Permission
-- Version   : 00034
-- Created   : 2026-12-18
-- Purpose   : Decouple profit & cost visibility from `can_manage_orders`:
--   1. Add `can_view_profit` (boolean NOT NULL DEFAULT false) on `public.custom_roles`
--      and enable it ONLY for the system Admin role (`مدير النظام (Admin)`).
--   2. Update `public.current_user_custom_role_permission()` to support `can_view_profit`.
--   3. Restrict all 3 profit/cost reporting RPCs together so direct PostgREST
--      calls cannot bypass the API/UI:
--        - public.rpt_profit(date, date, text, text)
--        - public.rpt_profit_invoices(date, date, text)
--        - public.rpt_profit_by_agent(date, date, text)
-- ==============================================================================

begin;

-- ── 1. Add independent `can_view_profit` column once (OFF by default) ──────
do $$
declare
  v_col_exists boolean;
begin
  select exists (
    select 1 from information_schema.columns
     where table_schema = 'public'
       and table_name   = 'custom_roles'
       and column_name  = 'can_view_profit'
  ) into v_col_exists;

  if not v_col_exists then
    alter table public.custom_roles
      add column can_view_profit boolean not null default false;

    -- One-time initial seed: enable ONLY for system Admin on first run
    update public.custom_roles
       set can_view_profit = (name_ar = 'مدير النظام (Admin)');
  else
    -- On re-runs, keep Admin enabled without resetting custom role grants
    update public.custom_roles
       set can_view_profit = true
     where name_ar = 'مدير النظام (Admin)'
       and can_view_profit = false;
  end if;
end $$;

-- ── 2. Support `can_view_profit` in current_user_custom_role_permission() ──────
create or replace function public.current_user_custom_role_permission(p_permission text)
returns boolean
language plpgsql
security definer
stable
set search_path = public
as $func$
declare
  v_result boolean := false;
begin
  select
    case p_permission
      when 'can_manage_products'   then cr.can_manage_products
      when 'can_manage_categories' then cr.can_manage_categories
      when 'can_manage_matrix'     then cr.can_manage_matrix
      when 'can_manage_orders'     then cr.can_manage_orders
      when 'can_receive_customers' then cr.can_receive_customers
      when 'can_manage_customers'  then cr.can_manage_customers
      when 'can_manage_shortages'  then cr.can_manage_shortages
      when 'can_manage_settings'   then cr.can_manage_settings
      when 'can_view_profit'       then cr.can_view_profit
      else false
    end into v_result
  from public.user_profiles up
  join public.custom_roles cr on up.custom_role_id = cr.id
  where up.auth_user_id = auth.uid()
    and up.is_active = true
  limit 1;

  return coalesce(v_result, false);
end;
$func$;

-- ── 3A. rpt_profit(): require admin or explicit `can_view_profit` ────────────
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
    or public.current_user_custom_role_permission('can_view_profit')
  ) then
    raise exception 'تقرير الأرباح والتكلفة متاح للمدير أو لمن عنده صلاحية عرض الأرباح والتكلفة فقط';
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

-- ── 3B. rpt_profit_invoices(): require admin or explicit `can_view_profit` ───
drop function if exists public.rpt_profit_invoices(date, date, text);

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
    or public.current_user_custom_role_permission('can_view_profit')
  ) then
    raise exception 'تقرير تفصيل الفواتير والأرباح متاح للمدير أو لمن عنده صلاحية عرض الأرباح والتكلفة فقط';
  end if;

  if p_basis not in ('event', 'sale') then
    raise exception 'أساس التاريخ غير صالح: %', p_basis;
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

-- ── 3C. rpt_profit_by_agent(): require admin or explicit `can_view_profit` ───
drop function if exists public.rpt_profit_by_agent(date, date, text);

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
    or public.current_user_custom_role_permission('can_view_profit')
  ) then
    raise exception 'تقرير ربح المناديب متاح للمدير أو لمن عنده صلاحية عرض الأرباح والتكلفة فقط';
  end if;

  if p_basis not in ('event', 'sale') then
    raise exception 'أساس التاريخ غير صالح: %', p_basis;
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

-- ── 3D. rpt_top_models(): include `can_view_profit` in full-scope access ─────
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
  v_full := (
    v_role = 'admin'
    or public.current_user_custom_role_permission('can_view_profit')
    or public.current_user_custom_role_permission('can_manage_orders')
  );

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

notify pgrst, 'reload schema';

commit;
