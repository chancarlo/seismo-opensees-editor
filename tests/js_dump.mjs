// Dump what the browser parser produces for a file, for comparison with the Python reader.
// Usage: node tests/js_dump.mjs FILE OUT.json NODE_INDEXES ELEMENT_INDEXES
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
const { openLocalFile } = await import('../seismoview/web/local/backend.js');
const [file, out, nidx, eidx, cidx = '', lidx = ''] = process.argv.slice(2);
const buf = readFileSync(file);
const fakeFile = { name: basename(file), size: buf.length, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) };
const m = await openLocalFile(fakeFile);
const g = m.geo;
g.nodes.xyz = Array.from(g.nodes.xyz);
const res = { geo: g, nodes: {}, elements: {}, tables: {}, constraints: {}, loads: {} };
for (const i of nidx.split(',').filter(Boolean).map(Number)) res.nodes[i] = m.details('node', i);
for (const i of eidx.split(',').filter(Boolean).map(Number)) res.elements[i] = m.details('element', i);
for (const t of g.tables) res.tables[t] = m.table(t);
for (const i of cidx.split(',').filter(Boolean).map(Number)) if (i < g.constraints.master.length) res.constraints[i] = m.details('constraint', i);
for (const i of lidx.split(',').filter(Boolean).map(Number)) if (i < g.loads.node.length) res.loads[i] = m.details('load', i);
writeFileSync(out, JSON.stringify(res));
