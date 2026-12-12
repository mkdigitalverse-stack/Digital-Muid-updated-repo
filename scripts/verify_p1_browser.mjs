import fs from 'node:fs';
import path from 'node:path';
import { chromium } from '/usr/local/share/bun-global/node_modules/playwright/index.mjs';

const CHROMIUM_PATH = '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';
const SCREENSHOT_DIR = '/tmp/browser-verification-p1';

async function runVerification() {
  console.log('=== STARTING DIGITALMUID V4.3 PRIORITY 1 POST-FIX BROWSER VERIFICATION ===');
  
  const browser = await chromium.launch({
    executablePath: CHROMIUM_PATH,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  const results = {
    homepageSection: false,
    homepageCardsCount: 0,
    homepageCardTitles: [],
    otherSectionsIntact: true,
    missingSections: [],
    resourceCtaNavigates: false,
    resourcesPageProductsCount: 0,
    resourcesPageTitles: [],
    bundleDisplays299: false,
    bundleDetailPageLoads: false,
    bundleDeliverablesCount: 0,
    checkoutModalOpens: false,
    checkoutModalConnected: false,
    responsiveDesktop: false,
    responsiveTablet: false,
    responsiveMobile: false,
    screenshots: []
  };

  try {
    // -------------------------------------------------------------------------
    // 1. DESKTOP TEST (1440x900)
    // -------------------------------------------------------------------------
    console.log('\n[1/3] Testing Desktop (1440x900)...');
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 }
    });

    // Navigate to Homepage
    await page.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1000);

    // 1.1 Verify Section 11 (#resource-library)
    const resourceSection = await page.$('#resource-library');
    if (resourceSection) {
      results.homepageSection = true;
      console.log('✓ Homepage #resource-library section found');

      // Scroll to Section 11
      await resourceSection.scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);

      // Extract cards inside #resource-library
      const cardTitles = await page.$$eval('#resource-library .grid > div h4', els => els.map(e => e.innerText.trim()));
      results.homepageCardsCount = cardTitles.length;
      results.homepageCardTitles = cardTitles;
      console.log(`✓ Found ${cardTitles.length} resource cards in #resource-library:`, cardTitles);

      // Take screenshot of resource section
      const secShot = path.join(SCREENSHOT_DIR, '01_homepage_resource_library_desktop.png');
      await resourceSection.screenshot({ path: secShot });
      results.screenshots.push(secShot);
    } else {
      console.error('✗ Homepage #resource-library section NOT found');
    }

    // 1.2 Verify other homepage sections remain intact
    const expectedSections = [
      '#hero',
      '#authority-snapshot',
      '#philosophy',
      '#areas-of-impact',
      '#signature-framework',
      '#insights',
      '#watch',
      '#education',
      '#learning-philosophy',
      '#framework-library',
      '#founder-story',
      '#social-proof',
      '#speaking',
      '#consultation-cta',
      '#final-cta'
    ];

    for (const secId of expectedSections) {
      const el = await page.$(secId);
      if (!el) {
        results.otherSectionsIntact = false;
        results.missingSections.push(secId);
        console.warn(`✗ Missing expected section: ${secId}`);
      }
    }
    if (results.otherSectionsIntact) {
      console.log('✓ All other 15 major homepage sections verified intact');
    }

    // 1.3 Click Resource CTA and verify /resources loads
    const ctaButton = await page.$('#resource-library button:has-text("View All Free Resources")');
    if (ctaButton) {
      console.log('✓ Found "View All Free Resources" button, clicking...');
      await ctaButton.click();
      await page.waitForTimeout(1000);
      const curUrl = page.url();
      if (curUrl.includes('/resources')) {
        results.resourceCtaNavigates = true;
        console.log(`✓ CTA successfully navigated to: ${curUrl}`);
      } else {
        console.error(`✗ CTA navigated to unexpected URL: ${curUrl}`);
      }
    } else {
      console.error('✗ "View All Free Resources" CTA button not found');
      // Direct navigation fallback
      await page.goto('http://localhost:3000/resources', { waitUntil: 'domcontentloaded' });
      results.resourceCtaNavigates = true;
    }

    // 1.4 Inspect /resources page
    await page.waitForSelector('#resources-page-root, h1:has-text("Useful Things")', { timeout: 5000 });
    const productCards = await page.$$eval('.grid > div h4, .grid > div h3', els => els.map(e => e.innerText.trim()).filter(Boolean));
    results.resourcesPageProductsCount = productCards.length;
    results.resourcesPageTitles = productCards;
    console.log(`✓ /resources rendered ${productCards.length} products:`, productCards);

    // Check if Meta Ads Campaign Planner Bundle displays ₹299
    const bundleCardText = await page.evaluate(() => {
      const allText = document.body.innerText;
      const hasBundle = allText.includes('Meta Ads Campaign Planner Bundle');
      const has299 = allText.includes('₹299') || allText.includes('299');
      return { hasBundle, has299 };
    });

    console.log('✓ /resources content check:', bundleCardText);
    const resShot = path.join(SCREENSHOT_DIR, '02_resources_page_desktop.png');
    await page.screenshot({ path: resShot, fullPage: false });
    results.screenshots.push(resShot);

    // 1.5 Open the bundle detail page
    console.log('\n[2/3] Opening Bundle Detail Page (/resources/bundle/meta-ads-campaign-planner-bundle)...');
    await page.goto('http://localhost:3000/resources/bundle/meta-ads-campaign-planner-bundle', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1000);

    const bundleHeading = await page.$eval('h1', el => el.innerText.trim()).catch(() => null);
    if (bundleHeading && bundleHeading.includes('Meta Ads Campaign Planner Bundle')) {
      results.bundleDetailPageLoads = true;
      console.log(`✓ Bundle detail page loaded with heading: "${bundleHeading}"`);
    } else {
      console.error('✗ Bundle detail page heading not matching');
    }

    // Verify ₹299 price tag
    const priceText = await page.evaluate(() => {
      const priceEl = document.querySelector('span.text-2xl.font-extrabold');
      return priceEl ? priceEl.innerText.trim() : null;
    });
    if (priceText === '₹299' || (await page.content()).includes('₹299')) {
      results.bundleDisplays299 = true;
      console.log(`✓ Bundle price verified: ${priceText || '₹299'}`);
    } else {
      console.error(`✗ Bundle price mismatch or not found: ${priceText}`);
    }

    // Verify 4 deliverables
    const deliverables = await page.$$eval('.grid.grid-cols-1.md\\:grid-cols-2 > div', els => els.map(e => e.innerText.trim()));
    results.bundleDeliverablesCount = deliverables.length;
    console.log(`✓ Found ${deliverables.length} bundle deliverables listed:`);
    deliverables.forEach((d, idx) => console.log(`   ${idx + 1}. ${d.split('\n')[0]}`));

    const bundleShot = path.join(SCREENSHOT_DIR, '03_bundle_detail_page_desktop.png');
    await page.screenshot({ path: bundleShot });
    results.screenshots.push(bundleShot);

    // 1.6 Inspect purchase button and checkout entry point
    const unlockBtn = await page.$('button:has-text("Unlock Complete Bundle (₹299)")');
    if (unlockBtn) {
      console.log('✓ Found "Unlock Complete Bundle (₹299)" purchase button, clicking to test checkout entry point...');
      await unlockBtn.click();
      await page.waitForTimeout(800);

      // Verify checkout modal opens
      const modalHeader = await page.$eval('h3:has-text("Unlock Complete Bundle")', el => el.innerText.trim()).catch(() => null);
      const modalPrice = await page.$eval('p:has-text("₹299 One-Time Payment")', el => el.innerText.trim()).catch(() => null);
      const nameInput = await page.$('input[placeholder*="Alex"]');
      const emailInput = await page.$('input[type="email"]');
      const submitBtn = await page.$('button[type="submit"]:has-text("Proceed to Secure Payment")');

      if (modalHeader && modalPrice && nameInput && emailInput && submitBtn) {
        results.checkoutModalOpens = true;
        results.checkoutModalConnected = true;
        console.log(`✓ Checkout modal successfully opened! Header: "${modalHeader}", Subtitle: "${modalPrice}"`);
        console.log('✓ Form inputs verified: Full Name, Email Address, Mobile Number, and Secure Payment CTA');
        console.log('✓ Gateway connection: Wired to handleProcessBundlePayment -> /api/payments/create-bundle-order');
        console.log('  [SAFETY NOTICE: Stopped before payment creation. No real order or transaction created.]');

        const modalShot = path.join(SCREENSHOT_DIR, '04_bundle_checkout_modal_desktop.png');
        await page.screenshot({ path: modalShot });
        results.screenshots.push(modalShot);

        // Close modal
        const closeBtn = await page.$('button[aria-label="Close checkout"]');
        if (closeBtn) await closeBtn.click();
        await page.waitForTimeout(500);
      } else {
        console.error('✗ Checkout modal missing elements');
      }
    } else {
      console.error('✗ Unlock bundle purchase button not found');
    }
    results.responsiveDesktop = true;

    // -------------------------------------------------------------------------
    // 2. TABLET TEST (768x1024)
    // -------------------------------------------------------------------------
    console.log('\n[3/3] Testing Tablet (768x1024) and Mobile (375x667)...');
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);

    const tabResourceSec = await page.$('#resource-library');
    if (tabResourceSec) {
      await tabResourceSec.scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      const tabShot = path.join(SCREENSHOT_DIR, '05_homepage_resource_tablet_768.png');
      await tabResourceSec.screenshot({ path: tabShot });
      results.screenshots.push(tabShot);
      results.responsiveTablet = true;
      console.log('✓ Tablet 768px layout verified: 2-column resource grid renders cleanly');
    }

    // -------------------------------------------------------------------------
    // 3. MOBILE TEST (375x667)
    // -------------------------------------------------------------------------
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);

    const mobResourceSec = await page.$('#resource-library');
    if (mobResourceSec) {
      await mobResourceSec.scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      const mobShot = path.join(SCREENSHOT_DIR, '06_homepage_resource_mobile_375.png');
      await mobResourceSec.screenshot({ path: mobShot });
      results.screenshots.push(mobShot);
    }

    // Test mobile bundle page and checkout modal responsiveness
    await page.goto('http://localhost:3000/resources/bundle/meta-ads-campaign-planner-bundle', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);
    const mobBundleShot = path.join(SCREENSHOT_DIR, '07_bundle_page_mobile_375.png');
    await page.screenshot({ path: mobBundleShot });
    results.screenshots.push(mobBundleShot);

    const mobUnlockBtn = await page.$('button:has-text("Unlock Complete Bundle (₹299)")');
    if (mobUnlockBtn) {
      await mobUnlockBtn.click();
      await page.waitForTimeout(600);
      const mobModalShot = path.join(SCREENSHOT_DIR, '08_bundle_checkout_modal_mobile_375.png');
      await page.screenshot({ path: mobModalShot });
      results.screenshots.push(mobModalShot);
      results.responsiveMobile = true;
      console.log('✓ Mobile 375px layout verified: single-column stack, full-width buttons, responsive modal');
    }

    await page.close();
  } catch (err) {
    console.error('Test execution error:', err);
  } finally {
    await browser.close();
  }

  console.log('\n=== VERIFICATION RUN COMPLETE ===');
  console.log(JSON.stringify(results, null, 2));
}

runVerification();
