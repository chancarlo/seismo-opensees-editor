// SeismoView front end: 3D view, picking, search and property panel.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/OrbitControls.js';

// ------------------------------------------------------------------ session
// LOCAL mode (standalone page / artifact): files are parsed in the page, no server.
const LOCAL = !!window.SEISMOVIEW_LOCAL;
let TOKEN = '', OPEN_AT_START = null;
if (!LOCAL) {
  const hashParams = new URLSearchParams(location.hash.slice(1));
  try { TOKEN = hashParams.get('token') || sessionStorage.getItem('seismoview-token') || ''; } catch { TOKEN = hashParams.get('token') || ''; }
  try { if (TOKEN) sessionStorage.setItem('seismoview-token', TOKEN); } catch { /* storage unavailable */ }
  OPEN_AT_START = hashParams.get('open');
  history.replaceState(null, '', location.pathname);   // keep the token out of the address bar
}

// backend: the local Python server, or the in-page parser in LOCAL mode
let localModel = null;
const backend = {
  details: async (kind, i) => (LOCAL ? localModel.details(kind, i) : (await api(`/api/details?kind=${kind}&i=${i}`)).sections),
  table: async (name) => (LOCAL ? localModel.table(name) : (await api(`/api/table?name=${encodeURIComponent(name)}`)).sections),
};

async function api(path, body) {
  const opt = { headers: { 'X-SeismoView-Token': TOKEN } };
  if (body !== undefined) {
    opt.method = 'POST';
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  const r = await fetch(path, opt);
  let data;
  try { data = await r.json(); } catch { throw new Error(`HTTP ${r.status}`); }
  if (!r.ok || data.error) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ------------------------------------------------------------------ three.js setup
const canvas = $('canvas');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setClearColor(0x16191d);
renderer.autoClear = false;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
let controls = null;

// axis triad in the lower-left corner
const triScene = new THREE.Scene();
const triCam = new THREE.OrthographicCamera(-1.6, 1.6, 1.6, -1.6, 0.1, 10);
triScene.add(new THREE.AxesHelper(1));
for (const [txt, pos, col] of [['X', [1.25, 0, 0], '#ff6b6b'], ['Y', [0, 1.25, 0], '#7ee787'], ['Z', [0, 0, 1.25], '#79b8ff']]) {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d'); g.fillStyle = col; g.font = 'bold 44px sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(txt, 32, 34);
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false }));
  s.position.set(...pos); s.scale.set(0.5, 0.5, 0.5); triScene.add(s);
}

function makeControls() {
  const target = controls ? controls.target.clone() : new THREE.Vector3();
  if (controls) controls.dispose();
  controls = new OrbitControls(camera, canvas);
  controls.target.copy(target);
  controls.enableDamping = false;
  controls.zoomToCursor = true;
  controls.screenSpacePanning = true;
  controls.addEventListener('change', requestRender);
}

function dot(size) {   // round point sprite
  const c = document.createElement('canvas'); c.width = c.height = size;
  const g = c.getContext('2d'); g.fillStyle = '#fff';
  g.beginPath(); g.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2); g.fill();
  return new THREE.CanvasTexture(c);
}
const DOT = dot(64);

// symbols for supports, releases, zero-length links (white, tinted by the material colour)
function glyph(kind) {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.strokeStyle = '#fff'; g.lineWidth = 7;
  g.beginPath();
  if (kind === 'square') { g.rect(12, 12, 40, 40); g.fill(); }
  else if (kind === 'triangle') { g.moveTo(32, 6); g.lineTo(60, 56); g.lineTo(4, 56); g.closePath(); g.fill(); }
  else if (kind === 'diamond') { g.moveTo(32, 4); g.lineTo(60, 32); g.lineTo(32, 60); g.lineTo(4, 32); g.closePath(); g.fill(); }
  else if (kind === 'ring') { g.arc(32, 32, 22, 0, Math.PI * 2); g.stroke(); }
  else if (kind === 'xbox') { g.rect(8, 8, 48, 48); g.moveTo(8, 8); g.lineTo(56, 56); g.moveTo(56, 8); g.lineTo(8, 56); g.stroke(); }
  else if (kind === 'disc') { g.arc(32, 32, 26, 0, Math.PI * 2); g.fill(); g.fillStyle = '#000'; g.beginPath(); g.arc(32, 32, 10, 0, Math.PI * 2); g.fill(); }
  return new THREE.CanvasTexture(c);
}
const GLYPH = Object.fromEntries(['square', 'triangle', 'diamond', 'ring', 'xbox', 'disc'].map((k) => [k, glyph(k)]));
const GLYPH_CHAR = { square: '■', triangle: '▲', diamond: '◆', ring: '○', xbox: '⊠', disc: '◉', dot: '●', arrow: '➜', line: '━' };

function pointsObj(pos, color, tex, size) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  // symbols stay visible inside extruded members
  const o = new THREE.Points(g, new THREE.PointsMaterial({
    size, sizeAttenuation: false, color, map: tex, alphaTest: 0.5, transparent: true, depthTest: false }));
  return o;
}
function linesObj(pos, color, opacity = 1) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity }));
}

// lighting for the extruded view (a head light that follows the camera)
const ambient = new THREE.AmbientLight(0xffffff, 0.55);
const headLight = new THREE.DirectionalLight(0xffffff, 1.0);
scene.add(ambient, headLight, headLight.target);

const PALETTE = ['#4e9fe5', '#e5864e', '#7ccf6a', '#d36ad3', '#e5c84e', '#4ed3c6', '#e55e6e', '#9b8cf0',
  '#b5d34e', '#f09bd0', '#8fb3c9', '#c9a27a'];

// ------------------------------------------------------------------ model state
let G = null;                 // geometry payload from the server
let P = null;                 // Float32Array of node positions (centred)
let center = new THREE.Vector3();
let radius = 1;
let typeVisible = [];
let typeColors = [];
let objs = {};                // three.js objects of the current model
let segElem = null;           // segment -> element index
let segNodes = null;          // segment -> [n0, n1] (flat)
let triElem = null, triNodes = null;
let pointElems = [];          // elements drawn as points (1 node)
let zeroElems = [];           // 2-node elements of zero length (links, springs): drawn as a symbol
let layers = [];              // supports, constraints, loads, ...: {group, label, color, glyph, obj, pick, n, visible}
let viewMode = 'lines';       // 'lines' | 'solid'
let hasSolid = null;          // Uint8Array per element: extruded shape available
let solidTri = null;          // per triangle of the extruded mesh (current index): element index
let solidTriAll = null, solidIndexAll = null;
let sel = null;               // {kind, i}
let lastPick = null;          // for cycling through overlapping items

function clearScene() {
  for (const o of Object.values(objs).concat(layers.map((l) => l.obj))) {
    if (!o) continue;
    scene.remove(o);
    o.geometry?.dispose();
    o.material?.dispose();
  }
  objs = {}; layers = [];
  solidTri = solidTriAll = solidIndexAll = null;
}

