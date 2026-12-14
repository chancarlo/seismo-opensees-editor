// Model analysis for the viewer: member types, floor levels, grid lines, model
// checks and cut faces of extruded members.  Pure functions on the geometry
// payload (Model.geometry() in model.py), no three.js and no DOM, so they can be
// tested in Node (tests/test_analysis.py).

// ------------------------------------------------------------------ helpers
export const upIndex = (up) => (up === 'y' ? 1 : 2);
// the two horizontal axes for a vertical axis
export const planAxes = (ui) => (ui === 1 ? [0, 2] : [0, 1]);

function elemEnds(G, e) {
  const E = G.elements, a = E.offsets[e], b = E.offsets[e + 1];
  return b - a === 2 ? [E.conn[a], E.conn[a + 1]] : null;
}

function modelSize(xyz) {
  const n = xyz.length / 3;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
    const v = xyz[3 * i + k];
    if (v < min[k]) min[k] = v;
    if (v > max[k]) max[k] = v;
  }
  if (!n) return { min: [0, 0, 0], max: [0, 0, 0], size: 1 };
  return { min, max, size: Math.max(1e-9, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2])) };
}

// sorted values grouped when consecutive values are within tol: [{v, n}], where
// v is the group's median (a value from the data, so 7.0 stays 7.0)
export function cluster(values, tol) {
  const s = Float64Array.from(values).sort();
  const out = [];
  let start = 0;
  for (let i = 1; i <= s.length; i++) {
    if (i === s.length || s[i] - s[i - 1] > tol) {
      if (i > start) out.push({ v: s[start + ((i - start - 1) >> 1)], n: i - start });
      start = i;
    }
  }
  return out;
}

// direction of each 2-node element: 0 vertical, 1 horizontal, 2 inclined, 3 zero length, -1 other
export function orientations(G, ui) {
  const E = G.elements, xyz = G.nodes.xyz, ne = E.names.length;
  const out = new Int8Array(ne).fill(-1);
  for (let e = 0; e < ne; e++) {
    const en = elemEnds(G, e);
    if (!en) continue;
    const [a, b] = en;
    const d = [0, 1, 2].map((k) => xyz[3 * b + k] - xyz[3 * a + k]);
    const L = Math.hypot(d[0], d[1], d[2]);
    if (!L) { out[e] = 3; continue; }
    const c = Math.abs(d[ui]) / L;
    out[e] = c > 0.995 ? 0 : c < 0.005 ? 1 : 2;
  }
  return out;
}

// ------------------------------------------------------------------ member types
// The default prefix table follows the naming used in the user's SeismoStruct
// models; it can be edited in the viewer (saved in the browser).
export const DEFAULT_PREFIXES = [
  ['WL', 'Wall pier'], ['CL', 'Column'], ['BM', 'Beam'], ['CB', 'Coupling / transfer beam'],
  ['SG', 'Slab strip'], ['RA', 'Rigid arm'], ['RF', 'Rigid frame'], ['LSH', 'Shear link'],
  ['M_LEVEL_', 'Floor mass'],
  // zero-length linear springs written by the user's exporter: "L" + role code
  ['LVT', 'Vertical tie'], ['LCS', 'Coupling-beam shear link'], ['LRS', 'Rotation spring'], ['LHG', 'Hinge'],
];
// prefixes added to the defaults after tables could be saved in the browser
// (version 1 tables get them added once; see prefixTable in app.js)
export const PREFIXES_ADDED_V2 = ['LVT', 'LCS', 'LRS', 'LHG'];
// types the geometry rules can produce, and the order of the legend
export const KIND_ORDER = ['Wall pier', 'Column', 'Beam', 'Coupling / transfer beam', 'Slab strip', 'Brace',
  'Rigid arm', 'Rigid frame', 'Rigid frame (star)', 'Shear link', 'Vertical tie', 'Coupling-beam shear link',
  'Rotation spring', 'Hinge', 'Link', 'Floor mass', 'Point element', 'Shell / area element'];
