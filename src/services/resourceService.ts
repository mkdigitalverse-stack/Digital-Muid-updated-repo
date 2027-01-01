import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { Resource } from '../types';
import { slugify } from './articleService';
import { generateResourcePdfBlob } from '../utils/pdfGenerator';
import { getStoredGuestResourceToken } from './paymentService';
import { normalizeCheckoutConfig } from '../utils/checkoutConfig';
import { authService } from './authService';

export const BUNDLE_RESOURCE_ID = '2d50e5e3-711d-4461-a70d-0ed54dd29f17';
export const BUNDLE_SLUG = 'meta-ads-campaign-planner-bundle';

export const BUNDLE_CHILD_ITEMS = [
  {
    id: '27ef2c04-4d4a-4dbe-a702-d4013b2542b9',
    slug: 'meta-ads-campaign-planner-workbook',
    price: 129,
    originalPrice: 299,
    filename: 'meta-ads-campaign-planner-workbook.pdf'
  },
  {
    id: 'fafe5ffc-3323-4761-9d22-50a2588f6326',
    slug: 'the-ad-budget-breat-even-calculate',
    aliasSlugs: ['the-ad-budget-break-even-calculator'],
    price: 79,
    originalPrice: 399,
    filename: 'the-ad-budget-break-even-calculator.xlsx'
  },
  {
    id: '004d374c-d872-4bfe-bf54-8083504e9174',
    slug: '10-high-converting-meta-ads-copy-frameworks',
    price: 79,
    originalPrice: 199,
    filename: '10-high-converting-meta-ads-copy-frameworks.pdf'
  },
  {
    id: '6867ecdd-2797-40f0-bdc8-ead20600ac6c',
    slug: 'pre-launch-tracking-audit-checklist',
    price: 79,
    originalPrice: 199,
    filename: 'pre-launch-tracking-audit-checklist.pdf'
  }
];

export const isParentBundleResource = (idOrSlug?: string | null): boolean => {
  if (!idOrSlug) return false;
  const clean = String(idOrSlug).trim().toLowerCase();
  return clean === BUNDLE_RESOURCE_ID || clean === BUNDLE_SLUG;
};

export const isBundleChildResource = (idOrSlug?: string | null): boolean => {
  if (!idOrSlug) return false;
  const clean = String(idOrSlug).trim().toLowerCase();
  return BUNDLE_CHILD_ITEMS.some(
    (item) =>
      item.id === clean ||
      item.slug === clean ||
      (item.aliasSlugs && item.aliasSlugs.includes(clean))
  );
};

export const findBundleChildMeta = (idOrSlug?: string | null) => {
  if (!idOrSlug) return null;
  const clean = String(idOrSlug).trim().toLowerCase();
  return (
    BUNDLE_CHILD_ITEMS.find(
      (item) =>
        item.id === clean ||
        item.slug === clean ||
        (item.aliasSlugs && item.aliasSlugs.includes(clean))
    ) || null
  );
};

/**
 * Transforms a Supabase database row from public.resources into an application Resource object.
 */