function buildScene(geo) {
  clearScene();
  G = geo;
  const xyz = geo.nodes.xyz;
  const nn = geo.nodes.names.length;
  // bounding box and centre (positions are stored centred for float precision)
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < nn; i++) for (let k = 0; k < 3; k++) {
    const v = Number(xyz[3 * i + k]);
    if (Number.isFinite(v)) { if (v < min[k]) min[k] = v; if (v > max[k]) max[k] = v; }
  }
  if (!nn) { min.fill(0); max.fill(1); }
  center.set((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
  radius = Math.max(1e-6, 0.5 * Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]));
  P = new Float32Array(nn * 3);
  for (let i = 0; i < nn; i++) {
    P[3 * i] = xyz[3 * i] - center.x; P[3 * i + 1] = xyz[3 * i + 1] - center.y; P[3 * i + 2] = xyz[3 * i + 2] - center.z;
  }
  const E = geo.elements;
  const ne = E.names.length;
  typeVisible = E.types.map(() => true);
  const typeColor = E.types.map((_, t) => new THREE.Color(PALETTE[t % PALETTE.length]));

  // count segments / triangles / point elements
  let nseg = 0, ntri = 0;
  pointElems = []; zeroElems = [];
  const isZero = (e) => {
    const a = E.conn[E.offsets[e]], b = E.conn[E.offsets[e] + 1];
    return a === b || (P[3 * a] === P[3 * b] && P[3 * a + 1] === P[3 * b + 1] && P[3 * a + 2] === P[3 * b + 2]);
  };
  const zero = new Uint8Array(ne);
  for (let e = 0; e < ne; e++) {
    const k = E.offsets[e + 1] - E.offsets[e];
    if (k === 1) pointElems.push(e);
    else if (k === 2 && isZero(e)) { zeroElems.push(e); zero[e] = 1; }
    else if (k === 2) nseg += 1;
    else if (k > 2) { nseg += k; ntri += k - 2; }
  }
  segElem = new Int32Array(nseg); segNodes = new Int32Array(nseg * 2);
  triElem = new Int32Array(ntri); triNodes = new Int32Array(ntri * 3);
  let s = 0, t = 0;
  for (let e = 0; e < ne; e++) {
    const a = E.offsets[e], b = E.offsets[e + 1], k = b - a;
    if (k === 2 && !zero[e]) { segElem[s] = e; segNodes[2 * s] = E.conn[a]; segNodes[2 * s + 1] = E.conn[a + 1]; s++; }
    else if (k > 2) {
      for (let j = 0; j < k; j++) {
        segElem[s] = e; segNodes[2 * s] = E.conn[a + j]; segNodes[2 * s + 1] = E.conn[a + (j + 1) % k]; s++;
      }
      for (let j = 1; j < k - 1; j++) {
        triElem[t] = e; triNodes[3 * t] = E.conn[a]; triNodes[3 * t + 1] = E.conn[a + j]; triNodes[3 * t + 2] = E.conn[a + j + 1]; t++;
      }
    }
  }
  // lines (non-indexed so each segment carries its element's colour)
  const lp = new Float32Array(nseg * 6), lc = new Float32Array(nseg * 6);
  for (let i = 0; i < nseg; i++) {
    const c = typeColor[E.type[segElem[i]]];
    for (let j = 0; j < 2; j++) {
      const n = segNodes[2 * i + j];
      lp.set(P.subarray(3 * n, 3 * n + 3), 6 * i + 3 * j);
      lc[6 * i + 3 * j] = c.r; lc[6 * i + 3 * j + 1] = c.g; lc[6 * i + 3 * j + 2] = c.b;
    }
  }
  const lg = new THREE.BufferGeometry();
  lg.setAttribute('position', new THREE.BufferAttribute(lp, 3));
  lg.setAttribute('color', new THREE.BufferAttribute(lc, 3));
  objs.lines = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ vertexColors: true }));
  scene.add(objs.lines);

  if (ntri) {
    const tp = new Float32Array(ntri * 9), tc = new Float32Array(ntri * 9);
    for (let i = 0; i < ntri; i++) {
      const c = typeColor[E.type[triElem[i]]];
      for (let j = 0; j < 3; j++) {
        const n = triNodes[3 * i + j];
        tp.set(P.subarray(3 * n, 3 * n + 3), 9 * i + 3 * j);
        tc[9 * i + 3 * j] = c.r; tc[9 * i + 3 * j + 1] = c.g; tc[9 * i + 3 * j + 2] = c.b;
      }
    }
    const tg = new THREE.BufferGeometry();
    tg.setAttribute('position', new THREE.BufferAttribute(tp, 3));
    tg.setAttribute('color', new THREE.BufferAttribute(tc, 3));
    objs.faces = new THREE.Mesh(tg, new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false }));
    scene.add(objs.faces);
  }

  if (pointElems.length) {
    const pp = new Float32Array(pointElems.length * 3), pc = new Float32Array(pointElems.length * 3);
    pointElems.forEach((e, i) => {
      const n = E.conn[E.offsets[e]];
      pp.set(P.subarray(3 * n, 3 * n + 3), 3 * i);
      const c = typeColor[E.type[e]]; pc[3 * i] = c.r; pc[3 * i + 1] = c.g; pc[3 * i + 2] = c.b;
    });
    const pg = new THREE.BufferGeometry();
    pg.setAttribute('position', new THREE.BufferAttribute(pp, 3));
    pg.setAttribute('color', new THREE.BufferAttribute(pc, 3));
    objs.pointElems = new THREE.Points(pg, new THREE.PointsMaterial({
      size: 11, sizeAttenuation: false, vertexColors: true, map: DOT, alphaTest: 0.5, transparent: true }));
    scene.add(objs.pointElems);
  }

  if (zeroElems.length) {
    const pp = new Float32Array(zeroElems.length * 3), pc = new Float32Array(zeroElems.length * 3);
    zeroElems.forEach((e, i) => {
      const n = E.conn[E.offsets[e]];
      pp.set(P.subarray(3 * n, 3 * n + 3), 3 * i);
      const c = typeColor[E.type[e]]; pc[3 * i] = c.r; pc[3 * i + 1] = c.g; pc[3 * i + 2] = c.b;
    });
    const pg = new THREE.BufferGeometry();
    pg.setAttribute('position', new THREE.BufferAttribute(pp, 3));
    pg.setAttribute('color', new THREE.BufferAttribute(pc, 3));
    objs.zeroElems = new THREE.Points(pg, new THREE.PointsMaterial({
      size: 13, sizeAttenuation: false, vertexColors: true, map: GLYPH.xbox, alphaTest: 0.5, transparent: true }));
    scene.add(objs.zeroElems);
  }

  // extruded shapes available?
  hasSolid = new Uint8Array(ne);
  for (const e of (geo.solid?.elems || [])) hasSolid[e] = 1;
  typeColors = typeColor;
  buildLayers(geo);

  const ng = new THREE.BufferGeometry();
  ng.setAttribute('position', new THREE.BufferAttribute(P, 3));
  objs.nodes = new THREE.Points(ng, new THREE.PointsMaterial({
    size: 4, sizeAttenuation: false, color: 0xb8c0ca, map: DOT, alphaTest: 0.5, transparent: true }));
  objs.nodes.visible = $('show-nodes').checked;
  scene.add(objs.nodes);
  // nodes and one-node elements head the layer list, so points can be switched off like any overlay
  const pts = [{ group: 'Points', label: 'Nodes', color: '#b8c0ca', glyph: 'dot', obj: objs.nodes, pick: null,
    n: nn, note: '', visible: objs.nodes.visible, key: 'nodes' }];
  if (pointElems.length) {
    pts.push({ group: 'Points', label: 'Point elements (one node, e.g. lumped masses)', color: '#d8dde4', glyph: 'dot',
      obj: objs.pointElems, pick: null, n: pointElems.length, note: 'drawn as ● in their element type colour',
      visible: true, key: 'pointElems' });
  }
  layers.unshift(...pts);

  camera.near = radius / 1000; camera.far = radius * 200; camera.updateProjectionMatrix();
  $('up-axis').value = geo.up === 'y' ? 'y' : 'z';
  setUp($('up-axis').value, false);
  setView('iso');
  buildLegend(typeColor);
  buildLayerLegend();
  setMode(viewMode, false);
  applyColors();
}

function applyVisibility() {
  if (!G) return;
  const E = G.elements;
  // lines: rebuild the index of visible segments
  const idx = [];
  const solidOn = viewMode === 'solid' && !!objs.solid;
  for (let i = 0; i < segElem.length; i++) {
    const e = segElem[i];
    if (typeVisible[E.type[e]] && !(solidOn && hasSolid[e])) idx.push(2 * i, 2 * i + 1);
  }
  objs.lines.geometry.setIndex(idx.length === segElem.length * 2 ? null : idx);
  if (objs.faces) {
    const t = [];
    for (let i = 0; i < triElem.length; i++) if (typeVisible[E.type[triElem[i]]]) t.push(3 * i, 3 * i + 1, 3 * i + 2);
    objs.faces.geometry.setIndex(t.length === triElem.length * 3 ? null : t);
  }
  if (objs.pointElems) {
    const t = [];
    pointElems.forEach((e, i) => { if (typeVisible[E.type[e]]) t.push(i); });
    objs.pointElems.geometry.setIndex(t.length === pointElems.length ? null : t);
  }
  if (objs.zeroElems) {
    const t = [];
    zeroElems.forEach((e, i) => { if (typeVisible[E.type[e]]) t.push(i); });
    objs.zeroElems.geometry.setIndex(t.length === zeroElems.length ? null : t);
  }
  if (objs.solid) {
    const all = typeVisible.every(Boolean);
    if (all) { objs.solid.geometry.setIndex(new THREE.BufferAttribute(solidIndexAll, 1)); solidTri = solidTriAll; }
    else {
      let n = 0;
      for (let i = 0; i < solidTriAll.length; i++) if (typeVisible[E.type[solidTriAll[i]]]) n++;
      const ix = new Uint32Array(n * 3), te = new Int32Array(n);
      for (let i = 0, j = 0; i < solidTriAll.length; i++) {
        if (!typeVisible[E.type[solidTriAll[i]]]) continue;
        ix[3 * j] = solidIndexAll[3 * i]; ix[3 * j + 1] = solidIndexAll[3 * i + 1]; ix[3 * j + 2] = solidIndexAll[3 * i + 2];
        te[j++] = solidTriAll[i];
      }
      objs.solid.geometry.setIndex(new THREE.BufferAttribute(ix, 1)); solidTri = te;
    }
  }
  requestRender();
}

