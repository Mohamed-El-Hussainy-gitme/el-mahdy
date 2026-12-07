-- ==============================================================================
-- MH EL MAHDY Store — Migration 00030: Access Control Lockdown (Stage 3)
-- Version   : 00030
-- Created   : 2026-12-07
-- IMPORTANT : RUN ONLY AFTER Stage 2 (Vercel app code) is deployed live!
--   Because StoreContext.tsx must already be using the explicit public column
--   list (without cost_price) and GET /api/admin/products for admin costs,
--   and all admin fetch calls must already send Authorization: Bearer <token>.
--
-- Changes:
--   1. Column-level REVOKE/GRANT on public.products to block cost_price from anon/authenticated
--   2. Restrict user_profiles SELECT RLS policies strictly to authenticated roles
--   3. Revoke anon execute access on admin-only customer management RPCs
-- ==============================================================================

-- ── 1. Hide products.cost_price from anon and authenticated roles ──────────────
revoke select on public.products from anon, authenticated;

grant select (
  id,
  sku,
  title_ar,
  description_ar,
  image_url,
  gallery_urls,
  price,
  is_exchange_only,
  is_featured,
  is_active,
  has_compatibility_matrix,
  created_at,
  updated_at
) on public.products to anon, authenticated;

-- ── 2. Tighten user_profiles RLS so anon cannot enumerate staff or customers ───
drop policy if exists "Allow reading customer profiles" on public.user_profiles;
drop policy if exists "Public can read active sales reps" on public.user_profiles;
drop policy if exists "Managers can view customers" on public.user_profiles;
drop policy if exists "Public read customer profiles" on public.user_profiles;

-- Authenticated staff/admins can read customer profiles
create policy "Allow reading customer profiles"
  on public.user_profiles for select
  to authenticated
  using (
    role = 'customer'
    and (
      public.current_user_role() in ('admin', 'sales_agent', 'warehouse_preparer')
      or public.current_user_custom_role_permission('can_manage_customers')
      or public.current_user_custom_role_permission('can_receive_customers')
    )
  );

-- Authenticated users/staff can read active sales reps (public signup uses sp_get_active_sales_reps RPC)
create policy "Public can read active sales reps"
  on public.user_profiles for select
  to authenticated
  using (
    coalesce(is_active, true) = true
    and (
      role in ('sales_agent', 'admin')
      or exists (
        select 1 from public.custom_roles cr
         where cr.id = user_profiles.custom_role_id
           and cr.can_receive_customers = true
      )
    )
  );

-- Custom roles with customer permissions (authenticated only)
create policy "Managers can view customers"
  on public.user_profiles for select
  to authenticated
  using (
    public.current_user_custom_role_permission('can_manage_customers')
    or public.current_user_custom_role_permission('can_receive_customers')
  );

-- ── 3. Revoke public/anon execute on admin-only customer RPCs ──────────────────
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
