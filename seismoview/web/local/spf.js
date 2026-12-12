// Browser port of seismoview/spf/reader.py: read-only SeismoStruct .spf parser.
// The record layout comes from layout.js, generated from the Python layout.
import { L } from './layout.js';
import { isZip, listZip, readEntry } from './zip.js';
import { addProfile, barsText, defLinks, defsGeo, defTable, fmtG, heightDirection, newOverlay, overlayGeo, SOLID_NOTE,
  usedBySections, usersSection, vecText } from './overlay.js';

export class SpfError extends Error {}
const STREAM_ENTRY = 'SPF_fileStream.spf';
const MARKER = [0x08, 0x53, 0x65, 0x63, 0x74, 0x69, 0x6f, 0x6e, 0x3a];   // \x08 "Section:"
const td16 = new TextDecoder('utf-16le');

const row = (k, v, s = 'ok', n = '') => (n ? { k, v, s, n } : { k, v, s });
const section = (title, rows) => ({ title, rows });
const link = (k, v, kind, i, s = 'ok') => ({ k, v, s, link: [kind, i] });

// ------------------------------------------------------------------ primitives
export function wstr(u8, off, width = 128) {
  const end = off + width;
  let i = off;
  while (i + 1 < end && !(u8[i] === 0 && u8[i + 1] === 0)) i += 2;
  if (i + 1 >= end) i = end;
  return td16.decode(u8.subarray(off, i));
}
function sstr(u8, off, width) {
  const n = Math.min(u8[off], width - 1);
  return String.fromCharCode(...u8.subarray(off + 1, off + 1 + n));   // latin-1, as in Python
}
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');

class Reader {
  constructor(u8) { this.u8 = u8; this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); }
  i4(o) { return this.dv.getInt32(o, true); }
  f8(o) { return this.dv.getFloat64(o, true); }
  decode(base, f) {
    const o = base + f.off, u8 = this.u8;
    switch (f.kind) {
      case 'wstr': return wstr(u8, o, f.size);
      case 'sstr': return sstr(u8, o, f.size);
      case 'f8': return this.f8(o);
      case 'i4': return this.i4(o);
      case 'u1': return u8[o];
      case 'bool': { const b = u8[o]; return b === 0 ? false : b === 1 ? true : b; }
      case 'enum': { const b = u8[o]; return f.enum && b in f.enum ? f.enum[b] : b; }
      default: throw new Error(f.kind);
    }
  }
  rawHex(start, end, limit = 96) {
    const c = this.u8.subarray(start, end);
    if (c.length && c.every((b) => b === 0)) return `00 x ${c.length} (all zero)`;
    let h = hex(c.subarray(0, limit));
    if (c.length > limit) h += ` ... (${c.length} bytes)`;
    return h;
  }
  fieldRows(base, fields, prefix = '') {
    const rows = [];
    for (const f of fields) {
      let v = this.decode(base, f);
      if (typeof v === 'number' && !Number.isFinite(v)) v = Number.isNaN(v) ? 'nan' : v > 0 ? 'inf' : '-inf';   // as server.clean
      if (f.kind === 'enum' && typeof v === 'number') {
        rows.push(row(prefix + f.name, v, 'raw', `@${f.off} u1, value not yet mapped (known: ${JSON.stringify(f.enum)})`));
        continue;
      }
      if (f.status === 'ok') { rows.push(row(prefix + f.name, v, 'ok', f.note || '')); continue; }
      const w = (f.kind === 'wstr' || f.kind === 'sstr') ? 2 : f.width;
      let note = `@${f.off} ${f.kind}, position inferred, not yet verified; raw ${hex(this.u8.subarray(base + f.off, base + f.off + w))}`;
      if (f.note) note += '; ' + f.note;
      rows.push(row(prefix + f.name, v, 'inf', note));
    }
    return rows;
  }
  undecodedRows(base, size, fields) {
    const covered = new Uint8Array(size);
    for (const f of fields) for (let i = f.off; i < Math.min(size, f.off + f.width); i++) covered[i] = 1;
    const rows = [];
    for (let i = 0; i < size;) {
      if (covered[i]) { i++; continue; }
      let j = i;
      while (j < size && !covered[j]) j++;
      rows.push(row(`bytes @${i}..${j - 1}`, this.rawHex(base + i, base + j), 'raw'));
      i = j;
    }
    return rows;
  }
}

