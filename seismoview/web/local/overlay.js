// Shared by the browser ports (spf.js, ssxml.js): what is drawn besides nodes
// and elements, in the same payload shape as Model.geometry() in model.py.

// Direction of the section height (see layout.py: height_direction).
export function heightDirection(p1, p2, q, orient) {
  let ax = [0, 1, 2].map((k) => p2[k] - p1[k]);
  const n = Math.sqrt(ax[0] * ax[0] + ax[1] * ax[1] + ax[2] * ax[2]);
  if (n === 0) return [null, 'zero-length element'];
  ax = ax.map((t) => t / n);
  let v = [0, 1, 2].map((k) => q[k] - p2[k]);
  const dv = v[0] * ax[0] + v[1] * ax[1] + v[2] * ax[2];
  v = v.map((a, k) => a - ax[k] * dv);
  const nv = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
  if (nv < 1e-9) return [null, 'orientation point lies on the element axis'];
  v = v.map((t) => t / nv);
  let deg = 0;
  let note = 'orientation rule derived from the samples (see NOTES.md)';
  if (orient.startsWith('deg=')) {
    const x = Number(orient.slice(4));
    if (orient.slice(4).trim() === '' || Number.isNaN(x)) note = `orientation '${orient}' not understood; angle 0 used`;
    else deg = x;
  } else {
    note = `orientation '${orient}' is not an angle; the stored orientation point is used unrotated`;
  }
  const r = deg * (Math.PI / 180), c = Math.cos(r), s = Math.sin(r);
  const w = [ax[1] * v[2] - ax[2] * v[1], ax[2] * v[0] - ax[0] * v[2], ax[0] * v[1] - ax[1] * v[0]];
  const h = v.map((a, k) => c * a + s * w[k]).map((t) => (Math.abs(t) < 1e-12 ? 0 : t));
  return [h, note];
}

// Python's format(x, 'g')
export function fmtG(x) {
  if (x === 0) return '0';
  if (!Number.isFinite(x)) return String(x).toLowerCase().replace('infinity', 'inf');
  const e = Number(x.toExponential(5).split('e')[1]);
  if (e < -4 || e >= 6) {
    let [m, ex] = x.toExponential(5).split('e');
    if (m.includes('.')) m = m.replace(/0+$/, '').replace(/\.$/, '');
    const k = Number(ex);
    return `${m}e${k < 0 ? '-' : '+'}${String(Math.abs(k)).padStart(2, '0')}`;
  }
  let s = x.toFixed(Math.max(0, 5 - e));
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s;
}

export const vecText = (v) => v.map((t) => t.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')).join(', ');

export function newOverlay() {
  return {
    supports: [], constraints: [], loads: [], masses: [], endOffsets: new Map(), releases: new Map(),
    releaseLabels: [], solid: new Map(), profiles: [], solidNote: '', dofLabels: ['x', 'y', 'z', 'rx', 'ry', 'rz'],
    profCache: new Map(),
  };
}

export function addProfile(o, prof) {
  const key = JSON.stringify(Object.keys(prof).sort().map((k) => [k, prof[k]]));
  if (!o.profCache.has(key)) { o.profCache.set(key, o.profiles.length); o.profiles.push(prof); }
  return o.profCache.get(key);
}

function labels(seq) {
  const names = [], ids = new Map(), out = [];
  for (const t of seq) {
    if (!ids.has(t)) { ids.set(t, names.length); names.push(t); }
    out.push(ids.get(t));
  }
  return [out, names];
}

// keys added to the geometry payload
export function overlayGeo(o) {
  const [ctype, ctypes] = labels(o.constraints.map((c) => c[0]));
  const coff = [0], cslaves = [];
  for (const c of o.constraints) { cslaves.push(...c[2]); coff.push(cslaves.length); }
  const [lcat, lcats] = labels(o.loads.map((l) => l[3]));
  const sorted = (m) => [...m.entries()].sort((a, b) => a[0] - b[0]);
  const sol = sorted(o.solid), eo = sorted(o.endOffsets), rel = sorted(o.releases);
  return {
    dofs: o.dofLabels,
    supports: { node: o.supports.map((s) => s[0]), fix: o.supports.map((s) => s[1]) },
    constraints: { type: ctype, types: ctypes, master: o.constraints.map((c) => c[1]), offsets: coff, slaves: cslaves },
    loads: { node: o.loads.map((l) => l[0]), dof: o.loads.map((l) => l[1]), value: o.loads.map((l) => l[2]), cat: lcat, cats: lcats },
    masses: { node: o.masses.map((x) => x[0]), value: o.masses.map((x) => x[1]) },
    end_offsets: { elems: eo.map((x) => x[0]), d: eo.flatMap((x) => x[1]) },
    releases: { elems: rel.map((x) => x[0]), flags: rel.map((x) => x[1]), labels: o.releaseLabels },
    solid: { elems: sol.map((x) => x[0]), prof: sol.map((x) => x[1][0]), dir: sol.flatMap((x) => x[1][1]),
      profiles: o.profiles, note: o.solidNote },
  };
}

export const SOLID_NOTE = (shapes) => 'Extruded shapes: section height along the element\'s orientation direction (rule derived ' +
  'from the samples), width across it. Only sections of type ' + Object.keys(shapes).sort().join(', ') + ' are drawn.';

// ------------------------------------------------------------------ definitions (as model.py / reader.py)
export const defTable = (title, cols) => ({ title, cols, names: [], rows: [] });
export const barsText = (pats) => pats.map(([t, n, d]) => `${n}x${d} (type ${t})`).join(', ');
const drow = (k, v, s = 'ok') => ({ k, v, s });
const dlink = (k, v, kind, i, s = 'ok') => ({ k, v, s, link: [kind, i] });

// number of elements using a definition (reader.py: _users)
export function usersSection(D, kind, k) {
  let n = 0;
  if (kind === 'section') { for (const s of D.elemSection) if (s === k) n++; }
  else if (kind === 'class') { for (const c of D.elemClass) if (c === k) n++; }
  else {
    const secs = new Set();
    D.sectionMaterials.forEach((ms, j) => { if (ms.includes(k)) secs.add(j); });
    for (const s of D.elemSection) if (secs.has(s)) n++;
  }
  return { title: 'Used by', rows: [drow('elements', n)] };
}

// reader.py: _def_links
export function defLinks(D, i) {
  const rows = [];
  if (D.elemClass.length && D.elemClass[i] >= 0) {
    const c = D.elemClass[i];
    rows.push(dlink('element class', D.defs.class.names[c], 'class', c));
  }
  if (D.elemSection.length && D.elemSection[i] >= 0) {
    const sj = D.elemSection[i];
    rows.push(dlink('section', D.defs.section.names[sj], 'section', sj));
    for (const mj of D.sectionMaterials[sj]) rows.push(dlink('material', D.defs.material.names[mj], 'material', mj));
  }
  return rows.length ? { title: 'Definitions', rows } : null;
}

export function usedBySections(D, k) {
  const secs = [];
  D.sectionMaterials.forEach((ms, j) => { if (ms.includes(k)) secs.push(j); });
  return { title: `Used by sections (${secs.length})`,
    rows: secs.slice(0, 500).map((j) => dlink(D.defs.section.names[j], D.defs.section.rows[j][0], 'section', j)) };
}

export const defsGeo = (D) => ({ defs: D.defs, elem_class: D.elemClass, elem_section: D.elemSection,
  section_materials: D.sectionMaterials, section_profile: D.sectionProfile });
