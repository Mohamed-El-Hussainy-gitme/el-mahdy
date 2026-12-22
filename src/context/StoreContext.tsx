'use client';

import React, { createContext, useContext, useState, useEffect, useMemo, useCallback } from 'react';
import {
  Product,
  Category,
  CartItem,
  Order,
  OrderItem,
  UserProfile,
  ShortageRequest,
  MasterModel,
  OrderStatus,
  ProductModelMatrixItem,
  StockStatus,
  UserRole,
  InventoryAdjustment,
  AdjustmentType,
  ReturnReason,
  StoreSettings,
  CustomRole,
  AssignmentType,
  SalesRepAssignment,
  SalesRepPerformanceReport,
} from '@/types';
import { supabase, isSupabaseConfigured } from '@/lib/supabase';
import { buildCategoryTree, validateCategoryDeletion } from '@/services/categoryService';
import { calculateStockStatus, deductStockForOrder, enforceModelMOQ } from '@/services/matrixService';
import { playOrderChime } from '@/lib/notificationSound';
import { normalizeEgyptianPhone, isValidEgyptianMobile } from '@/utils/phoneUtils';
import { auditLog, phoneHint, logOrderTransition } from '@/lib/logger';
import { clientCache, CACHE_KEYS, invalidateCatalogCache } from '@/lib/cache';



/**
 * Generates an RFC4122-compliant UUID v4.
 */
function generateUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// Permanent Sticky Sales Representative for MH EL MAHDY B2B
export const DEFAULT_STICKY_SALES_REP: UserProfile = {
  id: '00000004-0000-0000-0000-000000000002',
  email: 'sales@elmahdy.com',
  full_name: 'أحمد محمود (مندوب المبيعات المعتمد)',
  phone: '201012345678',
  role: 'sales_agent',
};

export const DEFAULT_CUSTOM_ROLES: CustomRole[] = [
  {
    id: '00000008-0000-0000-0000-000000000001',
    name_ar: 'مدير النظام (Admin)',
    description: 'صلاحيات كاملة وغير مقيدة على كافة أقسام وإعدادات النظام',
    is_system: true,
    can_manage_products: true,
    can_receive_customers: true,
    can_manage_orders: true,
    can_manage_categories: true,
    can_manage_matrix: true,
    can_manage_customers: true,
    can_manage_shortages: true,
    can_manage_settings: true,
    can_view_profit: true,
  },
  {
    id: '00000008-0000-0000-0000-000000000002',
    name_ar: 'مندوب مبيعات معتمد (Sales Agent)',
    description: 'استقبال ومتابعة العملاء والطلبات وتسجيل النواقص',
    is_system: true,
    can_manage_products: false,
    can_receive_customers: true,
    can_manage_orders: true,
    can_manage_categories: false,
    can_manage_matrix: false,
    can_manage_customers: true,
    can_manage_shortages: true,
    can_manage_settings: false,
    can_view_profit: false,
  },
  {
    id: '00000008-0000-0000-0000-000000000003',
    name_ar: 'مسؤول المستودع والتجهيز (Warehouse)',
    description: 'تجهيز طلبيات الشحن ومطابقة المخزون ومصفوفة الموديلات',
    is_system: true,
    can_manage_products: false,
    can_receive_customers: false,
    can_manage_orders: true,
    can_manage_categories: false,
    can_manage_matrix: true,
    can_manage_customers: false,
    can_manage_shortages: false,
    can_manage_settings: false,
    can_view_profit: false,
  },
];

interface StoreContextType {
  // Sync Status
  isLoading: boolean;
  refreshData: () => Promise<void>;

  // Categories & CRUD
  categories: Category[];
  categoriesTree: Category[];
  addCategory: (cat: { name_ar: string; slug: string; parent_id?: string | null; icon?: string; image_url?: string | null }) => Promise<{ success: boolean; message?: string }>;
  updateCategory: (id: string, cat: Partial<Category>) => Promise<{ success: boolean; message?: string }>;
  deleteCategory: (id: string) => Promise<{ success: boolean; message?: string }>;
  selectedCategorySlug: string;
  setSelectedCategorySlug: (slug: string) => void;

  // Products & CRUD
  products: Product[];
  isCategoryLinksReady: boolean;
  addProduct: (product: {
    sku: string;
    title_ar: string;
    description_ar?: string;
    price: number;
    cost_price?: number;
    image_url: string;
    gallery_urls?: string[];
    is_exchange_only: boolean;
    is_featured: boolean;
    has_compatibility_matrix: boolean;
    category_ids: string[];
  }) => Promise<Product>;
  updateProduct: (id: string, product: Partial<Product>) => Promise<void>;
  deleteProduct: (id: string) => Promise<{ success: boolean; message?: string }>;
  toggleProductActive: (id: string, active: boolean) => Promise<void>;

  // Master Models & Compatibility Matrix CRUD
  masterModels: MasterModel[];
  addMasterModel: (model: { brand: string; series?: string; model_name: string; release_year?: number }) => Promise<MasterModel>;
  deleteMasterModel: (id: string) => Promise<void>;
  addModelToMatrix: (productId: string, modelId: string, stock: number, moq: number) => Promise<void>;
  bulkAddModelsToMatrix: (productId: string, items: Array<{ model_id: string; stock_quantity: number; moq: number }>) => Promise<void>;
  copyProductMatrix: (sourceProductId: string, targetProductId: string, overrideStock?: number) => Promise<void>;
  updateMatrixItem: (productId: string, matrixId: string, stock: number, moq: number, status: StockStatus) => Promise<void>;
  deleteMatrixItem: (productId: string, matrixId: string) => Promise<void>;

  // Inventory Adjustments
  inventoryAdjustments: InventoryAdjustment[];
  addInventoryAdjustment: (adj: {
    product_id: string;
    model_id?: string;
    adjustment_type: AdjustmentType;
    quantity_before: number;
    quantity_change: number;
    quantity_after: number;
    reason: string;
  }) => Promise<void>;

  // Filters
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  selectedBrand: string | null;
  setSelectedBrand: (brand: string | null) => void;
  priceRange: [number, number];
  setPriceRange: (range: [number, number]) => void;
  onlyFeatured: boolean;
  setOnlyFeatured: (val: boolean) => void;
  clearFilters: () => void;

  // Cart
  cart: CartItem[];
  addToCart: (product: Product, model?: MasterModel, quantity?: number) => void;
  removeFromCart: (productId: string, modelId?: string) => void;
  updateCartQuantity: (productId: string, quantity: number, modelId?: string) => void;
  clearCart: () => void;
  cartTotal: number;
  cartItemsCount: number;
  isCartOpen: boolean;
  setIsCartOpen: (open: boolean) => void;

  // Modals
  compatibilityProduct: Product | null;
  openCompatibilityModal: (product: Product) => void;
  closeCompatibilityModal: () => void;
  isShortageModalOpen: boolean;
  setIsShortageModalOpen: (open: boolean) => void;
  isAccountModalOpen: boolean;
  setIsAccountModalOpen: (open: boolean) => void;
  accountModalTab: 'menu' | 'login' | 'register' | 'orders';
  setAccountModalTab: (tab: 'menu' | 'login' | 'register' | 'orders') => void;
  openAccountModalWithTab: (tab: 'menu' | 'login' | 'register' | 'orders') => void;

  // Customer Auth (Sticky Rep & Separated Login / Registration)
  currentUser: UserProfile | null;
  setCurrentUser: (user: UserProfile | null) => void;
  loginCustomer: (phone: string) => Promise<{ success: boolean; message?: string; user?: UserProfile }>;
  registerCustomer: (name: string, phone: string, company?: string, address?: string, preferredSalesRepId?: string) => Promise<{ success: boolean; message?: string; user?: UserProfile }>;
  fetchCustomerOrders: (customerId?: string, phone?: string) => Promise<void>;
  logout: () => void;
  assignedSalesAgent: UserProfile;
  customers: UserProfile[];
  staffMembers: UserProfile[];
  salesRepAssignments: SalesRepAssignment[];
  assignCustomerSalesRep: (customerId: string, salesRepId: string, notes?: string, reassignPendingOrders?: boolean) => Promise<{ success: boolean; message?: string }>;
  customerChangeSalesRep: (preferredSalesRepId?: string, notes?: string) => Promise<{ success: boolean; message?: string }>;
  getLeastLoadedSalesRep: () => UserProfile | null;
  customerSpendMap: Record<string, { netRevenue: number; saleInvoices: number }>;
  getSalesRepPerformanceReports: () => SalesRepPerformanceReport[];
  adminCreateCustomer: (data: { full_name: string; phone: string; company_name?: string; sales_rep_id?: string; notes?: string }) => Promise<{ success: boolean; message?: string; customer?: UserProfile }>;
  adminUpdateCustomer: (id: string, updates: { full_name?: string; phone?: string; company_name?: string; sales_rep_id?: string; is_active?: boolean; notes?: string }) => Promise<{ success: boolean; message?: string }>;
  adminToggleCustomerActive: (id: string, isActive: boolean) => Promise<{ success: boolean; message?: string }>;
  adminDeleteCustomer: (id: string) => Promise<{ success: boolean; message?: string }>;
  adminApproveCustomer: (id: string) => Promise<{ success: boolean; message?: string }>;
  adminRejectCustomer: (id: string, reason?: string) => Promise<{ success: boolean; message?: string }>;

  // Custom Roles & Permissions Management (Admin)
  customRoles: CustomRole[];
  addCustomRole: (newRole: Omit<CustomRole, 'id' | 'created_at' | 'updated_at'>) => Promise<{ success: boolean; message?: string }>;
  updateCustomRole: (id: string, updates: Partial<CustomRole>) => Promise<{ success: boolean; message?: string }>;
  deleteCustomRole: (id: string) => Promise<{ success: boolean; message?: string }>;

  // Staff / Admin Auth & RBAC
  staffSession: UserProfile | null;
  staffLogin: (email: string, pass: string) => Promise<{ success: boolean; message?: string; role?: UserRole }>;
  staffLogout: () => void;

  // Orders
  orders: Order[];
  placePendingOrder: (shippingAddress: string, notes?: string) => Promise<Order | null>;
  cancelCustomerOrder: (orderId: string, reason?: string) => Promise<{ success: boolean; message: string }>;
  updateOrderStatus: (
    orderId: string,
    status: OrderStatus,
    trackingNotes?: string,
    carrierName?: string,
    waybillNumber?: string,
    returnReason?: ReturnReason,
    returnNotes?: string
  ) => Promise<{ success: boolean; message?: string }>;
  updateOrderItems: (
    orderId: string,
    items: OrderItem[],
    editReason?: string
  ) => Promise<{ success: boolean; message?: string }>;
  recordOrderReturn: (
    orderId: string,
    lines: Array<{ order_item_id: string; qty: number }>,
    reason?: string
  ) => Promise<{ success: boolean; message?: string; returned_all?: boolean }>;
  addOrderDeposit: (
    orderId: string,
    amount: number,
    notes?: string
  ) => Promise<{ success: boolean; message?: string }>;
  deleteOrder: (
    orderId: string
  ) => Promise<{ success: boolean; message?: string }>;

  // Shortages
  shortages: ShortageRequest[];
  submitShortage: (brand: string, modelName: string, notes?: string) => Promise<void>;
  updateShortageStatus: (id: string, status: 'pending' | 'reviewed') => Promise<void>;

  // Comparison & Wishlist
  compareList: Product[];
  toggleCompare: (product: Product) => void;
  wishlist: string[];
  toggleWishlist: (productId: string) => void;
  isWishlistOpen: boolean;
  setIsWishlistOpen: (open: boolean) => void;
  clearWishlist: () => void;

  // Store Settings
  storeSettings: StoreSettings;
  updateStoreSettings: (newSettings: Partial<StoreSettings>) => Promise<void>;
}

const StoreContext = createContext<StoreContextType | undefined>(undefined);

