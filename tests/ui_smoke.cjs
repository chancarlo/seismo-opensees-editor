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
    // levels: listed top first; rows are plan links
    res.levels = await page.$$eval('#levels tr[data-k]', (rows) => rows.sort((a, b) => a.dataset.k - b.dataset.k)
      .map((r) => [r.cells[0].innerText.trim(), r.cells[1].innerText.trim()]));
    res.levelsTopFirst = await page.$$eval('#levels tr[data-k]', (rows) => rows.map((r) => +r.dataset.k));
    await page.check('#level-edit');
    res.editInputs = await page.$$eval('#levels tr[data-k] input', (i) => i.length);
    await page.uncheck('#level-edit');
    res.pickerOptions = await page.$$eval('#plan-pick option', (o) => o.length);
    if (res.levels.length) {
      await page.click(`#levels tr[data-k="${Math.min(res.levels.length - 1, 10)}"]`);
      res.plan = [await text('#vb-title'), await text('#vb-sub'), await text('#range-note')];
      res.planProj = await page.$eval('[data-proj].on', (e) => e.dataset.proj);
      res.planStrip = await page.$eval('#levelstrip', (e) => (e.hidden ? null : e.querySelector('.on b')?.textContent));
      res.planLegend = await text('#planlegend');
      // mouse: the middle button pans (still a plan); a left drag turns the storey into 3D
      const cb = await page.$eval('#canvas', (c) => { const r = c.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
      await page.mouse.move(cb[0], cb[1]); await page.mouse.down({ button: 'middle' });
      await page.mouse.move(cb[0] + 60, cb[1] + 30, { steps: 5 }); await page.mouse.up({ button: 'middle' });
      res.afterMiddle = await text('#vb-title');
      await page.mouse.move(cb[0], cb[1]); await page.mouse.down();
      await page.mouse.move(cb[0] + 30, cb[1] - 100, { steps: 8 }); await page.mouse.up();
      res.afterDrag = [await text('#vb-title'), await page.$eval('#plan-top', (e) => e.hidden)];
      await page.keyboard.press('PageDown');
      res.planDown = await page.$eval('#plan-level', (s) => s.selectedOptions[0]?.text);
      res.afterDragDown = await text('#vb-title');
      await page.click('#plan-top');
      res.afterPlanTop = await text('#vb-title');
      await page.selectOption('#plan-pick', '0');
      res.planPicked = await page.$eval('#plan-level', (s) => s.selectedOptions[0]?.text);
      await page.click('#vb-exit');
      res.stripAfterExit = await page.$eval('#levelstrip', (e) => e.hidden);
    }
    const grid = await page.$('#grids .gridbtns button');
    if (grid) { await grid.click(); res.elevation = await text('#vb-sub'); await page.click('#vb-exit'); }
    res.rangeAfterExit = await text('#range-note');
    // element summaries (names given on the command line)
    res.elems = {};
    for (const name of (process.argv[4] || '').split(',').filter(Boolean)) {
      await page.fill('#search', name);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !/Loading/.test(document.getElementById('props').innerText));
      res.elems[name] = {
        title: await page.$eval('#props-title', (e) => e.textContent),
        heads: await page.$$eval('#props > h3', (h) => h.map((x) => x.textContent)),
        text: await page.$eval('#props', (e) => [...e.children].filter((c) => c.tagName !== 'DETAILS').map((c) => c.innerText).join('\n')),
        raw: await page.$$eval('#props > details.raw', (d) => d.length),
      };
    }
    // reference E: set the first row of a member type, then read an element's modifiers
    if (process.argv[5]) {
      const [kind, E, elem] = process.argv[5].split(':');
      await page.click('[data-tab=display]');
      await page.click('#btn-refe');
      res.refeRows = await page.$$eval('#refe-rows tr', (r) => r.map((x) => [x.querySelector('.rk').value, x.querySelector('.re').value, x.querySelector('.n').textContent]));
      await page.$$eval('#refe-rows tr', (rows, [k, v]) => {
        const tr = rows.find((x) => x.querySelector('.rk').value === k);
        const inp = tr.querySelector('.re'); inp.value = v; inp.dispatchEvent(new Event('change', { bubbles: true }));
      }, [kind, E]);
      await page.click('#refe-dlg button[value=save]');
      await page.fill('#search', elem);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !/Loading/.test(document.getElementById('props').innerText));
      res.refeAfter = await page.$$eval('.stiffbox table.stiff tbody tr', (r) => r.map((x) => [...x.cells].map((c) => c.innerText)));
      res.refeRowText = await page.$$eval('#props tr', (r) => r.map((x) => x.innerText).find((t) => /^reference E/.test(t)) || '');
    }
    await page.keyboard.press('Escape');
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