// ------------------------------------------------------------------ container
export async function readStream(u8) {
  if (!isZip(u8)) {
    const magic = new Uint8Array(new TextEncoder().encode(L.MAGIC).length * 2);
    Array.from(L.MAGIC).forEach((c, i) => { magic[2 * i] = c.charCodeAt(0); });
    if (!magic.every((b, i) => u8[i] === b)) throw new SpfError('not a zip archive and not a SeismoStruct stream');
    return u8;
  }
  const entries = listZip(u8);
  const e = entries.find((x) => x.name === STREAM_ENTRY);
  if (!e) throw new SpfError(`zip archive has no ${STREAM_ENTRY} entry (entries: ${entries.slice(0, 10).map((x) => x.name).join(', ')})`);
  return readEntry(u8, e);
}

function parseHeader(r) {
  if (r.u8.length < L.HEADER_SIZE) throw new SpfError('stream too short for the header');
  const h = {};
  for (const f of L.HEADER) h[f.name] = r.decode(0, f);
  if (h.Program_ID !== L.MAGIC) throw new SpfError(`not a SeismoStruct stream: program id ${JSON.stringify(h.Program_ID)}`);
  if (!(String(h.Version_No) in L.KNOWN_FORMATS)) {
    const known = Object.entries(L.KNOWN_FORMATS).map(([k, v]) => `${k} = ${v}`).join(', ');
    throw new SpfError(`unsupported SeismoStruct file version: Version ${h.Version}, Release ${h.Release}, ` +
      `Build ${h.Build}, Version_No ${h.Version_No}. Supported Version_No: ${known}. ` +
      'Please provide an .spf + .xml pair saved by this version so the layout can be checked.');
  }
  return h;
}

function markerAt(r, pos) {
  const u8 = r.u8;
  if (pos + 13 > u8.length) return null;
  for (let k = 0; k < 9; k++) if (u8[pos + k] !== MARKER[k]) return null;
  return r.i4(pos + 9);
}

function findMarkers(r, from) {
  const u8 = r.u8, out = [];
  for (let i = u8.indexOf(0x08, from); i !== -1; i = u8.indexOf(0x08, i + 1)) {
    if (u8[i + 1] === 0x53) { const n = markerAt(r, i); if (n !== null) out.push([i, n]); }
  }
  return out;
}

// ------------------------------------------------------------------ file
export class SpfFile {
  constructor(u8) {
    this.r = new Reader(u8);
    this.data = u8;
    this.header = parseHeader(this.r);
    this.warnings = [];
    this.project = null;
    this.locateBlocks();
    this.byNum = {};
    for (const b of this.blocks) this.byNum[b.num] = b;
    this.status = {};
    this.parse();
  }

  expectedSize(num, ds, done) {
    if (num === 0) return null;
    if (!this.project && done.length && done[0].num === 0) this.project = this.readProject(done[0].data);
    const p = this.project, r = this.r;
    if (num === 5) return p.NoNodes * L.NODE_SIZE;
    if (num === 6) return p.NoElems * L.ELEM_SIZE;
    if (num === 10) return p.NoLod * L.LOAD_SIZE;
    if (num === 7) {
      let o = ds;
      for (let k = 0; k < p.NoConstr; k++) {
        if (o + 140 > this.data.length) return null;
        const n = r.i4(o + 136);
        if (n < 0 || n > 1e7) return null;
        o += L.CONSTRAINT_FIXED + 128 * n;
      }
      return o - ds;
    }
    return null;
  }

  readProject(base) {
    const p = {};
    for (const f of L.PROJECT) p[f.name] = this.r.decode(base, f);
    return p;
  }

  locateBlocks() {
    const r = this.r, len = this.data.length;
    const cands = findMarkers(r, L.HEADER_SIZE);
    let ci = 0, pos = L.HEADER_SIZE;
    this.blocks = [];
    if (markerAt(r, pos) === null) throw new SpfError(`no block marker at offset ${pos} after the header`);
    while (pos < len) {
      const num = markerAt(r, pos);
      if (num === null) throw new SpfError(`expected a block marker at offset ${pos}`);
      const ds = pos + L.BLOCK_HEADER;
      let end = null, size = null;
      try { size = this.expectedSize(num, ds, this.blocks); } catch { size = null; }
      if (size !== null) {
        const e = ds + size;
        const m = e < len ? markerAt(r, e) : null;
        if (e === len || (m !== null && m > num)) end = e;
        else this.warnings.push(`block ${num}: computed size ${size} does not end at a block marker; using marker scan`);
      }
      if (end === null) {
        while (ci < cands.length && (cands[ci][0] < ds || cands[ci][1] <= num)) ci++;
        end = ci < cands.length ? cands[ci][0] : len;
      }
      this.blocks.push({ num, start: pos, data: ds, end, size: end - ds });
      pos = end;
    }
  }

