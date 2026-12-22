-- ==============================================================================
-- MH EL MAHDY Store — Migration 00035: Single-row JSONB RPC for product_categories
-- Version   : 00035
-- Created   : 2026-12-22
-- Purpose   : Avoid PostgREST 1000-row cap when fetching product ↔ category links.
--             Returns one JSONB object: { "<product_id>": ["<category_id>", ...] }
--             No RLS or data changes.
-- ==============================================================================

create or replace function public.catalogue_links()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(jsonb_object_agg(product_id::text, cats), '{}'::jsonb)
  from (
    select
      product_id,
      jsonb_agg(category_id order by category_id) as cats
    from public.product_categories
    group by product_id
  ) s;
$$;

revoke all on function public.catalogue_links() from public;
grant execute on function public.catalogue_links() to anon, authenticated;
