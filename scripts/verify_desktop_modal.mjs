import path from 'node:path';
import { chromium } from '/usr/local/share/bun-global/node_modules/playwright/index.mjs';

const CHROMIUM_PATH = '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';
const SCREENSHOT_DIR = '/app/applet/tests/screenshots/p1_verification';

async function testDesktopModal() {
  const browser = await chromium.launch({
    executablePath: CHROMIUM_PATH,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto('http://localhost:3000/resources/bundle/meta-ads-campaign-planner-bundle', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1000);

  const unlockBtn = await page.$('button:has-text("Unlock Complete Bundle (₹299)")');
  console.log('Found unlock button:', !!unlockBtn);
  if (unlockBtn) {
    await unlockBtn.click();
    await page.waitForTimeout(800);
    const modalShot = path.join(SCREENSHOT_DIR, '04_bundle_checkout_modal_desktop.png');
    await page.screenshot({ path: modalShot });
    console.log('Saved desktop modal screenshot to', modalShot);
  }

  // Also verify all 16 homepage sections using exact IDs
  await page.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1000);

  const sectionIds = [
    'hero-section',
    'authority-snapshot',
    'philosophy-section',
    'areas-of-impact',
    'signature-framework',
    'insights-section',
    'watch-section',
    'education-section',
    'learning-philosophy',
    'framework-library',
    'resource-library',
    'founder-story',
    'social-proof',
    'speaking-section',
    'consultation-cta',
    'final-cta'
  ];

  const sectionStatus = {};
  for (const id of sectionIds) {
    const el = await page.$(`#${id}`);
    sectionStatus[id] = !!el;
  }
  console.log('All 16 homepage sections verification:', sectionStatus);

  await browser.close();
}

testDesktopModal().catch(console.error);
