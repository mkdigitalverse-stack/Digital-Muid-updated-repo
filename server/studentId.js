/**
 * Student ID, Invoice Number, and Financial Year utility formatting functions
 */

export function formatStudentId(id) {
  if (!id) return "DM-STU-000000";
  const numStr = String(id).replace(/\D/g, "").slice(-6).padStart(6, "0");
  return `DM-STU-${numStr}`;
}

export function formatEnrollmentId(id) {
  if (!id) return "DM-ENR-000000";
  const numStr = String(id).replace(/\D/g, "").slice(-6).padStart(6, "0");
  return `DM-ENR-${numStr}`;
}

export function formatInvoiceNumber(id, date = new Date()) {
  const fy = getIndianFinancialYear(date);
  const numStr = String(id || Math.floor(Math.random() * 900000 + 100000)).replace(/\D/g, "").slice(-6).padStart(6, "0");
  return `INV/${fy}/${numStr}`;
}

export function formatCreditNoteNumber(id, date = new Date()) {
  const fy = getIndianFinancialYear(date);
  const numStr = String(id || Math.floor(Math.random() * 900000 + 100000)).replace(/\D/g, "").slice(-6).padStart(6, "0");
  return `CN/${fy}/${numStr}`;
}

export function getIndianFinancialYear(date = new Date()) {
  const d = new Date(date);
  const year = d.getFullYear();
  const month = d.getMonth() + 1; // 1-12
  // Indian financial year starts April 1st
  if (month >= 4) {
    const nextYearSuffix = String(year + 1).slice(-2);
    return `${year}-${nextYearSuffix}`;
  } else {
    const prevYear = year - 1;
    const currYearSuffix = String(year).slice(-2);
    return `${prevYear}-${currYearSuffix}`;
  }
}
