// Open pages served by the portable launcher in headless Chromium and report,
// as JSON, what each page shows once its model is loaded, and any page errors.
// Usage: node tests/exe_smoke.cjs OUT.json URL [URL ...]
const fs = require('node:fs');
const { chromium } = require('playwright');

const [out, ...urls] = process.argv.slice(2);

(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
  const res = { pages: [] };
  try {
    for (const url of urls) {
      const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      const r = { url, errors: [] };
      page.on('pageerror', (e) => r.errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error') r.errors.push(m.text()); });
      const t0 = Date.now();
      await page.goto(url);
      await page.waitForFunction(() => document.getElementById('busy').hidden
        && (/nodes|failed/.test(document.getElementById('status').textContent) || document.getElementById('drop-hint')),
      null, { timeout: 120000 });
      r.ms = Date.now() - t0;
      r.status = await page.$eval('#status', (e) => e.textContent);
      r.title = await page.title();
      r.dropHint = !!(await page.$('#drop-hint'));
      r.exe = await page.evaluate(() => window.SEISMOVIEW_EXE || null);
      res.pages.push(r);
    }
  } catch (e) {
    res.error = String(e);
  }
  fs.writeFileSync(out, JSON.stringify(res, null, 1));
  await browser.close();
})();
