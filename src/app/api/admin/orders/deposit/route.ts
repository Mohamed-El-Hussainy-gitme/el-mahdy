import { NextRequest, NextResponse } from 'next/server';
import { verifyStaffCaller, canManageOrdersProfile } from '@/lib/adminAuth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const auth = await verifyStaffCaller(
      req,
      canManageOrdersProfile,
      'ليس لديك صلاحية تسجيل الدفعات'
    );
    if (!auth.ok) return auth.response;
    const { profile, supabaseAdmin } = auth;

    const body = await req.json();
    const { orderId, amount, notes } = body;

    if (!orderId || amount === undefined || isNaN(Number(amount))) {
      return NextResponse.json({ success: false, error: 'بيانات الدفعة غير مكتملة' }, { status: 400 });
    }

    const depositAmount = Math.max(0, parseFloat(amount));

    // Verify order exists
    const { data: order, error: orderErr } = await supabaseAdmin
      .from('orders')
      .select('id, order_number, status, total_amount, notes')
      .eq('id', orderId)
      .maybeSingle();

    if (orderErr || !order) {
      return NextResponse.json({ success: false, error: 'لم يتم العثور على الطلبية' }, { status: 404 });
    }

    // Validate deposit doesn't exceed total
    if (depositAmount > order.total_amount) {
      return NextResponse.json(
        { success: false, error: `الدفعة (${depositAmount} ج.م) تتجاوز إجمالي الفاتورة (${order.total_amount} ج.م)` },
        { status: 400 }
      );
    }

    const nowIso = new Date().toISOString();

    const { error: updateErr } = await supabaseAdmin
      .from('orders')
      .update({
        deposit_amount: depositAmount,
        deposit_notes: notes || null,
        deposit_recorded_by: profile.id,
        deposit_recorded_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', orderId);

    if (updateErr) {
      console.error('Deposit update error:', updateErr);
      return NextResponse.json({ success: false, error: updateErr.message }, { status: 500 });
    }

    try {
      await supabaseAdmin.from('audit_logs').insert({
        action: 'order_deposit_recorded',
        actor_id: profile.id,
        target_id: orderId,
        target_type: 'order',
        metadata: {
          order_id: orderId,
          order_number: order.order_number,
          deposit_amount: depositAmount,
          total_amount: order.total_amount,
          remaining: order.total_amount - depositAmount,
          notes: notes || null,
        },
        severity: 'info',
      });
    } catch (auditErr) {
      console.warn('Audit log write error:', auditErr);
    }

    return NextResponse.json({
      success: true,
      message: `تم تسجيل دفعة ${depositAmount.toFixed(2)} ج.م بنجاح`,
      deposit_amount: depositAmount,
      deposit_notes: notes || null,
      deposit_recorded_at: nowIso,
    });
  } catch (err: any) {
    console.error('Deposit POST error:', err);
    return NextResponse.json({ success: false, error: err?.message || 'حدث خطأ في الخادم' }, { status: 500 });
  }
}