// ------------------------------------------------------------------ element colours
let colorBy = 'type';
let solidVertElem = null;
const ORIENT_COLORS = [['vertical', new THREE.Color('#4e9fe5')], ['horizontal', new THREE.Color('#e5864e')],
  ['inclined', new THREE.Color('#7ccf6a')]];
const GREY = new THREE.Color('#6b7380');

function makeElemColor() {
  const E = G.elements;
  if (colorBy === 'orient') {
    const up = $('up-axis').value === 'y' ? 1 : 2;
    return (e) => {
      if (E.offsets[e + 1] - E.offsets[e] !== 2) return typeColors[E.type[e]];
      const a = E.conn[E.offsets[e]], b = E.conn[E.offsets[e] + 1];
      const d = [0, 1, 2].map((k) => P[3 * b + k] - P[3 * a + k]), L = Math.hypot(...d);
      if (!L) return typeColors[E.type[e]];
      const c = Math.abs(d[up]) / L;
      return ORIENT_COLORS[c > 0.995 ? 0 : c < 0.005 ? 1 : 2][1];
    };
  }
  if (colorBy === 'section') {
    const prof = new Map();
    (G.solid?.elems || []).forEach((e, k) => prof.set(e, G.solid.prof[k]));
    const cache = new Map();
    return (e) => {
      const p = prof.get(e);
      if (p === undefined) return GREY;
      if (!cache.has(p)) cache.set(p, new THREE.Color().setHSL((p * 0.61803) % 1, 0.55, 0.58));
      return cache.get(p);
    };
  }
  return (e) => typeColors[E.type[e]];
}

function applyColors() {
  if (!G) return;
  const col = makeElemColor(), E = G.elements;
  const fill = (obj, elemOf, perItem) => {
    if (!obj) return;
    const attr = obj.geometry.getAttribute('color'), a = attr.array;
    const n = a.length / 3 / perItem;
    for (let i = 0; i < n; i++) {
      const c = col(elemOf(i));
      for (let j = 0; j < perItem; j++) { const v = 3 * (i * perItem + j); a[v] = c.r; a[v + 1] = c.g; a[v + 2] = c.b; }
    }
    attr.needsUpdate = true;
  };
  fill(objs.lines, (i) => segElem[i], 2);
  fill(objs.faces, (i) => triElem[i], 3);
  fill(objs.pointElems, (i) => pointElems[i], 1);
  fill(objs.zeroElems, (i) => zeroElems[i], 1);
  fill(objs.solid, (i) => solidVertElem[i], 1);
  const key = $('color-key');
  key.innerHTML = '';
  if (colorBy === 'orient') {
    for (const [name, c] of ORIENT_COLORS) key.insertAdjacentHTML('beforeend', `<span class="k"><span class="sw" style="background:#${c.getHexString()}"></span>${name}</span>`);
  } else if (colorBy === 'section') {
    key.insertAdjacentHTML('beforeend', `<span class="k">one colour per section shape (${(G.solid?.profiles || []).length}); grey: no section known</span>`);
  }
  requestRender();
}

// ------------------------------------------------------------------ supports, constraints, loads, ...
const SUPPORT_KINDS = [
  ['Fixed (all DOFs restrained)', '#ff6b6b', 'square'],
  ['Pinned (translations restrained)', '#ffb86b', 'triangle'],
  ['Partially restrained', '#c58af9', 'diamond'],
];
const CONS_COLORS = ['#ff4dd2', '#ffa94d', '#c3f73a', '#ffa94d', '#a78bfa', '#f0f0f0'];
const LOAD_COLORS = ['#ffe066', '#ff6b9e', '#7cf2a0', '#ff9b5c', '#d0a8ff', '#a0e7ff'];

function dofAxis(label) {   // 'x' -> [0, false], 'rz' -> [2, true]
  const m = /^(r?)([xyz])$/.exec(label || '');
  return m ? ['xyz'.indexOf(m[2]), m[1] === 'r'] : null;
}

function addLayer(group, label, color, gl, obj, pick, n, note = '') {
  obj.renderOrder = obj.isPoints ? 5 : 2;
  scene.add(obj);
  layers.push({ group, label, color, glyph: gl, obj, pick, n: n ?? pick.ids.length, note, visible: true });
}

function nodePos(ids) {
  const pos = new Float32Array(ids.length * 3);
  ids.forEach((n, i) => pos.set(P.subarray(3 * n, 3 * n + 3), 3 * i));
  return pos;
}

// arrow along unit vector d ending at p (force) or starting at p (moment, double head)
function arrow(lines, shafts, p, d, L, moment) {
  const tail = moment ? p : p.map((v, k) => v - d[k] * L);
  const tip = moment ? p.map((v, k) => v + d[k] * L) : p;
  lines.push(...tail, ...tip); shafts.push(...tail, ...tip);
  const a = Math.abs(d[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = [d[1] * a[2] - d[2] * a[1], d[2] * a[0] - d[0] * a[2], d[0] * a[1] - d[1] * a[0]];
  const nu = Math.hypot(...u); for (let k = 0; k < 3; k++) u[k] /= nu;
  const w = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]];
  const heads = moment ? [0, 0.28] : [0];
  for (const back of heads) {
    const t = tip.map((v, k) => v - d[k] * back * L);
    for (const q of [u, w]) for (const sgn of [1, -1]) {
      lines.push(...t, ...t.map((v, k) => v - d[k] * 0.28 * L + sgn * q[k] * 0.11 * L));
    }
  }
}

