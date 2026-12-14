// SeismoView front end: 3D view, selection and isolation, ranges, plans and
// elevations, definitions, model checks and the property panel.  Shared by the
// local server page (index.html) and the browser-only page (standalone.html).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/OrbitControls.js';
import * as AN from './analysis.js';
import { sectionSvg } from './sectionsvg.js';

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
const V3 = THREE.Vector3;
// settings kept in this browser (prefix table, edited levels)
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } },
  set(k, v) {
    try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ }
  },
};
const fmtNum = (v) => (Number.isInteger(v) ? String(v) : String(+(+v).toPrecision(6)));
function status(msg) { $('status').textContent = msg; }

// ------------------------------------------------------------------ three.js setup
const canvas = $('canvas');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setClearColor(0x16191d);
renderer.autoClear = false;
const scene = new THREE.Scene();
const FOV = 40, TAN_HALF = Math.tan(THREE.MathUtils.degToRad(FOV / 2));
const perspCam = new THREE.PerspectiveCamera(FOV, 1, 0.01, 1000);
const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
let camera = perspCam, proj = 'persp';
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
  const target = controls ? controls.target.clone() : new V3();
  if (controls) controls.dispose();
  controls = new OrbitControls(camera, canvas);
  controls.target.copy(target);
  controls.enableDamping = false;
  controls.zoomToCursor = true;
  controls.screenSpacePanning = true;
  // left: rotate (in a plan this turns the storey into 3D); middle and right: pan; wheel: zoom
  controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
  controls.addEventListener('change', () => { requestRender(); if (inPlan()) planTiltChanged(); });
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

// Symbols are depth tested, but drawn LIFT model units nearer the camera, so a
// symbol at a node inside an extruded member still shows while symbols behind
// members are hidden.  "Show symbols through members" turns the depth test off.
const LIFT = { value: 0 };
let solidLift = 0;
const symbolMats = new Set();
let showThrough = false;
function liftMaterial(mat) {
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uLift = LIFT;
    sh.vertexShader = 'uniform float uLift;\n' + sh.vertexShader.replace('#include <project_vertex>', `#include <project_vertex>
  if (uLift > 0.0) {
    vec4 mvL = mvPosition;
    if (isPerspectiveMatrix(projectionMatrix)) { float dL = length(mvL.xyz); mvL.xyz *= max(0.0, dL - uLift) / max(dL, 1e-9); }
    else mvL.z += uLift;
    gl_Position = projectionMatrix * mvL;
  }`);
  };
  mat.customProgramCacheKey = () => 'lift';
  return mat;
}
function symbolMaterial(mat) {
  mat.depthTest = !showThrough;
  symbolMats.add(mat);
  return mat;
}
function pointsObj(pos, color, tex, size) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  return new THREE.Points(g, symbolMaterial(liftMaterial(new THREE.PointsMaterial({
    size, sizeAttenuation: false, color, map: tex, alphaTest: 0.5, transparent: true }))));
}
function linesObj(pos, color, opacity = 1, symbol = false) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const mat = new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity });
  return new THREE.LineSegments(g, symbol ? symbolMaterial(mat) : mat);
}
function setShowThrough(v) {
  showThrough = v;
  for (const m of symbolMats) { m.depthTest = !v; m.needsUpdate = true; }
  requestRender();
}

// lighting for the extruded view (a head light that follows the camera)
const ambient = new THREE.AmbientLight(0xffffff, 0.55);
const headLight = new THREE.DirectionalLight(0xffffff, 1.0);
scene.add(ambient, headLight, headLight.target);

const PALETTE = ['#4e9fe5', '#e5864e', '#7ccf6a', '#d36ad3', '#e5c84e', '#4ed3c6', '#e55e6e', '#9b8cf0',
  '#b5d34e', '#f09bd0', '#8fb3c9', '#c9a27a'];

// ------------------------------------------------------------------ model state
let G = null;                 // geometry payload (Model.geometry() in model.py)
let P = null;                 // Float32Array of node positions, centred (P = xyz - center)
let NN = 0, NE = 0;
const center = new V3();
let radius = 1;
let UI = 2;                   // index of the vertical axis (2: z up, 1: y up)
let lengthUnit = '', forceUnit = '', stressUnit = '';
let typeVisible = [], typeColors = [];
let MK = null;                // member types: {kind, kinds: [{name, color, n, guessed}], guessed}
let kindVisible = [];
let isSlab = null;            // Uint8Array per element: member type is a slab strip
let hiddenE = null;           // Uint8Array per element: hidden by the user
let isoE = null;              // Uint8Array per element while a selection is isolated, else null
let visStack = [];            // earlier {hidden, iso} for "Back"
let elemVis = null, nodeVis = null;   // final visibility per element / node
let visFilterOn = false;      // some elements are not shown: nodes and overlays are filtered too
let elemCent = null;          // element centroids (centred)
let elemZlo = null, elemZhi = null;   // lowest / highest node of each element on the vertical axis (centred)
let nodeElemCount = null;
let objs = {};                // three.js objects of the current model
let segElem = null, segNodes = null, triElem = null, triNodes = null;
let pointElems = [], zeroElems = [], zeroE = null;
let layers = [];              // overlays: {group, label, color, glyph, obj, pick, n, note, vis: {lines, solid}, own, ...}
let viewMode = 'lines';       // 'lines' | 'solid'
let hasSolid = null;          // Uint8Array per element: extruded shape available
let solidTri = null;          // per triangle of the current solid index: element
let solidTriAll = null, solidIndexAll = null, solidEdgeElem = null, solidVertElem = null;
let solidMembers = null;      // per extruded member: element, end points, outline corners (for cut faces)
let capElem = null;
let slabMode = 'solid';       // 'solid' | 'see' | 'outline' | 'hidden'
let colorBy = 'kind';
let LV = { levels: [], source: 'none', tol: 1e-6, detected: [] };
let levelClr = [];            // per level: half the depth of its floor members (range limits at a level include them)
let GRIDS = [], CHECKS = [];
let selItems = [], selKeys = new Set(), selElem = null;
let inspecting = null;        // definition or table shown in the property panel: {kind, i}
let lastPick = null;          // for cycling through overlapping items
let labelMode = 'off', labelItems = null;
// range: limits on the vertical axis ({z, level, side}: side -1 / +1 moves a level
// limit down / up by the level's clearance), a plan box and an elevation slice
const range = { mode: 'clip', lo: null, hi: null, box: [[null, null], [null, null]], slice: null };
let HS = [];                  // half-spaces of the range: keep n.p <= c (centred coordinates)
let clipPlanes = [];
let regionEps = 1e-9;
let special = null;           // plan or elevation view: {kind: 'plan', k} | {kind: 'elev', title}
let savedView = null;         // range, slab display, view mode and camera before the plan / elevation view
let planWasTilted = false;    // plan: the camera was turned away from straight down (a 3D storey view)
let kindPlanVisible = null;   // member types ticked in plan views (each view keeps its own ticks)
let planBB = null;            // plan: box of the shown members (centred coordinates)
// left out of plans at first (ticks in "Show" or in the legends)
const PLAN_HIDDEN_KINDS = new Set(['Slab strip', 'Rigid arm', 'Rigid frame (star)', 'Floor mass', 'Shear link', 'Vertical tie',
  'Coupling-beam shear link', 'Rotation spring', 'Hinge', 'Link', 'Point element']);
const inPlan = () => special?.kind === 'plan';
const visKey = () => (inPlan() ? 'plan' : viewMode);   // which set of layer ticks applies
const kindOn = (i) => (inPlan() ? kindPlanVisible[i] : kindVisible[i]);
function layersModeNote() {
  $('layers-mode-note').textContent = inPlan() ? 'Ticks apply to plan views (member types too); each view keeps its own.'
    : `Ticks apply to the ${viewMode === 'solid' ? 'Extruded' : 'Lines'} view; each view keeps its own.`;
}
let drawing = null;           // drawing a section line: {pts: [], z}

const elemKey = (kind, i) => kind + ':' + i;
const upVec = () => { const u = [0, 0, 0]; u[UI] = 1; return u; };
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const absZ = (zc) => zc + center.getComponent(UI);   // centred -> model coordinate on the vertical axis

function clearScene() {
  const all = Object.values(objs).concat(layers.map((l) => l.obj));
  for (const o of new Set(all)) {
    if (!o) continue;
    scene.remove(o);
    o.geometry?.dispose();
    for (const m of [].concat(o.material || [])) m.dispose();
  }
  objs = {}; layers = []; symbolMats.clear();
  solidTri = solidTriAll = solidIndexAll = solidEdgeElem = solidVertElem = solidMembers = capElem = null;
}

function buildScene(geo, up = null) {
  clearScene();
  special = null; savedView = null; planBB = null;
  G = geo;
  const xyz = geo.nodes.xyz;
  NN = geo.nodes.names.length;
  const E = geo.elements;
  NE = E.names.length;
  UI = AN.upIndex(up || (geo.up === 'y' ? 'y' : 'z'));
  $('up-axis').value = UI === 1 ? 'y' : 'z';
  const unitOf = (re) => String((geo.info || []).find((r) => re.test(r.k))?.v ?? '');
  lengthUnit = unitOf(/^Length_Unit$/i); forceUnit = unitOf(/^Force_Unit$/i); stressUnit = unitOf(/^Stress_Unit$/i);
  solidOf = null; refeCache = null;
  // bounding box and centre (positions are stored centred for float precision)
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < NN; i++) for (let k = 0; k < 3; k++) {
    const v = Number(xyz[3 * i + k]);
    if (Number.isFinite(v)) { if (v < min[k]) min[k] = v; if (v > max[k]) max[k] = v; }
  }
  if (!NN) { min.fill(0); max.fill(1); }
  center.set((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
  radius = Math.max(1e-6, 0.5 * Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]));
  regionEps = radius * 1e-6;
  P = new Float32Array(NN * 3);
  for (let i = 0; i < NN; i++) {
    P[3 * i] = xyz[3 * i] - center.x; P[3 * i + 1] = xyz[3 * i + 1] - center.y; P[3 * i + 2] = xyz[3 * i + 2] - center.z;
  }
  typeVisible = E.types.map(() => true);
  typeColors = E.types.map((_, t) => new THREE.Color(PALETTE[t % PALETTE.length]));
  hiddenE = new Uint8Array(NE); isoE = null; visStack = [];
  elemVis = new Uint8Array(NE).fill(1); nodeVis = new Uint8Array(NN).fill(1); visFilterOn = false;
  selElem = new Uint8Array(NE); selItems = []; selKeys = new Set(); inspecting = null;
  range.lo = range.hi = range.slice = null; range.box = [[null, null], [null, null]];
  special = savedView = drawing = null; HS = []; clipPlanes = [];
  elemCent = new Float32Array(NE * 3); nodeElemCount = new Int32Array(NN);
  elemZlo = new Float32Array(NE).fill(Infinity); elemZhi = new Float32Array(NE).fill(-Infinity);
  for (let e = 0; e < NE; e++) {
    const a = E.offsets[e], b = E.offsets[e + 1];
    for (let j = a; j < b; j++) {
      const n = E.conn[j]; nodeElemCount[n]++;
      for (let k = 0; k < 3; k++) elemCent[3 * e + k] += P[3 * n + k] / (b - a);
      const z = P[3 * n + UI];
      if (z < elemZlo[e]) elemZlo[e] = z;
      if (z > elemZhi[e]) elemZhi[e] = z;
    }
  }

  // count segments / triangles / point elements
  let nseg = 0, ntri = 0;
  pointElems = []; zeroElems = []; zeroE = new Uint8Array(NE);
  const isZero = (e) => {
    const a = E.conn[E.offsets[e]], b = E.conn[E.offsets[e] + 1];
    return a === b || (P[3 * a] === P[3 * b] && P[3 * a + 1] === P[3 * b + 1] && P[3 * a + 2] === P[3 * b + 2]);
  };
  for (let e = 0; e < NE; e++) {
    const k = E.offsets[e + 1] - E.offsets[e];
    if (k === 1) pointElems.push(e);
    else if (k === 2 && isZero(e)) { zeroElems.push(e); zeroE[e] = 1; }
    else if (k === 2) nseg += 1;
    else if (k > 2) { nseg += k; ntri += k - 2; }
  }
  segElem = new Int32Array(nseg); segNodes = new Int32Array(nseg * 2);
  triElem = new Int32Array(ntri); triNodes = new Int32Array(ntri * 3);
  let s = 0, t = 0;
  for (let e = 0; e < NE; e++) {
    const a = E.offsets[e], b = E.offsets[e + 1], k = b - a;
    if (k === 2 && !zeroE[e]) { segElem[s] = e; segNodes[2 * s] = E.conn[a]; segNodes[2 * s + 1] = E.conn[a + 1]; s++; }
    else if (k > 2) {
      for (let j = 0; j < k; j++) {
        segElem[s] = e; segNodes[2 * s] = E.conn[a + j]; segNodes[2 * s + 1] = E.conn[a + (j + 1) % k]; s++;
      }
      for (let j = 1; j < k - 1; j++) {
        triElem[t] = e; triNodes[3 * t] = E.conn[a]; triNodes[3 * t + 1] = E.conn[a + j]; triNodes[3 * t + 2] = E.conn[a + j + 1]; t++;
      }
    }
  }
  // lines (non-indexed so each segment carries its element's colour; colours set by applyColors)
  const lp = new Float32Array(nseg * 6);
  for (let i = 0; i < nseg; i++) {
    for (let j = 0; j < 2; j++) { const n = segNodes[2 * i + j]; lp.set(P.subarray(3 * n, 3 * n + 3), 6 * i + 3 * j); }
  }
  const lg = new THREE.BufferGeometry();
  lg.setAttribute('position', new THREE.BufferAttribute(lp, 3));
  lg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(nseg * 6), 3));
  objs.lines = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ vertexColors: true }));
  scene.add(objs.lines);

  if (ntri) {
    const tp = new Float32Array(ntri * 9);
    for (let i = 0; i < ntri; i++) {
      for (let j = 0; j < 3; j++) { const n = triNodes[3 * i + j]; tp.set(P.subarray(3 * n, 3 * n + 3), 9 * i + 3 * j); }
    }
    const tg = new THREE.BufferGeometry();
    tg.setAttribute('position', new THREE.BufferAttribute(tp, 3));
    tg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(ntri * 9), 3));
    objs.faces = new THREE.Mesh(tg, new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false }));
    scene.add(objs.faces);
  }
  const symbolPoints = (elems, tex, size) => {
    const pp = new Float32Array(elems.length * 3);
    elems.forEach((e, i) => { const n = E.conn[E.offsets[e]]; pp.set(P.subarray(3 * n, 3 * n + 3), 3 * i); });
    const pg = new THREE.BufferGeometry();
    pg.setAttribute('position', new THREE.BufferAttribute(pp, 3));
    pg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(elems.length * 3), 3));
    const o = new THREE.Points(pg, symbolMaterial(liftMaterial(new THREE.PointsMaterial({
      size, sizeAttenuation: false, vertexColors: true, map: tex, alphaTest: 0.5, transparent: true }))));
    o.renderOrder = 5;
    scene.add(o);
    return o;
  };
  if (pointElems.length) objs.pointElems = symbolPoints(pointElems, DOT, 11);
  if (zeroElems.length) objs.zeroElems = symbolPoints(zeroElems, GLYPH.xbox, 13);

  hasSolid = new Uint8Array(NE);
  for (const e of (geo.solid?.elems || [])) hasSolid[e] = 1;
  solidLift = liftFromSections();

  const ng = new THREE.BufferGeometry();
  ng.setAttribute('position', new THREE.BufferAttribute(P, 3));
  objs.nodes = new THREE.Points(ng, new THREE.PointsMaterial({
    size: 4, sizeAttenuation: false, color: 0xb8c0ca, map: DOT, alphaTest: 0.5, transparent: true }));
  scene.add(objs.nodes);

  analyse();
  buildLayers(geo);
  // nodes and one-node elements head the layer list, so points can be switched off like any overlay
  const nodesOn = $('show-nodes').checked;
  const pts = [{ group: 'Points', label: 'Nodes', color: '#b8c0ca', glyph: 'dot', obj: objs.nodes, pick: null,
    n: NN, note: '', vis: { lines: nodesOn, solid: nodesOn, plan: false }, key: 'nodes' }];
  if (pointElems.length) {
    pts.push({ group: 'Points', label: 'Point elements (one node, e.g. lumped masses)', color: '#d8dde4', glyph: 'dot',
      obj: objs.pointElems, pick: null, n: pointElems.length, note: 'drawn as ● in their element colour',
      vis: { lines: true, solid: true, plan: false }, key: 'pointElems' });
  }
  layers.unshift(...pts);

  perspCam.near = radius / 1000; perspCam.far = radius * 200; perspCam.updateProjectionMatrix();
  orthoCam.near = -radius * 100; orthoCam.far = radius * 100;
  setUpVectors();
  setView('iso');
  buildLegend();
  buildKindLegend();
  buildLayerLegend();
  computeHS();
  setMode(viewMode, false);
  applyColors();
}

// symbol lift: a little more than half the thickness of most extruded members
function liftFromSections() {
  const S = G.solid;
  if (!S || !S.elems.length) return radius * 0.005;
  const v = S.prof.map((p) => {
    const pr = S.profiles[p];
    return pr ? (pr.shape === 'circle' ? pr.d / 2 : Math.min(pr.h, pr.b) / 2) : 0;
  }).sort((a, b) => a - b);
  return 1.25 * v[Math.min(v.length - 1, Math.floor(0.9 * v.length))] || radius * 0.005;
}

// ------------------------------------------------------------------ analysis: member types, levels, grids, checks
// Saved as {v: 2, rows}. A table saved before version 2 (a plain array of rows)
// gets the prefixes added to the defaults since, unless it already has them.
function prefixTable() {
  const t = store.get('seismoview-prefixes');
  const ok = (rows) => Array.isArray(rows) && rows.every((r) => Array.isArray(r) && r.length === 2);
  if (t && t.v >= 2 && ok(t.rows)) return t.rows;
  if (!ok(t)) return AN.DEFAULT_PREFIXES;
  const have = new Set(t.map(([p]) => String(p).toUpperCase()));
  return t.concat(AN.DEFAULT_PREFIXES.filter(([p]) => AN.PREFIXES_ADDED_V2.includes(p) && !have.has(p)));
}

function computeKinds() {
  MK = AN.memberKinds(G, UI, prefixTable());
  kindVisible = MK.kinds.map(() => true);
  kindPlanVisible = MK.kinds.map((k) => !PLAN_HIDDEN_KINDS.has(k.name));
  isSlab = new Uint8Array(NE);
  const slab = new Set(MK.kinds.map((k, i) => (/slab/i.test(k.name) ? i : -1)).filter((i) => i >= 0));
  for (let e = 0; e < NE; e++) if (slab.has(MK.kind[e])) isSlab[e] = 1;
  refeCache = null;
}

// grid lines: numbers across the first plan axis, letters across the second, in order
function gridLabels(grids) {
  const letters = (i) => (i < 26 ? '' : letters(Math.floor(i / 26) - 1)) + String.fromCharCode(65 + (i % 26));
  for (const j of [0, 1]) {
    grids.filter((g) => g.axis === j).sort((a, b) => a.v - b.v).forEach((g, i) => { g.label = j === 0 ? String(i + 1) : letters(i); });
  }
}

function levelKey() {
  return `seismoview-levels:${String(G.path).split(/[\\/]/).pop()}:${NN}:${NE}:${UI}`;
}

function analyse() {
  computeKinds();
  const det = AN.detectLevels(G, UI);
  LV = { levels: det.levels.map((l) => ({ ...l })), source: det.source, tol: det.tol, detected: det.levels, edited: false };
  const saved = store.get(levelKey());
  if (Array.isArray(saved) && saved.length) {
    LV.levels = saved.filter((l) => Number.isFinite(+l.z)).map((l) => ({ z: +l.z, name: String(l.name ?? ''), base: !!l.base, source: 'edited' }));
    LV.edited = true;
  }
  LV.levels.sort((a, b) => a.z - b.z);
  computeClearances();
  GRIDS = AN.detectGrids(G, UI);
  gridLabels(GRIDS);
  CHECKS = AN.modelChecks(G, UI, MK);
}

// Range limits at a level sit above (or below) it by half the depth of the
// floor's horizontal members, so "up to L5" keeps L5's beams and slabs whole.
function computeClearances() {
  const L = LV.levels, S = G.solid, E = G.elements, xyz = G.nodes.xyz;
  const hz = [], hh = [];
  const tol = Math.max(LV.tol * 10, radius * 1e-6);
  if (S) {
    S.elems.forEach((e, k) => {
      if (E.offsets[e + 1] - E.offsets[e] !== 2) return;
      const a = E.conn[E.offsets[e]], b = E.conn[E.offsets[e] + 1];
      const za = xyz[3 * a + UI], zb = xyz[3 * b + UI];
      if (Math.abs(za - zb) > tol || a === b) return;
      const pr = S.profiles[S.prof[k]];
      if (!pr) return;
      const hu = Math.abs(S.dir[3 * k + UI]);
      hz.push(za);
      hh.push(pr.shape === 'circle' ? pr.d / 2 : 0.5 * (hu * pr.h + Math.sqrt(Math.max(0, 1 - hu * hu)) * pr.b));
    });
  }
  levelClr = L.map((lv, i) => {
    let m = 0;
    for (let j = 0; j < hz.length; j++) if (Math.abs(hz[j] - lv.z) <= tol && hh[j] > m) m = hh[j];
    const below = i > 0 ? lv.z - L[i - 1].z : Infinity, above = i < L.length - 1 ? L[i + 1].z - lv.z : Infinity;
    const storey = Math.min(below, above);
    const ref = Number.isFinite(storey) ? storey : radius * 0.1;
    return Math.min(Math.max(m * 1.02, 0.02 * ref), 0.45 * ref);
  });
}

