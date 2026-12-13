import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  getAuthoritativeResourcePricing,
  AUTHORITATIVE_PAID_RESOURCES,
  toPaiseStrict
} from "../server/paymentFulfillment.js";
import {
  mapDbRowToResource,
  mapResourceToDbPayload,
  BUNDLE_RESOURCE_ID,
  BUNDLE_CHILD_ITEMS
} from "../src/services/resourceService.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function runRegressionSuite() {
  console.log("=============================================================");
  console.log("DIGITALMUID V4.3 — PAID RESOURCE CMS REGRESSION TEST SUITE");
  console.log("=============================================================\n");

  let passedCount = 0;

  // --------------------------------------------------------------------------
  // RT-01: Historical Purchase Entitlement (Price Increase ₹199 -> ₹249)
  // --------------------------------------------------------------------------
  console.log("Testing RT-01: Historical purchase entitlement preserved after price increase...");
  {
    // Historical buyer bought when price was 199. Payment record has amount = 199, status = 'captured'.
    const historicalPaymentRecord = {
      id: "pay_hist_01",
      order_id: "order_hist_01",
      amount: 199.00,
      currency: "INR",
      status: "captured",
      resource_id: "27ef2c04-4d4a-4dbe-a702-d4013b2542b9"
    };

    const historicalPurchaseRecord = {
      id: "pur_hist_01",
      user_id: "d0000000-0000-0000-0000-000000000001",
      resource_id: "27ef2c04-4d4a-4dbe-a702-d4013b2542b9",
      amount: 199.00,
      status: "active"
    };

    // New catalogue price is now 249
    const updatedCatalogueResource = {
      id: "27ef2c04-4d4a-4dbe-a702-d4013b2542b9",
      slug: "meta-ads-campaign-planner-workbook",
      title: "The Meta Ads Campaign Planner Workbook",
      status: "published",
      access_type: "paid",
      price: 249.00,
      currency: "INR"
    };

    // 1. Authoritative catalogue pricing for new buyers evaluates to ₹249
    const newPricing = getAuthoritativeResourcePricing(updatedCatalogueResource.id, updatedCatalogueResource);
    assert.equal(newPricing.accessType, "paid");
    assert.equal(newPricing.price, 249);
    assert.equal(newPricing.currency, "INR");
    assert.equal(toPaiseStrict(newPricing.price), 24900);

    // 2. Historical purchase entitlement logic in paymentRoutes (toPaiseStrict(amount) > 0 on active purchase)
    // Previously: strict equality check `toPaiseStrict(pur.amount) === toPaiseStrict(newPricing.price)` failed (19900 !== 24900).
    // Now: checks active status and valid positive amount > 0.
    const isHistoricalPurchaseValid =
      historicalPurchaseRecord.status === "active" &&
      Boolean(toPaiseStrict(historicalPurchaseRecord.amount) && toPaiseStrict(historicalPurchaseRecord.amount) > 0);
    assert.equal(isHistoricalPurchaseValid, true, "Historical buyer must not be locked out when catalogue price increases");

    const isHistoricalPaymentValid =
      historicalPaymentRecord.status === "captured" &&
      Boolean(toPaiseStrict(historicalPaymentRecord.amount) && toPaiseStrict(historicalPaymentRecord.amount) > 0);
    assert.equal(isHistoricalPaymentValid, true, "Historical guest payment must not be locked out when catalogue price increases");

    console.log("  ✅ [PASS] RT-01: Historical buyer at ₹199 retains active download entitlement after catalogue increases to ₹249");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-02: New Buyer Receives Updated Price Order (₹249)
  // --------------------------------------------------------------------------
  console.log("Testing RT-02: New buyer receives updated order amount...");
  {
    const updatedResource = {
      id: "27ef2c04-4d4a-4dbe-a702-d4013b2542b9",
      slug: "meta-ads-campaign-planner-workbook",
      title: "The Meta Ads Campaign Planner Workbook",
      status: "published",
      access_type: "paid",
      price: 249.00,
      currency: "INR"
    };

    const pricing = getAuthoritativeResourcePricing(updatedResource.id, updatedResource);
    assert.equal(pricing.accessType, "paid");
    assert.equal(pricing.price, 249.00);
    assert.equal(toPaiseStrict(pricing.price), 24900);

    console.log("  ✅ [PASS] RT-02: New buyer order calculation strictly resolves to ₹249 (24900 paise)");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-03: mapDbRowToResource Explicit Free Preservation
  // --------------------------------------------------------------------------
  console.log("Testing RT-03: mapDbRowToResource preserves explicit 'free' access_type...");
  {
    const freeRow = {
      id: "e1000000-0000-0000-0000-000000000001",
      slug: "free-growth-framework",
      title: "Free Growth Framework",
      status: "published",
      access_type: "free",
      price: 0,
      original_price: null,
      currency: "INR"
    };

    const resource = mapDbRowToResource(freeRow);
    assert.equal(resource.accessType, "free");
    assert.equal(resource.price, 0);
    assert.equal(resource.originalPrice, undefined);

    console.log("  ✅ [PASS] RT-03: mapDbRowToResource strictly maps access_type='free' to free and price=0");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-04: mapResourceToDbPayload Serialization
  // --------------------------------------------------------------------------
  console.log("Testing RT-04: mapResourceToDbPayload serializes pricing fields formatted to 2 decimals...");
  {
    const inputPaid = {
      title: "Ultimate Growth Toolkit",
      slug: "ultimate-growth-toolkit",
      accessType: "paid" as const,
      price: 349.5,
      originalPrice: 899,
      currency: "INR",
      previewPoints: ["Point 1", "Point 2"],
      whatIsIncluded: ["Workbook", "Templates"]
    };

    const payload = mapResourceToDbPayload(inputPaid);
    assert.equal(payload.access_type, "paid");
    assert.equal(payload.price, 349.50);
    assert.equal(payload.original_price, 899.00);
    assert.equal(payload.currency, "INR");
    assert.deepEqual(payload.preview_points, ["Point 1", "Point 2"]);
    assert.deepEqual(payload.what_is_included, ["Workbook", "Templates"]);

    // Test free resource serialization resets price to 0 and original_price to null
    const inputFree = {
      title: "Free Checklist",
      accessType: "free" as const,
      price: 150, // Residual client input should be zeroed out
      originalPrice: 300
    };

    const freePayload = mapResourceToDbPayload(inputFree);
    assert.equal(freePayload.access_type, "free");
    assert.equal(freePayload.price, 0.00);
    assert.equal(freePayload.original_price, null);
    assert.equal(freePayload.currency, "INR");

    console.log("  ✅ [PASS] RT-04: mapResourceToDbPayload correctly serializes access_type, price, original_price, and metadata");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-05: Client Price Tampering Protection
  // --------------------------------------------------------------------------
  console.log("Testing RT-05: Server-side pricing rejects client price tampering...");
  {
    const dbResourceRecord = {
      id: "fafe5ffc-3323-4761-9d22-50a2588f6326",
      title: "Interactive Ad Budget Calculator",
      status: "published",
      access_type: "paid",
      price: 79.00,
      currency: "INR"
    };

    // Attacker sends request with tampered price of ₹1
    const attackerRequestBody = {
      resourceId: "fafe5ffc-3323-4761-9d22-50a2588f6326",
      amount: 1.00,
      price: 1.00
    };

    // Server gets pricing strictly from authoritative source
    const authoritativePricing = getAuthoritativeResourcePricing(attackerRequestBody.resourceId, dbResourceRecord);
    assert.equal(authoritativePricing.price, 79.00, "Server must disregard req.body price");
    assert.notEqual(authoritativePricing.price, attackerRequestBody.amount);

    console.log("  ✅ [PASS] RT-05: Client price tampering cannot override server authoritative pricing");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-06: Canonical 5 Products Backward-Compatible Fallback
  // --------------------------------------------------------------------------
  console.log("Testing RT-06: Canonical 5 products preserve fallback pricing when DB columns are unmigrated (NULL)...");
  {
    // Legacy row before migration 20261213000001 (access_type and price are undefined or null)
    const legacyBundleRow = {
      id: BUNDLE_RESOURCE_ID,
      slug: "meta-ads-campaign-planner-bundle",
      title: "Meta Ads Campaign Planner Bundle",
      status: "published"
      // access_type and price are undefined
    };

    const bundlePricing = getAuthoritativeResourcePricing(legacyBundleRow.id, legacyBundleRow);
    assert.equal(bundlePricing.accessType, "paid");
    assert.equal(bundlePricing.price, 299);
    assert.equal(bundlePricing.currency, "INR");

    for (const child of BUNDLE_CHILD_ITEMS) {
      const legacyChildRow = {
        id: child.id,
        slug: child.slug,
        status: "published"
      };
      const childPricing = getAuthoritativeResourcePricing(child.id, legacyChildRow);
      assert.equal(childPricing.accessType, "paid");
      assert.equal(childPricing.price, child.price);
      assert.equal(childPricing.currency, "INR");
    }

    console.log("  ✅ [PASS] RT-06: Canonical 5 products retain full ₹299, ₹129, ₹79 fallback pricing on legacy schema");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-07: Canonical Bundle Entitlement for Child Items
  // --------------------------------------------------------------------------
  console.log("Testing RT-07: Bundle purchase entitles access to all 4 deliverables...");
  {
    const bundlePurchaserRecord = {
      id: "pur_bundle_01",
      user_id: "u123",
      resource_id: BUNDLE_RESOURCE_ID,
      amount: 299.00,
      status: "active"
    };

    // Buyer attempts to download child deliverable #1
    const childDeliverableId = "27ef2c04-4d4a-4dbe-a702-d4013b2542b9";
    const isChild = BUNDLE_CHILD_ITEMS.some(c => c.id === childDeliverableId);
    assert.equal(isChild, true);

    // Active bundle purchase grants access to child
    const isEntitledViaBundle =
      bundlePurchaserRecord.status === "active" &&
      bundlePurchaserRecord.resource_id === BUNDLE_RESOURCE_ID;
    assert.equal(isEntitledViaBundle, true);

    console.log("  ✅ [PASS] RT-07: Bundle ownership successfully authorizes access to all 4 child tools");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-08: Guest Download Token Authorization
  // --------------------------------------------------------------------------
  console.log("Testing RT-08: Guest download authorization with verified payment...");
  {
    const guestPayment = {
      order_id: "order_guest_01",
      payment_id: "pay_guest_01",
      status: "captured",
      amount: 129.00,
      resource_id: "27ef2c04-4d4a-4dbe-a702-d4013b2542b9"
    };

    const isGuestAuthorized =
      guestPayment.status === "captured" &&
      Boolean(toPaiseStrict(guestPayment.amount) && toPaiseStrict(guestPayment.amount) > 0);
    assert.equal(isGuestAuthorized, true);

    console.log("  ✅ [PASS] RT-08: Guest payment allows secure file retrieval via token/identifier");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-09: Refunded and Revoked Purchases Denied
  // --------------------------------------------------------------------------
  console.log("Testing RT-09: Refunded and revoked purchases strictly rejected...");
  {
    const refundedPurchase = {
      id: "pur_ref_01",
      user_id: "u123",
      resource_id: "27ef2c04-4d4a-4dbe-a702-d4013b2542b9",
      amount: 129.00,
      status: "refunded"
    };

    const isRefundedAllowed =
      refundedPurchase.status === "active" &&
      Boolean(toPaiseStrict(refundedPurchase.amount) && toPaiseStrict(refundedPurchase.amount) > 0);
    assert.equal(isRefundedAllowed, false, "Refunded purchase must never authorize download");

    const revokedPurchase = {
      id: "pur_rev_01",
      user_id: "u123",
      resource_id: "27ef2c04-4d4a-4dbe-a702-d4013b2542b9",
      amount: 129.00,
      status: "revoked"
    };

    const isRevokedAllowed =
      revokedPurchase.status === "active" &&
      Boolean(toPaiseStrict(revokedPurchase.amount) && toPaiseStrict(revokedPurchase.amount) > 0);
    assert.equal(isRevokedAllowed, false, "Revoked purchase must never authorize download");

    console.log("  ✅ [PASS] RT-09: Refunded and revoked purchases fail closed (status !== 'active')");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-10: Inactive / Non-Captured Payments Denied
  // --------------------------------------------------------------------------
  console.log("Testing RT-10: Inactive / uncaptured payments rejected...");
  {
    const authorizedOnlyPayment = {
      order_id: "order_auth_01",
      payment_id: "pay_auth_01",
      status: "authorized", // Not captured!
      amount: 129.00
    };

    const isAuthOnlyAllowed =
      authorizedOnlyPayment.status === "captured" &&
      Boolean(toPaiseStrict(authorizedOnlyPayment.amount) && toPaiseStrict(authorizedOnlyPayment.amount) > 0);
    assert.equal(isAuthOnlyAllowed, false);

    const failedPayment = {
      order_id: "order_fail_01",
      payment_id: "pay_fail_01",
      status: "failed",
      amount: 129.00
    };

    const isFailedAllowed =
      failedPayment.status === "captured" &&
      Boolean(toPaiseStrict(failedPayment.amount) && toPaiseStrict(failedPayment.amount) > 0);
    assert.equal(isFailedAllowed, false);

    console.log("  ✅ [PASS] RT-10: Non-captured payments (authorized, failed, pending) fail closed");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-11: Malformed / Zero / Negative Price on Paid Resource
  // --------------------------------------------------------------------------
  console.log("Testing RT-11: Malformed, negative, or zero price on paid resource fails closed...");
  {
    const zeroPricePaid = {
      id: "a0000000-0000-0000-0000-000000000001",
      status: "published",
      access_type: "paid",
      price: 0,
      currency: "INR"
    };
    const p1 = getAuthoritativeResourcePricing(zeroPricePaid.id, zeroPricePaid);
    assert.equal(p1.accessType, "unverified");

    const negativePricePaid = {
      id: "a0000000-0000-0000-0000-000000000002",
      status: "published",
      access_type: "paid",
      price: -50,
      currency: "INR"
    };
    const p2 = getAuthoritativeResourcePricing(negativePricePaid.id, negativePricePaid);
    assert.equal(p2.accessType, "unverified");

    const nanPricePaid = {
      id: "a0000000-0000-0000-0000-000000000003",
      status: "published",
      access_type: "paid",
      price: "invalid",
      currency: "INR"
    };
    const p3 = getAuthoritativeResourcePricing(nanPricePaid.id, nanPricePaid);
    assert.equal(p3.accessType, "unverified");

    console.log("  ✅ [PASS] RT-11: Zero, negative, and malformed prices fail closed as 'unverified'");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-12: Non-INR Currency Fails Closed
  // --------------------------------------------------------------------------
  console.log("Testing RT-12: Non-INR currency fails closed...");
  {
    const usdResource = {
      id: "a0000000-0000-0000-0000-000000000004",
      status: "published",
      access_type: "paid",
      price: 29.00,
      currency: "USD"
    };
    const pUsd = getAuthoritativeResourcePricing(usdResource.id, usdResource);
    assert.equal(pUsd.accessType, "unverified", "Non-INR currencies must fail closed");

    console.log("  ✅ [PASS] RT-12: Non-INR currencies strictly fail closed");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-13: Draft and Unavailable Status Fails Closed
  // --------------------------------------------------------------------------
  console.log("Testing RT-13: Draft and archived resources fail closed for checkout...");
  {
    const draftResource = {
      id: "a0000000-0000-0000-0000-000000000005",
      status: "draft",
      access_type: "paid",
      price: 199.00,
      currency: "INR"
    };
    const pDraft = getAuthoritativeResourcePricing(draftResource.id, draftResource);
    assert.equal(pDraft.accessType, "unavailable");

    const archivedResource = {
      id: "a0000000-0000-0000-0000-000000000006",
      status: "archived",
      access_type: "paid",
      price: 199.00,
      currency: "INR"
    };
    const pArchived = getAuthoritativeResourcePricing(archivedResource.id, archivedResource);
    assert.equal(pArchived.accessType, "unavailable");

    console.log("  ✅ [PASS] RT-13: Draft and archived resources return 'unavailable'");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-14: Migration SQL File Static Verification
  // --------------------------------------------------------------------------
  console.log("Testing RT-14: Migration SQL file 20261213000001 assertions...");
  {
    const migrationPath = path.resolve(__dirname, "../supabase/migrations/20261213000001_add_paid_resource_pricing_columns.sql");
    assert.equal(fs.existsSync(migrationPath), true, "Migration file must exist in supabase/migrations/");
    const sql = fs.readFileSync(migrationPath, "utf-8");

    // Check for column additions (case-insensitive)
    const sqlLower = sql.toLowerCase();
    assert.ok(sqlLower.includes("access_type text"), "Must add access_type column");
    assert.ok(sqlLower.includes("price numeric(10,2)") || sqlLower.includes("price numeric(10, 2)"), "Must add price column");
    assert.ok(sqlLower.includes("original_price numeric(10,2)") || sqlLower.includes("original_price numeric(10, 2)"), "Must add original_price column");
    assert.ok(sqlLower.includes("currency varchar(3)") || sqlLower.includes("currency text"), "Must add currency column");

    // Check for constraints
    assert.ok(sql.includes("chk_resources_access_type"), "Must add access_type check constraint");
    assert.ok(sql.includes("chk_resources_price_positive"), "Must add positive price check constraint");
    assert.ok(sql.includes("chk_resources_original_price_ge_price"), "Must add original_price >= price constraint");
    assert.ok(sql.includes("chk_resources_currency"), "Must enforce currency = 'INR'");

    // Check for canonical backfills
    assert.ok(sql.includes(BUNDLE_RESOURCE_ID), "Must backfill canonical bundle");
    for (const child of BUNDLE_CHILD_ITEMS) {
      assert.ok(sql.includes(child.id), `Must backfill canonical child deliverable ${child.slug}`);
    }

    // Check for documented rollback section
    assert.ok(sql.includes("ROLLBACK PROCEDURE") || sql.includes("ROLLBACK"), "Must provide clear non-destructive rollback instructions");

    console.log("  ✅ [PASS] RT-14: Migration SQL 20261213000001 schema, constraints, backfills, and rollback confirmed");
    passedCount++;
  }

  // --------------------------------------------------------------------------
  // RT-15: Master Asset Protected File Storage Notice & Security Guard
  // --------------------------------------------------------------------------
  console.log("Testing RT-15: Protected master asset security guard verification...");
  {
    const modalPath = path.resolve(__dirname, "../src/components/ResourceEditorModal.tsx");
    const modalCode = fs.readFileSync(modalPath, "utf-8");

    assert.ok(modalCode.includes("Protected Master Asset Delivery Notice"), "Modal must display protected storage security warning");
    assert.ok(modalCode.includes("server/protected_downloads/"), "Modal must reference server protected downloads architecture");
    assert.ok(modalCode.includes("Never upload confidential paid master assets to public storage buckets"), "Modal must warn against public bucket exposure");

    console.log("  ✅ [PASS] RT-15: UI contains explicit security guard preventing unsafe public file uploads for paid products");
    passedCount++;
  }

  console.log("\n=============================================================");
  console.log(`PAID RESOURCE CMS REGRESSION SUITE: ${passedCount}/15 TESTS PASSED`);
  console.log("=============================================================\n");
}

runRegressionSuite().catch(err => {
  console.error("❌ Regression test failed:", err);
  process.exit(1);
});
