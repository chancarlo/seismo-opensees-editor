"""Open an OpenSeesPy script: run it (model building only) in a subprocess and
turn the dumped domain into a viewer Model.  The script file is never modified."""

from __future__ import annotations

import json
import math
import os
import re
import subprocess
import sys
import tempfile

from ..model import Model, def_table, link, row, section


class OpenSeesError(Exception):
    pass


def lenient_json(text: str):
    """OpenSees' printModel JSON is occasionally invalid (nan/inf, trailing commas)."""
    try:
        return json.loads(text)
    except ValueError:
        pass
    t = re.sub(r"(?<![\w\"])-?(nan|inf|NaN|Inf|INF|NAN)(?![\w\"])", "null", text)
    t = re.sub(r",\s*([\]}])", r"\1", t)
    return json.loads(t)


def fmt_call(name: str, args: list) -> str:
    return f"{name}(" + ", ".join(repr(a) for a in args) + ")"


def run_script(path: str, mode: str = "stop", timeout: float = 300.0) -> dict:
    path = os.path.abspath(path)
    if not os.path.isfile(path):
        raise OpenSeesError(f"{path}: file not found")
    with tempfile.TemporaryDirectory(prefix="seismoview-") as tmp:
        out = os.path.join(tmp, "result.json")
        env = dict(os.environ, MPLBACKEND="Agg", PYTHONDONTWRITEBYTECODE="1")
        pkg_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        env["PYTHONPATH"] = pkg_root + os.pathsep + env.get("PYTHONPATH", "")
        cmd = [sys.executable, "-B", "-m", "seismoview.opensees._child", path, out, mode, str(timeout)]
        try:
            proc = subprocess.run(cmd, cwd=tmp, env=env, capture_output=True, text=True,
                                  errors="replace", timeout=timeout + 120, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired as e:
            raise OpenSeesError(f"the script did not finish within {timeout + 120:.0f} s and was killed") from e
        log = (proc.stdout or "") + (("\n" + proc.stderr) if proc.stderr else "")
        if not os.path.exists(out):
            raise OpenSeesError(f"the model process ended without a result (exit code {proc.returncode}).\n"
                                + log[-5000:])
        with open(out, encoding="utf-8") as fh:
            res = json.load(fh)
    res["log"] = log
    return res


def load_opensees(path: str, mode: str = "stop", timeout: float = 300.0) -> Model:
    res = run_script(path, mode, timeout)
    if res.get("status") == "error" and "model" not in res:
        raise OpenSeesError(res.get("error") or "unknown error")
    dom = res.get("model") or {}
    ndm = dom.get("ndm") or 3
    m = Model(kind="opensees", path=os.path.abspath(path), ndm=ndm, up="y" if ndm == 2 else "z")
    m.log = res.get("log", "")

    # ---- printModel JSON
    pj: dict = {}
    if dom.get("json"):
        try:
            pj = lenient_json(dom["json"]).get("StructuralAnalysisModel", {})
        except Exception as e:  # noqa: BLE001
            m.warnings.append(f"printModel JSON could not be parsed ({e}); element properties limited")
    elif dom.get("json_error"):
        m.warnings.append(f"printModel failed: {dom['json_error']}")
    props = pj.get("properties", {})
    geo = pj.get("geometry", {})
    j_nodes = {str(n.get("name")): n for n in geo.get("nodes", [])}
    j_elems = {str(e.get("name")): e for e in geo.get("elements", [])}
    j_props: dict[str, dict[str, dict]] = {}
    for group, items in props.items():
        if isinstance(items, list):
            j_props[group] = {str(x.get("name")): x for x in items if isinstance(x, dict)}

    # ---- recorded calls
    calls = res.get("calls", [])
    by_tag: dict[str, dict[str, list]] = {}
    per_node: dict[str, list] = {}
    constraints: list = []
    parts: dict[str, list] = {}          # section tag -> patch/layer/fiber calls
    for c in calls:
        name, args = c[0], c[1]
        if name in ("node", "region"):
            if args:
                by_tag.setdefault(name, {})[str(args[0])] = c
        elif name in ("fix", "mass", "load", "sp"):
            if args:
                per_node.setdefault(str(args[0]), []).append(c)
        elif name in ("equalDOF", "equalDOF_Mixed", "rigidLink", "rigidDiaphragm"):
            constraints.append(c)
        elif name in ("patch", "layer", "fiber"):
            if len(c) > 2:
                parts.setdefault(str(c[2]), []).append(c)
        elif name != "model" and len(args) > 1:
            by_tag.setdefault(name, {})[str(args[1])] = c

    # ---- geometry
    tag_index: dict[str, int] = {}
    nodes = dom.get("nodes", [])
    for i, n in enumerate(nodes):
        t = str(n["tag"])
        tag_index[t] = i
        m.node_names.append(t)
        crd = list(n.get("crd") or [])[:3] + [0.0] * (3 - min(3, len(n.get("crd") or [])))
        m.coords.extend(float(x) for x in crd)
    elems = dom.get("elements", [])
    missing = 0
    for e in elems:
        t = str(e["tag"])
        m.elem_names.append(t)
        etype = e.get("type") or j_elems.get(t, {}).get("type")
        if not etype:
            call = by_tag.get("element", {}).get(t)
            etype = call[1][0] if call else "element"
        m.elem_types.append(str(etype))
        ids = []
        for nt in e.get("nodes") or []:
            j = tag_index.get(str(nt))
            if j is None:
                missing += 1
            else:
                ids.append(j)
        m.elem_nodes.append(ids)
    if missing:
        m.warnings.append(f"{missing} element node references not found")

    status = res.get("status")
    if res.get("stopped_at"):
        m.warnings.append(f"script stopped at the first analysis command ({res['stopped_at']}); "
                          "everything defined before it is shown")
    if res.get("error"):
        m.warnings.append("script did not finish: " + res["error"].strip().splitlines()[-1][:300])
    skipped = res.get("skipped", {})
    if skipped:
        m.warnings.append("skipped commands: " + ", ".join(f"{k} x{v}" for k, v in sorted(skipped.items())))

    src = _overlays(m, nodes, elems, j_nodes, j_elems, j_props, by_tag, per_node, constraints, parts, calls)
    dsrc = _definitions(m, j_elems, j_props, by_tag, parts)

    m.info = [
        row("File", m.path),
        row("Format", "OpenSeesPy script (run for model building only)"),
        row("Run", f"{status}, {res.get('script_seconds', '?')} s, {res.get('ncalls', 0)} OpenSees calls"),
        row("ndm", ndm),
        row("Nodes", len(m.node_names)),
        row("Elements", len(m.elem_names)),
        row("Supported nodes", len(m.supports)),
        row("Constraints", len(m.constraints)),
        row("Nodal loads (components)", len(m.loads)),
        row("Extruded elements", len(m.solid)),
    ]

    cache: dict = {}

    def n2e():
        if "n2e" not in cache:
            d: dict[int, list[int]] = {}
            for e, ns in enumerate(m.elem_nodes):
                for j in ns:
                    d.setdefault(j, []).append(e)
            n2c: dict[str, list] = {}
            for c in constraints:
                args = c[1]
                if c[0] == "rigidDiaphragm":
                    tags = [args[1]] + list(args[2:])
                else:
                    tags = list(args[:2]) if c[0] != "rigidLink" else list(args[1:3])
                for t in tags:
                    n2c.setdefault(str(t), []).append(c)
            cache["n2e"], cache["n2c"] = d, n2c
        return cache["n2e"], cache["n2c"]

    def ref_sections(obj: dict) -> list[dict]:
        """Definitions referenced from an element's JSON (transformation, sections, materials)."""
        out = []
        refs = []
        for k, v in obj.items():
            kl = k.lower()
            if "transf" in kl:
                refs.append(("geomTransf", "crdTransformations", v))
            elif "section" in kl:
                refs.append(("section", "sections", v))
            elif "material" in kl:
                refs.append(("uniaxialMaterial", "uniaxialMaterials", v))
                refs.append(("nDMaterial", "nDMaterials", v))
        seen = set()
        for cmd, group, v in refs:
            for tag in (v if isinstance(v, list) else [v]):
                key = (cmd, str(tag))
                if key in seen:
                    continue
                seen.add(key)
                rows = []
                call = by_tag.get(cmd, {}).get(str(tag))
                if call:
                    rows.append(row("defined by", fmt_call(call[0], call[1])))
                jo = j_props.get(group, {}).get(str(tag))
                if jo:
                    rows += [row(kk, vv) for kk, vv in jo.items()]
                if rows:
                    out.append(section(f"{cmd} {tag}", rows))
        return out

    def node_detail(i: int):
        t = m.node_names[i]
        n = nodes[i]
        jn = j_nodes.get(t, {})
        rows = [row("tag", t), row("coordinates", n.get("crd"))]
        if "ndf" in jn:
            rows.append(row("ndf", jn["ndf"]))
        if n.get("mass") and any(n["mass"]):
            rows.append(row("mass", n["mass"]))
        if n.get("fixed"):
            rows.append(row("fixed DOFs (1 = fixed)", n["fixed"]))
        rows += [row(k, v) for k, v in jn.items() if k not in ("name", "crd", "ndf", "mass")]
        out = [section("Node", rows)]
        defs = []
        if t in by_tag.get("node", {}):
            c = by_tag["node"][t]
            defs.append(row("node", fmt_call(c[0], c[1])))
        for c in per_node.get(t, []):
            label = c[0] + (f" (pattern {c[2]})" if len(c) > 2 and c[2] is not None else "")
            defs.append(row(label, fmt_call(c[0], c[1])))
        if defs:
            out.append(section("Definition (recorded calls)", defs))
        ne, n2c = n2e()
        els = ne.get(i, [])
        out.append(section(f"Connected elements ({len(els)})",
                           [row(m.elem_names[e], m.elem_types[e]) for e in els[:200]]))
        cons = n2c.get(t, [])
        if cons:
            out.append(section(f"Constraints ({len(cons)})", [
                dict(row(c[0], fmt_call(c[0], c[1])), **({"link": ["constraint", src["cons"][id(c)]]}
                                                          if id(c) in src["cons"] else {})) for c in cons[:200]]))
        lds = [k for k, ld in enumerate(m.loads) if ld[0] == i][:200]
        if lds:
            out.append(section(f"Loads ({len(lds)})", [link(m.loads[k][3], f"{m.dof_label(m.loads[k][1])} = "
                                                            f"{m.loads[k][2]:g}", "load", k) for k in lds]))
        return out

    def elem_detail(i: int):
        t = m.elem_names[i]
        e = elems[i]
        rows = [row("tag", t), row("type", m.elem_types[i]), row("nodes", e.get("nodes"))]
        je = j_elems.get(t, {})
        rows += [row(k, v) for k, v in je.items() if k not in ("name", "type", "nodes")]
        out = [section("Element", rows)]
        dl = _def_links(m, i)
        if dl:
            out.append(dl)
        call = by_tag.get("element", {}).get(t)
        if call:
            out.append(section("Definition (recorded call)", [row("element", fmt_call(call[0], call[1]))]))
        # referenced definitions: from JSON keys, plus a geomTransf tag found in the call
        out += ref_sections(je)
        if call and not any(s["title"].startswith("geomTransf") for s in out):
            gt = by_tag.get("geomTransf", {})
            if "-transf" in call[1]:
                k = call[1].index("-transf")
                tag = call[1][k + 1] if k + 1 < len(call[1]) else None
                if tag is not None and str(tag) in gt:
                    out.append(section(f"geomTransf {tag}", [row("defined by", fmt_call("geomTransf", gt[str(tag)][1]))]))
        if not je:
            out.append(section("Note", [row("printModel JSON", "no entry for this element", "raw")]))
        if i in m.solid:
            p_, d_ = m.solid[i]
            pr = m.profiles[p_]
            rows = [row("derived from", pr["label"])]
            rows += [row(k, v) for k, v in pr.items() if k not in ("label",)]
            rows.append(row("local y (height) direction", [round(t, 6) for t in d_]))
            out.append(section("Extruded view", rows))
        if i in m.end_offsets:
            out.append(section("Joint offsets (geomTransf -jntOffset)", [row("dI, dJ", list(m.end_offsets[i]))]))
        return out

    def constraint_detail(k: int):
        c = src["cons_calls"][k]
        _label, mi, si = m.constraints[k]
        return [section("Constraint", [row("defined by", fmt_call(c[0], c[1])),
                                       link("retained (master) node", m.node_names[mi], "node", mi)]),
                section(f"Constrained nodes ({len(si)})", [link(f"node {j + 1}", m.node_names[n], "node", n)
                                                           for j, n in enumerate(si[:2000])])]

    def load_detail(k: int):
        c = src["load_calls"][k]
        n, dof, val, cat = m.loads[k]
        rows = [row("category", cat), link("node", m.node_names[n], "node", n),
                row("DOF", m.dof_label(dof)), row("value", val)]
        if c is not None:
            rows.append(row("defined by", fmt_call(c[0], c[1])))
            pat = c[2] if len(c) > 2 else None
            pc = by_tag.get("pattern", {}).get(str(pat)) if pat is not None else None
            if pc:
                rows.append(row("pattern", fmt_call(pc[0], pc[1])))
        return [section("Load", rows)]

    m.constraint_detail = constraint_detail
    m.load_detail = load_detail

    def defs_table(cmds):
        def make():
            out = []
            for cmd in cmds:
                items = by_tag.get(cmd, {})
                if items:
                    out.append(section(f"{cmd} ({len(items)})",
                                       [row(str(tag), fmt_call(c[0], c[1])) for tag, c in list(items.items())[:5000]]))
            return out or [section("None", [])]
        return make

    def run_table():
        rows = [row("status", res.get("status")), row("mode", mode),
                row("stopped at", res.get("stopped_at") or "-"),
                row("script time (s)", res.get("script_seconds")),
                row("OpenSees calls", res.get("ncalls"))]
        rows += [row(f"skipped {k}", v) for k, v in sorted(skipped.items())]
        if res.get("error"):
            rows.append(row("error", res["error"], "raw"))
        return [section("Script run", rows), section("Console output (last 20,000 chars)",
                                                       [row("log", m.log[-20000:] or "(empty)")])]

    def def_detail(kind: str, k: int):
        cmd, tag, group = dsrc[kind][k]
        rows = []
        call = by_tag.get(cmd, {}).get(tag)
        if call:
            rows.append(row("defined by", fmt_call(call[0], call[1])))
        jo = j_props.get(group, {}).get(tag)
        if jo:
            rows += [row(kk, vv) for kk, vv in jo.items() if kk not in ("name", "fibers")]
            if jo.get("fibers"):
                rows.append(row("fibres (printModel)", len(jo["fibers"])))
        out = [section(f"{cmd} {tag}", rows)]
        if kind == "section":
            pc = parts.get(tag, [])
            if pc:
                prow = []
                for c in pc[:500]:
                    r = row(c[0], fmt_call(c[0], c[1]))
                    mj = dsrc["part_mat"].get((tag, id(c)))
                    if mj is not None:
                        r["link"] = ["material", mj]
                    prow.append(r)
                out.append(section(f"Patch, layer and fibre calls ({len(pc)})", prow))
            pj = m.section_profile[k]
            if pj >= 0:
                pr = m.profiles[pj]
                out.append(section("Extruded view", [row("derived from", pr["label"])]
                                   + [row(kk, vv) for kk, vv in pr.items() if kk != "label"]))
        if kind == "material":
            secs = [j for j, ms in enumerate(m.section_materials) if k in ms]
            out.append(section(f"Used by sections ({len(secs)})",
                               [link(m.defs["section"]["names"][j], m.defs["section"]["rows"][j][0], "section", j)
                                for j in secs[:500]]))
        out.append(_users(m, kind, k))
        return out

    m.def_detail = def_detail
    m.node_detail = node_detail
    m.elem_detail = elem_detail
    m.extra_tables = {
        "Script run": run_table,
        "Materials and sections": defs_table(["uniaxialMaterial", "nDMaterial", "section", "beamIntegration"]),
        "Transformations": defs_table(["geomTransf"]),
        "Constraints": lambda: [section(f"Constraints ({len(constraints)})",
                                        [row(c[0], fmt_call(c[0], c[1])) for c in constraints[:5000]])],
    }
    return m


# ---------------------------------------------------------------- definitions
def _definitions(m, j_elems, j_props, by_tag, parts) -> dict:
    """Sections, materials and transformations (geomTransf) for the Definitions tab.

    Returns, per kind, the (command, tag, printModel group) of each row, and
    the material index of each patch/layer/fiber call."""
    src: dict = {"section": [], "class": [], "material": [], "part_mat": {}}
    mats = def_table("Materials", ["Command", "Type", "Definition"])
    mat_index: dict[str, int] = {}
    for cmd, group in (("uniaxialMaterial", "uniaxialMaterials"), ("nDMaterial", "nDMaterials")):
        tags = list(by_tag.get(cmd, {}))
        tags += [t for t in j_props.get(group, {}) if t not in by_tag.get(cmd, {})]
        for tag in tags:
            call = by_tag.get(cmd, {}).get(tag)
            jo = j_props.get(group, {}).get(tag, {})
            mat_index.setdefault(tag, len(mats["names"]))
            mats["names"].append(tag)
            mats["rows"].append([cmd, str(call[1][0]) if call and call[1] else str(jo.get("type", "")),
                                 fmt_call(call[0], call[1]) if call else ""])
            src["material"].append((cmd, tag, group))
    secs = def_table("Sections", ["Type", "Patch/layer/fibre calls", "Definition"])
    sec_index: dict[str, int] = {}
    sec_json = j_props.get("sections", {})
    prof_cache = {tuple(sorted(pr.items())): j for j, pr in enumerate(m.profiles)}
    tags = list(by_tag.get("section", {})) + [t for t in sec_json if t not in by_tag.get("section", {})]
    for tag in tags:
        call = by_tag.get("section", {}).get(tag)
        jo = sec_json.get(tag, {})
        sec_index[tag] = len(secs["names"])
        secs["names"].append(tag)
        secs["rows"].append([str(call[1][0]) if call and call[1] else str(jo.get("type", "")),
                             len(parts.get(tag, [])), fmt_call(call[0], call[1]) if call else ""])
        used = []
        for c in parts.get(tag, []):
            a = c[1]
            mt = a[3] if c[0] == "fiber" and len(a) > 3 else a[1] if len(a) > 1 else None
            if mt is not None and str(mt) in mat_index:
                mj = mat_index[str(mt)]
                src["part_mat"][(tag, id(c))] = mj
                if mj not in used:
                    used.append(mj)
        m.section_materials.append(used)
        prof = _section_profile(tag, parts, jo or None, m.ndm)
        m.section_profile.append(m.add_profile(prof, prof_cache) if prof else -1)
        src["section"].append(("section", tag, "sections"))
    trs = def_table("Transformations (geomTransf)", ["Type", "Definition"])
    tr_index: dict[str, int] = {}
    tj = j_props.get("crdTransformations", {})
    tags = list(by_tag.get("geomTransf", {})) + [t for t in tj if t not in by_tag.get("geomTransf", {})]
    for tag in tags:
        call = by_tag.get("geomTransf", {}).get(tag)
        tr_index[tag] = len(trs["names"])
        trs["names"].append(tag)
        trs["rows"].append([str(call[1][0]) if call and call[1] else str(tj.get(tag, {}).get("type", "")),
                            fmt_call(call[0], call[1]) if call else ""])
        src["class"].append(("geomTransf", tag, "crdTransformations"))
    m.defs = {"section": secs, "class": trs, "material": mats}
    m.elem_class, m.elem_section = [], []
    for t in m.elem_names:
        je = j_elems.get(t, {})
        tr = je.get("crdTransformation")
        m.elem_class.append(tr_index.get(str(tr), -1) if tr is not None else -1)
        ss = je.get("sections")
        m.elem_section.append(sec_index.get(str(ss[0]), -1) if isinstance(ss, list) and ss else -1)
    return src


# ---------------------------------------------------------------- overlays
def _dof_labels(ndm: int, ndf: int) -> list[str]:
    table = {(3, 6): ["x", "y", "z", "rx", "ry", "rz"], (3, 3): ["x", "y", "z"],
             (2, 3): ["x", "y", "rz"], (2, 2): ["x", "y"], (1, 1): ["x"]}
    return table.get((ndm, ndf), [f"dof {k + 1}" for k in range(ndf)])


def _num(v):
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _cross(a, b):
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]


