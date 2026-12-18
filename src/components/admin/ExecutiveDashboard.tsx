'use client';

import React, { useMemo, useState, useEffect, useCallback, useRef } from 'react';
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
  RefreshCw,
} from 'lucide-react';
import { useStore } from '@/context/StoreContext';
import { supabase } from '@/lib/supabase';
import { canViewProfit } from '@/services/authService';
import {
  ProfitAgentRow,
  ProfitBasis,
  ProfitBucket,
  ProfitInvoiceRow,
  ProfitPeriodRow,
  TopModelStat,
} from '@/types';

function formatMoney(val: number | undefined | null): string {
  return (Number(val) || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function getCairoDateIso(daysOffset = 0): string {
  const target = new Date(Date.now() + daysOffset * 86400000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(target);
}

/** Converts YYYY-MM-DD to DD-MM-YYYY for display prose. */
function formatIsoToDmyDash(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

/** Converts YYYY-MM-DD to DD/MM/YYYY for masked text inputs. */
function formatIsoToDmySlash(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return '';
  return `${m[3]}/${m[2]}/${m[1]}`;
}

/** Parses a DD/MM/YYYY masked input string into YYYY-MM-DD if it is a valid calendar date. */
function parseDmySlashToIso(dmy: string): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(dmy.trim());
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 2000 || year > 2100) {
    return null;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return `${m[3]}-${m[2]}-${m[1]}`;
}

/** Masked DD/MM/YYYY date input enforcing day-first formatting regardless of browser OS locale. */
function CairoDateInput({
  label,
  isoValue,
  onChangeIso,
}: {
  label: string;
  isoValue: string;
  onChangeIso: (nextIso: string) => void;
}) {
  const [text, setText] = useState<string>(() => formatIsoToDmySlash(isoValue));
  const [invalid, setInvalid] = useState<boolean>(false);

  useEffect(() => {
    setText(formatIsoToDmySlash(isoValue));
    setInvalid(false);
  }, [isoValue]);

  const handleChange = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 8);
    let masked = digits;
    if (digits.length > 4) {
      masked = `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
    } else if (digits.length > 2) {
      masked = `${digits.slice(0, 2)}/${digits.slice(2)}`;
    }
    setText(masked);

    if (digits.length === 8) {
      const parsed = parseDmySlashToIso(masked);
      if (parsed) {
        setInvalid(false);
        if (parsed !== isoValue) onChangeIso(parsed);
      } else {
        setInvalid(true);
      }
    } else {
      setInvalid(false);
    }
  };

  return (
    <div>
      <label className="block font-bold text-slate-600 mb-1">{label}</label>
      <div className="relative">
        <Calendar className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="text"
          lang="ar-EG"
          dir="ltr"
          inputMode="numeric"
          maxLength={10}
          placeholder="DD/MM/YYYY"
          value={text}
          onChange={(e) => handleChange(e.target.value)}
          onBlur={() => {
            if (!parseDmySlashToIso(text)) {
              setText(formatIsoToDmySlash(isoValue));
              setInvalid(false);
            }
          }}
          className={`w-full pr-8 pl-3 py-2 border rounded-xl font-mono text-xs text-left focus:ring-2 ${
            invalid
              ? 'border-rose-400 focus:ring-rose-400 bg-rose-50/40'
              : 'border-slate-300 focus:ring-[#0099DD]'
          }`}
        />
      </div>
    </div>
  );
}

type ProfitReportPayload = {
  scope: 'full' | 'sales_agent';
  summary: {
    revenue: number;
    cost?: number;
    profit?: number;
    estimated_revenue?: number;
    invoices: number;
    return_invoices?: number;
    active_orders?: number;
  };
  periods: ProfitPeriodRow[];
  invoices: ProfitInvoiceRow[];
  byAgent: ProfitAgentRow[];
  topModels: TopModelStat[];
};

type ReportState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: ProfitReportPayload };

export function ExecutiveDashboard() {
  const { orders, products, customers, shortages, staffSession, customRoles } = useStore();
  const isFullProfitViewer = canViewProfit(staffSession?.role, staffSession, customRoles);
  const isSalesAgentViewer =
    !isFullProfitViewer &&
    (staffSession?.role === 'sales_agent' ||
      staffSession?.custom_role?.can_receive_customers === true);
  const canViewFinancialReport = isFullProfitViewer || isSalesAgentViewer;

  const isSalesAgent = staffSession?.role === 'sales_agent';

  // Profit Report Filters (Africa/Cairo ISO dates)
  const [fromDate, setFromDate] = useState<string>(() => `${getCairoDateIso(0).slice(0, 7)}-01`);
  const [toDate, setToDate] = useState<string>(() => getCairoDateIso(0));
  const [bucket, setBucket] = useState<ProfitBucket>('day');
  const [basis, setBasis] = useState<ProfitBasis>('event');

  // Strict 3-state machine: loading | ready | error (initial: loading, no zero placeholders)
  const [reportState, setReportState] = useState<ReportState>({ status: 'loading' });
  const abortControllerRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef<number>(0);

  const fetchProfitReport = useCallback(async () => {
    if (!canViewFinancialReport || !fromDate || !toDate) return;

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const reqId = ++requestSeqRef.current;

    // Transition immediately to loading before request starts so stale figures never appear under a new period
    setReportState({ status: 'loading' });

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();

      if (controller.signal.aborted || reqId !== requestSeqRef.current) return;

      const token = session?.access_token;
      if (!token) {
        setReportState({
          status: 'error',
          message: 'انتهت جلسة الدخول. يرجى إعادة تسجيل الدخول.',
        });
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
        signal: controller.signal,
      });

      const data = await res.json();
      if (controller.signal.aborted || reqId !== requestSeqRef.current) return;

      if (!res.ok || !data?.success) {
        setReportState({
          status: 'error',
          message: data?.error || 'تعذر تحميل بيانات الفترة.',
        });
        return;
      }

      setReportState({
        status: 'ready',
        data: {
          scope: data.scope,
          summary: data.summary || { revenue: 0, invoices: 0, return_invoices: 0 },
          periods: data.periods || [],
          invoices: data.invoices || [],
          byAgent: data.byAgent || [],
          topModels: data.topModels || [],
        },
      });
    } catch (err: any) {
      if (err?.name === 'AbortError' || controller.signal.aborted || reqId !== requestSeqRef.current) {
        return;
      }
      setReportState({
        status: 'error',
        message: 'تعذر الاتصال بخادم الأرباح. حاول مرة أخرى.',
      });
    }
  }, [canViewFinancialReport, fromDate, toDate, bucket, basis]);

  useEffect(() => {
    fetchProfitReport();
    return () => {
      abortControllerRef.current?.abort();
    };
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

  // Top ordered models come exclusively from profit_events via /api/admin/profit (topModels state)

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
              : 'صافي الإيراد للفترة المختارة (توقيت القاهرة)'}
          </span>
          {!canViewFinancialReport ? (
            <span className="text-sm font-bold text-slate-200 block mt-1">
              {stats.prepCount + stats.shippingCount} طلب نشط في التجهيز والشحن
            </span>
          ) : reportState.status === 'loading' ? (
            <div className="flex items-center gap-2 text-sky-300 py-3 text-xs font-bold">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>جاري تحميل بيانات الفترة...</span>
            </div>
          ) : reportState.status === 'error' ? (
            <div className="mt-2 bg-rose-500/20 border border-rose-400/40 rounded-xl p-3 space-y-2">
              <p className="text-xs font-bold text-rose-200">{reportState.message}</p>
              <button
                type="button"
                onClick={fetchProfitReport}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-500 hover:bg-rose-600 text-white text-[11px] font-bold transition cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>إعادة المحاولة</span>
              </button>
            </div>
          ) : (
            <>
              <span className="text-2xl sm:text-3xl font-black text-emerald-400 font-mono tracking-tight block">
                {formatMoney(reportState.data.summary.revenue)} ج.م
              </span>
              {reportState.data.scope === 'full' && (
                <div className="mt-2 pt-2 border-t border-white/15 space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-300">التكلفة المتجمّدة:</span>
                    <span className="font-bold text-slate-200 font-mono">
                      {formatMoney(reportState.data.summary.cost)} ج.م
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-emerald-300 font-bold">صافي الربح المحقق:</span>
                    <span className="font-black text-emerald-300 font-mono text-sm">
                      {formatMoney(reportState.data.summary.profit)} ج.م
                    </span>
                  </div>
                </div>
              )}
              <span className="text-[11px] text-emerald-300 font-bold block mt-1.5">
                ✔ {reportState.data.summary.invoices} فاتورة بيع
                {(reportState.data.summary.return_invoices || 0) > 0
                  ? ` • ${reportState.data.summary.return_invoices} مرتجع`
                  : ''}{' '}
                — من <span dir="ltr" className="font-mono">{formatIsoToDmyDash(fromDate)}</span> إلى{' '}
                <span dir="ltr" className="font-mono">{formatIsoToDmyDash(toDate)}</span>
              </span>
            </>
          )}

          {(stats.inProgressRevenue > 0 || stats.pendingRevenue > 0) && (
            <div className="mt-3 pt-2.5 border-t border-white/15 space-y-1 text-[11px]">
              {stats.inProgressRevenue > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-300">جاري التجهيز والشحن:</span>
                  <span className="font-bold text-sky-300 font-mono">
                    {formatMoney(stats.inProgressRevenue)} ج.م
                  </span>
                </div>
              )}
              {stats.pendingRevenue > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-300">قيد المراجعة:</span>
                  <span className="font-bold text-amber-300 font-mono">
                    {formatMoney(stats.pendingRevenue)} ج.م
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

          {/* Filter Controls (Explicit DD/MM/YYYY inputs) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <CairoDateInput
              label="من تاريخ (القاهرة)"
              isoValue={fromDate}
              onChangeIso={setFromDate}
            />

            <CairoDateInput
              label="إلى تاريخ (القاهرة)"
              isoValue={toDate}
              onChangeIso={setToDate}
            />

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

          {reportState.status === 'loading' && (
            <div className="py-10 flex items-center justify-center gap-2 text-xs font-bold text-[#0099DD]">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>جاري تحميل بيانات الأرباح والفواتير...</span>
            </div>
          )}

          {reportState.status === 'error' && (
            <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs font-bold">
              <span>{reportState.message}</span>
              <button
                type="button"
                onClick={fetchProfitReport}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold transition cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>إعادة المحاولة</span>
              </button>
            </div>
          )}

          {reportState.status === 'ready' && (
            <>
              {reportState.data.scope === 'full' && (reportState.data.summary.estimated_revenue || 0) > 0 && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-900 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                  <span>
                    تنبيه شفافية: يوجد إيراد بقيمة{' '}
                    <strong className="font-mono">
                      {formatMoney(reportState.data.summary.estimated_revenue)} ج.م
                    </strong>{' '}
                    مبني على تكلفة تقديرية (<span className="font-mono">estimated</span>) من فواتير سابقة أو بنود محذوفة.
                  </span>
                </div>
              )}

              {/* Summary KPI Cards for Profit */}
              {reportState.data.scope === 'full' && (
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <div className="p-3.5 rounded-xl bg-sky-50 border border-sky-200">
                    <span className="text-[11px] font-bold text-sky-800 block">صافي الإيراد (من البنود)</span>
                    <span className="text-lg font-black text-[#0099DD] font-mono mt-1 block">
                      {formatMoney(reportState.data.summary.revenue)} ج.م
                    </span>
                  </div>
                  <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                    <span className="text-[11px] font-bold text-slate-600 block">التكلفة المتجمّدة</span>
                    <span className="text-lg font-black text-slate-800 font-mono mt-1 block">
                      {formatMoney(reportState.data.summary.cost)} ج.م
                    </span>
                  </div>
                  <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200">
                    <span className="text-[11px] font-bold text-emerald-800 block">صافي الربح</span>
                    <span className="text-lg font-black text-emerald-700 font-mono mt-1 block">
                      {formatMoney(reportState.data.summary.profit)} ج.م
                    </span>
                  </div>
                  <div className="p-3.5 rounded-xl bg-indigo-50 border border-indigo-200">
                    <span className="text-[11px] font-bold text-indigo-800 block">هامش الربح</span>
                    <span className="text-lg font-black text-indigo-700 font-mono mt-1 block">
                      {reportState.data.summary.revenue > 0
                        ? `${(((reportState.data.summary.profit || 0) / reportState.data.summary.revenue) * 100).toFixed(1)}%`
                        : '0%'}
                    </span>
                  </div>
                </div>
              )}

              {/* Period Breakdown Table */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="bg-slate-50 px-4 py-2.5 border-b border-slate-200 flex items-center justify-between text-xs font-bold text-slate-700">
                  <span>التفصيل حسب الفترة ({reportState.data.periods.length})</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-right text-xs">
                    <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200">
                      <tr>
                        <th className="p-3">بداية الفترة</th>
                        <th className="p-3">فواتير البيع</th>
                        <th className="p-3">مرتجعات</th>
                        <th className="p-3">صافي الإيراد</th>
                        {reportState.data.scope === 'full' && (
                          <>
                            <th className="p-3">التكلفة</th>
                            <th className="p-3">صافي الربح</th>
                            <th className="p-3">إيراد تقديري</th>
                          </>
                        )}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {reportState.data.periods.length === 0 ? (
                        <tr>
                          <td colSpan={reportState.data.scope === 'full' ? 7 : 4} className="p-6 text-center text-slate-400">
                            لا توجد أحداث بيع أو مرتجع مسجلة في هذه الفترة.
                          </td>
                        </tr>
                      ) : (
                        reportState.data.periods.map((row) => (
                          <tr key={row.period_start} className="hover:bg-slate-50">
                            <td className="p-3 font-mono font-bold text-slate-800">{formatIsoToDmyDash(row.period_start)}</td>
                            <td className="p-3 font-mono font-bold text-slate-700">{row.invoices}</td>
                            <td className="p-3 font-mono font-bold text-rose-600">
                              {(row.return_invoices || 0) > 0 ? row.return_invoices : '-'}
                            </td>
                            <td className="p-3 font-mono font-bold text-[#0099DD]">
                              {formatMoney(row.revenue)} ج.م
                            </td>
                            {reportState.data.scope === 'full' && (
                              <>
                                <td className="p-3 font-mono text-slate-600">
                                  {formatMoney(row.cost)} ج.م
                                </td>
                                <td
                                  className={`p-3 font-mono font-black ${
                                    (row.profit || 0) >= 0 ? 'text-emerald-700' : 'text-rose-600'
                                  }`}
                                >
                                  {formatMoney(row.profit)} ج.م
                                </td>
                                <td className="p-3 font-mono text-amber-700">
                                  {(row.estimated_revenue || 0) > 0
                                    ? `${formatMoney(row.estimated_revenue)} ج.م`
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
              {reportState.data.scope === 'full' && reportState.data.invoices.length > 0 && (
                <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
                  {/* Per Invoice Breakdown */}
                  <div className="xl:col-span-2 border border-slate-200 rounded-xl overflow-hidden">
                    <div className="bg-slate-50 px-4 py-2.5 border-b border-slate-200 text-xs font-bold text-slate-700 flex items-center gap-2">
                      <DollarSign className="w-3.5 h-3.5 text-emerald-600" />
                      <span>تفصيل أرباح الفواتير ({reportState.data.invoices.length})</span>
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
                          {reportState.data.invoices.map((inv) => (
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
                                {formatMoney(inv.revenue)}
                              </td>
                              <td className="p-2.5 font-mono text-slate-600">{formatMoney(inv.cost)}</td>
                              <td
                                className={`p-2.5 font-mono font-black ${
                                  inv.profit >= 0 ? 'text-emerald-700' : 'text-rose-600'
                                }`}
                              >
                                {formatMoney(inv.profit)}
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
                      {reportState.data.byAgent.map((ag, idx) => (
                        <div key={ag.sales_agent_id || idx} className="p-3 flex items-center justify-between text-xs">
                          <div>
                            <div className="font-bold text-slate-900">{ag.sales_agent_name}</div>
                            <div className="text-[10px] text-slate-500">{ag.invoices} فواتير • إيراد: {formatMoney(ag.revenue)} ج.م</div>
                          </div>
                          <div className="text-left">
                            <span
                              className={`font-mono font-black block ${
                                ag.profit >= 0 ? 'text-emerald-700' : 'text-rose-600'
                              }`}
                            >
                              {formatMoney(ag.profit)} ج.م
                            </span>
                            <span className="text-[10px] text-slate-400">صافي الربح</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </>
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

          {!canViewFinancialReport ? (
            <div className="py-8 text-center text-xs text-slate-400">
              إحصائيات الموديلات الأكثر طلباً متاحة لصلاحية المبيعات أو عرض الأرباح.
            </div>
          ) : reportState.status === 'loading' ? (
            <div className="py-8 text-center text-xs text-slate-400">جاري التحميل...</div>
          ) : reportState.status === 'error' ? (
            <div className="py-8 text-center text-xs text-rose-600 font-bold">تعذر تحميل بيانات الموديلات.</div>
          ) : reportState.data.topModels.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400">
              لم تسجل طلبات مكتملة بعد لحساب الموديلات الأكثر طلباً.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {reportState.data.topModels.map((m, idx) => (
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
                      {formatMoney(m.revenue)} ج.م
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
