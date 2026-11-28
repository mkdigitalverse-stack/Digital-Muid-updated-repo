/**
 * Utility functions for Student ID and Invoice Number formatting in client UI
 */

export function formatStudentId(userId?: string | null, studentId?: string | null): string {
  if (studentId && typeof studentId === 'string' && studentId.trim()) {
    return studentId.trim();
  }
  if (!userId) {
    return 'DM-STU-000000';
  }
  const clean = String(userId).replace(/\D/g, '').slice(-6);
  if (clean.length > 0) {
    return `DM-STU-${clean.padStart(6, '0')}`;
  }
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = (hash << 5) - hash + userId.charCodeAt(i);
    hash |= 0;
  }
  const positiveHash = Math.abs(hash) % 1000000;
  return `DM-STU-${String(positiveHash).padStart(6, '0')}`;
}

export function formatInvoiceNumber(
  createdAt?: string | Date | null,
  paymentId?: string | null,
  invoiceNumber?: string | null
): string {
  if (invoiceNumber && typeof invoiceNumber === 'string' && invoiceNumber.trim()) {
    return invoiceNumber.trim();
  }
  const d = createdAt ? new Date(createdAt) : new Date();
  const year = isNaN(d.getTime()) ? new Date().getFullYear() : d.getFullYear();
  const month = isNaN(d.getTime()) ? new Date().getMonth() + 1 : d.getMonth() + 1;
  const fy = month >= 4 ? `${year}-${String(year + 1).slice(-2)}` : `${year - 1}-${String(year).slice(-2)}`;

  let numStr = '000001';
  if (paymentId) {
    const digits = String(paymentId).replace(/\D/g, '').slice(-6);
    if (digits.length > 0) {
      numStr = digits.padStart(6, '0');
    }
  }
  return `INV/${fy}/${numStr}`;
}