function buildLayers(geo) {
  const L = radius * 0.06;                       // symbol size in model units
  const dofs = geo.dofs || ['x', 'y', 'z', 'rx', 'ry', 'rz'];
  // supports, by kind of restraint
  const S = geo.supports || { node: [], fix: [] };
  const cat = S.node.map((n, i) => {
    const f = String(S.fix[i]);
    let all = true, trans = true, rot = false;
    for (let k = 0; k < f.length; k++) {
      const ax = dofAxis(dofs[k]), on = f[k] === '1';
      if (!on) all = false;
      if (ax && !ax[1] && !on) trans = false;
      if (ax && ax[1] && on) rot = true;
    }
    return all ? 0 : (trans && !rot) ? 1 : 2;
  });
  SUPPORT_KINDS.forEach(([label, color, gl], c) => {
    const ids = S.node.filter((_, i) => cat[i] === c);
    if (!ids.length) return;
    const pos = nodePos(ids);
    addLayer('Supports', label, color, gl, pointsObj(pos, color, GLYPH[gl], 13), { pts: pos, kind: 'node', ids });
  });
  // constraints: a line from the master node to each slave node
  const C = geo.constraints || { types: [], type: [], master: [], offsets: [0], slaves: [] };
  let nonDia = 0;
  C.types.forEach((t, ti) => {
    const nodes = [], ids = [];
    let n = 0;
    for (let k = 0; k < C.master.length; k++) {
      if (C.type[k] !== ti) continue;
      n++;
      for (let j = C.offsets[k]; j < C.offsets[k + 1]; j++) { nodes.push(C.master[k], C.slaves[j]); ids.push(k); }
    }
    const dia = /diaphragm/i.test(t);
    const color = dia ? '#3fe0d0' : CONS_COLORS[nonDia++ % CONS_COLORS.length];
    const pos = nodePos(nodes);
    addLayer('Constraints', t, color, 'line', linesObj(pos, color, dia ? 0.22 : 1),
      { segs: pos, kind: 'constraint', ids }, n);
    if (/diaphragm/i.test(t)) layers[layers.length - 1].note = 'lines from the master node to each slave node';
  });
  // nodal loads: arrows of fixed length (values are in the properties)
  const Ld = geo.loads || { cats: [], cat: [], node: [], dof: [], value: [] };
  Ld.cats.forEach((cname, ci) => {
    const lines = [], shafts = [], ids = [];
    let skipped = 0, n = 0;
    for (let k = 0; k < Ld.node.length; k++) {
      if (Ld.cat[k] !== ci) continue;
      n++;
      const ax = Ld.dof[k] >= 0 ? dofAxis(dofs[Ld.dof[k]]) : null;
      if (!ax) { skipped++; continue; }
      const d = [0, 0, 0]; d[ax[0]] = Ld.value[k] < 0 ? -1 : 1;
      const m = Ld.node[k];
      arrow(lines, shafts, [P[3 * m], P[3 * m + 1], P[3 * m + 2]], d, L, ax[1]);
      ids.push(k);
    }
    const color = LOAD_COLORS[ci % LOAD_COLORS.length];
    addLayer('Loads', cname, color, 'arrow', linesObj(new Float32Array(lines), color),
      { segs: new Float32Array(shafts), kind: 'load', ids }, n,
      skipped ? `${skipped} with an unknown direction are not drawn` : '');
  });
  // nodal masses that are not elements (OpenSees)
  const M = geo.masses || { node: [] };
  if (M.node.length) {
    const pos = nodePos(M.node);
    addLayer('Masses', 'Nodal mass', '#e8e8e8', 'disc', pointsObj(pos, '#e8e8e8', GLYPH.disc, 12),
      { pts: pos, kind: 'node', ids: M.node });
  }
  // element releases and rigid end offsets
  const E = geo.elements;
  const R = geo.releases || { elems: [], flags: [], labels: [] };
  if (R.elems.length) {
    const pts = [], ids = [];
    R.elems.forEach((e, k) => {
      const a = E.conn[E.offsets[e]], b = E.conn[E.offsets[e] + 1];
      const ends = new Set();
      [...String(R.flags[k])].forEach((f, j) => {
        if (f !== '1') return;
        const lab = R.labels[j] || '';
        ends.add(/ at I$/.test(lab) ? 0.15 : / at J$/.test(lab) ? 0.85 : 0.5);
      });
      for (const t of ends) {
        for (let c = 0; c < 3; c++) pts.push(P[3 * a + c] * (1 - t) + P[3 * b + c] * t);
        ids.push(e);
      }
    });
    const pos = new Float32Array(pts);
    addLayer('Element ends', 'Releases', '#ffffff', 'ring', pointsObj(pos, '#ffffff', GLYPH.ring, 12),
      { pts: pos, kind: 'element', ids }, R.elems.length,
      R.labels.every((l) => !/ at [IJ]$/.test(l)) ? 'drawn at mid-length: which end is released is not decoded' : '');
  }
  const O = geo.end_offsets || { elems: [], d: [] };
  if (O.elems.length) {
    const pts = [], ids = [];
    O.elems.forEach((e, k) => {
      const a = E.conn[E.offsets[e]], b = E.conn[E.offsets[e] + 1];
      [[a, 0], [b, 3]].forEach(([n, o]) => {
        for (let c = 0; c < 3; c++) pts.push(P[3 * n + c]);
        for (let c = 0; c < 3; c++) pts.push(P[3 * n + c] + O.d[6 * k + o + c]);
        ids.push(e);
      });
    });
    const pos = new Float32Array(pts);
    addLayer('Element ends', 'Rigid end offsets', '#ff4d4d', 'line', linesObj(pos, '#ff4d4d'),
      { segs: pos, kind: 'element', ids }, O.elems.length, geo.kind === 'spf' ? 'offset fields not verified yet' : '');
  }
  if (zeroElems.length) {
    layers.push({ group: 'Element ends', label: 'Zero-length elements (links, springs)', color: '#d8dde4', glyph: 'xbox',
      obj: objs.zeroElems, pick: null, n: zeroElems.length, note: 'drawn as ⊠ in their element type colour', visible: true });
  }
}

function setLayerVisible(l, v) {
  l.visible = v; l.obj.visible = v;
  if (l.cb) l.cb.checked = v;
  if (l.key === 'nodes') $('show-nodes').checked = v;
  requestRender();
}

function toggleLayer(key) {
  const l = layers.find((x) => x.key === key);
  if (l) setLayerVisible(l, !l.visible);
}

function buildLayerLegend() {
  const box = $('layers'); box.innerHTML = '';
  let group = null;
  for (const l of layers) {
    if (l.group !== group) {
      group = l.group;
      const h = document.createElement('div'); h.className = 'grp'; h.textContent = group; box.appendChild(h);
    }
    const lab = document.createElement('label');
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = l.visible;
    l.cb = cb;
    cb.onchange = () => setLayerVisible(l, cb.checked);
    const sw = document.createElement('span'); sw.className = 'sw glyph'; sw.style.color = l.color;
    sw.textContent = GLYPH_CHAR[l.glyph] || '■';
    const nm = document.createElement('span'); nm.textContent = l.label;
    const n = document.createElement('span'); n.className = 'n'; n.textContent = l.n.toLocaleString();
    lab.append(cb, sw, nm, n); box.appendChild(lab);
    if (l.note) { const d = document.createElement('div'); d.className = 'note'; d.textContent = l.note; box.appendChild(d); }
  }
  if (!layers.length) box.textContent = '(none in this model)';
}

// ------------------------------------------------------------------ extruded view
function outline(pr) {    // section outline as [u0, v0, u1, v1, ...]: u along the height direction, v across
  const cy = pr.cy || 0, cz = pr.cz || 0;
  if (pr.shape === 'circle') {
    const out = [], r = pr.d / 2, m = 16;
    for (let j = 0; j < m; j++) out.push(cy + r * Math.cos(2 * Math.PI * j / m), cz + r * Math.sin(2 * Math.PI * j / m));
    return { pts: out, smooth: true };
  }
  const h = pr.h / 2, b = pr.b / 2;
  return { pts: [cy - h, cz - b, cy + h, cz - b, cy + h, cz + b, cy - h, cz + b], smooth: false };
}

