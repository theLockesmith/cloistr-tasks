'use strict';
// Runs after the shared smoke script in CI (see .gitlab-ci.yml), against the
// built image started with staging values.
//
//   1. The page shows no #cloistr-config-error. @cloistr/ui and collab-common
//      fail closed, and some missing values only raise that banner.
//   2. Every Cloistr link on the signed-out page, including the open Apps menu,
//      stays on the configured base domain. They used to go to production from staging.
const { chromium } = require('playwright');

const URL_ = process.env.SMOKE_URL || 'http://appundertest:8080';
const BASE = process.env.CLOISTR_BASE_DOMAIN;

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  try {
    if (!BASE) throw new Error('CLOISTR_BASE_DOMAIN is not set for this job');
    const page = await browser.newPage();
    await page.goto(URL_, { waitUntil: 'networkidle', timeout: 30000 });
    const apps = page.getByRole('button', { name: 'Apps' });
    const banner = page.locator('#cloistr-config-error');
    await apps.or(banner).first().waitFor({ timeout: 30000 });
    await page.waitForTimeout(2000);
    if (await banner.count()) throw new Error(`page shows the config error: ${await banner.innerText()}`);

    // The sign-in dialog covers the header, so click through the DOM.
    await apps.evaluate((b) => b.click());
    await page.waitForFunction(() => document.querySelectorAll('a[href]').length > 5, null, { timeout: 10000 });
    const hrefs = await page.$$eval('a[href]', (as) => as.map((a) => a.href));
    const cloistr = hrefs.filter((h) => /(^|\.)cloistr\.xyz$/.test(new URL(h).hostname));
    const strays = cloistr.filter((h) => { const n = new URL(h).hostname; return n !== BASE && !n.endsWith(`.${BASE}`); });
    if (strays.length) throw new Error(`links leave ${BASE}: ${[...new Set(strays)].join(', ')}`);
    console.log(`[smoke] PASS: no config error, and all ${cloistr.length} Cloistr links stay on ${BASE}`);
  } catch (err) {
    console.error(`[smoke] FAIL: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