  parse() {
    const r = this.r, d = this.data;
    for (const need of [0, 5, 6]) if (!(need in this.byNum)) throw new SpfError(`block ${need} (${L.BLOCK_NAMES[need]}) not found in stream`);
    if (!this.project) this.project = this.readProject(this.byNum[0].data);
    this.status[0] = 'partly decoded';
    const p = this.project;
    this.units = {};
    if (this.byNum[1] && this.byNum[1].size >= 202) {
      for (const f of L.UNITS) this.units[f.name] = r.decode(this.byNum[1].data, f);
      this.status[1] = 'partly decoded';
    }
    // nodes
    let b = this.byNum[5];
    if (b.size !== p.NoNodes * L.NODE_SIZE) throw new SpfError(`nodes block has ${b.size} bytes, expected ${p.NoNodes} x ${L.NODE_SIZE}`);
    const nn = p.NoNodes;
    this.nodeOff = new Array(nn);
    this.nodeNames = new Array(nn);
    this.coords = new Float64Array(nn * 3);
    for (let i = 0; i < nn; i++) {
      const o = b.data + i * L.NODE_SIZE;
      this.nodeOff[i] = o;
      this.nodeNames[i] = wstr(d, o, 128);
      this.coords[3 * i] = r.f8(o + 128); this.coords[3 * i + 1] = r.f8(o + 136); this.coords[3 * i + 2] = r.f8(o + 144);
    }
    this.status[5] = 'decoded';
    // elements
    b = this.byNum[6];
    if (b.size !== p.NoElems * L.ELEM_SIZE) throw new SpfError(`elements block has ${b.size} bytes, expected ${p.NoElems} x ${L.ELEM_SIZE}`);
    const ne = p.NoElems;
    this.elemOff = new Array(ne); this.elemNames = new Array(ne); this.elemClass = new Array(ne);
    this.elemType = new Array(ne); this.elemNodeNames = new Array(ne);
    for (let i = 0; i < ne; i++) {
      const o = b.data + i * L.ELEM_SIZE;
      this.elemOff[i] = o;
      this.elemNames[i] = wstr(d, o, 128);
      this.elemClass[i] = wstr(d, o + 128, 128);
      this.elemType[i] = r.i4(o + 256);
      this.elemNodeNames[i] = this.elemNodes(o, this.elemType[i]);
    }
    this.status[6] = 'decoded';
    this.parseMaterials(); this.parseSections(); this.parseClasses(); this.parseConstraints(); this.parseLoads();
    for (const blk of this.blocks) if (!(blk.num in this.status)) this.status[blk.num] = 'raw (not decoded)';
  }

  elemNodes(o, etype) {
    const n = L.ELEM_NODE_COUNT[etype];
    const d = this.data;
    if (n !== undefined) {
      const out = [];
      for (let k = 0; k < n; k++) out.push(wstr(d, o + L.ELEM_NODE_OFF + 128 * k, 128));
      return out;
    }
    if (!this.nodeSet) this.nodeSet = new Set(this.nodeNames);
    const out = [];
    for (let k = 0; k < L.ELEM_NODE_SLOTS; k++) {
      const s = wstr(d, o + L.ELEM_NODE_OFF + 128 * k, 128);
      if (!this.nodeSet.has(s)) break;
      out.push(s);
    }
    return out;
  }

  parseMaterials() {
    this.materials = new Map();
    const b = this.byNum[2];
    if (!b) return;
    const n = this.project.No_Mats || 0;
    if (b.size !== n * L.MATERIAL_SIZE) {
      this.warnings.push(`materials block is ${b.size} bytes, expected ${n} x ${L.MATERIAL_SIZE}; materials are shown by name only`);
      this.status[2] = 'raw (size mismatch)';
      return;
    }
    for (let k = 0; k < n; k++) {
      const o = b.data + k * L.MATERIAL_SIZE;
      this.materials.set(wstr(this.data, o), [sstr(this.data, o + 128, 17), o]);
    }
    this.status[2] = 'decoded';
  }

  sectionReinf(o) {
    return [0, 1, 2].map((k) => [this.r.i4(o + 1033 + 12 * k), this.r.i4(o + 1037 + 12 * k), this.r.i4(o + 1041 + 12 * k)]);
  }

