// Browser port of seismoview/ssxml.py: SeismoStruct XML export reader.

import { L } from './layout.js';
import { addProfile, barsText, defLinks, defsGeo, defTable, heightDirection, newOverlay, overlayGeo, SOLID_NOTE,
  usedBySections, usersSection, vecText } from './overlay.js';

const row = (k, v, s = 'ok', n = '') => (n ? { k, v, s, n } : { k, v, s });
const section = (title, rows) => ({ title, rows });
const link = (k, v, kind, i, s = 'ok') => ({ k, v, s, link: [kind, i] });
const num = (x, k) => { const v = Number(x[k] ?? '0'); return Number.isNaN(v) ? 0 : v; };
const DIRS = Object.fromEntries(Object.entries(L.LOAD_DIRECTIONS).map(([k, v]) => [v, +k]));

function flat(e) {
  const out = {};
  const rec = (x, p) => {
    for (const c of x.children) {
      if (c.children.length) rec(c, p + c.tagName + '/');
      else out[p + c.tagName] = c.textContent || '';
    }
  };
  rec(e, '');
  return out;
}
const child = (e, tag) => (e ? Array.from(e.children).find((c) => c.tagName === tag) : undefined);

export function loadSsxml(text, name) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const err = doc.getElementsByTagName('parsererror')[0];
  if (err) throw new Error('XML parse error: ' + err.textContent.slice(0, 300));
  const root = doc.documentElement;
  if (root.tagName !== 'file' || !child(root, 'Program')) throw new Error('not a SeismoStruct XML file');
  const program = flat(child(root, 'Program'));
  const project = child(root, 'Project_Data') ? flat(child(root, 'Project_Data')) : {};
  const units = child(root, 'Units') ? flat(child(root, 'Units')) : {};
  const list = (tag) => (child(root, tag) ? Array.from(child(root, tag).children) : []);
  const nodes = list('Nodes').map(flat);
  const elements = list('Project_Elements_Element_Connectivity').map(flat);
  const classes = new Map();
  for (const grp of list('Element_Classes')) {
    const kind = grp.tagName.endsWith('_Class') ? grp.tagName.slice(0, -6) : grp.tagName;
    for (const c of grp.children) { const fl = flat(c); classes.set(fl.Element_name || c.tagName, [kind, fl]); }
  }
  const constraints = list('Constraints').map((c) => {
    const fl = flat(c);
    fl._slaves = Array.from(child(c, 'Slave_Nodes')?.children || []).map((s) => s.textContent || '');
    return fl;
  });
  const loads = list('Point_Loads').map(flat);
  const sections = list('Sections').map(flat);
  const materials = list('Materials').map(flat);

  const nodeNames = nodes.map((n) => n.Node_Name || '');
  const xyz = new Float64Array(nodes.length * 3);
  nodes.forEach((n, i) => { xyz[3 * i] = +(n.X_Coord || 0); xyz[3 * i + 1] = +(n.Y_Coord || 0); xyz[3 * i + 2] = +(n.Z_Coord || 0); });
  const idx = new Map(nodeNames.map((n, i) => [n, i]));
  const elemNames = [], elemTypes = [], elemNodes = [];
  let missing = 0;
  for (const e of elements) {
    elemNames.push(e.Project_Element_name || '');
    const cls = e.Project_Element_class || '';
    elemTypes.push(classes.has(cls) ? classes.get(cls)[0] : 'type ' + (e.Project_Element_type || '?'));
    const ns = Object.keys(e).map((k) => [k, /^Project_Element_node(\d+)$/.exec(k)]).filter(([, m]) => m)
      .sort((a, b) => +a[1][1] - +b[1][1]).map(([k]) => e[k]);
    const ids = [];
    for (const s of ns) { if (idx.has(s)) ids.push(idx.get(s)); else missing++; }
    elemNodes.push(ids);
  }
  const warnings = missing ? [`${missing} element node references do not match any node name`] : [];

  // ---- supports, constraints, loads, releases, offsets, extruded sections (as ssxml.py)
  const ov = newOverlay();
  nodes.forEach((n, i) => {
    const fx = [0, 1, 2, 3, 4, 5].map((k) => n[`Fixed_Directions/Is_Fixed_Dir_${k}`] === 'true');
    if (fx.some(Boolean)) ov.supports.push([i, fx.map((b) => (b ? '1' : '0')).join('')]);
  });
  const consSrc = [];
  constraints.forEach((c, k) => {
    const mi = idx.get(c.Master_Node ?? '');
    const si = c._slaves.filter((x) => idx.has(x)).map((x) => idx.get(x));
    if (mi === undefined || si.length !== c._slaves.length) {
      warnings.push(`constraint with master '${c.Master_Node}' names nodes that do not exist; not drawn`);
      return;
    }
    c._k = ov.constraints.length;
    ov.constraints.push([c.Constraint_Type ?? '?', mi, si]);
    consSrc.push(k);
  });
  const loadSrc = [];
  loads.forEach((l, k) => {
    const ni = idx.get(l.Node ?? '');
    if (ni === undefined) return;
    l._k = ov.loads.length;
    ov.loads.push([ni, DIRS[l.Direction ?? ''] ?? -1, num(l, 'Load_Value'), `${l.Category ?? '?'} (${l.Load_Type ?? '?'})`]);
    loadSrc.push(k);
  });
  ov.releaseLabels = [0, 1, 2, 3, 4, 5].map((k) => `Release_${k}`);
  const secs = new Map(sections.map((x) => [x.Name ?? '', x]));
  elements.forEach((e, i) => {
    if (elemNodes[i].length !== 2) return;
    const rel = [0, 1, 2, 3, 4, 5].map((k) => e[`ElementReleases/Release_${k}`] === 'true');
    if (rel.some(Boolean)) ov.releases.set(i, rel.map((b) => (b ? '1' : '0')).join(''));
    const off = ['1', '2'].flatMap((n) => ['X', 'Y', 'Z'].map((a) => num(e, `Project_Element_Offset${a}${n}`)));
    if (off.some((x) => x)) ov.endOffsets.set(i, off);
    const cls = classes.get(e.Project_Element_class ?? '');
    if (!cls || cls[0] !== 'elfrm') return;
    const sec = secs.get(cls[1].Section ?? '');
    if (!sec || !((sec.Type ?? '') in L.SECTION_SHAPES)) return;
    const hh = num(sec, 'Section_Dimensions/Dimension_ID0'), bb = num(sec, 'Section_Dimensions/Dimension_ID1');
    if (!(hh > 0 && bb > 0)) return;
    const pts = ['1', '2', '1_orient'].map((n) => ['X', 'Y', 'Z'].map((a) => num(e, `Project_Element_${a}${n}`)));
    const [hdir] = heightDirection(pts[0], pts[1], pts[2], e.Project_Element_node1_orient ?? '');
    if (!hdir) return;
    ov.solid.set(i, [addProfile(ov, { shape: 'rect', h: hh, b: bb, label: sec.Name ?? '' }), hdir]);
  });
  ov.solidNote = SOLID_NOTE(L.SECTION_SHAPES);
  const D = definitions(sections, classes, materials, elements, ov);
  const secIndex = new Map(D.defs.section.names.map((n, j) => [n, j]));
  const matIndex = new Map(D.defs.material.names.map((n, j) => [n, j]));
  const info = [
    row('File', name),
    row('Format', `SeismoStruct XML, Version ${program.Version} Release ${program.Release} Build ${program.Build} (Version_No ${program.Version_No})`),
    row('Nodes', nodeNames.length), row('Elements', elemNames.length), row('Element classes', classes.size),
    row('Constraints', constraints.length), row('Point loads', loads.length),
    row('Supported nodes', ov.supports.length), row('Sections', sections.length), row('Extruded elements', ov.solid.size),
    ...Object.entries(units).map(([k, v]) => row(k, v)),
  ];

  let maps = null;
  const getMaps = () => {
    if (maps) return maps;
    const n2e = new Map(), n2l = new Map(), n2c = new Map();
    const add = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
    elemNodes.forEach((ns, e) => ns.forEach((j) => add(n2e, j, e)));
    for (const l of loads) add(n2l, l.Node || '', l);
    for (const c of constraints) { add(n2c, c.Master_Node || '', [c, 'master']); for (const s of c._slaves) add(n2c, s, [c, 'slave']); }
    return (maps = { n2e, n2l, n2c });
  };

  function nodeDetail(i) {
    const { n2e, n2l, n2c } = getMaps();
    const nm = nodeNames[i];
    const out = [section('Node', Object.entries(nodes[i]).map(([k, v]) => row(k, v)))];
    const els = n2e.get(i) || [];
    out.push(section(`Connected elements (${els.length})`, els.slice(0, 200).map((e) => row(elemNames[e], elemTypes[e]))));
    const cons = n2c.get(nm) || [];
    if (cons.length) out.push(section(`Constraints (${cons.length})`, cons.map(([c, role]) => {
      const x = row(`${c.Constraint_Type} (${role})`, `master ${c.Master_Node}, ${c._slaves.length} slave node(s)`);
      if (c._k !== undefined) x.link = ['constraint', c._k];
      return x;
    })));
    const lds = n2l.get(nm) || [];
    if (lds.length) out.push(section(`Point loads (${lds.length})`, lds.map((l) => {
      const x = row(l.Category || '', `${l.Load_Type} ${l.Direction} = ${l.Load_Value}` + (l.Curve_Name ? `  curve ${l.Curve_Name}` : ''));
      if (l._k !== undefined) x.link = ['load', l._k];
      return x;
    })));
    return out;
  }
  function elemDetail(i) {
    const e = elements[i];
    const out = [section('Element', Object.entries(e).map(([k, v]) => row(k, v)))];
    const dl = defLinks(D, i);
    if (dl) out.push(dl);
    const cls = e.Project_Element_class || '';
    if (classes.has(cls)) {
      const [kind, fl] = classes.get(cls);
      out.push(section(`Element class ${cls} (${kind})`, Object.entries(fl).map(([k, v]) => row(k, v))));
      const sec = secs.get(fl.Section ?? '');
      if (sec !== undefined) {
        const rows = Object.entries(sec).filter(([k]) => !k.startsWith('Reinforcement_Patterns/') &&
          !k.startsWith('Transverse_Reinforcement/')).map(([k, v]) => row(k, v));
        if (ov.solid.has(i)) {
          rows.push(row('height direction (derived)', vecText(ov.solid.get(i)[1]), 'inf',
            'orientation rule derived from the samples (see NOTES.md)'));
        }
        out.push(section(`Section ${fl.Section}`, rows));
      }
    }
    return out;
  }

  function constraintDetail(k) {
    const c = constraints[consSrc[k]];
    const [, mi, si] = ov.constraints[k];
    const rows = Object.entries(c).filter(([kk]) => !kk.startsWith('_') && !kk.startsWith('Slave_Nodes/'))
      .map(([kk, v]) => (kk === 'Master_Node' ? link(kk, v, 'node', mi) : row(kk, v)));
    return [section('Constraint', rows),
      section(`Slave nodes (${si.length})`, si.slice(0, 2000).map((n, j) => link(`slave ${j + 1}`, nodeNames[n], 'node', n)))];
  }

  function loadDetail(k) {
    const l = loads[loadSrc[k]];
    return [section('Point load', Object.entries(l).filter(([kk]) => !kk.startsWith('_'))
      .map(([kk, v]) => (kk === 'Node' ? link(kk, v, 'node', ov.loads[k][0]) : row(kk, v))))];
  }
  function defDetail(kind, k) {
    const nm = D.defs[kind].names[k];
    const users = usersSection(D, kind, k);
    if (kind === 'section') {
      const x = sections[k];
      const rows = Object.entries(x).map(([kk, v]) => (kk.split('/').pop().startsWith('Material_ID') && matIndex.has(v)
        ? link(kk, v, 'material', matIndex.get(v)) : row(kk, v)));
      return [section(`Section ${nm} (${x.Type ?? '?'})`, rows), users];
    }
    if (kind === 'class') {
      const [ck, fl] = classes.get(nm);
      const rows = Object.entries(fl).map(([kk, v]) => (kk === 'Section' && secIndex.has(v) ? link(kk, v, 'section', secIndex.get(v)) : row(kk, v)));
      return [section(`Element class ${nm} (${ck})`, rows), users];
    }
    const xm = materials[k];
    return [section(`Material ${nm} (${xm.Type ?? '?'})`, Object.entries(xm).map(([kk, v]) => row(kk, v))),
      usedBySections(D, k), users];
  }

  const tables = {
    'Sections': () => [section(`Sections (${sections.length})`, sections.map((x) => row(x.Name ?? '',
      `${x.Type}  ` + Object.entries(x).filter(([k]) => k.startsWith('Section_Dimensions/')).map(([, v]) => v).join(' x '))))],
    'Project data': () => [section('Program', Object.entries(program).map(([k, v]) => row(k, v))),
      section('Project data', Object.entries(project).map(([k, v]) => row(k, v)))],
  };
  const offsets = [0], conn = [];
  for (const ns of elemNodes) { conn.push(...ns); offsets.push(conn.length); }
  const typeLabels = [], typeIds = new Map();
  const etype = elemTypes.map((t) => { if (!typeIds.has(t)) { typeIds.set(t, typeLabels.length); typeLabels.push(t); } return typeIds.get(t); });
  return {
    geo: {
      kind: 'ssxml', path: name, ndm: 3, up: 'z', info, warnings, log: '', tables: Object.keys(tables),
      nodes: { names: nodeNames, xyz }, elements: { names: elemNames, type: etype, types: typeLabels, offsets, conn },
      ...overlayGeo(ov),
      ...defsGeo(D),
    },
    details: (kind, i) => (kind in D.defs ? defDetail(kind, i)
      : { node: nodeDetail, element: elemDetail, constraint: constraintDetail, load: loadDetail }[kind](i)),
    table: (t) => tables[t](),
  };
}