function levelNear(z, tol) {   // index of the level at model height z, or -1
  let best = -1, bd = tol ?? Math.max(LV.tol * 10, radius * 1e-6);
  LV.levels.forEach((l, k) => { const d = Math.abs(l.z - z); if (d <= bd) { bd = d; best = k; } });
  return best;
}

function storeyText(z) {   // where a model height lies among the levels
  const L = LV.levels;
  if (!L.length) return '';
  for (let k = 0; k < L.length; k++) if (Math.abs(z - L[k].z) <= levelClr[k]) return `at ${L[k].name}`;
  if (z < L[0].z) return `below ${L[0].name}`;
  for (let k = 0; k < L.length - 1; k++) if (z < L[k + 1].z) return `storey ${L[k].name}–${L[k + 1].name}`;
  return `above ${L[L.length - 1].name}`;
}

// ------------------------------------------------------------------ range (clip / filter)
function boundZ(b) {
  if (!b) return null;
  return b.z + (b.level !== null && b.level !== undefined && b.side ? b.side * (levelClr[b.level] ?? 0) : 0);
}

function computeHS() {
  HS = [];
  if (!G) return;
  const up = upVec(), cz = center.getComponent(UI);
  const zlo = boundZ(range.lo), zhi = boundZ(range.hi);
  if (zlo !== null) HS.push({ n: up.map((v) => -v), c: -(zlo - cz) });
  if (zhi !== null) HS.push({ n: up, c: zhi - cz });
  const pa = AN.planAxes(UI);
  range.box.forEach(([lo, hi], j) => {
    const e = [0, 0, 0]; e[pa[j]] = 1;
    const c0 = center.getComponent(pa[j]);
    if (lo !== null) HS.push({ n: e.map((v) => -v), c: -(lo - c0) });
    if (hi !== null) HS.push({ n: e, c: hi - c0 });
  });
  if (range.slice) {
    const { p0, m, half } = range.slice;
    const d0 = m[0] * p0[0] + m[1] * p0[1] + m[2] * p0[2];
    HS.push({ n: m.slice(), c: d0 + half }, { n: m.map((v) => -v), c: -(d0 - half) });
  }
  clipPlanes = range.mode === 'clip'
    ? HS.map((h) => new THREE.Plane(new V3(-h.n[0], -h.n[1], -h.n[2]), h.c + regionEps * 10)) : [];
}

function inRegion(x, y, z, eps = regionEps) {
  for (const h of HS) if (h.n[0] * x + h.n[1] * y + h.n[2] * z > h.c + eps) return false;
  return true;
}
const inRegionNode = (n) => inRegion(P[3 * n], P[3 * n + 1], P[3 * n + 2]);
const clipOn = () => range.mode === 'clip' && HS.length > 0;
const filterOn = () => range.mode === 'filter' && HS.length > 0;

// part [t0, t1] of segment a-b inside the clip region (t0 > t1: none)
function clipSegT(a, b) {
  let t0 = 0, t1 = 1;
  for (const h of HS) {
    const fa = h.n[0] * P[3 * a] + h.n[1] * P[3 * a + 1] + h.n[2] * P[3 * a + 2] - h.c;
    const fb = h.n[0] * P[3 * b] + h.n[1] * P[3 * b + 1] + h.n[2] * P[3 * b + 2] - h.c;
    if (fa > regionEps && fb > regionEps) return [1, 0];
    if (fa > regionEps) t0 = Math.max(t0, fa / (fa - fb));
    else if (fb > regionEps) t1 = Math.min(t1, fa / (fa - fb));
  }
  return [t0, t1];
}

// ------------------------------------------------------------------ visibility
const slabHiddenNow = () => viewMode === 'solid' && !!objs.solid && slabMode === 'hidden';
const elemShown = (e) => elemVis[e] === 1 && !(isSlab[e] && hasSolid[e] && slabHiddenNow());

function computeVisibility() {
  const E = G.elements, filt = filterOn();
  const typesOff = typeVisible.some((v) => !v), kindsOff = MK.kinds.some((_, i) => !kindOn(i));
  let anyHidden = false;
  // plan: members that start at the plan's level and go up belong to the storey above
  // (the clearance above the level would show their first bit, which picking would find)
  const cut = inPlan() ? LV.levels[special.k].z - center.getComponent(UI) : null, tol = 1e-5 * radius;
  for (let e = 0; e < NE; e++) {
    let v = typeVisible[E.type[e]] && kindOn(MK.kind[e]) && !hiddenE[e] && (!isoE || isoE[e] === 1);
    if (hiddenE[e]) anyHidden = true;
    if (v && filt) v = inRegion(elemCent[3 * e], elemCent[3 * e + 1], elemCent[3 * e + 2]);
    if (v && cut !== null && elemZlo[e] >= cut - tol && elemZhi[e] > cut + tol) v = false;
    elemVis[e] = v ? 1 : 0;
  }
  visFilterOn = !!isoE || anyHidden || typesOff || kindsOff || filt || slabHiddenNow() || cut !== null;
  if (!visFilterOn) { nodeVis.fill(1); return; }
  nodeVis.fill(0);
  for (let e = 0; e < NE; e++) {
    if (!elemShown(e)) continue;
    for (let j = E.offsets[e]; j < E.offsets[e + 1]; j++) nodeVis[E.conn[j]] = 1;
  }
  for (let n = 0; n < NN; n++) {
    if (!nodeElemCount[n]) nodeVis[n] = isoE ? 0 : 1;
    if (filt && nodeVis[n] && !inRegionNode(n)) nodeVis[n] = 0;
  }
  // constraint masters (often free nodes) show with their slaves
  const C = G.constraints;
  if (C) {
    for (let k = 0; k < C.master.length; k++) {
      const m = C.master[k];
      if (nodeVis[m] || (filt && !inRegionNode(m))) continue;
      for (let j = C.offsets[k]; j < C.offsets[k + 1]; j++) if (nodeVis[C.slaves[j]]) { nodeVis[m] = 1; break; }
    }
  }
}

function indexOf(n, keep, unit = 1) {   // index of the kept items (null: all kept)
  let c = 0;
  for (let i = 0; i < n; i++) if (keep(i)) c++;
  if (c === n) return null;
  const ix = new Uint32Array(c * unit);
  for (let i = 0, j = 0; i < n; i++) if (keep(i)) for (let u = 0; u < unit; u++) ix[j++] = unit * i + u;
  return new THREE.BufferAttribute(ix, 1);
}

function applyVisibility() {
  if (!G) return;
  computeVisibility();
  const solidOn = viewMode === 'solid' && !!objs.solid;
  objs.lines.geometry.setIndex(indexOf(segElem.length, (i) => {
    const e = segElem[i];
    return elemShown(e) && !(solidOn && hasSolid[e]);
  }, 2));
  if (objs.faces) objs.faces.geometry.setIndex(indexOf(triElem.length, (i) => elemShown(triElem[i]), 3));
  if (objs.pointElems) objs.pointElems.geometry.setIndex(indexOf(pointElems.length, (i) => elemShown(pointElems[i])));
  if (objs.zeroElems) objs.zeroElems.geometry.setIndex(indexOf(zeroElems.length, (i) => elemShown(zeroElems[i])));
  objs.nodes.geometry.setIndex(visFilterOn ? indexOf(NN, (i) => nodeVis[i] === 1) : null);
  for (const l of layers) applyLayerFilter(l);
  rebuildSolidIndex();
  rebuildCaps();
  showHighlight();
  labelItems = null;
  if (inPlan()) { planBB = visibleBox(); updatePlanLegend(); }
  updateSelBar();
  updateRangeNote();
  requestRender();
}

const ownerShown = (l, o) => (l.ownKind === 'elem' ? elemShown(o) : nodeVis[o] === 1);
function applyLayerFilter(l) {
  if (!l.own) return;
  l.obj.geometry.setIndex(visFilterOn ? indexOf(l.own.length, (j) => ownerShown(l, l.own[j]), l.unit) : null);
}

// ------------------------------------------------------------------ element colours
const ORIENT_COLORS = [['vertical', new THREE.Color('#4e9fe5')], ['horizontal', new THREE.Color('#e5864e')],
  ['inclined', new THREE.Color('#7ccf6a')]];
const GREY = new THREE.Color('#6b7380');
let kindColors = [];

function makeElemColor() {
  const E = G.elements;
  if (colorBy === 'kind') return (e) => kindColors[MK.kind[e]];
  if (colorBy === 'orient') {
    const or = AN.orientations(G, UI);
    return (e) => (or[e] >= 0 && or[e] <= 2 ? ORIENT_COLORS[or[e]][1] : typeColors[E.type[e]]);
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
  kindColors = MK.kinds.map((k) => new THREE.Color(k.color));
  const col = makeElemColor();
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
  } else if (colorBy === 'kind') {
    key.insertAdjacentHTML('beforeend', '<span class="k">colours of the member types below</span>');
  }
  rebuildCaps();
  requestRender();
}

// ------------------------------------------------------------------ supports, constraints, loads, ...
const SUPPORT_KINDS = [
  ['Fixed (all DOFs restrained)', '#ff6b6b', 'square'],
  ['Pinned (translations restrained)', '#ffb86b', 'triangle'],
  ['Partially restrained', '#c58af9', 'diamond'],
  ['Diaphragm master restraints', '#8a96a6', 'diamond'],
];
const CONS_COLORS = ['#ff4dd2', '#ffa94d', '#c3f73a', '#ffa94d', '#a78bfa', '#f0f0f0'];
const LOAD_COLORS = ['#ffe066', '#ff6b9e', '#7cf2a0', '#ff9b5c', '#d0a8ff', '#a0e7ff'];

function dofAxis(label) {   // 'x' -> [0, false], 'rz' -> [2, true]
  const m = /^(r?)([xyz])$/.exec(label || '');
  return m ? ['xyz'.indexOf(m[2]), m[1] === 'r'] : null;
}

// opts: own (per drawn item: the node or element it belongs to, for filtering),
// ownKind ('node' | 'elem'), pickOwn (the same per pick item), lines / solid (shown at first)
function addLayer(group, label, color, gl, obj, pick, n, note = '', opts = {}) {
  obj.renderOrder = obj.isPoints ? 5 : 2;
  scene.add(obj);
  const l = { group, label, color, glyph: gl, obj, pick, n: n ?? pick.ids.length, note,
    vis: { lines: opts.lines ?? true, solid: opts.solid ?? true, plan: opts.plan ?? false }, own: opts.own || null,
    ownKind: opts.ownKind || 'node', pickOwn: opts.pickOwn || opts.own || null, unit: obj.isPoints ? 1 : 2 };
  layers.push(l);
  return l;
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
  const u = cross3(d, a);
  const nu = Math.hypot(...u); for (let k = 0; k < 3; k++) u[k] /= nu;
  const w = cross3(d, u);
  const heads = moment ? [0, 0.28] : [0];
  for (const back of heads) {
    const t = tip.map((v, k) => v - d[k] * back * L);
    for (const q of [u, w]) for (const sgn of [1, -1]) {
      lines.push(...t, ...t.map((v, k) => v - d[k] * 0.28 * L + sgn * q[k] * 0.11 * L));
    }
  }
}

function convexHull(pts) {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], hi = [];
  for (const q of p) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (hi.length >= 2 && cr(hi[hi.length - 2], hi[hi.length - 1], q) <= 0) hi.pop(); hi.push(q); }
  lo.pop(); hi.pop();
  return lo.concat(hi);
}

function buildLayers(geo) {
  const L = radius * 0.06;                       // symbol size in model units
  const dofs = geo.dofs || ['x', 'y', 'z', 'rx', 'ry', 'rz'];
  const C = geo.constraints || { types: [], type: [], master: [], offsets: [0], slaves: [] };
  const isDia = (k) => /diaphragm/i.test(C.types[C.type[k]]);
  const diaMaster = new Set();
  C.master.forEach((m, k) => { if (isDia(k)) diaMaster.add(m); });
  // supports, by kind of restraint; restraints on diaphragm masters on their own (hidden at first)
  const S = geo.supports || { node: [], fix: [] };
  const cat = S.node.map((n, i) => {
    if (diaMaster.has(n)) return 3;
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
    addLayer('Supports', label, color, gl, pointsObj(pos, color, GLYPH[gl], 13), { pts: pos, kind: 'node', ids }, null,
      c === 3 ? 'restraints on rigid-diaphragm master nodes (e.g. z, rx, ry): hidden at first' : '',
      { own: Int32Array.from(ids), lines: c !== 3, solid: c !== 3 });
  });
  // constraints: a line from the master node to each slave node
  let nonDia = 0;
  C.types.forEach((t, ti) => {
    const nodes = [], ids = [], own = [];
    let n = 0;
    for (let k = 0; k < C.master.length; k++) {
      if (C.type[k] !== ti) continue;
      n++;
      for (let j = C.offsets[k]; j < C.offsets[k + 1]; j++) { nodes.push(C.master[k], C.slaves[j]); ids.push(k); own.push(C.slaves[j]); }
    }
    const dia = /diaphragm/i.test(t);
    const color = dia ? '#3fe0d0' : CONS_COLORS[nonDia++ % CONS_COLORS.length];
    const pos = nodePos(nodes);
    addLayer('Constraints', t, color, 'line', linesObj(pos, color, dia ? 0.22 : 1, true),
      { segs: pos, kind: 'constraint', ids }, n, dia ? 'lines from the master node to each slave node' : '',
      { own: Int32Array.from(own) });
  });
  // outline of each diaphragm in plan (convex hull of its nodes, at the master's height)
  const pa = AN.planAxes(UI), out = [], oids = [], oown = [];
  let ndia = 0;
  C.master.forEach((m, k) => {
    if (!isDia(k)) return;
    ndia++;
    const ns = [m, ...C.slaves.slice(C.offsets[k], C.offsets[k + 1])];
    const hull = convexHull(ns.map((n) => [P[3 * n + pa[0]], P[3 * n + pa[1]]]));
    const zc = P[3 * m + UI];
    const at = (q) => { const v = [0, 0, 0]; v[pa[0]] = q[0]; v[pa[1]] = q[1]; v[UI] = zc; return v; };
    for (let j = 0; j < hull.length && hull.length > 1; j++) {
      out.push(...at(hull[j]), ...at(hull[(j + 1) % hull.length])); oids.push(k); oown.push(m);
    }
  });
  if (oids.length) {
    const pos = new Float32Array(out);
    addLayer('Constraints', 'Diaphragm outlines', '#3fe0d0', 'line', linesObj(pos, '#3fe0d0', 0.85, true),
      { segs: pos, kind: 'constraint', ids: oids }, ndia, 'outline of each diaphragm\'s nodes in plan, at the master node',
      { own: Int32Array.from(oown), plan: true });
  }
  // nodal loads: arrows of fixed length (values are in the properties); hidden at first in the extruded view
  const Ld = geo.loads || { cats: [], cat: [], node: [], dof: [], value: [] };
  Ld.cats.forEach((cname, ci) => {
    const lines = [], shafts = [], ids = [], own = [], pickOwn = [];
    let skipped = 0, n = 0;
    for (let k = 0; k < Ld.node.length; k++) {
      if (Ld.cat[k] !== ci) continue;
      n++;
      const ax = Ld.dof[k] >= 0 ? dofAxis(dofs[Ld.dof[k]]) : null;
      if (!ax) { skipped++; continue; }
      const d = [0, 0, 0]; d[ax[0]] = Ld.value[k] < 0 ? -1 : 1;
      const m = Ld.node[k], before = lines.length / 6;
      arrow(lines, shafts, [P[3 * m], P[3 * m + 1], P[3 * m + 2]], d, L, ax[1]);
      for (let s = before; s < lines.length / 6; s++) own.push(m);
      ids.push(k); pickOwn.push(m);
    }
    const color = LOAD_COLORS[ci % LOAD_COLORS.length];
    addLayer('Loads', cname, color, 'arrow', linesObj(new Float32Array(lines), color, 1, true),
      { segs: new Float32Array(shafts), kind: 'load', ids }, n,
      skipped ? `${skipped} with an unknown direction are not drawn` : '',
      { own: Int32Array.from(own), pickOwn: Int32Array.from(pickOwn), solid: false });
  });
  // nodal masses that are not elements (OpenSees)
  const M = geo.masses || { node: [] };
  if (M.node.length) {
    const pos = nodePos(M.node);
    addLayer('Masses', 'Nodal mass', '#e8e8e8', 'disc', pointsObj(pos, '#e8e8e8', GLYPH.disc, 12),
      { pts: pos, kind: 'node', ids: M.node }, null, '', { own: Int32Array.from(M.node) });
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
      R.labels.every((l) => !/ at [IJ]$/.test(l)) ? 'drawn at mid-length: which end is released is not decoded' : '',
      { own: Int32Array.from(ids), ownKind: 'elem' });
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
    addLayer('Element ends', 'Rigid end offsets', '#ff4d4d', 'line', linesObj(pos, '#ff4d4d', 1, true),
      { segs: pos, kind: 'element', ids }, O.elems.length, geo.kind === 'spf' ? 'offset fields not verified yet' : '',
      { own: Int32Array.from(ids), ownKind: 'elem' });
  }
  if (zeroElems.length) {
    layers.push({ group: 'Element ends', label: 'Zero-length elements (links, springs)', color: '#d8dde4', glyph: 'xbox',
      obj: objs.zeroElems, pick: null, n: zeroElems.length, note: 'drawn as ⊠ in their element colour',
      vis: { lines: true, solid: true, plan: false }, key: 'zeroElems' });
  }
}

const layerOn = (l) => !!l && l.vis[visKey()];
const layerByKey = (key) => layers.find((x) => x.key === key);

function setLayerVisible(l, v) {
  l.vis[visKey()] = v; l.obj.visible = v;
  if (l.cb) l.cb.checked = v;
  if (l.key === 'nodes') $('show-nodes').checked = v;
  labelItems = null;
  requestRender();
}

function toggleLayer(key) {
  const l = layerByKey(key);
  if (l) setLayerVisible(l, !l.vis[visKey()]);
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
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = l.vis[visKey()];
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
  layersModeNote();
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
  const vertE = new Int32Array(nv), edgeE = new Int32Array(ned);
  const nm = S.elems.length;
  const smE = new Int32Array(nm).fill(-1), smA = new Float32Array(3 * nm), smB = new Float32Array(3 * nm);
  const smOff = new Int32Array(nm + 1), smQ = [];
  let v = 0, t = 0, ed = 0;
  const A = [0, 0, 0], B = [0, 0, 0], x = [0, 0, 0];
  let curE = 0;
  const put = (p, n) => { vertE[v] = curE; pos.set(p, 3 * v); nor.set(n, 3 * v); return v++; };
  const tri = (a, b, c, n, e) => {   // keep the winding consistent with the normal
    const ab = [0, 1, 2].map((k) => pos[3 * b + k] - pos[3 * a + k]), ac = [0, 1, 2].map((k) => pos[3 * c + k] - pos[3 * a + k]);
    const cr = cross3(ab, ac);
    if (cr[0] * n[0] + cr[1] * n[1] + cr[2] * n[2] < 0) { const s_ = b; b = c; c = s_; }
    idx[3 * t] = a; idx[3 * t + 1] = b; idx[3 * t + 2] = c; triE[t++] = e;
  };
  const edge = (p, q) => { edges.set(p, 6 * ed); edges.set(q, 6 * ed + 3); edgeE[ed++] = curE; };
  for (let k = 0; k < nm; k++) {
    smOff[k + 1] = smOff[k];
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
    const w = cross3(x, h);
    const Q = [];
    let cu = 0, cv = 0;
    for (let j = 0; j < m; j++) { cu += o.pts[2 * j] / m; cv += o.pts[2 * j + 1] / m; }
    const cen = [0, 1, 2].map((c) => h[c] * cu + w[c] * cv);
    for (let j = 0; j < m; j++) Q.push([0, 1, 2].map((c) => h[c] * o.pts[2 * j] + w[c] * o.pts[2 * j + 1]));
    smE[k] = e; smA.set(A, 3 * k); smB.set(B, 3 * k);
    for (const q of Q) smQ.push(q[0], q[1], q[2]);
    smOff[k + 1] = smQ.length / 3;
    const at = (base, q) => [base[0] + q[0], base[1] + q[1], base[2] + q[2]];
    for (let j = 0; j < m; j++) {
      const q0 = Q[j], q1 = Q[(j + 1) % m];
      let n0, n1;
      if (o.smooth) { n0 = q0.map((s_, c) => s_ - cen[c]); n1 = q1.map((s_, c) => s_ - cen[c]); }
      else {
        const mid = q0.map((s_, c) => (s_ + q1[c]) / 2 - cen[c]);
        let n = cross3(q1.map((s_, c) => s_ - q0[c]), x);
        if (n[0] * mid[0] + n[1] * mid[1] + n[2] * mid[2] < 0) n = n.map((s_) => -s_);
        n0 = n1 = n;
      }
      const v0 = put(at(A, q0), n0), v1 = put(at(A, q1), n1), v2 = put(at(B, q1), n1), v3 = put(at(B, q0), n0);
      const nf = n0.map((s_, c) => s_ + n1[c]);
      tri(v0, v1, v2, nf, e); tri(v0, v2, v3, nf, e);
      edge(at(A, q0), at(A, q1)); edge(at(B, q0), at(B, q1));
      if (!o.smooth) edge(at(A, q0), at(B, q0));
    }
    for (const [base, sg] of [[A, -1], [B, 1]]) {
      const nx = x.map((s_) => s_ * sg), first = v;
      for (let j = 0; j < m; j++) put(at(base, Q[j]), nx);
      for (let j = 1; j < m - 1; j++) tri(first, first + j, first + j + 1, nx, e);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos.subarray(0, 3 * v), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor.subarray(0, 3 * v), 3));
  g.setAttribute('color', new THREE.BufferAttribute(col.subarray(0, 3 * v), 3));
  g.setIndex(new THREE.BufferAttribute(idx.subarray(0, 3 * t), 1));
  g.computeBoundingSphere();
  solidIndexAll = idx.subarray(0, 3 * t); solidTriAll = triE.subarray(0, t); solidTri = solidTriAll;
  solidVertElem = vertE.subarray(0, v); solidEdgeElem = edgeE.subarray(0, ed);
  solidMembers = { e: smE, A: smA, B: smB, off: smOff, Q: Float32Array.from(smQ) };
  const mat = () => new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  objs.solid = new THREE.Mesh(g, [mat(), mat()]);   // [members, slab strips]
  objs.solidEdges = linesObj(edges.subarray(0, 6 * ed), 0x0b0d10, 0.55);
  scene.add(objs.solid, objs.solidEdges);
  setOpacity(+$('solid-opacity').value);
  applyColors();
}

