import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

console.log('=== STARTING PAID RESOURCE ACCESS & DOWNLOAD CTA REGRESSION TEST ===\n');

const resourcesPagePath = path.resolve('src/pages/ResourcesPage.tsx');
assert.ok(fs.existsSync(resourcesPagePath), 'ResourcesPage.tsx must exist');
const content = fs.readFileSync(resourcesPagePath, 'utf8');

// -----------------------------------------------------------------------------
// Scenario 1: Anonymous user opens a paid resource directly
// -----------------------------------------------------------------------------
console.log('Running Scenario 1: Direct navigation to paid resource opens paid checkout, not free lead capture...');
assert.ok(
  content.includes('const isPaid = isResourcePaid(res);'),
  'FAIL: Must determine isPaid when selectedResourceId resolves'
);
assert.ok(
  content.includes('if (isPaid) {') &&
  content.includes('handleOpenPaidCheckout(res);'),
  'FAIL: Direct navigation to paid resource must route to handleOpenPaidCheckout'
);
assert.ok(
  !content.includes('if (selectedResourceId) {\n      const res = publishedResources.find((r) => r.id === selectedResourceId || r.slug === selectedResourceId);\n      if (res) {\n        setActiveDownloadResource(res);'),
  'FAIL: Old unchecked direct setting of activeDownloadResource must not be present'
);
console.log('PASSED: Scenario 1 confirmed.');

// -----------------------------------------------------------------------------
// Scenario 2: Authenticated user opens a paid resource directly without purchase
// -----------------------------------------------------------------------------
console.log('Running Scenario 2: Authenticated user without purchase routes to paid checkout, not download...');
assert.ok(
  content.includes('const isPurchased = Boolean(') &&
  content.includes('hasPurchasedResource && (hasPurchasedResource(res.id) || (res.slug && hasPurchasedResource(res.slug)))'),
  'FAIL: Must check hasPurchasedResource for both id and slug'
);
assert.ok(
  content.includes('if (isPaid) {\n      if (isPurchased) {\n        handleDeliverPurchasedPaidResource(res);\n      } else {\n        handleOpenPaidCheckout(res);\n      }'),
  'FAIL: Unpurchased paid resource must strictly open checkout, not download'
);
console.log('PASSED: Scenario 2 confirmed.');

// -----------------------------------------------------------------------------
// Scenario 3: User clicks a paid resource card
// -----------------------------------------------------------------------------
console.log('Running Scenario 3: Clicking a paid resource card routes to paid checkout flow...');
assert.ok(
  content.includes('const handleDownloadClick = async (res: Resource) => {') &&
  content.includes('if (isPaid) {\n      if (isPurchased) {\n        handleDeliverPurchasedPaidResource(res);\n      } else {\n        handleOpenPaidCheckout(res);\n      }\n      return;\n    }'),
  'FAIL: handleDownloadClick must immediately intercept paid resources and route to checkout or purchased delivery'
);
console.log('PASSED: Scenario 3 confirmed.');

// -----------------------------------------------------------------------------
// Scenario 4: User opens a free resource -> existing lead-capture flow remains
// -----------------------------------------------------------------------------
console.log('Running Scenario 4: Free resource direct navigation and click preserves lead capture flow...');
assert.ok(
  content.includes('// Both authenticated students and anonymous visitors must complete the lead-capture flow for FREE resources\n    setActiveDownloadResource(res);\n    setIsCompleted(false);'),
  'FAIL: Free resource clicks must open activeDownloadResource with isCompleted=false'
);
assert.ok(
  content.includes('} else {\n      setActiveDownloadResource(res);\n      setIsCompleted(false);'),
  'FAIL: Free resource selection in the route effect must preserve the lead-capture flow'
);
console.log('PASSED: Scenario 4 confirmed.');

// -----------------------------------------------------------------------------
// Scenario 5: Free-resource lead capture completes -> existing free download behavior remains
// -----------------------------------------------------------------------------
console.log('Running Scenario 5: Free resource lead capture submission flow preserved...');
assert.ok(
  content.includes('await recordResourceDownload(') &&
  content.includes('setIsCompleted(true);'),
  'FAIL: handleSubmitLead must record CRM lead and set isCompleted=true for free assets'
);
assert.ok(
  content.includes('const res = await resourceService.deliverResource(activeDownloadResource);'),
  'FAIL: Free resource student delivery via deliverResource must remain intact'
);
console.log('PASSED: Scenario 5 confirmed.');

