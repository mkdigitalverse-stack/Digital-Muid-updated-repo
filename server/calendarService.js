/**
 * DigitalMuid ICS Calendar Invite Generator Service
 */
export function generateConsultationIcsBuffer({ summary, description, startIso, durationMinutes = 45, organizerEmail, attendeeEmail }) {
  const startDate = startIso ? new Date(startIso) : new Date(Date.now() + 86400000);
  const endDate = new Date(startDate.getTime() + durationMinutes * 60000);

  const formatDate = (d) => d.toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";

  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//DigitalMuid//Consultation Booking//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    `UID:consultation-${Date.now()}@digitalmuid.com`,
    `DTSTAMP:${formatDate(new Date())}`,
    `DTSTART:${formatDate(startDate)}`,
    `DTEND:${formatDate(endDate)}`,
    `SUMMARY:${summary || "DigitalMuid Growth Consultation Session"}`,
    `DESCRIPTION:${description || "1-on-1 Strategy & Implementation Consultation with DigitalMuid expert."}`,
    `ORGANIZER:mailto:${organizerEmail || "support@digitalmuid.com"}`,
    `ATTENDEE;CN=${attendeeEmail || "Client"};RSVP=TRUE:mailto:${attendeeEmail || "client@example.com"}`,
    "STATUS:CONFIRMED",
    "END:VEVENT",
    "END:VCALENDAR"
  ].join("\r\n");

  return Buffer.from(ics, "utf-8");
}