function setOpacity(op) {
  if (!objs.solid) return;
  const [main, slab] = objs.solid.material;
  main.opacity = op; main.transparent = op < 1; main.depthWrite = op >= 1; main.needsUpdate = true;
  const sop = slabMode === 'see' ? Math.min(op, 0.22) : op;
  slab.opacity = sop; slab.transparent = sop < 1; slab.depthWrite = sop >= 1; slab.needsUpdate = true;
  objs.solidEdges.material.opacity = 0.55 * op;
  requestRender();
}

function setSlabMode(m, apply = true) {
  slabMode = m;
  $('slab-mode').value = m;
  setOpacity(+$('solid-opacity').value);
  if (apply) applyVisibility();
}

// index of the extruded mesh: members first (material 0), then slab strips (material 1)
function rebuildSolidIndex() {
  if (!objs.solid) return;
  const tri = solidTriAll, n = tri.length;
  const slabDrawn = slabMode === 'solid' || slabMode === 'see';
  let nm = 0, ns = 0;
  for (let i = 0; i < n; i++) {
    const e = tri[i];
    if (!elemShown(e)) continue;
    if (!isSlab[e]) nm++; else if (slabDrawn) ns++;
  }
  const ix = new Uint32Array((nm + ns) * 3), te = new Int32Array(nm + ns);
  let jm = 0, js = nm;
  for (let i = 0; i < n; i++) {
    const e = tri[i];
    if (!elemShown(e) || (isSlab[e] && !slabDrawn)) continue;
    const j = isSlab[e] ? js++ : jm++;
    ix[3 * j] = solidIndexAll[3 * i]; ix[3 * j + 1] = solidIndexAll[3 * i + 1]; ix[3 * j + 2] = solidIndexAll[3 * i + 2];
    te[j] = e;
  }
  const g = objs.solid.geometry;
  g.setIndex(new THREE.BufferAttribute(ix, 1));
  g.clearGroups(); g.addGroup(0, nm * 3, 0); g.addGroup(nm * 3, ns * 3, 1);
  solidTri = te;
  objs.solidEdges.geometry.setIndex(indexOf(solidEdgeElem.length, (i) => elemShown(solidEdgeElem[i]), 2));
}

// cut faces where the clip planes cross extruded members
function rebuildCaps() {
  for (const k of ['caps', 'capEdges']) {
    if (objs[k]) { scene.remove(objs[k]); objs[k].geometry.dispose(); objs[k].material.dispose(); objs[k] = null; }
  }
  capElem = null;
  if (!(viewMode === 'solid' && objs.solid && clipOn())) return;
  const sm = solidMembers, col = makeElemColor();
  const pos = [], cols = [], edg = [], te = [];
  const slabDrawn = slabMode === 'solid' || slabMode === 'see';
  const tol = regionEps * 10;
  const A = [0, 0, 0], B = [0, 0, 0];
  for (let k = 0; k < sm.e.length; k++) {
    const e = sm.e[k];
    if (e < 0 || !elemShown(e) || (isSlab[e] && !slabDrawn)) continue;
    for (let c = 0; c < 3; c++) { A[c] = sm.A[3 * k + c]; B[c] = sm.B[3 * k + c]; }
    for (const h of HS) {
      const da = h.n[0] * A[0] + h.n[1] * A[1] + h.n[2] * A[2] - h.c, db = h.n[0] * B[0] + h.n[1] * B[1] + h.n[2] * B[2] - h.c;
      if (!((da < -tol && db > tol) || (da > tol && db < -tol))) continue;
      const Q = [];
      for (let j = sm.off[k]; j < sm.off[k + 1]; j++) Q.push([sm.Q[3 * j], sm.Q[3 * j + 1], sm.Q[3 * j + 2]]);
      const poly = AN.prismCut(A, B, Q, h.n, h.c);
      if (!poly) continue;
      const c0 = col(e).clone().multiplyScalar(0.72);
      for (let j = 1; j < poly.length - 1; j++) {
        for (const p of [poly[0], poly[j], poly[j + 1]]) { pos.push(...p); cols.push(c0.r, c0.g, c0.b); }
        te.push(e);
      }
      for (let j = 0; j < poly.length; j++) edg.push(...poly[j], ...poly[(j + 1) % poly.length]);
    }
  }
  if (!pos.length) return;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(cols), 3));
  objs.caps = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
  objs.capEdges = linesObj(new Float32Array(edg), 0x0b0d10, 0.8);
  capElem = Int32Array.from(te);
  scene.add(objs.caps, objs.capEdges);
}

function setMode(mode, user = true) {
  viewMode = mode;
  for (const b of document.querySelectorAll('#mode-btns button')) b.classList.toggle('on', b.dataset.mode === mode);
  $('opacity-opt').hidden = mode !== 'solid';
  if (!G) return;
  if (mode === 'solid' && !objs.solid) {
    const t0 = performance.now();
    buildSolid();
    if (user && objs.solid) status(`${G.solid.elems.length.toLocaleString()} members extruded in ${(performance.now() - t0).toFixed(0)} ms`);
  }
  if (objs.solid) objs.solid.visible = objs.solidEdges.visible = mode === 'solid';
  if (user && mode === 'solid' && !objs.solid) status('No extruded shapes in this model: ' + (G.solid?.note || 'no section dimensions known'));
  const key = visKey();
  for (const l of layers) { l.obj.visible = l.vis[key]; if (l.cb) l.cb.checked = l.vis[key]; }
  const nl = layerByKey('nodes');
  if (nl) $('show-nodes').checked = nl.vis[key];
  layersModeNote();
  LIFT.value = mode === 'solid' && objs.solid ? solidLift : 0;
  applyVisibility();
}

// ------------------------------------------------------------------ camera views
function setUpVectors() {
  for (const c of [perspCam, orthoCam]) c.up.set(0, UI === 1 ? 1 : 0, UI === 2 ? 1 : 0);
  makeControls();
}

function setUp(axis) {
  UI = AN.upIndex(axis);
  setUpVectors();
  // types, levels and layers depend on the vertical axis
  if (G) { const g = G; buildScene(g, axis); buildInfo(g); }
}

function updateOrtho(w, h) {
  const asp = w / Math.max(1, h), H0 = radius;
  orthoCam.left = -H0 * asp; orthoCam.right = H0 * asp; orthoCam.top = H0; orthoCam.bottom = -H0;
  orthoCam.updateProjectionMatrix();
}

function setProjection(p) {
  if (p === proj || !controls) return;
  const t = controls.target.clone(), dir = camera.position.clone().sub(t);
  const d = dir.length() || radius * 3; dir.normalize();
  if (p === 'ortho') {
    orthoCam.zoom = radius / (d * TAN_HALF);
    orthoCam.position.copy(t).addScaledVector(dir, radius * 4);
    camera = orthoCam;
  } else {
    perspCam.position.copy(t).addScaledVector(dir, (radius / orthoCam.zoom) / TAN_HALF);
    camera = perspCam;
  }
  proj = p;
  camera.lookAt(t);
  camera.updateProjectionMatrix();
  makeControls();
  controls.target.copy(t);
  controls.update();
  for (const b of document.querySelectorAll('#proj-btns button')) b.classList.toggle('on', b.dataset.proj === p);
  requestRender();
}

function viewDir(v) {
  const yUp = UI === 1;
  switch (v) {
    case 'top': return (yUp ? new V3(0, 1, 1e-4) : new V3(0, -1e-4, 1)).normalize();
    case 'front': return yUp ? new V3(0, 0, 1) : new V3(0, -1, 0);
    case 'side': return new V3(1, 0, 0);
    default: return (yUp ? new V3(1, 0.8, 1.2) : new V3(1, -1.2, 0.8)).normalize();
  }
}

function setView(v) {
  if (!controls) return;
  // in a plan, Top (and Fit while looking down) give the plan; other views show the storey in 3D
  if (inPlan() && (v === 'top' || (v === 'fit' && !planTilted()))) { if (v === 'top') setProjection('ortho'); fitPlan(); return; }
  if (v === 'top' || v === 'front' || v === 'side') setProjection('ortho');
  fitVisible(v === 'fit' ? null : viewDir(v));
}

// bounding box of the shown members inside the range (centred coordinates)
function visibleBox() {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  if (G) {
    const E = G.elements, clip = clipOn();
    const addNode = (n) => {
      if (clip && !inRegionNode(n)) return;
      for (let k = 0; k < 3; k++) { const v = P[3 * n + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
    };
    for (let e = 0; e < NE; e++) if (elemShown(e)) for (let j = E.offsets[e]; j < E.offsets[e + 1]; j++) addNode(E.conn[j]);
    if (mn[0] > mx[0]) for (let n = 0; n < NN; n++) if (nodeVis[n]) addNode(n);
  }
  if (mn[0] > mx[0]) return [[-radius, -radius, -radius], [radius, radius, radius]];
  return [mn, mx];
}

function fitBox(bb, dir) {
  const c = new V3((bb[0][0] + bb[1][0]) / 2, (bb[0][1] + bb[1][1]) / 2, (bb[0][2] + bb[1][2]) / 2);
  const r = Math.max(radius * 0.01, 0.5 * Math.hypot(bb[1][0] - bb[0][0], bb[1][1] - bb[0][1], bb[1][2] - bb[0][2]));
  dir = (dir ? dir.clone() : camera.position.clone().sub(controls.target)).normalize();
  controls.target.copy(c);
  if (proj === 'ortho') {
    const asp = canvas.clientWidth / Math.max(1, canvas.clientHeight);
    camera.position.copy(c).addScaledVector(dir, radius * 4);
    camera.zoom = radius * Math.min(1, asp) / (r * 1.05);
  } else {
    const asp = canvas.clientWidth / Math.max(1, canvas.clientHeight);
    camera.position.copy(c).addScaledVector(dir, r / Math.sin(Math.atan(TAN_HALF * Math.min(1, asp))) * 1.05);
  }
  camera.lookAt(c);
  camera.updateProjectionMatrix();
  controls.update();
  requestRender();
}
const fitVisible = (dir) => fitBox(visibleBox(), dir);

function focusOn(points, size) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const p of points) p.toArray().forEach((v, k) => { mn[k] = Math.min(mn[k], v); mx[k] = Math.max(mx[k], v); });
  const s = Math.max(size * 3, radius * 0.08) / 2;
  const c = [0, 1, 2].map((k) => (mn[k] + mx[k]) / 2);
  fitBox([c.map((v) => v - s), c.map((v) => v + s)], null);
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
  }
  perspCam.aspect = w / Math.max(1, h); perspCam.updateProjectionMatrix();
  updateOrtho(w, h);
  renderer.setViewport(0, 0, w, h); renderer.setScissorTest(false);
  renderer.clear();
  headLight.position.copy(camera.position);
  if (controls) headLight.target.position.copy(controls.target);
  renderer.clippingPlanes = clipPlanes;
  renderer.render(scene, camera);
  renderer.clippingPlanes = [];
  // triad
  const s = 90;
  triCam.position.copy(camera.position).sub(controls ? controls.target : new V3()).normalize().multiplyScalar(4);
  triCam.up.copy(camera.up); triCam.lookAt(0, 0, 0);
  renderer.setScissorTest(true); renderer.setScissor(0, 22, s, s); renderer.setViewport(0, 22, s, s);
  renderer.clearDepth(); renderer.render(triScene, triCam);
  renderer.setScissorTest(false);
  drawLabels(w, h);
  updateScaleBar(h);
}
new ResizeObserver(requestRender).observe(canvas);

function niceNum(x) {
  const p = 10 ** Math.floor(Math.log10(x)), m = x / p;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
}

function updateScaleBar(h) {
  const el = $('scalebar');
  if (!G || proj !== 'ortho') { el.hidden = true; return; }
  const wpp = (orthoCam.top - orthoCam.bottom) / orthoCam.zoom / Math.max(1, h);
  const L = niceNum(wpp * 120);
  el.hidden = false;
  el.querySelector('.bar').style.width = (L / wpp).toFixed(1) + 'px';
  el.querySelector('span').textContent = fmtNum(+L.toPrecision(6)) + (lengthUnit ? ' ' + lengthUnit : '');
}

// ------------------------------------------------------------------ labels
const LABEL_MAX = 2000;
function buildLabelItems() {
  const E = G.elements, clip = clipOn();
  const pos = [], text = [];
  let count = 0;
  if (labelMode === 'node') {
    if (!layerOn(layerByKey('nodes'))) return { pos, text, note: 'node labels follow the Nodes layer, which is off' };
    for (let n = 0; n < NN; n++) {
      if (!nodeVis[n] || (clip && !inRegionNode(n))) continue;
      if (++count > LABEL_MAX) continue;
      pos.push(P[3 * n], P[3 * n + 1], P[3 * n + 2]); text.push(String(G.nodes.names[n]));
    }
  } else {
    const secNames = G.defs?.section?.names || [], es = G.elem_section || [];
    for (let e = 0; e < NE; e++) {
      if (!elemShown(e)) continue;
      const x = elemCent[3 * e], y = elemCent[3 * e + 1], z = elemCent[3 * e + 2];
      if (clip && !inRegion(x, y, z)) continue;
      if (++count > LABEL_MAX) continue;
      pos.push(x, y, z);
      text.push(labelMode === 'kind' ? MK.kinds[MK.kind[e]].name
        : labelMode === 'section' ? (es[e] >= 0 ? String(secNames[es[e]] ?? '') : '–') : String(E.names[e]));
    }
  }
  if (count > LABEL_MAX) {
    return { pos: [], text: [], note: `${count.toLocaleString()} items shown: labels appear when fewer than ${LABEL_MAX.toLocaleString()} are (isolate, filter or clip a range).` };
  }
  return { pos, text, note: `${count.toLocaleString()} labels` };
}

function drawLabels(w, h) {
  const lc = $('label-canvas'), dpr = renderer.getPixelRatio();
  if (lc.width !== Math.floor(w * dpr) || lc.height !== Math.floor(h * dpr)) { lc.width = Math.floor(w * dpr); lc.height = Math.floor(h * dpr); }
  const g = lc.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, lc.width, lc.height);
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (G && inPlan() && !planTilted()) drawPlanGrids(g, w, h);
  if (!G || labelMode === 'off') { $('label-note').textContent = ''; return; }
  if (!labelItems) { labelItems = buildLabelItems(); $('label-note').textContent = labelItems.note; }
  const { pos, text } = labelItems;
  if (!text.length) return;
  g.font = '11px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.lineWidth = 3; g.strokeStyle = 'rgba(10,12,14,0.85)'; g.fillStyle = '#e8edf3';
  const pr = projector(), A = [0, 0, 0, 0];
  // skip labels that would overlap one already drawn (occupancy grid of 8 px cells)
  const C = 8, gw = Math.ceil(w / C) + 1, used = new Uint8Array(gw * (Math.ceil(h / C) + 1));
  if (!labelItems.widths) labelItems.widths = text.map((t) => g.measureText(t).width + 4);
  let skipped = 0;
  for (let i = 0; i < text.length; i++) {
    pr(pos[3 * i], pos[3 * i + 1], pos[3 * i + 2], A);
    if (!A[3] || A[0] < 0 || A[0] > w || A[1] < 0 || A[1] > h || A[2] > 1) continue;
    const hw = labelItems.widths[i] / 2;
    const c0 = Math.max(0, Math.floor((A[0] - hw) / C)), c1 = Math.min(gw - 1, Math.floor((A[0] + hw) / C));
    const r0 = Math.max(0, Math.floor((A[1] - 6) / C)), r1 = Math.floor((A[1] + 6) / C);
    let free = true;
    for (let r = r0; r <= r1 && free; r++) for (let c = c0; c <= c1; c++) if (used[r * gw + c]) { free = false; break; }
    if (!free) { skipped++; continue; }
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) used[r * gw + c] = 1;
    g.strokeText(text[i], A[0], A[1]); g.fillText(text[i], A[0], A[1]);
  }
  $('label-note').textContent = labelItems.note + (skipped ? `; ${skipped.toLocaleString()} overlapping not drawn (zoom in)` : '');
}

// ------------------------------------------------------------------ picking (screen space)
let screen = null;   // projected node positions [x, y, depth, in front of the camera]
function projectNodes() {
  if (!screen || screen.length !== NN * 4) screen = new Float32Array(NN * 4);
  const pr = projector(), A = [0, 0, 0, 0];
  for (let i = 0; i < NN; i++) {
    pr(P[3 * i], P[3 * i + 1], P[3 * i + 2], A);
    screen[4 * i] = A[0]; screen[4 * i + 1] = A[1]; screen[4 * i + 2] = A[2]; screen[4 * i + 3] = A[3];
  }
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  let t = L ? ((px - ax) * dx + (py - ay) * dy) / L : 0;
  t = Math.max(0, Math.min(1, t));
  return [Math.hypot(px - ax - t * dx, py - ay - t * dy), t];
}