export const KIND_COLORS = {
  'Wall pier': '#4e9fe5', 'Column': '#e5864e', 'Beam': '#7ccf6a', 'Coupling / transfer beam': '#e5c84e',
  'Slab strip': '#8fb3c9', 'Brace': '#d36ad3', 'Rigid arm': '#f09bd0', 'Rigid frame': '#e55e6e',
  'Rigid frame (star)': '#ff9b5c', 'Shear link': '#4ed3c6', 'Vertical tie': '#b38cff',
  'Coupling-beam shear link': '#5ce0a0', 'Rotation spring': '#ffd27a', 'Hinge': '#ff7a9a',
  'Link': '#9b8cf0', 'Floor mass': '#f0f0f0',
  'Point element': '#c9a27a', 'Shell / area element': '#b5d34e',
};
const EXTRA_COLORS = ['#a0e7ff', '#ffe066', '#c3f73a', '#ff6b9e', '#7cf2a0', '#d0a8ff'];

// element types that are links whatever their length
export const LINK_TYPE = /link|zerolength|spring|bearing/i;

export function prefixMatch(name, prefix) {
  if (!prefix || name.length < prefix.length) return false;
  if (name.slice(0, prefix.length).toUpperCase() !== prefix.toUpperCase()) return false;
  // "RA" must not match "RAMP1": the prefix ends the name's leading letters
  return /[^A-Za-z]$/.test(prefix) || name.length === prefix.length || !/[A-Za-z]/.test(name[prefix.length]);
}

// shape of an element's section: {flat, aspect} or null (needs G.solid)
function sectionShapes(G, ui) {
  const S = G.solid, out = new Map();
  if (!S) return out;
  S.elems.forEach((e, k) => {
    const pr = S.profiles[S.prof[k]];
    if (!pr) return;
    const h = pr.shape === 'circle' ? pr.d : pr.h, b = pr.shape === 'circle' ? pr.d : pr.b;
    if (!(h > 0 && b > 0)) return;
    const hv = Math.abs(S.dir[3 * k + ui]);   // height direction: vertical component
    // for horizontal members: the dimension lying horizontally (width in plan) and the vertical one (depth)
    const across = hv < 0.5 ? h : b, depth = hv < 0.5 ? b : h;
    out.set(e, { aspect: Math.max(h, b) / Math.min(h, b), across, depth });
  });
  return out;
}

// Member type of every element: by name prefix (table rows [prefix, type]),
// otherwise from the geometry (marked guessed).
export function memberKinds(G, ui, table = DEFAULT_PREFIXES) {
  const E = G.elements, ne = E.names.length;
  const orient = orientations(G, ui), shapes = sectionShapes(G, ui);
  const rows = table.filter((r) => r[0] && r[1]).slice().sort((a, b) => b[0].length - a[0].length);
  const names = [], ids = new Map();
  const id = (k) => { if (!ids.has(k)) { ids.set(k, names.length); names.push(k); } return ids.get(k); };
  const kind = new Int16Array(ne), guessed = new Uint8Array(ne);
  // floor mass nodes: nodes of one-node elements and nodal masses
  const massNode = new Set(G.masses?.node || []);
  for (let e = 0; e < ne; e++) if (E.offsets[e + 1] - E.offsets[e] === 1) massNode.add(E.conn[E.offsets[e]]);
  for (let e = 0; e < ne; e++) {
    const nm = String(E.names[e]);
    const r = rows.find((x) => prefixMatch(nm, x[0]));
    let k;
    if (r) k = r[1];
    else {
      guessed[e] = 1;
      const nn = E.offsets[e + 1] - E.offsets[e], o = orient[e], sh = shapes.get(e);
      if (nn === 1) k = 'Point element';
      else if (nn > 2) k = 'Shell / area element';
      else if (o === 3 || LINK_TYPE.test(E.types[E.type[e]])) k = 'Link';
      else if (o === 0) k = sh && sh.aspect >= 4 ? 'Wall pier' : 'Column';
      else if (o === 1) k = sh && sh.across / sh.depth >= 3 ? 'Slab strip' : 'Beam';
      else if (o === 2) k = 'Brace';
      else k = 'Point element';
    }
    if (k === 'Rigid frame') {
      const en = elemEnds(G, e);
      if (en && (massNode.has(en[0]) || massNode.has(en[1]))) k = 'Rigid frame (star)';
    }
    kind[e] = id(k);
  }
  const order = (k) => { const i = KIND_ORDER.indexOf(k); return i < 0 ? 1000 : i; };
  const sorted = names.map((n, i) => [n, i]).sort((a, b) => order(a[0]) - order(b[0]) || a[0].localeCompare(b[0]));
  const remap = new Int16Array(names.length);
  sorted.forEach(([, i], j) => { remap[i] = j; });
  for (let e = 0; e < ne; e++) kind[e] = remap[kind[e]];
  let extra = 0;
  const kinds = sorted.map(([n]) => ({ name: n, color: KIND_COLORS[n] || EXTRA_COLORS[extra++ % EXTRA_COLORS.length] }));
  const counts = new Int32Array(kinds.length), nguess = new Int32Array(kinds.length);
  for (let e = 0; e < ne; e++) { counts[kind[e]]++; nguess[kind[e]] += guessed[e]; }
  kinds.forEach((k, i) => { k.n = counts[i]; k.guessed = nguess[i]; });
  return { kind, kinds, guessed };
}