def _unit(a):
    n = math.sqrt(sum(t * t for t in a))
    return [t / n for t in a] if n > 1e-12 else None


def _section_profile(tag: str, parts: dict, j_sec: dict | None, ndm: int):
    """Outline of a section in local (y, z): from recorded patches, else from
    printModel fibres, else an equivalent rectangle from A and I."""
    calls = parts.get(tag, [])
    patches = [c[1] for c in calls if c[0] == "patch" and c[1]]
    circ = [a for a in patches if str(a[0]) == "circ" and len(a) >= 8]
    if patches and len(circ) == len(patches):
        cy, cz = {a[4] for a in circ}, {a[5] for a in circ}
        if len(cy) == 1 and len(cz) == 1:
            r = max(float(a[7]) for a in circ)
            return {"shape": "circle", "d": 2 * r, "cy": float(next(iter(cy))), "cz": float(next(iter(cz))),
                    "label": f"section {tag}: circular patches"}
    ys, zs = [], []
    for a in patches:
        kind = str(a[0])
        if kind in ("rect", "quad", "quadr", "rectangular", "quadrilateral"):
            pts = [x for x in a[4:] if _num(x) is not None]
            ys += pts[0::2]
            zs += pts[1::2]
        elif kind == "circ" and len(a) >= 8:
            ys += [a[4] - a[7], a[4] + a[7]]
            zs += [a[5] - a[7], a[5] + a[7]]
    if ys and zs:
        y0, y1, z0, z1 = min(ys), max(ys), min(zs), max(zs)
        if y1 > y0 and z1 > z0:
            return {"shape": "rect", "h": y1 - y0, "b": z1 - z0, "cy": (y0 + y1) / 2, "cz": (z0 + z1) / 2,
                    "label": f"section {tag}: extent of its patches"}
    if j_sec:
        fib = j_sec.get("fibers") or []
        if fib:
            ys, zs, area = [], [], 0.0
            for fb in fib:
                c, a = fb.get("coord") or [], _num(fb.get("area")) or 0.0
                half = math.sqrt(max(a, 0.0)) / 2
                area += a
                if c:
                    ys += [c[0] - half, c[0] + half]
                    if len(c) > 1:
                        zs += [c[1] - half, c[1] + half]
            if ys:
                h = max(ys) - min(ys)
                if zs:
                    b = max(zs) - min(zs)
                    cz = (max(zs) + min(zs)) / 2
                else:
                    b, cz = (area / h if h > 0 else 0.0), 0.0
                if h > 0 and b > 0:
                    return {"shape": "rect", "h": h, "b": b, "cy": (max(ys) + min(ys)) / 2, "cz": cz,
                            "label": f"section {tag}: extent of its fibres"}
        prof = _equivalent_rect(j_sec, ndm)
        if prof:
            prof["label"] = f"section {tag}: " + prof["label"]
            return prof
    return None


