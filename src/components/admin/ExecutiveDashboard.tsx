'use client';

import React, { useMemo, useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import {
  TrendingUp,
  ShoppingBag,
  Clock,
  Boxes,
  Truck,
  CheckCircle2,
  RotateCcw,
  AlertTriangle,
  AlertCircle,
  Users,
  Smartphone,
  ArrowRight,
  ShieldCheck,
  Calendar,
  BarChart3,
  Loader2,
  DollarSign,
} from 'lucide-react';
import { useStore } from '@/context/StoreContext';
import { supabase } from '@/lib/supabase';
import {
  ProfitAgentRow,
  ProfitBasis,
  ProfitBucket,
  ProfitInvoiceRow,
  ProfitPeriodRow,
} from '@/types';

function getCairoDateIso(daysOffset = 0): string {
  const target = new Date(Date.now() + daysOffset * 86400000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(target);
}

export function ExecutiveDashboard() {
  const { orders, products, customers, shortages, staffSession } = useStore();
  const isFullProfitViewer =
    staffSession?.role === 'admin' || staffSession?.custom_role?.can_manage_orders === true;
  const isSalesAgentViewer =
    !isFullProfitViewer &&
    (staffSession?.role === 'sales_agent' ||
      staffSession?.custom_role?.can_receive_customers === true);
  const canViewFinancialReport = isFullProfitViewer || isSalesAgentViewer;

  const isSalesAgent = staffSession?.role === 'sales_agent';

  // Profit Report Filters (Africa/Cairo dates)
  const cairoToday = useMemo(() => getCairoDateIso(0), []);
  const [fromDate, setFromDate] = useState<string>(() => `${getCairoDateIso(0).slice(0, 7)}-01`);
  const [toDate, setToDate] = useState<string>(() => getCairoDateIso(0));
  const [bucket, setBucket] = useState<ProfitBucket>('day');
  const [basis, setBasis] = useState<ProfitBasis>('event');

  // Authoritative financial data from profit_events (never derived from orders.total_amount)
  const [profitLoading, setProfitLoading] = useState<boolean>(false);
  const [profitError, setProfitError] = useState<string>('');
  const [profitScope, setProfitScope] = useState<'full' | 'sales_agent' | null>(null);
  const [profitSummary, setProfitSummary] = useState<{
    revenue: number;
    cost?: number;
    profit?: number;
    estimated_revenue?: number;
    invoices: number;
  }>({ revenue: 0, cost: 0, profit: 0, estimated_revenue: 0, invoices: 0 });
  const [profitPeriods, setProfitPeriods] = useState<ProfitPeriodRow[]>([]);
  const [profitInvoices, setProfitInvoices] = useState<ProfitInvoiceRow[]>([]);
  const [profitByAgent, setProfitByAgent] = useState<ProfitAgentRow[]>([]);

  const fetchProfitReport = useCallback(async () => {
    if (!canViewFinancialReport || !fromDate || !toDate) return;
    setProfitLoading(true);
    setProfitError('');
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) {
        setProfitLoading(false);
        return;
      }

      const params = new URLSearchParams({
        from: fromDate,
        to: toDate,
        bucket,
        basis,
      });
      const res = await fetch(`/api/admin/profit?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setProfitError(data.error || 'تعذر تحميل بيانات الأرباح');
      } else {
        setProfitScope(data.scope);
        setProfitSummary(data.summary || { revenue: 0, invoices: 0 });
        setProfitPeriods(data.periods || []);
        setProfitInvoices(data.invoices || []);
        setProfitByAgent(data.byAgent || []);
      }
    } catch (err: any) {
      setProfitError(err?.message || 'حدث خطأ أثناء جلب تقرير الأرباح');
    } finally {
      setProfitLoading(false);
    }
  }, [canViewFinancialReport, fromDate, toDate, bucket, basis]);

  useEffect(() => {
    fetchProfitReport();
  }, [fetchProfitReport]);

  const applyPreset = (preset: 'today' | '7d' | 'month' | 'year' | 'all') => {
    const today = getCairoDateIso(0);
    if (preset === 'today') {
      setFromDate(today);
      setToDate(today);
      setBucket('day');
    } else if (preset === '7d') {
      setFromDate(getCairoDateIso(-6));
      setToDate(today);
      setBucket('day');
    } else if (preset === 'month') {
      setFromDate(`${today.slice(0, 7)}-01`);
      setToDate(today);
      setBucket('day');
    } else if (preset === 'year') {
      setFromDate(`${today.slice(0, 4)}-01-01`);
      setToDate(today);
      setBucket('month');
    } else {
      setFromDate('2025-01-01');
      setToDate(today);
      setBucket('month');
    }
  };

  // Operational metrics ONLY (pipeline/status counts)
  const stats = useMemo(() => {
    const accessibleOrders = isSalesAgent && staffSession
      ? orders.filter((o) => !o.sales_agent_id || o.sales_agent_id === staffSession.id)
      : orders;

    const pendingOrders = accessibleOrders.filter((o) => o.status === 'pending');
    const prepOrders = accessibleOrders.filter((o) => o.status === 'preparation');
    const shippingOrders = accessibleOrders.filter((o) => o.status === 'shipping');
    const deliveredOrders = accessibleOrders.filter((o) => o.status === 'delivered');
    const returnedOrders = accessibleOrders.filter((o) => o.status === 'returned');

    // Operational pipeline values (pending/in-progress only; realized revenue comes strictly from profit_events)
    const inProgressRevenue = [...prepOrders, ...shippingOrders]
      .reduce((sum, o) => sum + (Number(o.total_amount) || 0), 0);

    const pendingRevenue = pendingOrders
      .reduce((sum, o) => sum + (Number(o.total_amount) || 0), 0);

    // Orders pending > 48 hours
    const now = Date.now();
    const twoDaysAgo = now - 48 * 60 * 60 * 1000;
    const staleOrders = pendingOrders.filter((o) => {
      const orderTime = new Date(o.created_at).getTime();
      return orderTime < twoDaysAgo;
    });

    // Out of stock matrix items count
    let outOfStockCount = 0;
    let limitedStockCount = 0;
    products.forEach((p) => {
      if (p.matrix_items) {
        p.matrix_items.forEach((m) => {
          if (m.stock_status === 'out_of_stock' || m.stock_quantity === 0) {
            outOfStockCount++;
          } else if (m.stock_status === 'limited') {
            limitedStockCount++;
          }
        });
      }
    });

    // Unreviewed shortages
    const pendingShortages = shortages.filter((s) => s.status === 'pending');

    // Assigned customers count
    const relevantCustomers = isSalesAgent && staffSession
      ? customers.filter((c) => c.assigned_sales_rep_id === staffSession.id)
      : customers;

    return {
      inProgressRevenue,
      pendingRevenue,
      totalOrders: accessibleOrders.length,
      pendingCount: pendingOrders.length,
      prepCount: prepOrders.length,
      shippingCount: shippingOrders.length,
      deliveredCount: deliveredOrders.length,
      returnedCount: returnedOrders.length,
      staleOrders,
      outOfStockCount,
      limitedStockCount,
      pendingShortagesCount: pendingShortages.length,
      customersCount: relevantCustomers.length,
      pendingCustomersCount: customers.filter((c) => c.approval_status === 'pending').length,
    };
  }, [orders, products, customers, shortages, isSalesAgent, staffSession]);

  // Top ordered models calculation (Based strictly on completed delivered orders)
  const topModels = useMemo(() => {
    const counts: Record<string, { brand: string; modelName: string; quantity: number; revenue: number }> = {};
    orders.forEach((o) => {
      if (o.status !== 'delivered') return;
      o.items.forEach((item) => {
        if (item.model_name) {
          const key = item.model_name;
          if (!counts[key]) {
            counts[key] = {
              brand: '',
              modelName: item.model_name,
              quantity: 0,
              revenue: 0,
            };
          }
          counts[key].quantity += item.quantity;
          counts[key].revenue += item.subtotal;
        }
      });
    });
    return Object.values(counts)
      .sort((a, b) => b.quantity - a.quantity)
      .slice(0, 5);
  }, [orders]);

  // Low Stock Items (Matrix items with <= 10 pieces)
  const lowStockItems = useMemo(() => {
    const list: Array<{ productTitle: string; sku: string; modelName?: string; stock: number; moq: number }> = [];
    products.forEach((p) => {
      if (p.matrix_items && p.matrix_items.length > 0) {
        p.matrix_items.forEach((m) => {
          if (m.stock_quantity <= 10) {
            list.push({
              productTitle: p.title_ar,
              sku: p.sku,
              modelName: m.model?.model_name || 'موديل عام',
              stock: m.stock_quantity,
              moq: m.moq,
            });
          }
        });
      }
    });
    return list.slice(0, 6);
  }, [products]);

  return (
    <div className="space-y-6">
      {/* Overview Banner */}
      <div className="bg-gradient-to-l from-slate-900 via-slate-800 to-sky-950 text-white p-6 rounded-3xl shadow-md flex flex-col md:flex-row md:items-center justify-between gap-6">
        <div className="space-y-2">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-sky-500/20 text-sky-300 text-xs font-bold border border-sky-500/30">
            <ShieldCheck className="w-4 h-4 text-sky-400" />
            <span>
              {isSalesAgent
                ? 'لوحة مبيعات المندوب المعتمد (Sales Agent Dashboard)'
                : 'لوحة القيادة والمؤشرات التنفيذية (B2B Executive)'}
            </span>
          </div>
          <h1 className="text-2xl font-black">
            {isSalesAgent
              ? `مرحباً بك، ${staffSession?.full_name || 'مندوب المبيعات'}`
              : 'مرحباً بك في مركز إدارة MH EL MAHDY'}
          </h1>
          <p className="text-xs text-slate-300 max-w-xl leading-relaxed">
            {isSalesAgent
              ? 'متابعة حية لطلبات عملائك المسجلين، الطلبات المعلقة المطلوب مراجعتها وتأكيدها، والتواصل المباشر مع العملاء.'
              : 'متابعة حية وشاملة للمبيعات، وحركات المستودع، وطلبات العملاء، والنواقص والمناديب المعتمدين.'}
          </p>
        </div>

        <div className="bg-white/10 backdrop-blur-md p-5 rounded-2xl border border-white/15 text-left md:text-right min-w-[300px]">
          <span className="text-xs text-slate-300 block font-semibold mb-1">
            {isSalesAgentViewer
              ? 'صافي مبيعاتك (من سجل الأحداث المالي)'
              : 'صافي الإيراد والربح للفترة المختارة (توقيت القاهرة)'}
          </span>
          {profitLoading ? (
            <div className="flex items-center gap-2 text-sky-300 py-2 text-xs font-bold">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>جاري الحساب من دفتر الأرباح...</span>
            </div>
          ) : canViewFinancialReport ? (
            <>
              <span className="text-2xl sm:text-3xl font-black text-emerald-400 font-mono tracking-tight block">
                {profitSummary.revenue.toLocaleString('ar-EG', {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}{' '}
                ج.م
              </span>
              {profitScope === 'full' && (
                <div className="mt-2 pt-2 border-t border-white/15 space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-300">التكلفة المتجمّدة:</span>
                    <span className="font-bold text-slate-200 font-mono">
                      {(profitSummary.cost || 0).toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-emerald-300 font-bold">صافي الربح المحقق:</span>
                    <span className="font-black text-emerald-300 font-mono text-sm">
                      {(profitSummary.profit || 0).toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م
                    </span>
                  </div>
                </div>
              )}
              <span className="text-[11px] text-emerald-300 font-bold block mt-1.5">
                ✔ {profitSummary.invoices} فاتورة في الفترة ({fromDate} ← {toDate})
              </span>
            </>
          ) : (
            <span className="text-sm font-bold text-slate-200 block mt-1">
              {stats.prepCount + stats.shippingCount} طلب نشط في التجهيز والشحن
            </span>
          )}

          {(stats.inProgressRevenue > 0 || stats.pendingRevenue > 0) && (
            <div className="mt-3 pt-2.5 border-t border-white/15 space-y-1 text-[11px]">
              {stats.inProgressRevenue > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-300">جاري التجهيز والشحن:</span>
                  <span className="font-bold text-sky-300 font-mono">
                    {stats.inProgressRevenue.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م
                  </span>
                </div>
              )}
              {stats.pendingRevenue > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-300">قيد المراجعة:</span>
                  <span className="font-bold text-amber-300 font-mono">
                    {stats.pendingRevenue.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Profit Accounting & Period Reports Section */}
      {canViewFinancialReport && (
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-5">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-100 pb-4">
            <div>
              <h2 className="text-base sm:text-lg font-extrabold text-slate-900 flex items-center gap-2">
                <BarChart3 className="w-5 h-5 text-emerald-600" />
                <span>
                  {isSalesAgentViewer
                    ? 'ملخص مبيعاتي بتوقيت القاهرة'
                    : 'محاسبة الأرباح والتقارير الدورية (توقيت القاهرة)'}
                </span>
              </h2>
              <p className="text-[11px] text-slate-500 mt-0.5">
                {basis === 'event'
                  ? 'أساس تاريخ الحدث: المبيعات تُقيد بتاريخ التسليم والمرتجعات تُخصم في تاريخ المرتجع الفعلي.'
                  : 'أساس تاريخ البيع الأصلي: المرتجعات تُنسب وتُخصم من فترة البيع الأصلية للفاتورة.'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {[
                { id: 'today', label: 'اليوم' },
                { id: '7d', label: 'آخر 7 أيام' },
                { id: 'month', label: 'هذا الشهر' },
                { id: 'year', label: 'هذه السنة' },
                { id: 'all', label: 'كل الفترات' },
              ].map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyPreset(preset.id as any)}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-sky-50 hover:text-[#0099DD] text-slate-700 text-[11px] font-bold transition"
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          {/* Filter Controls */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <div>
              <label className="block font-bold text-slate-600 mb-1">من تاريخ (القاهرة)</label>
              <div className="relative">
                <Calendar className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
                <input
                  type="date"
                  value={fromDate}
                  max={cairoToday}
                  onChange={(e) => setFromDate(e.target.value)}
                  className="w-full pr-8 pl-3 py-2 border border-slate-300 rounded-xl font-mono text-xs focus:ring-2 focus:ring-[#0099DD]"
                />
              </div>
            </div>

            <div>
              <label className="block font-bold text-slate-600 mb-1">إلى تاريخ (القاهرة)</label>
              <div className="relative">
                <Calendar className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
                <input
                  type="date"
                  value={toDate}
                  max={cairoToday}
                  onChange={(e) => setToDate(e.target.value)}
                  className="w-full pr-8 pl-3 py-2 border border-slate-300 rounded-xl font-mono text-xs focus:ring-2 focus:ring-[#0099DD]"
                />
              </div>
            </div>

            <div>
              <label className="block font-bold text-slate-600 mb-1">تجميع الفترات</label>
              <select
                value={bucket}
                onChange={(e) => setBucket(e.target.value as ProfitBucket)}
                className="w-full p-2 border border-slate-300 rounded-xl font-bold bg-white focus:ring-2 focus:ring-[#0099DD]"
              >
                <option value="day">يومي</option>
                <option value="week">أسبوعي (يبدأ السبت)</option>
                <option value="month">شهري</option>
                <option value="year">سنوي</option>
              </select>
            </div>

            {isFullProfitViewer && (
              <div>
                <label className="block font-bold text-slate-600 mb-1">أساس التوقيت المالي</label>
                <select
                  value={basis}
                  onChange={(e) => setBasis(e.target.value as ProfitBasis)}
                  className="w-full p-2 border border-slate-300 rounded-xl font-bold bg-white focus:ring-2 focus:ring-[#0099DD]"
                >
                  <option value="event">تاريخ الحدث (التسليم / المرتجع)</option>
                  <option value="sale">تاريخ البيع الأصلي</option>
                </select>
              </div>
            )}
          </div>

          {profitError && (
            <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-xl p-3 text-xs font-bold">
              {profitError}
            </div>
          )}

          {profitScope === 'full' && (profitSummary.estimated_revenue || 0) > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-900 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>
                تنبيه شفافية: يوجد إيراد بقيمة{' '}
                <strong className="font-mono">
                  {(profitSummary.estimated_revenue || 0).toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م
                </strong>{' '}
                مبني على تكلفة تقديرية (<span className="font-mono">estimated</span>) من فواتير سابقة أو بنود محذوفة.
              </span>
            </div>
          )}

          {/* Summary KPI Cards for Profit */}
          {profitScope === 'full' && (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="p-3.5 rounded-xl bg-sky-50 border border-sky-200">
                <span className="text-[11px] font-bold text-sky-800 block">صافي الإيراد (من البنود)</span>
                <span className="text-lg font-black text-[#0099DD] font-mono mt-1 block">
                  {profitSummary.revenue.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م
                </span>
              </div>
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                <span className="text-[11px] font-bold text-slate-600 block">التكلفة المتجمّدة</span>
                <span className="text-lg font-black text-slate-800 font-mono mt-1 block">
                  {(profitSummary.cost || 0).toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م
                </span>
              </div>
              <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200">
                <span className="text-[11px] font-bold text-emerald-800 block">صافي الربح</span>
                <span className="text-lg font-black text-emerald-700 font-mono mt-1 block">
                  {(profitSummary.profit || 0).toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م
                </span>
              </div>
              <div className="p-3.5 rounded-xl bg-indigo-50 border border-indigo-200">
                <span className="text-[11px] font-bold text-indigo-800 block">هامش الربح</span>
                <span className="text-lg font-black text-indigo-700 font-mono mt-1 block">
                  {profitSummary.revenue > 0
                    ? `${(((profitSummary.profit || 0) / profitSummary.revenue) * 100).toFixed(1)}%`
                    : '0%'}
                </span>
              </div>
            </div>
          )}

          {/* Period Breakdown Table */}
          <div className="border border-slate-200 rounded-xl overflow-hidden">
            <div className="bg-slate-50 px-4 py-2.5 border-b border-slate-200 flex items-center justify-between text-xs font-bold text-slate-700">
              <span>التفصيل حسب الفترة ({profitPeriods.length})</span>
              {profitLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0099DD]" />}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-right text-xs">
                <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200">
                  <tr>
                    <th className="p-3">بداية الفترة</th>
                    <th className="p-3">الفواتير</th>
                    <th className="p-3">صافي الإيراد</th>
                    {profitScope === 'full' && (
                      <>
                        <th className="p-3">التكلفة</th>
                        <th className="p-3">صافي الربح</th>
                        <th className="p-3">إيراد تقديري</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {profitPeriods.length === 0 ? (
                    <tr>
                      <td colSpan={profitScope === 'full' ? 6 : 3} className="p-6 text-center text-slate-400">
                        لا توجد أحداث بيع أو مرتجع مسجلة في هذه الفترة.
                      </td>
                    </tr>
                  ) : (
                    profitPeriods.map((row) => (
                      <tr key={row.period_start} className="hover:bg-slate-50">
                        <td className="p-3 font-mono font-bold text-slate-800">{row.period_start}</td>
                        <td className="p-3 font-bold text-slate-700">{row.invoices}</td>
                        <td className="p-3 font-mono font-bold text-[#0099DD]">
                          {row.revenue.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م
                        </td>
                        {profitScope === 'full' && (
                          <>
                            <td className="p-3 font-mono text-slate-600">
                              {(row.cost || 0).toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م
                            </td>
                            <td
                              className={`p-3 font-mono font-black ${
                                (row.profit || 0) >= 0 ? 'text-emerald-700' : 'text-rose-600'
                              }`}
                            >
                              {(row.profit || 0).toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م
                            </td>
                            <td className="p-3 font-mono text-amber-700">
                              {(row.estimated_revenue || 0) > 0
                                ? `${(row.estimated_revenue || 0).toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م`
                                : '-'}
                            </td>
                          </>
                        )}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Invoice & Agent Breakdown (Full Profit Scope Only) */}
          {profitScope === 'full' && profitInvoices.length > 0 && (
            <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
              {/* Per Invoice Breakdown */}
              <div className="xl:col-span-2 border border-slate-200 rounded-xl overflow-hidden">
                <div className="bg-slate-50 px-4 py-2.5 border-b border-slate-200 text-xs font-bold text-slate-700 flex items-center gap-2">
                  <DollarSign className="w-3.5 h-3.5 text-emerald-600" />
                  <span>تفصيل أرباح الفواتير ({profitInvoices.length})</span>
                </div>
                <div className="overflow-x-auto max-h-80 overflow-y-auto">
                  <table className="w-full text-right text-xs">
                    <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200 sticky top-0">
                      <tr>
                        <th className="p-2.5">رقم الفاتورة</th>
                        <th className="p-2.5">العميل / المندوب</th>
                        <th className="p-2.5">الإيراد</th>
                        <th className="p-2.5">التكلفة</th>
                        <th className="p-2.5">الربح</th>
                        <th className="p-2.5">العربون</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {profitInvoices.map((inv) => (
                        <tr key={inv.order_id} className="hover:bg-slate-50">
                          <td className="p-2.5">
                            <div className="font-mono font-bold text-slate-900">{inv.order_number}</div>
                            {inv.return_events > 0 && (
                              <span className="inline-block text-[10px] font-bold bg-rose-100 text-rose-700 px-1.5 py-0.5 rounded mt-0.5">
                                مرتجع ({inv.return_events})
                              </span>
                            )}
                          </td>
                          <td className="p-2.5">
                            <div className="font-bold text-slate-800">{inv.customer_name}</div>
                            <div className="text-[10px] text-slate-500">{inv.sales_agent_name}</div>
                          </td>
                          <td className="p-2.5 font-mono font-bold text-[#0099DD]">
                            {inv.revenue.toFixed(2)}
                          </td>
                          <td className="p-2.5 font-mono text-slate-600">{inv.cost.toFixed(2)}</td>
                          <td
                            className={`p-2.5 font-mono font-black ${
                              inv.profit >= 0 ? 'text-emerald-700' : 'text-rose-600'
                            }`}
                          >
                            {inv.profit.toFixed(2)}
                          </td>
                          <td className="p-2.5 font-mono text-slate-500">
                            {inv.deposit_amount > 0 ? `${inv.deposit_amount.toFixed(0)} ج.م` : '-'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Per Sales Agent Profit */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="bg-slate-50 px-4 py-2.5 border-b border-slate-200 text-xs font-bold text-slate-700 flex items-center gap-2">
                  <TrendingUp className="w-3.5 h-3.5 text-[#0099DD]" />
                  <span>ربحية المناديب</span>
                </div>
                <div className="divide-y divide-slate-100">
                  {profitByAgent.map((ag, idx) => (
                    <div key={ag.sales_agent_id || idx} className="p-3 flex items-center justify-between text-xs">
                      <div>
                        <div className="font-bold text-slate-900">{ag.sales_agent_name}</div>
                        <div className="text-[10px] text-slate-500">{ag.invoices} فواتير • إيراد: {ag.revenue.toFixed(0)} ج.م</div>
                      </div>
                      <div className="text-left">
                        <span
                          className={`font-mono font-black block ${
                            ag.profit >= 0 ? 'text-emerald-700' : 'text-rose-600'
                          }`}
                        >
                          {ag.profit.toFixed(2)} ج.م
                        </span>
                        <span className="text-[10px] text-slate-400">صافي الربح</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Pending Customer Approvals Alert Banner */}
      {stats.pendingCustomersCount > 0 && (
        <div className="bg-gradient-to-r from-amber-50 to-orange-50 border-2 border-amber-300 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-amber-950 shadow-sm">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
              <Clock className="w-5 h-5 animate-pulse" />
            </div>
            <div className="text-xs">
              <div className="font-extrabold text-sm text-amber-950">
                يوجد ({stats.pendingCustomersCount}) طلبات تسجيل عملاء بانتظار الموافقة والاعتماد!
              </div>
              <p className="text-amber-800 mt-0.5">
                العملاء الجدد لا يمكنهم استعراض الأسعار أو إرسال الطلبات إلا بعد موافقة الإدارة على الحساب.
              </p>
            </div>
          </div>
          <Link
            href="/admin/customers"
            className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-xs font-black transition shadow-xs flex items-center justify-center gap-1.5 shrink-0 self-start sm:self-auto"
          >
            <span>مراجعة واعتماد العملاء</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      )}

      {/* Stale Orders Warning Banner (> 48 hours pending) */}
      {stats.staleOrders.length > 0 && (
        <div className="bg-amber-50 border-2 border-amber-300 rounded-2xl p-4 flex items-start gap-3 text-amber-950 shadow-sm animate-pulse">
          <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
          <div className="flex-1 text-xs">
            <div className="font-extrabold text-sm mb-1 text-amber-900">
              تنبيه حرج: يوجد ({stats.staleOrders.length}) طلبات معلقة تجاوزت 48 ساعة دون تأكيد!
            </div>
            <p className="text-amber-800 leading-relaxed mb-2">
              هذه الطلبات ما زالت بحالة &quot;قيد المراجعة&quot; ولم يتم تأكيدها أو حجز مخزونها من قبل المندوب المعين.
              يُرجى اتخاذ إجراء فوري لتجنب إلغاء العميل لطلبه.
            </p>
            <div className="flex flex-wrap gap-2">
              {stats.staleOrders.slice(0, 3).map((st) => (
                <Link
                  key={st.id}
                  href="/admin/orders"
                  className="bg-amber-200/80 hover:bg-amber-300 text-amber-950 px-2.5 py-1 rounded-lg font-bold font-mono text-[11px] transition"
                >
                  {st.order_number} ({st.customer_name})
                </Link>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* KPI Cards Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {/* Pending */}
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-500 font-bold">قيد المراجعة</span>
            <div className="w-7 h-7 rounded-lg bg-amber-100 text-amber-600 flex items-center justify-center">
              <Clock className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-black text-slate-900">{stats.pendingCount}</div>
          <span className="text-[10px] text-amber-600 font-bold block">بانتظار المندوب</span>
        </div>

        {/* Preparation */}
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-500 font-bold">التجهيز</span>
            <div className="w-7 h-7 rounded-lg bg-blue-100 text-blue-600 flex items-center justify-center">
              <Boxes className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-black text-slate-900">{stats.prepCount}</div>
          <span className="text-[10px] text-blue-600 font-bold block">المخزون محجوز</span>
        </div>

        {/* Shipping */}
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-500 font-bold">قيد الشحن</span>
            <div className="w-7 h-7 rounded-lg bg-purple-100 text-purple-600 flex items-center justify-center">
              <Truck className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-black text-slate-900">{stats.shippingCount}</div>
          <span className="text-[10px] text-purple-600 font-bold block">مع شركة الشحن</span>
        </div>

        {/* Delivered */}
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-500 font-bold">تم التسليم</span>
            <div className="w-7 h-7 rounded-lg bg-emerald-100 text-emerald-600 flex items-center justify-center">
              <CheckCircle2 className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-black text-slate-900">{stats.deliveredCount}</div>
          <span className="text-[10px] text-emerald-600 font-bold block">مكتملة بنجاح</span>
        </div>

        {/* Returned */}
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-500 font-bold">مرتجع</span>
            <div className="w-7 h-7 rounded-lg bg-rose-100 text-rose-600 flex items-center justify-center">
              <RotateCcw className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-black text-slate-900">{stats.returnedCount}</div>
          <span className="text-[10px] text-rose-600 font-bold block">مستردة للمخزن</span>
        </div>

        {/* Out of stock */}
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-500 font-bold">موديلات نفدت</span>
            <div className="w-7 h-7 rounded-lg bg-red-100 text-red-600 flex items-center justify-center">
              <AlertCircle className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-black text-red-600">{stats.outOfStockCount}</div>
          <span className="text-[10px] text-red-500 font-bold block">تحتاج توريد</span>
        </div>
      </div>

      {/* Two Columns: Top Models & Low Stock Alerts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Top Ordered Models */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-4">
          <div className="flex items-center justify-between border-b pb-3">
            <h3 className="font-extrabold text-sm text-slate-900 flex items-center gap-2">
              <Smartphone className="w-4 h-4 text-[#0099DD]" />
              <span>الموديلات الأكثر طلباً (Top Ordered)</span>
            </h3>
            <Link href="/admin/orders" className="text-xs font-bold text-[#0099DD] hover:underline flex items-center gap-1">
              <span>كل الطلبات</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </Link>
          </div>

          {topModels.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400">
              لم تسجل طلبات مكتملة بعد لحساب الموديلات الأكثر طلباً.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {topModels.map((m, idx) => (
                <div key={m.modelName} className="py-3 flex items-center justify-between gap-3 text-xs">
                  <div className="flex items-center gap-2.5">
                    <span className="w-5 h-5 rounded-full bg-slate-100 text-slate-600 font-bold text-[10px] flex items-center justify-center">
                      {idx + 1}
                    </span>
                    <div>
                      <div className="font-bold text-slate-900">{m.modelName}</div>
                      <div className="text-[10px] text-slate-400">موديل هاتف</div>
                    </div>
                  </div>
                  <div className="text-left">
                    <span className="font-bold text-slate-900 block">{m.quantity} قطعة</span>
                    <span className="text-[10px] text-[#0099DD] font-mono font-bold">
                      {m.revenue.toFixed(2)} ج.م
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Low Stock Alerts */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-4">
          <div className="flex items-center justify-between border-b pb-3">
            <h3 className="font-extrabold text-sm text-slate-900 flex items-center gap-2">
              <Boxes className="w-4 h-4 text-amber-500" />
              <span>تنبيهات المخزون المنخفض (≤ 10 قطع)</span>
            </h3>
            <Link href="/admin/matrix" className="text-xs font-bold text-[#0099DD] hover:underline flex items-center gap-1">
              <span>مصفوفة التوافق</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </Link>
          </div>

          {lowStockItems.length === 0 ? (
            <div className="py-8 text-center text-xs text-emerald-600 font-bold">
              جميع أصناف المستودع بحالة جيدة ولا توجد كميات منخفضة.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {lowStockItems.map((item, idx) => (
                <div key={idx} className="py-3 flex items-center justify-between gap-3 text-xs">
                  <div>
                    <div className="font-bold text-slate-900">{item.productTitle}</div>
                    <div className="flex items-center gap-2 mt-0.5 text-[10px] text-slate-500">
                      <span className="font-mono bg-slate-100 px-1 rounded">{item.sku}</span>
                      <span>•</span>
                      <span className="font-bold text-slate-700">{item.modelName}</span>
                    </div>
                  </div>
                  <div className="text-left">
                    <span
                      className={`font-bold px-2 py-0.5 rounded text-[11px] ${
                        item.stock === 0
                          ? 'bg-rose-100 text-rose-700'
                          : 'bg-amber-100 text-amber-700'
                      }`}
                    >
                      {item.stock === 0 ? 'نافد (0)' : `${item.stock} قطع متبقية`}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Quick Navigation Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2">
        <Link
          href="/admin/customers"
          className="bg-white p-4 rounded-2xl border border-slate-200 hover:border-[#0099DD] transition shadow-sm flex items-center gap-3"
        >
          <div className="w-10 h-10 rounded-xl bg-sky-50 text-[#0099DD] flex items-center justify-center shrink-0">
            <Users className="w-5 h-5" />
          </div>
          <div>
            <div className="font-bold text-xs text-slate-900">
              {isSalesAgent ? 'عملائي المعتمدون' : 'إدارة العملاء والمناديب'}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {isSalesAgent
                ? `${stats.customersCount} عميل مسند إليك • تواصل واتساب مباشر`
                : `${stats.customersCount} عميل مسجل • ربط المندوب الدائم`}
            </div>
          </div>
        </Link>

        <Link
          href="/admin/shortages"
          className="bg-white p-4 rounded-2xl border border-slate-200 hover:border-[#0099DD] transition shadow-sm flex items-center gap-3"
        >
          <div className="w-10 h-10 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center shrink-0">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div>
            <div className="font-bold text-xs text-slate-900">طلبات وتنبيهات النواقص</div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {stats.pendingShortagesCount} طلبات تنتظر المراجعة
            </div>
          </div>
        </Link>

        <Link
          href="/admin/products"
          className="bg-white p-4 rounded-2xl border border-slate-200 hover:border-[#0099DD] transition shadow-sm flex items-center gap-3"
        >
          <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
            <ShoppingBag className="w-5 h-5" />
          </div>
          <div>
            <div className="font-bold text-xs text-slate-900">كتالوج المنتجات والأسعار</div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {products.length} منتج مسجل بالكتالوج
            </div>
          </div>
        </Link>
      </div>
    </div>
  );
}
