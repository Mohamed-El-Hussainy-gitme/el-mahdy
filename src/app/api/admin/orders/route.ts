import { NextRequest, NextResponse } from 'next/server';
import {
  verifyStaffCaller,
  canManageOrdersProfile,
  isAdminProfile,
} from '@/lib/adminAuth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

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