def _equivalent_rect(obj: dict, ndm: int):
    a, iz, iy = _num(obj.get("A")), _num(obj.get("Iz")), _num(obj.get("Iy"))
    if not a or a <= 0 or not iz or iz <= 0:
        return None
    h = math.sqrt(12 * iz / a)
    if ndm == 3 and iy and iy > 0:
        b = math.sqrt(12 * iy / a)
        lab = "equivalent rectangle from A, Iz, Iy"
    else:
        b = a / h
        lab = "equivalent rectangle from A and Iz"
    return {"shape": "rect", "h": h, "b": b, "label": lab}


def _overlays(m, nodes, elems, j_nodes, j_elems, j_props, by_tag, per_node, constraints, parts, calls):
    ndm = m.ndm
    tag_index = {t: i for i, t in enumerate(m.node_names)}
    ndfs = [j_nodes.get(t, {}).get("ndf") for t in m.node_names]
    ndfs = [x for x in ndfs if isinstance(x, int)]
    ndf = max(set(ndfs), key=ndfs.count) if ndfs else (6 if ndm == 3 else 3)
    m.dof_labels = _dof_labels(ndm, ndf)
    src: dict = {"cons": {}, "cons_calls": [], "load_calls": []}

    for i, n in enumerate(nodes):
        fx = n.get("fixed") or []
        if fx:
            nd = max(ndf, max(fx))
            m.supports.append((i, "".join("1" if k + 1 in fx else "0" for k in range(nd))))
        ms = [x for x in (n.get("mass") or []) if isinstance(x, (int, float))]
        if any(ms):
            m.masses.append((i, max(abs(x) for x in ms[:min(len(ms), ndm)]) or max(abs(x) for x in ms)))

    for c in constraints:
        name, a = c[0], c[1]
        try:
            if name in ("equalDOF", "equalDOF_Mixed"):
                r, cs, label = a[0], [a[1]], name
            elif name == "rigidLink":
                r, cs, label = a[1], [a[2]], f"rigidLink {a[0]}"
            else:
                r, cs, label = a[1], list(a[2:]), "rigidDiaphragm"
        except IndexError:
            continue
        mi = tag_index.get(str(r))
        si = [tag_index[str(t)] for t in cs if str(t) in tag_index]
        if mi is None or not si:
            continue
        src["cons"][id(c)] = len(m.constraints)
        src["cons_calls"].append(c)
        m.constraints.append((label, mi, si))

    pat_type = {tag: str(c[1][0]) for tag, c in by_tag.get("pattern", {}).items() if c[1]}
    for c in calls:
        if c[0] not in ("load", "sp") or not c[1]:
            continue
        ni = tag_index.get(str(c[1][0]))
        if ni is None:
            continue
        pat = c[2] if len(c) > 2 else None
        where = f"pattern {pat} ({pat_type.get(str(pat), '?')})" if pat is not None else "no pattern"
        if c[0] == "load":
            vals = [x for x in c[1][1:] if _num(x) is not None]
            for k, v in enumerate(vals):
                if v:
                    m.loads.append((ni, k if k < len(m.dof_labels) else -1, float(v), f"load, {where}"))
                    src["load_calls"].append(c)
        elif len(c[1]) >= 3 and _num(c[1][2]) is not None and isinstance(c[1][1], int):
            k = c[1][1] - 1
            m.loads.append((ni, k if 0 <= k < len(m.dof_labels) else -1, float(c[1][2]),
                            f"imposed displacement (sp), {where}"))
            src["load_calls"].append(c)
    for tag, c in by_tag.get("pattern", {}).items():
        a = c[1]
        if a and str(a[0]) == "UniformExcitation" and len(a) > 2 and isinstance(a[2], int):
            fact = 1.0
            if "-fact" in a and a.index("-fact") + 1 < len(a) and _num(a[a.index("-fact") + 1]) is not None:
                fact = float(a[a.index("-fact") + 1])
            for ni, _fx in m.supports:
                m.loads.append((ni, a[2] - 1 if 0 < a[2] <= len(m.dof_labels) else -1, fact,
                                f"UniformExcitation pattern {tag} (ground acceleration)"))
                src["load_calls"].append(c)

    # releases, joint offsets and extruded shapes of beam-column elements
    m.release_labels = ["Mz at I", "Mz at J", "My at I", "My at J"]
    transf_json = j_props.get("crdTransformations", {})
    transf_calls = by_tag.get("geomTransf", {})
    sec_json = j_props.get("sections", {})
    prof_cache: dict = {}
    sec_prof: dict = {}
    for i, e in enumerate(elems):
        if len(m.elem_nodes[i]) != 2:
            continue
        t = m.elem_names[i]
        je = j_elems.get(t, {})
        rz = je.get("releasez", je.get("release", 0)) or 0
        ry = je.get("releasey", 0) or 0
        if isinstance(rz, int) and isinstance(ry, int) and (rz or ry):
            m.releases[i] = "".join("1" if x else "0" for x in (rz & 1, rz & 2, ry & 1, ry & 2))
        tr = je.get("crdTransformation")
        call = transf_calls.get(str(tr)) if tr is not None else None
        if call and "-jntOffset" in call[1]:
            k = call[1].index("-jntOffset")
            v = [float(x) for x in call[1][k + 1:] if _num(x) is not None]
            if ndm == 3 and len(v) >= 6:
                m.end_offsets[i] = tuple(v[:6])
            elif ndm == 2 and len(v) >= 4:
                m.end_offsets[i] = (v[0], v[1], 0.0, v[2], v[3], 0.0)
        # profile
        prof = None
        secs = je.get("sections")
        if isinstance(secs, list) and secs:
            st = str(secs[0])
            if st not in sec_prof:
                sec_prof[st] = _section_profile(st, parts, sec_json.get(st), ndm)
            prof = sec_prof[st]
        elif "A" in je and "Iz" in je:
            prof = _equivalent_rect(je, ndm)
        elif "truss" in str(je.get("type", m.elem_types[i])).lower() and _num(je.get("A")):
            prof = {"shape": "circle", "d": math.sqrt(4 * je["A"] / math.pi), "label": "equivalent circle from A"}
        if not prof:
            continue
        a_, b_ = m.elem_nodes[i]
        p1, p2 = m.coords[3 * a_:3 * a_ + 3], m.coords[3 * b_:3 * b_ + 3]
        x = _unit([q - p for p, q in zip(p1, p2)])
        if x is None:
            continue
        if ndm == 2:
            y = [-x[1], x[0], 0.0]
        else:
            vec = None
            tj = transf_json.get(str(tr), {}) if tr is not None else {}
            if isinstance(tj.get("vecInLocXZPlane"), list):
                vec = tj["vecInLocXZPlane"]
            elif call and len(call[1]) >= 5:
                vec = call[1][2:5]
            if vec is None:     # trusses: any direction normal to the axis
                vec = [0.0, 0.0, 1.0] if abs(x[2]) < 0.9 else [1.0, 0.0, 0.0]
            y = _unit(_cross([float(t) for t in vec], x))
            if y is None:
                continue
        m.solid[i] = (m.add_profile(prof, prof_cache), tuple(0.0 if abs(t) < 1e-12 else t for t in y))
    m.solid_note = ("Extruded shapes from the sections (patch or fibre extent) or an equivalent rectangle from "
                    "A and I; height along local y (from geomTransf), width along local z.")
    return src


def _users(m, kind, k):
    from ..spf.reader import _users as u
    return u(m, kind, k)


def _def_links(m, i):
    from ..spf.reader import _def_links as dl
    return dl(m, i)