function projector() {
  camera.updateMatrixWorld();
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
const lerpP = (a, b, t) => [0, 1, 2].map((k) => P[3 * a + k] * (1 - t) + P[3 * b + k] * t);

function pickAll(px, py) {
  if (!G) return [];
  projectNodes();
  const E = G.elements, S = screen, clip = clipOn();
  const NODE_R = 7, LINE_R = 5;
  const best = new Map();
  const add = (kind, i, d, z, pri, w = null) => {   // w: position of a symbol (pri 1)
    const key = elemKey(kind, i), o = best.get(key);
    if (!o || o.d > d) best.set(key, { kind, i, d, z, pri, w });
  };
  if (layerOn(layerByKey('nodes'))) {
    for (let i = 0; i < NN; i++) {
      if (!S[4 * i + 3] || !nodeVis[i]) continue;
      const d = Math.hypot(S[4 * i] - px, S[4 * i + 1] - py);
      if (d < NODE_R && (!clip || inRegionNode(i))) add('node', i, d, S[4 * i + 2], 0);
    }
  }
  const sym = (layerOn(layerByKey('pointElems')) ? pointElems : []).concat(layerOn(layerByKey('zeroElems')) ? zeroElems : []);
  for (const e of sym) {
    if (!elemShown(e)) continue;
    const n = E.conn[E.offsets[e]];
    if (!S[4 * n + 3] || (clip && !inRegionNode(n))) continue;
    const d = Math.hypot(S[4 * n] - px, S[4 * n + 1] - py);
    if (d < NODE_R + 2) add('element', e, d, S[4 * n + 2], 1, [P[3 * n], P[3 * n + 1], P[3 * n + 2]]);
  }
  const solidOn = viewMode === 'solid' && !!objs.solid;
  for (let s = 0; s < segElem.length; s++) {
    const e = segElem[s];
    if (!elemShown(e) || (solidOn && hasSolid[e] && !(isSlab[e] && slabMode === 'outline'))) continue;
    const a = segNodes[2 * s], b = segNodes[2 * s + 1];
    if (!S[4 * a + 3] || !S[4 * b + 3]) continue;
    const ax = S[4 * a], ay = S[4 * a + 1], bx = S[4 * b], by = S[4 * b + 1];
    if (px < Math.min(ax, bx) - LINE_R || px > Math.max(ax, bx) + LINE_R ||
        py < Math.min(ay, by) - LINE_R || py > Math.max(ay, by) + LINE_R) continue;
    const [d, t] = segDist(px, py, ax, ay, bx, by);
    if (d >= LINE_R || (clip && !inRegion(...lerpP(a, b, t)))) continue;
    add('element', e, d, S[4 * a + 2] * (1 - t) + S[4 * b + 2] * t, 2);
  }
  for (let t = 0; t < triElem.length; t++) {
    const e = triElem[t];
    if (best.has('element:' + e) || !elemShown(e)) continue;
    if (clip && !inRegion(elemCent[3 * e], elemCent[3 * e + 1], elemCent[3 * e + 2])) continue;
    const [a, b, c] = [triNodes[3 * t], triNodes[3 * t + 1], triNodes[3 * t + 2]];
    if (!S[4 * a + 3] || !S[4 * b + 3] || !S[4 * c + 3]) continue;
    if (inTri(px, py, S[4 * a], S[4 * a + 1], S[4 * b], S[4 * b + 1], S[4 * c], S[4 * c + 1])) {
      add('element', e, LINE_R, (S[4 * a + 2] + S[4 * b + 2] + S[4 * c + 2]) / 3, 3);
    }
  }
  // supports, constraints, loads, releases, offsets
  const pr = projector(), A = [0, 0, 0, 0], B = [0, 0, 0, 0];
  for (const l of layers) {
    if (!layerOn(l) || !l.pick) continue;
    const pk = l.pick, own = visFilterOn ? l.pickOwn : null;
    if (pk.pts) {
      for (let j = 0; j < pk.ids.length; j++) {
        if (own && !ownerShown(l, own[j])) continue;
        const x = pk.pts[3 * j], y = pk.pts[3 * j + 1], z = pk.pts[3 * j + 2];
        if (clip && !inRegion(x, y, z)) continue;
        pr(x, y, z, A);
        if (!A[3]) continue;
        const d = Math.hypot(A[0] - px, A[1] - py);
        if (d < NODE_R + 2) add(pk.kind, pk.ids[j], d, A[2], 1, [x, y, z]);
      }
    } else {
      const g = pk.segs;
      for (let j = 0; j < pk.ids.length; j++) {
        if (own && !ownerShown(l, own[j])) continue;
        pr(g[6 * j], g[6 * j + 1], g[6 * j + 2], A); pr(g[6 * j + 3], g[6 * j + 4], g[6 * j + 5], B);
        if (!A[3] || !B[3]) continue;
        if (px < Math.min(A[0], B[0]) - LINE_R || px > Math.max(A[0], B[0]) + LINE_R ||
            py < Math.min(A[1], B[1]) - LINE_R || py > Math.max(A[1], B[1]) + LINE_R) continue;
        const [d, t] = segDist(px, py, A[0], A[1], B[0], B[1]);
        if (d >= LINE_R) continue;
        if (clip && !inRegion(...[0, 1, 2].map((k) => g[6 * j + k] * (1 - t) + g[6 * j + 3 + k] * t))) continue;
        add(pk.kind, pk.ids[j], d, A[2] * (1 - t) + B[2] * t, 2);
      }
    }
  }
  // extruded members (and their cut faces): ray cast against the meshes
  if (solidOn && objs.solid.visible) {
    raycaster.setFromCamera(new THREE.Vector2(px / canvas.clientWidth * 2 - 1, 1 - py / canvas.clientHeight * 2), camera);
    const hits = raycaster.intersectObject(objs.solid, false);
    if (objs.caps) hits.push(...raycaster.intersectObject(objs.caps, false));
    hits.sort((p, q) => p.distance - q.distance);
    const hit = hits.find((x) => !clip || inRegion(x.point.x, x.point.y, x.point.z, regionEps * 1e4));
    if (hit) {
      // what lies behind the surface under the cursor is hidden: drop it (symbols are lifted
      // towards the camera by LIFT, or drawn on top with "show through")
      const zHit = hit.point.clone().project(camera).z, ray = raycaster.ray;
      for (const [key, o] of best) {
        if (o.pri === 1) {
          if (showThrough) continue;
          const dist = (o.w[0] - ray.origin.x) * ray.direction.x + (o.w[1] - ray.origin.y) * ray.direction.y + (o.w[2] - ray.origin.z) * ray.direction.z;
          if (dist > hit.distance + LIFT.value + regionEps) best.delete(key);
        } else if (o.z > zHit + 1e-5) best.delete(key);
      }
      add('element', hit.object === objs.caps ? capElem[hit.faceIndex] : solidTri[hit.faceIndex], LINE_R - 1, zHit, 2);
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

// ------------------------------------------------------------------ mouse: click, Ctrl+click, Shift+drag box
let down = null;
canvas.addEventListener('pointerdown', (ev) => { down = [ev.offsetX, ev.offsetY, ev.button]; });
canvas.addEventListener('mousedown', (ev) => { if (ev.button === 1) ev.preventDefault(); });   // no auto-scroll: the middle button pans
canvas.addEventListener('pointerup', (ev) => {
  const d = down; down = null;
  if (!d || d[2] !== 0 || Math.hypot(ev.offsetX - d[0], ev.offsetY - d[1]) > 4) return;
  if (drawing) { addDrawPoint(ev.offsetX, ev.offsetY); return; }
  const hits = pickAll(ev.offsetX, ev.offsetY);
  if (!hits.length) { lastPick = null; return; }
  if (ev.ctrlKey || ev.metaKey) {
    lastPick = null;
    setSelection([{ kind: hits[0].kind, i: hits[0].i }], 'toggle');
    return;
  }
  let k = 0;
  if (lastPick && Math.hypot(lastPick.x - ev.offsetX, lastPick.y - ev.offsetY) < 4) k = (lastPick.k + 1) % hits.length;
  lastPick = { x: ev.offsetX, y: ev.offsetY, k };
  select(hits[k].kind, hits[k].i, false);
});

// Shift+drag: box selection, taken before the orbit controls see the event.
// Left to right: elements fully inside; right to left: also elements crossing the box.
let boxDrag = null;
$('viewport').addEventListener('pointerdown', (ev) => {
  if (!G || ev.button !== 0 || !ev.shiftKey || drawing || ev.target !== canvas) return;
  ev.stopPropagation(); ev.preventDefault();
  const r = canvas.getBoundingClientRect();
  const x = ev.clientX - r.left, y = ev.clientY - r.top;
  boxDrag = { x0: x, y0: y, x1: x, y1: y, mode: ev.altKey ? 'remove' : (ev.ctrlKey || ev.metaKey) ? 'add' : 'replace' };
  $('hover').hidden = true;
}, true);
window.addEventListener('pointermove', (ev) => {
  if (!boxDrag) return;
  const r = canvas.getBoundingClientRect();
  boxDrag.x1 = ev.clientX - r.left; boxDrag.y1 = ev.clientY - r.top;
  const b = $('selbox'), crossing = boxDrag.x1 < boxDrag.x0;
  b.hidden = false;
  b.className = 'selbox ' + (crossing ? 'crossing' : 'window');
  Object.assign(b.style, { left: Math.min(boxDrag.x0, boxDrag.x1) + 'px', top: Math.min(boxDrag.y0, boxDrag.y1) + 'px',
    width: Math.abs(boxDrag.x1 - boxDrag.x0) + 'px', height: Math.abs(boxDrag.y1 - boxDrag.y0) + 'px' });
});
window.addEventListener('pointerup', () => {
  if (!boxDrag) return;
  const b = boxDrag; boxDrag = null;
  $('selbox').hidden = true;
  if (Math.abs(b.x1 - b.x0) < 3 && Math.abs(b.y1 - b.y0) < 3) return;
  const crossing = b.x1 < b.x0;
  const found = boxElements(Math.min(b.x0, b.x1), Math.min(b.y0, b.y1), Math.max(b.x0, b.x1), Math.max(b.y0, b.y1), crossing);
  setSelection(found.map((e) => ({ kind: 'element', i: e })), b.mode);
  status(`${crossing ? 'Crossing' : 'Window'} box: ${found.length.toLocaleString()} element(s) ` +
    (b.mode === 'add' ? 'added' : b.mode === 'remove' ? 'removed' : 'selected'));
});

// does segment A-B (screen) touch the rectangle?
function segTouchesRect(A, B, x0, y0, x1, y1) {
  let t0 = 0, t1 = 1;
  const dx = B[0] - A[0], dy = B[1] - A[1];
  for (const [p, q] of [[-dx, A[0] - x0], [dx, x1 - A[0]], [-dy, A[1] - y0], [dy, y1 - A[1]]]) {
    if (p === 0) { if (q < 0) return false; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; }
  }
  return true;
}

function boxElements(x0, y0, x1, y1, crossing) {
  projectNodes();
  const E = G.elements, S = screen, clip = clipOn(), pr = projector(), out = [];
  const A = [0, 0, 0, 0], B = [0, 0, 0, 0];
  const inside = (p) => p[3] && p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1;
  const nodeScr = (n, o) => { o[0] = S[4 * n]; o[1] = S[4 * n + 1]; o[2] = S[4 * n + 2]; o[3] = S[4 * n + 3]; return o; };
  for (let e = 0; e < NE; e++) {
    if (!elemShown(e)) continue;
    const o = E.offsets[e], k = E.offsets[e + 1] - o;
    if (k === 1 || zeroE[e]) {
      const n = E.conn[o];
      if ((!clip || inRegionNode(n)) && inside(nodeScr(n, A))) out.push(e);
    } else if (k === 2) {
      const a = E.conn[o], b = E.conn[o + 1];
      let t0 = 0, t1 = 1;
      if (clip) { [t0, t1] = clipSegT(a, b); if (t0 > t1) continue; }
      if (t0 > 0 || t1 < 1) { pr(...lerpP(a, b, t0), A); pr(...lerpP(a, b, t1), B); } else { nodeScr(a, A); nodeScr(b, B); }
      if (!A[3] || !B[3]) continue;
      if (crossing ? segTouchesRect(A, B, x0, y0, x1, y1) : inside(A) && inside(B)) out.push(e);
    } else {
      const ns = Array.from(E.conn.subarray(o, o + k)).filter((n) => !clip || inRegionNode(n));
      if (!ns.length) continue;
      const pts = ns.map((n) => nodeScr(n, [0, 0, 0, 0]));
      if (pts.some((p) => !p[3])) continue;
      const hit = crossing ? pts.some((p, j) => segTouchesRect(p, pts[(j + 1) % pts.length], x0, y0, x1, y1)) : pts.every(inside);
      if (hit) out.push(e);
    }
  }
  return out;
}

let hoverPending = null;
canvas.addEventListener('pointermove', (ev) => {
  if (ev.buttons || boxDrag) { $('hover').hidden = true; return; }
  hoverPending = [ev.offsetX, ev.offsetY];
  requestAnimationFrame(() => {
    if (!hoverPending || !G) return;
    const [x, y] = hoverPending; hoverPending = null;
    if (drawing) { drawRubber(x, y); return; }
    const h = pickAll(x, y)[0];
    const el = $('hover');
    if (!h) { el.hidden = true; return; }
    el.textContent = label(h.kind, h.i);
    el.style.left = x + 'px'; el.style.top = y + 'px'; el.hidden = false;
  });
});
canvas.addEventListener('pointerleave', () => { $('hover').hidden = true; });

// ------------------------------------------------------------------ labels of items
const DEF_KINDS = ['section', 'class', 'material'];
const SINGULAR = { Sections: 'Section', 'Element classes': 'Element class', Materials: 'Material',
  'Transformations (geomTransf)': 'Transformation' };
function defTitle(kind) {
  const t = G.defs?.[kind]?.title || kind;
  return SINGULAR[t] || t;
}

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
  if (DEF_KINDS.includes(kind)) return `${defTitle(kind)} ${G.defs[kind].names[i]}`;
  const E = G.elements;
  return `Element ${E.names[i]} (${E.types[E.type[i]]}, ${MK.kinds[MK.kind[i]].name})`;
}

// ------------------------------------------------------------------ selection
function nodeVec(n) { return new V3(P[3 * n], P[3 * n + 1], P[3 * n + 2]); }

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

// mode: 'replace' | 'add' | 'remove' | 'toggle'
function setSelection(items, mode = 'replace') {
  if (!G) return;
  if (mode === 'replace') { selItems = []; selKeys = new Set(); selElem.fill(0); }
  let removed = false;
  for (const it of items) {
    const k = elemKey(it.kind, it.i), has = selKeys.has(k);
    const add = mode === 'replace' || mode === 'add' || (mode === 'toggle' && !has);
    if (add && !has) { selKeys.add(k); selItems.push({ kind: it.kind, i: it.i }); if (it.kind === 'element') selElem[it.i] = 1; }
    else if (!add && has) { selKeys.delete(k); removed = true; if (it.kind === 'element') selElem[it.i] = 0; }
  }
  if (removed) selItems = selItems.filter((it) => selKeys.has(elemKey(it.kind, it.i)));
  inspecting = null;
  lastPick = mode === 'replace' ? lastPick : null;
  showHighlight();
  updateSelBar();
  showSelectionProps();
}

function select(kind, i, focus) {
  if (focus && inPlan()) { const k = planLevelFor(kind, i); if (k >= 0 && k !== special.k) enterPlan(k); }
  setSelection([{ kind, i }], 'replace');
  if (focus) {
    const pts = itemNodes(kind, i).map(nodeVec);
    let size = 0;
    for (const p of pts) size = Math.max(size, p.distanceTo(pts[0]));
    if (pts.length) focusOn(pts, size);
  }
}

function clearSelection() { setSelection([], 'replace'); }

const selectedElems = () => selItems.filter((it) => it.kind === 'element').map((it) => it.i);

function showHighlight() {
  for (const k of ['selLine', 'selPts']) {
    if (objs[k]) { scene.remove(objs[k]); objs[k].geometry.dispose(); objs[k].material.dispose(); objs[k] = null; }
  }
  if (!G || !selItems.length) { requestRender(); return; }
  const lines = [], nodes = new Set();
  const seg = (a, b) => { lines.push(P[3 * a], P[3 * a + 1], P[3 * a + 2], P[3 * b], P[3 * b + 1], P[3 * b + 2]); };
  for (const { kind, i } of selItems) {
    if (kind === 'element') {
      if (!elemShown(i)) continue;
      const ns = elemNodes(i), k = ns.length;
      if (k === 2) seg(ns[0], ns[1]); else if (k > 2) for (let j = 0; j < k; j++) seg(ns[j], ns[(j + 1) % k]);
      // node dots for small selections, and always for one-node and zero-length elements
      if (selItems.length <= 2000 || k === 1 || zeroE[i]) for (const n of ns) nodes.add(n);
    } else if (kind === 'constraint') {
      const ns = itemNodes(kind, i);
      for (let j = 1; j < ns.length; j++) seg(ns[0], ns[j]);
      for (const n of ns) nodes.add(n);
    } else for (const n of itemNodes(kind, i)) nodes.add(n);
  }
  if (lines.length) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(lines), 3));
    objs.selLine = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xf5c542, depthTest: false }));
    objs.selLine.renderOrder = 10;
    scene.add(objs.selLine);
  }
  if (nodes.size) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(nodePos([...nodes]), 3));
    objs.selPts = new THREE.Points(g, new THREE.PointsMaterial({
      color: 0xf5c542, size: nodes.size === 1 ? 12 : 8, sizeAttenuation: false,
      map: DOT, alphaTest: 0.5, transparent: true, depthTest: false }));
    objs.selPts.renderOrder = 11;
    scene.add(objs.selPts);
  }
  requestRender();
}

function updateSelBar() {
  if (!G) return;
  $('selbar').hidden = false;
  const n = selItems.length, ne = selectedElems().length;
  let txt = n ? `${n.toLocaleString()} selected` + (ne && ne !== n ? ` (${ne.toLocaleString()} elements)` : '') : 'Nothing selected';
  let nh = 0;
  for (let e = 0; e < NE; e++) nh += hiddenE[e];
  const extra = [];
  if (isoE) extra.push('isolated');
  if (nh) extra.push(`${nh.toLocaleString()} hidden`);
  if (extra.length) txt += ' · ' + extra.join(', ');
  $('sel-count').textContent = txt;
  $('sb-isolate').disabled = $('sb-hide').disabled = $('sb-zoom').disabled = !ne && !n;
  $('sb-showall').disabled = !isoE && !nh;
  $('sb-back').disabled = !visStack.length;
  placeBars();
}

// ------------------------------------------------------------------ isolate, hide, show all, invert, back
function pushVis() {
  visStack.push({ hidden: hiddenE.slice(), iso: isoE && isoE.slice() });
  if (visStack.length > 30) visStack.shift();
}

function isolateSelection() {
  const els = selectedElems();
  if (!els.length) { status('Select elements to isolate them.'); return; }
  pushVis();
  isoE = new Uint8Array(NE);
  for (const e of els) isoE[e] = 1;
  applyVisibility();
  status(`Isolated ${els.length.toLocaleString()} element(s). Show all (U) or Back (B) to return.`);
}

function hideSelection() {
  const els = selectedElems();
  if (!els.length) { status('Select elements to hide them.'); return; }
  pushVis();
  for (const e of els) hiddenE[e] = 1;
  setSelection(els.map((e) => ({ kind: 'element', i: e })), 'remove');
  applyVisibility();
  status(`Hid ${els.length.toLocaleString()} element(s). Show all (U) or Back (B) to return.`);
}

function showAll() {
  if (!isoE && !hiddenE.some((v) => v)) return;
  pushVis();
  hiddenE.fill(0); isoE = null;
  applyVisibility();
  status('All elements shown again (legend ticks and range still apply).');
}

function visBack() {
  const s = visStack.pop();
  if (!s) return;
  hiddenE = s.hidden; isoE = s.iso;
  applyVisibility();
}

function invertSelection() {
  const out = [];
  for (let e = 0; e < NE; e++) if (elemShown(e) && !selElem[e]) out.push({ kind: 'element', i: e });
  setSelection(out, 'replace');
}

function zoomToSelection() {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const { kind, i } of selItems) for (const n of itemNodes(kind, i)) {
    for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], P[3 * n + k]); mx[k] = Math.max(mx[k], P[3 * n + k]); }
  }
  if (mn[0] > mx[0]) return;
  const pad = radius * 0.02;
  fitBox([mn.map((v) => v - pad), mx.map((v) => v + pad)], null);
}

// ------------------------------------------------------------------ property panel
let PROPS_HINT = '';
let elemByName = null;
function elemIndex(name) {
  if (!elemByName) { elemByName = new Map(); G.elements.names.forEach((n, i) => { if (!elemByName.has(n)) elemByName.set(n, i); }); }
  return elemByName.get(name);
}

function fmtValue(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(+v.toPrecision(12));
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'number' ? fmtNum(x) : fmtValue(x))).join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

const isModelKind = (k) => k === 'node' || k === 'element' || k === 'constraint' || k === 'load';
function openLink(kind, i) { if (isModelKind(kind)) select(kind, i, true); else inspect(kind, i); }

// sections: [{title, rows: [{k, v, s, n, link, act}]}]; head: DOM nodes shown first
// raw: {title, sections} drawn below, collapsed (open state kept between items)
let rawOpen = false;
function renderSections(sections, linkElements, head = [], raw = null) {
  const box = $('props');
  box.innerHTML = '';
  for (const h of head) box.appendChild(h);
  renderInto(box, sections, linkElements);
  if (raw?.sections?.length) {
    const d = document.createElement('details'); d.className = 'raw'; d.open = rawOpen;
    d.ontoggle = () => { rawOpen = d.open; };
    const sm = document.createElement('summary'); sm.textContent = raw.title; d.appendChild(sm);
    renderInto(d, raw.sections, linkElements);
    box.appendChild(d);
  }
}