export function StoreProvider({ children }: { children: React.ReactNode }) {
  // Pure state initialization — starts empty and hydrates live from Supabase
  const [categories, setCategories] = useState<Category[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [isCategoryLinksReady, setIsCategoryLinksReady] = useState<boolean>(false);
  const [masterModels, setMasterModels] = useState<MasterModel[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [shortages, setShortages] = useState<ShortageRequest[]>([]);
  const [inventoryAdjustments, setInventoryAdjustments] = useState<InventoryAdjustment[]>([]);
  const [customers, setCustomers] = useState<UserProfile[]>([]);
  const [staffMembers, setStaffMembers] = useState<UserProfile[]>([]);
  const [customRoles, setCustomRoles] = useState<CustomRole[]>(DEFAULT_CUSTOM_ROLES);
  const [salesRepAssignments, setSalesRepAssignments] = useState<SalesRepAssignment[]>([]);
  const [customerSpendMap, setCustomerSpendMap] = useState<Record<string, { netRevenue: number; saleInvoices: number }>>({});
  const [salesRepFinancialsMap, setSalesRepFinancialsMap] = useState<Record<string, { netRevenue: number; saleInvoices: number }>>({});
  const [isLoading, setIsLoading] = useState<boolean>(true);

  // Filters
  const [selectedCategorySlug, setSelectedCategorySlug] = useState<string>('all-products');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedBrand, setSelectedBrand] = useState<string | null>(null);
  const [priceRange, setPriceRange] = useState<[number, number]>([0, 7500]);
  const [onlyFeatured, setOnlyFeatured] = useState<boolean>(false);

  // Modals
  const [isCartOpen, setIsCartOpen] = useState<boolean>(false);
  const [isWishlistOpen, setIsWishlistOpen] = useState<boolean>(false);
  const [compatibilityProduct, setCompatibilityProduct] = useState<Product | null>(null);
  const [isShortageModalOpen, setIsShortageModalOpen] = useState<boolean>(false);
  const [isAccountModalOpen, setIsAccountModalOpen] = useState<boolean>(false);
  const [accountModalTab, setAccountModalTab] = useState<'menu' | 'login' | 'register' | 'orders'>('menu');
  const openAccountModalWithTab = (tab: 'menu' | 'login' | 'register' | 'orders') => {
    setAccountModalTab(tab);
    setIsAccountModalOpen(true);
  };

  // Cart
  const [cart, setCart] = useState<CartItem[]>([]);

  // Customer Auth
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const assignedSalesAgent = DEFAULT_STICKY_SALES_REP;

  // Staff / Admin Auth Session (hydrated safely in useEffect after mount)
  const [staffSession, setStaffSession] = useState<UserProfile | null>(null);

  // Compare & Wishlist
  const [compareList, setCompareList] = useState<Product[]>([]);
  const [wishlist, setWishlist] = useState<string[]>([]);

  // Store Settings
  const defaultSettings: StoreSettings = {
    store_name: 'MH EL MAHDY - متجر المهدي للتجارة والتوزيع',
    tagline: 'المنظومة المعتمدة لتوزيع إكسسوارات الهواتف وحماية الشاشات والملحقات الأصلية لقطاع الأعمال والشركات.',
    address: 'القاهرة - وسط البلد - شارع عبد العزيز / المستودع المركزي بمدينة نصر',
    phone: '01012345678',
    whatsapp_number: '201012345678',
    whatsapp_message: 'السلام عليكم، أرغب في الاستفسار عن طلب توريد بالجملة من متجر MH EL MAHDY',
    facebook_url: 'https://facebook.com/mhelmahdy',
    instagram_url: 'https://instagram.com/mhelmahdy',
    tiktok_url: 'https://tiktok.com/@mhelmahdy',
    telegram_url: 'https://t.me/mhelmahdy',
    youtube_url: 'https://youtube.com/@mhelmahdy',
    working_hours: 'السبت - الخميس: 9:00 ص - 10:00 م',
    announcement: 'شحن فوري وتوصيل لكافة محافظات الجمهورية للمحلات والشركات مع إصدار بوليصة شحن وتتبع مباشر.',
    default_moq: 5,
    delivery_promise_1: 'توصيل لكافة محافظات جمهورية مصر العربية للمحلات والشركات.',
    delivery_promise_2: 'تجهيز وشحن الطلبات بالتنسيق مع المندوب المعتمد ومسؤولي المستودع.',
    delivery_promise_3: 'إصدار بوليصة شحن ومتابعة حالة الطلب لكل بضاعة تجارية.',
  };
  const [storeSettings, setStoreSettings] = useState<StoreSettings>(defaultSettings);

  // 1. Refresh Data callback for live sync from Supabase
  const refreshData = useCallback(async () => {
    setIsLoading(true);

    // Restore user/cart from localStorage (non-sensitive)
    try {
      const savedUser = localStorage.getItem('mh_mahdy_user');
      if (savedUser) setCurrentUser(JSON.parse(savedUser));

      const savedCart = localStorage.getItem('mh_mahdy_cart');
      if (savedCart) setCart(JSON.parse(savedCart));

      const savedStaff = localStorage.getItem('mh_mahdy_staff');
      if (savedStaff) {
        const parsedStaff = JSON.parse(savedStaff);
        if (parsedStaff && parsedStaff.role !== 'customer') {
          setStaffSession(parsedStaff);
        }
      }

      const savedWish = localStorage.getItem('mh_mahdy_wishlist');
      if (savedWish) setWishlist(JSON.parse(savedWish));

      const savedAssignments = localStorage.getItem('mh_mahdy_rep_assignments');
      if (savedAssignments) setSalesRepAssignments(JSON.parse(savedAssignments));

      const savedCustomers = localStorage.getItem('mh_mahdy_customers');
      if (savedCustomers) setCustomers(JSON.parse(savedCustomers));

      const savedStaffList = localStorage.getItem('mh_mahdy_staff_list');
      if (savedStaffList) {
        setStaffMembers(JSON.parse(savedStaffList));
      } else {
        setStaffMembers([DEFAULT_STICKY_SALES_REP]);
      }

      // Capture and persist sales rep referral link (?rep=... or ?ref=...)
      if (typeof window !== 'undefined') {
        const urlParams = new URLSearchParams(window.location.search);
        const refQuery = urlParams.get('rep') || urlParams.get('ref');
        if (refQuery) {
          localStorage.setItem('mh_rep_ref', refQuery.trim());
        }
      }
    } catch (e) {
      console.warn('Storage read warning:', e);
    }

    // Validate staff session via Supabase Auth (authoritative source)
    let resolvedStaffProfile: UserProfile | null = staffSession;
    let activeSessionToken: string | null = null;
    if (isSupabaseConfigured()) {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.user) {
          activeSessionToken = session.access_token || null;
          const { data: profile } = await supabase
            .from('user_profiles')
            .select('*, custom_role:custom_roles(*)')
            .eq('auth_user_id', session.user.id)
            .maybeSingle();

          if (profile && profile.role !== 'customer' && profile.is_active !== false) {
            resolvedStaffProfile = profile as UserProfile;
            setStaffSession(profile);
            localStorage.setItem('mh_mahdy_staff', JSON.stringify(profile));
          } else if (profile && (profile.role === 'customer' || profile.is_active === false)) {
            // Profile is explicitly forbidden
            resolvedStaffProfile = null;
            setStaffSession(null);
            localStorage.removeItem('mh_mahdy_staff');
          }
        }
        // If session is null, do NOT wipe staffSession — keep cached session from localStorage!
      } catch (authCheckErr) {
        console.warn('Auth session check failed (retaining cached session):', authCheckErr);
      }
    }

    if (!isSupabaseConfigured()) {
      // Offline fallback
      try {
        const cachedCats = localStorage.getItem('mh_mahdy_categories');
        if (cachedCats) setCategories(JSON.parse(cachedCats));

        const cachedProds = localStorage.getItem('mh_mahdy_products');
        if (cachedProds) setProducts(JSON.parse(cachedProds));

        const cachedModels = localStorage.getItem('mh_mahdy_models');
        if (cachedModels) setMasterModels(JSON.parse(cachedModels));

        const cachedOrders = localStorage.getItem('mh_mahdy_orders');
        if (cachedOrders) setOrders(JSON.parse(cachedOrders));

        const cachedShortages = localStorage.getItem('mh_mahdy_shortages');
        if (cachedShortages) setShortages(JSON.parse(cachedShortages));
      } catch {}
      setIsLoading(false);
      return;
    }

    try {
      // ── Check in-memory cache first ──────────────────────────────────────
      const cachedCategories = clientCache.get<typeof dbCategories>(CACHE_KEYS.CATEGORIES);
      const cachedModels = clientCache.get<typeof dbModels>(CACHE_KEYS.MODELS);
      const cachedProducts = clientCache.get<any[]>(CACHE_KEYS.PRODUCTS);

      // Categories
      let dbCategories: any[] | null = cachedCategories ?? null;
      if (!dbCategories) {
        const { data } = await supabase.from('categories').select('*').order('sort_order');
        dbCategories = data;
        if (dbCategories && dbCategories.length > 0) clientCache.set(CACHE_KEYS.CATEGORIES, dbCategories);
      }
      if (dbCategories && dbCategories.length > 0) {
        setCategories(dbCategories);
        try { localStorage.setItem('mh_mahdy_categories', JSON.stringify(dbCategories)); } catch {}
      }


      // Master Models
      let dbModels: any[] | null = cachedModels ?? null;
      if (!dbModels) {
        const { data } = await supabase
          .from('master_models')
          .select('*')
          .order('brand', { ascending: true })
          .order('model_name', { ascending: true });
        dbModels = data;
        if (dbModels && dbModels.length > 0) clientCache.set(CACHE_KEYS.MODELS, dbModels);
      }
      if (dbModels && dbModels.length > 0) {
        setMasterModels(dbModels);
        try { localStorage.setItem('mh_mahdy_models', JSON.stringify(dbModels)); } catch {}
      }

      // Products + Categories + Matrix — fetch in parallel, skip if cached
      let assembledFromCache = false;
      if (cachedProducts && cachedProducts.length > 0) {
        setProducts(cachedProducts);
        assembledFromCache = true;
      }

      if (!assembledFromCache) {
        const [
          { data: dbProducts, error: productsError },
          { data: dbProdCatLinks, error: linksError },
          { data: dbMatrix },
        ] = await Promise.all([
          // Explicit public product columns (never select cost_price on public storefront queries)
          supabase
            .from('products')
            .select('id, sku, title_ar, description_ar, image_url, gallery_urls, price, is_exchange_only, is_featured, is_active, has_compatibility_matrix, created_at, updated_at')
            .order('created_at', { ascending: false }),
          supabase.rpc('catalogue_links'),
          supabase.from('product_model_matrix').select('*, master_models(*)'),
        ]);

        const validLinks =
          !linksError &&
          dbProdCatLinks !== null &&
          typeof dbProdCatLinks === 'object' &&
          !Array.isArray(dbProdCatLinks)
            ? (dbProdCatLinks as Record<string, string[]>)
            : null;

        if (!validLinks) {
          console.error('Failed to load catalogue_links RPC; refusing to overwrite product categories:', linksError);
          setIsCategoryLinksReady(false);
        } else if (!productsError && dbProducts && dbProducts.length > 0) {
          const assembledProducts: Product[] = dbProducts.map((p) => {
            const catIds = Array.isArray(validLinks[p.id]) ? validLinks[p.id] : [];

            const matrixItems: ProductModelMatrixItem[] = dbMatrix
              ? dbMatrix
                  .filter((m: { product_id: string }) => m.product_id === p.id)
                  .map((m: {
                    id: string;
                    product_id: string;
                    model_id: string;
                    stock_quantity: number;
                    moq: number;
                    stock_status: StockStatus;
                    master_models?: MasterModel;
                  }) => ({
                    id: m.id,
                    product_id: m.product_id,
                    model_id: m.model_id,
                    stock_quantity: m.stock_quantity,
                    moq: m.moq,
                    stock_status: m.stock_status,
                    model: m.master_models,
                  }))
              : [];

            return {
              ...p,
              price: Number(p.price),
              cost_price: undefined, // Never exposed via public query or persisted to public storage
              gallery_urls: p.gallery_urls || [],
              category_ids: catIds,
              matrix_items: matrixItems,
              available_models_count: matrixItems.filter((m) => m.stock_quantity > 0).length,
              limited_models_count: matrixItems.filter((m) => m.stock_status === 'limited').length,
            };
          });

          setProducts(assembledProducts);
          setIsCategoryLinksReady(true);
          clientCache.set(CACHE_KEYS.PRODUCTS, assembledProducts);
          try { localStorage.setItem('mh_mahdy_products', JSON.stringify(assembledProducts)); } catch {}
        }
      } else {
        setIsCategoryLinksReady(true);
      }

      // Hydrate internal cost_price exclusively for authenticated admins / profit viewers (in-memory only)
      const canSeeCosts =
        resolvedStaffProfile &&
        (resolvedStaffProfile.role === 'admin' ||
          resolvedStaffProfile.custom_role?.can_view_profit === true);
      if (canSeeCosts && activeSessionToken) {
        try {
          const costRes = await fetch('/api/admin/products', {
            headers: { Authorization: `Bearer ${activeSessionToken}` },
          });
          if (costRes.ok) {
            const costData = await costRes.json();
            if (costData?.success && costData.costs) {
              const costMap: Record<string, number> = costData.costs;
              setProducts((prev) =>
                prev.map((prod) => ({
                  ...prod,
                  cost_price: costMap[prod.id] !== undefined ? Number(costMap[prod.id]) : (prod.cost_price ?? 0),
                }))
              );
            }
          }
        } catch (costErr) {
          console.warn('Admin product cost fetch notice:', costErr);
        }
      }

      // Orders + Order Items + User Profile
      // Prefer authenticated server route (LEFT JOIN on public.user_profiles bypassing restrictive staff/inactive RLS)
      let assembledOrders: Order[] | null = null;
      if (resolvedStaffProfile && activeSessionToken) {
        try {
          const ordRes = await fetch('/api/admin/orders', {
            headers: { Authorization: `Bearer ${activeSessionToken}` },
          });
          if (ordRes.ok) {
            const ordJson = await ordRes.json();
            if (ordJson?.success && Array.isArray(ordJson.orders)) {
              // Keep previously captured issue-time names for printed invoices if cached in state/localStorage
              const cachedById = new Map<string, Order>();
              orders.forEach((existing) => cachedById.set(existing.id, existing));
              try {
                const rawCached = localStorage.getItem('mh_mahdy_orders');
                if (rawCached) {
                  const parsed = JSON.parse(rawCached);
                  if (Array.isArray(parsed)) {
                    parsed.forEach((existing: Order) => {
                      if (!cachedById.has(existing.id)) cachedById.set(existing.id, existing);
                    });
                  }
                }
              } catch {}

              assembledOrders = (ordJson.orders as Order[]).map((fresh) => {
                const prev = cachedById.get(fresh.id);
                return {
                  ...fresh,
                  customer_name: prev?.customer_name || fresh.customer_name || 'عميل',
                  sales_agent_name: prev?.sales_agent_name ?? fresh.sales_agent_name,
                  display_customer_name: fresh.display_customer_name || fresh.customer_name || 'عميل',
                  display_sales_agent_name: fresh.display_sales_agent_name || 'غير معين',
                };
              });
            }
          }
        } catch (apiOrdErr) {
          console.warn('GET /api/admin/orders fallback notice:', apiOrdErr);
        }
      }

      if (!assembledOrders) {
        let dbOrders: any[] | null = null;
        try {
          const { data, error: oErr } = await supabase
            .from('orders')
            .select(`
              *,
              order_items(id, order_id, product_id, product_title, product_sku, model_id, quantity, returned_quantity, unit_price, subtotal, created_at, products(title_ar, sku), master_models(model_name)),
              customer:user_profiles!customer_id(full_name, phone, company_name),
              sales_agent:user_profiles!sales_agent_id(full_name, phone)
            `)
            .order('created_at', { ascending: false });

          if (oErr) {
            console.warn('Orders join query error, falling back to simple select:', oErr);
            const { data: simpleData } = await supabase
              .from('orders')
              .select('*, order_items(id, order_id, product_id, product_title, product_sku, model_id, quantity, returned_quantity, unit_price, subtotal, created_at)')
              .order('created_at', { ascending: false });
            dbOrders = simpleData;
          } else {
            dbOrders = data;
          }
        } catch (err) {
          console.warn('Orders fetch caught error:', err);
        }

        if (dbOrders) {
          assembledOrders = dbOrders.map((o: {
            id: string;
            order_number: string;
            customer_id: string;
            sales_agent_id?: string;
            status: OrderStatus;
            total_amount: number;
            shipping_address: string;
            carrier_name?: string;
            waybill_number?: string;
            tracking_notes?: string;
            return_reason?: ReturnReason;
            return_notes?: string;
            notes?: string;
            created_at: string;
            confirmed_at?: string;
            shipped_at?: string;
            delivered_at?: string;
            returned_at?: string;
            customer?: { full_name: string; phone: string; company_name?: string };
            sales_agent?: { full_name: string; phone: string };
            order_items?: Array<{
              id: string;
              order_id: string;
              product_id: string;
              product_title?: string;
              product_sku?: string;
              model_id?: string;
              quantity: number;
              returned_quantity?: number;
              unit_price: number;
              subtotal: number;
              products?: { title_ar: string; sku: string };
              master_models?: { model_name: string };
            }>;
            deposit_amount?: number;
            deposit_notes?: string;
            deposit_recorded_at?: string;
          }) => {
            const liveCustName = o.customer?.full_name?.trim() || 'عميل';
            const liveRepName = o.sales_agent?.full_name?.trim() || 'غير معين';
            return {
              id: o.id,
              order_number: o.order_number,
              customer_id: o.customer_id,
              customer_name: liveCustName,
              display_customer_name: liveCustName,
              customer_phone: o.customer?.phone || '',
              customer_company: o.customer?.company_name,
              sales_agent_id: o.sales_agent_id || undefined,
              sales_agent_name: o.sales_agent?.full_name || undefined,
              display_sales_agent_name: liveRepName,
              sales_agent_phone: o.sales_agent?.phone || undefined,
              status: o.status,
              total_amount: Number(o.total_amount),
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
              items: (o.order_items || []).map((it) => ({
                id: it.id,
                order_id: it.order_id,
                product_id: it.product_id,
                product_title: it.product_title || it.products?.title_ar || 'منتج',
                product_sku: it.product_sku || it.products?.sku || '',
                model_id: it.model_id,
                model_name: it.master_models?.model_name,
                quantity: it.quantity,
                returned_quantity: Number(it.returned_quantity) || 0,
                unit_price: Number(it.unit_price),
                subtotal: Number(it.subtotal),
              })),
            };
          });
        }
      }

      if (assembledOrders) {
        setOrders(assembledOrders);
        try { localStorage.setItem('mh_mahdy_orders', JSON.stringify(assembledOrders)); } catch {}
      }

      // For customer (non-staff), securely load their own orders via RPC
      if (!staffSession && currentUser?.id && currentUser?.phone) {
        await fetchCustomerOrders(currentUser.id, currentUser.phone);
      }

      // Shortage Requests
      const { data: dbShortages } = await supabase
        .from('shortage_requests')
        .select('*')
        .order('created_at', { ascending: false });

      if (dbShortages && dbShortages.length > 0) {
        setShortages(dbShortages);
        try { localStorage.setItem('mh_mahdy_shortages', JSON.stringify(dbShortages)); } catch {}
      }

      // Customers List (only loaded when authenticated staff is active)
      let custList: UserProfile[] = [];
      if (resolvedStaffProfile || activeSessionToken) {
        const { data: dbCustomers } = await supabase
          .from('user_profiles')
          .select('*')
          .eq('role', 'customer')
          .order('created_at', { ascending: false });
        if (dbCustomers && dbCustomers.length > 0) {
          custList = dbCustomers as UserProfile[];
        } else {
          try {
            const { data: rpcCustomers } = await supabase.rpc('sp_admin_get_customers');
            if (rpcCustomers && rpcCustomers.length > 0) {
              custList = rpcCustomers as UserProfile[];
            }
          } catch (rpcErr) {
            console.warn('sp_admin_get_customers RPC notice:', rpcErr);
          }
        }
      }
      if (custList.length > 0) {
        setCustomers(custList);
        try { localStorage.setItem('mh_mahdy_customers', JSON.stringify(custList)); } catch {}
      }

      // Keep current customer session in sync via secure sp_customer_login RPC (no bulk profile read as anon)
      const savedUserStr = typeof window !== 'undefined' ? localStorage.getItem('mh_mahdy_user') : null;
      if (savedUserStr && !resolvedStaffProfile) {
        try {
          const parsedSaved = JSON.parse(savedUserStr);
          if (parsedSaved?.phone) {
            const { data: loginSync } = await supabase.rpc('sp_customer_login', {
              p_phone: parsedSaved.phone,
            });
            if (loginSync?.success && loginSync.user) {
              setCurrentUser(loginSync.user as UserProfile);
              try { localStorage.setItem('mh_mahdy_user', JSON.stringify(loginSync.user)); } catch {}
            }
          }
        } catch {}
      }

      // Staff Members List (Admin, Sales, Warehouse, or any custom role staff)
      let staffList: UserProfile[] = [];
      try {
        const { data: dbStaff, error: dbStaffErr } = await supabase
          .from('user_profiles')
          .select('*, custom_role:custom_roles(*)')
          .neq('role', 'customer')
          .order('created_at', { ascending: true });
        if (dbStaff && dbStaff.length > 0) {
          staffList = dbStaff as UserProfile[];
        }
      } catch {}

      // Fallback 1: Plain query without join in case custom_roles RLS prevents joined select
      if (staffList.length === 0) {
        try {
          const { data: plainStaff } = await supabase
            .from('user_profiles')
            .select('*')
            .neq('role', 'customer')
            .order('created_at', { ascending: true });
          if (plainStaff && plainStaff.length > 0) {
            staffList = plainStaff as UserProfile[];
          }
        } catch {}
      }

      // Fallback 2: Security Definer RPC for public/customer context
      if (staffList.length === 0) {
        try {
          const { data: rpcStaff } = await supabase.rpc('sp_get_active_sales_reps');
          if (rpcStaff && rpcStaff.length > 0) {
            staffList = rpcStaff.map((s: any) => ({
              id: s.id,
              full_name: s.full_name,
              phone: s.phone,
              role: s.role || 'sales_agent',
              custom_role_name: s.custom_role_name,
              custom_role: { can_receive_customers: true, name_ar: s.custom_role_name } as any,
              is_active: true,
            }));
          }
        } catch (rpcErr) {
          console.warn('sp_get_active_sales_reps notice:', rpcErr);
        }
      }

      if (staffList.length > 0) {
        setStaffMembers(staffList);
        try { localStorage.setItem('mh_mahdy_staff_list', JSON.stringify(staffList)); } catch {}
      } else {
        // Fallback 3: check localStorage cache
        const cachedStaff = typeof window !== 'undefined' ? localStorage.getItem('mh_mahdy_staff_list') : null;
        if (cachedStaff) {
          try {
            const parsed = JSON.parse(cachedStaff);
            if (Array.isArray(parsed) && parsed.length > 0) {
              setStaffMembers(parsed);
            } else {
              setStaffMembers([DEFAULT_STICKY_SALES_REP]);
            }
          } catch {
            setStaffMembers([DEFAULT_STICKY_SALES_REP]);
          }
        } else {
          setStaffMembers([DEFAULT_STICKY_SALES_REP]);
        }
      }

      // Ensure currentUser has rep contact info populated if assigned_sales_rep_id exists
      const effectiveStaff = staffList.length > 0 ? staffList : [DEFAULT_STICKY_SALES_REP];
      setCurrentUser((prev) => {
        if (!prev || !prev.assigned_sales_rep_id) return prev;
        const rep = effectiveStaff.find((s) => s.id === prev.assigned_sales_rep_id);
        if (!rep) return prev;
        if (prev.assigned_sales_rep_phone && prev.assigned_sales_rep_name) return prev;
        const updated = {
          ...prev,
          assigned_sales_rep_name: prev.assigned_sales_rep_name || rep.full_name,
          assigned_sales_rep_phone: prev.assigned_sales_rep_phone || rep.phone,
        };
        try { localStorage.setItem('mh_mahdy_user', JSON.stringify(updated)); } catch {}
        return updated;
      });


      // Custom Roles List
      const { data: dbRoles } = await supabase
        .from('custom_roles')
        .select('*')
        .order('created_at', { ascending: true });
      if (dbRoles && dbRoles.length > 0) {
        setCustomRoles(dbRoles as CustomRole[]);
      }

      // Refresh active staff session permissions to reflect custom role updates
      const savedStaffStr = typeof window !== 'undefined' ? localStorage.getItem('mh_mahdy_staff') : null;
      let activeStaffId = staffSession?.id;
      if (!activeStaffId && savedStaffStr) {
        try { activeStaffId = JSON.parse(savedStaffStr)?.id; } catch {}
      }

      if (activeStaffId) {
        try {
          const { data: latestProfile } = await supabase
            .from('user_profiles')
            .select('*, custom_role:custom_roles(*)')
            .eq('id', activeStaffId)
            .maybeSingle();

          if (latestProfile && latestProfile.role !== 'customer') {
            const allRoles = (dbRoles && dbRoles.length > 0) ? (dbRoles as CustomRole[]) : customRoles;
            let resolvedCr = latestProfile.custom_role;
            if (!resolvedCr && (latestProfile.custom_role_id || latestProfile.custom_role_name)) {
              resolvedCr = allRoles.find(
                (r) => r.id === latestProfile.custom_role_id || r.name_ar === latestProfile.custom_role_name
              );
            }
            const fullProfile: UserProfile = {
              ...latestProfile,
              custom_role: resolvedCr || latestProfile.custom_role,
            };
            setStaffSession(fullProfile);
            try { localStorage.setItem('mh_mahdy_staff', JSON.stringify(fullProfile)); } catch {}
          }
        } catch (profileSyncErr) {
          console.warn('Failed to sync staff session profile:', profileSyncErr);
        }
      }


      // Sales Rep Assignments Data Log
      const { data: dbAssignments } = await supabase
        .from('sales_rep_assignments')
        .select('*')
        .order('created_at', { ascending: false });
      if (dbAssignments) {
        setSalesRepAssignments(dbAssignments as SalesRepAssignment[]);
        try { localStorage.setItem('mh_mahdy_rep_assignments', JSON.stringify(dbAssignments)); } catch {}
      }

      // Authoritative profit_events-backed spend & sales rep financials (authenticated staff only)
      if (resolvedStaffProfile && activeSessionToken && resolvedStaffProfile.role !== 'warehouse_preparer') {
        try {
          const [repFinRes, custSpendRes] = await Promise.all([
            supabase.rpc('rpt_sales_rep_financials'),
            supabase.rpc('rpt_customer_spend'),
          ]);
          if (!repFinRes.error && Array.isArray(repFinRes.data)) {
            const repMap: Record<string, { netRevenue: number; saleInvoices: number }> = {};
            for (const row of repFinRes.data as any[]) {
              if (row.sales_agent_id) {
                repMap[row.sales_agent_id] = {
                  netRevenue: Number(row.net_revenue) || 0,
                  saleInvoices: Number(row.sale_invoices) || 0,
                };
              }
            }
            setSalesRepFinancialsMap(repMap);
          }
          if (!custSpendRes.error && Array.isArray(custSpendRes.data)) {
            const cMap: Record<string, { netRevenue: number; saleInvoices: number }> = {};
            for (const row of custSpendRes.data as any[]) {
              if (row.customer_id) {
                cMap[row.customer_id] = {
                  netRevenue: Number(row.net_revenue) || 0,
                  saleInvoices: Number(row.sale_invoices) || 0,
                };
              }
            }
            setCustomerSpendMap(cMap);
          }
        } catch (finErr) {
          console.warn('profit_events summary RPC notice:', finErr);
        }
      }

      // Inventory Adjustments
      const { data: dbAdjustments } = await supabase
        .from('inventory_adjustments')
        .select('*, products(title_ar, sku), master_models(model_name), user_profiles(full_name)')
        .order('created_at', { ascending: false });
      if (dbAdjustments) {
        const mappedAdj: InventoryAdjustment[] = dbAdjustments.map((a: {
          id: string;
          product_id: string;
          model_id?: string;
          adjusted_by?: string;
          adjustment_type: AdjustmentType;
          quantity_before: number;
          quantity_change: number;
          quantity_after: number;
          reason: string;
          created_at: string;
          products?: { title_ar: string; sku: string };
          master_models?: { model_name: string };
          user_profiles?: { full_name: string };
        }) => ({
          id: a.id,
          product_id: a.product_id,
          product_title: a.products?.title_ar,
          product_sku: a.products?.sku,
          model_id: a.model_id,
          model_name: a.master_models?.model_name,
          adjusted_by: a.adjusted_by,
          adjuster_name: a.user_profiles?.full_name,
          adjustment_type: a.adjustment_type,
          quantity_before: a.quantity_before,
          quantity_change: a.quantity_change,
          quantity_after: a.quantity_after,
          reason: a.reason,
          created_at: a.created_at,
        }));
        setInventoryAdjustments(mappedAdj);
      }
    } catch (err) {
      console.warn('Supabase fetch error:', err);
    } finally {
      setIsLoading(false);
    }

    // Fetch store settings separately (non-critical, don't let it block the main data)
    try {
      const { data: dbSettings } = await supabase
        .from('store_settings')
        .select('*')
        .eq('id', 'default')
        .maybeSingle();
      if (dbSettings) {
        setStoreSettings({ ...defaultSettings, ...dbSettings });
      }
    } catch {
      // store_settings table may not exist yet — use defaults silently
    }
  }, []);

  // Update Store Settings (Admin action — persists to Supabase)
  const updateStoreSettings = useCallback(async (newSettings: Partial<StoreSettings>) => {
    const merged: StoreSettings = { ...storeSettings, ...newSettings };
    setStoreSettings(merged);
    if (isSupabaseConfigured()) {
      await supabase
        .from('store_settings')
        .upsert({ id: 'default', ...merged, updated_at: new Date().toISOString() });
    }
  }, [storeSettings]);

  // Initial Load + Realtime Listener
  useEffect(() => {
    refreshData();

    if (isSupabaseConfigured()) {
      // ── Debounced refresh to avoid cascade re-fetches when many rows change at once ──
      let catalogDebounceTimer: ReturnType<typeof setTimeout> | null = null;
      const debouncedRefresh = () => {
        if (catalogDebounceTimer) clearTimeout(catalogDebounceTimer);
        catalogDebounceTimer = setTimeout(() => {
          invalidateCatalogCache();
          refreshData();
        }, 1200); // 1.2s debounce — batches rapid successive changes
      };

      const ordersChannel = supabase
        .channel('live-orders')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, (payload) => {
          if (payload.eventType === 'INSERT') {
            playOrderChime();
          }
          refreshData(); // orders need instant update — no debounce
        })
        .subscribe();

      const shortagesChannel = supabase
        .channel('live-shortages')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'shortage_requests' }, () => {
          refreshData(); // shortages also instant
        })
        .subscribe();

      // ── Extended catalog & staff channels (debounced) ──────────────────────────
      const catalogChannel = supabase
        .channel('live-catalog')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'products' }, debouncedRefresh)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'categories' }, debouncedRefresh)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'product_categories' }, debouncedRefresh)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'product_model_matrix' }, debouncedRefresh)
        .subscribe();

      const profilesChannel = supabase
        .channel('live-profiles')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'user_profiles' }, debouncedRefresh)
        .subscribe();

      return () => {
        if (catalogDebounceTimer) clearTimeout(catalogDebounceTimer);
        supabase.removeChannel(ordersChannel);
        supabase.removeChannel(shortagesChannel);
        supabase.removeChannel(catalogChannel);
        supabase.removeChannel(profilesChannel);
      };
    }
  }, [refreshData]);

  // Keep staffSession custom_role dynamically synced with the latest customRoles permissions
  useEffect(() => {
    if (!staffSession) return;
    if (staffSession.custom_role_id || staffSession.custom_role_name) {
      const match = customRoles.find(
        (r) => r.id === staffSession.custom_role_id || r.name_ar === staffSession.custom_role_name
      );
      if (match) {
        const isDifferent =
          !staffSession.custom_role ||
          staffSession.custom_role.can_manage_categories !== match.can_manage_categories ||
          staffSession.custom_role.can_manage_products !== match.can_manage_products ||
          staffSession.custom_role.can_manage_matrix !== match.can_manage_matrix ||
          staffSession.custom_role.can_manage_orders !== match.can_manage_orders ||
          staffSession.custom_role.can_manage_customers !== match.can_manage_customers ||
          staffSession.custom_role.can_manage_shortages !== match.can_manage_shortages ||
          staffSession.custom_role.can_manage_settings !== match.can_manage_settings ||
          staffSession.custom_role.can_view_profit !== match.can_view_profit;

        if (isDifferent) {
          const updated = { ...staffSession, custom_role: match };
          setStaffSession(updated);
          try { localStorage.setItem('mh_mahdy_staff', JSON.stringify(updated)); } catch {}
        }
      }
    }
  }, [customRoles, staffSession]);


  // Persist state changes locally for cache/offline resilience
  useEffect(() => {
    try { localStorage.setItem('mh_mahdy_categories', JSON.stringify(categories)); } catch {}
  }, [categories]);

  useEffect(() => {
    try { localStorage.setItem('mh_mahdy_products', JSON.stringify(products)); } catch {}
  }, [products]);

  useEffect(() => {
    try { localStorage.setItem('mh_mahdy_models', JSON.stringify(masterModels)); } catch {}
  }, [masterModels]);

  useEffect(() => {
    try { localStorage.setItem('mh_mahdy_orders', JSON.stringify(orders)); } catch {}
  }, [orders]);

  useEffect(() => {
    try { localStorage.setItem('mh_mahdy_shortages', JSON.stringify(shortages)); } catch {}
  }, [shortages]);

  useEffect(() => {
    try { localStorage.setItem('mh_mahdy_cart', JSON.stringify(cart)); } catch {}
  }, [cart]);

  // Categories Tree computation (Infinite parent -> children hierarchy)
  const categoriesTree = useMemo(() => {
    return buildCategoryTree(categories);
  }, [categories]);

  // ==========================================
  // Category Tree CRUD
  // ==========================================
  const addCategory = async (cat: { name_ar: string; slug: string; parent_id?: string | null; icon?: string; image_url?: string | null }) => {
    const newCatId = generateUUID();
    const newCat: Category = {
      id: newCatId,
      name_ar: cat.name_ar,
      slug: cat.slug || 'cat-' + Date.now(),
      parent_id: cat.parent_id || null,
      icon: cat.icon || 'Folder',
      image_url: cat.image_url || '',
      sort_order: categories.length + 1,
      is_active: true,
      product_count: 0,
    };

    invalidateCatalogCache();

    if (isSupabaseConfigured()) {
      try {
        const token = await getAuthToken();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetch('/api/admin/categories', {
          method: 'POST',
          headers,
          body: JSON.stringify(newCat),
        });
        const resData = await res.json();
        if (!res.ok || !resData.success) {
          return { success: false, message: resData.error || 'فشل حفظ التصنيف في الخادم' };
        }
        if (resData.category) {
          const savedCat: Category = { ...newCat, ...resData.category };
          setCategories((prev) => {
            const next = [...prev.filter((c) => c.id !== savedCat.id), savedCat];
            try { localStorage.setItem('mh_mahdy_categories', JSON.stringify(next)); } catch {}
            return next;
          });
          return { success: true };
        }
      } catch (err: unknown) {
        console.warn('addCategory error:', err);
        return { success: false, message: err instanceof Error ? err.message : 'حدث خطأ أثناء حفظ التصنيف' };
      }
    }

    setCategories((prev) => {
      const next = [...prev, newCat];
      try { localStorage.setItem('mh_mahdy_categories', JSON.stringify(next)); } catch {}
      return next;
    });
    return { success: true };
  };

  const getAuthToken = async () => {
    if (!isSupabaseConfigured()) return null;
    const { data: { session } } = await supabase.auth.getSession();
    return session?.access_token || null;
  };

  const updateCategory = async (id: string, updated: Partial<Category>): Promise<{ success: boolean; message?: string }> => {
    invalidateCatalogCache();

    if (isSupabaseConfigured()) {
      try {
        const token = await getAuthToken();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetch('/api/admin/categories', {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ id, ...updated }),
        });
        const resData = await res.json();
        if (!res.ok || !resData.success) {
          return { success: false, message: resData.error || 'فشل تحديث التصنيف في الخادم' };
        }

        const returnedCat = resData.category;
        setCategories((prev) => {
          const next = prev.map((c) => (c.id === id ? {
            ...c,
            ...updated,
            ...(returnedCat || {}),
            image_url: updated.image_url !== undefined ? (updated.image_url || undefined) : (returnedCat?.image_url ?? c.image_url),
          } : c));
          try { localStorage.setItem('mh_mahdy_categories', JSON.stringify(next)); } catch {}
          return next;
        });

        return { success: true };
      } catch (err: unknown) {
        console.warn('updateCategory error:', err);
        return { success: false, message: err instanceof Error ? err.message : 'حدث خطأ أثناء تحديث التصنيف' };
      }
    }

    setCategories((prev) => {
      const next = prev.map((c) => (c.id === id ? {
        ...c,
        ...updated,
        image_url: updated.image_url !== undefined ? (updated.image_url || undefined) : c.image_url,
      } : c));
      try { localStorage.setItem('mh_mahdy_categories', JSON.stringify(next)); } catch {}
      return next;
    });
    return { success: true };
  };

  const deleteCategory = async (id: string): Promise<{ success: boolean; message?: string }> => {
    const validation = validateCategoryDeletion(categories, id, products);
    if (!validation.valid) {
      return { success: false, message: validation.reason };
    }

    invalidateCatalogCache();

    if (isSupabaseConfigured()) {
      try {
        const token = await getAuthToken();
        const headers: Record<string, string> = {};
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetch(`/api/admin/categories?id=${id}`, {
          method: 'DELETE',
          headers,
        });
        const resData = await res.json();
        if (!res.ok || !resData.success) {
          return { success: false, message: resData.error || 'فشل حذف التصنيف من الخادم' };
        }
      } catch (err: unknown) {
        return { success: false, message: err instanceof Error ? err.message : 'حدث خطأ أثناء حذف التصنيف' };
      }
    }

    setCategories((prev) => {
      const next = prev.filter((c) => c.id !== id);
      try { localStorage.setItem('mh_mahdy_categories', JSON.stringify(next)); } catch {}
      return next;
    });

    return { success: true };
  };

  // ==========================================
  // Products CRUD
  // ==========================================
  const addProduct = async (productData: {
    sku: string;
    title_ar: string;
    description_ar?: string;
    price: number;
    cost_price?: number;
    image_url: string;
    gallery_urls?: string[];
    is_exchange_only: boolean;
    is_featured: boolean;
    has_compatibility_matrix: boolean;
    category_ids: string[];
  }): Promise<Product> => {
    const newProdId = generateUUID();
    const newProduct: Product = {
      id: newProdId,
      sku: productData.sku,
      title_ar: productData.title_ar,
      description_ar: productData.description_ar,
      price: productData.price,
      cost_price: productData.cost_price || 0,
      image_url: productData.image_url || '/logo.png',
      gallery_urls: productData.gallery_urls || [],
      is_exchange_only: productData.is_exchange_only,
      is_featured: productData.is_featured,
      is_active: true,
      has_compatibility_matrix: productData.has_compatibility_matrix,
      category_ids: productData.category_ids.length > 0 ? productData.category_ids : [categories[0]?.id || '00000001-0000-0000-0000-000000000001'],
      matrix_items: [],
      available_models_count: 0,
    };

    setProducts((prev) => [newProduct, ...prev]);

    if (isSupabaseConfigured()) {
      try {
        const token = await getAuthToken();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetch('/api/admin/products', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: newProdId,
            ...productData,
          }),
        });
        const resData = await res.json();
        if (!res.ok || !resData.success) {
          console.warn('API addProduct warning:', resData.error);
        }
      } catch (err) {
        console.warn('Supabase addProduct sync error:', err);
      }
    }

    invalidateCatalogCache();
    return newProduct;
  };

  const updateProduct = async (id: string, updated: Partial<Product>) => {
    setProducts((prev) =>
      prev.map((p) => (p.id === id ? { ...p, ...updated } : p))
    );

    if (isSupabaseConfigured()) {
      try {
        const token = await getAuthToken();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetch('/api/admin/products', {
          method: 'PATCH',
          headers,
          body: JSON.stringify({
            id,
            ...updated,
          }),
        });
        const resData = await res.json();
        if (!res.ok || !resData.success) {
          console.warn('API updateProduct warning:', resData.error);
        }
      } catch (err) {
        console.warn('Supabase updateProduct sync error:', err);
      }
    }
    invalidateCatalogCache();
  };

  const toggleProductActive = async (id: string, active: boolean) => {
    await updateProduct(id, { is_active: active });
  };

  const deleteProduct = async (id: string): Promise<{ success: boolean; message?: string }> => {
    const previousProducts = products;
    setProducts((prev) => prev.filter((p) => p.id !== id));
    invalidateCatalogCache();

    if (isSupabaseConfigured()) {
      try {
        const token = await getAuthToken();
        const headers: Record<string, string> = {};
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetch(`/api/admin/products?id=${id}`, {
          method: 'DELETE',
          headers,
        });
        const resData = await res.json();
        if (!res.ok || !resData.success) {
          setProducts(previousProducts);
          invalidateCatalogCache();
          return { success: false, message: resData.error || 'فشل مسح المنتج من الخادم' };
        }
      } catch (err: unknown) {
        setProducts(previousProducts);
        invalidateCatalogCache();
        return { success: false, message: err instanceof Error ? err.message : 'حدث خطأ أثناء مسح المنتج' };
      }
    }

    return { success: true };
  };

  // ==========================================
  // Master Models & Compatibility Matrix CRUD
  // ==========================================
  const addMasterModel = async (modelData: {
    brand: string;
    series?: string;
    model_name: string;
    release_year?: number;
  }): Promise<MasterModel> => {
    const newModelId = generateUUID();
    const newModel: MasterModel = {
      id: newModelId,
      brand: modelData.brand.toUpperCase(),
      series: modelData.series,
      model_name: modelData.model_name,
      release_year: modelData.release_year || new Date().getFullYear(),
    };

    setMasterModels((prev) => [...prev, newModel]);

    if (isSupabaseConfigured()) {
      try {
        await supabase.from('master_models').insert({
          id: newModelId,
          brand: newModel.brand,
          series: newModel.series || null,
          model_name: newModel.model_name,
          release_year: newModel.release_year,
        });
      } catch (err) {
        console.warn('Supabase addMasterModel error:', err);
      }
    }

    return newModel;
  };

  const deleteMasterModel = async (id: string) => {
    setMasterModels((prev) => prev.filter((m) => m.id !== id));
    if (isSupabaseConfigured()) {
      try {
        await supabase.from('master_models').delete().eq('id', id);
      } catch (err) {
        console.warn('Supabase deleteMasterModel error:', err);
      }
    }
  };

  const addModelToMatrix = async (
    productId: string,
    modelId: string,
    stock: number,
    moq: number
  ) => {
    const model = masterModels.find((m) => m.id === modelId);
    if (!model) return;

    const matrixItemId = generateUUID();
    const status: StockStatus = calculateStockStatus(stock);

    setProducts((prev) =>
      prev.map((prod) => {
        if (prod.id !== productId) return prod;

        const currentMatrix = prod.matrix_items || [];
        const existingIdx = currentMatrix.findIndex((item) => item.model_id === modelId);

        let updatedMatrix: ProductModelMatrixItem[];
        if (existingIdx > -1) {
          updatedMatrix = [...currentMatrix];
          updatedMatrix[existingIdx] = {
            ...updatedMatrix[existingIdx],
            stock_quantity: stock,
            moq: moq,
            stock_status: status,
          };
        } else {
          updatedMatrix = [
            ...currentMatrix,
            {
              id: matrixItemId,
              product_id: productId,
              model_id: modelId,
              model: model,
              stock_quantity: stock,
              moq: moq,
              stock_status: status,
            },
          ];
        }

        return {
          ...prod,
          has_compatibility_matrix: true,
          matrix_items: updatedMatrix,
          available_models_count: updatedMatrix.filter((m) => m.stock_quantity > 0).length,
        };
      })
    );

    if (isSupabaseConfigured()) {
      try {
        await supabase.from('product_model_matrix').upsert({
          product_id: productId,
          model_id: modelId,
          stock_quantity: stock,
          moq: moq,
          stock_status: status,
        }, { onConflict: 'product_id,model_id' });
      } catch (err) {
        console.warn('Supabase addModelToMatrix error:', err);
      }
    }
  };

  // Bulk Add models to matrix in a single batch
  const bulkAddModelsToMatrix = async (
    productId: string,
    items: Array<{ model_id: string; stock_quantity: number; moq: number }>
  ) => {
    if (items.length === 0) return;

    setProducts((prev) =>
      prev.map((prod) => {
        if (prod.id !== productId) return prod;
        const currentMatrix = prod.matrix_items || [];
        const newMatrix = [...currentMatrix];

        for (const it of items) {
          const m = masterModels.find((mod) => mod.id === it.model_id);
          const idx = newMatrix.findIndex((item) => item.model_id === it.model_id);
          const status = calculateStockStatus(it.stock_quantity);

          if (idx > -1) {
            newMatrix[idx] = {
              ...newMatrix[idx],
              stock_quantity: it.stock_quantity,
              moq: it.moq,
              stock_status: status,
            };
          } else {
            newMatrix.push({
              id: generateUUID(),
              product_id: productId,
              model_id: it.model_id,
              model: m,
              stock_quantity: it.stock_quantity,
              moq: it.moq,
              stock_status: status,
            });
          }
        }

        return {
          ...prod,
          has_compatibility_matrix: true,
          matrix_items: newMatrix,
          available_models_count: newMatrix.filter((x) => x.stock_quantity > 0).length,
        };
      })
    );

    if (isSupabaseConfigured()) {
      try {
        const payload = items.map((it) => ({
          product_id: productId,
          model_id: it.model_id,
          stock_quantity: it.stock_quantity,
          moq: it.moq,
          stock_status: calculateStockStatus(it.stock_quantity),
        }));
        await supabase.from('product_model_matrix').upsert(payload, { onConflict: 'product_id,model_id' });
      } catch (err) {
        console.warn('Supabase bulkAddModelsToMatrix error:', err);
      }
    }
  };

  // Copy matrix models from another product
  const copyProductMatrix = async (sourceProductId: string, targetProductId: string, overrideStock?: number) => {
    const source = products.find((p) => p.id === sourceProductId);
    if (!source || !source.matrix_items || source.matrix_items.length === 0) return;

    const itemsToCopy = source.matrix_items.map((m) => ({
      model_id: m.model_id,
      stock_quantity: overrideStock !== undefined ? overrideStock : m.stock_quantity,
      moq: m.moq,
    }));

    await bulkAddModelsToMatrix(targetProductId, itemsToCopy);
  };

  const updateMatrixItem = async (
    productId: string,
    matrixId: string,
    stock: number,
    moq: number,
    status: StockStatus
  ) => {
    setProducts((prev) =>
      prev.map((prod) => {
        if (prod.id !== productId || !prod.matrix_items) return prod;

        const updatedMatrix = prod.matrix_items.map((item) => {
          if (item.id === matrixId) {
            return {
              ...item,
              stock_quantity: stock,
              moq: moq,
              stock_status: status,
            };
          }
          return item;
        });

        return {
          ...prod,
          matrix_items: updatedMatrix,
          available_models_count: updatedMatrix.filter((m) => m.stock_quantity > 0).length,
        };
      })
    );

    if (isSupabaseConfigured()) {
      try {
        await supabase
          .from('product_model_matrix')
          .update({
            stock_quantity: stock,
            moq: moq,
            stock_status: status,
            updated_at: new Date().toISOString(),
          })
          .eq('id', matrixId);
      } catch (err) {
        console.warn('Supabase updateMatrixItem error:', err);
      }
    }
  };

  const deleteMatrixItem = async (productId: string, matrixId: string) => {
    setProducts((prev) =>
      prev.map((prod) => {
        if (prod.id !== productId || !prod.matrix_items) return prod;

        const updatedMatrix = prod.matrix_items.filter((item) => item.id !== matrixId);
        return {
          ...prod,
          matrix_items: updatedMatrix,
          has_compatibility_matrix: updatedMatrix.length > 0,
          available_models_count: updatedMatrix.filter((m) => m.stock_quantity > 0).length,
        };
      })
    );

    if (isSupabaseConfigured()) {
      try {
        await supabase.from('product_model_matrix').delete().eq('id', matrixId);
      } catch (err) {
        console.warn('Supabase deleteMatrixItem error:', err);
      }
    }
  };

  // ==========================================
  // Inventory Adjustments (تسويات جردية)
  // ==========================================
  const addInventoryAdjustment = async (adj: {
    product_id: string;
    model_id?: string;
    adjustment_type: AdjustmentType;
    quantity_before: number;
    quantity_change: number;
    quantity_after: number;
    reason: string;
  }) => {
    const adjId = generateUUID();
    const product = products.find((p) => p.id === adj.product_id);
    const model = masterModels.find((m) => m.id === adj.model_id);

    const newAdjustment: InventoryAdjustment = {
      id: adjId,
      product_id: adj.product_id,
      product_title: product?.title_ar,
      product_sku: product?.sku,
      model_id: adj.model_id,
      model_name: model?.model_name,
      adjusted_by: staffSession?.id,
      adjuster_name: staffSession?.full_name || 'مدير المستودع',
      adjustment_type: adj.adjustment_type,
      quantity_before: adj.quantity_before,
      quantity_change: adj.quantity_change,
      quantity_after: adj.quantity_after,
      reason: adj.reason,
      created_at: new Date().toISOString(),
    };

    setInventoryAdjustments((prev) => [newAdjustment, ...prev]);

    // Update matrix or product stock
    if (adj.model_id && product?.matrix_items) {
      const item = product.matrix_items.find((m) => m.model_id === adj.model_id);
      if (item) {
        await updateMatrixItem(adj.product_id, item.id, adj.quantity_after, item.moq, calculateStockStatus(adj.quantity_after));
      }
    }

    if (isSupabaseConfigured()) {
      try {
        await supabase.from('inventory_adjustments').insert({
          id: adjId,
          product_id: adj.product_id,
          model_id: adj.model_id || null,
          adjusted_by: staffSession?.id || null,
          adjustment_type: adj.adjustment_type,
          quantity_before: adj.quantity_before,
          quantity_change: adj.quantity_change,
          quantity_after: adj.quantity_after,
          reason: adj.reason,
        });
      } catch (err) {
        console.warn('Supabase addInventoryAdjustment error:', err);
      }
    }
  };

  // ==========================================
  // Staff Auth & RBAC Security Guards
  // ==========================================
  const staffLogin = async (email: string, pass: string): Promise<{ success: boolean; message?: string; role?: UserRole }> => {
    const trimmed = email.trim().toLowerCase();

    if (!isSupabaseConfigured()) {
      return { success: false, message: 'لم يتم إعداد قاعدة البيانات. يرجى التواصل مع الدعم الفني.' };
    }

    try {
      const emailForAuth = trimmed.includes('@') ? trimmed : `${trimmed}@elmahdy.com`;

      const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
        email: emailForAuth,
        password: pass,
      });

      if (authError || !authData.user) {
        auditLog({
          action: 'staff_login_failed',
          metadata: { email: emailForAuth, reason: authError?.message || 'unknown' },
          severity: 'warn',
        });
        let msg = 'بيانات الدخول غير صحيحة. يرجى التحقق من البريد الإلكتروني وكلمة المرور.';
        if (authError?.message?.includes('Email not confirmed')) {
          msg = 'البريد الإلكتروني لم يتم تأكيده في Supabase (فعّل خيار Auto Confirm User من لوحة التحكم).';
        } else if (authError?.message?.includes('Invalid login credentials')) {
          msg = 'كلمة المرور أو البريد الإلكتروني غير متطابقين.';
        } else if (authError?.message?.includes('Database error')) {
          msg = 'حدث خطأ في مزامنة حساب Supabase. يرجى إنشاء المستخدم من لوحة Supabase (Authentication -> Add user) مباشرة.';
        }
        return { success: false, message: msg };
      }

      // 1. Fetch profile strictly linked to auth_user_id (no email auto-linking)
      const { data: profile } = await supabase
        .from('user_profiles')
        .select('*, custom_role:custom_roles(*)')
        .eq('auth_user_id', authData.user.id)
        .maybeSingle();

      if (!profile) {
        await supabase.auth.signOut();
        return { success: false, message: 'لم يتم العثور على ملف الموظف المرتبط بهذا الحساب. يرجى التواصل مع المدير.' };
      }

      if (profile.role === 'customer') {
        await supabase.auth.signOut();
        return { success: false, message: 'هذا الحساب مخصص للعملاء فقط وليس له صلاحية دخول لوحة التحكم.' };
      }

      if (profile.is_active === false) {
        await supabase.auth.signOut();
        return { success: false, message: 'هذا الحساب معطل. يرجى التواصل مع المدير.' };
      }

      setStaffSession(profile);
      localStorage.setItem('mh_mahdy_staff', JSON.stringify(profile));
      auditLog({
        action: 'staff_login',
        actorId: profile.id,
        actorPhoneHint: phoneHint(profile.phone),
        metadata: { role: profile.role, email: profile.email },
        severity: 'info',
      });
      await refreshData();
      return { success: true, role: profile.role as UserRole };

    } catch (err) {
      console.error('staffLogin error:', err);
      return { success: false, message: 'حدث خطأ أثناء تسجيل الدخول. يرجى المحاولة مرة أخرى.' };
    }
  };


  const staffLogout = () => {
    setStaffSession(null);
    try {
      localStorage.removeItem('mh_mahdy_staff');
    } catch {}
    if (isSupabaseConfigured()) {
      supabase.auth.signOut().catch(() => {});
    }
  };

  // ==========================================
  // Clear Filters
  // ==========================================
  const clearFilters = () => {
    setSelectedCategorySlug('all-products');
    setSearchQuery('');
    setSelectedBrand(null);
    setPriceRange([0, 7500]);
    setOnlyFeatured(false);
  };

  // ==========================================
  // Cart Actions
  // ==========================================
  const addToCart = (product: Product, model?: MasterModel, quantity?: number) => {
    const matrixItem = model && product.matrix_items
      ? product.matrix_items.find((m) => m.model_id === model.id)
      : undefined;

    const minQty = matrixItem ? matrixItem.moq : 1;
    const requestedQty = quantity !== undefined ? quantity : minQty;
    const addQty = enforceModelMOQ(requestedQty, minQty);

    setCart((prev) => {
      const existingIndex = prev.findIndex(
        (item) => item.product.id === product.id && item.model?.id === model?.id
      );

      if (existingIndex > -1) {
        const updated = [...prev];
        updated[existingIndex].quantity += addQty;
        return updated;
      } else {
        return [
          ...prev,
          {
            product,
            model,
            quantity: addQty,
            unit_price: product.price,
            moq: minQty,
          },
        ];
      }
    });
  };

  const removeFromCart = (productId: string, modelId?: string) => {
    setCart((prev) =>
      prev.filter(
        (item) => !(item.product.id === productId && item.model?.id === modelId)
      )
    );
  };

  const updateCartQuantity = (productId: string, quantity: number, modelId?: string) => {
    setCart((prev) =>
      prev.map((item) => {
        if (item.product.id === productId && item.model?.id === modelId) {
          const finalQty = enforceModelMOQ(quantity, item.moq);
          return { ...item, quantity: finalQty };
        }
        return item;
      })
    );
  };

  const clearCart = () => setCart([]);

  const cartTotal = useMemo(() => {
    return cart.reduce((acc, item) => acc + item.unit_price * item.quantity, 0);
  }, [cart]);

  const cartItemsCount = useMemo(() => {
    return cart.reduce((acc, item) => acc + item.quantity, 0);
  }, [cart]);

  // Modals
  const openCompatibilityModal = (product: Product) => setCompatibilityProduct(product);
  const closeCompatibilityModal = () => setCompatibilityProduct(null);

  // Secure Customer Order Fetching (via sp_get_customer_orders RPC)
  const fetchCustomerOrders = async (customerId?: string, phone?: string) => {
    const targetId = customerId || currentUser?.id;
    const targetPhone = phone || currentUser?.phone;
    if (!isSupabaseConfigured() || !targetId || !targetPhone) return;

    try {
      const { data: custOrdersData, error: custErr } = await supabase.rpc('sp_get_customer_orders', {
        p_customer_id: targetId,
        p_phone: targetPhone,
      });

      if (!custErr && Array.isArray(custOrdersData)) {
        const assembledCustOrders: Order[] = custOrdersData.map((co: any) => ({
          id: co.id,
          order_number: co.order_number,
          customer_id: co.customer_id,
          customer_name: currentUser?.full_name || 'عميل تجاري',
          customer_phone: targetPhone,
          customer_company: currentUser?.company_name,
          sales_agent_id: co.sales_agent_id || undefined,
          status: co.status,
          total_amount: Number(co.total_amount),
          realized_revenue: co.realized_revenue !== undefined ? Number(co.realized_revenue) : 0,
          shipping_address: co.shipping_address,
          carrier_name: co.carrier_name,
          waybill_number: co.waybill_number,
          tracking_notes: co.tracking_notes,
          notes: co.notes,
          created_at: co.created_at,
          confirmed_at: co.confirmed_at,
          shipped_at: co.shipped_at,
          delivered_at: co.delivered_at,
          returned_at: co.returned_at,
          items: (co.items || []).map((it: any) => ({
            id: it.id,
            order_id: it.order_id,
            product_id: it.product_id,
            product_title: it.product_title || 'منتج',
            model_id: it.model_id || undefined,
            model_name: it.model_name,
            quantity: it.quantity,
            returned_quantity: Number(it.returned_quantity) || 0,
            unit_price: Number(it.unit_price),
            subtotal: Number(it.subtotal),
          })),
        }));
        setOrders(assembledCustOrders);
      }
    } catch (err) {
      console.warn('fetchCustomerOrders error:', err);
    }
  };

  // Customer Auth — Separated Login (Secured via sp_customer_login RPC)
  const loginCustomer = async (phone: string): Promise<{ success: boolean; message?: string; user?: UserProfile }> => {
    const cleanPhone = normalizeEgyptianPhone(phone);
    if (!cleanPhone) return { success: false, message: 'يرجى إدخال رقم الهاتف' };

    if (isSupabaseConfigured()) {
      try {
        // Use secure RPC: prevents table enumeration while verifying credentials
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('sp_customer_login', {
          p_phone: cleanPhone,
        });

        if (!rpcErr && rpcRes) {
          if (!rpcRes.success) {
            auditLog({ action: 'customer_login_failed', actorPhoneHint: phoneHint(cleanPhone), severity: 'warn', errorMessage: rpcRes.message });
            return { success: false, message: rpcRes.message || 'رقم الهاتف غير مسجل، يرجى إنشاء حساب جديد' };
          }
          const u = rpcRes.user;
          const userProfile: UserProfile = {
            id: u.id,
            email: u.email,
            full_name: u.full_name,
            phone: u.phone,
            company_name: u.company_name,
            role: 'customer',
            approval_status: (u.approval_status as 'pending' | 'approved' | 'rejected') || 'approved',
            rejection_reason: u.rejection_reason || undefined,
            // First-Touch Stickiness: rep is null until a sales agent first processes this customer's order
            assigned_sales_rep_id: u.assigned_sales_rep_id || undefined,
            assigned_sales_rep_name: u.assigned_sales_rep_name || undefined,
            assigned_sales_rep_phone: u.assigned_sales_rep_phone || undefined,
          };
          setCurrentUser(userProfile);
          try { localStorage.setItem('mh_mahdy_user', JSON.stringify(userProfile)); } catch {}
          auditLog({ action: 'customer_login', actorId: userProfile.id, actorPhoneHint: phoneHint(userProfile.phone), severity: 'info' });
          // Securely load customer's order history via RPC
          fetchCustomerOrders(userProfile.id, userProfile.phone);
          return { success: true, user: userProfile };
        }

        // Direct select fallback if procedure not yet applied
        let existing: any = null;
        try {
          const { data } = await supabase
            .from('user_profiles')
            .select('*, assigned_sales_rep:user_profiles!assigned_sales_rep_id(id, full_name, phone)')
            .or(`phone.eq.${cleanPhone},phone.eq.${phone.trim()}`)
            .eq('role', 'customer')
            .maybeSingle();
          existing = data;
        } catch {
          const { data } = await supabase
            .from('user_profiles')
            .select('*')
            .or(`phone.eq.${cleanPhone},phone.eq.${phone.trim()}`)
            .eq('role', 'customer')
            .maybeSingle();
          existing = data;
        }

        if (!existing) {
          return { success: false, message: 'رقم الهاتف غير مسجل، يرجى إنشاء حساب جديد' };
        }

        const userProfile: UserProfile = {
          id: existing.id,
          email: existing.email,
          full_name: existing.full_name,
          phone: existing.phone,
          company_name: existing.company_name,
          role: 'customer',
          approval_status: (existing.approval_status as 'pending' | 'approved' | 'rejected') || 'approved',
          rejection_reason: existing.rejection_reason || undefined,
          assigned_sales_rep_id: existing.assigned_sales_rep_id || undefined,
          assigned_sales_rep_name: existing.assigned_sales_rep?.full_name,
          assigned_sales_rep_phone: existing.assigned_sales_rep?.phone,
        };
        setCurrentUser(userProfile);
        try { localStorage.setItem('mh_mahdy_user', JSON.stringify(userProfile)); } catch {}
        fetchCustomerOrders(userProfile.id, userProfile.phone);
        return { success: true, user: userProfile };
      } catch (err) {
        console.warn('loginCustomer error:', err);
        return { success: false, message: 'حدث خطأ، يرجى المحاولة مرة أخرى' };
      }
    }

    return { success: false, message: 'لا يوجد اتصال بالخادم، يرجى المحاولة لاحقاً' };
  };

  // Customer Auth — Separated Register (Secured via sp_customer_register RPC)
  const registerCustomer = async (
    name: string,
    phone: string,
    company?: string,
    _address?: string,
    preferredSalesRepId?: string
  ): Promise<{ success: boolean; message?: string; user?: UserProfile }> => {
    const cleanName = name.trim();
    const cleanPhone = normalizeEgyptianPhone(phone);
    const cleanCompany = company?.trim() || undefined;

    if (!cleanName) return { success: false, message: 'يرجى إدخال الاسم الكامل' };
    if (!cleanPhone) return { success: false, message: 'يرجى إدخال رقم الهاتف' };
    if (!isValidEgyptianMobile(cleanPhone)) {
      return {
        success: false,
        message: 'يرجى إدخال رقم هاتف محمول مصري صحيح مكون من 11 رقماً يبدأ بـ 010 أو 011 أو 012 أو 015',
      };
    }

    // Check if user selected a preferred sales rep, or check stored referral parameter
    let effectiveRepId = preferredSalesRepId;
    if (!effectiveRepId && typeof window !== 'undefined') {
      try {
        const storedRef = localStorage.getItem('mh_rep_ref');
        if (storedRef) effectiveRepId = storedRef;
      } catch {}
    }

    const chosenRep = effectiveRepId
      ? staffMembers.find(
          (s) =>
            (s.id === effectiveRepId || s.phone === effectiveRepId || (s.phone && effectiveRepId.endsWith(s.phone.slice(-9)))) &&
            s.is_active !== false
        )
      : null;

    // Permanent stickiness: assign directly to chosen rep, or fallback to primary sales rep
    const targetRep =
      chosenRep ||
      staffMembers.find((s) => s.role === 'sales_agent' && s.is_active !== false) ||
      staffMembers.find((s) => s.role === 'admin');

    const assignmentType = chosenRep ? 'customer_choice' : 'admin_transfer';
    const assignmentNotes = chosenRep
      ? 'ارتباط مباشر ومستمر بالمندوب المعتمد عند التسجيل'
      : 'تعيين أولي لمتابعة حساب العميل';

    if (isSupabaseConfigured()) {
      try {
        // Use atomic secure registration RPC with permanent sales rep
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('sp_customer_register', {
          p_name: cleanName,
          p_phone: cleanPhone,
          p_company: cleanCompany || null,
          p_sales_rep_id: targetRep ? targetRep.id : null,
        });

        if (!rpcErr && rpcRes) {
          if (!rpcRes.success) {
            return { success: false, message: rpcRes.message || 'فشل إنشاء الحساب' };
          }
          const u = rpcRes.user;
          const userProfile: UserProfile = {
            id: u.id,
            full_name: u.full_name,
            phone: u.phone,
            company_name: u.company_name,
            role: 'customer',
            approval_status: (u.approval_status as 'pending' | 'approved' | 'rejected') || 'pending',
            rejection_reason: u.rejection_reason || undefined,
            assigned_sales_rep_id: u.assigned_sales_rep_id || targetRep?.id || undefined,
            assigned_sales_rep_name: u.assigned_sales_rep_name || targetRep?.full_name || undefined,
            assigned_sales_rep_phone: u.assigned_sales_rep_phone || targetRep?.phone || undefined,
            assignment_type: (u.assignment_type as AssignmentType) || assignmentType,
          };
          setCurrentUser(userProfile);
          try { localStorage.setItem('mh_mahdy_user', JSON.stringify(userProfile)); } catch {}

          // Update customers state and persistence
          setCustomers((prev) => [userProfile, ...prev.filter((c) => c.id !== userProfile.id)]);
          try {
            const stored = JSON.parse(localStorage.getItem('mh_mahdy_customers') || '[]');
            localStorage.setItem('mh_mahdy_customers', JSON.stringify([userProfile, ...stored.filter((c: any) => c.id !== userProfile.id)]));
          } catch {}

          // Record assignment in local assignments log
          const newAssignmentLog: SalesRepAssignment = {
            id: generateUUID(),
            customer_id: u.id,
            customer_name: cleanName,
            customer_phone: cleanPhone,
            customer_company: cleanCompany,
            sales_rep_id: targetRep?.id,
            sales_rep_name: targetRep?.full_name,
            assignment_type: assignmentType,
            notes: assignmentNotes,
            created_at: new Date().toISOString(),
          };
          setSalesRepAssignments((prev) => [newAssignmentLog, ...prev]);

          return { success: true, user: userProfile };
        }

        // Direct table upsert fallback
        const { data: existing } = await supabase
          .from('user_profiles')
          .select('id')
          .eq('phone', cleanPhone)
          .eq('role', 'customer')
          .maybeSingle();

        if (existing) {
          return { success: false, message: 'هذا الرقم مسجل مسبقاً، يرجى تسجيل الدخول' };
        }

        const newId = generateUUID();
        const { data: created, error } = await supabase
          .from('user_profiles')
          .upsert({
            id: newId,
            full_name: cleanName,
            phone: cleanPhone,
            company_name: cleanCompany,
            role: 'customer',
            approval_status: 'pending',
            assigned_sales_rep_id: targetRep?.id || null,
          }, { onConflict: 'phone' })
          .select()
          .maybeSingle();

        if (error) throw error;

        // Log into sales_rep_assignments
        await supabase.from('sales_rep_assignments').insert({
          customer_id: newId,
          customer_name: cleanName,
          customer_phone: cleanPhone,
          customer_company: cleanCompany || null,
          sales_rep_id: targetRep?.id || null,
          sales_rep_name: targetRep?.full_name || null,
          assignment_type: assignmentType,
          notes: assignmentNotes,
        });

        const newAssignmentLog: SalesRepAssignment = {
          id: generateUUID(),
          customer_id: newId,
          customer_name: cleanName,
          customer_phone: cleanPhone,
          customer_company: cleanCompany,
          sales_rep_id: targetRep?.id,
          sales_rep_name: targetRep?.full_name,
          assignment_type: assignmentType,
          notes: assignmentNotes,
          created_at: new Date().toISOString(),
        };
        setSalesRepAssignments((prev) => [newAssignmentLog, ...prev]);

        const userProfile: UserProfile = {
          id: created?.id || newId,
          full_name: cleanName,
          phone: cleanPhone,
          company_name: cleanCompany,
          role: 'customer',
          approval_status: 'pending',
          assigned_sales_rep_id: targetRep?.id,
          assigned_sales_rep_name: targetRep?.full_name,
          assigned_sales_rep_phone: targetRep?.phone,
          assignment_type: assignmentType,
        };
        setCurrentUser(userProfile);
        try { localStorage.setItem('mh_mahdy_user', JSON.stringify(userProfile)); } catch {}

        setCustomers((prev) => [userProfile, ...prev.filter((c) => c.id !== userProfile.id)]);
        try {
          const stored = JSON.parse(localStorage.getItem('mh_mahdy_customers') || '[]');
          localStorage.setItem('mh_mahdy_customers', JSON.stringify([userProfile, ...stored.filter((c: any) => c.id !== userProfile.id)]));
        } catch {}

        return { success: true, user: userProfile };
      } catch (err) {
        console.warn('registerCustomer error:', err);
        return { success: false, message: 'حدث خطأ أثناء إنشاء الحساب، يرجى المحاولة مرة أخرى' };
      }
    }

    // Offline fallback
    const userProfile: UserProfile = {
      id: generateUUID(),
      full_name: cleanName,
      phone: cleanPhone,
      company_name: cleanCompany,
      role: 'customer',
      assigned_sales_rep_id: targetRep?.id,
      assigned_sales_rep_name: targetRep?.full_name,
      assigned_sales_rep_phone: targetRep?.phone,
      assignment_type: assignmentType,
    };
    setCurrentUser(userProfile);
    try { localStorage.setItem('mh_mahdy_user', JSON.stringify(userProfile)); } catch {}

    setCustomers((prev) => [userProfile, ...prev.filter((c) => c.id !== userProfile.id)]);
    try {
      const stored = JSON.parse(localStorage.getItem('mh_mahdy_customers') || '[]');
      localStorage.setItem('mh_mahdy_customers', JSON.stringify([userProfile, ...stored.filter((c: any) => c.id !== userProfile.id)]));
    } catch {}

    const newAssignmentLog: SalesRepAssignment = {
      id: generateUUID(),
      customer_id: userProfile.id,
      customer_name: cleanName,
      customer_phone: cleanPhone,
      customer_company: cleanCompany,
      sales_rep_id: targetRep?.id,
      sales_rep_name: targetRep?.full_name,
      assignment_type: assignmentType,
      notes: assignmentNotes,
      created_at: new Date().toISOString(),
    };
    setSalesRepAssignments((prev) => [newAssignmentLog, ...prev]);

    return { success: true, user: userProfile };
  };

  const customerChangeSalesRep = async (
    _preferredSalesRepId?: string,
    _notes?: string
  ): Promise<{ success: boolean; message?: string }> => {
    return {
      success: false,
      message: 'المندوب المسؤول مرتبط بحسابك دائماً لضمان المتابعة الحصرية. لتغيير المندوب يرجى مراجعة إدارة الشركة.',
    };
  };

  const logout = () => {
    setCurrentUser(null);
    try {
      localStorage.removeItem('mh_mahdy_user');
      if (isSupabaseConfigured()) {
        supabase.auth.signOut().then(() => {});
      }
    } catch {}
  };

  // Place Order (Starts strictly as 'pending', inventory is NOT held yet)
  const placePendingOrder = async (shippingAddress: string, notes?: string): Promise<Order | null> => {
    if (!currentUser || currentUser.approval_status !== 'approved' || cart.length === 0) return null;

    const orderId = generateUUID();
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const seq = Math.floor(10000 + Math.random() * 90000);
    const orderNumber = `ORD-${dateStr}-${seq}`;

    const resolvedItems = cart.map((ci) => {
      const currentProd = products.find((p) => p.id === ci.product.id) || ci.product;
      const effectivePrice = Number(ci.unit_price) > 0 ? Number(ci.unit_price) : (Number(currentProd.price) > 0 ? Number(currentProd.price) : 0);
      return {
        id: generateUUID(),
        order_id: orderId,
        product_id: ci.product.id,
        product_title: ci.product.title_ar,
        product_sku: ci.product.sku,
        model_id: ci.model?.id,
        model_name: ci.model?.model_name,
        quantity: ci.quantity,
        unit_price: effectivePrice,
        subtotal: effectivePrice * ci.quantity,
      };
    });

    const calculatedTotal = resolvedItems.reduce((acc, it) => acc + it.subtotal, 0);

    const newOrder: Order = {
      id: orderId,
      order_number: '',
      customer_id: currentUser.id,
      customer_name: currentUser.full_name,
      customer_phone: currentUser.phone,
      customer_company: currentUser.company_name,
      sales_agent_id: currentUser.assigned_sales_rep_id,
      sales_agent_name: currentUser.assigned_sales_rep_name,
      sales_agent_phone: currentUser.assigned_sales_rep_phone,
      status: 'pending',
      total_amount: calculatedTotal > 0 ? calculatedTotal : cartTotal,
      shipping_address: shippingAddress,
      notes: notes,
      items: resolvedItems,
      created_at: new Date().toISOString(),
    };

    if (isSupabaseConfigured()) {
      try {
        const itemsPayload = newOrder.items.map((it) => ({
          id: it.id,
          product_id: it.product_id,
          model_id: it.model_id || null,
          quantity: it.quantity,
        }));

        // Server-authoritative order creation (prices, total, sequential ORD-YYYYMMDD-NNNNN)
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('sp_create_pending_order', {
          p_customer_name: currentUser.full_name,
          p_customer_phone: currentUser.phone,
          p_customer_company: currentUser.company_name || null,
          p_shipping_address: shippingAddress,
          p_notes: notes || null,
          p_total_amount: 0,
          p_sales_agent_id: newOrder.sales_agent_id || null,
          p_items: itemsPayload,
        });

        if (rpcErr || !rpcRes || !rpcRes.success) {
          console.error('sp_create_pending_order failed:', rpcErr || rpcRes);
          if (typeof window !== 'undefined') {
            alert(rpcRes?.message || rpcErr?.message || 'تعذر تسجيل الطلب حالياً، يرجى المحاولة مرة أخرى');
          }
          return null;
        }

        if (rpcRes.order_id) newOrder.id = rpcRes.order_id;
        if (rpcRes.order_number) newOrder.order_number = rpcRes.order_number;
        if (rpcRes.total_amount !== undefined) newOrder.total_amount = Number(rpcRes.total_amount);
        if (rpcRes.customer_id) {
          newOrder.customer_id = rpcRes.customer_id;
          currentUser.id = rpcRes.customer_id;
          try { localStorage.setItem('mh_mahdy_user', JSON.stringify(currentUser)); } catch {}
        }

        setOrders((prev) => [newOrder, ...prev]);
        clearCart();
        fetchCustomerOrders(currentUser.id, currentUser.phone);
        return newOrder;
      } catch (err) {
        console.error('Supabase placePendingOrder error:', err);
        return null;
      }
    }

    // Offline demo fallback (only when Supabase is not configured)
    newOrder.order_number = orderNumber;
    setOrders((prev) => [newOrder, ...prev]);
    clearCart();
    return newOrder;
  };

  // Self-service Order Cancellation for Customer (Pending Orders Only)
  const cancelCustomerOrder = async (orderId: string, reason?: string): Promise<{ success: boolean; message: string }> => {
    if (!currentUser) return { success: false, message: 'يجب تسجيل الدخول أولاً' };

    if (isSupabaseConfigured()) {
      try {
        const { data, error } = await supabase.rpc('sp_cancel_pending_order', {
          p_order_id: orderId,
          p_customer_id: currentUser.id,
          p_phone: currentUser.phone,
          p_reason: reason || 'طلب إلغاء من العميل',
        });

        if (!error && data) {
          if (data.success) {
            const cancelledOrder = orders.find((o) => o.id === orderId);
            logOrderTransition({
              orderId,
              orderNumber: cancelledOrder?.order_number || orderId,
              fromStatus: cancelledOrder?.status || 'pending',
              toStatus: 'returned',
              actorId: currentUser.id,
              actorRole: 'customer',
            });
            await fetchCustomerOrders(currentUser.id, currentUser.phone);
            return { success: true, message: data.message || 'تم إلغاء الطلب بنجاح' };
          }
          return { success: false, message: data.message || 'تعذر إلغاء الطلب' };
        } else if (error) {
          console.warn('sp_cancel_pending_order error, executing direct update fallback:', error.message);
          const { error: directErr } = await supabase
            .from('orders')
            .update({
              status: 'returned',
              return_reason: 'other',
              return_notes: reason || 'طلب إلغاء من العميل',
              returned_at: new Date().toISOString()
            })
            .eq('id', orderId)
            .eq('customer_id', currentUser.id)
            .eq('status', 'pending');

          if (!directErr) {
            const cancelledOrder = orders.find((o) => o.id === orderId);
            logOrderTransition({
              orderId,
              orderNumber: cancelledOrder?.order_number || orderId,
              fromStatus: cancelledOrder?.status || 'pending',
              toStatus: 'returned',
              actorId: currentUser.id,
              actorRole: 'customer',
            });
            await fetchCustomerOrders(currentUser.id, currentUser.phone);
            return { success: true, message: 'تم إلغاء الطلب بنجاح' };
          }
        }
      } catch (err) {
        console.warn('cancelCustomerOrder error:', err);
      }
    }

    // Local state fallback
    setOrders((prev) =>
      prev.map((o) => (o.id === orderId && o.status === 'pending' ? { ...o, status: 'returned' } : o))
    );
    return { success: true, message: 'تم إلغاء الطلب بنجاح' };
  };

  // Update Order Status (Pending -> Preparation [Freezes cost & deducts matrix stock] -> Shipping -> Delivered / Returned)
  const updateOrderStatus = async (
    orderId: string,
    newStatus: OrderStatus,
    trackingNotes?: string,
    carrierName?: string,
    waybillNumber?: string,
    returnReason?: ReturnReason,
    returnNotes?: string
  ): Promise<{ success: boolean; message?: string }> => {
    const currentOrder = orders.find((o) => o.id === orderId);

    if (isSupabaseConfigured()) {
      try {
        const nowIso = new Date().toISOString();
        const updatePayload: Record<string, unknown> = {
          status: newStatus,
          updated_at: nowIso,
        };
        if (trackingNotes !== undefined) updatePayload.tracking_notes = trackingNotes;
        if (carrierName !== undefined) updatePayload.carrier_name = carrierName;
        if (waybillNumber !== undefined) updatePayload.waybill_number = waybillNumber;
        if (returnReason !== undefined) updatePayload.return_reason = returnReason;
        if (returnNotes !== undefined) updatePayload.return_notes = returnNotes;
        if (newStatus === 'preparation') updatePayload.confirmed_at = nowIso;
        if (newStatus === 'shipping') updatePayload.shipped_at = nowIso;
        if (newStatus === 'delivered') updatePayload.delivered_at = nowIso;
        if (newStatus === 'returned') updatePayload.returned_at = nowIso;

        // Auto-assign sticky sales rep if order or customer is unassigned and current user is a sales agent
        if (currentOrder && staffSession && staffSession.role === 'sales_agent') {
          if (!currentOrder.sales_agent_id) {
            updatePayload.sales_agent_id = staffSession.id;
          }
          if (currentOrder.customer_id) {
            try {
              await supabase.rpc('sp_assign_sticky_sales_rep', {
                p_customer_id: currentOrder.customer_id,
                p_sales_agent_id: staffSession.id,
              });
            } catch (e) {
              console.warn('sp_assign_sticky_sales_rep rpc notice:', e);
            }
          }
        }

        const { error: updateErr } = await supabase
          .from('orders')
          .update(updatePayload)
          .eq('id', orderId);

        if (updateErr) {
          console.error('Supabase updateOrderStatus rejected:', updateErr);
          return {
            success: false,
            message: updateErr.message || 'تعذر تحديث حالة الطلب',
          };
        }

        // Audit log the status transition
        if (currentOrder && currentOrder.status !== newStatus) {
          logOrderTransition({
            orderId,
            orderNumber: currentOrder.order_number,
            fromStatus: currentOrder.status,
            toStatus: newStatus,
            actorId: staffSession?.id || currentUser?.id,
            actorRole: staffSession?.role || currentUser?.role || 'unknown',
          });
        }

        await refreshData();
        return { success: true };
      } catch (err: any) {
        console.warn('Supabase updateOrderStatus error:', err);
        return { success: false, message: err?.message || 'حدث خطأ أثناء تحديث حالة الطلب' };
      }
    }

    setOrders((prev) =>
      prev.map((order) => {
        if (order.id !== orderId) return order;
        const nowIso = new Date().toISOString();
        return {
          ...order,
          status: newStatus,
          carrier_name: carrierName || order.carrier_name,
          waybill_number: waybillNumber || order.waybill_number,
          tracking_notes: trackingNotes || order.tracking_notes,
          return_reason: returnReason || order.return_reason,
          return_notes: returnNotes || order.return_notes,
          confirmed_at: newStatus === 'preparation' ? (order.confirmed_at || nowIso) : order.confirmed_at,
          shipped_at: newStatus === 'shipping' ? (order.shipped_at || nowIso) : order.shipped_at,
          delivered_at: newStatus === 'delivered' ? (order.delivered_at || nowIso) : order.delivered_at,
          returned_at: newStatus === 'returned' ? (order.returned_at || nowIso) : order.returned_at,
        };
      })
    );
    return { success: true };
  };

  // Edit Order Items & Recalculate Total (Sales Rep / Admin — pending & preparation only)
  const updateOrderItems = async (
    orderId: string,
    items: OrderItem[],
    editReason?: string
  ): Promise<{ success: boolean; message?: string }> => {
    try {
      const token = await getAuthToken();
      if (!token) {
        return { success: false, message: 'جلسة الدخول غير صالحة، يرجى إعادة تسجيل الدخول' };
      }

      const res = await fetch('/api/admin/orders', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          orderId,
          items,
          editReason,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        return { success: false, message: data.error || 'فشل تحديث الطلبية' };
      }

      setOrders((prev) =>
        prev.map((o) => {
          if (o.id !== orderId) return o;
          return {
            ...o,
            total_amount: data.total_amount,
            items: items.map((it) => ({
              ...it,
              subtotal: it.quantity * it.unit_price,
            })),
          };
        })
      );

      await refreshData();
      return { success: true, message: 'تم تحديث الفاتورة وإعادة حساب الإجمالي بنجاح' };
    } catch (err: any) {
      console.error('updateOrderItems error:', err);
      return { success: false, message: err?.message || 'حدث خطأ أثناء الاتصال بالخادم' };
    }
  };

  // Record Partial or Full Return on Delivered Order (writes negative profit_events)
  const recordOrderReturn = async (
    orderId: string,
    lines: Array<{ order_item_id: string; qty: number }>,
    reason?: string
  ): Promise<{ success: boolean; message?: string; returned_all?: boolean }> => {
    try {
      const token = await getAuthToken();
      if (!token) {
        return { success: false, message: 'جلسة الدخول غير صالحة، يرجى إعادة تسجيل الدخول' };
      }

      const res = await fetch('/api/admin/orders/return', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ orderId, lines, reason }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        return { success: false, message: data.error || 'فشل تسجيل المرتجع' };
      }

      await refreshData();
      return {
        success: true,
        returned_all: Boolean(data.returned_all),
        message: data.message,
      };
    } catch (err: any) {
      console.error('recordOrderReturn error:', err);
      return { success: false, message: err?.message || 'حدث خطأ أثناء الاتصال بالخادم' };
    }
  };

  const addOrderDeposit = async (
    orderId: string,
    amount: number,
    notes?: string
  ): Promise<{ success: boolean; message?: string }> => {
    try {
      const token = await getAuthToken();
      if (!token) {
        return { success: false, message: 'جلسة الدخول غير صالحة، يرجى إعادة تسجيل الدخول' };
      }

      const res = await fetch('/api/admin/orders/deposit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ orderId, amount, notes }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        return { success: false, message: data.error || 'فشل تسجيل الدفعة' };
      }
      setOrders((prev) =>
        prev.map((o) =>
          o.id !== orderId
            ? o
            : {
                ...o,
                deposit_amount: data.deposit_amount,
                deposit_notes: data.deposit_notes,
                deposit_recorded_at: data.deposit_recorded_at,
                ...(data.notes ? { notes: data.notes } : {}),
              }
        )
      );
      return { success: true, message: data.message || 'تم تسجيل الدفعة المقدمة بنجاح' };
    } catch (err: any) {
      console.error('addOrderDeposit error:', err);
      return { success: false, message: err?.message || 'حدث خطأ أثناء تسجيل الدفعة' };
    }
  };

  const deleteOrder = async (orderId: string): Promise<{ success: boolean; message?: string }> => {
    try {
      const token = await getAuthToken();
      if (!token) {
        return { success: false, message: 'جلسة الدخول غير صالحة، يرجى إعادة تسجيل الدخول' };
      }

      const res = await fetch(`/api/admin/orders?orderId=${orderId}`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        return { success: false, message: data.error || 'فشل حذف الطلبية' };
      }
      setOrders((prev) => prev.filter((o) => o.id !== orderId));
      return { success: true, message: 'تم حذف الطلبية بنجاح' };
    } catch (err: any) {
      console.error('deleteOrder error:', err);
      return { success: false, message: err?.message || 'حدث خطأ أثناء حذف الطلبية' };
    }
  };

  // Reassign / Assign Sticky Sales Rep directly (CRM — Admin only action, with Data Log recording)
  const assignCustomerSalesRep = async (
    customerId: string,
    salesRepId: string,
    notes?: string,
    reassignPendingOrders: boolean = true
  ): Promise<{ success: boolean; message?: string }> => {
    const customer = customers.find((c) => c.id === customerId);
    const oldRep = staffMembers.find((s) => s.id === customer?.assigned_sales_rep_id);
    const newRep = staffMembers.find((s) => s.id === salesRepId);

    // Update customer in local state
    setCustomers((prev) =>
      prev.map((c) =>
        c.id === customerId
          ? {
              ...c,
              assigned_sales_rep_id: salesRepId,
              assigned_sales_rep_name: newRep?.full_name,
              assigned_sales_rep_phone: newRep?.phone,
              assignment_type: 'admin_transfer',
            }
          : c
      )
    );

    // Update pending orders for this customer in local state
    if (reassignPendingOrders) {
      setOrders((prev) =>
        prev.map((o) =>
          o.customer_id === customerId && o.status === 'pending'
            ? {
                ...o,
                sales_agent_id: salesRepId,
                sales_agent_name: newRep?.full_name,
                sales_agent_phone: newRep?.phone,
              }
            : o
        )
      );
    }

    // Add assignment record to local data log
    const newAssignmentLog: SalesRepAssignment = {
      id: generateUUID(),
      customer_id: customerId,
      customer_name: customer?.full_name || 'عميل',
      customer_phone: customer?.phone || '',
      customer_company: customer?.company_name,
      sales_rep_id: salesRepId,
      sales_rep_name: newRep?.full_name,
      previous_rep_id: oldRep?.id,
      previous_rep_name: oldRep?.full_name,
      assignment_type: 'admin_transfer',
      notes: notes || 'تحويل إداري من لوحة التحكم',
      assigned_by: staffSession?.id,
      assigned_by_name: staffSession?.full_name,
      created_at: new Date().toISOString(),
    };
    setSalesRepAssignments((prev) => [newAssignmentLog, ...prev]);

    if (isSupabaseConfigured()) {
      try {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('sp_admin_transfer_customer_rep', {
          p_customer_id: customerId,
          p_new_rep_id: salesRepId,
          p_notes: notes || null,
          p_admin_id: staffSession?.id || null,
          p_reassign_pending_orders: reassignPendingOrders,
        });

        if (rpcErr) {
          console.warn('sp_admin_transfer_customer_rep failed, falling back to direct updates:', rpcErr);
          await supabase
            .from('user_profiles')
            .update({ assigned_sales_rep_id: salesRepId, updated_at: new Date().toISOString() })
            .eq('id', customerId);

          if (reassignPendingOrders) {
            await supabase
              .from('orders')
              .update({ sales_agent_id: salesRepId })
              .eq('customer_id', customerId)
              .eq('status', 'pending');
          }

          await supabase.from('sales_rep_assignments').insert({
            customer_id: customerId,
            customer_name: customer?.full_name || 'عميل',
            customer_phone: customer?.phone || '',
            customer_company: customer?.company_name || null,
            sales_rep_id: salesRepId,
            sales_rep_name: newRep?.full_name || null,
            previous_rep_id: oldRep?.id || null,
            previous_rep_name: oldRep?.full_name || null,
            assignment_type: 'admin_transfer',
            notes: notes || 'تحويل إداري من لوحة التحكم',
            assigned_by: staffSession?.id || null,
            assigned_by_name: staffSession?.full_name || null,
          });
        }
      } catch (err) {
        console.warn('assignCustomerSalesRep error:', err);
      }
      await refreshData();
    }

    return { success: true, message: 'تم تحويل العميل بنجاح وتوثيق الحركة في سجل العمليات' };
  };

  // Admin: Create New Customer Manually
  const adminCreateCustomer = async (data: {
    full_name: string;
    phone: string;
    company_name?: string;
    sales_rep_id?: string;
    notes?: string;
  }): Promise<{ success: boolean; message?: string; customer?: UserProfile }> => {
    const cleanName = data.full_name.trim();
    const cleanPhone = normalizeEgyptianPhone(data.phone);
    if (!cleanName) return { success: false, message: 'يرجى إدخال اسم العميل' };
    if (!cleanPhone || !isValidEgyptianMobile(cleanPhone)) {
      return { success: false, message: 'يرجى إدخال رقم هاتف محمول مصري صحيح' };
    }

    if (customers.some((c) => c.phone === cleanPhone)) {
      return { success: false, message: 'رقم الهاتف مسجل مسبقاً لعميل آخر' };
    }

    const chosenRep = data.sales_rep_id
      ? staffMembers.find((s) => s.id === data.sales_rep_id && s.is_active !== false)
      : null;
    const targetRep =
      chosenRep ||
      (staffSession?.role === 'sales_agent' ? staffSession : null) ||
      staffMembers.find((s) => s.role === 'sales_agent' && s.is_active !== false) ||
      DEFAULT_STICKY_SALES_REP;
    const assignmentType: AssignmentType = 'admin_transfer';

    const newCustId = generateUUID();
    const newCustomer: UserProfile = {
      id: newCustId,
      full_name: cleanName,
      phone: cleanPhone,
      company_name: data.company_name?.trim() || undefined,
      role: 'customer',
      is_active: true,
      assigned_sales_rep_id: targetRep?.id,
      assigned_sales_rep_name: targetRep?.full_name,
      assigned_sales_rep_phone: targetRep?.phone,
      assignment_type: assignmentType,
      created_at: new Date().toISOString(),
    };

    setCustomers((prev) => [newCustomer, ...prev]);
    try {
      const stored = JSON.parse(localStorage.getItem('mh_mahdy_customers') || '[]');
      localStorage.setItem('mh_mahdy_customers', JSON.stringify([newCustomer, ...stored]));
    } catch {}

    const newAssignmentLog: SalesRepAssignment = {
      id: generateUUID(),
      customer_id: newCustId,
      customer_name: cleanName,
      customer_phone: cleanPhone,
      customer_company: data.company_name,
      sales_rep_id: targetRep?.id,
      sales_rep_name: targetRep?.full_name,
      assignment_type: assignmentType,
      notes: data.notes || 'تمت إضافة العميل من لوحة التحكم',
      assigned_by: staffSession?.id,
      assigned_by_name: staffSession?.full_name,
      created_at: new Date().toISOString(),
    };
    setSalesRepAssignments((prev) => [newAssignmentLog, ...prev]);

    if (isSupabaseConfigured()) {
      try {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('sp_admin_save_customer', {
          p_id: null,
          p_full_name: cleanName,
          p_phone: cleanPhone,
          p_company_name: data.company_name?.trim() || null,
          p_is_active: true,
          p_assigned_sales_rep_id: targetRep?.id || null,
          p_notes: data.notes || null,
          p_admin_id: staffSession?.id || null,
        });

        if (rpcErr || (rpcRes && !rpcRes.success)) {
          console.warn('sp_admin_save_customer notice:', rpcErr || rpcRes?.message);
        }
      } catch (err) {
        console.warn('adminCreateCustomer RPC error:', err);
      }
      await refreshData();
    }

    return { success: true, message: 'تم إنشاء حساب العميل وربطه بالمندوب بنجاح', customer: newCustomer };
  };

  // Admin: Update Customer Details
  const adminUpdateCustomer = async (
    id: string,
    updates: {
      full_name?: string;
      phone?: string;
      company_name?: string;
      sales_rep_id?: string;
      is_active?: boolean;
      notes?: string;
    }
  ): Promise<{ success: boolean; message?: string }> => {
    const existingCust = customers.find((c) => c.id === id);
    if (!existingCust) return { success: false, message: 'العميل غير موجود' };

    const cleanName = updates.full_name !== undefined ? updates.full_name.trim() : existingCust.full_name;
    const cleanPhone = updates.phone !== undefined ? normalizeEgyptianPhone(updates.phone) : existingCust.phone;
    const cleanCompany = updates.company_name !== undefined ? updates.company_name.trim() : existingCust.company_name;
    const isActive = updates.is_active !== undefined ? updates.is_active : (existingCust.is_active !== false);

    let targetRep = updates.sales_rep_id
      ? staffMembers.find((s) => s.id === updates.sales_rep_id && s.is_active !== false)
      : null;
    const repChanged = updates.sales_rep_id && updates.sales_rep_id !== existingCust.assigned_sales_rep_id;

    const updatedCust: UserProfile = {
      ...existingCust,
      full_name: cleanName,
      phone: cleanPhone,
      company_name: cleanCompany,
      is_active: isActive,
      assigned_sales_rep_id: targetRep ? targetRep.id : existingCust.assigned_sales_rep_id,
      assigned_sales_rep_name: targetRep ? targetRep.full_name : existingCust.assigned_sales_rep_name,
      assigned_sales_rep_phone: targetRep ? targetRep.phone : existingCust.assigned_sales_rep_phone,
      assignment_type: repChanged ? 'admin_transfer' : existingCust.assignment_type,
    };

    setCustomers((prev) => prev.map((c) => (c.id === id ? updatedCust : c)));
    try {
      localStorage.setItem('mh_mahdy_customers', JSON.stringify(customers.map((c) => (c.id === id ? updatedCust : c))));
    } catch {}

    if (repChanged && targetRep) {
      setOrders((prev) =>
        prev.map((o) =>
          o.customer_id === id && o.status === 'pending'
            ? {
                ...o,
                sales_agent_id: targetRep!.id,
                sales_agent_name: targetRep!.full_name,
                sales_agent_phone: targetRep!.phone,
              }
            : o
        )
      );

      const logEntry: SalesRepAssignment = {
        id: generateUUID(),
        customer_id: id,
        customer_name: cleanName,
        customer_phone: cleanPhone,
        customer_company: cleanCompany,
        sales_rep_id: targetRep.id,
        sales_rep_name: targetRep.full_name,
        previous_rep_id: existingCust.assigned_sales_rep_id,
        previous_rep_name: existingCust.assigned_sales_rep_name,
        assignment_type: 'admin_transfer',
        notes: updates.notes || 'تعديل بيانات العميل والمندوب من الإدارة',
        assigned_by: staffSession?.id,
        assigned_by_name: staffSession?.full_name,
        created_at: new Date().toISOString(),
      };
      setSalesRepAssignments((prev) => [logEntry, ...prev]);
    }

    if (isSupabaseConfigured()) {
      try {
        await supabase.rpc('sp_admin_save_customer', {
          p_id: id,
          p_full_name: cleanName,
          p_phone: cleanPhone,
          p_company_name: cleanCompany || null,
          p_is_active: isActive,
          p_assigned_sales_rep_id: targetRep ? targetRep.id : existingCust.assigned_sales_rep_id || null,
          p_notes: updates.notes || null,
          p_admin_id: staffSession?.id || null,
        });
      } catch (err) {
        console.warn('adminUpdateCustomer RPC error:', err);
      }
      await refreshData();
    }

    return { success: true, message: 'تم تحديث بيانات العميل بنجاح' };
  };

  // Admin: Toggle Customer Active Status
  const adminToggleCustomerActive = async (id: string, isActive: boolean): Promise<{ success: boolean; message?: string }> => {
    setCustomers((prev) =>
      prev.map((c) => (c.id === id ? { ...c, is_active: isActive } : c))
    );
    try {
      const stored = JSON.parse(localStorage.getItem('mh_mahdy_customers') || '[]');
      localStorage.setItem(
        'mh_mahdy_customers',
        JSON.stringify(stored.map((c: any) => (c.id === id ? { ...c, is_active: isActive } : c)))
      );
    } catch {}

    if (isSupabaseConfigured()) {
      try {
        await supabase.rpc('sp_admin_toggle_customer_status', {
          p_customer_id: id,
          p_is_active: isActive,
        });
      } catch (err) {
        console.warn('adminToggleCustomerActive error:', err);
        await supabase.from('user_profiles').update({ is_active: isActive }).eq('id', id);
      }
      await refreshData();
    }

    return {
      success: true,
      message: isActive ? 'تم تفعيل حساب العميل بنجاح' : 'تم تعطيل حساب العميل بنجاح',
    };
  };

  // Admin: Delete Customer
  const adminDeleteCustomer = async (id: string): Promise<{ success: boolean; message?: string }> => {
    const hasOrders = orders.some((o) => o.customer_id === id && o.status !== 'returned');
    if (hasOrders) {
      return adminToggleCustomerActive(id, false);
    }

    setCustomers((prev) => prev.filter((c) => c.id !== id));
    try {
      const stored = JSON.parse(localStorage.getItem('mh_mahdy_customers') || '[]');
      localStorage.setItem('mh_mahdy_customers', JSON.stringify(stored.filter((c: any) => c.id !== id)));
    } catch {}

    if (isSupabaseConfigured()) {
      try {
        const { data: rpcRes } = await supabase.rpc('sp_admin_delete_customer', {
          p_customer_id: id,
        });
        if (rpcRes?.message) {
          await refreshData();
          return { success: true, message: rpcRes.message };
        }
      } catch (err) {
        console.warn('adminDeleteCustomer error:', err);
        await supabase.from('user_profiles').delete().eq('id', id);
      }
      await refreshData();
    }

    return { success: true, message: 'تم حذف العميل وسجلاته بنجاح' };
  };

  // Admin: Approve Customer
  const adminApproveCustomer = async (id: string): Promise<{ success: boolean; message?: string }> => {
    setCustomers((prev) =>
      prev.map((c) => (c.id === id ? { ...c, approval_status: 'approved', rejection_reason: undefined } : c))
    );
    if (currentUser?.id === id) {
      const updatedUser: UserProfile = { ...currentUser, approval_status: 'approved', rejection_reason: undefined };
      setCurrentUser(updatedUser);
      try { localStorage.setItem('mh_mahdy_user', JSON.stringify(updatedUser)); } catch {}
    }
    try {
      const stored = JSON.parse(localStorage.getItem('mh_mahdy_customers') || '[]');
      localStorage.setItem(
        'mh_mahdy_customers',
        JSON.stringify(stored.map((c: any) => (c.id === id ? { ...c, approval_status: 'approved', rejection_reason: undefined } : c)))
      );
    } catch {}

    if (isSupabaseConfigured()) {
      try {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('sp_admin_approve_customer', {
          p_customer_id: id,
        });
        if (rpcErr || (rpcRes && !rpcRes.success)) {
          await supabase.from('user_profiles').update({ approval_status: 'approved', rejection_reason: null }).eq('id', id);
        }
      } catch (err) {
        console.warn('adminApproveCustomer error:', err);
        await supabase.from('user_profiles').update({ approval_status: 'approved', rejection_reason: null }).eq('id', id);
      }
      await refreshData();
    }

    return { success: true, message: 'تم اعتماد وتفعيل حساب العميل بنجاح' };
  };

  // Admin: Reject Customer
  const adminRejectCustomer = async (id: string, reason?: string): Promise<{ success: boolean; message?: string }> => {
    setCustomers((prev) =>
      prev.map((c) => (c.id === id ? { ...c, approval_status: 'rejected', rejection_reason: reason } : c))
    );
    if (currentUser?.id === id) {
      const updatedUser: UserProfile = { ...currentUser, approval_status: 'rejected', rejection_reason: reason };
      setCurrentUser(updatedUser);
      try { localStorage.setItem('mh_mahdy_user', JSON.stringify(updatedUser)); } catch {}
    }
    try {
      const stored = JSON.parse(localStorage.getItem('mh_mahdy_customers') || '[]');
      localStorage.setItem(
        'mh_mahdy_customers',
        JSON.stringify(stored.map((c: any) => (c.id === id ? { ...c, approval_status: 'rejected', rejection_reason: reason } : c)))
      );
    } catch {}

    if (isSupabaseConfigured()) {
      try {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('sp_admin_reject_customer', {
          p_customer_id: id,
          p_reason: reason || null,
        });
        if (rpcErr || (rpcRes && !rpcRes.success)) {
          await supabase.from('user_profiles').update({ approval_status: 'rejected', rejection_reason: reason || null }).eq('id', id);
        }
      } catch (err) {
        console.warn('adminRejectCustomer error:', err);
        await supabase.from('user_profiles').update({ approval_status: 'rejected', rejection_reason: reason || null }).eq('id', id);
      }
      await refreshData();
    }

    return { success: true, message: 'تم رفض طلب حساب العميل' };
  };

  // Automatic Least-Loaded Sales Rep (Equal Opportunities Distribution)
  const getLeastLoadedSalesRep = useCallback((): UserProfile | null => {
    const eligibleReps = staffMembers.filter((s) => {
      if (s.is_active === false) return false;
      if (s.role === 'sales_agent') return true;
      if (s.custom_role?.can_receive_customers) return true;
      const cRole = customRoles.find((r) => r.id === s.custom_role_id);
      if (cRole?.can_receive_customers) return true;
      return false;
    });

    if (eligibleReps.length === 0) {
      const adminRep = staffMembers.find((s) => s.role === 'admin' && s.is_active !== false);
      return adminRep || DEFAULT_STICKY_SALES_REP;
    }

    const countMap: Record<string, number> = {};
    eligibleReps.forEach((r) => { countMap[r.id] = 0; });

    customers.forEach((c) => {
      if (c.assigned_sales_rep_id && countMap[c.assigned_sales_rep_id] !== undefined) {
        countMap[c.assigned_sales_rep_id]++;
      }
    });

    let minRep = eligibleReps[0];
    let minCount = countMap[minRep.id] ?? 0;

    for (let i = 1; i < eligibleReps.length; i++) {
      const rep = eligibleReps[i];
      const count = countMap[rep.id] ?? 0;
      if (count < minCount) {
        minCount = count;
        minRep = rep;
      }
    }

    return minRep;
  }, [staffMembers, customers, customRoles]);

  // Aggregate Comprehensive Performance Reports for all sales reps
  const getSalesRepPerformanceReports = useCallback((): SalesRepPerformanceReport[] => {
    const eligibleReps = staffMembers.filter((s) => {
      if (s.is_active === false) return false;
      if (s.role === 'sales_agent') return true;
      if (s.custom_role?.can_receive_customers) return true;
      const cRole = customRoles.find((r) => r.id === s.custom_role_id);
      if (cRole?.can_receive_customers) return true;
      return s.role === 'admin';
    });

    const totalAssignedCustomersAll = customers.filter((c) => c.assigned_sales_rep_id).length || 1;

    return eligibleReps.map((rep) => {
      const repCustomers = customers.filter((c) => c.assigned_sales_rep_id === rep.id);
      const totalCustCount = repCustomers.length;

      const repAssignments = salesRepAssignments.filter((a) => a.sales_rep_id === rep.id);
      const customerChoiceCount = repAssignments.filter((a) => a.assignment_type === 'customer_choice').length;
      const autoDistributedCount = repAssignments.filter((a) => a.assignment_type === 'auto_fair_distribution').length;
      const transferredInCount = repAssignments.filter((a) => a.assignment_type === 'admin_transfer').length;
      const transferredOutCount = salesRepAssignments.filter(
        (a) => a.previous_rep_id === rep.id && a.assignment_type === 'admin_transfer'
      ).length;

      const repOrders = orders.filter((o) => o.sales_agent_id === rep.id);
      const totalOrders = repOrders.length;
      const pendingOrders = repOrders.filter((o) => o.status === 'pending').length;
      const deliveredOrders = repOrders.filter((o) => o.status === 'delivered').length;
      const returnedOrders = repOrders.filter((o) => o.status === 'returned').length;
      // Authoritative net revenue & sale invoice count strictly from profit_events
      const fin = salesRepFinancialsMap[rep.id];
      const totalRevenue = fin ? fin.netRevenue : 0;
      const saleInvoicesCount = fin ? fin.saleInvoices : 0;
      const averageOrderValue = saleInvoicesCount > 0 ? totalRevenue / saleInvoicesCount : 0;
      const conversionRate = totalOrders > 0 ? (deliveredOrders / totalOrders) * 100 : 0;
      const loadSharePercentage = (totalCustCount / totalAssignedCustomersAll) * 100;

      return {
        repId: rep.id,
        repName: rep.full_name,
        repPhone: rep.phone,
        role: rep.role,
        isActive: rep.is_active !== false,
        totalCustomers: totalCustCount,
        customerChoiceCount,
        autoDistributedCount,
        transferredInCount,
        transferredOutCount,
        totalOrders,
        pendingOrders,
        deliveredOrders,
        returnedOrders,
        totalRevenue,
        averageOrderValue,
        conversionRate,
        loadSharePercentage,
      };
    });
  }, [staffMembers, customRoles, customers, salesRepAssignments, orders, salesRepFinancialsMap]);

  // Custom Roles & Permissions Management (Admin)
  const addCustomRole = async (newRole: Omit<CustomRole, 'id' | 'created_at' | 'updated_at'>) => {
    const roleId = generateUUID();
    const roleObj: CustomRole = {
      ...newRole,
      id: roleId,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    setCustomRoles((prev) => [...prev, roleObj]);
    if (isSupabaseConfigured()) {
      try {
        const { error } = await supabase.from('custom_roles').insert({
          id: roleId,
          ...newRole,
        });
        if (error) throw error;
      } catch (err: any) {
        console.warn('addCustomRole error:', err);
        return { success: false, message: err.message || 'فشل حفظ الدور' };
      }
      await refreshData();
    }
    return { success: true };
  };

  const updateCustomRole = async (id: string, updates: Partial<CustomRole>) => {
    setCustomRoles((prev) =>
      prev.map((r) => (r.id === id ? { ...r, ...updates, updated_at: new Date().toISOString() } : r))
    );
    if (isSupabaseConfigured()) {
      try {
        const { error } = await supabase
          .from('custom_roles')
          .update({ ...updates, updated_at: new Date().toISOString() })
          .eq('id', id);
        if (error) throw error;
      } catch (err: any) {
        console.warn('updateCustomRole error:', err);
        return { success: false, message: err.message || 'فشل تعديل الدور' };
      }
      await refreshData();
    }
    return { success: true };
  };

  const deleteCustomRole = async (id: string) => {
    const existing = customRoles.find((r) => r.id === id);
    if (existing?.is_system) {
      return { success: false, message: 'لا يمكن حذف الأدوار الأساسية للنظام' };
    }
    const assignedStaff = staffMembers.filter((s) => s.custom_role_id === id);
    if (assignedStaff.length > 0) {
      return { success: false, message: `لا يمكن حذف هذا الدور لوجود ${assignedStaff.length} موظف مرتبطين به حالياً` };
    }
    setCustomRoles((prev) => prev.filter((r) => r.id !== id));
    if (isSupabaseConfigured()) {
      try {
        const { error } = await supabase.from('custom_roles').delete().eq('id', id);
        if (error) throw error;
      } catch (err: any) {
        console.warn('deleteCustomRole error:', err);
        return { success: false, message: err.message || 'فشل حذف الدور' };
      }
      await refreshData();
    }
    return { success: true };
  };

  // Shortages System (Internal Admin Alert — No customer reward/discount)
  const submitShortage = async (brand: string, modelName: string, notes?: string) => {
    const shortageId = generateUUID();
    const newShortage: ShortageRequest = {
      id: shortageId,
      customer_id: currentUser ? currentUser.id : '00000006-0000-0000-0000-000000000001',
      customer_name: currentUser ? currentUser.full_name : 'عميل تجاري زائر',
      customer_phone: currentUser ? currentUser.phone : 'غير محدد',
      brand,
      model_name: modelName,
      notes,
      status: 'pending',
      created_at: new Date().toISOString(),
    };

    setShortages((prev) => [newShortage, ...prev]);
    setIsShortageModalOpen(false);

    if (isSupabaseConfigured()) {
      try {
        await supabase.from('shortage_requests').insert({
          id: shortageId,
          customer_id: currentUser ? currentUser.id : null,
          customer_name: newShortage.customer_name,
          customer_phone: newShortage.customer_phone,
          brand: brand,
          model_name: modelName,
          notes: notes || null,
          status: 'pending',
        });
      } catch (err) {
        console.warn('Supabase submitShortage error:', err);
      }
    }
  };

  const updateShortageStatus = async (id: string, status: 'pending' | 'reviewed') => {
    setShortages((prev) =>
      prev.map((sh) => (sh.id === id ? { ...sh, status } : sh))
    );

    if (isSupabaseConfigured()) {
      try {
        await supabase
          .from('shortage_requests')
          .update({ status, updated_at: new Date().toISOString() })
          .eq('id', id);
      } catch (err) {
        console.warn('Supabase updateShortageStatus error:', err);
      }
    }
  };

  // Compare & Wishlist
  const toggleCompare = (product: Product) => {
    setCompareList((prev) => {
      if (prev.some((p) => p.id === product.id)) {
        return prev.filter((p) => p.id !== product.id);
      }
      if (prev.length >= 4) {
        alert('يمكنك مقارنة 4 منتجات كحد أقصى');
        return prev;
      }
      return [...prev, product];
    });
  };

  const toggleWishlist = (productId: string) => {
    setWishlist((prev) => {
      const next = prev.includes(productId)
        ? prev.filter((id) => id !== productId)
        : [...prev, productId];
      try {
        localStorage.setItem('mh_mahdy_wishlist', JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const clearWishlist = () => {
    setWishlist([]);
    try {
      localStorage.removeItem('mh_mahdy_wishlist');
    } catch {}
  };

  return (
    <StoreContext.Provider
      value={{
        isLoading,
        refreshData,

        categories,
        categoriesTree,
        addCategory,
        updateCategory,
        deleteCategory,
        selectedCategorySlug,
        setSelectedCategorySlug,

        products,
        isCategoryLinksReady,
        addProduct,
        updateProduct,
        deleteProduct,
        toggleProductActive,

        masterModels,
        addMasterModel,
        deleteMasterModel,
        addModelToMatrix,
        bulkAddModelsToMatrix,
        copyProductMatrix,
        updateMatrixItem,
        deleteMatrixItem,

        inventoryAdjustments,
        addInventoryAdjustment,

        searchQuery,
        setSearchQuery,
        selectedBrand,
        setSelectedBrand,
        priceRange,
        setPriceRange,
        onlyFeatured,
        setOnlyFeatured,
        clearFilters,

        cart,
        addToCart,
        removeFromCart,
        updateCartQuantity,
        clearCart,
        cartTotal,
        cartItemsCount,
        isCartOpen,
        setIsCartOpen,

        compatibilityProduct,
        openCompatibilityModal,
        closeCompatibilityModal,
        isShortageModalOpen,
        setIsShortageModalOpen,
        isAccountModalOpen,
        setIsAccountModalOpen,
        accountModalTab,
        setAccountModalTab,
        openAccountModalWithTab,

        currentUser,
        setCurrentUser,
        loginCustomer,
        registerCustomer,
        fetchCustomerOrders,
        logout,
        assignedSalesAgent,
        customers,
        staffMembers,
        salesRepAssignments,
        assignCustomerSalesRep,
        customerChangeSalesRep,
        getLeastLoadedSalesRep,
        customerSpendMap,
        getSalesRepPerformanceReports,
        adminCreateCustomer,
        adminUpdateCustomer,
        adminToggleCustomerActive,
        adminDeleteCustomer,
        adminApproveCustomer,
        adminRejectCustomer,

        customRoles,
        addCustomRole,
        updateCustomRole,
        deleteCustomRole,

        staffSession,
        staffLogin,
        staffLogout,

        orders,
        placePendingOrder,
        cancelCustomerOrder,
        updateOrderStatus,
        updateOrderItems,
        recordOrderReturn,
        addOrderDeposit,
        deleteOrder,

        shortages,
        submitShortage,
        updateShortageStatus,

        compareList,
        toggleCompare,
        wishlist,
        toggleWishlist,
        isWishlistOpen,
        setIsWishlistOpen,
        clearWishlist,

        storeSettings,
        updateStoreSettings,
      }}
    >
      {children}
    </StoreContext.Provider>
  );
}

export function useStore() {
  const context = useContext(StoreContext);
  if (!context) {
    throw new Error('useStore must be used within a StoreProvider');
  }
  return context;
}
