import { NextRequest, NextResponse } from 'next/server';
import {
  verifyStaffCaller,
  canManageOrdersProfile,
  canViewOrdersProfile,
  canEditOrReturnOrdersAdminOrManager,
  isAdminProfile,
} from '@/lib/adminAuth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// ── GET: Fetch Orders with live LEFT JOIN on public.user_profiles (never leaks cost_unit) ──
export async function GET(req: NextRequest) {
  try {
    const auth = await verifyStaffCaller(
      req,
      canViewOrdersProfile,
      'ليس لديك صلاحية عرض قائمة الطلبات'
    );
    if (!auth.ok) return auth.response;
    const { profile, supabaseAdmin } = auth;

    let query = supabaseAdmin
      .from('orders')
      .select(`
        id, order_number, customer_id, sales_agent_id, status, total_amount,
        shipping_address, carrier_name, waybill_number, tracking_notes,
        return_reason, return_notes, notes,
        created_at, confirmed_at, shipped_at, delivered_at, returned_at, updated_at,
        deposit_amount, deposit_notes, deposit_recorded_at,
        order_items(id, order_id, product_id, product_title, product_sku, model_id, quantity, returned_quantity, unit_price, subtotal, created_at, products(title_ar, sku), master_models(model_name)),
        customer:user_profiles!customer_id(full_name, phone, company_name),
        sales_agent:user_profiles!sales_agent_id(full_name, phone)
      `)
      .order('created_at', { ascending: false });

    const isFullOrderViewer = canEditOrReturnOrdersAdminOrManager(profile);
    if (!isFullOrderViewer) {
      if (profile.role === 'warehouse_preparer' || profile.role === 'warehouse') {
        query = query.in('status', ['preparation', 'shipping']);
      } else {
        query = query.or(`sales_agent_id.eq.${profile.id},sales_agent_id.is.null`);
      }
    }

    const { data, error } = await query;
    if (error) {
      return NextResponse.json({ success: false, error: error.message }, { status: 500 });
    }

    const orders = (data || []).map((o: any) => {
      const cust = Array.isArray(o.customer) ? o.customer[0] : o.customer;
      const rep = Array.isArray(o.sales_agent) ? o.sales_agent[0] : o.sales_agent;
      const resolvedCustomerName = cust?.full_name?.trim() || 'عميل';
      const resolvedRepName = rep?.full_name?.trim() || 'غير معين';

      return {
        id: o.id,
        order_number: o.order_number,
        customer_id: o.customer_id,
        customer_name: resolvedCustomerName,
        display_customer_name: resolvedCustomerName,
        customer_phone: cust?.phone || '',
        customer_company: cust?.company_name || undefined,
        sales_agent_id: o.sales_agent_id || undefined,
        sales_agent_name: o.sales_agent_id ? resolvedRepName : undefined,
        display_sales_agent_name: resolvedRepName,
        sales_agent_phone: rep?.phone || undefined,
        status: o.status,
        total_amount: Number(o.total_amount) || 0,
        shipping_address: o.shipping_address,
        carrier_name: o.carrier_name,
        waybill_number: o.waybill_number,
        tracking_notes: o.tracking_notes,
        return_reason: o.return_reason,
        return_notes: o.return_notes,
        notes: o.notes,
        created_at: o.created_at,
        confirmed_at: o.confirmed_at,
        shipped_at: o.shipped_at,
        delivered_at: o.delivered_at,
        returned_at: o.returned_at,
        deposit_amount: o.deposit_amount ? Number(o.deposit_amount) : 0,
        deposit_notes: o.deposit_notes || undefined,
        deposit_recorded_at: o.deposit_recorded_at || undefined,
        items: (o.order_items || []).map((it: any) => {
          const prod = Array.isArray(it.products) ? it.products[0] : it.products;
          const mdl = Array.isArray(it.master_models) ? it.master_models[0] : it.master_models;
          return {
            id: it.id,
            order_id: it.order_id,
            product_id: it.product_id,
            product_title: it.product_title || prod?.title_ar || 'منتج',
            product_sku: it.product_sku || prod?.sku || '',
            model_id: it.model_id,
            model_name: mdl?.model_name,
            quantity: it.quantity,
            returned_quantity: Number(it.returned_quantity) || 0,
            unit_price: Number(it.unit_price),
            subtotal: Number(it.subtotal),
          };
        }),
      };
    });

    return NextResponse.json({ success: true, orders });
  } catch (err: any) {
    console.error('Order GET error:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'حدث خطأ أثناء تحميل الطلبات' },
      { status: 500 }
    );
  }
}