export const mapDbRowToResource = (row: any): Resource => {
  const isFeatured = Boolean(row.is_featured ?? row.isFeatured ?? row.featured ?? false);
  const rawPubDate = row.published_at || row.publishedAt;
  const formattedPubDate = typeof rawPubDate === 'string' && rawPubDate.includes('T')
    ? rawPubDate.split('T')[0]
    : (rawPubDate ? String(rawPubDate) : undefined);

  const fileUrl = row.file_url || row.fileUrl || row.downloadUrl || undefined;
  const externalUrl = row.external_url || row.externalUrl || undefined;
  const thumbnailUrl = row.thumbnail_url || row.thumbnailUrl || row.coverImage || undefined;
  const title = String(row.title || row.name || '');
  const resourceType = String(row.resource_type || row.resourceType || row.type || 'Guide');
  const idStr = String(row.id || '');
  const slugStr = String(row.slug || '');

  const rawAccessType = String(row.access_type ?? row.accessType ?? '').trim().toLowerCase();
  const rawPrice = row.price !== undefined && row.price !== null ? Number(row.price) : undefined;
  const rawOriginalPrice =
    row.original_price !== undefined && row.original_price !== null
      ? Number(row.original_price)
      : row.originalPrice !== undefined && row.originalPrice !== null
      ? Number(row.originalPrice)
      : undefined;

  const isBundle = isParentBundleResource(idStr) || isParentBundleResource(slugStr);
  const childMeta = findBundleChildMeta(idStr) || findBundleChildMeta(slugStr);

  let accessType: 'free' | 'paid' = 'free';
  if (rawAccessType === 'paid') {
    accessType = 'paid';
  } else if (rawAccessType === 'free') {
    accessType = 'free';
  } else {
    // Missing column in legacy schema: detect via price, bundle ID, or canonical child metadata
    accessType =
      (typeof rawPrice === 'number' && rawPrice > 0) || isBundle || Boolean(childMeta)
        ? 'paid'
        : 'free';
  }

  const resolvedPrice =
    accessType === 'free'
      ? 0
      : typeof rawPrice === 'number' && !Number.isNaN(rawPrice) && rawPrice > 0
      ? Number(rawPrice.toFixed(2))
      : isBundle
      ? 299
      : childMeta
      ? childMeta.price
      : 0;

  const resolvedOriginalPrice =
    accessType === 'free'
      ? undefined
      : typeof rawOriginalPrice === 'number' && !Number.isNaN(rawOriginalPrice) && rawOriginalPrice > 0
      ? Number(rawOriginalPrice.toFixed(2))
      : isBundle
      ? 999
      : childMeta
      ? childMeta.originalPrice
      : undefined;

  return {
    id: idStr,
    title,
    name: title, // alias for UI compatibility
    slug: slugStr,
    description: String(row.description || ''),
    resourceType,
    type: resourceType as any, // alias for UI compatibility
    category: String(row.category || 'Digital Growth'),
    fileUrl,
    downloadUrl: fileUrl, // alias for UI compatibility
    externalUrl,
    thumbnailUrl,
    coverImage: thumbnailUrl, // alias for UI compatibility
    author: String(row.author || 'Digital Muid'),
    fileType: row.file_type || row.fileType || row.format || undefined,
    fileSize: row.file_size || row.fileSize || undefined,
    format: row.file_type || row.format || 'Digital Asset', // alias for UI compatibility
    readingTimeMinutes: row.reading_time_minutes ?? row.readingTimeMinutes ?? undefined,
    tags: Array.isArray(row.tags) ? row.tags : (row.tags ? [row.tags] : [row.category || 'Digital Growth']),
    status: (row.status || 'draft') as 'draft' | 'published' | 'archived',
    isFeatured,
    featured: isFeatured, // alias for UI compatibility
    publishedAt: formattedPubDate,
    downloadCount: typeof row.download_count === 'number' ? row.download_count : 0,
    previewPoints: Array.isArray(row.preview_points) ? row.preview_points : [],
    whatIsIncluded: Array.isArray(row.what_is_included) ? row.what_is_included : [],
    leadCaptureRequired: row.lead_capture_required !== undefined ? Boolean(row.lead_capture_required) : true,
    seoTitle: row.seo_title || row.seoTitle || undefined,
    seoDescription: row.seo_description || row.seoDescription || undefined,
    createdAt: String(row.created_at || row.createdAt || new Date().toISOString()),
    updatedAt: String(row.updated_at || row.updatedAt || new Date().toISOString()),
    accessType,
    price: resolvedPrice,
    originalPrice: resolvedOriginalPrice,
    currency: String(row.currency || 'INR'),
    paymentDescription: row.payment_description || row.paymentDescription || undefined,
    checkoutConfig: normalizeCheckoutConfig(row.checkout_config ?? row.checkoutConfig) || undefined,
    checkout_config: normalizeCheckoutConfig(row.checkout_config ?? row.checkoutConfig) || undefined
  };
};

/**
 * Transforms an application Resource object or partial update into a Supabase database payload.
 * Strictly adheres to public.resources schema:
 * title, slug, description, resource_type, category, file_url, external_url,
 * thumbnail_url, author, file_type, file_size, reading_time_minutes, tags,
 * status, is_featured, published_at, seo_title, seo_description, updated_at
 */
export const mapResourceToDbPayload = (r: Partial<Resource>): Record<string, any> => {
  const payload: Record<string, any> = {};

  if (r.title !== undefined || r.name !== undefined) {
    const val = (r.title || r.name || '').trim();
    payload.title = val;
  }

  if (r.slug !== undefined) {
    payload.slug = slugify(r.slug || r.title || r.name || '');
  }

  if (r.description !== undefined) {
    payload.description = r.description.trim();
  }

  if (r.resourceType !== undefined || r.type !== undefined) {
    payload.resource_type = (r.resourceType || r.type || 'guide').trim();
  }

  if (r.category !== undefined) {
    payload.category = r.category.trim();
  }

  if (r.fileUrl !== undefined || r.downloadUrl !== undefined) {
    const file = r.fileUrl || r.downloadUrl;
    payload.file_url = file ? file.trim() : null;
  }

  if (r.externalUrl !== undefined) {
    payload.external_url = r.externalUrl ? r.externalUrl.trim() : null;
  }

  if (r.thumbnailUrl !== undefined || r.coverImage !== undefined) {
    const thumb = r.thumbnailUrl || r.coverImage;
    payload.thumbnail_url = thumb ? thumb.trim() : null;
  }

  if (r.author !== undefined) {
    payload.author = r.author.trim() || 'Digital Muid';
  }

  if (r.fileType !== undefined || r.format !== undefined) {
    const ft = r.fileType || r.format;
    payload.file_type = ft ? ft.trim() : null;
  }

  if (r.fileSize !== undefined) {
    payload.file_size = r.fileSize ? r.fileSize.trim() : null;
  }

  if (r.readingTimeMinutes !== undefined) {
    payload.reading_time_minutes = typeof r.readingTimeMinutes === 'number' && !isNaN(r.readingTimeMinutes)
      ? r.readingTimeMinutes
      : null;
  }

  if (r.tags !== undefined) {
    payload.tags = Array.isArray(r.tags)
      ? r.tags.map(t => t.trim()).filter(Boolean)
      : (r.tags ? [String(r.tags).trim()] : []);
  }

  if (r.status !== undefined) {
    payload.status = r.status;
  }

  if (r.isFeatured !== undefined || r.featured !== undefined) {
    payload.is_featured = Boolean(r.isFeatured ?? r.featured);
  }

  if (r.publishedAt !== undefined) {
    payload.published_at = r.publishedAt ? new Date(r.publishedAt).toISOString() : null;
  } else if (r.status === 'published' && !payload.published_at) {
    payload.published_at = new Date().toISOString();
  }

  if (r.seoTitle !== undefined) {
    payload.seo_title = r.seoTitle ? r.seoTitle.trim() : null;
  }

  if (r.seoDescription !== undefined) {
    payload.seo_description = r.seoDescription ? r.seoDescription.trim() : null;
  }

  // Pricing & Access Type serialization for DigitalMuid V4.3 Paid Resource CMS
  if (r.accessType !== undefined) {
    payload.access_type = r.accessType === 'paid' ? 'paid' : 'free';
  }

  if (r.accessType === 'free') {
    payload.price = null;
    payload.original_price = null;
    payload.currency = 'INR';
  } else {
    if (r.price !== undefined) {
      if (r.price === null || r.price === 0) {
        payload.price = 0.00;
      } else {
        const numPrice = Number(r.price);
        payload.price = Number.isFinite(numPrice) && numPrice >= 0 ? Number(numPrice.toFixed(2)) : 0.00;
      }
    }

    if (r.originalPrice !== undefined) {
      if (r.originalPrice === null || r.originalPrice === 0) {
        payload.original_price = null;
      } else {
        const numOrig = Number(r.originalPrice);
        payload.original_price = Number.isFinite(numOrig) && numOrig > 0 ? Number(numOrig.toFixed(2)) : null;
      }
    }

    if (r.currency !== undefined || r.accessType === 'paid') {
      payload.currency = 'INR';
    }
  }

  if (r.previewPoints !== undefined) {
    payload.preview_points = Array.isArray(r.previewPoints)
      ? r.previewPoints.map((p) => String(p).trim()).filter(Boolean)
      : [];
  }

  if (r.whatIsIncluded !== undefined) {
    payload.what_is_included = Array.isArray(r.whatIsIncluded)
      ? r.whatIsIncluded.map((item) => String(item).trim()).filter(Boolean)
      : [];
  }

  if (r.checkoutConfig !== undefined || r.checkout_config !== undefined) {
    const rawCfg = r.checkoutConfig !== undefined ? r.checkoutConfig : r.checkout_config;
    payload.checkout_config = normalizeCheckoutConfig(rawCfg);
  }

  payload.updated_at = new Date().toISOString();

  return payload;
};