// ------------------------------------------------------------------ floor levels
// Floors from (1) rigid-diaphragm master nodes, else (2) floor mass nodes (few
// per level), else (3) heights with many horizontal members.  Heights with only
// a few horizontal members (e.g. where walls are split between floors) are
// left out.  The lowest support height is added as the base.
export function detectLevels(G, ui) {
  const xyz = G.nodes.xyz, { min, max } = modelSize(xyz);
  const span = Math.max(1e-9, max[ui] - min[ui]);
  const tol = Math.max(1e-9, span * 1e-5);
  const zOf = (n) => xyz[3 * n + ui];
  let levels = [], source = 'none';
  const C = G.constraints;
  if (C && C.master.length) {
    const zs = [];
    C.master.forEach((m, k) => { if (/diaphragm/i.test(C.types[C.type[k]])) zs.push(zOf(m)); });
    if (zs.length) { levels = cluster(zs, tol); source = 'rigid diaphragms'; }
  }
  if (!levels.length) {
    const E = G.elements, nodes = new Set(G.masses?.node || []);
    for (let e = 0; e < E.names.length; e++) if (E.offsets[e + 1] - E.offsets[e] === 1) nodes.add(E.conn[E.offsets[e]]);
    const cl = cluster([...nodes].map(zOf), tol);
    const distinctZ = cluster(Array.from({ length: xyz.length / 3 }, (_, i) => zOf(i)), tol).length;
    const counts = cl.map((c) => c.n).sort((a, b) => a - b);
    if (cl.length >= 1 && counts[Math.floor(counts.length / 2)] <= 3 && cl.length <= Math.max(1, 0.75 * distinctZ)) {
      levels = cl; source = 'floor masses';
    }
  }
  if (!levels.length) {
    const orient = orientations(G, ui), zs = [];
    for (let e = 0; e < orient.length; e++) {
      if (orient[e] !== 1) continue;
      const [a] = elemEnds(G, e);
      zs.push(zOf(a));
    }
    const cl = cluster(zs, tol);
    if (cl.length) {
      const counts = cl.map((c) => c.n).sort((a, b) => a - b);
      const p90 = counts[Math.min(counts.length - 1, Math.floor(0.9 * counts.length))];
      levels = cl.filter((c) => c.n >= Math.max(2, 0.25 * p90));
      source = 'horizontal members';
    }
  }
  const out = levels.map((c) => ({ z: c.v, source }));
  // base: lowest support height
  const S = G.supports;
  if (S && S.node.length) {
    let zb = Infinity;
    for (const n of S.node) zb = Math.min(zb, zOf(n));
    if (!out.length || zb < out[0].z - tol) out.unshift({ z: zb, source: 'supports', base: true });
    else if (Math.abs(zb - out[0].z) <= tol) out[0].base = true;
  }
  out.sort((a, b) => a.z - b.z);
  let k = 0;
  for (const l of out) l.name = l.base ? 'Base' : `L${++k}`;
  return { levels: out, source, tol };
}

// ------------------------------------------------------------------ grid lines
// Plan positions where vertical members line up: [{axis (0|1 of planAxes), v, n}]
export function detectGrids(G, ui) {
  const xyz = G.nodes.xyz, orient = orientations(G, ui), [ax, ay] = planAxes(ui);
  const { min, max } = modelSize(xyz);
  const tol = Math.max(1e-9, 1e-4 * Math.max(max[ax] - min[ax], max[ay] - min[ay]));
  const out = [];
  [ax, ay].forEach((axis, j) => {
    const vals = [];
    for (let e = 0; e < orient.length; e++) {
      if (orient[e] !== 0) continue;
      vals.push(xyz[3 * elemEnds(G, e)[0] + axis]);
    }
    const cl = cluster(vals, tol);
    if (!cl.length) return;
    const top = Math.max(...cl.map((c) => c.n));
    for (const c of cl) if (c.n >= Math.max(3, 0.15 * top)) out.push({ axis: j, v: c.v, n: c.n });
  });
  return out;
}

