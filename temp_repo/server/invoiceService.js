/**
 * DigitalMuid Authoritative Invoice and Credit Note PDF and Model Generation Service
 *
 * Implements full GST-compliant, structurally valid PDF 1.4 generation
 * with exact cross-reference (xref) byte offsets, correct content streams,
 * verified supplier GSTIN resolution, authoritative place-of-supply determination,
 * dynamic intra-state (9% CGST + 9% SGST) vs inter-state (18% IGST) tax breakdowns,
 * and robust handling of special characters / customer details.
 */

import { isStagingRuntime } from "./stagingSecurity.js";

export const STAGING_INVOICE_WATERMARK = "STAGING TEST — NOT A VALID TAX INVOICE";

/**
 * Returns true ONLY when the supplied GSTIN is a valid 15-character GSTIN format
 * carrying BOTH an unmistakable synthetic/test marker (TEST/STAG/DEMO/FAKE/MOCK/DUMM
 * in the PAN alpha block) AND `0000` in the PAN serial block (Indian Income Tax PAN
 * serials are 0001–9999 and never 0000). This eliminates even theoretical false-positive
 * acceptance of a real production GSTIN during staging runtime.
 */
export function isSyntheticTestGstin(gstin) {
  if (!gstin || typeof gstin !== "string") return false;
  const clean = gstin.trim().toUpperCase();
  if (!/^([0-9]{2})([A-Z]{5})([0-9]{4})[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(clean)) {
    return false;
  }
  const stateCode = clean.slice(0, 2);
  if (!GST_STATE_CODES[stateCode]) return false;
  const panAlpha = clean.slice(2, 7);
  const panDigits = clean.slice(7, 11);
  return /(TEST|STAG|DEMO|FAKE|MOCK|DUMM)/.test(panAlpha) && panDigits === "0000";
}

/**
 * Official Indian GST 2-digit State / Union Territory Codes.
 * First 2 digits of a 15-character GSTIN represent the registered State Code.
 */
export const GST_STATE_CODES = Object.freeze({
  "01": "Jammu & Kashmir",
  "02": "Himachal Pradesh",
  "03": "Punjab",
  "04": "Chandigarh",
  "05": "Uttarakhand",
  "06": "Haryana",
  "07": "Delhi",
  "08": "Rajasthan",
  "09": "Uttar Pradesh",
  "10": "Bihar",
  "11": "Sikkim",
  "12": "Arunachal Pradesh",
  "13": "Nagaland",
  "14": "Manipur",
  "15": "Mizoram",
  "16": "Tripura",
  "17": "Meghalaya",
  "18": "Assam",
  "19": "West Bengal",
  "20": "Jharkhand",
  "21": "Odisha",
  "22": "Chhattisgarh",
  "23": "Madhya Pradesh",
  "24": "Gujarat",
  "26": "Dadra & Nagar Haveli and Daman & Diu",
  "27": "Maharashtra",
  "28": "Andhra Pradesh (Old)",
  "29": "Karnataka",
  "30": "Goa",
  "31": "Lakshadweep",
  "32": "Kerala",
  "33": "Tamil Nadu",
  "34": "Puducherry",
  "35": "Andaman & Nicobar Islands",
  "36": "Telangana",
  "37": "Andhra Pradesh",
  "38": "Ladakh",
  "97": "Other Territory"
});

/**
 * Normalized lowercase alphanumeric state name lookup to 2-digit state code.
 */
const STATE_NAME_TO_CODE = Object.freeze(
  Object.entries(GST_STATE_CODES).reduce((acc, [code, name]) => {
    const key = name.toLowerCase().replace(/[^a-z]/g, "");
    acc[key] = code;
    return acc;
  }, {
    nctofdelhi: "07",
    newdelhi: "07",
    jammuandkashmir: "01",
    andamanandnicobar: "35",
    dadraandnagarhaveli: "26",
    damanyanddiu: "26",
    dadranagarhavelidamananddiu: "26",
    up: "09",
    mh: "27",
    ka: "29",
    dl: "07",
    tn: "33"
  })
);

export class SupplierGstConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = "SupplierGstConfigurationError";
  }
}

/**
 * Authoritative verified supplier establishment registry.
 * Distinguishes distinct legal registrations under Section 25(4) of the CGST Act.
 */
export const SUPPLIER_ESTABLISHMENTS = Object.freeze({
  UP_HQ: Object.freeze({
    establishmentId: "UP_HQ",
    legalName: "DigitalMuid Technologies Pvt Ltd",
    tagline: "Growth Architecture, Marketing Systems & Education",
    get gstin() {
      return String(process.env.SUPPLIER_GSTIN_UP || (process.env.ACTIVE_SUPPLIER_ESTABLISHMENT_ID === "DL_BRANCH" ? "" : process.env.SUPPLIER_GSTIN || "")).trim().toUpperCase();
    },
    stateCode: "09",
    stateName: "Uttar Pradesh",
    address: "Lucknow, Uttar Pradesh, India",
    website: "https://digitalmuid.in",
    supportEmail: "billing@digitalmuid.in"
  }),
  DL_BRANCH: Object.freeze({
    establishmentId: "DL_BRANCH",
    legalName: "DigitalMuid Technologies Pvt Ltd",
    tagline: "Growth Architecture, Marketing Systems & Education",
    get gstin() {
      return String(process.env.SUPPLIER_GSTIN_DL || (process.env.ACTIVE_SUPPLIER_ESTABLISHMENT_ID === "UP_HQ" ? "" : process.env.SUPPLIER_GSTIN || "")).trim().toUpperCase();
    },
    stateCode: "07",
    stateName: "Delhi",
    address: "New Delhi, Delhi, India",
    website: "https://digitalmuid.in",
    supportEmail: "billing@digitalmuid.in"
  })
});

