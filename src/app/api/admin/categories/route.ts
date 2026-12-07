import { NextRequest, NextResponse } from 'next/server';
import { verifyStaffCaller, canManageCategoriesProfile } from '@/lib/adminAuth';

// ── POST: Create New Category / Catalog ─────────────────────────────────────
export async function POST(request: NextRequest) {
  try {
    const auth = await verifyStaffCaller(
      request,
      canManageCategoriesProfile,
      'صلاحية مرفوضة: حسابك لا يملك صلاحية إدارة أو تعديل التصنيفات والكتالوجات'
    );
    if (!auth.ok) return auth.response;
    const { supabaseAdmin } = auth;

    const body = await request.json();
    const { id, name_ar, slug, parent_id, icon, image_url, sort_order, is_active } = body;

    if (!name_ar || !name_ar.trim()) {
      return NextResponse.json({ success: false, error: 'اسم التصنيف مطلوب' }, { status: 400 });
    }

    let finalSlug = slug ? String(slug).trim() : 'cat-' + Date.now();
    const { data: existingSlug } = await supabaseAdmin
      .from('categories')
      .select('id')
      .eq('slug', finalSlug)
      .maybeSingle();
    if (existingSlug) {
      finalSlug = `${finalSlug}-${Math.floor(Math.random() * 1000)}`;
    }

    const insertPayload: Record<string, any> = {
      id: id || crypto.randomUUID(),
      name_ar: name_ar.trim(),
      slug: finalSlug,
      parent_id: parent_id || null,
      icon: icon || 'Folder',
      image_url: image_url || null,
      sort_order: typeof sort_order === 'number' ? sort_order : 1,
      is_active: is_active !== false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const { data, error } = await supabaseAdmin
      .from('categories')
      .insert(insertPayload)
      .select()
      .single();

    if (error) {
      return NextResponse.json({ success: false, error: `فشل حفظ التصنيف: ${error.message}` }, { status: 500 });
    }

    return NextResponse.json({ success: true, category: data });
  } catch (err: unknown) {
    return NextResponse.json({ success: false, error: err instanceof Error ? err.message : 'حدث خطأ غير متوقع' }, { status: 500 });
  }
}

// ── PATCH: Update Category / Catalog ────────────────────────────────────────
export async function PATCH(request: NextRequest) {
  try {
    const auth = await verifyStaffCaller(
      request,
      canManageCategoriesProfile,
      'صلاحية مرفوضة: حسابك لا يملك صلاحية إدارة أو تعديل التصنيفات والكتالوجات'
    );
    if (!auth.ok) return auth.response;
    const { supabaseAdmin } = auth;

    const body = await request.json();
    const { id, ...updates } = body;

    if (!id) {
      return NextResponse.json({ success: false, error: 'معرف التصنيف مطلوب (id)' }, { status: 400 });
    }

    const patchPayload: Record<string, any> = {
      updated_at: new Date().toISOString(),
    };

    if (updates.name_ar !== undefined) patchPayload.name_ar = String(updates.name_ar).trim();
    if (updates.slug !== undefined) {
      let finalSlug = String(updates.slug).trim();
      const { data: existingSlug } = await supabaseAdmin
        .from('categories')
        .select('id')
        .eq('slug', finalSlug)
        .neq('id', id)
        .maybeSingle();
      if (existingSlug) {
        finalSlug = `${finalSlug}-${Math.floor(Math.random() * 1000)}`;
      }
      patchPayload.slug = finalSlug;
    }
    if (updates.parent_id !== undefined) patchPayload.parent_id = updates.parent_id || null;
    if (updates.icon !== undefined) patchPayload.icon = updates.icon;
    if (updates.image_url !== undefined) patchPayload.image_url = updates.image_url || null;
    if (updates.sort_order !== undefined) patchPayload.sort_order = Number(updates.sort_order);
    if (updates.is_active !== undefined) patchPayload.is_active = !!updates.is_active;

    const { data, error } = await supabaseAdmin
      .from('categories')
      .update(patchPayload)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      return NextResponse.json({ success: false, error: `فشل تحديث التصنيف: ${error.message}` }, { status: 500 });
    }

    return NextResponse.json({ success: true, category: data });
  } catch (err: unknown) {
    return NextResponse.json({ success: false, error: err instanceof Error ? err.message : 'حدث خطأ أثناء التحديث' }, { status: 500 });
  }
}

// ── DELETE: Delete Category / Catalog ───────────────────────────────────────
export async function DELETE(request: NextRequest) {
  try {
    const auth = await verifyStaffCaller(
      request,
      canManageCategoriesProfile,
      'صلاحية مرفوضة: حسابك لا يملك صلاحية إدارة أو تعديل التصنيفات والكتالوجات'
    );
    if (!auth.ok) return auth.response;
    const { supabaseAdmin } = auth;

    const { searchParams } = new URL(request.url);
    const categoryId = searchParams.get('id');

    if (!categoryId) {
      return NextResponse.json({ success: false, error: 'معرف التصنيف مطلوب (id)' }, { status: 400 });
    }

    // 1. Unlink child categories (set parent_id = null)
    await supabaseAdmin
      .from('categories')
      .update({ parent_id: null })
      .eq('parent_id', categoryId);

    // 2. Unlink product relationships
    await supabaseAdmin
      .from('product_categories')
      .delete()
      .eq('category_id', categoryId);

    // 3. Delete category
    const { error: delErr } = await supabaseAdmin
      .from('categories')
      .delete()
      .eq('id', categoryId);

    if (delErr) {
      return NextResponse.json({
        success: false,
        error: `فشل مسح التصنيف: ${delErr.message}`,
      }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      message: 'تم حذف التصنيف بنجاح',
    });
  } catch (err: unknown) {
    return NextResponse.json({
      success: false,
      error: err instanceof Error ? err.message : 'حدث خطأ أثناء حذف التصنيف',
    }, { status: 500 });
  }
}
