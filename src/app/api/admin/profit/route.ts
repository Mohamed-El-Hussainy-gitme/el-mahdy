import { NextRequest, NextResponse } from 'next/server';
import {
  verifyStaffCaller,
  canViewProfitProfile,
  canViewFinancialReportProfile,
  getSupabaseForUser,
} from '@/lib/adminAuth';
import { ProfitBasis, ProfitBucket } from '@/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const VALID_BUCKETS: ProfitBucket[] = ['day', 'week', 'month', 'year'];
const VALID_BASES: ProfitBasis[] = ['event', 'sale'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function getCairoTodayIso(): string {
  // Format current date strictly in Africa/Cairo timezone as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function getCairoMonthStartIso(todayIso: string): string {
  return `${todayIso.slice(0, 7)}-01`;
}

export async function GET(req: NextRequest) {
  try {
    // 1. Authenticate purely from Bearer JWT and require profit permission or sales rep scope
    const auth = await verifyStaffCaller(
      req,
      canViewFinancialReportProfile,
      'تقرير الأرباح والمبيعات متاح للمدير أو لمن عنده صلاحية عرض الأرباح والتكلفة أو مناديب المبيعات المصرح لهم فقط'
    );
    if (!auth.ok) return auth.response;
    const { profile, token } = auth;

    // 2. Validate non-ID date/bucket/basis query parameters
    const { searchParams } = new URL(req.url);
    const todayIso = getCairoTodayIso();
    const fromParam = searchParams.get('from') || getCairoMonthStartIso(todayIso);
    const toParam = searchParams.get('to') || todayIso;
    const bucketParam = (searchParams.get('bucket') || 'month') as ProfitBucket;
    const basisParam = (searchParams.get('basis') || 'event') as ProfitBasis;

    if (!DATE_RE.test(fromParam) || !DATE_RE.test(toParam)) {
      return NextResponse.json(
        { success: false, error: 'صيغة التاريخ غير صالحة (المطلوب YYYY-MM-DD)' },
        { status: 400 }
      );
    }

    if (!VALID_BUCKETS.includes(bucketParam) || !VALID_BASES.includes(basisParam)) {
      return NextResponse.json(
        { success: false, error: 'معاملات التجميع غير صالحة' },
        { status: 400 }
      );
    }

    // 3. Call PostgreSQL reporting RPCs using the USER's JWT session (so auth.uid() is populated!)
    const supabaseUser = getSupabaseForUser(token);
    if (!supabaseUser) {
      return NextResponse.json(
        { success: false, error: 'إعدادات المصادقة غير مكتملة' },
        { status: 500 }
      );
    }

    const hasFullProfitAccess = canViewProfitProfile(profile);

    if (hasFullProfitAccess) {
      const [periodsRes, invoicesRes, agentsRes, topModelsRes] = await Promise.all([
        supabaseUser.rpc('rpt_profit', {
          p_from: fromParam,
          p_to: toParam,
          p_bucket: bucketParam,
          p_basis: basisParam,
        }),
        supabaseUser.rpc('rpt_profit_invoices', {
          p_from: fromParam,
          p_to: toParam,
          p_basis: basisParam,
        }),
        supabaseUser.rpc('rpt_profit_by_agent', {
          p_from: fromParam,
          p_to: toParam,
          p_basis: basisParam,
        }),
        supabaseUser.rpc('rpt_top_models', { p_limit: 5 }),
      ]);

      const rpcError = periodsRes.error || invoicesRes.error || agentsRes.error || topModelsRes.error;
      if (rpcError) {
        console.error('profit report RPC error:', rpcError);
        return NextResponse.json(
          { success: false, error: rpcError.message },
          { status: 403 }
        );
      }

      const periods = (periodsRes.data || []).map((r: any) => ({
        period_start: String(r.period_start),
        revenue: Number(r.revenue) || 0,
        cost: Number(r.cost) || 0,
        profit: Number(r.profit) || 0,
        invoices: Number(r.invoices) || 0,
        return_invoices: Number(r.return_invoices) || 0,
        estimated_revenue: Number(r.estimated_revenue) || 0,
      }));

      const invoices = (invoicesRes.data || []).map((r: any) => ({
        order_id: String(r.order_id),
        order_number: String(r.order_number || ''),
        customer_name: String(r.customer_name || 'عميل'),
        sales_agent_name: String(r.sales_agent_name || 'غير معين'),
        status: String(r.status || ''),
        delivered_at: r.delivered_at || undefined,
        returned_at: r.returned_at || undefined,
        deposit_amount: Number(r.deposit_amount) || 0,
        revenue: Number(r.revenue) || 0,
        cost: Number(r.cost) || 0,
        profit: Number(r.profit) || 0,
        estimated_revenue: Number(r.estimated_revenue) || 0,
        return_events: Number(r.return_events) || 0,
      }));

      const byAgent = (agentsRes.data || []).map((r: any) => ({
        sales_agent_id: r.sales_agent_id ? String(r.sales_agent_id) : null,
        sales_agent_name: String(r.sales_agent_name || 'غير مخصص لمندوب'),
        revenue: Number(r.revenue) || 0,
        cost: Number(r.cost) || 0,
        profit: Number(r.profit) || 0,
        invoices: Number(r.invoices) || 0,
      }));

      const topModels = (topModelsRes.data || []).map((r: any) => ({
        modelName: String(r.model_name || ''),
        quantity: Number(r.quantity) || 0,
        revenue: Number(r.revenue) || 0,
      }));

      const summary = periods.reduce(
        (
          acc: {
            revenue: number;
            cost: number;
            profit: number;
            estimated_revenue: number;
            invoices: number;
            return_invoices: number;
            active_orders: number;
          },
          row: any
        ) => ({
          revenue: acc.revenue + row.revenue,
          cost: acc.cost + row.cost,
          profit: acc.profit + row.profit,
          estimated_revenue: acc.estimated_revenue + row.estimated_revenue,
          invoices: acc.invoices + row.invoices,
          return_invoices: acc.return_invoices + (row.return_invoices || 0),
          active_orders: invoices.length,
        }),
        {
          revenue: 0,
          cost: 0,
          profit: 0,
          estimated_revenue: 0,
          invoices: 0,
          return_invoices: 0,
          active_orders: invoices.length,
        }
      );

      return NextResponse.json({
        success: true,
        scope: 'full',
        from: fromParam,
        to: toParam,
        bucket: bucketParam,
        basis: basisParam,
        summary,
        periods,
        invoices,
        byAgent,
        topModels,
      });
    }

    // Sales Agent scope: strictly own revenue only, WITHOUT any cost or profit columns
    const [repRes, topModelsRes] = await Promise.all([
      supabaseUser.rpc('rpt_sales_agent_revenue', {
        p_from: fromParam,
        p_to: toParam,
        p_bucket: bucketParam,
        p_basis: basisParam,
      }),
      supabaseUser.rpc('rpt_top_models', { p_limit: 5 }),
    ]);

    const repRpcError = repRes.error || topModelsRes.error;
    if (repRpcError) {
      console.error('sales agent report RPC error:', repRpcError);
      return NextResponse.json({ success: false, error: repRpcError.message }, { status: 403 });
    }

    const periods = (repRes.data || []).map((r: any) => ({
      period_start: String(r.period_start),
      revenue: Number(r.revenue) || 0,
      invoices: Number(r.invoices) || 0,
      return_invoices: Number(r.return_invoices) || 0,
    }));

    const topModels = (topModelsRes.data || []).map((r: any) => ({
      modelName: String(r.model_name || ''),
      quantity: Number(r.quantity) || 0,
      revenue: Number(r.revenue) || 0,
    }));

    const summary = periods.reduce(
      (acc: { revenue: number; invoices: number; return_invoices: number }, row: any) => ({
        revenue: acc.revenue + row.revenue,
        invoices: acc.invoices + row.invoices,
        return_invoices: acc.return_invoices + (row.return_invoices || 0),
      }),
      { revenue: 0, invoices: 0, return_invoices: 0 }
    );

    return NextResponse.json({
      success: true,
      scope: 'sales_agent',
      from: fromParam,
      to: toParam,
      bucket: bucketParam,
      basis: basisParam,
      summary,
      periods,
      topModels,
    });
  } catch (err: any) {
    console.error('GET /api/admin/profit error:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'حدث خطأ أثناء تحميل تقرير الأرباح' },
      { status: 500 }
    );
  }
}
