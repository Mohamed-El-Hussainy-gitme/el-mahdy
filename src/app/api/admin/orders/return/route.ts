import { NextRequest, NextResponse } from 'next/server';
import {
  verifyStaffCaller,
  canEditOrReturnOrdersAdminOrManager,
} from '@/lib/adminAuth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const auth = await verifyStaffCaller(
      req,
      canEditOrReturnOrdersAdminOrManager,
      'صلاحية تسجيل المرتجع المالي مقصورة على مدير النظام أو صلاحية إدارة الطلبات'
    );
    if (!auth.ok) return auth.response;
    const { profile, supabaseAdmin } = auth;

    const body = await req.json();
    const { orderId, lines, reason } = body;

    if (!orderId || !Array.isArray(lines) || lines.length === 0) {
      return NextResponse.json(
        { success: false, error: 'يرجى تحديد الطلب وبند واحد على الأقل للمرتجع' },
        { status: 400 }
      );
    }

    const sanitizedLines = lines
      .map((ln: any) => ({
        order_item_id: String(ln.order_item_id || ''),
        qty: Math.floor(Number(ln.qty) || 0),
      }))
      .filter((ln) => ln.order_item_id && ln.qty > 0);

    if (sanitizedLines.length === 0) {
      return NextResponse.json(
        { success: false, error: 'يجب تحديد كمية أكبر من صفر لبند واحد على الأقل' },
        { status: 400 }
      );
    }

    const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc('sp_record_return', {
      p_order_id: orderId,
      p_lines: sanitizedLines,
      p_reason: reason ? String(reason).trim() : null,
      p_actor: profile.id,
    });

    if (rpcErr) {
      console.error('sp_record_return RPC error:', rpcErr);
      return NextResponse.json(
        { success: false, error: rpcErr.message || 'فشل تسجيل المرتجع' },
        { status: 400 }
      );
    }

    if (!rpcRes || rpcRes.success !== true) {
      return NextResponse.json(
        { success: false, error: rpcRes?.message || 'فشل تسجيل المرتجع' },
        { status: 400 }
      );
    }

    return NextResponse.json({
      success: true,
      returned_all: Boolean(rpcRes.returned_all),
      order_status: rpcRes.order_status,
      returned_revenue: Number(rpcRes.returned_revenue) || 0,
      returned_profit: Number(rpcRes.returned_profit) || 0,
      message: rpcRes.returned_all
        ? 'تم تسجيل المرتجع الكامل وإصدار حدث مرتجع سالب في دفتر الأرباح'
        : 'تم تسجيل المرتجع الجزئي بنجاح وبقيت الفاتورة بحالة تم التسليم مع قيد الحدث السالب',
    });
  } catch (err: any) {
    console.error('Order return POST error:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'حدث خطأ أثناء تسجيل المرتجع' },
      { status: 500 }
    );
  }
}