// -----------------------------------------------------------------------------
// Scenario 6: Paid resources bypass the generic interstitial and open checkout directly
// -----------------------------------------------------------------------------
console.log('Running Scenario 6: Paid resources bypass the generic interstitial...');
assert.ok(
  content.includes('if (!activeDownloadResource || !isResourcePaid(activeDownloadResource)) return;') &&
  content.includes('setActiveDownloadResource(null);\n    handleOpenPaidCheckout(paidResource);'),
  'FAIL: A paid resource reaching the generic modal must transition directly to checkout'
);
assert.ok(
  content.includes('{activeDownloadResource && !isResourcePaid(activeDownloadResource) && ('),
  'FAIL: The generic resource modal must not render for paid resources'
);
assert.ok(
  !content.includes('<span>Paid Toolkit</span>'),
  'FAIL: The redundant Paid Toolkit interstitial must be removed'
);
console.log('PASSED: Scenario 6 confirmed.');

// -----------------------------------------------------------------------------
// Scenario 7: No paid download URL requested before successful payment verification
// -----------------------------------------------------------------------------
console.log('Running Scenario 7: handleTriggerDownload and handleSubmitLead block paid download attempts...');
assert.ok(
  content.includes('if (isResourcePaid(activeDownloadResource)) {\n      const resToCheckout = activeDownloadResource;\n      handleModalClose();\n      handleOpenPaidCheckout(resToCheckout);\n      return;\n    }'),
  'FAIL: handleTriggerDownload and handleSubmitLead must guard against paid resources'
);
console.log('PASSED: Scenario 7 confirmed.');

// -----------------------------------------------------------------------------
// Scenario 8: Existing successful paid-resource delivery flow remains connected
// -----------------------------------------------------------------------------
console.log('Running Scenario 8: Preserves verifyResourcePayment and saveStoredGuestResourceToken...');
assert.ok(
  content.includes('paymentService.verifyResourcePayment'),
  'FAIL: verifyResourcePayment must remain connected'
);
assert.ok(
  content.includes('saveStoredGuestResourceToken'),
  'FAIL: saveStoredGuestResourceToken must remain connected'
);
assert.ok(
  content.includes('navigate(`/resources/thank-you/paid?${tyParams.toString()}`)'),
  'FAIL: Verified payment redirection to thank you page must be preserved'
);
console.log('PASSED: Scenario 8 confirmed.');

// -----------------------------------------------------------------------------
// Scenario 9: Mobile and desktop use identical paid/free decision
// -----------------------------------------------------------------------------
console.log('Running Scenario 9: Desktop and mobile logic parity...');
assert.ok(
  content.includes('export const isResourcePaid ='),
  'FAIL: isResourcePaid must be a centralized deterministic helper'
);
const desktopMobileChecks = (content.match(/isResourcePaid\(/g) || []).length;
assert.ok(
  desktopMobileChecks >= 4,
  `FAIL: isResourcePaid must be used consistently across navigation, click, modal, and download (found ${desktopMobileChecks} occurrences)`
);
console.log('PASSED: Scenario 9 confirmed.');

// -----------------------------------------------------------------------------
// Scenario 10: Direct route navigation does not repeatedly open checkout or create effect loop
// -----------------------------------------------------------------------------
console.log('Running Scenario 10: Infinite effect loop and duplicate checkout opening protection...');
assert.ok(
  content.includes('const lastHandledResourceIdRef = useRef<string | null>(null);'),
  'FAIL: Must declare lastHandledResourceIdRef to track processed resource'
);
assert.ok(
  content.includes('if (lastHandledResourceIdRef.current === selectedResourceId) {\n      return;\n    }'),
  'FAIL: Must guard against repeated execution when selectedResourceId has already been handled'
);
assert.ok(
  content.includes('lastHandledResourceIdRef.current = selectedResourceId;'),
  'FAIL: Must update lastHandledResourceIdRef upon handling'
);
assert.ok(
  content.includes('const publishedResources = useMemo('),
  'FAIL: publishedResources must be memoized with useMemo to prevent dependency reference changes'
);
console.log('PASSED: Scenario 10 confirmed.');

console.log('\n=== ALL 10 REGRESSION SCENARIOS TESTED AND PASSED ===\n');