const BADGE = { inf: 'unverified', raw: 'raw', der: 'derived' };
function renderInto(box, sections, linkElements) {
  for (const s of sections) {
    const h = document.createElement('h3'); h.textContent = s.title; box.appendChild(h);
    const tb = document.createElement('table');
    for (const r of s.rows) {
      const tr = document.createElement('tr');
      const tk = document.createElement('td'); tk.className = 'k'; tk.textContent = r.k;
      if (r.n && r.s === 'ok') tk.title = r.n;
      const tv = document.createElement('td'); tv.className = 'v ' + (r.s || '');
      const text = fmtValue(r.v);
      const isLog = r.k === 'log' || r.k === 'error';
      if (r.act) {
        tk.innerHTML = ''; const a = document.createElement('a'); a.textContent = r.k; a.title = r.actTitle || '';
        a.onclick = r.act; tk.appendChild(a); tv.textContent = text;
      } else if (isLog) {
        const pre = document.createElement('pre'); pre.textContent = text; tv.appendChild(pre);
      } else if (r.link) {
        const a = document.createElement('a'); a.textContent = text;
        a.onclick = () => openLink(r.link[0], r.link[1]); tv.appendChild(a);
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
      if (BADGE[r.s]) {
        const b = document.createElement('span'); b.className = 'badge ' + r.s;
        b.textContent = BADGE[r.s]; if (r.n) b.title = r.n;
        tv.appendChild(b);
      }
      tr.append(tk, tv); tb.appendChild(tr);
    }
    if (!s.rows.length) { const tr = document.createElement('tr'); tr.innerHTML = '<td class="k">(none)</td><td></td>'; tb.appendChild(tr); }
    box.appendChild(tb);
    if (s.html) { const f = document.createElement('div'); f.className = s.htmlClass || 'secfig'; f.innerHTML = s.html; box.appendChild(f); }
  }
}

function actions(list) {   // a row of buttons: [[text, fn, title]]
  const d = document.createElement('div'); d.className = 'actions';
  for (const [text, fn, title] of list) {
    const b = document.createElement('button'); b.textContent = text; b.onclick = fn; if (title) b.title = title;
    d.appendChild(b);
  }
  return d;
}

function showSelectionProps() {
  const n = selItems.length;
  $('btn-clear').hidden = !n;
  if (!n) { $('props-title').textContent = 'Properties'; $('props').innerHTML = PROPS_HINT; return; }
  if (n === 1) { showItem(selItems[0].kind, selItems[0].i); return; }
  $('props-title').textContent = `${n.toLocaleString()} items selected`;
  renderSections(selectionSummary(), false,
    [actions([['Isolate', isolateSelection, 'Show only the selected elements (I)'], ['Hide', hideSelection, 'Hide the selected elements (H)'],
      ['Zoom to', zoomToSelection, 'Zoom to the selection (Z)']])]);
}

async function showItem(kind, i) {
  $('props-title').textContent = label(kind, i);
  $('props').innerHTML = '<p class="hint">Loading…</p>';
  try {
    const sections = await backend.details(kind, i);
    if (selItems.length !== 1 || selItems[0].kind !== kind || selItems[0].i !== i || inspecting) return;
    const head = [];
    if (kind === 'element') renderSections(elementSummary(i, sections), false, head, { title: 'All record fields (as stored in the file)', sections });
    else if (kind === 'constraint') { head.push(constraintActions(i)); renderSections(constraintExtra(i).concat(sections), false, head); }
    else renderSections(sections, kind === 'node', head);
    status(label(kind, i));
  } catch (e) {
    $('props').innerHTML = `<p class="error-box">${esc(e.message)}</p>`;
  }
}

// ------------------------------------------------------------------ element summary (Properties panel)
// Built from the definitions in the payload (defs, elem_class, elem_section,
// section_materials, solid). Rows marked 'der' carry a meaning worked out from
// the values, not given by the file; the full record follows, collapsed.
let solidOf = null;   // element -> index in G.solid.elems
function solidIndex(e) {
  if (!solidOf) { solidOf = new Int32Array(NE).fill(-1); (G.solid?.elems || []).forEach((x, k) => { solidOf[x] = k; }); }
  return solidOf[e];
}
const big = (v) => (Math.abs(v) >= 1e4 ? Number((+v).toPrecision(5)).toLocaleString('en-US') : fmtNum(+(+v).toPrecision(6)));
const withUnit = (v, u) => (u ? `${big(v)} ${u}` : big(v));
const sig = (v, n) => Number((+v).toPrecision(n)).toLocaleString('en-US', { maximumFractionDigits: 6 });
function stressText(v) {
  const mpa = { kPa: 1e-3, Pa: 1e-6 }[stressUnit];
  return withUnit(v, stressUnit) + (mpa ? ` (${sig(v * mpa, 4)} MPa)` : '');
}
// index of the elastic modulus in a material's Properties (SeismoStruct's parameter lists)
const MATERIAL_E = { con_ma: 2, stl_mp: 0 };

function grossProps(pr) {   // gross section properties of a profile (h along the height direction)
  if (!pr) return null;
  if (pr.shape === 'circle') {
    const r = pr.d / 2, I = Math.PI * r ** 4 / 4;
    return { A: Math.PI * r * r, Ih: I, Iw: I, J: 2 * I };
  }
  const h = pr.h, b = pr.b, a = Math.max(h, b), c = Math.min(h, b);
  return { A: h * b, Ih: b * h ** 3 / 12, Iw: h * b ** 3 / 12,
    J: a * c ** 3 * (1 / 3 - 0.21 * (c / a) * (1 - c ** 4 / (12 * a ** 4))) };
}

function elemProfile(e) {   // the drawn section shape of an element, or null
  const si = G.elem_section?.[e] ?? -1, k = solidIndex(e);
  const pi = k >= 0 ? G.solid.prof[k] : si >= 0 ? (G.section_profile?.[si] ?? -1) : -1;
  return pi >= 0 ? G.solid?.profiles?.[pi] ?? null : null;
}

function directionText(d) {
  const i = [0, 1, 2].reduce((m, k) => (Math.abs(d[k]) > Math.abs(d[m]) ? k : m), 0);
  return Math.abs(d[i]) > 0.9999 ? `along global ${'XYZ'[i]}` : `(${d.map((v) => +v.toFixed(3)).join(', ')})`;
}

// ------------------------------------------------------------------ stiffness modifiers
// The element class stores the stiffnesses (EA, EI, EI, GJ), not the E they were made from, so the
// modifier needs a reference E: set per member type and storey range in the Reference E table (saved
// per model in this browser), which starts from a suggestion taken from the file.
const STIFF_TERMS = ['EA', 'EI (b·h³/12)', 'EI (h·b³/12)', 'GJ'];
const STIFF_TIPS = ['axial: Parameter0', 'bending with the section height (h along the height direction): Parameter1',
  'bending the other way: Parameter2', 'torsion: Parameter3'];
const REFE_KINDS = ['Wall pier', 'Column', 'Coupling / transfer beam'];   // E of the storey's columns and coupling beams
let refeCache = null;
const refeKey = () => levelKey().replace(/^seismoview-levels:/, 'seismoview-refe:');
const levelTol = () => LV?.tol || 1e-6 * radius;
const fmtMod = (v) => (!Number.isFinite(v) ? '–' : Math.abs(v) >= 100 ? sig(v, 3) : v.toFixed(2));

function perGPa() {   // model stiffness units (force / length²) in one GPa, when the units are known
  return { 'kN m': 1e6, 'N mm': 1e3, 'N m': 1e9, 'kN mm': 1, 'MN m': 1e3, 'kN cm': 1e2, 'kip in': 145.0377,
    'lb in': 145037.7, 'kip ft': 20885.43 }[`${forceUnit} ${lengthUnit}`] ?? null;
}
function eText(v) {
  const g = perGPa();
  return g ? `${sig(v / g, 3)} GPa` : withUnit(v, forceUnit && lengthUnit ? `${forceUnit}/${lengthUnit}²` : '');
}

function memberStiffness(e) {   // elfrm class values with the gross section of the drawn profile
  const ci = G.elem_class?.[e] ?? -1, Cd = G.defs?.class;
  if (!Cd || ci < 0) return null;
  const row = Cd.rows[ci], cK = Cd.cols.indexOf('Kind'), cV = Cd.cols.indexOf('Values');
  if (cK < 0 || row[cK] !== 'elfrm' || cV < 0 || !Array.isArray(row[cV]) || row[cV].length < 4) return null;
  const gp = grossProps(elemProfile(e));
  return gp ? { vals: row[cV], gp } : null;
}

// first row for the member's type, else the first "all other members" row, whose storey range holds it
function matchRefRow(e, rows) {
  const zc = absZ(elemCent[3 * e + UI]), tol = levelTol(), name = MK.kinds[MK.kind[e]].name;
  const inRange = (r) => (r.fromZ === null || zc > r.fromZ + tol) && (r.toZ === null || zc <= r.toZ + tol);
  return rows.find((r) => r.kind === name && inRange(r)) || rows.find((r) => r.kind === '*' && inRange(r)) || null;
}

function stiffnessModifiers(e) {
  const st = memberStiffness(e);
  if (!st) return null;
  const R = refe(), rigid = /rigid/i.test(MK.kinds[MK.kind[e]].name);
  const ref = rigid ? null : matchRefRow(e, R.rows), Gm = ref ? ref.E / (2 * (1 + R.nu)) : null;
  const gross = [st.gp.A, st.gp.Ih, st.gp.Iw, st.gp.J];
  const eff = gross.map((g, j) => st.vals[j] / g);
  return { ...st, rigid, ref, Gm, eff, mods: ref ? eff.map((v, j) => v / (j === 3 ? Gm : ref.E)) : null };
}

function refe() {
  if (!refeCache) {
    const saved = G && LV ? store.get(refeKey()) : null;
    refeCache = saved?.rows ? { nu: saved.nu ?? 0.2, rows: saved.rows, suggested: false } : suggestRefE();
  }
  return refeCache;
}

// Suggestion: per storey, the E that the columns and coupling beams give (EA ÷ area, most common value:
// their EA taken as not reduced) for wall piers, columns and coupling beams, in bands of equal E; beams:
// the E most beams give, over the whole height.
function suggestRefE() {
  const out = { nu: 0.2, rows: [], suggested: true };
  if (!G || !MK || !LV?.levels.length) return out;
  const L = LV.levels, n = L.length, tol = levelTol();
  const idx = (name) => MK.kinds.findIndex((k) => k.name === name);
  const iCol = idx('Column'), iCB = idx('Coupling / transfer beam'), iBeam = idx('Beam');
  const r3 = (v) => +(+v).toPrecision(3);
  const per = Array.from({ length: n + 1 }, () => new Map()), beams = new Map();
  const add = (m, v) => { const k = r3(v); if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
  for (let e = 0; e < NE; e++) {
    const kd = MK.kind[e];
    if (kd < 0 || (kd !== iCol && kd !== iCB && kd !== iBeam)) continue;
    const st = memberStiffness(e);
    const v = st ? st.vals[0] / st.gp.A : NaN;
    if (!(v > 0) || !Number.isFinite(v)) continue;
    if (kd === iBeam) { add(beams, v); continue; }
    const zc = absZ(elemCent[3 * e + UI]);
    let k = L.findIndex((l) => l.z >= zc - tol);
    if (k < 0) k = n;
    add(per[k], v);
  }
  const mode = (m) => {
    let best = null;
    for (const list of m.values()) if (!best || list.length > best.length) best = list;
    if (!best) return null;
    const s = best.slice().sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };
  const Es = per.map(mode), first = Es.find((v) => v !== null) ?? null;
  if (first !== null) {
    for (let k = 0; k <= n; k++) if (Es[k] === null) Es[k] = k ? Es[k - 1] : first;
    let k0 = 0;
    for (let k = 1; k <= n + 1; k++) {
      if (k <= n && r3(Es[k]) === r3(Es[k0])) continue;
      for (const kind of REFE_KINDS) {
        if (idx(kind) >= 0) out.rows.push({ kind, fromZ: k0 > 0 ? L[k0 - 1].z : null, toZ: k - 1 >= n - 1 ? null : L[k - 1].z, E: Es[k0] });
      }
      k0 = k;
    }
  }
  const eb = mode(beams);
  if (eb !== null) out.rows.push({ kind: 'Beam', fromZ: null, toZ: null, E: eb });
  const order = (r) => (r.kind === '*' ? 1e9 : AN.KIND_ORDER.indexOf(r.kind));
  out.rows.sort((a, b) => (order(a) - order(b)) || ((a.fromZ ?? -Infinity) - (b.fromZ ?? -Infinity)));
  return out;
}

function levelNameAt(z) {
  if (z === null) return null;
  const l = LV.levels.find((v) => Math.abs(v.z - z) <= levelTol());
  return l ? l.name : `${['x', 'y', 'z'][UI]} = ${fmtNum(+z.toPrecision(7))}`;
}
function refRowText(r) {
  const a = levelNameAt(r.fromZ), b = levelNameAt(r.toZ);
  const where = a === null && b === null ? 'all storeys' : a === null ? `up to ${b}` : b === null ? `above ${a}` : `${a}–${b}`;
  return `${r.kind === '*' ? 'all other members' : r.kind}, ${where}`;
}

// ---- Reference E dialog
function refeRow(r = { kind: '', fromZ: null, toZ: null, E: null }) {
  const L = LV.levels, g = perGPa() || 1, tr = document.createElement('tr');
  const names = [...new Set(MK.kinds.map((k) => k.name))];
  if (r.kind && r.kind !== '*' && !names.includes(r.kind)) names.push(r.kind);
  const opt = (v, t, on) => `<option value="${esc(v)}"${on ? ' selected' : ''}>${esc(t)}</option>`;
  const lvOpts = (z, none) => {
    const k = z === null ? -1 : L.findIndex((l) => Math.abs(l.z - z) <= levelTol());
    let h = opt('', none, z === null);
    if (z !== null && k < 0) h += opt(`z:${z}`, levelNameAt(z), true);
    return h + L.map((l, i) => opt(String(i), `${l.name} (${fmtNum(+l.z.toPrecision(7))})`, i === k)).join('');
  };
  tr.innerHTML = `<td><select class="rk">${names.map((n) => opt(n, n, n === r.kind)).join('')}${opt('*', 'All other members', r.kind === '*')}</select></td>` +
    `<td><select class="rf">${lvOpts(r.fromZ, '(bottom)')}</select></td><td><select class="rt">${lvOpts(r.toZ, '(top)')}</select></td>` +
    `<td><input class="re" type="number" step="any" min="0"></td><td class="n"></td><td><button type="button" title="Remove">×</button></td>`;
  if (r.E) tr.querySelector('.re').value = String(+(r.E / g).toPrecision(5));
  tr.querySelector('button').onclick = () => { tr.remove(); refeCounts(); };
  tr.addEventListener('change', refeCounts);
  return tr;
}

function refeReadRows() {
  const L = LV.levels, g = perGPa() || 1;
  const zOf = (v) => (v === '' ? null : v.startsWith('z:') ? +v.slice(2) : L[+v].z);
  return [...$('refe-rows').querySelectorAll('tr')].map((tr) => ({
    kind: tr.querySelector('.rk').value, fromZ: zOf(tr.querySelector('.rf').value), toZ: zOf(tr.querySelector('.rt').value),
    E: parseFloat(tr.querySelector('.re').value) * g,
  }));
}

function refeCounts() {   // members each row gives E to (frame members with a drawn section)
  const rows = refeReadRows(), valid = rows.filter((r) => r.E > 0), n = new Map(valid.map((r) => [r, 0]));
  let none = 0;
  for (let e = 0; e < NE; e++) {
    if (!memberStiffness(e) || /rigid/i.test(MK.kinds[MK.kind[e]].name)) continue;
    const r = matchRefRow(e, valid);
    if (r) n.set(r, n.get(r) + 1); else none++;
  }
  [...$('refe-rows').querySelectorAll('tr')].forEach((tr, i) => {
    tr.querySelector('.n').textContent = rows[i].E > 0 ? n.get(rows[i]).toLocaleString() : 'no E';
  });
  $('refe-none').textContent = none ? `${none.toLocaleString()} frame member(s) match no row: they show no modifiers.` : 'Every frame member matches a row.';
}

function fillRefE(R) {
  $('refe-nu').value = String(R.nu);
  const tb = $('refe-rows'); tb.innerHTML = '';
  for (const r of R.rows) tb.appendChild(refeRow(r));
  $('refe-src').textContent = R.suggested
    ? 'Suggested from the file: for wall piers, columns and coupling beams, the E that the columns and coupling beams of each ' +
      'storey give from EA ÷ area (their EA taken as not reduced); for beams, the E most beams give. Check it against your model.'
    : 'Your table, saved in this browser for this model.';
  refeCounts();
}

function openRefE() {
  if (!G || !LV) return;
  const g = perGPa();
  $('refe-head-e').textContent = g ? 'E (GPa)' : `E (${forceUnit || 'force'}/${lengthUnit || 'length'}²)`;
  fillRefE(refe());
  $('refe-dlg').showModal();
}

// OpenSees elastic members carry their stiffness inputs themselves (fields of the element record)
const OS_INPUTS = [['E', 'E (elastic modulus)'], ['G', 'G (shear modulus)'], ['A', 'A (area)'], ['Jx', 'J (torsion constant)'],
  ['Iy', 'Iy (about local y)'], ['Iz', 'Iz (about local z)'], ['Avy', 'Avy (shear area, local y)'], ['Avz', 'Avz (shear area, local z)']];

function elementSummary(e, record = []) {
  const out = [], ns = elemNodes(e), E = G.elements;
  const member = [{ k: 'member type', v: MK.kinds[MK.kind[e]].name + (MK.guessed[e] ? ' (guessed from the geometry: the name matches no prefix)' : '') },
    { k: 'element type', v: E.types[E.type[e]] }];
  if (ns.length === 2) member.push({ k: 'length', v: withUnit(+nodeVec(ns[0]).distanceTo(nodeVec(ns[1])).toPrecision(6), lengthUnit) });
  const where = storeyText(absZ(elemCent[3 * e + UI]));
  if (where) member.push({ k: 'level', v: where });
  if (!elemShown(e)) member.push({ k: 'shown', v: 'no (hidden, filtered or switched off in the legend)' });
  out.push({ title: 'Member', rows: member });

  // section: size, drawing, orientation, bars
  const si = G.elem_section?.[e] ?? -1, S = G.defs?.section, k = solidIndex(e), pr = elemProfile(e);
  if (S && si >= 0) {
    const row = S.rows[si], rows = [{ k: defTitle('section'), v: S.names[si], link: ['section', si] }], more = [];
    S.cols.forEach((c, j) => {
      if (c === 'Materials' || /^Dimension_ID/.test(c)) return;   // sizes: shown as "size" when understood
      if (c === 'Type') rows.push({ k: 'type', v: row[j] });
      else if (/^Longitudinal bars/.test(c)) more.push({ k: 'longitudinal bars', v: row[j] });
      else if (/^Stirrups/.test(c)) more.push({ k: 'stirrups (bar, spacing)', v: row[j] });
      else more.push({ k: c, v: row[j] });
    });
    if (pr) rows.push(pr.shape === 'circle' ? { k: 'diameter', v: withUnit(pr.d, lengthUnit) }
      : { k: 'size', v: `${fmtNum(pr.h)} high × ${fmtNum(pr.b)} wide${lengthUnit ? ' ' + lengthUnit : ''}` });
    if (k >= 0 && pr?.shape !== 'circle') rows.push({ k: 'height direction', v: directionText([0, 1, 2].map((c) => G.solid.dir[3 * k + c])) });
    out.push({ title: 'Section', rows: rows.concat(more), html: pr ? sectionSvg(pr, lengthUnit) : '' });
  }

  // materials of the section
  const M = G.defs?.material, mats = si >= 0 ? (G.section_materials?.[si] || []) : [];
  if (M && mats.length) {
    const cT = M.cols.indexOf('Type'), cS = M.cols.indexOf('MeanStrength'), cP = M.cols.indexOf('Properties'), rows = [];
    for (const mi of mats) {
      const r = M.rows[mi], type = cT >= 0 ? r[cT] : '';
      rows.push({ k: type ? `material (${type})` : 'material', v: M.names[mi], link: ['material', mi] });
      if (cS >= 0 && r[cS] !== '' && r[cS] != null) rows.push({ k: '· mean strength', v: stressText(+r[cS]) });
      const ie = MATERIAL_E[type];
      if (ie !== undefined && cP >= 0 && Array.isArray(r[cP]) && r[cP][ie] !== undefined) {
        rows.push({ k: '· E', v: stressText(+r[cP][ie]), s: 'der',
          n: `MaterialProperty${ie}: the elastic modulus in the ${type} parameter list` });
      }
    }
    out.push({ title: 'Materials (of the section)', rows });
  }

  // stiffness from the element class
  const ci = G.elem_class?.[e] ?? -1, Cd = G.defs?.class;
  if (Cd && ci >= 0) {
    const row = Cd.rows[ci], cK = Cd.cols.indexOf('Kind'), cV = Cd.cols.indexOf('Values');
    const kind = cK >= 0 ? row[cK] : '', vals = cV >= 0 && Array.isArray(row[cV]) ? row[cV] : null;
    const rows = [{ k: defTitle('class'), v: Cd.names[ci], link: ['class', ci] }];
    let stiffHtml = '';
    if (kind) rows.push({ k: 'class type', v: kind });
    const F = forceUnit, Lu = lengthUnit;
    if (kind === 'elfrm' && vals?.length >= 4) {
      const m = stiffnessModifiers(e), u = F && Lu ? [F, `${F}·${Lu}²`, `${F}·${Lu}²`, `${F}·${Lu}²`] : ['', '', '', ''];
      if (m) {
        const R = refe();
        if (m.rigid) rows.push({ k: 'modifiers', v: 'not shown: a rigid member (stiffness set very large on purpose)' });
        else if (m.ref) {
          rows.push({ k: 'reference E', act: openRefE, actTitle: 'Change the reference E (Reference E table)',
            v: `${eText(m.ref.E)}, ν ${R.nu} (G ${eText(m.Gm)}) · row: ${refRowText(m.ref)}${R.suggested ? ' · suggested from the file' : ''}` });
        } else rows.push({ k: 'reference E', act: openRefE, actTitle: 'Add a reference E (Reference E table)',
          v: `none set for ${MK.kinds[MK.kind[e]].name}: no modifiers (click "reference E" to add one)` });
        const cell = (x) => `<td>${esc(x)}</td>`;
        const body = STIFF_TERMS.map((lab, j) => `<tr><td title="${esc(STIFF_TIPS[j])}">${esc(lab)}</td>` + cell(withUnit(vals[j], u[j])) +
          cell(m.rigid ? 'rigid' : m.mods ? fmtMod(m.mods[j]) : '–') + cell(m.rigid ? '–' : (j === 3 ? 'G ' : '') + eText(m.eff[j])) + '</tr>').join('');
        stiffHtml = `<table class="stiff"><thead><tr><th></th><th>stiffness <span class="badge der" title="Parameter0–3 of the element class; ` +
          'what each is was worked out from the values (they follow the gross section), not given by the file">derived</span></th>' +
          `<th>modifier</th><th>effective modulus</th></tr></thead><tbody>${body}</tbody></table>` +
          '<p class="hint">modifier = stiffness ÷ (reference E × gross section property), G = E ÷ 2(1 + ν); effective modulus = ' +
          'stiffness ÷ gross section property. Gross: A = b·h, I = b·h³/12 and h·b³/12 (h along the height direction), J of the rectangle.</p>';
      } else {
        STIFF_TERMS.forEach((lab, j) => rows.push({ k: lab, v: withUnit(vals[j], u[j]), s: 'der',
          n: `Parameter${j} of the element class; what it is was worked out from the values, not given by the file` }));
      }
    } else if (kind === 'linLink' && vals?.length === 6) {
      ['x', 'y', 'z', 'rx', 'ry', 'rz'].forEach((d, j) => rows.push({ k: `stiffness, local ${d}`,
        v: withUnit(vals[j], F && Lu ? (j < 3 ? `${F}/${Lu}` : `${F}·${Lu}/rad`) : ''), s: 'der',
        n: `Damping_Parameter_${j} in the XML export; the six values act as the spring stiffnesses (worked out from the values)` }));
    } else if (vals) rows.push({ k: 'values', v: vals.map((v) => big(v)).join(', ') });
    Cd.cols.forEach((c, j) => { if (j !== cK && j !== cV && c !== 'Section') rows.push({ k: c, v: row[j] }); });
    out.push({ title: kind === 'elfrm' || kind === 'linLink' ? 'Stiffness (element class)' : 'Element class', rows, html: stiffHtml, htmlClass: 'stiffbox' });
  }

  // OpenSees: stiffness inputs given on the element itself
  const own = record.find((x) => x.title === 'Element')?.rows || [];
  const inputs = OS_INPUTS.map(([f, lab]) => [lab, own.find((r) => r.k === f)?.v]).filter(([, v]) => typeof v === 'number');
  if (inputs.length) out.push({ title: 'Stiffness (inputs of the element)', rows: inputs.map(([k, v]) => ({ k, v: big(v) })) });

  // ends: releases and rigid offsets
  const ends = [], R = G.releases, ri = R?.elems ? R.elems.indexOf(e) : -1;
  if (ri >= 0) {
    const f = String(R.flags[ri]);
    for (let j = 0; j < f.length; j++) if (f[j] === '1') ends.push({ k: R.labels?.[j] || `release ${j}`, v: 'released' });
    if (R.labels?.some((l) => /^Release_\d+$/.test(l))) {
      ends.push({ k: 'note', v: 'flag names as the file gives them; which end and direction each one is has not been worked out yet' });
    }
  } else if (R) ends.push({ k: 'releases', v: 'none' });
  const O = G.end_offsets, oi = O?.elems ? O.elems.indexOf(e) : -1;
  if (oi >= 0) {
    const d = Array.from(O.d.slice(6 * oi, 6 * oi + 6)).map((v) => fmtNum(+v.toPrecision(6)));
    ends.push({ k: 'rigid end offsets', v: `node 1 (${d.slice(0, 3).join(', ')}), node 2 (${d.slice(3).join(', ')})`, s: 'inf' });
  } else if (O && ns.length === 2) ends.push({ k: 'rigid end offsets', v: 'none' });
  if (ends.length) out.push({ title: 'Ends', rows: ends });
  out.push({ title: 'Nodes', rows: ns.map((n, j) => ({ k: `node ${j + 1}`, v: G.nodes.names[n], link: ['node', n] })) });
  // stiffness (with the modifiers) right after the member rows
  const st = out.findIndex((x) => x.title.startsWith('Stiffness'));
  if (st > 1) out.splice(1, 0, ...out.splice(st, 1));
  return out;
}

function constraintGeom(i) {
  const C = G.constraints, m = C.master[i], sl = Array.from(C.slaves.slice(C.offsets[i], C.offsets[i + 1]));
  const pa = AN.planAxes(UI);
  const arms = sl.map((s) => Math.hypot(P[3 * s + pa[0]] - P[3 * m + pa[0]], P[3 * s + pa[1]] - P[3 * m + pa[1]]));
  const ext = pa.map((a) => { const v = [m, ...sl].map((n) => P[3 * n + a]); return Math.max(...v) - Math.min(...v); });
  const dz = Math.max(0, ...sl.map((s) => Math.abs(P[3 * s + UI] - P[3 * m + UI])));
  const k = levelNear(absZ(P[3 * m + UI]), Math.max(LV.tol * 10, radius * 1e-4));
  return { m, sl, arms, ext, dz, level: k };
}

function constraintExtra(i) {
  const g = constraintGeom(i), ax = ['x', 'y', 'z'], pa = AN.planAxes(UI);
  const longest = g.arms.length ? g.arms.indexOf(Math.max(...g.arms)) : -1;
  const rows = [
    { k: 'master node', v: G.nodes.names[g.m], link: ['node', g.m] },
    { k: 'level', v: g.level >= 0 ? `${LV.levels[g.level].name} (${ax[UI]} = ${fmtNum(LV.levels[g.level].z)})` : `${ax[UI]} = ${fmtNum(absZ(P[3 * g.m + UI]))} (no level)` },
    { k: 'slave nodes', v: g.sl.length },
    { k: 'plan extent', v: `${fmtNum(+g.ext[0].toPrecision(6))} (${ax[pa[0]]}) × ${fmtNum(+g.ext[1].toPrecision(6))} (${ax[pa[1]]})` },
  ];
  if (longest >= 0) {
    rows.push({ k: 'longest arm (plan)', v: `${fmtNum(+g.arms[longest].toPrecision(6))} to node ${G.nodes.names[g.sl[longest]]}`, link: ['node', g.sl[longest]] });
    rows.push({ k: 'mean arm (plan)', v: +(g.arms.reduce((a, b) => a + b, 0) / g.arms.length).toPrecision(6) });
  }
  rows.push({ k: `largest ${ax[UI]} difference to master`, v: +g.dz.toPrecision(6) });
  return [{ title: 'Geometry (computed in the viewer)', rows }];
}

function constraintActions(i) {
  const g = constraintGeom(i), list = [];
  if (g.level >= 0) list.push([`Show in plan (${LV.levels[g.level].name})`, () => { enterPlan(g.level); select('constraint', i, false); }, 'Plan view of this level']);
  list.push(['Zoom to', zoomToSelection]);
  return actions(list);
}

function selectionSummary() {
  const E = G.elements, els = selectedElems(), others = selItems.length - els.length;
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  let len = 0;
  for (const e of els) {
    const ns = elemNodes(e);
    for (const n of ns) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], P[3 * n + k]); mx[k] = Math.max(mx[k], P[3 * n + k]); }
    if (ns.length === 2) len += Math.hypot(P[3 * ns[1]] - P[3 * ns[0]], P[3 * ns[1] + 1] - P[3 * ns[0] + 1], P[3 * ns[1] + 2] - P[3 * ns[0] + 2]);
  }
  const ax = ['x', 'y', 'z'];
  const rows = [{ k: 'elements', v: els.length }];
  if (others) rows.push({ k: 'other items', v: others });
  if (els.length) {
    rows.push({ k: 'total length (two-node elements)', v: +len.toPrecision(6) });
    for (let k = 0; k < 3; k++) rows.push({ k: `${ax[k]} range`, v: `${fmtNum(+(mn[k] + center.getComponent(k)).toPrecision(7))} to ${fmtNum(+(mx[k] + center.getComponent(k)).toPrecision(7))}` });
  }
  const out = [{ title: 'Selection', rows }];
  const group = (title, keyOf, nameOf, limit = 40) => {
    const cnt = new Map();
    for (const e of els) { const k = keyOf(e); cnt.set(k, (cnt.get(k) || 0) + 1); }
    if (!cnt.size) return;
    const list = [...cnt.entries()].sort((a, b) => b[1] - a[1]);
    out.push({ title: `${title} (${list.length})`, rows: list.slice(0, limit).map(([k, n]) => ({
      k: nameOf(k), v: n, actTitle: 'select only these',
      act: () => setSelection(els.filter((e) => keyOf(e) === k).map((e) => ({ kind: 'element', i: e }))) }))
      .concat(list.length > limit ? [{ k: `… ${list.length - limit} more`, v: '' }] : []) });
  };
  group('Member types', (e) => MK.kind[e], (k) => MK.kinds[k].name);
  group('Element types', (e) => E.type[e], (k) => E.types[k]);
  if (G.elem_section && G.defs?.section) group('Sections', (e) => G.elem_section[e], (k) => (k >= 0 ? G.defs.section.names[k] : '(none)'));
  group('Levels', (e) => storeyText(absZ(elemCent[3 * e + UI])) || '–', (k) => k);
  if (els.some((e) => memberStiffness(e))) {
    const mods = new Map(els.map((e) => [e, stiffnessModifiers(e)]));
    group('Stiffness modifiers (EA / EI b·h³ / EI h·b³ / GJ)', (e) => {
      const m = mods.get(e);
      return !m ? 'no frame stiffness' : m.rigid ? 'rigid' : !m.mods ? 'no reference E' : m.mods.map(fmtMod).join(' / ');
    }, (k) => k);
  }
  const shown = selItems.slice(0, 200);
  out.push({ title: `Items${selItems.length > 200 ? ' (first 200)' : ''}`, rows: shown.map(({ kind, i }) => ({
    k: kind === 'element' ? E.names[i] : kind === 'node' ? G.nodes.names[i] : `${kind} ${i}`,
    v: kind === 'element' ? MK.kinds[MK.kind[i]].name : kind, link: [kind, i] })) });
  return out;
}