// ssxml.py: _definitions
function definitions(sections, classes, materials, elements, ov) {
  const numList = (x, keys) => keys.filter((k) => k in x).map((k) => num(x, k));
  const mats = defTable('Materials', ['Type', 'MeanStrength', 'LBStrength', 'Properties']);
  const matIndex = new Map();
  for (const xm of materials) {
    if (!matIndex.has(xm.Name ?? '')) matIndex.set(xm.Name ?? '', mats.names.length);
    mats.names.push(xm.Name ?? '');
    const n = Math.trunc(num(xm, 'Number_of_Material_Properties'));
    mats.rows.push([xm.Type ?? '', num(xm, 'MeanStrength'), num(xm, 'LBStrength'),
      numList(xm, Array.from({ length: n }, (_, j) => `MaterialProperty${j}`))]);
  }
  const secs = defTable('Sections', ['Type', 'Dimension_ID0 (height)', 'Dimension_ID1 (width)', 'Dimension_ID2',
    'Longitudinal bars (number x BarDimension)', 'Stirrups (bar, spacing)', 'Materials']);
  const secIndex = new Map();
  const sectionMaterials = [], sectionProfile = [];
  const t = 'Transverse_Reinforcement/Transverse_Reinf_Pattern0/';
  for (const x of sections) {
    const nm = x.Name ?? '';
    if (!secIndex.has(nm)) secIndex.set(nm, secs.names.length);
    secs.names.push(nm);
    const dims = [0, 1, 2].map((j) => num(x, `Section_Dimensions/Dimension_ID${j}`));
    const pats = [];
    for (let j = 0; `Reinforcement_Patterns/Reinf_Pattern${j}/ReinfPatternType` in x; j++) {
      const g = `Reinforcement_Patterns/Reinf_Pattern${j}/`;
      pats.push([Math.trunc(num(x, g + 'ReinfPatternType')), Math.trunc(num(x, g + 'Number_of_Bars')), Math.trunc(num(x, g + 'BarDimension'))]);
    }
    const stir = (t + 'Trans_Bar_Spacing') in x ? [Math.trunc(num(x, t + 'Trans_Bar_Dimension')), num(x, t + 'Trans_Bar_Spacing')] : [];
    const mnames = [0, 1, 2].map((j) => x[`Sections_Materials/Material_ID${j}`] ?? '');
    secs.rows.push([x.Type ?? '', ...dims, barsText(pats), stir, mnames.filter((v) => v).join(', ')]);
    sectionMaterials.push(mnames.filter((v) => matIndex.has(v)).map((v) => matIndex.get(v)));
    let prof = -1;
    if ((x.Type ?? '') in L.SECTION_SHAPES && dims[0] > 0 && dims[1] > 0) prof = addProfile(ov, { shape: 'rect', h: dims[0], b: dims[1], label: nm });
    sectionProfile.push(prof);
  }
  const cls = defTable('Element classes', ['Kind', 'Section', 'Values']);
  const clsIndex = new Map(), clsSection = [];
  for (const [nm, [kind, fl]] of classes) {
    clsIndex.set(nm, cls.names.length);
    cls.names.push(nm);
    let sname = '', vals;
    if (kind === 'elfrm') {
      sname = fl.Section ?? '';
      vals = numList(fl, [0, 1, 2, 3, 4].map((j) => `Parameter${j}`));
      clsSection.push(secIndex.has(sname) ? secIndex.get(sname) : -1);
    } else {
      vals = numList(fl, [0, 1, 2, 3, 4, 5].map((j) => `Damping_Parameters/Damping_Parameter_${j}`)
        .concat([0, 1, 2, 3, 4, 5].map((j) => `masses/Mass_${j}`)));
      clsSection.push(-1);
    }
    cls.rows.push([kind, sname, vals]);
  }
  const elemClass = elements.map((e) => (clsIndex.has(e.Project_Element_class ?? '') ? clsIndex.get(e.Project_Element_class ?? '') : -1));
  return { defs: { section: secs, class: cls, material: mats }, elemClass,
    elemSection: elemClass.map((c) => (c >= 0 ? clsSection[c] : -1)), sectionMaterials, sectionProfile };
}