function buildSolid() {
  const S = G.solid, E = G.elements;
  if (!S || !S.elems.length) return;
  const outl = S.profiles.map(outline);
  const offIdx = new Map();
  (G.end_offsets?.elems || []).forEach((e, k) => offIdx.set(e, k));
  let nv = 0, nt = 0, ned = 0;
  for (let k = 0; k < S.elems.length; k++) {
    const o = outl[S.prof[k]], m = o.pts.length / 2;
    nv += 6 * m; nt += 2 * m + 2 * (m - 2); ned += o.smooth ? 2 * m : 3 * m;
  }
  const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), col = new Float32Array(nv * 3);
  const idx = new Uint32Array(nt * 3), triE = new Int32Array(nt), edges = new Float32Array(ned * 6);
  const vertE = new Int32Array(nv);
  let v = 0, t = 0, ed = 0;
  const A = [0, 0, 0], B = [0, 0, 0], x = [0, 0, 0], w = [0, 0, 0];
  let curE = 0;
  const put = (p, n, c) => { vertE[v] = curE; pos.set(p, 3 * v); nor.set(n, 3 * v); col[3 * v] = c.r; col[3 * v + 1] = c.g; col[3 * v + 2] = c.b; return v++; };
  const tri = (a, b, c, n, e) => {   // keep the winding consistent with the normal
    const ab = [0, 1, 2].map((k) => pos[3 * b + k] - pos[3 * a + k]), ac = [0, 1, 2].map((k) => pos[3 * c + k] - pos[3 * a + k]);
    const cr = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
    if (cr[0] * n[0] + cr[1] * n[1] + cr[2] * n[2] < 0) { const s_ = b; b = c; c = s_; }
    idx[3 * t] = a; idx[3 * t + 1] = b; idx[3 * t + 2] = c; triE[t++] = e;
  };
  const edge = (p, q) => { edges.set(p, 6 * ed); edges.set(q, 6 * ed + 3); ed++; };
  for (let k = 0; k < S.elems.length; k++) {
    const e = S.elems[k], o = outl[S.prof[k]], m = o.pts.length / 2;
    const a = E.conn[E.offsets[e]], b = E.conn[E.offsets[e] + 1];
    const ok = offIdx.get(e);
    curE = e;
    for (let c = 0; c < 3; c++) {
      A[c] = P[3 * a + c] + (ok !== undefined ? G.end_offsets.d[6 * ok + c] : 0);
      B[c] = P[3 * b + c] + (ok !== undefined ? G.end_offsets.d[6 * ok + 3 + c] : 0);
      x[c] = B[c] - A[c];
    }
    const len = Math.hypot(...x); if (!len) continue;
    for (let c = 0; c < 3; c++) x[c] /= len;
    const h = [S.dir[3 * k], S.dir[3 * k + 1], S.dir[3 * k + 2]];
    w[0] = x[1] * h[2] - x[2] * h[1]; w[1] = x[2] * h[0] - x[0] * h[2]; w[2] = x[0] * h[1] - x[1] * h[0];
    const Q = [];
    let cu = 0, cv = 0;
    for (let j = 0; j < m; j++) { cu += o.pts[2 * j] / m; cv += o.pts[2 * j + 1] / m; }
    const cen = [0, 1, 2].map((c) => h[c] * cu + w[c] * cv);
    for (let j = 0; j < m; j++) Q.push([0, 1, 2].map((c) => h[c] * o.pts[2 * j] + w[c] * o.pts[2 * j + 1]));
    const col0 = typeColors[E.type[e]];
    const at = (base, q) => [base[0] + q[0], base[1] + q[1], base[2] + q[2]];
    for (let j = 0; j < m; j++) {
      const q0 = Q[j], q1 = Q[(j + 1) % m];
      let n0, n1;
      if (o.smooth) { n0 = q0.map((s_, c) => s_ - cen[c]); n1 = q1.map((s_, c) => s_ - cen[c]); }
      else {
        const mid = q0.map((s_, c) => (s_ + q1[c]) / 2 - cen[c]);
        const d = q1.map((s_, c) => s_ - q0[c]);
        let n = [d[1] * x[2] - d[2] * x[1], d[2] * x[0] - d[0] * x[2], d[0] * x[1] - d[1] * x[0]];
        if (n[0] * mid[0] + n[1] * mid[1] + n[2] * mid[2] < 0) n = n.map((s_) => -s_);
        n0 = n1 = n;
      }
      const v0 = put(at(A, q0), n0, col0), v1 = put(at(A, q1), n1, col0), v2 = put(at(B, q1), n1, col0), v3 = put(at(B, q0), n0, col0);
      const nf = n0.map((s_, c) => s_ + n1[c]);
      tri(v0, v1, v2, nf, e); tri(v0, v2, v3, nf, e);
      edge(at(A, q0), at(A, q1)); edge(at(B, q0), at(B, q1));
      if (!o.smooth) edge(at(A, q0), at(B, q0));
    }
    for (const [base, sg] of [[A, -1], [B, 1]]) {
      const nx = x.map((s_) => s_ * sg), first = v;
      for (let j = 0; j < m; j++) put(at(base, Q[j]), nx, col0);
      for (let j = 1; j < m - 1; j++) tri(first, first + j, first + j + 1, nx, e);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeBoundingSphere();
  solidIndexAll = idx; solidTriAll = triE; solidTri = triE; solidVertElem = vertE;
  objs.solid = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }));
  objs.solidEdges = linesObj(edges, 0x0b0d10, 0.55);
  scene.add(objs.solid, objs.solidEdges);
  setOpacity(+$('solid-opacity').value);
  applyColors();
}

function setOpacity(op) {
  if (!objs.solid) return;
  const mat = objs.solid.material;
  mat.opacity = op; mat.transparent = op < 1; mat.depthWrite = op >= 1; mat.needsUpdate = true;
  objs.solidEdges.material.opacity = 0.55 * op;
  requestRender();
}

function setMode(mode, user = true) {
  viewMode = mode;
  for (const b of document.querySelectorAll('#mode-btns button')) b.classList.toggle('on', b.dataset.mode === mode);
  $('opacity-opt').hidden = mode !== 'solid';
  if (!G) return;
  if (mode === 'solid' && !objs.solid) {
    const t0 = performance.now();
    buildSolid();
    if (user && objs.solid) $('status').textContent = `${G.solid.elems.length.toLocaleString()} members extruded in ${(performance.now() - t0).toFixed(0)} ms`;
  }
  if (objs.solid) objs.solid.visible = objs.solidEdges.visible = mode === 'solid';
  if (user && mode === 'solid' && !objs.solid) {
    $('status').textContent = 'No extruded shapes in this model: ' + (G.solid?.note || 'no section dimensions known');
  }
  applyVisibility();
}

// ------------------------------------------------------------------ camera views
function setUp(axis, keepView = true) {
  camera.up.set(0, axis === 'y' ? 1 : 0, axis === 'z' ? 1 : 0);
  makeControls();
  if (keepView) setView('iso');
}

function setView(v) {
  if (!controls) return;
  const up = camera.up.clone();
  const yUp = up.y === 1;   // Y-up: horizontal plane is XZ
  let dir;
  switch (v) {
    case 'top': dir = up.clone(); break;
    case 'front': dir = yUp ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, -1, 0); break;
    case 'side': dir = new THREE.Vector3(1, 0, 0); break;
    case 'fit': dir = camera.position.clone().sub(controls.target).normalize(); break;
    default: dir = yUp ? new THREE.Vector3(1, 0.8, 1.2) : new THREE.Vector3(1, -1.2, 0.8); break;
  }
  dir.normalize();
  if (v === 'top') {   // avoid a degenerate up vector when looking straight down
    dir.add(yUp ? new THREE.Vector3(0, 0, 1e-4) : new THREE.Vector3(0, -1e-4, 0)).normalize();
  }
  const dist = radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) * 1.05;
  controls.target.set(0, 0, 0);
  camera.position.copy(dir.multiplyScalar(dist));
  camera.lookAt(controls.target);
  controls.update();
  requestRender();
}

function focusOn(points, size) {
  const c = new THREE.Vector3();
  for (const p of points) c.add(p);
  c.divideScalar(points.length);
  const dir = camera.position.clone().sub(controls.target).normalize();
  const dist = Math.max(size * 3, radius * 0.08) / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2));
  controls.target.copy(c);
  camera.position.copy(c).add(dir.multiplyScalar(dist));
  controls.update();
  requestRender();
}

// ------------------------------------------------------------------ rendering
let renderPending = false;
function requestRender() {
  if (!renderPending) { renderPending = true; requestAnimationFrame(render); }
}
function render() {
  renderPending = false;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.floor(w * renderer.getPixelRatio()) || canvas.height !== Math.floor(h * renderer.getPixelRatio())) {
    renderer.setSize(w, h, false);
    camera.aspect = w / Math.max(1, h); camera.updateProjectionMatrix();
  }
  renderer.setViewport(0, 0, w, h); renderer.setScissorTest(false);
  renderer.clear();
  headLight.position.copy(camera.position);
  if (controls) headLight.target.position.copy(controls.target);
  renderer.render(scene, camera);
  // triad
  const s = 90;
  triCam.position.copy(camera.position).sub(controls ? controls.target : new THREE.Vector3()).normalize().multiplyScalar(4);
  triCam.up.copy(camera.up); triCam.lookAt(0, 0, 0);
  renderer.setScissorTest(true); renderer.setScissor(0, 22, s, s); renderer.setViewport(0, 22, s, s);
  renderer.clearDepth(); renderer.render(triScene, triCam);
  renderer.setScissorTest(false);
}
new ResizeObserver(requestRender).observe(canvas);

// ------------------------------------------------------------------ picking (screen space)
let screen = null;   // projected node positions [x, y, depth, visible]
function projectNodes() {
  const n = P.length / 3;
  if (!screen || screen.length !== n * 4) screen = new Float32Array(n * 4);
  const m = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  for (let i = 0; i < n; i++) {
    const x = P[3 * i], y = P[3 * i + 1], z = P[3 * i + 2];
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const cz = m[2] * x + m[6] * y + m[10] * z + m[14];
    screen[4 * i] = (cx / cw * 0.5 + 0.5) * w;
    screen[4 * i + 1] = (-cy / cw * 0.5 + 0.5) * h;
    screen[4 * i + 2] = cz / cw;
    screen[4 * i + 3] = cw > 0 ? 1 : 0;
  }
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  let t = L ? ((px - ax) * dx + (py - ay) * dy) / L : 0;
  t = Math.max(0, Math.min(1, t));
  return [Math.hypot(px - ax - t * dx, py - ay - t * dy), t];
}

function projector() {
  const m = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  return (x, y, z, out) => {
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    out[0] = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / cw * 0.5 + 0.5) * w;
    out[1] = (-(m[1] * x + m[5] * y + m[9] * z + m[13]) / cw * 0.5 + 0.5) * h;
    out[2] = (m[2] * x + m[6] * y + m[10] * z + m[14]) / cw;
    out[3] = cw > 0 ? 1 : 0;
    return out;
  };
}
const raycaster = new THREE.Raycaster();

