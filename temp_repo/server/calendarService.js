/**
 * DigitalMuid ICS Calendar Invite Generator Service
 *
 * Reconciles the authoritative consultation booking contract:
 * - Converts bookingDate (YYYY-MM-DD) and bookingTime (HH:MM or hh:mm AM/PM IST)
 *   in Asia/Kolkata (UTC+05:30) into exact UTC DTSTART and DTEND timestamps.
 * - Uses bookingCode as a stable VEVENT UID.
 * - Requires a real customerEmail / attendeeEmail (never defaults to client@example.com).
 * - Fails safely (throws explicit error) if date/time or email is missing or invalid;
 *   never falls back to Date.now() + 86400000.
 * - Never includes "PENDING_CALENDAR_PROVISIONING" in DESCRIPTION or LOCATION.
 */

export function isValidProvisionedMeetUrl(url) {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/pending/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (parsed.hostname.toLowerCase() !== "meet.google.com") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port) return false;
    if (parsed.search || parsed.hash) return false;
    return /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Parses an Asia/Kolkata (UTC+05:30) bookingDate ("YYYY-MM-DD") and bookingTime
 * ("HH:MM", "HH:MM:SS", or "hh:mm AM/PM [IST]") into an exact UTC Date.
 */
export function parseIstBookingDateTimeToUtc(bookingDate, bookingTime) {
  const dateStr = String(bookingDate || "").trim();
  const dateMatch = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!dateMatch) {
    throw new Error(`Invalid or missing bookingDate "${bookingDate}". Expected YYYY-MM-DD.`);
  }

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new Error(`Out-of-range bookingDate "${bookingDate}".`);
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar bookingDate "${bookingDate}".`);
  }

  const rawTime = String(bookingTime || "")
    .replace(/\bIST\b/i, "")
    .trim();
  const timeMatch = rawTime.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AaPp][Mm]))?$/);
  if (!timeMatch) {
    throw new Error(`Invalid or missing bookingTime "${bookingTime}".`);
  }

  let hours = Number(timeMatch[1]);
  const minutes = Number(timeMatch[2]);
  const meridiem = timeMatch[4] ? timeMatch[4].toUpperCase() : null;

  if (minutes < 0 || minutes > 59) {
    throw new Error(`Invalid minutes in bookingTime "${bookingTime}".`);
  }

  if (meridiem) {
    if (hours < 1 || hours > 12) {
      throw new Error(`Invalid 12-hour value in bookingTime "${bookingTime}".`);
    }
    if (meridiem === "PM" && hours !== 12) hours += 12;
    if (meridiem === "AM" && hours === 12) hours = 0;
  } else if (hours < 0 || hours > 23) {
    throw new Error(`Invalid 24-hour value in bookingTime "${bookingTime}".`);
  }

  // Asia/Kolkata is UTC+05:30 => subtract 5 hours 30 minutes to obtain exact UTC
  const utcMillis = Date.UTC(year, month - 1, day, hours - 5, minutes - 30, 0, 0);
  const startDate = new Date(utcMillis);
  if (Number.isNaN(startDate.getTime())) {
    throw new Error(`Unable to compute UTC timestamp for "${bookingDate} ${bookingTime}".`);
  }

  return { startDate, hours24: hours, minutes };
}

function escapeIcsText(val) {
  return String(val || "")
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

export function generateConsultationIcsBuffer({
  bookingCode,
  bookingDate,
  bookingTime,
  durationMinutes = 30,
  customerName,
  customerEmail,
  meetUrl,
  primaryChallenge,
  summary,
  description,
  startIso,
  organizerEmail,
  attendeeEmail,
  sequence = 0
} = {}) {
  let startDate = null;

  if (bookingDate && bookingTime) {
    startDate = parseIstBookingDateTimeToUtc(bookingDate, bookingTime).startDate;
  } else if (startIso) {
    const parsedIso = new Date(startIso);
    if (Number.isNaN(parsedIso.getTime())) {
      throw new Error(`Invalid startIso "${startIso}" provided to generateConsultationIcsBuffer.`);
    }
    startDate = parsedIso;
  } else {
    throw new Error(
      "Missing booking schedule: bookingDate and bookingTime (or startIso) are required to generate .ics calendar invite."
    );
  }

  const parsedDuration = Number(durationMinutes);
  const effectiveDurationMinutes =
    Number.isFinite(parsedDuration) && parsedDuration > 0 ? Math.round(parsedDuration) : 30;
  const endDate = new Date(startDate.getTime() + effectiveDurationMinutes * 60000);

  const resolvedAttendeeEmail = String(customerEmail || attendeeEmail || "").trim();
  if (
    !resolvedAttendeeEmail ||
    !resolvedAttendeeEmail.includes("@") ||
    resolvedAttendeeEmail.toLowerCase() === "client@example.com"
  ) {
    throw new Error(
      "Valid customerEmail/attendeeEmail is required to generate .ics calendar invite."
    );
  }

  const resolvedAttendeeName = String(customerName || resolvedAttendeeEmail).trim().replace(/[;:]/g, "");
  const resolvedOrganizerEmail = String(organizerEmail || "support@digitalmuid.in").trim();
  const cleanBookingCode = String(bookingCode || "").trim();
  const uidToken = cleanBookingCode
    ? cleanBookingCode.replace(/[^a-zA-Z0-9_-]/g, "-")
    : `evt-${startDate.getTime()}`;

  const parsedSeq = Number(sequence);
  const effectiveSequence =
    Number.isInteger(parsedSeq) && parsedSeq >= 0 ? parsedSeq : 0;

  const hasValidMeetUrl = isValidProvisionedMeetUrl(meetUrl);
  const cleanMeetUrl = hasValidMeetUrl ? String(meetUrl).trim() : null;

  const locationValue = cleanMeetUrl
    ? `Google Meet (${cleanMeetUrl})`
    : "Google Meet (Link will be sent prior to session)";

  let descriptionText = "";
  if (description && !/pending_calendar_provisioning/i.test(String(description))) {
    descriptionText = String(description).trim();
  } else {
    const lines = [
      "1-on-1 Strategy & Implementation Consultation with DigitalMuid.",
      cleanBookingCode ? `Booking Reference: ${cleanBookingCode}` : null,
      primaryChallenge ? `Primary Focus: ${String(primaryChallenge).trim()}` : null,
      cleanMeetUrl
        ? `Google Meet Link: ${cleanMeetUrl}`
        : "Google Meet Link: Will be sent via email prior to your scheduled session."
    ].filter(Boolean);
    descriptionText = lines.join("\n");
  }

  const formatDate = (d) => d.toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";

  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//DigitalMuid//Consultation Booking//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    `UID:consultation-${uidToken}@digitalmuid.com`,
    `SEQUENCE:${effectiveSequence}`,
    `DTSTAMP:${formatDate(new Date())}`,
    `DTSTART:${formatDate(startDate)}`,
    `DTEND:${formatDate(endDate)}`,
    `SUMMARY:${escapeIcsText(summary || (cleanBookingCode ? `DigitalMuid Growth Consultation [${cleanBookingCode}]` : "DigitalMuid Growth Consultation Session"))}`,
    `DESCRIPTION:${escapeIcsText(descriptionText)}`,
    `LOCATION:${escapeIcsText(locationValue)}`,
    `ORGANIZER:mailto:${resolvedOrganizerEmail}`,
    `ATTENDEE;CN=${resolvedAttendeeName};RSVP=TRUE:mailto:${resolvedAttendeeEmail}`,
    "STATUS:CONFIRMED",
    "END:VEVENT",
    "END:VCALENDAR"
  ].join("\r\n");

  return Buffer.from(ics, "utf-8");
}