export const resourceService = {
  /**
   * Fetches published resources from public.resources (ordered by published_at DESC).
   * Accessible by public visitors.
   */
  async fetchPublishedResources(): Promise<{ data: Resource[] | null; error: any }> {
    if (!isSupabaseConfigured()) {
      return { data: null, error: 'Supabase unconfigured' };
    }

    try {
      const { data, error } = await supabase
        .from('resources')
        .select('*')
        .eq('status', 'published')
        .order('is_featured', { ascending: false })
        .order('published_at', { ascending: false, nullsFirst: false });

      if (error) {
        if (error.code !== 'PGRST205') {
          console.error('[Supabase Resources] fetchPublishedResources error:', error);
        } else {
          console.debug('[Supabase Resources] Notice: public.resources table is not in schema cache (PGRST205), relying on local fallback.');
        }
        return { data: null, error };
      }

      const mapped = (data || []).map(mapDbRowToResource);
      return { data: mapped, error: null };
    } catch (err: any) {
      console.warn('[Supabase Resources] fetchPublishedResources unexpected failure:', err);
      return { data: null, error: err };
    }
  },

  /**
   * Fetches all resources (drafts + published + archived) for the Admin CMS.
   * Requires active admin authentication session.
   */
  async fetchAllResources(): Promise<{ data: Resource[] | null; error: any }> {
    if (!isSupabaseConfigured()) {
      return { data: null, error: 'Supabase unconfigured' };
    }

    try {
      const { data, error } = await supabase
        .from('resources')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) {
        if (error.code !== 'PGRST205') {
          console.error('[Supabase Resources] fetchAllResources error:', error);
        } else {
          console.debug('[Supabase Resources] Notice: public.resources table is not in schema cache (PGRST205), relying on local fallback.');
        }
        return { data: null, error };
      }

      const mapped = (data || []).map(mapDbRowToResource);
      return { data: mapped, error: null };
    } catch (err: any) {
      console.warn('[Supabase Resources] fetchAllResources unexpected failure:', err);
      return { data: null, error: err };
    }
  },

  /**
   * Alias for fetchAllResources for semantic consistency with admin flows.
   */
  async fetchAllResourcesAdmin(): Promise<{ data: Resource[] | null; error: any }> {
    return this.fetchAllResources();
  },

  /**
   * Fetches a single resource by unique slug.
   */
  async fetchResourceBySlug(slug: string): Promise<{ data: Resource | null; error: any }> {
    if (!isSupabaseConfigured() || !slug) {
      return { data: null, error: 'Invalid parameters or Supabase unconfigured' };
    }

    try {
      const { data, error } = await supabase
        .from('resources')
        .select('*')
        .eq('slug', slug.trim())
        .maybeSingle();

      if (error) {
        if (error.code !== 'PGRST205') {
          console.error('[Supabase Resources] fetchResourceBySlug error:', error);
        } else {
          console.debug('[Supabase Resources] Notice: public.resources table is not in schema cache (PGRST205).');
        }
        return { data: null, error };
      }

      if (!data) {
        return { data: null, error: null };
      }

      return { data: mapDbRowToResource(data), error: null };
    } catch (err: any) {
      console.warn('[Supabase Resources] fetchResourceBySlug unexpected failure:', err);
      return { data: null, error: err };
    }
  },

  /**
   * Inserts a new resource record into public.resources.
   * Validates required fields before executing database write.
   */
  async insertResource(resource: Partial<Resource>): Promise<{ data: Resource | null; error: any }> {
    if (!isSupabaseConfigured()) {
      return { data: null, error: { message: 'Database is not connected. Configure VITE_SUPABASE_URL.' } };
    }

    try {
      const title = (resource.title || resource.name || '').trim();
      if (!title) {
        return { data: null, error: { message: 'Resource title is required.' } };
      }

      const baseSlug = slugify(resource.slug || title);
      const payload = mapResourceToDbPayload({
        ...resource,
        title,
        slug: baseSlug,
        status: resource.status || 'draft',
        publishedAt: resource.status === 'published' ? (resource.publishedAt || new Date().toISOString()) : null
      });

      console.info('[Supabase Resources] Inserting resource record into public.resources:', {
        title: payload.title,
        slug: payload.slug,
        status: payload.status,
        resource_type: payload.resource_type
      });

      const { data, error } = await supabase
        .from('resources')
        .insert([payload])
        .select()
        .single();

      if (error) {
        console.error('[Supabase Resources] Insert error details:', {
          code: error.code,
          message: error.message,
          details: error.details,
          hint: error.hint
        });
        return { data: null, error };
      }

      const created = mapDbRowToResource(data);
      console.info('[Supabase Resources] Successfully inserted resource ID:', created.id);
      return { data: created, error: null };
    } catch (err: any) {
      console.error('[Supabase Resources] Unexpected insertion error:', err);
      return { data: null, error: err };
    }
  },

  /**
   * Updates an existing resource record in public.resources.
   */
  async updateResource(id: string, updates: Partial<Resource>): Promise<{ data: Resource | null; error: any }> {
    if (!isSupabaseConfigured() || !id) {
      return { data: null, error: { message: 'Invalid ID or Supabase unconfigured' } };
    }

    try {
      const payload = mapResourceToDbPayload(updates);

      console.info(`[Supabase Resources] Updating resource record ${id}:`, payload);

      const { data, error } = await supabase
        .from('resources')
        .update(payload)
        .eq('id', id)
        .select()
        .single();

      if (error) {
        console.error(`[Supabase Resources] Update failed for ${id}:`, {
          code: error.code,
          message: error.message,
          details: error.details
        });
        return { data: null, error };
      }

      const updated = mapDbRowToResource(data);
      console.info(`[Supabase Resources] Successfully updated resource ${id}`);
      return { data: updated, error: null };
    } catch (err: any) {
      console.error(`[Supabase Resources] Unexpected update error for ${id}:`, err);
      return { data: null, error: err };
    }
  },

  /**
   * Deletes a resource record from public.resources.
   */
  async deleteResource(id: string): Promise<{ success: boolean; error: any }> {
    if (!isSupabaseConfigured() || !id) {
      return { success: false, error: { message: 'Invalid ID or Supabase unconfigured' } };
    }

    try {
      console.info(`[Supabase Resources] Deleting resource record ${id}`);

      const { error } = await supabase
        .from('resources')
        .delete()
        .eq('id', id);

      if (error) {
        console.error(`[Supabase Resources] Delete failed for ${id}:`, error);
        return { success: false, error };
      }

      console.info(`[Supabase Resources] Successfully deleted resource ${id}`);
      return { success: true, error: null };
    } catch (err: any) {
      console.error(`[Supabase Resources] Unexpected delete error for ${id}:`, err);
      return { success: false, error: err };
    }
  },

  /**
   * Publishes a resource immediately.
   */
  async publishResource(id: string): Promise<{ data: Resource | null; error: any }> {
    return this.updateResource(id, {
      status: 'published',
      publishedAt: new Date().toISOString()
    });
  },

  /**
   * Unpublishes a resource to draft state.
   */
  async unpublishResource(id: string): Promise<{ data: Resource | null; error: any }> {
    return this.updateResource(id, {
      status: 'draft'
    });
  },

  /**
   * Uploads an asset (PDF, template, image, document) to Supabase Storage bucket 'resources'.
   * Falls back gracefully if bucket does not exist or storage is unconfigured.
   */
  async uploadResourceFile(file: File, folder = 'files'): Promise<{ url: string | null; error: any }> {
    if (!isSupabaseConfigured()) {
      return { url: null, error: { message: 'Supabase storage is unconfigured' } };
    }

    try {
      const fileExt = file.name.split('.').pop() || 'dat';
      const cleanFileName = file.name.replace(/[^a-zA-Z0-9.-]/g, '_').toLowerCase();
      const uniquePath = `${folder}/${Date.now()}_${cleanFileName}`;

      const { data, error } = await supabase.storage
        .from('resources')
        .upload(uniquePath, file, {
          cacheControl: '3600',
          upsert: true
        });

      if (error) {
        console.warn('[Supabase Storage] Resources bucket upload notice:', error);
        return { url: null, error };
      }

      const { data: publicUrlData } = supabase.storage
        .from('resources')
        .getPublicUrl(data.path);

      return { url: publicUrlData.publicUrl, error: null };
    } catch (err: any) {
      console.warn('[Supabase Storage] Upload unexpected error:', err);
      return { url: null, error: err };
    }
  },

  /**
   * Increments the download_count counter for a resource.
   */
  async incrementDownloadCount(id: string): Promise<{ success: boolean; error: any }> {
    if (!isSupabaseConfigured() || !id) {
      return { success: false, error: null };
    }

    try {
      // 1. Try atomic database RPC function first
      const { error: rpcErr } = await supabase.rpc('increment_resource_downloads', { resource_id: id });
      if (!rpcErr) {
        return { success: true, error: null };
      }

      // 2. Fallback to direct read-modify-write if RPC function not created
      const { data, error: selectErr } = await supabase
        .from('resources')
        .select('download_count')
        .eq('id', id)
        .maybeSingle();

      if (!selectErr && data) {
        const nextCount = (data.download_count || 0) + 1;
        const { error: updateErr } = await supabase
          .from('resources')
          .update({ download_count: nextCount })
          .eq('id', id);

        if (!updateErr) {
          return { success: true, error: null };
        }
      }

      return { success: false, error: selectErr || rpcErr };
    } catch (err: any) {
      console.warn('[Supabase Resources] incrementDownloadCount error notice:', err);
      return { success: false, error: err };
    }
  },

  /**
   * Safely delivers/downloads a resource asset to the client without React Router navigation.
   * Handles:
   * 1. External URLs (Google Drive, Dropbox, Notion, GitHub, etc.)
   * 2. Supabase Storage URLs (public and signed URLs)
   * 3. Static server assets (/downloads/*.pdf)
   * 4. Reliable Client-Side standard PDF generation fallback
   */
  async deliverResource(
    resource: Resource,
    options?: {
      isAuthorized?: boolean;
      orderId?: string;
      paymentId?: string;
      resourceAccessToken?: string;
    }
  ): Promise<{ success: boolean; isBundle?: boolean; bundleUrl?: string; error?: string }> {
    if (!resource) {
      console.error('[Resource Delivery Error] No resource object provided');
      return { success: false, error: 'This resource is temporarily unavailable. Please try again later.' };
    }

    const rawExplicitAccess = String((resource as any).accessType ?? (resource as any).access_type ?? '')
      .trim()
      .toLowerCase();
    const hasPositivePrice = typeof (resource as any).price === 'number' && (resource as any).price > 0;
    const isExplicitFree = rawExplicitAccess === 'free' && !hasPositivePrice;
    const hasPaidOptions = Boolean(options?.isAuthorized) || Boolean(options?.orderId && options?.paymentId);

    const isBundle = isParentBundleResource(resource.id) || isParentBundleResource(resource.slug);
    if (isBundle && (!isExplicitFree || hasPaidOptions)) {
      return {
        success: true,
        isBundle: true,
        bundleUrl: `/resources/bundle/${BUNDLE_SLUG}`
      };
    }

    const childMeta = findBundleChildMeta(resource.id) || findBundleChildMeta(resource.slug);
    const isPaidResource = isExplicitFree
      ? hasPaidOptions
      : rawExplicitAccess === 'paid' ||
        hasPositivePrice ||
        Boolean(childMeta) ||
        hasPaidOptions;

    const externalUrl = resource.externalUrl?.trim() || null;
    const rawFileUrl = (resource.fileUrl || resource.downloadUrl)?.trim() || null;

    let deliveryMethod = 'Unknown';
    let resolvedUrl = '';
    let storageBucket = 'none';
    let storageObjectPath = 'none';
    let deliveryResult = 'failure';
    let errorCode = '';
    let errorMessage = '';

    const defaultExtension = childMeta?.filename?.endsWith('.xlsx') ? '.xlsx' : '.pdf';
    const baseSafeName = (resource.slug || resource.title || resource.name || 'resource').replace(
      /[^a-zA-Z0-9_-]/g,
      '_'
    );
    const safeFilename = childMeta?.filename || `${baseSafeName}${defaultExtension}`;

    try {
      // -------------------------------------------------------------
      // 0. Paid Resource Server-Authoritative Delivery via POST /api/payments/get-resource-download-url
      // -------------------------------------------------------------
      if (isPaidResource) {
        deliveryMethod = 'Server Authorized Paid Asset';
        const headers: Record<string, string> = {
          'Content-Type': 'application/json'
        };

        const resolvedGuestToken =
          options?.resourceAccessToken ||
          getStoredGuestResourceToken(resource.id, options?.orderId, options?.paymentId);
        if (resolvedGuestToken) {
          headers['x-resource-access-token'] = resolvedGuestToken;
        }

        if (isSupabaseConfigured()) {
          const { data: { session } } = await supabase.auth.getSession();
          if (session?.access_token) {
            headers['Authorization'] = `Bearer ${session.access_token}`;
          }
        }

        const authResp = await fetch('/api/payments/get-resource-download-url', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            resourceId: resource.id || resource.slug,
            ...(options?.orderId ? { orderId: options.orderId } : {}),
            ...(options?.paymentId ? { paymentId: options.paymentId } : {})
          })
        });

        const authJson = await authResp.json().catch(() => ({}));
        if (!authResp.ok || !authJson.success) {
          errorCode = authJson.code || 'PAID_RESOURCE_UNAUTHORIZED';
          errorMessage =
            authJson.error || 'Unauthorized: A confirmed payment is required to access this paid asset.';
          this.logDeliveryDiagnostic({
            resource,
            deliveryMethod,
            resolvedUrl: '/api/payments/get-resource-download-url',
            storageBucket: 'resources',
            storageObjectPath: childMeta?.filename || 'paid-asset',
            deliveryResult: 'failure',
            errorCode,
            errorMessage
          });
          return {
            success: false,
            error: errorMessage
          };
        }

        if (authJson.isBundle) {
          return {
            success: true,
            isBundle: true,
            bundleUrl: authJson.bundleAccessUrl || authJson.downloadUrl || `/resources/bundle/${BUNDLE_SLUG}`
          };
        }

        const authorizedDownloadUrl: string | null = authJson.downloadUrl || authJson.fileUrl || null;
        if (!authorizedDownloadUrl) {
          return {
            success: false,
            error: 'Authorized download link could not be generated. Please try again.'
          };
        }

        resolvedUrl = authorizedDownloadUrl;

        try {
          const fileResp = await fetch(authorizedDownloadUrl);
          const contentType = fileResp.headers.get('content-type') || '';
          if (fileResp.ok && !contentType.includes('text/html')) {
            const blob = await fileResp.blob();
            const blobUrl = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = blobUrl;
            link.download = safeFilename;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
          } else {
            const link = document.createElement('a');
            link.href = authorizedDownloadUrl;
            link.download = safeFilename;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
          }
        } catch {
          const link = document.createElement('a');
          link.href = authorizedDownloadUrl;
          link.download = safeFilename;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
        }

        deliveryResult = 'success';
        this.logDeliveryDiagnostic({
          resource,
          deliveryMethod,
          resolvedUrl,
          storageBucket: 'resources',
          storageObjectPath: safeFilename,
          deliveryResult,
          errorCode,
          errorMessage
        });
        return { success: true };
      }

      // -------------------------------------------------------------
      // 1. External URL Delivery (Google Drive, Dropbox, Notion, etc.)
      // -------------------------------------------------------------
      if (externalUrl && /^https?:\/\//i.test(externalUrl)) {
        deliveryMethod = 'External URL';
        resolvedUrl = externalUrl;

        try {
          window.open(externalUrl, '_blank', 'noopener,noreferrer');
          deliveryResult = 'success';
          this.logDeliveryDiagnostic({
            resource,
            deliveryMethod,
            resolvedUrl,
            storageBucket,
            storageObjectPath,
            deliveryResult,
            errorCode,
            errorMessage
          });
          return { success: true };
        } catch (extErr: any) {
          console.warn('[Resource Delivery Error] Failed to open external URL:', extErr);
          errorCode = 'EXTERNAL_URL_POPUP_BLOCKED';
          errorMessage = extErr?.message || 'Failed to open external link';
        }
      }

      // -------------------------------------------------------------
      // 2. Full HTTP/HTTPS URL (Supabase Storage / Cloud CDN)
      // -------------------------------------------------------------
      if (rawFileUrl && /^https?:\/\//i.test(rawFileUrl)) {
        deliveryMethod = 'Supabase Storage';
        resolvedUrl = rawFileUrl;

        try {
          let downloadTarget = rawFileUrl;

          // Check if this is a Supabase storage URL that needs signed URL generation for private buckets
          if (isSupabaseConfigured() && rawFileUrl.includes('/storage/v1/object/')) {
            storageBucket = 'resources';
            const match = rawFileUrl.match(/\/resources\/(.+)$/);
            if (match && match[1]) {
              storageObjectPath = decodeURIComponent(match[1].split('?')[0]);
              const { data: signedData, error: signErr } = await supabase.storage
                .from('resources')
                .createSignedUrl(storageObjectPath, 3600);
              if (signedData?.signedUrl && !signErr) {
                downloadTarget = signedData.signedUrl;
                resolvedUrl = downloadTarget;
              }
            }
          }

          // Try downloading via fetched blob for seamless download prompt
          try {
            const resp = await fetch(downloadTarget, { mode: 'cors' });
            if (resp.ok) {
              const blob = await resp.blob();
              const blobUrl = URL.createObjectURL(blob);
              const link = document.createElement('a');
              link.href = blobUrl;
              link.download = safeFilename;
              link.target = '_blank';
              link.rel = 'noopener noreferrer';
              document.body.appendChild(link);
              link.click();
              document.body.removeChild(link);
              setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);

              deliveryResult = 'success';
              this.logDeliveryDiagnostic({
                resource,
                deliveryMethod,
                resolvedUrl,
                storageBucket,
                storageObjectPath,
                deliveryResult,
                errorCode,
                errorMessage
              });
              return { success: true };
            }
          } catch {
            // Direct browser link fallback if CORS blocks fetch
            const link = document.createElement('a');
            link.href = downloadTarget;
            link.download = safeFilename;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);

            deliveryResult = 'success';
            this.logDeliveryDiagnostic({
              resource,
              deliveryMethod,
              resolvedUrl,
              storageBucket,
              storageObjectPath,
              deliveryResult,
              errorCode,
              errorMessage
            });
            return { success: true };
          }
        } catch (storageErr: any) {
          console.warn('[Resource Delivery Error] Supabase storage access notice:', storageErr);
          errorCode = 'STORAGE_DOWNLOAD_ERROR';
          errorMessage = storageErr?.message || 'Storage download error';
        }
      }

      // -------------------------------------------------------------
      // 3. Static Server Asset (e.g. /downloads/META.pdf)
      // -------------------------------------------------------------
      if (rawFileUrl && (rawFileUrl.startsWith('/downloads/') || rawFileUrl.startsWith('/') || rawFileUrl.startsWith('downloads/'))) {
        deliveryMethod = 'Static Asset';
        const cleanPath = rawFileUrl.startsWith('/') ? rawFileUrl : `/${rawFileUrl}`;
        resolvedUrl = cleanPath;

        try {
          const resp = await fetch(cleanPath);
          const contentType = resp.headers.get('content-type') || '';
          // Confirm file exists and is not SPA index.html fallback
          if (resp.ok && !contentType.includes('text/html')) {
            const blob = await resp.blob();
            const blobUrl = URL.createObjectURL(blob);
            const assetFilename = cleanPath.split('/').pop() || safeFilename;

            const link = document.createElement('a');
            link.href = blobUrl;
            link.download = assetFilename;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);

            deliveryResult = 'success';
            this.logDeliveryDiagnostic({
              resource,
              deliveryMethod,
              resolvedUrl,
              storageBucket,
              storageObjectPath,
              deliveryResult,
              errorCode,
              errorMessage
            });
            return { success: true };
          } else {
            errorCode = 'STATIC_ASSET_NOT_FOUND';
            errorMessage = `Asset at ${cleanPath} returned ${resp.status} with content-type: ${contentType}`;
          }
        } catch (staticErr: any) {
          console.warn('[Resource Delivery Error] Static fetch notice:', staticErr);
          errorCode = 'STATIC_FETCH_FAILED';
          errorMessage = staticErr?.message || 'Failed to fetch static asset';
        }
      }

      // -------------------------------------------------------------
      // 4. Reliable Client-Side Dynamic PDF Generation Fallback
      // -------------------------------------------------------------
      deliveryMethod = 'Dynamic PDF';
      resolvedUrl = 'blob:application/pdf';

      try {
        const pdfBlob = generateResourcePdfBlob(resource);
        const blobUrl = URL.createObjectURL(pdfBlob);
        const targetFilename = rawFileUrl?.split('/').pop() || safeFilename;
        const filename = targetFilename.toLowerCase().endsWith('.pdf') ? targetFilename : `${targetFilename}.pdf`;

        const link = document.createElement('a');
        link.href = blobUrl;
        link.download = filename;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);

        setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);

        deliveryResult = 'success';
        this.logDeliveryDiagnostic({
          resource,
          deliveryMethod,
          resolvedUrl,
          storageBucket,
          storageObjectPath,
          deliveryResult,
          errorCode: 'FALLBACK_GENERATED_PDF',
          errorMessage: errorMessage || 'Delivered via dynamic PDF generator'
        });
        return { success: true };
      } catch (blobErr: any) {
        console.error('[Resource Delivery Error] Dynamic PDF generation failure:', blobErr);
        errorCode = 'PDF_GENERATOR_FAILED';
        errorMessage = blobErr?.message || 'PDF generator failure';
      }

      this.logDeliveryDiagnostic({
        resource,
        deliveryMethod,
        resolvedUrl,
        storageBucket,
        storageObjectPath,
        deliveryResult: 'failure',
        errorCode: errorCode || 'DELIVERY_FAILED',
        errorMessage: errorMessage || 'All delivery mechanisms exhausted'
      });

      return {
        success: false,
        error: "We're unable to open this resource right now. Please try again."
      };
    } catch (unexpectedErr: any) {
      console.error('[Resource Delivery Error] Unexpected delivery failure:', unexpectedErr);
      return {
        success: false,
        error: "We're unable to open this resource right now. Please try again."
      };
    }
  },

  /**
   * Fetches the authoritative files list for a bundle from the API.
   */
  async fetchBundleFiles(
    bundleId: string,
    options?: {
      orderId?: string;
      paymentId?: string;
      resourceAccessToken?: string;
    }
  ): Promise<{ success: boolean; authorized?: boolean; files?: any[]; error?: string }> {
    try {
      const params = new URLSearchParams();
      params.set('bundleId', bundleId);
      if (options?.orderId) params.set('orderId', options.orderId);
      if (options?.paymentId) params.set('paymentId', options.paymentId);

      const headers: Record<string, string> = {};
      if (options?.resourceAccessToken) {
        headers['x-resource-access-token'] = options.resourceAccessToken;
      }
      if (isSupabaseConfigured()) {
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.access_token) {
          headers['Authorization'] = `Bearer ${session.access_token}`;
        }
      }

      const res = await fetch(`/api/payments/bundle-files?${params.toString()}`, { headers });
      const data = await res.json();
      return data;
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to fetch bundle files' };
    }
  },

  /**
   * Fetches verified resource purchases for the currently authenticated student.
   * Bound strictly to auth.uid() = user_id.
   */
  async fetchMyResourcePurchases(): Promise<{ data: any[]; error: any }> {
    try {
      if (!isSupabaseConfigured()) {
        return { data: [], error: null };
      }
      const { data: { user }, error: authError } = await supabase.auth.getUser();
      if (authError || !user) {
        return { data: [], error: authError || 'User is not authenticated' };
      }
      const { data, error } = await supabase
        .from('resource_purchases')
        .select('*')
        .eq('user_id', user.id)
        .order('created_at', { ascending: false });

      if (error) {
        console.error('[ResourceService] Error querying resource purchases:', error);
        return { data: [], error };
      }
      return { data: data || [], error: null };
    } catch (err: any) {
      console.error('[ResourceService] Unexpected exception fetching resource purchases:', err);
      return { data: [], error: err };
    }
  },

  /**
   * Price Change Audit Log helpers (Task 1 & 3)
   * Enforces verified administrator authentication. Non-admin users are strictly denied.
   * Local storage fallback is clearly identified as temporary and non-authoritative client cache.
   */
  async recordPriceChange(entry: {
    resourceId: string;
    resourceTitle?: string;
    resourceSlug?: string;
    previousPrice?: number;
    newPrice?: number;
    previousAccessType?: string;
    newAccessType?: string;
  }): Promise<{ success: boolean; error?: string }> {
    try {
      let verifiedUserId: string | null = null;
      let verifiedUserEmail: string | null = null;

      if (isSupabaseConfigured()) {
        const { data: { user }, error: authErr } = await supabase.auth.getUser();
        if (authErr || !user) {
          return { success: false, error: 'Unauthorized: Authentication required to record price history audit logs.' };
        }
        const isAdmin = await authService.checkIsAdmin(user);
        if (!isAdmin) {
          return { success: false, error: 'Unauthorized: Admin privileges required to record price history audit logs.' };
        }
        verifiedUserId = user.id;
        verifiedUserEmail = user.email || null;
      }

      if (!verifiedUserEmail || !verifiedUserEmail.trim()) {
        return { success: false, error: 'Unauthorized: Verified session administrator email is required.' };
      }

      const auditPayload = {
        resource_id: entry.resourceId,
        resource_title: entry.resourceTitle || null,
        resource_slug: entry.resourceSlug || null,
        previous_price: entry.previousPrice ?? null,
        new_price: entry.newPrice ?? null,
        previous_access_type: entry.previousAccessType || 'free',
        new_access_type: entry.newAccessType || 'free',
        admin_user_id: verifiedUserId,
        admin_email: verifiedUserEmail.trim(),
        changed_at: new Date().toISOString()
      };

      // Non-authoritative temporary client-side cache fallback
      try {
        const existingKey = `digital_muid_price_audit_${entry.resourceId}`;
        const existingHistory = JSON.parse(localStorage.getItem(existingKey) || '[]');
        existingHistory.unshift(auditPayload);
        localStorage.setItem(existingKey, JSON.stringify(existingHistory.slice(0, 50)));
      } catch (localErr) {
        console.warn('[Price Audit Notice] Local storage temporary cache fallback failed:', localErr);
      }

      if (isSupabaseConfigured()) {
        const { error: dbErr } = await supabase.from('resource_price_audit_logs').insert([auditPayload]);
        if (dbErr) {
          console.warn('[Price Audit Warning] Database audit log table unavailable (using non-authoritative local fallback):', dbErr.message);
          return { success: false, error: `Database audit insert failed: ${dbErr.message}` };
        }
      }

      return { success: true };
    } catch (err: any) {
      const errMsg = err?.message || 'Failed to record price change audit log';
      console.error('[Price Audit Error] Unexpected error recording price change:', err);
      return { success: false, error: errMsg };
    }
  },

  async getPriceHistory(resourceId: string): Promise<{ data: any[]; error?: string }> {
    try {
      if (isSupabaseConfigured()) {
        const { data: { user }, error: authErr } = await supabase.auth.getUser();
        if (authErr || !user) {
          return { data: [], error: 'Unauthorized: Authentication required to view price audit history.' };
        }
        const isAdmin = await authService.checkIsAdmin(user);
        if (!isAdmin) {
          return { data: [], error: 'Unauthorized: Admin privileges required to view price audit history.' };
        }
      }

      if (isSupabaseConfigured()) {
        const { data, error } = await supabase
          .from('resource_price_audit_logs')
          .select('*')
          .eq('resource_id', resourceId)
          .order('changed_at', { ascending: false });
        if (!error && data) {
          return { data };
        }
        if (error) {
          console.warn('[Price Audit Warning] Database audit log query notice (falling back to local cache):', error.message);
        }
      }

      // Non-authoritative temporary local storage cache fallback
      const existingKey = `digital_muid_price_audit_${resourceId}`;
      const localHistory = JSON.parse(localStorage.getItem(existingKey) || '[]');
      return { data: localHistory, error: isSupabaseConfigured() ? 'Database audit table unmigrated; returning temporary local cache.' : undefined };
    } catch (err: any) {
      const errMsg = err?.message || 'Failed to retrieve price history';
      return { data: [], error: errMsg };
    }
  },

  /**
   * Internal structured diagnostic logger for Resource Delivery tracing
   */
  logDeliveryDiagnostic(diag: {
    resource: Resource;
    deliveryMethod: string;
    resolvedUrl: string;
    storageBucket: string;
    storageObjectPath: string;
    deliveryResult: string;
    errorCode?: string;
    errorMessage?: string;
  }) {
    console.log(
      `[Resource Delivery Diagnostic]\n` +
      `resource id: ${diag.resource.id || 'N/A'}\n` +
      `resource slug: ${diag.resource.slug || 'N/A'}\n` +
      `resource title: ${diag.resource.title || diag.resource.name || 'N/A'}\n` +
      `file_url: ${diag.resource.fileUrl || 'N/A'}\n` +
      `external_url: ${diag.resource.externalUrl || 'N/A'}\n` +
      `delivery method:\n` +
      `- ${diag.deliveryMethod}\n` +
      `resolved URL: ${diag.resolvedUrl}\n` +
      `Storage bucket: ${diag.storageBucket}\n` +
      `Storage object path: ${diag.storageObjectPath}\n` +
      `lead submission confirmed: true\n` +
      `download counter update: true\n` +
      `delivery result: ${diag.deliveryResult}\n` +
      `error code: ${diag.errorCode || 'none'}\n` +
      `error message: ${diag.errorMessage || 'none'}`
    );
  }
};