function pickAll(px, py) {
  if (!G) return [];
  projectNodes();
  const E = G.elements, S = screen;
  const NODE_R = 7, LINE_R = 5;
  const best = new Map();
  const add = (kind, i, d, z, pri) => {
    const key = kind + ':' + i, o = best.get(key);
    if (!o || o.d > d) best.set(key, { kind, i, d, z, pri });
  };
  if (objs.nodes.visible) {
    for (let i = 0, n = P.length / 3; i < n; i++) {
      if (!S[4 * i + 3]) continue;
      const d = Math.hypot(S[4 * i] - px, S[4 * i + 1] - py);
      if (d < NODE_R) add('node', i, d, S[4 * i + 2], 0);
    }
  }
  const symElems = (objs.pointElems?.visible ? pointElems : []).concat(objs.zeroElems?.visible ? zeroElems : []);
  for (const e of symElems) {
    if (!typeVisible[E.type[e]]) continue;
    const n = E.conn[E.offsets[e]];
    if (!S[4 * n + 3]) continue;
    const d = Math.hypot(S[4 * n] - px, S[4 * n + 1] - py);
    if (d < NODE_R + 2) add('element', e, d, S[4 * n + 2], 1);
  }
  const solidOn = viewMode === 'solid' && objs.solid?.visible;
  for (let s = 0; s < segElem.length; s++) {
    const e = segElem[s];
    if (!typeVisible[E.type[e]] || (solidOn && hasSolid[e])) continue;
    const a = segNodes[2 * s], b = segNodes[2 * s + 1];
    if (!S[4 * a + 3] || !S[4 * b + 3]) continue;
    const ax = S[4 * a], ay = S[4 * a + 1], bx = S[4 * b], by = S[4 * b + 1];
    if (px < Math.min(ax, bx) - LINE_R || px > Math.max(ax, bx) + LINE_R ||
        py < Math.min(ay, by) - LINE_R || py > Math.max(ay, by) + LINE_R) continue;
    const [d, t] = segDist(px, py, ax, ay, bx, by);
    if (d < LINE_R) add('element', e, d, S[4 * a + 2] * (1 - t) + S[4 * b + 2] * t, 2);
  }
  for (let t = 0; t < triElem.length; t++) {
    const e = triElem[t];
    if (best.has('element:' + e) || !typeVisible[E.type[e]]) continue;
    const [a, b, c] = [triNodes[3 * t], triNodes[3 * t + 1], triNodes[3 * t + 2]];
    if (!S[4 * a + 3] || !S[4 * b + 3] || !S[4 * c + 3]) continue;
    if (inTri(px, py, S[4 * a], S[4 * a + 1], S[4 * b], S[4 * b + 1], S[4 * c], S[4 * c + 1])) {
      add('element', e, LINE_R, (S[4 * a + 2] + S[4 * b + 2] + S[4 * c + 2]) / 3, 3);
    }
  }
  // supports, constraints, loads, releases, offsets
  const pr = projector(), A = [0, 0, 0, 0], B = [0, 0, 0, 0];
  for (const l of layers) {
    if (!l.visible || !l.pick) continue;
    const pk = l.pick;
    if (pk.pts) {
      for (let j = 0; j < pk.ids.length; j++) {
        pr(pk.pts[3 * j], pk.pts[3 * j + 1], pk.pts[3 * j + 2], A);
        if (!A[3]) continue;
        const d = Math.hypot(A[0] - px, A[1] - py);
        if (d < NODE_R + 2) add(pk.kind, pk.ids[j], d, A[2], 1);
      }
    } else {
      const g = pk.segs;
      for (let j = 0; j < pk.ids.length; j++) {
        pr(g[6 * j], g[6 * j + 1], g[6 * j + 2], A); pr(g[6 * j + 3], g[6 * j + 4], g[6 * j + 5], B);
        if (!A[3] || !B[3]) continue;
        if (px < Math.min(A[0], B[0]) - LINE_R || px > Math.max(A[0], B[0]) + LINE_R ||
            py < Math.min(A[1], B[1]) - LINE_R || py > Math.max(A[1], B[1]) + LINE_R) continue;
        const [d, t] = segDist(px, py, A[0], A[1], B[0], B[1]);
        if (d < LINE_R) add(pk.kind, pk.ids[j], d, A[2] * (1 - t) + B[2] * t, 2);
      }
    }
  }
  // extruded members: ray cast against the mesh
  if (solidOn) {
    raycaster.setFromCamera(new THREE.Vector2(px / canvas.clientWidth * 2 - 1, 1 - py / canvas.clientHeight * 2), camera);
    const hit = raycaster.intersectObject(objs.solid, false)[0];
    if (hit && solidTri) {
      // what lies behind the surface under the cursor is hidden: drop it (symbols drawn on top stay)
      const zHit = hit.point.clone().project(camera).z;
      for (const [key, o] of best) if (o.pri !== 1 && o.z > zHit + 1e-5) best.delete(key);
      add('element', solidTri[hit.faceIndex], LINE_R - 1, zHit, 2);
    }
  }
  const out = [...best.values()];
  out.sort((p, q) => (p.d - q.d) || (p.pri - q.pri) || (p.z - q.z));
  return out;
}

function inTri(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  return !(((d1 < 0) || (d2 < 0) || (d3 < 0)) && ((d1 > 0) || (d2 > 0) || (d3 > 0)));
}

let down = null;
canvas.addEventListener('pointerdown', (ev) => { down = [ev.offsetX, ev.offsetY, ev.button]; });
canvas.addEventListener('pointerup', (ev) => {
  if (!down || down[2] !== 0 || Math.hypot(ev.offsetX - down[0], ev.offsetY - down[1]) > 4) { down = null; return; }
  down = null;
  const hits = pickAll(ev.offsetX, ev.offsetY);
  if (!hits.length) { lastPick = null; return; }
  let k = 0;
  if (lastPick && Math.hypot(lastPick.x - ev.offsetX, lastPick.y - ev.offsetY) < 4) k = (lastPick.k + 1) % hits.length;
  lastPick = { x: ev.offsetX, y: ev.offsetY, k };
  select(hits[k].kind, hits[k].i, false);
});

let hoverPending = null;
canvas.addEventListener('pointermove', (ev) => {
  if (ev.buttons) { $('hover').hidden = true; return; }
  hoverPending = [ev.offsetX, ev.offsetY];
  requestAnimationFrame(() => {
    if (!hoverPending || !G) return;
    const [x, y] = hoverPending; hoverPending = null;
    const h = pickAll(x, y)[0];
    const el = $('hover');
    if (!h) { el.hidden = true; return; }
    el.textContent = label(h.kind, h.i);
    el.style.left = x + 'px'; el.style.top = y + 'px'; el.hidden = false;
  });
});
canvas.addEventListener('pointerleave', () => { $('hover').hidden = true; });

function label(kind, i) {
  if (kind === 'node') return `Node ${G.nodes.names[i]}`;
  if (kind === 'constraint') {
    const C = G.constraints;
    return `${C.types[C.type[i]]}, master ${G.nodes.names[C.master[i]]} (${C.offsets[i + 1] - C.offsets[i]} slave node(s))`;
  }
  if (kind === 'load') {
    const Ld = G.loads;
    return `Load at ${G.nodes.names[Ld.node[i]]}: ${(G.dofs || [])[Ld.dof[i]] ?? '?'} = ${fmtValue(Ld.value[i])} (${Ld.cats[Ld.cat[i]]})`;
  }
  const E = G.elements;
  return `Element ${E.names[i]} (${E.types[E.type[i]]})`;
}

// ------------------------------------------------------------------ selection
function nodeVec(n) { return new THREE.Vector3(P[3 * n], P[3 * n + 1], P[3 * n + 2]); }

function elemNodes(e) {
  const E = G.elements;
  return Array.from(E.conn.slice(E.offsets[e], E.offsets[e + 1]));
}

function itemNodes(kind, i) {
  if (kind === 'node') return [i];
  if (kind === 'element') return elemNodes(i);
  if (kind === 'constraint') {
    const C = G.constraints;
    return [C.master[i], ...C.slaves.slice(C.offsets[i], C.offsets[i + 1])];
  }
  if (kind === 'load') return [G.loads.node[i]];
  return [];
}