// definitions (sections, element classes, materials) and tables: shown without changing the selection
function defUsers(kind, i) {
  const es = G.elem_section || [], ec = G.elem_class || [], out = [];
  if (kind === 'section') { for (let e = 0; e < NE; e++) if (es[e] === i) out.push(e); }
  else if (kind === 'class') { for (let e = 0; e < NE; e++) if (ec[e] === i) out.push(e); }
  else if (kind === 'material') {
    const secs = new Set();
    (G.section_materials || []).forEach((ms, s) => { if ((ms || []).includes(i)) secs.add(s); });
    for (let e = 0; e < NE; e++) if (secs.has(es[e])) out.push(e);
  }
  return out;
}

function usedCounts(kind) {
  const n = G.defs?.[kind]?.names.length || 0, c = new Int32Array(n);
  const es = G.elem_section || [], ec = G.elem_class || [];
  if (kind === 'section') { for (let e = 0; e < NE; e++) if (es[e] >= 0 && es[e] < n) c[es[e]]++; }
  else if (kind === 'class') { for (let e = 0; e < NE; e++) if (ec[e] >= 0 && ec[e] < n) c[ec[e]]++; }
  else if (kind === 'material') {
    const bySec = usedCounts('section');
    (G.section_materials || []).forEach((ms, s) => { for (const m of new Set(ms || [])) if (m >= 0 && m < n) c[m] += bySec[s] || 0; });
  }
  return c;
}

async function inspect(kind, i) {
  if (isModelKind(kind)) { select(kind, i, true); return; }
  inspecting = { kind, i };
  $('props-title').textContent = label(kind, i);
  $('btn-clear').hidden = false;
  $('props').innerHTML = '<p class="hint">Loading…</p>';
  try {
    const sections = await backend.details(kind, i);
    if (!inspecting || inspecting.kind !== kind || inspecting.i !== i) return;
    const users = defUsers(kind, i), head = [];
    const asItems = () => users.map((e) => ({ kind: 'element', i: e }));
    head.push(actions([
      [`Select users (${users.length.toLocaleString()})`, () => { setSelection(asItems()); status(`${users.length} element(s) use ${label(kind, i)}`); }, 'Select the elements that use it'],
      ['Add to selection', () => setSelection(asItems(), 'add')],
      ['Isolate users', () => { setSelection(asItems()); isolateSelection(); }, 'Show only the elements that use it'],
    ]));
    if (kind === 'section') {
      const p = (G.section_profile || [])[i], pr = p >= 0 ? G.solid?.profiles?.[p] : null;
      const fig = document.createElement('div'); fig.className = 'secfig';
      if (pr) {
        fig.innerHTML = sectionSvg(pr, lengthUnit) + '<p class="note">Outline as drawn in the extruded view (height along the ' +
          'element\'s orientation direction). ' + (G.kind === 'opensees' ? '' : 'Reinforcement bar positions are not decoded, so bars are not drawn.') + '</p>';
      } else fig.innerHTML = '<p class="note">No outline: this section type is not drawn in the extruded view.</p>';
      head.push(fig);
    }
    renderSections(sections, false, head);
  } catch (e) { $('props').innerHTML = `<p class="error-box">${esc(e.message)}</p>`; }
}

async function showTable(name) {
  inspecting = { kind: 'table', i: name };
  $('btn-clear').hidden = false;
  $('props-title').textContent = name;
  $('props').innerHTML = '<p class="hint">Loading…</p>';
  try {
    renderSections(await backend.table(name), false);
  } catch (e) { $('props').innerHTML = `<p class="error-box">${esc(e.message)}</p>`; }
}

// ------------------------------------------------------------------ range panel
function bound(sel, inp, side) {   // range limit from a level select and a value input
  const v = sel.value;
  if (v === '') return null;
  if (v === 'z') {
    const z = parseFloat(inp.value);
    if (!Number.isFinite(z)) return null;
    const k = levelNear(z, snapTol());
    return k >= 0 ? { z: LV.levels[k].z, level: k, side } : { z, level: null, side: 0 };
  }
  const k = +v;
  return { z: LV.levels[k].z, level: k, side };
}
function snapTol() {   // typed heights this close to a level snap to it
  const L = LV.levels;
  if (L.length < 2) return LV.tol * 10;
  const h = []; for (let k = 1; k < L.length; k++) h.push(L[k].z - L[k - 1].z);
  h.sort((a, b) => a - b);
  return 0.02 * h[h.length >> 1];
}

function fillLevelSelect(sel, withNone, noneText = '(no limit)') {
  const old = sel.value;
  sel.innerHTML = (withNone ? `<option value="">${noneText}</option>` : '') +
    LV.levels.map((l, k) => `<option value="${k}">${esc(l.name)} · ${fmtNum(+l.z.toPrecision(7))}</option>`).join('') +
    (withNone ? '<option value="z">typed value</option>' : '');
  if ([...sel.options].some((o) => o.value === old)) sel.value = old;
}

function syncRangeUI() {
  for (const b of document.querySelectorAll('#range-mode button')) b.classList.toggle('on', b.dataset.rmode === range.mode);
  for (const [b, sel, inp] of [[range.lo, $('range-from'), $('range-from-z')], [range.hi, $('range-to'), $('range-to-z')]]) {
    if (!b) { sel.value = ''; inp.value = ''; }
    else if (b.level !== null && b.level !== undefined) { sel.value = String(b.level); inp.value = fmtNum(+b.z.toPrecision(7)); }
    else { sel.value = 'z'; inp.value = fmtNum(+b.z.toPrecision(7)); }
  }
  const ids = [['box-x0', 'box-x1'], ['box-y0', 'box-y1']];
  range.box.forEach(([lo, hi], j) => { $(ids[j][0]).value = lo ?? ''; $(ids[j][1]).value = hi ?? ''; });
  const pa = AN.planAxes(UI), ax = ['x', 'y', 'z'];
  $('box-x-label').textContent = ax[pa[0]]; $('box-y-label').textContent = ax[pa[1]];
}

function updateRangeNote() {
  const el = $('range-note');
  if (!G) return;
  const ax = ['x', 'y', 'z'][UI], parts = [];
  const zlo = boundZ(range.lo), zhi = boundZ(range.hi);
  if (zlo !== null || zhi !== null) {
    parts.push(`${ax} from ${zlo === null ? '−∞' : fmtNum(+zlo.toPrecision(6))} to ${zhi === null ? '+∞' : fmtNum(+zhi.toPrecision(6))}`);
  }
  if (range.box.some(([lo, hi]) => lo !== null || hi !== null)) parts.push('plan box');
  if (range.slice) parts.push(`slice ${fmtNum(+(2 * range.slice.half).toPrecision(4))} thick`);
  if (!parts.length) { el.textContent = 'No range: the whole model is shown.'; return; }
  el.textContent = (range.mode === 'clip' ? 'Clip: members are cut at ' : 'Filter: members whose centre lies in ') + parts.join(', ') +
    ((range.lo?.level ?? null) !== null || (range.hi?.level ?? null) !== null
      ? '. A limit at a level sits half the depth of its floor members beyond it, so that floor stays whole.' : '.');
}

function rangeChanged(fromUser = true) {
  if (fromUser && special) leaveSpecial(false);
  computeHS();
  applyVisibility();
  syncRangeUI();
}

function readRangeUI() {
  range.lo = bound($('range-from'), $('range-from-z'), -1);
  range.hi = bound($('range-to'), $('range-to-z'), 1);
  const num = (id) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : null; };
  range.box = [[num('box-x0'), num('box-x1')], [num('box-y0'), num('box-y1')]];
  rangeChanged();
}

function boxAroundSelection() {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const { kind, i } of selItems) for (const n of itemNodes(kind, i)) {
    for (let k = 0; k < 3; k++) { const v = P[3 * n + k] + center.getComponent(k); mn[k] = Math.min(mn[k], v); mx[k] = Math.max(mx[k], v); }
  }
  if (mn[0] > mx[0]) { status('Select something first: the box is drawn around the selection.'); return; }
  const pad = radius * 0.01, pa = AN.planAxes(UI), r = (v) => +v.toPrecision(7);
  range.box = pa.map((a) => [r(mn[a] - pad), r(mx[a] + pad)]);
  range.lo = { z: r(mn[UI] - pad), level: null, side: 0 };
  range.hi = { z: r(mx[UI] + pad), level: null, side: 0 };
  range.slice = null;
  rangeChanged();
}

function clearRange() {
  if (special) exitSpecial();
  range.lo = range.hi = range.slice = null; range.box = [[null, null], [null, null]];
  rangeChanged();
}

// ------------------------------------------------------------------ levels panel
function saveLevels() {
  LV.edited = true;
  store.set(levelKey(), LV.levels.map((l) => ({ z: l.z, name: l.name, base: !!l.base })));
}

function levelsChanged() {
  LV.levels.sort((a, b) => a.z - b.z);
  computeClearances();
  for (const b of [range.lo, range.hi]) {   // keep range limits on the same heights
    if (!b || b.level === null || b.level === undefined) continue;
    const k = levelNear(b.z);
    if (k >= 0) b.level = k; else { b.level = null; b.side = 0; }
  }
  if (special?.kind === 'plan' && !LV.levels[special.k]) exitSpecial();
  buildLevels();
  computeHS();
  applyVisibility();
  syncRangeUI();
  updateViewbar();
}

let levelEdit = false;   // Levels tab: rename / remove / add shown
function buildLevels() {
  const L = LV.levels, ax = ['x', 'y', 'z'][UI];
  refeCache = null;
  $('levels-src').textContent = LV.edited ? 'Edited in this browser (saved for this file).'
    : L.length ? `Detected from ${LV.source}${L.some((l) => l.base) ? ' and the lowest supports (base)' : ''}.` : 'No levels found.';
  $('level-editbar').hidden = !levelEdit;
  $('level-edit').checked = levelEdit;
  const tb = $('levels');
  tb.classList.toggle('editing', levelEdit);
  tb.innerHTML = `<tr><th>Level</th><th>${ax}</th><th>Storey</th>${levelEdit ? '<th></th>' : ''}</tr>`;
  for (let k = L.length - 1; k >= 0; k--) {   // top level first, as in a building
    const l = L[k], tr = document.createElement('tr');
    tr.className = inPlan() && special.k === k ? 'on' : '';
    tr.dataset.k = k;
    const tn = document.createElement('td');
    if (levelEdit) {
      const inp = document.createElement('input');
      inp.value = l.name; inp.className = 'lname'; inp.spellcheck = false;
      inp.onchange = () => { l.name = inp.value.trim() || l.name; saveLevels(); levelsChanged(); };
      tn.appendChild(inp);
    } else {
      tn.textContent = l.name; tn.className = 'lname';
      tr.title = `Plan of ${l.name}`;
      tr.onclick = () => enterPlan(k);
    }
    const tz = document.createElement('td'); tz.className = 'num'; tz.textContent = fmtNum(+l.z.toPrecision(7));
    const th = document.createElement('td'); th.className = 'num'; th.textContent = k ? fmtNum(+(l.z - L[k - 1].z).toPrecision(5)) : '';
    tr.append(tn, tz, th);
    if (levelEdit) {
      const ta = document.createElement('td'); ta.className = 'acts';
      const bx = document.createElement('button'); bx.textContent = '×'; bx.title = 'Remove this level';
      bx.onclick = () => { L.splice(k, 1); saveLevels(); levelsChanged(); };
      ta.append(bx); tr.appendChild(ta);
    }
    tb.appendChild(tr);
  }
  for (const sel of [$('range-from'), $('range-to')]) fillLevelSelect(sel, true);
  fillLevelSelect($('plan-level'), false);
  fillLevelSelect($('sbl-from'), false); fillLevelSelect($('sbl-to'), false);
  const pick = $('plan-pick');
  pick.innerHTML = '<option value="">Plans…</option>' + L.map((l, k) => [l, k]).reverse()
    .map(([l, k]) => `<option value="${k}">${esc(l.name)} · ${fmtNum(+l.z.toPrecision(6))}</option>`).join('');
  pick.disabled = !L.length;
  buildGrids();
  buildLevelStrip();
}

function addLevel() {
  const z = parseFloat($('level-z').value);
  if (!Number.isFinite(z)) { status('Type the height of the new level first.'); return; }
  if (levelNear(z) >= 0) { status('There is already a level at that height.'); return; }
  LV.levels.push({ z, name: `Z ${fmtNum(z)}`, base: false, source: 'edited' });
  $('level-z').value = '';
  saveLevels(); levelsChanged();
}

function redetectLevels() {
  store.set(levelKey(), null);
  LV.levels = LV.detected.map((l) => ({ ...l }));
  LV.edited = false;
  levelsChanged();
}

function buildGrids() {
  const box = $('grids'); box.innerHTML = '';
  const pa = AN.planAxes(UI), ax = ['x', 'y', 'z'];
  if (!GRIDS.length) { box.textContent = 'No grid lines found (vertical members do not line up).'; return; }
  for (const j of [0, 1]) {
    const gs = GRIDS.filter((g) => g.axis === j).sort((a, b) => a.v - b.v);
    if (!gs.length) continue;
    const h = document.createElement('div'); h.className = 'grp';
    h.textContent = `Grid ${j === 0 ? 'numbers' : 'letters'}: lines at constant ${ax[pa[j]]}`; box.appendChild(h);
    const row = document.createElement('div'); row.className = 'gridbtns';
    for (const g of gs) {
      const b = document.createElement('button');
      b.textContent = `${g.label} · ${fmtNum(+g.v.toPrecision(6))}`; b.title = `Elevation along grid ${g.label}, ${ax[pa[j]]} = ${fmtNum(g.v)} (${g.n} vertical members on it)`;
      b.onclick = () => gridElevation(g);
      row.appendChild(b);
    }
    box.appendChild(row);
  }
}

// ------------------------------------------------------------------ plan and elevation views
const camState = () => ({ proj, pos: camera.position.clone(), target: controls.target.clone(), zoom: camera.zoom });
function restoreCam(c) {
  if (!c) return;
  if (c.proj !== proj) setProjection(c.proj);
  camera.position.copy(c.pos); controls.target.copy(c.target); camera.zoom = c.zoom;
  camera.lookAt(c.target); camera.updateProjectionMatrix(); controls.update(); requestRender();
}

function enterSpecial() {
  if (!special) savedView = { range: structuredClone(range), slab: slabMode, mode: viewMode, cam: camState() };
}

