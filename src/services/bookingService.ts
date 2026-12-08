import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { Booking } from '../types';

/**
 * Validates whether a consultation meeting URL is a genuine, provisioned Google Meet room URL.
 * Rejects empty strings, internal whitespace, "PENDING_CALENDAR_PROVISIONING" (or any "PENDING" sentinel),
 * non-HTTPS URLs, non-Google-Meet hosts, credentials, explicit ports, query strings, fragments,
 * bare "/new" links, and arbitrary non-room paths.
 */
export const isValidProvisionedMeetUrl = (url?: string | null): boolean => {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/pending/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname.toLowerCase() !== 'meet.google.com') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port) return false;
    if (parsed.search || parsed.hash) return false;
    return /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(parsed.pathname);
  } catch {
    return false;
  }
};

/**
 * Validates a strict YYYY-MM-DD calendar date string.
 */
export const isValidBookingDateString = (dateStr?: string | null): boolean => {
  if (!dateStr || typeof dateStr !== 'string') return false;
  const trimmed = dateStr.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
};

/**
 * Resolves the canonical meeting link from a booking row supporting both `meeting_link` (written by
 * public.fulfill_consultation_payment) and legacy `meet_url` / `meetUrl` / `meetingLink`.
 * Prefers a valid provisioned Google Meet URL if either field has been provisioned.
 */
export const resolveCanonicalMeetingLink = (row: any): string => {
  if (!row || typeof row !== 'object') return '';
  const candidates = [
    row.meeting_link,
    row.meet_url,
    row.meetUrl,
    row.meetingLink
  ]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean);

  const provisioned = candidates.find((c) => isValidProvisionedMeetUrl(c));
  if (provisioned) return provisioned;
  return candidates[0] || '';
};

/**
 * Transforms a Supabase database row into an application Booking object.
 */
export const mapDbRowToBooking = (row: any): Booking => {
  const rawDate = row.booking_date || row.date || '';
  const formattedDate = typeof rawDate === 'string' && rawDate.includes('T')
    ? rawDate.split('T')[0]
    : String(rawDate || '');
  const resolvedMeetUrl = resolveCanonicalMeetingLink(row);

  return {
    id: String(row.id || `bk-${Date.now()}`),
    bookingCode: String(row.booking_code || row.bookingCode || ''),
    customerName: String(row.customer_name || row.customerName || ''),
    customerEmail: String(row.customer_email || row.customerEmail || ''),
    customerPhone: String(row.customer_phone || row.customerPhone || ''),
    businessName: String(row.business_name || row.businessName || ''),
    primaryChallenge: String(row.primary_challenge || row.primaryChallenge || ''),
    desiredOutcome: String(row.desired_outcome || row.desiredOutcome || ''),
    website: row.website ? String(row.website) : undefined,
    linkedin: row.linkedin ? String(row.linkedin) : undefined,
    instagram: row.instagram ? String(row.instagram) : undefined,
    date: formattedDate,
    time: String(row.booking_time || row.time || ''),
    durationMinutes: Number(row.duration_minutes ?? row.durationMinutes ?? 30),
    baseAmount: Number(row.base_amount ?? row.baseAmount ?? 499),
    gstRate: Number(row.gst_rate ?? row.gstRate ?? 0.18),
    gstAmount: Number(row.gst_amount ?? row.gstAmount ?? 89.82),
    totalAmount: Number(row.total_amount ?? row.totalAmount ?? 588.82),
    currency: String(row.currency || 'INR'),
    paymentId: String(row.payment_id || row.paymentId || ''),
    razorpayOrderId: String(row.razorpay_order_id || row.razorpayOrderId || ''),
    paymentStatus: (row.payment_status || row.paymentStatus || 'paid') as any,
    calendarEventId: String(row.calendar_event_id || row.calendarEventId || ''),
    meetUrl: resolvedMeetUrl,
    status: (row.status || 'confirmed') as any,
    userId: row.user_id ? String(row.user_id) : (row.userId ? String(row.userId) : undefined),
    createdAt: String(row.created_at || row.createdAt || new Date().toISOString()),
    notes: row.notes ? String(row.notes) : undefined
  };
};

/**
 * Transforms an application Booking object into a Supabase database payload.
 */
