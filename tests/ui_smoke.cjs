// Smoke test of the browser-only viewer (standalone.html) in headless Chromium:
// load a model, use the views, ranges, selection, definitions and checks, and
// report what the page shows and any page errors, as JSON.
// Usage: node tests/ui_smoke.cjs MODEL OUT.json
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const WEB = path.resolve(__dirname, '..', 'seismoview', 'web');
const [model, out] = process.argv.slice(2);
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' };

const server = http.createServer((req, res) => {
  let url = decodeURIComponent(req.url.split('?')[0]);
  if (url === '/') url = '/standalone.html';
  const p = path.join(WEB, url);
  if (!p.startsWith(WEB) || !fs.existsSync(p)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});

server.listen(0, '127.0.0.1', async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
  const res = { errors: [] };
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.on('pageerror', (e) => res.errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') res.errors.push(m.text()); });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.setInputFiles('#file-input', model);
    await page.waitForFunction(() => document.getElementById('busy').hidden
      && /nodes|failed/.test(document.getElementById('status').textContent), null, { timeout: 120000 });
    const text = (sel) => page.$eval(sel, (e) => e.innerText);
    res.status = await text('#status');
    await page.click('#mode-btns [data-mode=solid]');
    await page.click('[data-proj=ortho]');
    await page.click('[data-view=top]');
    await page.click('[data-view=iso]');
    await page.click('[data-tab=levels]');
    res.levels = await page.$$eval('#levels tr', (rows) => rows.slice(1).map((r) => [r.querySelector('input').value, r.cells[1].innerText]));
    const plans = await page.$$('#levels button');
    if (plans.length) {
      await plans[2 * Math.min(plans.length / 2 - 1, 10)].click();
      res.plan = [await text('#vb-title'), await text('#vb-sub'), await text('#range-note')];
      await page.keyboard.press('PageDown');
      res.planDown = await page.$eval('#plan-level', (s) => s.selectedOptions[0]?.text);
      await page.click('#vb-exit');
    }
    const grid = await page.$('#grids .gridbtns button');
    if (grid) { await grid.click(); res.elevation = await text('#vb-sub'); await page.click('#vb-exit'); }
    res.rangeAfterExit = await text('#range-note');
    // select all shown, isolate, hide, show all, back
    await page.click('#canvas', { position: { x: 5, y: 5 } });
    await page.keyboard.press('Control+a');
    res.all = await text('#sel-count');
    await page.keyboard.press('i');
    res.isolated = await text('#sel-count');
    await page.keyboard.press('h');
    res.hidden = await text('#sel-count');
    await page.keyboard.press('u');
    await page.keyboard.press('b');
    res.back = await text('#sel-count');
    await page.keyboard.press('u');
    await page.keyboard.press('Escape');
    // crossing box over the whole view
    const box = await page.$eval('#canvas', (c) => { const r = c.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
    await page.mouse.move(box[0] + box[2] - 3, box[1] + 3);
    await page.keyboard.down('Shift');
    await page.mouse.down();
    await page.mouse.move(box[0] + 3, box[1] + box[3] - 3, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    res.box = await text('#sel-count');
    res.summary = (await text('#props')).slice(0, 200);
    // definitions
    await page.click('[data-tab=defs]');
    res.defs = await text('#defs-list');
    const first = await page.$('#defs-list button:not([disabled])');
    if (first) {
      await first.click();
      await page.click('#drawer-table tbody tr');
      await page.waitForFunction(() => !/Loading/.test(document.getElementById('props').innerText));
      res.defTitle = await page.$eval('#props-title', (e) => e.textContent);
      res.defActions = await page.$$eval('#props .actions button', (b) => b.map((x) => x.innerText));
      await page.click('#drawer-close');
    }
    await page.click('[data-tab=checks]');
    res.checks = await page.$$eval('#checks .check', (cs) => cs.map((c) => c.querySelector('.ct').innerText.replace(/\s+/g, ' ')));
    await page.click('[data-tab=display]');
    await page.selectOption('#label-mode', 'elem');
    await page.waitForTimeout(200);
    res.labels = await text('#label-note');
    await page.selectOption('#slab-mode', 'see');
    await page.check('#sym-through');
    await page.click('#btn-prefixes');
    res.prefixRows = await page.$$eval('#prefix-rows tr', (r) => r.length);
    await page.click('#prefix-dlg button[value=cancel]');
    await page.click('[data-proj=persp]');
    await page.waitForTimeout(200);
  } catch (e) {
    res.errors.push('driver: ' + e.message);
  } finally {
    fs.writeFileSync(out, JSON.stringify(res));
    await browser.close();
    server.close();
  }
});