// Undo what a plan changed (view mode, ticks, locked camera). restore: also put
// back the range, slab display and camera from before the plan / elevation.
function leaveSpecial(restore) {
  if (!special) return;
  const wasPlan = inPlan(), sv = savedView;
  special = null; savedView = null; planBB = null;
  if (sv && restore) {
    Object.assign(range, sv.range);
    if (sv.slab !== slabMode) setSlabMode(sv.slab, false);
  }
  if (wasPlan) { setMode(sv ? sv.mode : viewMode, false); buildKindLegend(); buildLayerLegend(); }
  makeControls();
  if (sv && restore) restoreCam(sv.cam);
  computeHS(); applyVisibility(); syncRangeUI(); updateViewbar();
}
const exitSpecial = () => leaveSpecial(true);

// plan turned into 3D by the mouse: the camera no longer looks (nearly) straight down
function planTilted() {
  if (!inPlan() || !controls) return false;
  const d = camera.position.clone().sub(controls.target).normalize();
  return d.dot(new V3(...upVec())) < Math.cos(THREE.MathUtils.degToRad(1));
}
function planTiltChanged() {
  const t = planTilted();
  if (t !== planWasTilted) { planWasTilted = t; updateViewbar(); }
}

function updateViewbar() {
  const vb = $('viewbar'), plan = inPlan();
  $('levelstrip').hidden = !plan;
  $('planlegend').hidden = !plan;
  if (!special) {
    vb.hidden = true; $('plan-show').open = false;
    for (const tr of $('levels').querySelectorAll('tr.on')) tr.classList.remove('on');
    placeBars();
    return;
  }
  vb.hidden = false;
  $('vb-plan').hidden = !plan; $('vb-plan-tools').hidden = !plan;
  if (plan) {
    const L = LV.levels, k = special.k, ax = ['x', 'y', 'z'][UI];
    $('plan-level').value = String(k);
    planWasTilted = planTilted();
    $('vb-title').textContent = planWasTilted ? '3D storey' : 'Plan';
    $('plan-top').hidden = !planWasTilted;
    $('planlegend').classList.toggle('tilted', planWasTilted);
    $('vb-sub').textContent = `${ax} = ${fmtNum(+L[k].z.toPrecision(7))}` +
      (k > 0 ? ` · storey ${L[k - 1].name}–${L[k].name} (${fmtNum(+(L[k].z - L[k - 1].z).toPrecision(5))})` : ' · lowest level');
    buildLevelStrip();
    for (const tr of $('levels').querySelectorAll('tr[data-k]')) tr.classList.toggle('on', +tr.dataset.k === k);
  } else {
    $('plan-show').open = false;
    $('vb-title').textContent = 'Elevation';
    $('vb-sub').textContent = special.title;
  }
  placeBars();
}

// the selection bar moves under the view bar when the two would overlap
function placeBars() {
  const vb = $('viewbar'), sb = $('selbar'), ls = $('levelstrip');
  sb.style.top = ''; ls.style.top = '';
  if (vb.hidden || sb.hidden) return;
  const a = vb.getBoundingClientRect(), b = sb.getBoundingClientRect(), top = sb.offsetParent?.getBoundingClientRect().top ?? 0;
  if (a.right + 6 <= b.left) return;
  sb.style.top = `${a.bottom - top + 4}px`;
  if (!ls.hidden) ls.style.top = `${sb.getBoundingClientRect().bottom - top + 4}px`;
}

// Plan of level k: the floor's members and the walls and columns of the storey
// below, seen straight down (walls and columns show as their footprints).
function enterPlan(k) {
  const L = LV.levels;
  if (!G || !L.length) { status('No levels: add one in the Levels tab.'); return; }
  k = Math.max(0, Math.min(L.length - 1, k));
  const first = !inPlan(), prevK = first ? null : special.k;
  if (first && special) leaveSpecial(true);   // from an elevation: back to the view before it first
  enterSpecial();
  special = { kind: 'plan', k };
  range.lo = k > 0 ? { z: L[k - 1].z, level: k - 1, side: 1 } : null;
  range.hi = { z: L[k].z, level: k, side: 1 };
  range.slice = null;
  if (first) {
    const anySolid = !!G.solid?.elems?.length;
    setMode(anySolid ? 'solid' : viewMode, false);   // also applies the plan's layer ticks
    if (slabMode === 'solid') setSlabMode('outline', false);
    buildKindLegend(); buildLayerLegend(); buildPlanShow();
    makeControls();
  }
  if (!first && prevK !== k) {   // the camera moves with the storey, keeping its angle
    const d = new V3(...upVec()).multiplyScalar(L[k].z - L[prevK].z);
    camera.position.add(d); controls.target.add(d); camera.updateProjectionMatrix(); controls.update();
  }
  computeHS(); applyVisibility(); syncRangeUI(); updateViewbar();
  if (first) { setProjection('ortho'); fitPlan(); }
  status(`Plan of ${L[k].name} (${['x', 'y', 'z'][UI]} = ${fmtNum(L[k].z)}): drag to turn the storey in 3D; ` +
    'PgUp / PgDn or the list on the right for other levels');
}

function fitPlan() {
  const bb = planBB || visibleBox(), pa = AN.planAxes(UI);
  const ext = Math.max(bb[1][pa[0]] - bb[0][pa[0]], bb[1][pa[1]] - bb[0][pa[1]]);
  const m = GRIDS.length ? PLAN_GRID_OUT * ext : 0, mid = (bb[0][UI] + bb[1][UI]) / 2;
  const lo = [0, 0, 0], hi = [0, 0, 0];
  for (const a of pa) { lo[a] = bb[0][a] - m; hi[a] = bb[1][a] + m; }
  lo[UI] = hi[UI] = mid;
  fitBox([lo, hi], viewDir('top'));
  if (proj !== 'ortho') return;
  // then into the part of the view that the bar, the level list and the legend leave free
  const w = canvas.clientWidth, h = canvas.clientHeight, cr = canvas.getBoundingClientRect();
  const edge = (id, side) => { const el = $(id); return el.hidden ? null : el.getBoundingClientRect()[side]; };
  const pad = 18;
  const t = Math.max(edge('viewbar', 'bottom') ?? cr.top, edge('selbar', 'bottom') ?? cr.top) - cr.top + pad;
  const r = (edge('levelstrip', 'left') ?? cr.right) - cr.left - pad;
  const b = (edge('planlegend', 'top') ?? cr.bottom - 24) - cr.top - pad, l = pad;
  if (r - l < 120 || b - t < 120) return;   // small window: the plain fit
  camera.updateMatrixWorld();
  const R = new V3().setFromMatrixColumn(camera.matrixWorld, 0), U = new V3().setFromMatrixColumn(camera.matrixWorld, 1);
  const c = controls.target.clone();
  let W = 0, H = 0;
  for (const x of [lo[pa[0]], hi[pa[0]]]) for (const y of [lo[pa[1]], hi[pa[1]]]) {
    const q = [0, 0, 0]; q[pa[0]] = x; q[pa[1]] = y; q[UI] = mid;
    const d = new V3(...q).sub(c);
    W = Math.max(W, 2 * Math.abs(d.dot(R))); H = Math.max(H, 2 * Math.abs(d.dot(U)));
  }
  const s = Math.min((r - l) / Math.max(W, 1e-9), (b - t) / Math.max(H, 1e-9));   // pixels per model unit
  camera.zoom = s * 2 * radius / h;   // the ortho camera is 2 * radius / zoom high
  const shift = R.multiplyScalar(-((l + r) / 2 - w / 2) / s).addScaledVector(U, ((t + b) / 2 - h / 2) / s);
  controls.target.add(shift); camera.position.add(shift);
  camera.updateProjectionMatrix(); controls.update(); requestRender();
}

// the plan that holds an item: the current one if the item lies within its storey,
// else the lowest level at or above the item's top
function planLevelFor(kind, i) {
  const L = LV.levels, zs = itemNodes(kind, i).map((n) => absZ(P[3 * n + UI]));
  if (!inPlan() || !zs.length || !L.length) return -1;
  const lo = Math.min(...zs), hi = Math.max(...zs), tol = 1e-6 * radius + 1e-9, k0 = special.k;
  if (lo >= (k0 > 0 ? L[k0 - 1].z : -Infinity) - tol && hi <= L[k0].z + tol) return k0;
  const k = L.findIndex((v) => v.z >= hi - tol);
  return k < 0 ? L.length - 1 : k;
}

// level list along the right edge of the view, top level first
function buildLevelStrip() {
  const box = $('levelstrip'), L = LV.levels;
  if (!inPlan()) return;
  box.innerHTML = '';
  for (let k = L.length - 1; k >= 0; k--) {
    const b = document.createElement('button');
    b.className = k === special.k ? 'on' : '';
    b.innerHTML = `<b>${esc(L[k].name)}</b><span>${fmtNum(+L[k].z.toPrecision(6))}</span>`;
    b.title = `Plan of ${L[k].name}`;
    b.onclick = () => enterPlan(k);
    box.appendChild(b);
  }
  box.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
}

// quick ticks for what plans leave out at first
const PLAN_SHOW = [
  ['Slab strips', (n) => /slab/i.test(n)],
  ['Rigid arms', (n) => n === 'Rigid arm'],
  ['Star rigid frames and floor masses', (n) => n === 'Rigid frame (star)' || n === 'Floor mass' || n === 'Point element'],
  ['Links and springs', (n) => /link|tie|spring|hinge/i.test(n)],
];
const PLAN_LAYERS = [['Nodes', (l) => l.key === 'nodes'], ['Supports', (l) => l.group === 'Supports'],
  ['Loads', (l) => l.group === 'Loads'], ['Diaphragm outlines', (l) => l.label === 'Diaphragm outlines']];
function buildPlanShow() {
  const box = $('plan-show-list'); box.innerHTML = '';
  if (!G || !kindPlanVisible) return;
  const add = (label, n, on, set) => {
    const lab = document.createElement('label'), cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = on;
    cb.onchange = () => { set(cb.checked); applyVisibility(); buildKindLegend(); buildLayerLegend(); };
    const sp = document.createElement('span'); sp.textContent = label;
    const c = document.createElement('span'); c.className = 'n'; c.textContent = n.toLocaleString();
    lab.append(cb, sp, c); box.appendChild(lab);
  };
  for (const [label, test] of PLAN_SHOW) {
    const ks = MK.kinds.map((k, i) => (test(k.name) ? i : -1)).filter((i) => i >= 0);
    if (!ks.length) continue;
    add(label, ks.reduce((s, i) => s + MK.kinds[i].n, 0), ks.some((i) => kindPlanVisible[i]),
      (v) => { for (const i of ks) kindPlanVisible[i] = v; });
  }
  for (const [label, test] of PLAN_LAYERS) {
    const ls = layers.filter(test);
    if (!ls.length) continue;
    add(label, ls.reduce((s, l) => s + l.n, 0), ls.some((l) => l.vis.plan), (v) => { for (const l of ls) setLayerVisible(l, v); });
  }
  const note = document.createElement('div'); note.className = 'note';
  note.textContent = 'All member types and layers: Display tab (its ticks apply to plans while a plan is shown).';
  box.appendChild(note);
}

function updatePlanLegend() {
  const box = $('planlegend');
  const n = new Int32Array(MK.kinds.length);
  for (let e = 0; e < NE; e++) if (elemShown(e)) n[MK.kind[e]]++;
  box.innerHTML = MK.kinds.map((k, i) => (n[i] ? `<span><i style="background:${esc(k.color)}"></i>${esc(k.name)}</span>` : '')).join('') +
    (GRIDS.length ? '<span class="muted">dashed: grid lines, where walls and columns line up</span>' : '');
}

// grid lines with numbered bubbles across the plan (screen space); the bubbles
// sit this fraction of the plan's size outside it
const PLAN_GRID_OUT = 0.06;
function drawPlanGrids(g, w, h) {
  if (!GRIDS.length || !planBB) return;
  const pa = AN.planAxes(UI), bb = planBB, pr = projector(), A = [0, 0, 0, 0], B = [0, 0, 0, 0];
  const z = LV.levels[special.k].z - center.getComponent(UI);
  const ext = Math.max(bb[1][pa[0]] - bb[0][pa[0]], bb[1][pa[1]] - bb[0][pa[1]]), m = PLAN_GRID_OUT * ext + 1e-9;
  const R = 9, drawn = [];
  g.save();
  g.font = 'bold 10px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (const gr of GRIDS) {
    const a = pa[gr.axis], o = pa[1 - gr.axis], v = gr.v - center.getComponent(a);
    if (v < bb[0][a] - m || v > bb[1][a] + m) continue;
    const p = [0, 0, 0], q = [0, 0, 0];
    p[a] = q[a] = v; p[UI] = q[UI] = z; p[o] = bb[0][o] - m; q[o] = bb[1][o] + m;
    pr(p[0], p[1], p[2], A); pr(q[0], q[1], q[2], B);
    if (!A[3] || !B[3]) continue;
    g.strokeStyle = 'rgba(150,165,185,0.45)'; g.lineWidth = 1; g.setLineDash([6, 4]);
    g.beginPath(); g.moveTo(A[0], A[1]); g.lineTo(B[0], B[1]); g.stroke(); g.setLineDash([]);
    for (const S of [A, B]) {
      if (S[0] < -R || S[0] > w + R || S[1] < -R || S[1] > h + R) continue;
      if (drawn.some(([x, y]) => (x - S[0]) ** 2 + (y - S[1]) ** 2 < (2 * R + 2) ** 2)) continue;
      drawn.push([S[0], S[1]]);
      g.fillStyle = '#1b2027'; g.strokeStyle = '#9aa8b8'; g.lineWidth = 1.2;
      g.beginPath(); g.arc(S[0], S[1], R, 0, Math.PI * 2); g.fill(); g.stroke();
      g.fillStyle = '#e8edf3'; g.fillText(gr.label, S[0], S[1] + 0.5);
    }
  }
  g.restore();
}

function sliceHalf() {
  const t = parseFloat($('slice-t').value);
  return (Number.isFinite(t) && t > 0 ? t : radius * 0.01) / 2;
}

// elevation looking square-on at the vertical plane through p0 (centred) along unit u
function enterElevation(p0, u, title) {
  if (inPlan()) leaveSpecial(true);   // Exit then returns to the view before the plan
  enterSpecial();
  if (savedView && slabMode !== savedView.slab) setSlabMode(savedView.slab, false);
  const m = cross3(u, upVec()), nm = Math.hypot(...m);
  for (let k = 0; k < 3; k++) m[k] /= nm;
  special = { kind: 'elev', title, m };
  range.slice = { p0, m, half: sliceHalf() };
  range.lo = range.hi = null; range.box = [[null, null], [null, null]];
  computeHS(); applyVisibility(); syncRangeUI(); updateViewbar();
  setProjection('ortho');
  fitVisible(new V3(...m));
  status(`Elevation: ${title}, slice ${fmtNum(+(2 * range.slice.half).toPrecision(4))} thick`);
}

function gridElevation(g) {
  const pa = AN.planAxes(UI), ax = ['x', 'y', 'z'];
  const a = pa[g.axis], other = pa[1 - g.axis];
  const p0 = [0, 0, 0]; p0[a] = g.v - center.getComponent(a);
  const u = [0, 0, 0]; u[other] = 1;
  enterElevation(p0, u, `grid ${g.label} (${ax[a]} = ${fmtNum(+g.v.toPrecision(7))})`);
}

// section line drawn with two clicks in a top view
function startDrawLine() {
  if (!G) return;
  if (special?.kind !== 'plan') { setProjection('ortho'); fitVisible(viewDir('top')); }
  const z = special?.kind === 'plan' ? LV.levels[special.k].z - center.getComponent(UI) : controls.target.getComponent(UI);
  drawing = { pts: [], z };
  $('viewport').classList.add('drawing');
  status('Click two points for the section line (nodes snap). Esc cancels.');
}

function stopDrawLine() {
  drawing = null;
  $('viewport').classList.remove('drawing');
  $('draw-line').setAttribute('visibility', 'hidden');
}

function planPoint(x, y) {   // point on the drawing plane under the cursor, snapped to a shown node
  projectNodes();
  let best = -1, bd = 10;
  for (let n = 0; n < NN; n++) {
    if (!nodeVis[n] || !screen[4 * n + 3]) continue;
    const d = Math.hypot(screen[4 * n] - x, screen[4 * n + 1] - y);
    if (d < bd && (!clipOn() || inRegionNode(n))) { bd = d; best = n; }
  }
  if (best >= 0) { const p = [P[3 * best], P[3 * best + 1], P[3 * best + 2]]; p[UI] = drawing.z; return p; }
  raycaster.setFromCamera(new THREE.Vector2(x / canvas.clientWidth * 2 - 1, 1 - y / canvas.clientHeight * 2), camera);
  const n = new V3(...upVec()), hit = new V3();
  if (!raycaster.ray.intersectPlane(new THREE.Plane(n, -drawing.z), hit)) return null;
  return hit.toArray();
}

function addDrawPoint(x, y) {
  const p = planPoint(x, y);
  if (!p) return;
  drawing.pts.push(p);
  if (drawing.pts.length < 2) return;
  const [a, b] = drawing.pts, pa = AN.planAxes(UI);
  const u = [0, 0, 0]; u[pa[0]] = b[pa[0]] - a[pa[0]]; u[pa[1]] = b[pa[1]] - a[pa[1]];
  const L = Math.hypot(...u);
  stopDrawLine();
  if (L < radius * 1e-4) { status('The two points coincide: no section line.'); return; }
  for (let k = 0; k < 3; k++) u[k] /= L;
  const ax = ['x', 'y', 'z'], c = (p, k) => fmtNum(+(p[k] + center.getComponent(k)).toPrecision(6));
  enterElevation(a, u, `line (${c(a, pa[0])}, ${c(a, pa[1])}) → (${c(b, pa[0])}, ${c(b, pa[1])}) in ${ax[pa[0]]}${ax[pa[1]]}`);
}

function drawRubber(x, y) {
  const ln = $('draw-line');
  if (!drawing?.pts.length) { ln.setAttribute('visibility', 'hidden'); return; }
  const A = projector()(...drawing.pts[0], [0, 0, 0, 0]);
  ln.setAttribute('x1', A[0]); ln.setAttribute('y1', A[1]);
  ln.setAttribute('x2', x); ln.setAttribute('y2', y);
  ln.setAttribute('visibility', 'visible');
}

// ------------------------------------------------------------------ select by
const SEL_BY = [['kind', 'Member type'], ['type', 'Element type'], ['class', 'Element class'], ['section', 'Section'],
  ['level', 'Level range'], ['name', 'Name pattern'], ['connected', 'Connected to the selection']];

