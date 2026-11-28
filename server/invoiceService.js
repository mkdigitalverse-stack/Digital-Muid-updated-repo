/**
 * DigitalMuid Invoice and Credit Note PDF and Model Generation Service
 */

export function buildAuthoritativeInvoiceModel(opts = {}) {
  return {
    invoiceNumber: opts.invoiceNumber || "INV-000000",
    paymentId: opts.paymentId,
    orderId: opts.orderId,
    customerName: opts.customerName || "Valued Customer",
    customerEmail: opts.customerEmail,
    customerPhone: opts.customerPhone,
    customerState: opts.customerState,
    billingAddress: opts.billingAddress,
    userId: opts.userId,
    studentId: opts.studentId,
    enrollmentId: opts.enrollmentId,
    itemTitle: opts.itemTitle,
    itemType: opts.itemType,
    amount: opts.amount,
    currency: opts.currency || "INR",
    paymentDate: opts.paymentDate || new Date().toISOString(),
    status: opts.status || "paid",
    ...opts
  };
}

export function buildAuthoritativeCreditNoteModel(opts = {}) {
  return {
    creditNoteNumber: opts.creditNoteNumber || "CN-000000",
    paymentId: opts.paymentId,
    orderId: opts.orderId,
    customerName: opts.customerName || "Valued Customer",
    customerEmail: opts.customerEmail,
    customerPhone: opts.customerPhone,
    customerState: opts.customerState,
    billingAddress: opts.billingAddress,
    userId: opts.userId,
    studentId: opts.studentId,
    enrollmentId: opts.enrollmentId,
    itemTitle: opts.itemTitle,
    itemType: opts.itemType,
    amount: opts.amount,
    currency: opts.currency || "INR",
    paymentDate: opts.paymentDate || new Date().toISOString(),
    refundDate: opts.refundDate || new Date().toISOString(),
    invoiceNumber: opts.invoiceNumber,
    refundId: opts.refundId,
    reason: opts.reason,
    ...opts
  };
}

export function generateAuthoritativeInvoicePdf(model) {
  const minimalPdf = "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/Resources<<>>/MediaBox[0 0 595 842]>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF";
  return Buffer.from(minimalPdf, "utf-8");
}

export function generateAuthoritativeCreditNotePdf(model) {
  const minimalPdf = "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/Resources<<>>/MediaBox[0 0 595 842]>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF";
  return Buffer.from(minimalPdf, "utf-8");
}