export async function PUT(req: NextRequest) {
  try {
    const auth = await verifyStaffCaller(
      req,
      canManageOrdersProfile,
      'ليس لديك صلاحية تعديل بنود الفاتورة'
    );
    if (!auth.ok) return auth.response;
    const { profile, supabaseAdmin } = auth;

    const body = await req.json();
    const { orderId, items, editReason } = body;

    if (!orderId || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ success: false, error: 'بيانات الطلبية غير مكتملة' }, { status: 400 });
    }

    const sanitizedItems = items.map((it: any) => ({
      id: it.id && !String(it.id).startsWith('new-') ? String(it.id) : '',
      product_id: it.product_id ? String(it.product_id) : '',
      model_id: it.model_id ? String(it.model_id) : '',
      product_title: it.product_title ? String(it.product_title) : '',
      product_sku: it.product_sku ? String(it.product_sku) : '',
      quantity: Math.max(1, parseInt(it.quantity, 10) || 1),
      unit_price: Math.max(0, parseFloat(it.unit_price) || 0),
    }));

    const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc('sp_update_order_items', {
      p_order_id: orderId,
      p_items: sanitizedItems,
      p_reason: editReason || null,
      p_actor: profile.id,
    });

    if (rpcErr) {
      console.error('sp_update_order_items RPC error:', rpcErr);
      return NextResponse.json(
        { success: false, error: rpcErr.message || 'فشل تحديث بنود الطلبية' },
        { status: 400 }
      );
    }

    if (!rpcRes || rpcRes.success !== true) {
      return NextResponse.json(
        { success: false, error: rpcRes?.message || 'فشل تحديث بنود الطلبية' },
        { status: 400 }
      );
    }

    return NextResponse.json({
      success: true,
      message: 'تم تحديث الفاتورة وإعادة حساب الإجمالي بنجاح',
      total_amount: Number(rpcRes.total_amount) || 0,
    });
  } catch (err: any) {
    console.error('Order PUT error:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'حدث خطأ في الخادم' },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const auth = await verifyStaffCaller(
      req,
      isAdminProfile,
      'صلاحية المدير العام مطلوبة لحذف الطلبيات'
    );
    if (!auth.ok) return auth.response;
    const { profile, supabaseAdmin } = auth;

    const { searchParams } = new URL(req.url);
    const orderId = searchParams.get('orderId');

    if (!orderId) {
      return NextResponse.json({ success: false, error: 'معرف الطلبية مطلوب' }, { status: 400 });
    }

    // Fetch order to validate status
    const { data: order, error: orderErr } = await supabaseAdmin
      .from('orders')
      .select('id, order_number, status, total_amount')
      .eq('id', orderId)
      .maybeSingle();

    if (orderErr || !order) {
      return NextResponse.json({ success: false, error: 'لم يتم العثور على الطلبية' }, { status: 404 });
    }

    const deletableStatuses = ['pending', 'returned'];
    if (!deletableStatuses.includes(order.status)) {
      return NextResponse.json(
        { success: false, error: 'يمكن حذف الطلبيات المعلقة أو المرتجعة فقط. الطلبيات قيد التجهيز أو الشحن أو المسلمة لا يمكن حذفها.' },
        { status: 400 }
      );
    }

    // Explicitly block deleting any order that has profit_events (e.g., delivered then returned)
    const { count: eventsCount, error: evErr } = await supabaseAdmin
      .from('profit_events')
      .select('id', { count: 'exact', head: true })
      .eq('order_id', orderId);

    if (!evErr && (eventsCount ?? 0) > 0) {
      return NextResponse.json(
        {
          success: false,
          error: 'لا يمكن حذف هذه الطلبية لأن عليها أحداث ربح أو مرتجع مسجلة في دفتر الأرباح. تبقى محفوظة كمرجع للأرقام في التقارير.',
        },
        { status: 400 }
      );
    }

    // Delete order_items first (safe when no profit_events exist)
    await supabaseAdmin.from('order_items').delete().eq('order_id', orderId);

    const { error: delErr } = await supabaseAdmin.from('orders').delete().eq('id', orderId);
    if (delErr) {
      const isRestrict = delErr.code === '23503' || delErr.message?.includes('profit_events');
      return NextResponse.json(
        {
          success: false,
          error: isRestrict
            ? 'لا يمكن حذف هذه الطلبية لأن عليها أحداث ربح مسجلة في دفتر الأرباح.'
            : delErr.message,
        },
        { status: isRestrict ? 400 : 500 }
      );
    }

    // Audit log
    try {
      await supabaseAdmin.from('audit_logs').insert({
        action: 'order_deleted',
        actor_id: profile.id,
        target_id: orderId,
        target_type: 'order',
        metadata: {
          order_id: orderId,
          order_number: order.order_number,
          status: order.status,
          total_amount: order.total_amount,
        },
        severity: 'warn',
      });
    } catch (auditErr) {
      console.warn('Audit log write error:', auditErr);
    }

    return NextResponse.json({
      success: true,
      message: `تم حذف الطلبية ${order.order_number} بنجاح`,
    });
  } catch (err: any) {
    console.error('Order DELETE error:', err);
    return NextResponse.json({ success: false, error: err?.message || 'حدث خطأ في الخادم' }, { status: 500 });
  }
}