function showHighlight() {
  for (const k of ['selLine', 'selPts']) {
    if (objs[k]) { scene.remove(objs[k]); objs[k].geometry.dispose(); objs[k].material.dispose(); objs[k] = null; }
  }
  if (!sel) { requestRender(); return; }
  const nodes = itemNodes(sel.kind, sel.i);
  if ((sel.kind === 'element' || sel.kind === 'constraint') && nodes.length >= 2) {
    const pts = [];
    const k = nodes.length;
    if (sel.kind === 'constraint') for (let j = 1; j < k; j++) pts.push(nodeVec(nodes[0]), nodeVec(nodes[j]));
    else for (let j = 0; j < (k === 2 ? 1 : k); j++) pts.push(nodeVec(nodes[j]), nodeVec(nodes[(j + 1) % k]));
    const g = new THREE.BufferGeometry().setFromPoints(pts);
    objs.selLine = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xf5c542, depthTest: false }));
    objs.selLine.renderOrder = 10;
    scene.add(objs.selLine);
  }
  const g = new THREE.BufferGeometry().setFromPoints(nodes.map(nodeVec));
  objs.selPts = new THREE.Points(g, new THREE.PointsMaterial({
    color: 0xf5c542, size: nodes.length === 1 ? 12 : 8, sizeAttenuation: false,
    map: DOT, alphaTest: 0.5, transparent: true, depthTest: false }));
  objs.selPts.renderOrder = 11;
  scene.add(objs.selPts);
  requestRender();
}

async function select(kind, i, focus) {
  sel = { kind, i };
  showHighlight();
  $('btn-clear').hidden = false;
  if (focus) {
    const nodes = itemNodes(kind, i);
    const pts = nodes.map(nodeVec);
    let size = 0;
    for (const p of pts) size = Math.max(size, p.distanceTo(pts[0]));
    if (pts.length) focusOn(pts, size);
  }
  $('props-title').textContent = label(kind, i);
  $('props').innerHTML = '<p class="hint">Loading…</p>';
  try {
    const sections = await backend.details(kind, i);
    if (!sel || sel.kind !== kind || sel.i !== i) return;
    let extra = [];
    if (kind === 'element') {
      extra = [{ title: 'Nodes', rows: elemNodes(i).map((n, j) => ({ k: `node ${j + 1}`, v: G.nodes.names[n], link: ['node', n] })) }];
    }
    renderSections(extra.concat(sections), kind === 'node');
    $('status').textContent = label(kind, i);
  } catch (e) {
    $('props').innerHTML = `<p class="error-box">${esc(e.message)}</p>`;
  }
}

function clearSelection() {
  sel = null; showHighlight();
  $('btn-clear').hidden = true;
  $('props-title').textContent = 'Properties';
  $('props').innerHTML = '';
}

// ------------------------------------------------------------------ property panel
let elemByName = null;
function elemIndex(name) {
  if (!elemByName) { elemByName = new Map(); G.elements.names.forEach((n, i) => { if (!elemByName.has(n)) elemByName.set(n, i); }); }
  return elemByName.get(name);
}

function fmtValue(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(+v.toPrecision(12));
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function renderSections(sections, linkElements) {
  const box = $('props');
  box.innerHTML = '';
  for (const s of sections) {
    const h = document.createElement('h3'); h.textContent = s.title; box.appendChild(h);
    const tb = document.createElement('table');
    for (const r of s.rows) {
      const tr = document.createElement('tr');
      const tk = document.createElement('td'); tk.className = 'k'; tk.textContent = r.k;
      if (r.n && r.s === 'ok') tk.title = r.n;
      const tv = document.createElement('td'); tv.className = 'v ' + (r.s || '');
      let text = fmtValue(r.v);
      const isLog = r.k === 'log' || r.k === 'error';
      if (isLog) {
        const pre = document.createElement('pre'); pre.textContent = text; tv.appendChild(pre);
      } else if (r.link) {
        const a = document.createElement('a'); a.textContent = text;
        a.onclick = () => select(r.link[0], r.link[1], true); tv.appendChild(a);
      } else if (linkElements && s.title.startsWith('Connected elements') && elemIndex(r.k) !== undefined) {
        tk.innerHTML = ''; const a = document.createElement('a'); a.textContent = r.k;
        a.onclick = () => select('element', elemIndex(r.k), true); tk.appendChild(a);
        tv.textContent = text;
      } else if (text.length > 240) {
        const span = document.createElement('span'); span.textContent = text.slice(0, 240) + '…';
        const more = document.createElement('span'); more.className = 'more'; more.textContent = `[show all ${text.length} chars]`;
        more.onclick = () => { span.textContent = text; more.remove(); };
        tv.append(span, more);
      } else {
        tv.textContent = text;
      }
      if (r.s === 'inf' || r.s === 'raw') {
        const b = document.createElement('span'); b.className = 'badge ' + r.s;
        b.textContent = r.s === 'inf' ? 'unverified' : 'raw'; if (r.n) b.title = r.n;
        tv.appendChild(b);
      }
      tr.append(tk, tv); tb.appendChild(tr);
    }
    if (!s.rows.length) { const tr = document.createElement('tr'); tr.innerHTML = '<td class="k">(none)</td><td></td>'; tb.appendChild(tr); }
    box.appendChild(tb);
  }
}

async function showTable(name) {
  sel = null; showHighlight();
  $('btn-clear').hidden = false;
  $('props-title').textContent = name;
  $('props').innerHTML = '<p class="hint">Loading…</p>';
  try {
    renderSections(await backend.table(name), false);
  } catch (e) { $('props').innerHTML = `<p class="error-box">${esc(e.message)}</p>`; }
}

// ------------------------------------------------------------------ left panel
function buildInfo(geo) {
  $('info').innerHTML = geo.info.map((r) => `<tr><td>${esc(r.k)}</td><td>${esc(fmtValue(r.v))}</td></tr>`).join('')
    + (geo.load_seconds !== undefined ? `<tr><td>Load time</td><td>${geo.load_seconds} s</td></tr>` : '');
  $('warnings').innerHTML = (geo.warnings || []).map((w) => `<div>⚠ ${esc(w)}</div>`).join('');
  $('tables').innerHTML = '';
  for (const t of geo.tables) {
    const b = document.createElement('button'); b.textContent = t; b.onclick = () => showTable(t);
    $('tables').appendChild(b);
  }
}

function buildLegend(typeColor) {
  const E = G.elements;
  const counts = E.types.map(() => 0);
  for (const t of E.type) counts[t]++;
  const box = $('legend'); box.innerHTML = '';
  E.types.forEach((name, t) => {
    const l = document.createElement('label');
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true;
    cb.onchange = () => { typeVisible[t] = cb.checked; applyVisibility(); };
    const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = '#' + typeColor[t].getHexString();
    const nm = document.createElement('span'); nm.textContent = name;
    const n = document.createElement('span'); n.className = 'n'; n.textContent = counts[t].toLocaleString();
    l.append(cb, sw, nm, n); box.appendChild(l);
  });
  if (!E.types.length) box.textContent = '(no elements)';
}

// ------------------------------------------------------------------ search
let searchHits = [], searchActive = 0;
function runSearch(q) {
  const box = $('search-results');
  q = q.trim();
  if (!q || !G) { box.hidden = true; return; }
  const ql = q.toLowerCase();
  const res = [[], [], []];   // exact, prefix, substring
  const scan = (names, kind) => {
    for (let i = 0; i < names.length; i++) {
      const n = String(names[i]).toLowerCase();
      if (n === ql) res[0].push([kind, i]);
      else if (n.startsWith(ql)) { if (res[1].length < 200) res[1].push([kind, i]); }
      else if (n.includes(ql)) { if (res[2].length < 200) res[2].push([kind, i]); }
    }
  };
  scan(G.nodes.names, 'node'); scan(G.elements.names, 'element');
  for (const r of res) r.sort((a, b) => String(a[0] === 'node' ? G.nodes.names[a[1]] : G.elements.names[a[1]]).length
    - String(b[0] === 'node' ? G.nodes.names[b[1]] : G.elements.names[b[1]]).length);
  searchHits = res.flat().slice(0, 60);
  searchActive = 0;
  box.innerHTML = searchHits.length ? '' : '<div class="none">no match</div>';
  searchHits.forEach(([kind, i], j) => {
    const d = document.createElement('div');
    const name = kind === 'node' ? G.nodes.names[i] : G.elements.names[i];
    const type = kind === 'node' ? 'node' : G.elements.types[G.elements.type[i]];
    d.innerHTML = `<span class="k">${kind === 'node' ? 'N' : 'E'}</span><span>${esc(name)}</span><span class="t">${esc(type)}</span>`;
    if (j === 0) d.classList.add('active');
    d.onmousedown = (ev) => { ev.preventDefault(); pickSearch(j); };
    box.appendChild(d);
  });
  box.hidden = false;
}
function pickSearch(j) {
  const h = searchHits[j]; if (!h) return;
  $('search-results').hidden = true;
  select(h[0], h[1], true);
}
$('search').addEventListener('input', (e) => runSearch(e.target.value));
$('search').addEventListener('keydown', (e) => {
  const items = $('search-results').children;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!searchHits.length) return;
    items[searchActive]?.classList.remove('active');
    searchActive = (searchActive + (e.key === 'ArrowDown' ? 1 : searchHits.length - 1)) % searchHits.length;
    items[searchActive]?.classList.add('active'); items[searchActive]?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') { pickSearch(searchActive); }
  else if (e.key === 'Escape') { $('search-results').hidden = true; e.target.blur(); }
});
$('search').addEventListener('blur', () => setTimeout(() => { $('search-results').hidden = true; }, 150));
$('search').addEventListener('focus', (e) => { if (e.target.value) runSearch(e.target.value); });