// ------------------------------------------------------------------ model checks
// [{title, note, elems: [element indexes]}]
export function modelChecks(G, ui, mk) {
  const E = G.elements, xyz = G.nodes.xyz, ne = E.names.length, nn = xyz.length / 3;
  const { size } = modelSize(xyz);
  const tol = size * 1e-9;
  const out = [];
  // links whose two nodes do not coincide
  const isLink = (e) => LINK_TYPE.test(E.types[E.type[e]]) || /link/i.test(mk.kinds[mk.kind[e]].name);
  const apart = [];
  for (let e = 0; e < ne; e++) {
    const en = elemEnds(G, e);
    if (!en || !isLink(e)) continue;
    const [a, b] = en;
    const d = Math.hypot(xyz[3 * b] - xyz[3 * a], xyz[3 * b + 1] - xyz[3 * a + 1], xyz[3 * b + 2] - xyz[3 * a + 2]);
    if (d > tol) apart.push(e);
  }
  out.push({ title: 'Links whose two nodes do not coincide', elems: apart,
    note: 'link elements (by element type or member type) with two nodes at different positions' });
  // element ends that nothing else is attached to
  const deg = new Int32Array(nn);
  for (let e = 0; e < ne; e++) for (let j = E.offsets[e]; j < E.offsets[e + 1]; j++) deg[E.conn[j]]++;
  const C = G.constraints;
  if (C) {
    for (const m of C.master) deg[m]++;
    for (const s of C.slaves) deg[s]++;
  }
  for (const n of G.supports?.node || []) deg[n]++;
  const loose = [];
  for (let e = 0; e < ne; e++) {
    const en = elemEnds(G, e);
    if (!en || en[0] === en[1]) continue;
    if (deg[en[0]] === 1 || deg[en[1]] === 1) loose.push(e);
  }
  const byKind = {};
  for (const e of loose) { const k = mk.kinds[mk.kind[e]].name; byKind[k] = (byKind[k] || 0) + 1; }
  out.push({ title: 'Element ends attached to nothing else', elems: loose,
    note: 'an end node with no other element, constraint or support' +
      (loose.length ? ': ' + Object.entries(byKind).map(([k, v]) => `${k} ${v}`).join(', ') : '') });
  // names that match no prefix
  const unmatched = [];
  for (let e = 0; e < ne; e++) if (mk.guessed[e]) unmatched.push(e);
  out.push({ title: 'Element names that match no prefix', elems: unmatched,
    note: 'their member type is guessed from the geometry' });
  // frame members drawn without a section
  const solid = new Uint8Array(ne);
  for (const e of G.solid?.elems || []) solid[e] = 1;
  const orient = orientations(G, ui), nosec = [];
  for (let e = 0; e < ne; e++) if (orient[e] >= 0 && orient[e] <= 2 && !isLink(e) && !solid[e]) nosec.push(e);
  out.push({ title: 'Members with no section drawn', elems: nosec,
    note: 'two-node members that have no extruded shape (section type not drawn yet, or no section)' });
  return out;
}

// ------------------------------------------------------------------ cut faces
// Section of an extruded member (prism from A to B, corners A + Q[j]) by the
// plane n.p = c: the polygon of the points where the prism's long edges cross
// the plane, or null when they do not (t outside [0, 1]).
export function prismCut(A, B, Q, n, c) {
  const d = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
  const nd = n[0] * d[0] + n[1] * d[1] + n[2] * d[2];
  if (Math.abs(nd) < 1e-12) return null;
  const pts = [];
  for (const q of Q) {
    const p0 = [A[0] + q[0], A[1] + q[1], A[2] + q[2]];
    const t = (c - (n[0] * p0[0] + n[1] * p0[1] + n[2] * p0[2])) / nd;
    if (t < -1e-9 || t > 1 + 1e-9) return null;
    pts.push([p0[0] + t * d[0], p0[1] + t * d[1], p0[2] + t * d[2]]);
  }
  return pts;
}