  parseSections() {
    this.sections = new Map();
    const b = this.byNum[3];
    if (!b) return;
    let o = b.data;
    for (let k = 0; k < this.project.NoSecs; k++) {
      if (o + 145 > b.end) break;
      const typ = sstr(this.data, o + 128, 17);
      const size = L.SECTION_SIZES[typ];
      if (size === undefined) {
        this.warnings.push(`section type '${typ}' has a record layout that is not known yet; sections from ` +
          `'${wstr(this.data, o)}' on are not decoded (no extruded shape for them)`);
        this.status[3] = `partly decoded (unknown section type ${typ})`;
        return;
      }
      this.sections.set(wstr(this.data, o), [typ, o]);
      o += size;
    }
    if (o !== b.end || this.sections.size !== this.project.NoSecs) {
      this.warnings.push('sections block size does not match its records; sections shown partially');
      this.status[3] = 'partly decoded (size mismatch)';
    } else this.status[3] = 'partly decoded (name, type, materials, dimensions)';
  }

  elemXyz(o, k) { const b = o + L.ELEM_XYZ_OFF + 24 * k; return [this.r.f8(b), this.r.f8(b + 8), this.r.f8(b + 16)]; }

  sectionDirection(o) {
    return heightDirection(this.elemXyz(o, 0), this.elemXyz(o, 1),
      [this.r.f8(o + 1757), this.r.f8(o + 1765), this.r.f8(o + 1773)], wstr(this.data, o + 1309));
  }

  parseClasses() {
    this.classes = new Map();
    const b = this.byNum[4];
    if (!b) return;
    const p = this.project;
    const need = L.CLASS_KINDS.reduce((a, [, cnt, size]) => a + p[cnt] * size, 0);
    if (need !== b.size) {
      this.warnings.push(`element class block is ${b.size} bytes but the known class types account for ${need}; ` +
        'it contains class types whose layout is not known yet, so classes are shown raw');
      this.status[4] = 'raw (unknown class types present)';
      return;
    }
    let o = b.data;
    for (const [kind, cnt, size] of L.CLASS_KINDS) {
      for (let k = 0; k < p[cnt]; k++) { this.classes.set(wstr(this.data, o, 128), [kind, o]); o += size; }
    }
    this.status[4] = 'decoded';
  }

  parseConstraints() {
    this.constraints = [];
    const b = this.byNum[7];
    if (!b) return;
    let o = b.data;
    for (let k = 0; k < this.project.NoConstr; k++) {
      if (o + L.CONSTRAINT_FIXED > b.end) break;
      this.constraints.push(o);
      o += L.CONSTRAINT_FIXED + 128 * this.r.i4(o + 136);
    }
    if (o !== b.end || this.constraints.length !== this.project.NoConstr) {
      this.warnings.push('constraints block size does not match its records; constraints shown partially');
      this.status[7] = 'partly decoded (size mismatch)';
    } else this.status[7] = 'decoded';
  }

  parseLoads() {
    this.loads = [];
    const b = this.byNum[10];
    if (!b) return;
    const n = this.project.NoLod;
    if (b.size !== n * L.LOAD_SIZE) {
      this.warnings.push(`point load block is ${b.size} bytes, expected ${n} x ${L.LOAD_SIZE}; shown raw`);
      this.status[10] = 'raw (size mismatch)';
      return;
    }
    for (let i = 0; i < n; i++) this.loads.push(b.data + i * L.LOAD_SIZE);
    this.status[10] = 'decoded';
  }

  constraintNodes(o) {
    const n = this.r.i4(o + 136), slaves = [];
    for (let k = 0; k < n; k++) slaves.push(wstr(this.data, o + 140 + 128 * k, 128));
    return [wstr(this.data, o + 1, 128), slaves];
  }

  classLayout(kind) {
    const k = L.CLASS_KINDS.find((x) => x[0] === kind);
    return [k[2], k[3]];
  }
}

// ------------------------------------------------------------------ model (same shape as Model.geometry())
const typeLabel = (t) => L.ELEM_TYPES[t] || `type ${t}`;

