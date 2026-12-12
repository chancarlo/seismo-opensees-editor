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

const PALETTE = ['#4e9fe5', '#e5864e', '#7ccf6a', '#d36ad3', '#e5c84e', '#4ed3c6', '#e55e6e', '#9b8cf0',
  '#b5d34e', '#f09bd0', '#8fb3c9', '#c9a27a'];

// ------------------------------------------------------------------ model state
let G = null;                 // geometry payload from the server
let P = null;                 // Float32Array of node positions (centred)
let center = new THREE.Vector3();
let radius = 1;
let typeVisible = [];
let objs = {};                // three.js objects of the current model
let segElem = null;           // segment -> element index
let segNodes = null;          // segment -> [n0, n1] (flat)
let triElem = null, triNodes = null;
let pointElems = [];          // elements drawn as points (1 node)
let sel = null;               // {kind, i}
let lastPick = null;          // for cycling through overlapping items

function clearScene() {
  for (const o of Object.values(objs)) {
    if (!o) continue;
    scene.remove(o);
    o.geometry?.dispose();
    o.material?.dispose();
  }
  objs = {};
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
  pointElems = [];
  for (let e = 0; e < ne; e++) {
    const k = E.offsets[e + 1] - E.offsets[e];
    if (k === 1) pointElems.push(e);
    else if (k === 2) nseg += 1;
    else if (k > 2) { nseg += k; ntri += k - 2; }
  }
  segElem = new Int32Array(nseg); segNodes = new Int32Array(nseg * 2);
  triElem = new Int32Array(ntri); triNodes = new Int32Array(ntri * 3);
  let s = 0, t = 0;
  for (let e = 0; e < ne; e++) {
    const a = E.offsets[e], b = E.offsets[e + 1], k = b - a;
    if (k === 2) { segElem[s] = e; segNodes[2 * s] = E.conn[a]; segNodes[2 * s + 1] = E.conn[a + 1]; s++; }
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

  const ng = new THREE.BufferGeometry();
  ng.setAttribute('position', new THREE.BufferAttribute(P, 3));
  objs.nodes = new THREE.Points(ng, new THREE.PointsMaterial({
    size: 4, sizeAttenuation: false, color: 0xb8c0ca, map: DOT, alphaTest: 0.5, transparent: true }));
  objs.nodes.visible = $('show-nodes').checked;
  scene.add(objs.nodes);

  camera.near = radius / 1000; camera.far = radius * 200; camera.updateProjectionMatrix();
  $('up-axis').value = geo.up === 'y' ? 'y' : 'z';
  setUp($('up-axis').value, false);
  setView('iso');
  buildLegend(typeColor);
  applyVisibility();
}

function applyVisibility() {
  if (!G) return;
  const E = G.elements;
  // lines: rebuild the index of visible segments
  const idx = [];
  for (let i = 0; i < segElem.length; i++) if (typeVisible[E.type[segElem[i]]]) idx.push(2 * i, 2 * i + 1);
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
  requestRender();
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

function pickAll(px, py) {
  if (!G) return [];
  projectNodes();
  const E = G.elements, S = screen, out = [];
  const NODE_R = 7, LINE_R = 5;
  if (objs.nodes.visible) {
    for (let i = 0, n = P.length / 3; i < n; i++) {
      if (!S[4 * i + 3]) continue;
      const d = Math.hypot(S[4 * i] - px, S[4 * i + 1] - py);
      if (d < NODE_R) out.push({ kind: 'node', i, d, z: S[4 * i + 2], pri: 0 });
    }
  }
  for (const e of pointElems) {
    if (!typeVisible[E.type[e]]) continue;
    const n = E.conn[E.offsets[e]];
    if (!S[4 * n + 3]) continue;
    const d = Math.hypot(S[4 * n] - px, S[4 * n + 1] - py);
    if (d < NODE_R + 2) out.push({ kind: 'element', i: e, d, z: S[4 * n + 2], pri: 1 });
  }
  const best = new Map();
  for (let s = 0; s < segElem.length; s++) {
    const e = segElem[s];
    if (!typeVisible[E.type[e]]) continue;
    const a = segNodes[2 * s], b = segNodes[2 * s + 1];
    if (!S[4 * a + 3] || !S[4 * b + 3]) continue;
    const ax = S[4 * a], ay = S[4 * a + 1], bx = S[4 * b], by = S[4 * b + 1];
    if (px < Math.min(ax, bx) - LINE_R || px > Math.max(ax, bx) + LINE_R ||
        py < Math.min(ay, by) - LINE_R || py > Math.max(ay, by) + LINE_R) continue;
    const [d, t] = segDist(px, py, ax, ay, bx, by);
    if (d < LINE_R && (!best.has(e) || best.get(e).d > d)) {
      best.set(e, { kind: 'element', i: e, d, z: S[4 * a + 2] * (1 - t) + S[4 * b + 2] * t, pri: 2 });
    }
  }
  for (let t = 0; t < triElem.length; t++) {
    const e = triElem[t];
    if (best.has(e) || !typeVisible[E.type[e]]) continue;
    const [a, b, c] = [triNodes[3 * t], triNodes[3 * t + 1], triNodes[3 * t + 2]];
    if (!S[4 * a + 3] || !S[4 * b + 3] || !S[4 * c + 3]) continue;
    if (inTri(px, py, S[4 * a], S[4 * a + 1], S[4 * b], S[4 * b + 1], S[4 * c], S[4 * c + 1])) {
      best.set(e, { kind: 'element', i: e, d: LINE_R, z: (S[4 * a + 2] + S[4 * b + 2] + S[4 * c + 2]) / 3, pri: 3 });
    }
  }
  out.push(...best.values());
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
  const E = G.elements;
  return `Element ${E.names[i]} (${E.types[E.type[i]]})`;
}

// ------------------------------------------------------------------ selection
function nodeVec(n) { return new THREE.Vector3(P[3 * n], P[3 * n + 1], P[3 * n + 2]); }

function elemNodes(e) {
  const E = G.elements;
  return Array.from(E.conn.slice(E.offsets[e], E.offsets[e + 1]));
}

function showHighlight() {
  for (const k of ['selLine', 'selPts']) {
    if (objs[k]) { scene.remove(objs[k]); objs[k].geometry.dispose(); objs[k].material.dispose(); objs[k] = null; }
  }
  if (!sel) { requestRender(); return; }
  const nodes = sel.kind === 'node' ? [sel.i] : elemNodes(sel.i);
  if (sel.kind === 'element' && nodes.length >= 2) {
    const pts = [];
    const k = nodes.length;
    for (let j = 0; j < (k === 2 ? 1 : k); j++) pts.push(nodeVec(nodes[j]), nodeVec(nodes[(j + 1) % k]));
    const g = new THREE.BufferGeometry().setFromPoints(pts);
    objs.selLine = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xf5c542, depthTest: false }));
    objs.selLine.renderOrder = 10;
    scene.add(objs.selLine);
  }
  const g = new THREE.BufferGeometry().setFromPoints(nodes.map(nodeVec));
  objs.selPts = new THREE.Points(g, new THREE.PointsMaterial({
    color: 0xf5c542, size: sel.kind === 'node' || nodes.length === 1 ? 12 : 8, sizeAttenuation: false,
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
    const nodes = kind === 'node' ? [i] : elemNodes(i);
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
$('up-axis').onchange = (e) => setUp(e.target.value);
$('show-nodes').onchange = (e) => { if (objs.nodes) { objs.nodes.visible = e.target.checked; requestRender(); } };
$('btn-clear').onclick = clearSelection;
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || $('open-dlg')?.open) return;
  if (e.key === '/') { e.preventDefault(); $('search').focus(); }
  else if (e.key === 'o' || e.key === 'O') openDialog();
  else if (e.key === 'f' || e.key === 'F') setView('fit');
  else if (e.key === 'Escape') clearSelection();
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
