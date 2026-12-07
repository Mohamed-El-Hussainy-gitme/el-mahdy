import { NextRequest, NextResponse } from 'next/server';
import sharp from 'sharp';
import {
  verifyStaffCaller,
  canManageProductsProfile,
  canManageCategoriesProfile,
} from '@/lib/adminAuth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const auth = await verifyStaffCaller(
      req,
      (p) => canManageProductsProfile(p) || canManageCategoriesProfile(p),
      'غير مصرح لك برفع الصور'
    );
    if (!auth.ok) return auth.response;
    const { supabaseAdmin } = auth;

    const formData = await req.formData();
    const file = formData.get('file') as File | null;
    const folder = (formData.get('folder') as string) || 'products';

    if (!file) {
      return NextResponse.json({ success: false, error: 'لم يتم إرسال أي ملف' }, { status: 400 });
    }

    // Convert file to buffer for Sharp processing
    const arrayBuffer = await file.arrayBuffer();
    const inputBuffer = Buffer.from(arrayBuffer);

    // Compress & convert to WebP using Sharp
    let outputBuffer: Buffer;
    try {
      outputBuffer = await sharp(inputBuffer)
        .resize({ width: 1000, height: 1000, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80, effort: 4 })
        .toBuffer();
    } catch (sharpErr) {
      console.warn('Sharp compression failed, using original buffer:', sharpErr);
      outputBuffer = inputBuffer;
    }

    // Generate unique filename
    const cleanBase = file.name.replace(/\.[^/.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30);
    const fileName = `${folder}/${Date.now()}-${cleanBase || 'img'}.webp`;

    // Upload using Supabase Admin client (Service Role - No RLS block)
    const { data: uploadData, error: uploadErr } = await supabaseAdmin.storage
      .from('product-images')
      .upload(fileName, outputBuffer, {
        contentType: 'image/webp',
        cacheControl: '31536000', // 1 year cache
        upsert: true,
      });

    if (uploadErr) {
      console.error('Admin storage upload error:', uploadErr);
      return NextResponse.json({ success: false, error: uploadErr.message }, { status: 500 });
    }

    // Get public URL
    const { data: urlData } = supabaseAdmin.storage.from('product-images').getPublicUrl(fileName);

    return NextResponse.json({
      success: true,
      url: urlData.publicUrl,
      path: fileName,
    });
  } catch (err: any) {
    console.error('Server upload exception:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'حدث خطأ أثناء معالجة الصورة على الخادم' },
      { status: 500 }
    );
  }
}
