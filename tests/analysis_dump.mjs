// Run seismoview/web/analysis.js on a model file (via the browser parser) or on a
// geometry JSON file, and print a summary as JSON.
// Usage: node tests/analysis_dump.mjs FILE [UP]
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
const A = await import('../seismoview/web/analysis.js');
const [file, up = 'z'] = process.argv.slice(2);
let G;
if (file.endsWith('.json')) G = JSON.parse(readFileSync(file, 'utf8'));
else {
  const { openLocalFile } = await import('../seismoview/web/local/backend.js');
  const buf = readFileSync(file);
  G = (await openLocalFile({ name: basename(file), size: buf.length,
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) })).geo;
}
const ui = A.upIndex(up);
const mk = A.memberKinds(G, ui), geom = A.memberKinds(G, ui, []);
const lv = A.detectLevels(G, ui);
const out = {
  kinds: Object.fromEntries(mk.kinds.map((k) => [k.name, [k.n, k.guessed]])),
  geometry_kinds: Object.fromEntries(geom.kinds.map((k) => [k.name, k.n])),
  kind_of: Array.from(mk.kind, (i) => mk.kinds[i].name),
  levels: lv.levels, level_source: lv.source,
  grids: A.detectGrids(G, ui),
  checks: Object.fromEntries(A.modelChecks(G, ui, mk).map((c) => [c.title, c.elems])),
  cut: A.prismCut([0, 0, 0], [0, 0, 4], [[-1, -0.5, 0], [1, -0.5, 0], [1, 0.5, 0], [-1, 0.5, 0]], [0, 0, 1], 1),
  prefix: [A.prefixMatch('WL12', 'WL'), A.prefixMatch('RAMP1', 'RA'), A.prefixMatch('M_LEVEL_01', 'M_LEVEL_'), A.prefixMatch('wl3', 'WL')],
};
process.stdout.write(JSON.stringify(out));