export async function loadSpf(u8, name) {
  const f = new SpfFile(await readStream(u8));
  const r = f.r, d = f.data, h = f.header;
  const warnings = [...f.warnings];
  const idx = new Map();
  f.nodeNames.forEach((n, i) => { if (!idx.has(n)) idx.set(n, i); });
  if (idx.size !== f.nodeNames.length) warnings.push('duplicate node names found');
  const elemTypes = f.elemType.map(typeLabel);
  const elemNodes = [];
  let missing = 0;
  for (const names of f.elemNodeNames) {
    const ids = [];
    for (const s of names) { const j = idx.get(s); if (j === undefined) missing++; else ids.push(j); }
    elemNodes.push(ids);
  }
  if (missing) warnings.push(`${missing} element node references do not match any node name`);

  // ---- supports, constraints, loads, releases, offsets, extruded sections (as reader.py)
  const ov = newOverlay();
  f.nodeOff.forEach((o, i) => {
    const fx = d.subarray(o + 153, o + 159);
    if (fx.some((b) => b)) ov.supports.push([i, Array.from(fx, (b) => (b ? '1' : '0')).join('')]);
  });
  const consOk = [];
  for (const o of f.constraints) {
    const [master, slaves] = f.constraintNodes(o);
    const t = d[o];
    const label = L.CONSTRAINT_TYPES[t] ?? `constraint type ${t}`;
    const mi = idx.get(master);
    const si = slaves.filter((x) => idx.has(x)).map((x) => idx.get(x));
    if (mi === undefined || si.length !== slaves.length) {
      warnings.push(`constraint with master '${master}' names nodes that do not exist; not drawn`);
      continue;
    }
    ov.constraints.push([label, mi, si]);
    consOk.push(o);
  }
  const loadsOk = [];
  for (const o of f.loads) {
    const ni = idx.get(wstr(d, o + 1, 128));
    if (ni === undefined) continue;
    const dirn = d[o + 129];
    const cat = L.LOAD_CATEGORIES[d[o]] ?? `load category ${d[o]}`;
    const typ = L.LOAD_TYPES[d[o + 133]] ?? `load type ${d[o + 133]}`;
    ov.loads.push([ni, dirn in L.LOAD_DIRECTIONS ? dirn : -1, r.f8(o + 134), `${cat} (${typ})`]);
    loadsOk.push(o);
  }
  ov.releaseLabels = [0, 1, 2, 3, 4, 5].map((k) => `Release_${k}`);
  f.elemOff.forEach((o, i) => {
    if (elemNodes[i].length !== 2) return;
    const rel = d.subarray(o + 1853, o + 1859);
    if (rel.some((b) => b)) ov.releases.set(i, Array.from(rel, (b) => (b ? '1' : '0')).join(''));
    const off = [0, 1, 2, 3, 4, 5].map((k) => r.f8(o + 1805 + 8 * k));
    if (off.some((x) => x)) ov.endOffsets.set(i, off);
    const cls = f.classes.get(f.elemClass[i]);
    if (!cls || cls[0] !== 'elfrm') return;
    const sec = f.sections.get(wstr(d, cls[1] + 129));
    if (!sec || !(sec[0] in L.SECTION_SHAPES)) return;
    const [hdir] = f.sectionDirection(o);
    if (!hdir) return;
    const hh = r.f8(sec[1] + 913), bb = r.f8(sec[1] + 921);
    if (!(hh > 0 && bb > 0)) return;
    ov.solid.set(i, [addProfile(ov, { shape: 'rect', h: hh, b: bb, label: wstr(d, sec[1]) }), hdir]);
  });
  if (ov.endOffsets.size) {
    warnings.push(`${ov.endOffsets.size} elements have non-zero end offsets; the offset fields are not ` +
      'verified yet (all samples have zero offsets), so they are drawn as unverified');
  }
  ov.solidNote = SOLID_NOTE(L.SECTION_SHAPES);
  const D = definitions(f, ov);
  const secIndex = new Map(D.defs.section.names.map((n, j) => [n, j]));
  const matIndex = new Map(D.defs.material.names.map((n, j) => [n, j]));
  const cindex = new Map(consOk.map((o, k) => [o, k]));
  const lindex = new Map(loadsOk.map((o, k) => [o, k]));

  const info = [
    row('File', name),
    row('Format', `SeismoStruct .spf, Version ${h.Version} Release ${h.Release} Build ${h.Build} (Version_No ${h.Version_No})`),
    row('Nodes', f.nodeNames.length), row('Elements', f.elemNames.length),
    row('Element classes', f.classes.size), row('Constraints', f.constraints.length), row('Point loads', f.loads.length),
    row('Supported nodes', ov.supports.length), row('Sections', f.sections.size), row('Extruded elements', ov.solid.size),
    ...Object.entries(f.units).map(([k, v]) => row(k, v)),
  ];

  let maps = null;
  const nodeMaps = () => {
    if (maps) return maps;
    const n2e = new Map(), n2c = new Map(), n2l = new Map();
    elemNodes.forEach((ns, e) => ns.forEach((j) => { if (!n2e.has(j)) n2e.set(j, []); n2e.get(j).push(e); }));
    const add = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
    for (const o of f.constraints) {
      const [master, slaves] = f.constraintNodes(o);
      add(n2c, master, [o, 'master']);
      for (const s of slaves) add(n2c, s, [o, 'slave']);
    }
    for (const o of f.loads) add(n2l, wstr(d, o + 1, 128), o);
    return (maps = { n2e, n2c, n2l });
  };

  function nodeDetail(i) {
    const o = f.nodeOff[i], name = f.nodeNames[i];
    const { n2e, n2c, n2l } = nodeMaps();
    const out = [section('Node', r.fieldRows(o, L.NODE))];
    const els = n2e.get(i) || [];
    out.push(section(`Connected elements (${els.length})`,
      els.slice(0, 200).map((e) => row(f.elemNames[e], `${elemTypes[e]}  class ${f.elemClass[e]}`))));
    const cons = n2c.get(name) || [];
    if (cons.length) {
      out.push(section(`Constraints (${cons.length})`, cons.map(([co, role]) => {
        const [master, slaves] = f.constraintNodes(co);
        const x = row(`${r.decode(co, L.CONSTRAINT[0])} (${role})`, `master ${master}, ${slaves.length} slave node(s)`);
        if (cindex.has(co)) x.link = ['constraint', cindex.get(co)];
        return x;
      })));
    }
    const lds = n2l.get(name) || [];
    if (lds.length) {
      out.push(section(`Point loads (${lds.length})`, lds.map((lo) => {
        const v = Object.fromEntries(r.fieldRows(lo, L.LOAD).map((x) => [x.k, x.v]));
        const x = row(String(v.Category), `${v.Load_Type} ${v.Direction} = ${fmtG(v.Load_Value)}` + (v.Curve_Name ? `  curve ${v.Curve_Name}` : ''));
        if (lindex.has(lo)) x.link = ['load', lindex.get(lo)];
        return x;
      })));
    }
    out.push(section('Undecoded bytes', r.undecodedRows(o, L.NODE_SIZE, L.NODE)));
    return out;
  }

  function elemDetail(i) {
    const o = f.elemOff[i], etype = f.elemType[i];
    const nused = L.ELEM_NODE_COUNT[etype];
    const hide = new Set();
    if (nused !== undefined) {
      for (let s = nused + 1; s <= L.ELEM_NODE_SLOTS; s++) {
        hide.add(`Project_Element_node${s}`);
        for (const a of 'XYZ') hide.add(`Project_Element_${a}${s}`);
      }
    }
    const keep = r.fieldRows(o, L.ELEM).filter((x) => !hide.has(x.k));
    if (nused === undefined) {
      keep.splice(3, 0, row('Element type', `type ${etype} not yet identified`, 'raw',
        'node count unknown: node slots are taken while they name existing nodes'));
    }
    const out = [section('Element', keep)];
    const dl = defLinks(D, i);
    if (dl) out.push(dl);
    const cls = f.elemClass[i];
    if (f.classes.has(cls)) {
      const [kind, co] = f.classes.get(cls);
      const [size, lay] = f.classLayout(kind);
      out.push(section(`Element class ${cls} (${kind})`, r.fieldRows(co, lay)));
      out.push(section('Element class: undecoded bytes', r.undecodedRows(co, size, lay)));
    } else {
      out.push(section('Element class', [row(cls, 'class record not decoded', 'raw')]));
    }
    if (f.classes.has(cls) && f.classes.get(cls)[0] === 'elfrm') {
      const sname = wstr(d, f.classes.get(cls)[1] + 129);
      if (f.sections.has(sname)) {
        const [styp, so] = f.sections.get(sname);
        const rows = r.fieldRows(so, L.SECTION);
        const [hdir, note] = f.sectionDirection(o);
        if (hdir) rows.push(row('height direction (derived)', vecText(hdir), 'inf', note));
        if (!ov.solid.has(i)) rows.push(row('extruded view', `section type ${styp} is not drawn as a solid yet`, 'raw'));
        rows.push(row('other bytes', `${L.SECTION_SIZES[styp] - 937} bytes of the section record are not decoded yet`, 'raw'));
        out.push(section(`Section ${sname} (${styp})`, rows));
      } else {
        out.push(section('Section', [row(sname, 'section record not decoded', 'raw')]));
      }
    }
    out.push(section('Element: undecoded bytes', r.undecodedRows(o, L.ELEM_SIZE, L.ELEM)));
    return out;
  }

  function constraintDetail(k) {
    const o = consOk[k];
    const [, mi, si] = ov.constraints[k];
    const rows = r.fieldRows(o, L.CONSTRAINT);
    rows[1] = link(rows[1].k, rows[1].v, 'node', mi, rows[1].s);
    return [section('Constraint', rows),
      section(`Slave nodes (${si.length})`, si.slice(0, 2000).map((n, j) => link(`slave ${j + 1}`, f.nodeNames[n], 'node', n))),
      section('Undecoded bytes', r.undecodedRows(o, L.CONSTRAINT_FIXED, L.CONSTRAINT))];
  }

  function loadDetail(k) {
    const o = loadsOk[k];
    const rows = r.fieldRows(o, L.LOAD);
    rows[1] = link(rows[1].k, rows[1].v, 'node', ov.loads[k][0], rows[1].s);
    return [section('Point load', rows), section('Undecoded bytes', r.undecodedRows(o, L.LOAD_SIZE, L.LOAD))];
  }

  function defDetail(kind, k) {
    const name = D.defs[kind].names[k];
    const users = usersSection(D, kind, k);
    if (kind === 'section') {
      const [typ, so] = f.sections.get(name);
      const fields = L.SECTION_FIELDS[typ];
      const rows = r.fieldRows(so, fields).map((x) => (x.k.startsWith('Material_ID') && matIndex.has(x.v)
        ? link(x.k, x.v, 'material', matIndex.get(x.v), x.s) : x));
      const nf = fields.reduce((a, fl) => a + fl.width, 0);
      rows.push(row('other bytes', `${L.SECTION_SIZES[typ] - nf} bytes of the section record are not decoded yet`, 'raw'));
      return [section(`Section ${name} (${typ})`, rows), users];
    }
    if (kind === 'class') {
      const [ck, co] = f.classes.get(name);
      const [size, lay] = f.classLayout(ck);
      const rows = r.fieldRows(co, lay);
      if (ck === 'elfrm') {
        const sname = wstr(d, co + 129);
        if (secIndex.has(sname)) rows[1] = link(rows[1].k, rows[1].v, 'section', secIndex.get(sname), rows[1].s);
      }
      return [section(`Element class ${name} (${ck})`, rows), users, section('Undecoded bytes', r.undecodedRows(co, size, lay))];
    }
    let out;
    if (f.materials.has(name)) {
      const [typ, mo] = f.materials.get(name);
      const rows = r.fieldRows(mo, L.MATERIAL_FIELDS[typ] || L.MATERIAL_BASE);
      if (!(typ in L.MATERIAL_PROP_COUNT)) {
        rows.push(row('properties', `the number of properties of material type '${typ}' is not known yet; they are not shown`, 'raw'));
      }
      out = [section(`Material ${name} (${typ})`, rows)];
    } else out = [section(`Material ${name}`, [row('record', 'not found in the materials block', 'raw')])];
    out.push(usedBySections(D, k), users);
    return out;
  }

  const tables = {
    'File structure': () => [
      section('Stream header', Object.entries(h).map(([k, v]) => row(k, v))),
      section('Blocks', f.blocks.map((b) => row(`Block ${b.num}: ${L.BLOCK_NAMES[b.num] || '?'}`,
        `offset ${b.start}, ${b.size} bytes, ${f.status[b.num]}`, String(f.status[b.num]).startsWith('decoded') ? 'ok' : 'raw'))),
    ],
    'Project data': () => {
      const b0 = f.byNum[0];
      const known = new Set(L.PROJECT.map((x) => x.off));
      const raw = [];
      for (let off = 0; off < Math.min(b0.size, 400) - 3; off += 4) {
        if (known.has(off)) continue;
        const v = r.i4(b0.data + off);
        if (v) raw.push(row(`i4 @${off}`, v, 'raw'));
      }
      return [section('Project data (block 0)', r.fieldRows(b0.data, L.PROJECT)),
        section('Other non-zero int32 values in block 0', raw)];
    },
    'Sections': () => [section(`Sections (${f.sections.size} of ${f.project.NoSecs} decoded)`,
      Array.from(f.sections, ([name, [typ, so]]) => row(name, `${typ}  ${fmtG(r.f8(so + 913))} x ${fmtG(r.f8(so + 921))}`)))],
    'Element classes': () => [section(`Element classes (${f.classes.size})`, Array.from(f.classes, ([name, [kind, co]]) =>
      row(name, kind === 'elfrm' ? `elfrm, section ${wstr(d, co + 129, 128)}` : kind)))],
    'Constraints': () => [section(`Constraints (${f.constraints.length})`, f.constraints.slice(0, 5000).map((o) => {
      const [master, slaves] = f.constraintNodes(o);
      let dofs = '';
      for (let k = 0; k < 6; k++) dofs += d[o + 130 + k] ? '1' : '0';
      return row(`${r.decode(o, L.CONSTRAINT[0])} master ${master}`, `DOFs ${dofs}; slaves: ${slaves.slice(0, 20).join(', ')}` +
        (slaves.length > 20 ? ` ... (${slaves.length})` : ''));
    }))],
  };

  const offsets = [0], conn = [];
  for (const ns of elemNodes) { conn.push(...ns); offsets.push(conn.length); }
  const typeLabels = [], typeIds = new Map();
  const etype = elemTypes.map((t) => { if (!typeIds.has(t)) { typeIds.set(t, typeLabels.length); typeLabels.push(t); } return typeIds.get(t); });
  return {
    geo: {
      kind: 'spf', path: name, ndm: 3, up: 'z', info, warnings, log: '', tables: Object.keys(tables),
      nodes: { names: f.nodeNames, xyz: f.coords },
      elements: { names: f.elemNames, type: etype, types: typeLabels, offsets, conn },
      ...overlayGeo(ov),
      ...defsGeo(D),
    },
    details: (kind, i) => (kind in D.defs ? defDetail(kind, i)
      : { node: nodeDetail, element: elemDetail, constraint: constraintDetail, load: loadDetail }[kind](i)),
    table: (t) => tables[t](),
    _file: f, _elemNodes: elemNodes,
  };
}

