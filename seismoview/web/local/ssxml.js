// Browser port of seismoview/ssxml.py: SeismoStruct XML export reader.

const row = (k, v, s = 'ok') => ({ k, v, s });
const section = (title, rows) => ({ title, rows });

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
  const info = [
    row('File', name),
    row('Format', `SeismoStruct XML, Version ${program.Version} Release ${program.Release} Build ${program.Build} (Version_No ${program.Version_No})`),
    row('Nodes', nodeNames.length), row('Elements', elemNames.length), row('Element classes', classes.size),
    row('Constraints', constraints.length), row('Point loads', loads.length),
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
    if (cons.length) out.push(section(`Constraints (${cons.length})`, cons.map(([c, role]) =>
      row(`${c.Constraint_Type} (${role})`, `master ${c.Master_Node}, ${c._slaves.length} slave node(s)`))));
    const lds = n2l.get(nm) || [];
    if (lds.length) out.push(section(`Point loads (${lds.length})`, lds.map((l) =>
      row(l.Category || '', `${l.Load_Type} ${l.Direction} = ${l.Load_Value}` + (l.Curve_Name ? `  curve ${l.Curve_Name}` : '')))));
    return out;
  }
  function elemDetail(i) {
    const e = elements[i];
    const out = [section('Element', Object.entries(e).map(([k, v]) => row(k, v)))];
    const cls = e.Project_Element_class || '';
    if (classes.has(cls)) {
      const [kind, fl] = classes.get(cls);
      out.push(section(`Element class ${cls} (${kind})`, Object.entries(fl).map(([k, v]) => row(k, v))));
    }
    return out;
  }
  const tables = {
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
    },
    details: (kind, i) => (kind === 'node' ? nodeDetail(i) : elemDetail(i)),
    table: (t) => tables[t](),
  };
}