function globRe(pat) {
  const parts = String(pat).split(/[,;\s]+/).filter(Boolean)
    .map((p) => p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.'));
  return parts.length ? new RegExp('^(?:' + parts.join('|') + ')$', 'i') : null;
}

function buildSelectBy() {
  const sel = $('sel-by'), old = sel.value || 'kind';
  sel.innerHTML = SEL_BY.filter(([k]) => (k !== 'class' && k !== 'section') || G?.defs?.[k])
    .map(([k, t]) => `<option value="${k}">${k === 'class' && G?.defs?.class ? esc(defTitle('class')) : t}</option>`).join('');
  sel.value = [...sel.options].some((o) => o.value === old) ? old : 'kind';
  buildSelectByValue();
}

function buildSelectByValue() {
  const by = $('sel-by').value, box = $('sel-by-value');
  for (const el of box.querySelectorAll('[data-by]')) el.hidden = el.dataset.by !== by;
  if (!G) return;
  if (by === 'kind') $('sbv-kind').innerHTML = MK.kinds.map((k, i) => `<option value="${i}">${esc(k.name)} (${k.n.toLocaleString()})</option>`).join('');
  if (by === 'type') {
    const cnt = G.elements.types.map(() => 0);
    for (const t of G.elements.type) cnt[t]++;
    $('sbv-type').innerHTML = G.elements.types.map((t, i) => `<option value="${i}">${esc(t)} (${cnt[i].toLocaleString()})</option>`).join('');
  }
  if (by === 'class' || by === 'section') {
    $('sbv-defs').innerHTML = (G.defs?.[by]?.names || []).slice(0, 5000).map((n) => `<option value="${esc(n)}"></option>`).join('');
    $('sbv-pattern').placeholder = by === 'class' ? 'class name, wildcards * ?' : 'section name, wildcards * ?';
  }
  if (by === 'name') $('sbv-pattern').placeholder = 'e.g. WL* or CB1?, several separated by commas';
  $('sbv-pattern').parentElement.hidden = !(by === 'class' || by === 'section' || by === 'name');
}

function selectByMatches() {
  const by = $('sel-by').value, E = G.elements, out = [];
  const shown = (e) => elemShown(e);
  if (by === 'kind') { const k = +$('sbv-kind').value; for (let e = 0; e < NE; e++) if (shown(e) && MK.kind[e] === k) out.push(e); }
  else if (by === 'type') { const t = +$('sbv-type').value; for (let e = 0; e < NE; e++) if (shown(e) && E.type[e] === t) out.push(e); }
  else if (by === 'class' || by === 'section') {
    const re = globRe($('sbv-pattern').value);
    if (!re) return null;
    const ok = new Set();
    (G.defs?.[by]?.names || []).forEach((n, i) => { if (re.test(String(n))) ok.add(i); });
    const of = by === 'class' ? (G.elem_class || []) : (G.elem_section || []);
    for (let e = 0; e < NE; e++) if (shown(e) && ok.has(of[e])) out.push(e);
  } else if (by === 'name') {
    const re = globRe($('sbv-pattern').value);
    if (!re) return null;
    for (let e = 0; e < NE; e++) if (shown(e) && re.test(String(E.names[e]))) out.push(e);
  } else if (by === 'level') {
    const L = LV.levels;
    if (!L.length) return null;
    let k1 = +$('sbl-from').value, k2 = +$('sbl-to').value;
    if (k1 > k2) [k1, k2] = [k2, k1];
    const lo = L[k1].z - levelClr[k1], hi = L[k2].z + levelClr[k2];
    for (let e = 0; e < NE; e++) {
      if (!shown(e)) continue;
      const z = absZ(elemCent[3 * e + UI]);
      if (z >= lo && z <= hi) out.push(e);
    }
  } else if (by === 'connected') {
    const mark = new Uint8Array(NN);
    for (const { kind, i } of selItems) for (const n of itemNodes(kind, i)) mark[n] = 1;
    for (let e = 0; e < NE; e++) {
      if (!shown(e) || selElem[e]) continue;
      for (let j = E.offsets[e]; j < E.offsets[e + 1]; j++) if (mark[E.conn[j]]) { out.push(e); break; }
    }
  }
  return out;
}

function runSelectBy(mode) {
  if (!G) return;
  const found = selectByMatches();
  if (found === null) { status('Give a value to select by.'); return; }
  const items = found.map((e) => ({ kind: 'element', i: e }));
  if (mode === 'within') {
    const f = new Set(found);
    setSelection(selectedElems().filter((e) => f.has(e)).map((e) => ({ kind: 'element', i: e })), 'replace');
  } else setSelection(items, mode);
  status(`${found.length.toLocaleString()} shown element(s) match; ${selItems.length.toLocaleString()} selected now`);
}

// ------------------------------------------------------------------ definitions tab and table drawer
function buildDefsTab() {
  const box = $('defs-list'); box.innerHTML = '';
  const kinds = DEF_KINDS.filter((k) => G.defs?.[k]);
  for (const k of kinds) {
    const b = document.createElement('button');
    b.innerHTML = `<span>${esc(G.defs[k].title)}</span><span class="n">${G.defs[k].names.length.toLocaleString()}</span>`;
    b.onclick = () => openDrawer(k);
    b.disabled = !G.defs[k].names.length;
    box.appendChild(b);
  }
  const C = G.constraints;
  if (C?.master.length) {
    const b = document.createElement('button');
    b.innerHTML = `<span>Constraints (diaphragms, rigid links)</span><span class="n">${C.master.length.toLocaleString()}</span>`;
    b.onclick = () => openDrawer('constraint');
    box.appendChild(b);
  }
  if (!box.children.length) box.textContent = '(no definitions in this model)';
}

let drawerKind = null, drawerSort = null;
function drawerKinds() {
  return DEF_KINDS.filter((k) => G.defs?.[k]).concat(G.constraints?.master.length ? ['constraint'] : []);
}

function drawerData(kind) {
  if (kind === 'constraint') {
    const C = G.constraints, rows = [], ax = ['x', 'y', 'z'];
    for (let i = 0; i < C.master.length; i++) {
      const g = constraintGeom(i);
      rows.push({ id: i, cells: [i + 1, C.types[C.type[i]], G.nodes.names[g.m], g.level >= 0 ? LV.levels[g.level].name : fmtNum(+absZ(P[3 * g.m + UI]).toPrecision(6)),
        g.sl.length, `${fmtNum(+g.ext[0].toPrecision(4))} × ${fmtNum(+g.ext[1].toPrecision(4))}`,
        g.arms.length ? +Math.max(...g.arms).toPrecision(5) : 0] });
    }
    return { title: 'Constraints', cols: ['#', 'Type', 'Master node', `Level (or ${ax[UI]})`, 'Slave nodes', 'Plan extent', 'Longest arm'], rows };
  }
  const D = G.defs[kind], used = usedCounts(kind);
  const usedTitle = kind === 'material' ? 'Used by (elements)' : 'Used by';
  return { title: D.title, cols: ['Name', usedTitle, ...D.cols],
    rows: D.names.map((n, i) => ({ id: i, cells: [n, used[i], ...(D.rows[i] || [])] })) };
}

function openDrawer(kind) {
  drawerKind = kind; drawerSort = null;
  $('drawer').hidden = false;
  const tabs = $('drawer-tabs'); tabs.innerHTML = '';
  for (const k of drawerKinds()) {
    const b = document.createElement('button');
    b.textContent = k === 'constraint' ? 'Constraints' : G.defs[k].title;
    b.classList.toggle('on', k === kind);
    b.onclick = () => openDrawer(k);
    tabs.appendChild(b);
  }
  renderDrawer();
  requestRender();
}

function closeDrawer() { $('drawer').hidden = true; drawerKind = null; requestRender(); }

const cellText = (v) => (Array.isArray(v) ? v.map((x) => (typeof x === 'number' ? fmtNum(x) : String(x))).join(', ')
  : typeof v === 'number' ? fmtNum(v) : String(v ?? ''));

function renderDrawer() {
  if (!drawerKind) return;
  const data = drawerData(drawerKind);
  const q = $('drawer-filter').value.trim().toLowerCase();
  let rows = data.rows;
  if (q) rows = rows.filter((r) => r.cells.some((c) => cellText(c).toLowerCase().includes(q)));
  if (drawerSort) {
    const [c, dir] = drawerSort;
    rows = rows.slice().sort((a, b) => {
      const x = a.cells[c], y = b.cells[c];
      const r = typeof x === 'number' && typeof y === 'number' ? x - y : cellText(x).localeCompare(cellText(y), undefined, { numeric: true });
      return dir * r;
    });
  }
  const LIMIT = 3000;
  $('drawer-count').textContent = `${rows.length.toLocaleString()} of ${data.rows.length.toLocaleString()} rows` + (rows.length > LIMIT ? ` (first ${LIMIT} shown)` : '');
  const t = $('drawer-table'); t.innerHTML = '';
  const thead = document.createElement('thead'), trh = document.createElement('tr');
  data.cols.forEach((c, j) => {
    const th = document.createElement('th');
    th.textContent = c + (drawerSort?.[0] === j ? (drawerSort[1] > 0 ? ' ▲' : ' ▼') : '');
    th.title = 'Sort';
    th.onclick = () => { drawerSort = drawerSort?.[0] === j ? [j, -drawerSort[1]] : [j, 1]; renderDrawer(); };
    trh.appendChild(th);
  });
  thead.appendChild(trh); t.appendChild(thead);
  const tb = document.createElement('tbody');
  for (const r of rows.slice(0, LIMIT)) {
    const tr = document.createElement('tr');
    for (const c of r.cells) {
      const td = document.createElement('td'); td.textContent = cellText(c);
      if (typeof c === 'number') td.className = 'num';
      tr.appendChild(td);
    }
    tr.onclick = () => {
      for (const x of tb.querySelectorAll('tr.on')) x.classList.remove('on');
      tr.classList.add('on');
      if (drawerKind === 'constraint') select('constraint', r.id, true); else inspect(drawerKind, r.id);
    };
    tb.appendChild(tr);
  }
  t.appendChild(tb);
}

// ------------------------------------------------------------------ model checks
function buildChecks() {
  const box = $('checks'); box.innerHTML = '';
  for (const c of CHECKS) {
    const d = document.createElement('div'); d.className = 'check' + (c.elems.length ? ' bad' : ' ok');
    d.innerHTML = `<div class="ct"><span>${esc(c.title)}</span><span class="n">${c.elems.length.toLocaleString()}</span></div>` +
      `<div class="note">${esc(c.note)}</div>`;
    if (c.elems.length) {
      const items = () => c.elems.map((e) => ({ kind: 'element', i: e }));
      d.appendChild(actions([['Select', () => setSelection(items())], ['Isolate', () => { setSelection(items()); isolateSelection(); }]]));
    }
    box.appendChild(d);
  }
}

// ------------------------------------------------------------------ member type prefixes (dialog)
function prefixRow(pre = '', kind = '') {
  const tr = document.createElement('tr');
  tr.innerHTML = '<td><input class="pp" spellcheck="false"></td><td><input class="pk" list="kind-names" spellcheck="false"></td><td><button type="button" title="Remove">×</button></td>';
  tr.querySelector('.pp').value = pre; tr.querySelector('.pk').value = kind;
  tr.querySelector('button').onclick = () => tr.remove();
  return tr;
}

function openPrefixes() {
  const tb = $('prefix-rows'); tb.innerHTML = '';
  for (const [p, k] of prefixTable()) tb.appendChild(prefixRow(p, k));
  $('kind-names').innerHTML = AN.KIND_ORDER.map((k) => `<option value="${esc(k)}"></option>`).join('');
  $('prefix-dlg').showModal();
}

function savePrefixes(table) {
  store.set('seismoview-prefixes', { v: 2, rows: table });
  if (!G) return;
  computeKinds();
  CHECKS = AN.modelChecks(G, UI, MK);
  buildKindLegend(); buildChecks(); buildSelectBy();
  applyVisibility(); applyColors();
  showSelectionProps();
}

$('prefix-add').onclick = () => $('prefix-rows').appendChild(prefixRow());
$('btn-refe').onclick = openRefE;
$('refe-add').onclick = () => { $('refe-rows').appendChild(refeRow()); refeCounts(); };
$('refe-suggest').onclick = () => { const R = suggestRefE(); R.nu = parseFloat($('refe-nu').value) || R.nu; fillRefE(R); };
$('refe-form').addEventListener('submit', (e) => {
  if (e.submitter?.value === 'clear') { store.set(refeKey(), null); refeCache = null; showSelectionProps(); return; }
  if (e.submitter?.value !== 'save') return;
  const nu = parseFloat($('refe-nu').value);
  const rows = refeReadRows().filter((r) => r.E > 0 && r.kind);
  store.set(refeKey(), { v: 1, nu: Number.isFinite(nu) && nu >= 0 && nu < 0.5 ? nu : 0.2, rows });
  refeCache = null;
  showSelectionProps();
});
$('prefix-reset').onclick = () => {
  const tb = $('prefix-rows'); tb.innerHTML = '';
  for (const [p, k] of AN.DEFAULT_PREFIXES) tb.appendChild(prefixRow(p, k));
};
$('prefix-form').addEventListener('submit', (e) => {
  if (e.submitter?.value !== 'save') return;
  const rows = [...$('prefix-rows').querySelectorAll('tr')]
    .map((tr) => [tr.querySelector('.pp').value.trim(), tr.querySelector('.pk').value.trim()]).filter(([p, k]) => p && k);
  savePrefixes(rows);
});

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
  buildLevels();
  syncRangeUI();
  buildSelectBy();
  buildDefsTab();
  buildChecks();
  if (drawerKind && !drawerKinds().includes(drawerKind)) closeDrawer(); else if (drawerKind) openDrawer(drawerKind);
}

function legendRow(box, color, name, n, checked, onchange, title = '') {
  const l = document.createElement('label');
  const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = checked; cb.onchange = () => onchange(cb.checked);
  const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = color;
  const nm = document.createElement('span'); nm.innerHTML = name;
  const c = document.createElement('span'); c.className = 'n'; c.textContent = n.toLocaleString();
  if (title) l.title = title;
  l.append(cb, sw, nm, c); box.appendChild(l);
}

function buildLegend() {
  const E = G.elements, counts = E.types.map(() => 0);
  for (const t of E.type) counts[t]++;
  const box = $('legend'); box.innerHTML = '';
  E.types.forEach((name, t) => legendRow(box, '#' + typeColors[t].getHexString(), esc(name), counts[t], typeVisible[t],
    (v) => { typeVisible[t] = v; applyVisibility(); }));
  if (!E.types.length) box.textContent = '(no elements)';
}

function buildKindLegend() {
  const box = $('kind-legend'); box.innerHTML = '';
  MK.kinds.forEach((k, i) => {
    const g = k.guessed ? ` <span class="guess">${k.guessed === k.n ? 'guessed' : `${k.guessed.toLocaleString()} guessed`}</span>` : '';
    legendRow(box, k.color, esc(k.name) + g, k.n, kindOn(i), (v) => { (inPlan() ? kindPlanVisible : kindVisible)[i] = v; applyVisibility(); buildPlanShow(); },
      k.guessed ? 'guessed: the names match no prefix, so the type comes from the geometry' : '');
  });
  if (!MK.kinds.length) box.textContent = '(no elements)';
}

function showTab(name) {
  for (const b of document.querySelectorAll('#left-tabs button')) b.classList.toggle('on', b.dataset.tab === name);
  for (const t of document.querySelectorAll('#left .tab')) t.hidden = t.id !== 'tab-' + name;
}
for (const b of document.querySelectorAll('#left-tabs button')) b.onclick = () => showTab(b.dataset.tab);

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
  for (const k of DEF_KINDS) if (G.defs?.[k]) scan(G.defs[k].names, k);
  const nameOf = ([kind, i]) => String(kind === 'node' ? G.nodes.names[i] : kind === 'element' ? G.elements.names[i] : G.defs[kind].names[i]);
  for (const r of res) r.sort((a, b) => nameOf(a).length - nameOf(b).length);
  searchHits = res.flat().slice(0, 60);
  searchActive = 0;
  box.innerHTML = searchHits.length ? '' : '<div class="none">no match</div>';
  searchHits.forEach(([kind, i], j) => {
    const d = document.createElement('div');
    const tag = kind === 'node' ? 'N' : kind === 'element' ? 'E' : kind === 'section' ? 'S' : kind === 'material' ? 'M' : 'C';
    const type = kind === 'node' ? 'node' : kind === 'element' ? G.elements.types[G.elements.type[i]] : defTitle(kind).toLowerCase();
    d.innerHTML = `<span class="k">${tag}</span><span>${esc(nameOf([kind, i]))}</span><span class="t">${esc(type)}</span>`;
    if (j === 0) d.classList.add('active');
    d.onmousedown = (ev) => { ev.preventDefault(); pickSearch(j); };
    box.appendChild(d);
  });
  box.hidden = false;
}
function pickSearch(j) {
  const h = searchHits[j]; if (!h) return;
  $('search-results').hidden = true;
  openLink(h[0], h[1]);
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
if (!LOCAL) {
  $('open-form').addEventListener('submit', (e) => {
    if (e.submitter && e.submitter.value === 'open') { e.preventDefault(); doOpen(); }
  });
  $('open-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doOpen(); } });
}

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
    status('Open failed: ' + path);
  }
  $('busy').hidden = true;
}

function showModel(geo) {
  const t0 = performance.now();
  elemByName = null; lastPick = null;
  buildScene(geo);
  clearSelection();
  buildInfo(geo);
  $('file-label').textContent = geo.path.split(/[\\/]/).pop(); $('file-label').title = geo.path;
  if (!LOCAL) $('open-path').value = geo.path;
  $('search').disabled = false;
  updateViewbar();
  status(`${geo.nodes.names.length.toLocaleString()} nodes, ${geo.elements.names.length.toLocaleString()} elements`
    + ` — drawn in ${(performance.now() - t0).toFixed(0)} ms`);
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
    status('Open failed: ' + file.name);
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

// Portable Windows app (launcher/): the launcher serves this page, may hand it a
// model to open (window.SEISMOVIEW_EXE.open), and keeps running while a page
// holds its /api/live stream open.
const EXE = window.SEISMOVIEW_EXE || null;
async function loadExeFile({ url, name }) {
  $('busy').hidden = false;
  $('busy-text').textContent = `Reading ${name}…`;
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${name}: ${(await r.text()).trim() || r.status}`);
    await loadLocalFile(new File([await r.blob()], name));
  } catch (e) {
    $('busy').hidden = true;
    $('props-title').textContent = 'Could not open file';
    $('props').innerHTML = `<p class="error-box">${esc(e.message)}</p>`;
    status('Open failed: ' + name);
  }
}

// ------------------------------------------------------------------ toolbar, panels & keys
for (const b of document.querySelectorAll('[data-view]')) b.onclick = () => setView(b.dataset.view);
for (const b of document.querySelectorAll('#proj-btns button')) b.onclick = () => setProjection(b.dataset.proj);
for (const b of document.querySelectorAll('#mode-btns button')) b.onclick = () => setMode(b.dataset.mode);
$('solid-opacity').oninput = (e) => setOpacity(+e.target.value);
$('color-by').onchange = (e) => { colorBy = e.target.value; applyColors(); };
$('up-axis').onchange = (e) => setUp(e.target.value);
$('show-nodes').onchange = (e) => { const l = layerByKey('nodes'); if (l) setLayerVisible(l, e.target.checked); };
$('sym-through').onchange = (e) => setShowThrough(e.target.checked);
$('slab-mode').onchange = (e) => setSlabMode(e.target.value);
$('label-mode').onchange = (e) => { labelMode = e.target.value; labelItems = null; requestRender(); };
$('btn-prefixes').onclick = openPrefixes;
$('btn-clear').onclick = () => { inspecting = null; clearSelection(); };
$('sb-isolate').onclick = isolateSelection;
$('sb-hide').onclick = hideSelection;
$('sb-showall').onclick = showAll;
$('sb-invert').onclick = invertSelection;
$('sb-zoom').onclick = zoomToSelection;
$('sb-back').onclick = visBack;
for (const b of document.querySelectorAll('#range-mode button')) {
  b.onclick = () => { range.mode = b.dataset.rmode; rangeChanged(false); };
}
for (const id of ['range-from', 'range-to']) $(id).onchange = () => {
  const inp = $(id + '-z'), v = $(id).value;
  if (v !== '' && v !== 'z') inp.value = fmtNum(+LV.levels[+v].z.toPrecision(7));
  if (v === '') inp.value = '';
  if (v === 'z' && inp.value === '') { inp.focus(); return; }
  readRangeUI();
};
for (const id of ['range-from-z', 'range-to-z']) $(id).onchange = () => {
  $(id.slice(0, -2)).value = $(id).value === '' ? '' : 'z';
  readRangeUI();
};
for (const id of ['box-x0', 'box-x1', 'box-y0', 'box-y1']) $(id).onchange = readRangeUI;
$('btn-box-sel').onclick = boxAroundSelection;
$('btn-range-clear').onclick = clearRange;
$('btn-add-level').onclick = addLevel;
$('btn-redetect').onclick = redetectLevels;
$('btn-draw-line').onclick = startDrawLine;
$('slice-t').onchange = () => { if (range.slice) { range.slice.half = sliceHalf(); computeHS(); applyVisibility(); } };
$('plan-level').onchange = (e) => enterPlan(+e.target.value);
$('plan-up').onclick = () => special?.kind === 'plan' && enterPlan(special.k + 1);
$('plan-down').onclick = () => special?.kind === 'plan' && enterPlan(special.k - 1);
$('vb-exit').onclick = exitSpecial;
$('plan-top').onclick = () => { setProjection('ortho'); fitPlan(); };
$('plan-pick').onchange = (e) => { if (e.target.value !== '') enterPlan(+e.target.value); e.target.value = ''; };
$('level-edit').onchange = (e) => { levelEdit = e.target.checked; buildLevels(); };
$('sel-by').onchange = buildSelectByValue;
$('sbv-pattern').addEventListener('keydown', (e) => { if (e.key === 'Enter') runSelectBy('replace'); });
for (const [id, mode] of [['sel-new', 'replace'], ['sel-add', 'add'], ['sel-remove', 'remove'], ['sel-within', 'within']]) {
  $(id).onclick = () => runSelectBy(mode);
}
$('drawer-close').onclick = closeDrawer;
$('drawer-filter').oninput = renderDrawer;
new ResizeObserver(() => { requestRender(); placeBars(); }).observe($('viewport'));

window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
  if ([...document.querySelectorAll('dialog')].some((d) => d.open)) return;
  const k = e.key;
  if (k === '/') { e.preventDefault(); $('search').focus(); return; }
  if (k === 'Escape') { if (drawing) { stopDrawLine(); status('Section line cancelled.'); } else { inspecting = null; clearSelection(); } return; }
  if (k === 'PageUp' || k === 'PageDown') {
    e.preventDefault();
    if (special?.kind === 'plan') enterPlan(special.k + (k === 'PageUp' ? 1 : -1));
    else enterPlan(LV.levels.findIndex((l) => !l.base) >= 0 ? LV.levels.findIndex((l) => !l.base) : 0);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (k === 'a' || k === 'A')) {
    e.preventDefault();
    if (!G) return;
    const items = [];
    for (let i = 0; i < NE; i++) if (elemShown(i)) items.push({ kind: 'element', i });
    setSelection(items);
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  switch (k.toLowerCase()) {
    case 'o': openDialog(); break;
    case 'f': setView('fit'); break;
    case 'e': setMode(viewMode === 'solid' ? 'lines' : 'solid'); break;
    case 'n': toggleLayer('nodes'); break;
    case 'p': toggleLayer('pointElems'); break;
    case 'i': isolateSelection(); break;
    case 'h': hideSelection(); break;
    case 'u': showAll(); break;
    case 'b': visBack(); break;
    case 'z': zoomToSelection(); break;
    case '5': setProjection(proj === 'ortho' ? 'persp' : 'ortho'); break;
    default:
  }
});

// ------------------------------------------------------------------ start
PROPS_HINT = $('props').innerHTML;
$('color-by').value = colorBy;
makeControls();
requestRender();
(async () => {
  if (LOCAL) {
    if (EXE) {
      new EventSource(EXE.live);
      if (EXE.open) await loadExeFile(EXE.open);
    }
    return;
  }
  try {
    const st = await api('/api/state');
    browsePath = st.start_dir;
    $('open-path').value = st.start_dir;
    $('open-mode').value = st.mode;
    if (OPEN_AT_START) await loadModel(OPEN_AT_START, st.mode);
    else if (st.loaded) showModel(await api('/api/geometry'));
    else openDialog();
  } catch (e) {
    status(e.message);
    $('props').innerHTML = `<p class="error-box">${esc(e.message)}</p>`;
  }
})();
