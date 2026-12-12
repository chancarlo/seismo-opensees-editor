// Like js_dump.mjs, but runs the browser parser inside headless Chromium (needed
// for XML files: Node has no DOMParser).  Uses the pre-installed Playwright.
// Usage: node tests/js_dump_browser.cjs FILE OUT.json NODES ELEMENTS CONSTRAINTS LOADS
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const [file, out, nidx = '', eidx = '', cidx = '', lidx = ''] = process.argv.slice(2);
const TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html' };

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  if (url === '/__model') { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); fs.createReadStream(file).pipe(res); return; }
  if (url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>dump</title>'); return; }
  const p = path.join(ROOT, url);
  if (!p.startsWith(ROOT) || !fs.existsSync(p)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});

server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    const json = await page.evaluate(async ([name, nidx, eidx, cidx, lidx]) => {
      const { openLocalFile } = await import('/seismoview/web/local/backend.js');
      const buf = await (await fetch('/__model')).arrayBuffer();
      const m = await openLocalFile({ name, size: buf.byteLength, arrayBuffer: async () => buf });
      const g = m.geo;
      g.nodes.xyz = Array.from(g.nodes.xyz);
      const ids = (s) => s.split(',').filter(Boolean).map(Number);
      const res = { geo: g, nodes: {}, elements: {}, tables: {}, constraints: {}, loads: {}, defs: {} };
      for (const i of ids(nidx)) res.nodes[i] = m.details('node', i);
      for (const i of ids(eidx)) res.elements[i] = m.details('element', i);
      for (const t of g.tables) res.tables[t] = m.table(t);
      for (const i of ids(cidx)) if (i < g.constraints.master.length) res.constraints[i] = m.details('constraint', i);
      for (const i of ids(lidx)) if (i < g.loads.node.length) res.loads[i] = m.details('load', i);
      res.defs = {}; for (const k of Object.keys(g.defs || {})) { res.defs[k] = {}; const n = g.defs[k].names.length; for (const i of [0, 1, n - 1]) if (i >= 0 && i < n) res.defs[k][i] = m.details(k, i); }
      return JSON.stringify(res);
    }, [path.basename(file), nidx, eidx, cidx, lidx]);
    fs.writeFileSync(out, json);
  } finally {
    await browser.close();
    server.close();
  }
});