export const mapBookingToDbPayload = (b: Booking): Record<string, any> => {
  return {
    id: b.id,
    booking_code: b.bookingCode,
    customer_name: b.customerName,
    customer_email: b.customerEmail,
    customer_phone: b.customerPhone,
    business_name: b.businessName,
    primary_challenge: b.primaryChallenge,
    desired_outcome: b.desiredOutcome,
    website: b.website || null,
    linkedin: b.linkedin || null,
    instagram: b.instagram || null,
    booking_date: b.date,
    booking_time: b.time,
    duration_minutes: b.durationMinutes,
    base_amount: b.baseAmount,
    gst_rate: b.gstRate,
    gst_amount: b.gstAmount,
    total_amount: b.totalAmount,
    currency: b.currency,
    payment_id: b.paymentId,
    razorpay_order_id: b.razorpayOrderId,
    payment_status: b.paymentStatus,
    calendar_event_id: b.calendarEventId,
    meet_url: b.meetUrl,
    meeting_link: b.meetUrl,
    status: b.status,
    user_id: b.userId || null,
    notes: b.notes || null,
    created_at: b.createdAt
  };
};

/**
 * Booking Service: Modular API for Consultation Bookings in Supabase
 */
export const bookingService = {
  /**
   * Fetches all bookings belonging to the currently authenticated student.
   * Scoped strictly to auth.uid() = user_id or customer_email matching authenticated user,
   * fully adhering to Supabase RLS and database indexes.
   */
  async fetchMyBookings(): Promise<{ data: Booking[]; error: any }> {
    if (!isSupabaseConfigured()) {
      return { data: [], error: null };
    }

    try {
      const { data: { user }, error: authError } = await supabase.auth.getUser();
      if (authError || !user) {
        return { data: [], error: authError || 'User is not authenticated' };
      }

      let query = supabase
        .from('bookings')
        .select('*');

      if (user.email) {
        query = query.or(`user_id.eq.${user.id},customer_email.eq.${user.email}`);
      } else {
        query = query.eq('user_id', user.id);
      }

      const { data, error } = await query
        .order('booking_date', { ascending: false })
        .order('booking_time', { ascending: false });

      if (error) {
        console.error('[Supabase Booking] Error fetching student bookings:', error);
        return { data: [], error };
      }

      const mapped = (data || []).map(mapDbRowToBooking);
      return { data: mapped, error: null };
    } catch (err) {
      console.error('[Supabase Booking] Unexpected student fetch exception:', err);
      return { data: [], error: err };
    }
  },

  /**
   * Fetches all bookings (for Admin view or availability synchronization)
   */
  async fetchBookings(): Promise<{ data: Booking[] | null; error: any }> {
    if (!isSupabaseConfigured()) {
      return { data: null, error: new Error('Supabase is not configured') };
    }

    try {
      const { data, error } = await supabase
        .from('bookings')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) {
        console.error('[Supabase Booking] Fetch error from public.bookings:', error);
        return { data: null, error };
      }

      const mapped = (data || []).map(mapDbRowToBooking);
      console.info(`[Supabase Booking] Successfully fetched ${mapped.length} booking(s) from public.bookings`);
      return { data: mapped, error: null };
    } catch (err) {
      console.error('[Supabase Booking] Unexpected fetch exception:', err);
      return { data: null, error: err };
    }
  },

  /**
   * Fetches occupied time slots for a specific date via the narrowly scoped server-side
   * availability endpoint (`GET /api/payments/consultation-slot-availability`).
   * Never queries other customers' PII from public.bookings on the client, and fails closed
   * if the date is invalid or if the availability endpoint fails.
   */
  async fetchBookingsByDate(date: string): Promise<{ data: Booking[] | null; error: any }> {
    const cleanDate = typeof date === 'string' ? date.trim() : '';
    if (!isValidBookingDateString(cleanDate)) {
      const dateErr = new Error('Invalid booking date format. Expected valid YYYY-MM-DD.');
      (dateErr as any).code = 'INVALID_BOOKING_DATE';
      return { data: null, error: dateErr };
    }

    try {
      const response = await fetch(
        `/api/payments/consultation-slot-availability?date=${encodeURIComponent(cleanDate)}`,
        {
          method: 'GET',
          headers: { Accept: 'application/json' }
        }
      );

      const result = await response.json().catch(() => null);
      if (!response.ok || !result || result.success !== true || !Array.isArray(result.occupiedSlots)) {
        const err = new Error(
          result?.error || `Failed to verify consultation slot availability (HTTP ${response.status}).`
        );
        (err as any).code = result?.code || 'SLOT_AVAILABILITY_UNAVAILABLE';
        (err as any).status = response.status;
        return { data: null, error: err };
      }

      const occupiedStubs: Booking[] = result.occupiedSlots.map((slot: any, idx: number) => ({
        id: `slot-${cleanDate}-${idx}`,
        bookingCode: '',
        customerName: '',
        customerEmail: '',
        customerPhone: '',
        businessName: '',
        primaryChallenge: '',
        desiredOutcome: '',
        date: cleanDate,
        time: String(slot.time || ''),
        durationMinutes: Number(slot.durationMinutes) || 30,
        baseAmount: 0,
        gstRate: 0,
        gstAmount: 0,
        totalAmount: 0,
        currency: 'INR',
        paymentId: '',
        razorpayOrderId: '',
        paymentStatus: 'paid',
        calendarEventId: '',
        meetUrl: '',
        status: (slot.status === 'rescheduled' ? 'rescheduled' : 'confirmed') as any,
        createdAt: ''
      }));

      return { data: occupiedStubs, error: null };
    } catch (err) {
      return { data: null, error: err };
    }
  },

  /**
   * Client-side booking creation is permanently disabled (Stage 2.2 Fix 1).
   * Confirmed paid bookings can ONLY be created server-side via verified Razorpay
   * payment fulfillment (`POST /api/payments/verify-consultation-payment` or webhook).
   */
  async insertBooking(_booking: Booking): Promise<{ data: Booking | null; error: any }> {
    const disabledError = new Error(
      'Direct client-side booking creation is disabled. Bookings must be created via verified server-side payment fulfillment.'
    );
    (disabledError as any).code = 'CLIENT_BOOKING_CREATION_DISABLED';
    return { data: null, error: disabledError };
  },

  /**
   * Provisions or updates a Google Meet URL on a confirmed paid booking via the
   * admin-authenticated server endpoint (`POST /api/payments/admin/provision-booking-meeting-link`).
   */
  async provisionMeetingLink(
    bookingId: string,
    meetUrl: string
  ): Promise<{ data: Booking | null; emailDispatched?: boolean; emailSkipped?: boolean; error: any }> {
    if (!bookingId || !meetUrl) {
      return { data: null, error: new Error('Booking ID and Google Meet URL are required.') };
    }

    if (!isValidProvisionedMeetUrl(meetUrl)) {
      return {
        data: null,
        error: new Error('Please enter a valid HTTPS Google Meet room link (e.g. https://meet.google.com/abc-defg-hij).')
      };
    }

    if (!isSupabaseConfigured()) {
      return { data: null, error: new Error('Authentication service is not configured.') };
    }

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        return { data: null, error: new Error('Administrator authentication is required.') };
      }

      const response = await fetch('/api/payments/admin/provision-booking-meeting-link', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ bookingId, meetUrl: meetUrl.trim() })
      });

      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.success) {
        return {
          data: null,
          error: new Error(result.error || 'Failed to provision Google Meet link.')
        };
      }

      return {
        data: result.booking ? mapDbRowToBooking(result.booking) : null,
        emailDispatched: Boolean(result.emailDispatched),
        emailSkipped: Boolean(result.emailSkipped),
        error: null
      };
    } catch (err: any) {
      return { data: null, error: err };
    }
  },

  /**
   * Updates an existing booking (status, reschedule date/time, notes) via the
   * admin-authenticated server endpoint (`POST /api/payments/admin/update-booking`).
   */
  async updateBooking(
    id: string,
    updates: Partial<Booking>
  ): Promise<{ data: Booking | null; error: any }> {
    if (!isSupabaseConfigured()) {
      return { data: null, error: new Error('Supabase is not configured') };
    }

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        return { data: null, error: new Error('Administrator authentication is required to update bookings.') };
      }

      const response = await fetch('/api/payments/admin/update-booking', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({
          bookingId: id,
          action: 'update',
          updates: {
            status: updates.status,
            date: updates.date,
            time: updates.time,
            notes: updates.notes
          }
        })
      });

      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.success) {
        return { data: null, error: new Error(result.error || 'Failed to update booking on server.') };
      }

      return { data: result.booking ? mapDbRowToBooking(result.booking) : null, error: null };
    } catch (err) {
      return { data: null, error: err };
    }
  },

  /**
   * Deletes a booking via the admin-authenticated server endpoint (`POST /api/payments/admin/update-booking`).
   */
  async deleteBooking(id: string): Promise<{ success: boolean; error: any }> {
    if (!isSupabaseConfigured()) {
      return { success: false, error: new Error('Supabase is not configured') };
    }

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        return { success: false, error: new Error('Administrator authentication is required to delete bookings.') };
      }

      const response = await fetch('/api/payments/admin/update-booking', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({
          bookingId: id,
          action: 'delete'
        })
      });

      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.success) {
        return { success: false, error: new Error(result.error || 'Failed to delete booking on server.') };
      }
      return { success: true, error: null };
    } catch (err) {
      return { success: false, error: err };
    }
  }
};