// reader.py: _definitions
function definitions(f, ov) {
  const r = f.r, d = f.data;
  const mats = defTable('Materials', ['Type', 'MeanStrength', 'LBStrength', 'Properties']);
  const matIndex = new Map();
  const mat = (name) => {
    if (!matIndex.has(name)) {
      matIndex.set(name, mats.names.length);
      mats.names.push(name);
      if (f.materials.has(name)) {
        const [typ, mo] = f.materials.get(name);
        const n = L.MATERIAL_PROP_COUNT[typ] || 0;
        const props = [];
        for (let k = 0; k < n; k++) props.push(r.f8(mo + L.MATERIAL_PROPS_OFF + 8 * k));
        mats.rows.push([typ, r.f8(mo + 955), r.f8(mo + 963), props]);
      } else mats.rows.push(['(not in the materials block)', '', '', []]);
    }
    return matIndex.get(name);
  };
  for (const name of f.materials.keys()) mat(name);
  const secs = defTable('Sections', ['Type', 'Dimension_ID0 (height)', 'Dimension_ID1 (width)', 'Dimension_ID2',
    'Longitudinal bars (number x BarDimension)', 'Stirrups (bar, spacing)', 'Materials']);
  const secIndex = new Map();
  const sectionMaterials = [], sectionProfile = [];
  for (const [name, [typ, so]] of f.sections) {
    secIndex.set(name, secs.names.length);
    secs.names.push(name);
    const dims = [r.f8(so + 913), r.f8(so + 921), r.f8(so + 929)];
    const end = so + L.SECTION_SIZES[typ];
    const stir = [r.i4(end - 456), r.f8(end - 452)];
    const mnames = [145, 273, 401].map((off) => wstr(d, so + off));
    secs.rows.push([typ, ...dims, barsText(f.sectionReinf(so)), stir, mnames.filter((x) => x).join(', ')]);
    sectionMaterials.push(mnames.filter((x) => x).map(mat));
    let prof = -1;
    if (typ in L.SECTION_SHAPES && dims[0] > 0 && dims[1] > 0) prof = addProfile(ov, { shape: 'rect', h: dims[0], b: dims[1], label: name });
    sectionProfile.push(prof);
  }
  const classes = defTable('Element classes', ['Kind', 'Section', 'Values']);
  const clsIndex = new Map(), clsSection = [];
  for (const [name, [kind, co]] of f.classes) {
    clsIndex.set(name, classes.names.length);
    classes.names.push(name);
    let sname = '', vals = [];
    if (kind === 'elfrm') {
      sname = wstr(d, co + 129);
      for (let k = 0; k < 5; k++) vals.push(r.f8(co + 257 + 8 * k));
      clsSection.push(secIndex.has(sname) ? secIndex.get(sname) : -1);
    } else {
      for (let k = 0; k < 6; k++) vals.push(r.f8(co + 128 + 8 * k));
      clsSection.push(-1);
    }
    classes.rows.push([kind, sname, vals]);
  }
  const elemClass = f.elemClass.map((c) => (clsIndex.has(c) ? clsIndex.get(c) : -1));
  return { defs: { section: secs, class: classes, material: mats }, elemClass,
    elemSection: elemClass.map((c) => (c >= 0 ? clsSection[c] : -1)), sectionMaterials, sectionProfile };
}
