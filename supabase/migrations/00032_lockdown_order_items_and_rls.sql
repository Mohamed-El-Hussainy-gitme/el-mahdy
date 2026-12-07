-- ==============================================================================
-- MH EL MAHDY Store — Migration 00032: Lock Down order_items Cost Columns & RLS (Stage 3)
-- Version   : 00032
-- Created   : 2026-12-07
-- IMPORTANT : RUN ONLY AFTER Stage 2 (Vercel app code) is deployed live!
--   StoreContext.tsx must already select explicit non-cost columns from order_items
--   instead of order_items(*).
--
-- Changes:
--   1. Column-level REVOKE/GRANT on public.order_items to block cost_unit,
--      cost_captured_at, and cost_source from anon and authenticated roles
--   2. Drop overly permissive "Staff read order items" policy and enforce order-scoped RLS
--   3. Ensure public/anon cannot execute admin customer management RPCs
-- ==============================================================================

-- ── 1. Hide cost_unit, cost_captured_at, cost_source on public.order_items ─────
revoke select on public.order_items from anon, authenticated;

grant select (
  id,
  order_id,
  product_id,
  product_title,
  product_sku,
  model_id,
  quantity,
  returned_quantity,
  unit_price,
  subtotal,
  created_at
) on public.order_items to anon, authenticated;

-- ── 2. Scope order_items SELECT strictly to orders the caller can view ─────────
drop policy if exists "Staff read order items" on public.order_items;
drop policy if exists "Order items readable by order viewers" on public.order_items;

create policy "Order items readable by order viewers"
  on public.order_items for select
  to authenticated
  using (
    exists (
      select 1
        from public.orders
       where orders.id = order_items.order_id
    )
  );

-- ── 3. Ensure admin customer RPCs are revoked from PUBLIC and anon ─────────────
do $$
begin
  revoke all on function public.sp_admin_get_customers() from public, anon;
  grant execute on function public.sp_admin_get_customers() to authenticated, service_role;
exception when undefined_function then null;
end $$;

do $$
begin
  revoke all on function public.sp_admin_approve_customer(uuid) from public, anon;
  grant execute on function public.sp_admin_approve_customer(uuid) to authenticated, service_role;
exception when undefined_function then null;
end $$;

do $$
begin
  revoke all on function public.sp_admin_reject_customer(uuid, text) from public, anon;
  grant execute on function public.sp_admin_reject_customer(uuid, text) to authenticated, service_role;
exception when undefined_function then null;
end $$;

do $$
begin
  revoke all on function public.sp_admin_toggle_customer_status(uuid, boolean) from public, anon;
  grant execute on function public.sp_admin_toggle_customer_status(uuid, boolean) to authenticated, service_role;
exception when undefined_function then null;
end $$;

do $$
begin
  revoke all on function public.sp_admin_delete_customer(uuid) from public, anon;
  grant execute on function public.sp_admin_delete_customer(uuid) to authenticated, service_role;
exception when undefined_function then null;
end $$;

notify pgrst, 'reload schema';