// ------------------------------------------------------------------ open dialog
let browsePath = '';
async function browse(path) {
  const box = $('browser');
  try {
    const d = await api('/api/ls?path=' + encodeURIComponent(path));
    browsePath = d.path;
    box.innerHTML = '';
    const cur = document.createElement('div'); cur.className = 'cur'; cur.textContent = d.path; box.appendChild(cur);
    if (d.error) { const e = document.createElement('div'); e.className = 'err'; e.textContent = d.error; box.appendChild(e); }
    const add = (txt, size, fn, dbl) => {
      const e = document.createElement('div'); e.className = 'e';
      e.innerHTML = `<span>${esc(txt)}</span><span class="s">${esc(size)}</span>`;
      e.onclick = () => { for (const x of box.querySelectorAll('.sel')) x.classList.remove('sel'); e.classList.add('sel'); fn(); };
      if (dbl) e.ondblclick = dbl;
      box.appendChild(e);
    };
    if (d.parent && d.parent !== d.path) add('📁 ..', '', () => browse(d.parent));
    for (const n of d.dirs) add('📁 ' + n, '', () => browse(join(d.path, n, d.sep)));
    for (const f of d.files) {
      const full = join(d.path, f.name, d.sep);
      add('📄 ' + f.name, fmtSize(f.size), () => { $('open-path').value = full; }, () => { $('open-path').value = full; doOpen(); });
    }
  } catch (e) { box.innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}
function join(dir, name, sep) { return dir.endsWith(sep) ? dir + name : dir + sep + name; }
function fmtSize(n) { return n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n > 1e3 ? (n / 1e3).toFixed(0) + ' kB' : n + ' B'; }

function openDialog() {
  if (LOCAL) { $('file-input').click(); return; }
  const dlg = $('open-dlg');
  if (!dlg.open) dlg.showModal();
  browse(browsePath || $('open-path').value || '');
  $('open-path').focus();
}
$('btn-open').onclick = openDialog;
$('open-form').addEventListener('submit', (e) => {
  if (e.submitter && e.submitter.value === 'open') { e.preventDefault(); doOpen(); }
});
$('open-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doOpen(); } });

async function doOpen(path) {
  path = path || $('open-path').value.trim();
  if (!path) return;
  $('open-dlg').close();
  await loadModel(path, $('open-mode').value);
}

async function loadModel(path, mode) {
  $('busy').hidden = false;
  $('busy-text').textContent = path.toLowerCase().endsWith('.py') ? 'Running OpenSeesPy script (model building only)…' : 'Reading model…';
  try {
    const geo = await api('/api/open', { path, mode });
    showModel(geo);
  } catch (e) {
    $('busy').hidden = true;
    $('props-title').textContent = 'Could not open file';
    $('props').innerHTML = `<p class="error-box">${esc(e.message)}</p>`;
    $('status').textContent = 'Open failed: ' + path;
  }
  $('busy').hidden = true;
}

function showModel(geo) {
  const t0 = performance.now();
  elemByName = null; sel = null; lastPick = null;
  clearSelection();
  buildScene(geo);
  buildInfo(geo);
  $('file-label').textContent = geo.path.split(/[\\/]/).pop(); $('file-label').title = geo.path;
  $('open-path').value = geo.path;
  $('search').disabled = false;
  $('status').textContent = `${geo.nodes.names.length.toLocaleString()} nodes, ${geo.elements.names.length.toLocaleString()} elements`
    + ` — drawn in ${(performance.now() - t0).toFixed(0)} ms`;
  document.title = 'SeismoView — ' + geo.path.split(/[\\/]/).pop();
}

// ------------------------------------------------------------------ LOCAL mode: file input and drag & drop
async function loadLocalFile(file) {
  $('busy').hidden = false;
  $('busy-text').textContent = `Reading ${file.name} (${fmtSize(file.size)}) in this page…`;
  await new Promise((r) => setTimeout(r, 30));   // let the overlay paint
  const t0 = performance.now();
  try {
    const { openLocalFile } = await import('./local/backend.js');
    localModel = await openLocalFile(file);
    localModel.geo.load_seconds = ((performance.now() - t0) / 1000).toFixed(2);
    $('drop-hint')?.remove();
    showModel(localModel.geo);
  } catch (e) {
    $('props-title').textContent = 'Could not open file';
    $('props').innerHTML = `<p class="error-box">${esc(e.message)}</p>`;
    $('status').textContent = 'Open failed: ' + file.name;
  }
  $('busy').hidden = true;
}
if (LOCAL) {
  $('file-input').addEventListener('change', (e) => { if (e.target.files[0]) loadLocalFile(e.target.files[0]); e.target.value = ''; });
  const vp = $('viewport');
  vp.addEventListener('dragover', (e) => { e.preventDefault(); vp.classList.add('drag'); });
  vp.addEventListener('dragleave', () => vp.classList.remove('drag'));
  vp.addEventListener('drop', (e) => {
    e.preventDefault(); vp.classList.remove('drag');
    if (e.dataTransfer.files[0]) loadLocalFile(e.dataTransfer.files[0]);
  });
  $('drop-hint')?.querySelector('button')?.addEventListener('click', () => $('file-input').click());
}

// ------------------------------------------------------------------ toolbar & keys
for (const b of document.querySelectorAll('[data-view]')) b.onclick = () => setView(b.dataset.view);
for (const b of document.querySelectorAll('#mode-btns button')) b.onclick = () => setMode(b.dataset.mode);
$('solid-opacity').oninput = (e) => setOpacity(+e.target.value);
$('color-by').onchange = (e) => { colorBy = e.target.value; applyColors(); };
$('up-axis').onchange = (e) => { setUp(e.target.value); if (colorBy === 'orient') applyColors(); };
$('show-nodes').onchange = (e) => {
  const l = layers.find((x) => x.key === 'nodes');
  if (l) setLayerVisible(l, e.target.checked);
};
$('btn-clear').onclick = clearSelection;
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || $('open-dlg')?.open) return;
  if (e.key === '/') { e.preventDefault(); $('search').focus(); }
  else if (e.key === 'o' || e.key === 'O') openDialog();
  else if (e.key === 'f' || e.key === 'F') setView('fit');
  else if (e.key === 'Escape') clearSelection();
  else if (e.key === 'e' || e.key === 'E') setMode(viewMode === 'solid' ? 'lines' : 'solid');
  else if (e.key === 'n' || e.key === 'N') toggleLayer('nodes');
  else if (e.key === 'p' || e.key === 'P') toggleLayer('pointElems');
});

// ------------------------------------------------------------------ start
makeControls();
requestRender();
(async () => {
  if (LOCAL) return;
  try {
    const st = await api('/api/state');
    browsePath = st.start_dir;
    $('open-path').value = st.start_dir;
    $('open-mode').value = st.mode;
    if (OPEN_AT_START) await loadModel(OPEN_AT_START, st.mode);
    else if (st.loaded) showModel(await api('/api/geometry'));
    else openDialog();
  } catch (e) {
    $('status').textContent = e.message;
    $('props').innerHTML = `<p class="error-box">${esc(e.message)}</p>`;
  }
})();
