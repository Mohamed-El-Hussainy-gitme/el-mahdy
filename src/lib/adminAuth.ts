import { NextRequest, NextResponse } from 'next/server';
import { createClient, SupabaseClient } from '@supabase/supabase-js';

export interface VerifiedStaffProfile {
  id: string;
  auth_user_id: string;
  role: string;
  full_name: string;
  email?: string | null;
  is_active: boolean;
  custom_role_id?: string | null;
  custom_role?: Record<string, any> | null;
}

export function getSupabaseAdmin(): SupabaseClient | null {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) {
    return null;
  }

  return createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

/**
 * Creates a Supabase client scoped to the caller's Bearer JWT so PostgreSQL
 * functions relying on auth.uid() (e.g. current_user_role() inside rpt_profit)
 * evaluate under the real authenticated user rather than service_role (where auth.uid() is NULL).
 */
export function getSupabaseForUser(token: string): SupabaseClient | null {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !anonKey) {
    return null;
  }

  return createClient(supabaseUrl, anonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
}

export type VerifyCallerResult =
  | {
      ok: true;
      profile: VerifiedStaffProfile;
      token: string;
      supabaseAdmin: SupabaseClient;
    }
  | {
      ok: false;
      response: NextResponse;
    };

/**
 * Verifies the caller purely from `Authorization: Bearer <token>`.
 * Rejects missing/invalid tokens (401), inactive or customer accounts (403),
 * and callers failing the permission predicate (403).
 * Never reads identity from x-staff-id headers, body.staffId, or query params.
 */
export async function verifyStaffCaller(
  request: NextRequest,
  allowed: (profile: VerifiedStaffProfile) => boolean,
  forbiddenMessage = 'صلاحية مرفوضة: حسابك لا يملك الصلاحية المطلوبة لهذا الإجراء'
): Promise<VerifyCallerResult> {
  const supabaseAdmin = getSupabaseAdmin();
  if (!supabaseAdmin) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: 'إعدادات قاعدة البيانات غير مكتملة في الخادم' },
        { status: 500 }
      ),
    };
  }

  const authHeader = request.headers.get('authorization');
  const token = authHeader?.replace(/^Bearer\s+/i, '').trim();

  if (!token) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: 'مطلوب تسجيل دخول' },
        { status: 401 }
      ),
    };
  }

  const {
    data: { user },
    error: authError,
  } = await supabaseAdmin.auth.getUser(token);

  if (authError || !user) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: 'جلسة غير صالحة أو منتهية' },
        { status: 401 }
      ),
    };
  }

  const { data: profile } = await supabaseAdmin
    .from('user_profiles')
    .select('id, auth_user_id, role, full_name, email, is_active, custom_role_id, custom_role:custom_roles(*)')
    .eq('auth_user_id', user.id)
    .maybeSingle();

  if (!profile || profile.is_active === false || profile.role === 'customer') {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: 'حساب غير مفعّل أو غير مصرح له بالدخول' },
        { status: 403 }
      ),
    };
  }

  // Ensure custom_role object is populated if custom_role_id exists
  const resolvedProfile: VerifiedStaffProfile = {
    ...(profile as any),
    custom_role: Array.isArray((profile as any).custom_role)
      ? (profile as any).custom_role[0] || null
      : (profile as any).custom_role || null,
  };

  if (!resolvedProfile.custom_role && resolvedProfile.custom_role_id) {
    const { data: crData } = await supabaseAdmin
      .from('custom_roles')
      .select('*')
      .eq('id', resolvedProfile.custom_role_id)
      .maybeSingle();
    if (crData) {
      resolvedProfile.custom_role = crData;
    }
  }

  if (!allowed(resolvedProfile)) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: forbiddenMessage },
        { status: 403 }
      ),
    };
  }

  return {
    ok: true,
    profile: resolvedProfile,
    token,
    supabaseAdmin,
  };
}

export function isAdminProfile(profile: VerifiedStaffProfile): boolean {
  return profile.role === 'admin';
}

export function canManageProductsProfile(profile: VerifiedStaffProfile): boolean {
  return profile.role === 'admin' || profile.custom_role?.can_manage_products === true;
}

export function canManageCategoriesProfile(profile: VerifiedStaffProfile): boolean {
  return profile.role === 'admin' || profile.custom_role?.can_manage_categories === true;
}

export function canManageOrdersProfile(profile: VerifiedStaffProfile): boolean {
  return (
    profile.role === 'admin' ||
    profile.role === 'sales_agent' ||
    profile.custom_role?.can_manage_orders === true ||
    profile.custom_role?.can_receive_customers === true
  );
}

export function canEditOrReturnOrdersAdminOrManager(profile: VerifiedStaffProfile): boolean {
  return profile.role === 'admin' || profile.custom_role?.can_manage_orders === true;
}

export function canViewProfitProfile(profile: VerifiedStaffProfile): boolean {
  return profile.role === 'admin' || profile.custom_role?.can_view_profit === true;
}

export function canViewFinancialReportProfile(profile: VerifiedStaffProfile): boolean {
  return (
    canViewProfitProfile(profile) ||
    profile.role === 'sales_agent' ||
    profile.custom_role?.can_receive_customers === true
  );
}

export function canViewOrdersProfile(profile: VerifiedStaffProfile): boolean {
  return (
    canManageOrdersProfile(profile) ||
    profile.role === 'warehouse_preparer' ||
    profile.role === 'warehouse'
  );
}