/**
 * Authoritative business configuration for supplier.
 */
export const SUPPLIER_CONFIG = Object.freeze({
  legalName: "DigitalMuid Technologies Pvt Ltd",
  tagline: "Growth Architecture, Marketing Systems & Education",
  website: "https://digitalmuid.in",
  supportEmail: "billing@digitalmuid.in",
  get gstin() {
    return String(process.env.SUPPLIER_GSTIN || "").trim().toUpperCase();
  }
});

/**
 * Extracts and verifies the 2-digit GST state code from an authoritative GSTIN.
 * Under Section 22/25 of CGST Act, first 2 digits represent the registered State Code.
 */
export function getGstStateCodeFromGstin(gstin) {
  if (!gstin || typeof gstin !== "string") return null;
  const clean = gstin.trim().toUpperCase();
  const match = clean.match(/^([0-9]{2})[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/);
  if (match && GST_STATE_CODES[match[1]]) {
    return match[1];
  }
  if (clean.length >= 2 && GST_STATE_CODES[clean.slice(0, 2)]) {
    return clean.slice(0, 2);
  }
  return null;
}

/**
 * Resolves verified supplier GST credentials and registered state.
 * Fails closed if supplier registration is unconfigured or invalid.
 * Never silently assumes Delhi or Uttar Pradesh.
 */
export function getAuthoritativeSupplierGstInfo(establishmentId = null) {
  const activeEstId = establishmentId || process.env.ACTIVE_SUPPLIER_ESTABLISHMENT_ID || "UP_HQ";
  const estConfig = SUPPLIER_ESTABLISHMENTS[activeEstId];

  if (establishmentId && !estConfig) {
    throw new SupplierGstConfigurationError(`Unknown supplier establishment '${establishmentId}'. Valid options: UP_HQ, DL_BRANCH.`);
  }

  // Synthetic test fallback ONLY when running in test environment and not explicitly disabled
  const isTestFixtureAllowed = process.env.NODE_ENV === "test" && process.env.DISABLE_TEST_GSTIN_FIXTURES !== "true";
  const syntheticFixture = isTestFixtureAllowed ? (activeEstId === "DL_BRANCH" ? "07TESTA0000A1Z5" : "09TESTB0000B1Z5") : "";

  // Authoritative GSTIN resolution
  let gstin = "";
  if (activeEstId === "UP_HQ") {
    gstin = String(process.env.SUPPLIER_GSTIN_UP || estConfig?.gstin || (process.env.ACTIVE_SUPPLIER_ESTABLISHMENT_ID === "DL_BRANCH" ? "" : process.env.SUPPLIER_GSTIN || "") || syntheticFixture).trim().toUpperCase();
  } else if (activeEstId === "DL_BRANCH") {
    gstin = String(process.env.SUPPLIER_GSTIN_DL || estConfig?.gstin || (process.env.ACTIVE_SUPPLIER_ESTABLISHMENT_ID === "UP_HQ" ? "" : process.env.SUPPLIER_GSTIN || "") || syntheticFixture).trim().toUpperCase();
  } else if (estConfig) {
    gstin = String(estConfig.gstin || syntheticFixture).trim().toUpperCase();
  }
  if (!gstin && process.env.SUPPLIER_GSTIN) {
    gstin = String(process.env.SUPPLIER_GSTIN).trim().toUpperCase();
  }
  if (!gstin && syntheticFixture) {
    gstin = syntheticFixture;
  }

  if (!gstin) {
    throw new SupplierGstConfigurationError(
      `Authoritative supplier GSTIN is not configured for establishment '${activeEstId}'. Set SUPPLIER_GSTIN or SUPPLIER_GSTIN_${activeEstId}.`
    );
  }

  const stateCode = getGstStateCodeFromGstin(gstin);
  if (!stateCode || !GST_STATE_CODES[stateCode]) {
    throw new SupplierGstConfigurationError(
      `Configured supplier GSTIN '${gstin}' has an invalid format or unrecognized GST state prefix.`
    );
  }

  // Staging safety guard: reject real/production GSTINs whenever staging runtime is active.
  // Production behavior (isStagingRuntime() === false) remains 100% unchanged.
  if (isStagingRuntime() && !isSyntheticTestGstin(gstin)) {
    throw new SupplierGstConfigurationError(
      `SAFETY REJECTED: Real or non-synthetic supplier GSTIN '${gstin}' is prohibited in staging runtime. Configure a clearly synthetic test GSTIN (e.g. 09TESTB0000B1Z5) instead.`
    );
  }

  const stateName = GST_STATE_CODES[stateCode];
  return {
    establishmentId: estConfig ? estConfig.establishmentId : (stateCode === "07" ? "DL_BRANCH" : "UP_HQ"),
    legalName: estConfig ? estConfig.legalName : SUPPLIER_CONFIG.legalName,
    tagline: estConfig ? estConfig.tagline : SUPPLIER_CONFIG.tagline,
    gstin,
    stateCode,
    stateName,
    address: estConfig ? estConfig.address : (stateCode === "09" ? "Lucknow, Uttar Pradesh, India" : "New Delhi, Delhi, India"),
    website: SUPPLIER_CONFIG.website,
    supportEmail: SUPPLIER_CONFIG.supportEmail,
    displayString: `${stateName} (${stateCode})`
  };
}

/**
 * Authoritatively determines Place of Supply (POS) using customer/invoice record
 * and applicable GST rules (Section 12(2) & Section 8 of IGST Act 2017).
 *
 * Rules:
 * 1. Verified numeric 2-digit state code takes highest precedence (Requirement 6:
 *    do not infer from unverified text if verified code is available).
 * 2. Recipient GSTIN if present provides verified 2-digit state code.
 * 3. Text containing explicit 2-digit state code (e.g. "Maharashtra (27)").
 * 4. Exact/normalized state name match in official GST state directory.
 * 5. Missing / ambiguous state safely defaults to location of supplier as per
 *    statutory Section 12(2)(b)(ii) of IGST Act 2017 (no invented classification).
 */
export function determinePlaceOfSupply(opts = {}, supplierInfo = null) {
  const supplier = supplierInfo || getAuthoritativeSupplierGstInfo(opts.establishmentId);

  // In-person workshop: Section 12(5)(b) IGST Act - place where services are actually performed
  if (opts.deliveryMode === "in_person_workshop" || opts.itemType === "in_person_workshop") {
    const venueCodeCandidate = String(opts.venueStateCode || opts.eventStateCode || "").trim();
    if (venueCodeCandidate) {
      const paddedVenue = venueCodeCandidate.padStart(2, "0");
      if (GST_STATE_CODES[paddedVenue]) {
        const stateName = GST_STATE_CODES[paddedVenue];
        const isInterState = paddedVenue !== supplier.stateCode;
        return {
          stateCode: paddedVenue,
          stateName,
          displayPlaceOfSupply: `${stateName} (${paddedVenue}) [Venue: Sec 12(5)(b)]`,
          isInterState,
          supplyType: isInterState ? "INTER_STATE" : "INTRA_STATE",
          source: "venue_location"
        };
      }
    }
  }

  // Priority 1: Explicit verified 2-digit state code
  const candidateCode = String(
    opts.customerStateCode ||
    opts.placeOfSupplyCode ||
    opts.billingStateCode ||
    ""
  ).trim();

  if (candidateCode) {
    const padded = candidateCode.padStart(2, "0");
    if (GST_STATE_CODES[padded]) {
      const stateName = GST_STATE_CODES[padded];
      const isInterState = padded !== supplier.stateCode;
      return {
        stateCode: padded,
        stateName,
        displayPlaceOfSupply: `${stateName} (${padded})`,
        isInterState,
        supplyType: isInterState ? "INTER_STATE" : "INTRA_STATE",
        source: "verified_code"
      };
    }
  }

  // Priority 2: Recipient GSTIN if provided
  const candidateGstin = String(opts.customerGstin || opts.recipientGstin || "").trim();
  if (candidateGstin) {
    const gstinStateCode = getGstStateCodeFromGstin(candidateGstin);
    if (gstinStateCode && GST_STATE_CODES[gstinStateCode]) {
      const stateName = GST_STATE_CODES[gstinStateCode];
      const isInterState = gstinStateCode !== supplier.stateCode;
      return {
        stateCode: gstinStateCode,
        stateName,
        displayPlaceOfSupply: `${stateName} (${gstinStateCode})`,
        isInterState,
        supplyType: isInterState ? "INTER_STATE" : "INTRA_STATE",
        source: "customer_gstin"
      };
    }
  }

  // Priority 3: State string with embedded 2-digit numeric code
  const rawStateStr = String(
    opts.customerState ||
    opts.placeOfSupply ||
    opts.billingState ||
    ""
  ).trim();

  if (rawStateStr) {
    const parenMatch = rawStateStr.match(/\(([0-9]{2})\)/);
    if (parenMatch && GST_STATE_CODES[parenMatch[1]]) {
      const code = parenMatch[1];
      const stateName = GST_STATE_CODES[code];
      const isInterState = code !== supplier.stateCode;
      return {
        stateCode: code,
        stateName,
        displayPlaceOfSupply: `${stateName} (${code})`,
        isInterState,
        supplyType: isInterState ? "INTER_STATE" : "INTRA_STATE",
        source: "embedded_code"
      };
    }

    const isolatedNumMatch = rawStateStr.match(/\b([0-9]{2})\b/);
    if (isolatedNumMatch && GST_STATE_CODES[isolatedNumMatch[1]]) {
      const code = isolatedNumMatch[1];
      const stateName = GST_STATE_CODES[code];
      const isInterState = code !== supplier.stateCode;
      return {
        stateCode: code,
        stateName,
        displayPlaceOfSupply: `${stateName} (${code})`,
        isInterState,
        supplyType: isInterState ? "INTER_STATE" : "INTRA_STATE",
        source: "embedded_code"
      };
    }

    // Priority 4: Exact/normalized state name match
    const cleanName = rawStateStr.toLowerCase().replace(/[^a-z]/g, "");
    if (cleanName && STATE_NAME_TO_CODE[cleanName]) {
      const code = STATE_NAME_TO_CODE[cleanName];
      const stateName = GST_STATE_CODES[code];
      const isInterState = code !== supplier.stateCode;
      return {
        stateCode: code,
        stateName,
        displayPlaceOfSupply: `${stateName} (${code})`,
        isInterState,
        supplyType: isInterState ? "INTER_STATE" : "INTRA_STATE",
        source: "verified_name"
      };
    }
  }

  // Priority 5: Missing or Ambiguous Place-of-Supply
  // Under Section 12(2)(b)(ii) of IGST Act 2017:
  // "where the address on record of the recipient is not available, the place of supply shall be the location of the supplier".
  // Treated statutorily as intra-state supply under Section 8(1) of IGST Act.
  const supplierStateCode = supplier.stateCode;
  const supplierStateName = supplier.stateName;
  const isDigitalOidar = Boolean(
    opts.deliveryMode === "downloadable_resource" ||
    opts.itemType === "resource" ||
    opts.deliveryMode === "prerecorded_course"
  );

  return {
    stateCode: supplierStateCode,
    stateName: supplierStateName,
    displayPlaceOfSupply: isDigitalOidar
      ? `Pending Recipient State [OIDAR - Location Required]`
      : `Location of Supplier (${supplierStateName} - ${supplierStateCode}) [Sec 12(2) IGST Act]`,
    isInterState: false,
    supplyType: "INTRA_STATE",
    source: "statutory_supplier_location",
    isMissingOrAmbiguous: true,
    isPendingEvidence: isDigitalOidar,
    requiresLegalReview: Boolean(opts.deliveryMode === "live_online_cohort" || opts.itemType === "live_cohort")
  };
}

function escapePdfText(str) {
  if (str == null) return "";
  return String(str)
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    .replace(/[\u20B9]/g, "INR ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, " ")
    .trim();
}

function formatDate(isoStr) {
  try {
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return String(isoStr || "");
    return d.toISOString().slice(0, 10);
  } catch {
    return String(isoStr || "");
  }
}

export function buildAuthoritativeInvoiceModel(opts = {}) {
  const supplierInfo = opts.supplierInfo || getAuthoritativeSupplierGstInfo(opts.establishmentId);
  const pos = determinePlaceOfSupply(opts, supplierInfo);

  const amount = Number(opts.amount) || 0;
  const baseAmount =
    opts.baseAmount != null
      ? Number(opts.baseAmount)
      : Math.round((amount / 1.18) * 100) / 100;
  const taxAmount =
    opts.taxAmount != null
      ? Number(opts.taxAmount)
      : Math.round((amount - baseAmount) * 100) / 100;

  const isInterState = pos.isInterState;
  const cgstAmount = isInterState ? 0 : Math.round((taxAmount / 2) * 100) / 100;
  const sgstAmount = isInterState ? 0 : Math.round((taxAmount - cgstAmount) * 100) / 100;
  const igstAmount = isInterState ? taxAmount : 0;

  const stagingMode = isStagingRuntime();

  return {
    ...opts,
    invoiceNumber: opts.invoiceNumber || "INV-000000",
    paymentId: opts.paymentId,
    orderId: opts.orderId,
    customerName: opts.customerName || "Valued Customer",
    customerEmail: opts.customerEmail,
    customerPhone: opts.customerPhone,
    customerState: opts.customerState ? String(opts.customerState).trim() : pos.displayPlaceOfSupply,
    placeOfSupply: pos.displayPlaceOfSupply,
    placeOfSupplyCode: pos.stateCode,
    supplierGstin: supplierInfo.gstin,
    supplierState: supplierInfo.displayString,
    supplierStateCode: supplierInfo.stateCode,
    establishmentId: supplierInfo.establishmentId,
    ...(stagingMode
      ? { isStagingTestDocument: true, stagingWatermark: STAGING_INVOICE_WATERMARK }
      : {}),
    isInterState,
    supplyType: pos.supplyType,
    billingAddress: opts.billingAddress,
    userId: opts.userId,
    studentId: opts.studentId,
    enrollmentId: opts.enrollmentId,
    itemTitle: opts.itemTitle || "Digital Education / Consultation Service",
    itemType: opts.itemType || "course",
    deliveryMode: opts.deliveryMode || (opts.itemType === "resource" ? "downloadable_resource" : "prerecorded_course"),
    gstRate: "18%",
    currency: opts.currency || "INR",
    paymentDate: opts.paymentDate || new Date().toISOString(),
    status: opts.status || "paid",
    amount,
    baseAmount,
    taxAmount,
    cgstAmount,
    sgstAmount,
    igstAmount,
    isPendingEvidence: Boolean(pos.isPendingEvidence),
    requiresLegalReview: Boolean(pos.requiresLegalReview)
  };
}

export function buildAuthoritativeCreditNoteModel(opts = {}) {
  const parentInv = opts.parentInvoice || null;

  // Resolve supplier info: inherit from parent invoice if available, else resolve establishment
  let supplierInfo;
  if (parentInv?.supplierGstin && parentInv?.supplierStateCode) {
    supplierInfo = {
      establishmentId: parentInv.establishmentId || (parentInv.supplierStateCode === "07" ? "DL_BRANCH" : "UP_HQ"),
      gstin: parentInv.supplierGstin,
      stateCode: parentInv.supplierStateCode,
      stateName: GST_STATE_CODES[parentInv.supplierStateCode] || "Supplier State",
      displayString: `${GST_STATE_CODES[parentInv.supplierStateCode] || "Supplier State"} (${parentInv.supplierStateCode})`,
      legalName: parentInv.supplierLegalName || SUPPLIER_CONFIG.legalName,
      tagline: SUPPLIER_CONFIG.tagline
    };
  } else if (opts.supplierGstin && opts.supplierStateCode) {
    supplierInfo = {
      establishmentId: opts.establishmentId || (opts.supplierStateCode === "07" ? "DL_BRANCH" : "UP_HQ"),
      gstin: opts.supplierGstin,
      stateCode: opts.supplierStateCode,
      stateName: GST_STATE_CODES[opts.supplierStateCode] || "Supplier State",
      displayString: `${GST_STATE_CODES[opts.supplierStateCode] || "Supplier State"} (${opts.supplierStateCode})`,
      legalName: SUPPLIER_CONFIG.legalName,
      tagline: SUPPLIER_CONFIG.tagline
    };
  } else {
    supplierInfo = opts.supplierInfo || getAuthoritativeSupplierGstInfo(opts.establishmentId);
  }

  // Place of Supply: Section 34 CGST Act strictly inherits original invoice POS
  let pos;
  if (parentInv?.placeOfSupplyCode || opts.parentPlaceOfSupplyCode) {
    const code = String(parentInv?.placeOfSupplyCode || opts.parentPlaceOfSupplyCode).padStart(2, "0");
    const stateName = GST_STATE_CODES[code] || parentInv?.placeOfSupply || "Place of Supply";
    const isInterState = parentInv?.isInterState != null
      ? Boolean(parentInv.isInterState)
      : (opts.parentIsInterState != null ? Boolean(opts.parentIsInterState) : code !== supplierInfo.stateCode);
    pos = {
      stateCode: code,
      stateName,
      displayPlaceOfSupply: parentInv?.placeOfSupply || `${stateName} (${code})`,
      isInterState,
      supplyType: isInterState ? "INTER_STATE" : "INTRA_STATE",
      source: "inherited_from_parent_invoice"
    };
  } else if (opts.isInterState != null && opts.placeOfSupplyCode) {
    // Direct inherited parameters on opts
    const code = String(opts.placeOfSupplyCode).padStart(2, "0");
    const stateName = GST_STATE_CODES[code] || "Place of Supply";
    pos = {
      stateCode: code,
      stateName,
      displayPlaceOfSupply: opts.placeOfSupply || `${stateName} (${code})`,
      isInterState: Boolean(opts.isInterState),
      supplyType: opts.isInterState ? "INTER_STATE" : "INTRA_STATE",
      source: "inherited_from_parent_invoice"
    };
  } else {
    // Fallback only if parent invoice tax parameters are genuinely not available
    pos = determinePlaceOfSupply(opts, supplierInfo);
  }

  const amount = Number(opts.amount) || 0;
  const baseAmount =
    opts.baseAmount != null
      ? Number(opts.baseAmount)
      : Math.round((amount / 1.18) * 100) / 100;
  const taxAmount =
    opts.taxAmount != null
      ? Number(opts.taxAmount)
      : Math.round((amount - baseAmount) * 100) / 100;

  const isInterState = pos.isInterState;
  const cgstAmount = isInterState ? 0 : Math.round((taxAmount / 2) * 100) / 100;
  const sgstAmount = isInterState ? 0 : Math.round((taxAmount - cgstAmount) * 100) / 100;
  const igstAmount = isInterState ? taxAmount : 0;

  const stagingMode = isStagingRuntime();

  return {
    ...opts,
    creditNoteNumber: opts.creditNoteNumber || "CN-000000",
    paymentId: opts.paymentId,
    orderId: opts.orderId,
    customerName: opts.customerName || "Valued Customer",
    customerEmail: opts.customerEmail,
    customerPhone: opts.customerPhone,
    customerState: opts.customerState ? String(opts.customerState).trim() : pos.displayPlaceOfSupply,
    placeOfSupply: pos.displayPlaceOfSupply,
    placeOfSupplyCode: pos.stateCode,
    supplierGstin: supplierInfo.gstin,
    supplierState: supplierInfo.displayString,
    supplierStateCode: supplierInfo.stateCode,
    establishmentId: supplierInfo.establishmentId,
    ...(stagingMode
      ? { isStagingTestDocument: true, stagingWatermark: STAGING_INVOICE_WATERMARK }
      : {}),
    isInterState,
    supplyType: pos.supplyType,
    billingAddress: opts.billingAddress,
    userId: opts.userId,
    studentId: opts.studentId,
    enrollmentId: opts.enrollmentId,
    itemTitle: opts.itemTitle || "Educational Course Fee Refund",
    itemType: opts.itemType || "course",
    gstRate: "18%",
    currency: opts.currency || "INR",
    paymentDate: opts.paymentDate || new Date().toISOString(),
    refundDate: opts.refundDate || new Date().toISOString(),
    invoiceNumber: opts.invoiceNumber || opts.originalInvoiceNumber,
    originalInvoiceNumber: opts.originalInvoiceNumber || opts.invoiceNumber,
    refundId: opts.refundId,
    reason: opts.reason || "Educational course fee refund",
    isPartial: Boolean(opts.isPartial),
    amount,
    baseAmount,
    taxAmount,
    cgstAmount,
    sgstAmount,
    igstAmount
  };
}

function assemblePdfDocument(streamContent) {
  const streamBuf = Buffer.from(streamContent, "utf-8");
  const chunks = [];
  const header = Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "binary");
  chunks.push(header);

  const objects = [];
  objects[1] = Buffer.from("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n", "binary");
  objects[2] = Buffer.from("2 0 obj\n<< /Type /Pages /Kids [6 0 R] /Count 1 >>\nendobj\n", "binary");
  objects[3] = Buffer.from("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n", "binary");
  objects[4] = Buffer.from("4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n", "binary");
  objects[5] = Buffer.from("5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>\nendobj\n", "binary");
  objects[6] = Buffer.from("6 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Contents 7 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> /ProcSet [/PDF /Text] >> >>\nendobj\n", "binary");

  const obj7Header = Buffer.from(`7 0 obj\n<< /Length ${streamBuf.length} >>\nstream\n`, "binary");
  const obj7Footer = Buffer.from("\nendstream\nendobj\n", "binary");
  objects[7] = Buffer.concat([obj7Header, streamBuf, obj7Footer]);

  const offsets = [0];
  let currentOffset = header.length;

  for (let i = 1; i < objects.length; i++) {
    offsets[i] = currentOffset;
    chunks.push(objects[i]);
    currentOffset += objects[i].length;
  }

  const xrefOffset = currentOffset;
  let xref = `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  chunks.push(Buffer.from(xref, "binary"));
  return Buffer.concat(chunks);
}

function buildDocumentStream(model, docType = "INVOICE") {
  const isInvoice = docType === "INVOICE";
  const title = isInvoice ? "TAX INVOICE" : "CREDIT NOTE";
  const docNumber = isInvoice
    ? (model.invoiceNumber || "INV-000000")
    : (model.creditNoteNumber || "CN-000000");
  const docDate = (isInvoice ? model.paymentDate : (model.refundDate || model.paymentDate)) || new Date().toISOString();

  const amount = Number(model.amount) || 0;
  const baseAmount =
    model.baseAmount != null
      ? Number(model.baseAmount)
      : Math.round((amount / 1.18) * 100) / 100;
  const taxAmount =
    model.taxAmount != null
      ? Number(model.taxAmount)
      : Math.round((amount - baseAmount) * 100) / 100;

  const isInterState = Boolean(model.isInterState);
  const igst = isInterState ? taxAmount : 0;
  const cgst = isInterState
    ? 0
    : (model.cgstAmount != null ? Number(model.cgstAmount) : Math.round((taxAmount / 2) * 100) / 100);
  const sgst = isInterState
    ? 0
    : (model.sgstAmount != null ? Number(model.sgstAmount) : Math.round((taxAmount - cgst) * 100) / 100);

  const supplierInfo = getAuthoritativeSupplierGstInfo(model.establishmentId || null);
  const stagingMode = isStagingRuntime();
  const displayPos = model.placeOfSupply || model.customerState || model.billingAddress || `${supplierInfo.stateName} (${supplierInfo.stateCode})`;

  const sacCode =
    model.itemType === "consultation"
      ? "998314"
      : model.itemType === "resource"
      ? "998439"
      : "999293";

  let stream = "";

  // Staging-only watermark banner and diagonal stamp (never rendered in production)
  if (stagingMode) {
    stream += `% Watermark: ${STAGING_INVOICE_WATERMARK}\n`;
    stream += "q 0.99 0.92 0.92 rg 0.78 0.12 0.12 RG 1 w 40 808 515 20 re B Q\n";
    stream += "BT /F2 10.5 Tf 0.72 0.08 0.08 rg 140 814 Td (STAGING TEST \\227 NOT A VALID TAX INVOICE) Tj ET\n";
    stream += "q 0.88 0.25 0.25 rg 0.866 0.5 -0.5 0.866 110 345 cm BT /F2 20 Tf (STAGING TEST \\227 NOT A VALID TAX INVOICE) Tj ET Q\n";
  }

  // 1. Top Brand Banner
  stream += "q 0.08 0.16 0.32 rg 40 760 515 45 re f Q\n";
  stream += `BT /F2 16 Tf 1 1 1 rg 50 782 Td (DIGITALMUID - ${escapePdfText(title)}) Tj ET\n`;
  stream += `BT /F1 9 Tf 0.85 0.90 1.0 rg 50 768 Td (Authoritative Document | GST Compliance | Document No: ${escapePdfText(docNumber)}) Tj ET\n`;

  // 2. Supplier / Issuer Details (Left Column)
  stream += "BT /F2 10 Tf 0.1 0.1 0.1 rg 45 735 Td (Issuer / Supplier Details:) Tj ET\n";
  stream += `BT /F2 9 Tf 0.2 0.2 0.2 rg 45 720 Td (${escapePdfText(SUPPLIER_CONFIG.legalName)}) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 45 707 Td (${escapePdfText(SUPPLIER_CONFIG.tagline)}) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 45 695 Td (GSTIN: ${escapePdfText(supplierInfo.gstin)} | State: ${escapePdfText(supplierInfo.displayString)}) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 45 683 Td (Website: ${escapePdfText(SUPPLIER_CONFIG.website)} | Support: ${escapePdfText(SUPPLIER_CONFIG.supportEmail)}) Tj ET\n`;

  // 3. Document Details (Right Column)
  stream += "BT /F2 10 Tf 0.1 0.1 0.1 rg 320 735 Td (Document & Payment Reference:) Tj ET\n";
  stream += `BT /F2 8.5 Tf 0.2 0.2 0.2 rg 320 720 Td (${isInvoice ? "Invoice #" : "Credit Note #"}: ${escapePdfText(docNumber)}) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 320 707 Td (Date: ${escapePdfText(formatDate(docDate))}) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 320 695 Td (Payment ID: ${escapePdfText(model.paymentId || "N/A")}) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 320 683 Td (Order ID: ${escapePdfText(model.orderId || "N/A")}) Tj ET\n`;
  if (!isInvoice) {
    stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 320 671 Td (Refund ID: ${escapePdfText(model.refundId || "N/A")}) Tj ET\n`;
    stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 320 659 Td (Orig Invoice: ${escapePdfText(model.originalInvoiceNumber || model.invoiceNumber || "N/A")}) Tj ET\n`;
    if (model.reason) {
      stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 320 647 Td (Reason: ${escapePdfText(model.reason)}) Tj ET\n`;
    }
  }

  // 4. Billed To / Student Details Box
  const custBoxY = isInvoice ? 600 : 570;
  stream += `q 0.97 0.98 0.99 rg 0.82 0.85 0.88 RG 0.75 w 40 ${custBoxY} 515 65 re B Q\n`;
  stream += `BT /F2 9.5 Tf 0.1 0.1 0.1 rg 50 ${custBoxY + 50} Td (Billed To / Customer Details:) Tj ET\n`;
  stream += `BT /F2 9 Tf 0.2 0.2 0.2 rg 50 ${custBoxY + 36} Td (Name: ${escapePdfText(model.customerName || "Valued Customer")}) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 50 ${custBoxY + 23} Td (Email: ${escapePdfText(model.customerEmail || "N/A")}) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 50 ${custBoxY + 10} Td (Phone: ${escapePdfText(model.customerPhone || "N/A")}) Tj ET\n`;

  stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 320 ${custBoxY + 36} Td (Student ID: ${escapePdfText(model.studentId || "N/A")}) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 320 ${custBoxY + 23} Td (Place of Supply: ${escapePdfText(displayPos)}) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.3 0.3 0.3 rg 320 ${custBoxY + 10} Td (Currency: ${escapePdfText(model.currency || "INR")}) Tj ET\n`;

  // 5. Line Items Table Header
  const tableTop = isInvoice ? 565 : 535;
  stream += `q 0.15 0.25 0.45 rg 40 ${tableTop} 515 20 re f Q\n`;
  stream += `BT /F2 8.5 Tf 1 1 1 rg 50 ${tableTop + 6} Td (Item Description) Tj ET\n`;
  stream += `BT /F2 8.5 Tf 1 1 1 rg 270 ${tableTop + 6} Td (SAC / Type) Tj ET\n`;
  stream += `BT /F2 8.5 Tf 1 1 1 rg 345 ${tableTop + 6} Td (Taxable \\(INR\\)) Tj ET\n`;
  stream += `BT /F2 8.5 Tf 1 1 1 rg 420 ${tableTop + 6} Td (GST 18% \\(INR\\)) Tj ET\n`;
  stream += `BT /F2 8.5 Tf 1 1 1 rg 490 ${tableTop + 6} Td (Total \\(INR\\)) Tj ET\n`;

  // 6. Line Item Row
  const rowY = tableTop - 25;
  stream += `q 0.9 0.9 0.9 RG 0.5 w 40 ${rowY - 5} 515 25 re S Q\n`;
  const itemTitle = escapePdfText(model.itemTitle || "Digital Education / Consultation Service");
  stream += `BT /F2 8.5 Tf 0.15 0.15 0.15 rg 50 ${rowY + 6} Td (${itemTitle.slice(0, 38)}) Tj ET\n`;
  stream += `BT /F1 8 Tf 0.3 0.3 0.3 rg 270 ${rowY + 6} Td (${sacCode} / ${escapePdfText(model.itemType || "course")}) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 345 ${rowY + 6} Td (${baseAmount.toFixed(2)}) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 420 ${rowY + 6} Td (${taxAmount.toFixed(2)}) Tj ET\n`;
  stream += `BT /F2 9 Tf 0.08 0.16 0.32 rg 490 ${rowY + 6} Td (${amount.toFixed(2)}) Tj ET\n`;

  // 7. Tax Summary Box (Right)
  const sumY = rowY - 140;
  stream += `q 0.97 0.98 0.99 rg 0.8 0.82 0.85 RG 0.75 w 300 ${sumY} 255 125 re B Q\n`;
  stream += `BT /F2 9 Tf 0.1 0.1 0.1 rg 315 ${sumY + 105} Td (Tax & Total Breakdown) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 315 ${sumY + 87} Td (Taxable Value:) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 460 ${sumY + 87} Td (INR ${baseAmount.toFixed(2)}) Tj ET\n`;

  if (isInterState) {
    // Inter-State: IGST 18%
    stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 315 ${sumY + 70} Td (Integrated GST \\(IGST 18%\\):) Tj ET\n`;
    stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 460 ${sumY + 70} Td (INR ${igst.toFixed(2)}) Tj ET\n`;
    stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 315 ${sumY + 53} Td (Supply Type:) Tj ET\n`;
    stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 460 ${sumY + 53} Td (Inter-State \\(IGST\\)) Tj ET\n`;
  } else {
    // Intra-State: CGST 9% + SGST 9%
    stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 315 ${sumY + 70} Td (Central GST \\(CGST 9%\\):) Tj ET\n`;
    stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 460 ${sumY + 70} Td (INR ${cgst.toFixed(2)}) Tj ET\n`;
    stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 315 ${sumY + 53} Td (State GST \\(SGST 9%\\):) Tj ET\n`;
    stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 460 ${sumY + 53} Td (INR ${sgst.toFixed(2)}) Tj ET\n`;
  }

  stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 315 ${sumY + 36} Td (Total GST \\(18%\\):) Tj ET\n`;
  stream += `BT /F1 8.5 Tf 0.2 0.2 0.2 rg 460 ${sumY + 36} Td (INR ${taxAmount.toFixed(2)}) Tj ET\n`;

  stream += `q 0.8 0.82 0.85 RG 0.5 w 310 ${sumY + 28} 235 0 re S Q\n`;
  stream += `BT /F2 10 Tf 0.08 0.16 0.32 rg 315 ${sumY + 12} Td (Total ${isInvoice ? "Amount Paid" : "Refund Amount"}:) Tj ET\n`;
  stream += `BT /F2 10 Tf 0.08 0.16 0.32 rg 460 ${sumY + 12} Td (INR ${amount.toFixed(2)}) Tj ET\n`;

  // 8. Compliance & Legal Notes (Left)
  const lawNote = isInterState
    ? "1. Electronic supply of service under IGST Act 2017 (Inter-State Supply)."
    : "1. Electronic supply of service under CGST / SGST Act 2017 (Intra-State Supply).";
  stream += `BT /F2 8.5 Tf 0.1 0.1 0.1 rg 45 ${sumY + 105} Td (Compliance & Legal Notes:) Tj ET\n`;
  stream += `BT /F1 7.5 Tf 0.3 0.3 0.3 rg 45 ${sumY + 90} Td (${escapePdfText(lawNote)}) Tj ET\n`;
  stream += `BT /F1 7.5 Tf 0.3 0.3 0.3 rg 45 ${sumY + 77} Td (2. Prices are strictly inclusive of 18% GST.) Tj ET\n`;
  stream += `BT /F1 7.5 Tf 0.3 0.3 0.3 rg 45 ${sumY + 64} Td (3. For course & refund inquiries: support@digitalmuid.in) Tj ET\n`;
  stream += `BT /F1 7.5 Tf 0.3 0.3 0.3 rg 45 ${sumY + 51} Td (4. Terms & Conditions apply: https://digitalmuid.in/terms) Tj ET\n`;

  // 9. Footer
  stream += "q 0.8 0.82 0.85 RG 0.5 w 40 80 515 0 re S Q\n";
  stream += "BT /F1 7.5 Tf 0.4 0.4 0.4 rg 45 68 Td (DigitalMuid Platform | Authoritative Computer-Generated Document | No Physical Signature Required) Tj ET\n";
  stream += "BT /F1 7.5 Tf 0.4 0.4 0.4 rg 480 68 Td (Page 1 of 1) Tj ET\n";

  return stream;
}

export function generateAuthoritativeInvoicePdf(model = {}) {
  const invoiceModel = model.placeOfSupply && model.supplierGstin
    ? model
    : buildAuthoritativeInvoiceModel(model);
  const streamContent = buildDocumentStream(invoiceModel, "INVOICE");
  return assemblePdfDocument(streamContent);
}

export function generateAuthoritativeCreditNotePdf(model = {}) {
  const creditNoteModel = model.placeOfSupply && model.supplierGstin
    ? model
    : buildAuthoritativeCreditNoteModel(model);
  const streamContent = buildDocumentStream(creditNoteModel, "CREDIT_NOTE");
  return assemblePdfDocument(streamContent);
}

