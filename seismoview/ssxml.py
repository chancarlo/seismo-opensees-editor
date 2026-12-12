"""Reader for SeismoStruct XML exports (.xml, or a .zip holding one .xml).

Used as ground truth for the .spf parity tests, and openable in the viewer.
Values are kept as the text written by SeismoStruct (numbers are rounded to a
few significant digits in the XML).
"""

from __future__ import annotations

import io
import re
import xml.etree.ElementTree as ET
import zipfile
from dataclasses import dataclass, field

from .model import Model, bars_text, def_table, link, row, section, vec_text
from .spf import layout as L


def flat(e: ET.Element) -> dict[str, str]:
    """Flatten an element's descendants into {"A/B": text} (leaf elements only)."""
    out: dict[str, str] = {}

    def rec(x: ET.Element, p: str):
        for c in x:
            if len(c):
                rec(c, p + c.tag + "/")
            else:
                out[p + c.tag] = c.text or ""
    rec(e, "")
    return out


@dataclass
class XmlProject:
    program: dict = field(default_factory=dict)
    project: dict = field(default_factory=dict)
    units: dict = field(default_factory=dict)
    nodes: list[dict] = field(default_factory=list)
    elements: list[dict] = field(default_factory=list)
    classes: dict[str, tuple[str, dict]] = field(default_factory=dict)   # name -> (kind, fields)
    constraints: list[dict] = field(default_factory=list)
    loads: list[dict] = field(default_factory=list)
    sections: list[dict] = field(default_factory=list)
    materials: list[dict] = field(default_factory=list)


def _open(path: str):
    with open(path, "rb") as fh:
        head = fh.read(2)
    if head == b"PK":
        with zipfile.ZipFile(path, "r") as zf:
            xmls = [n for n in zf.namelist() if n.lower().endswith(".xml")]
            if len(xmls) != 1:
                raise ValueError(f"{path}: expected one .xml entry in the zip, found {xmls}")
            return io.BytesIO(zf.read(xmls[0]))
    return open(path, "rb")


def parse(path: str) -> XmlProject:
    with _open(path) as fh:
        root = ET.parse(fh).getroot()
    if root.tag != "file" or root.find("Program") is None:
        raise ValueError(f"{path}: not a SeismoStruct XML file")
    p = XmlProject()
    p.program = flat(root.find("Program"))
    p.project = flat(root.find("Project_Data")) if root.find("Project_Data") is not None else {}
    p.units = flat(root.find("Units")) if root.find("Units") is not None else {}
    sec = root.find("Nodes")
    p.nodes = [flat(e) for e in sec] if sec is not None else []
    sec = root.find("Project_Elements_Element_Connectivity")
    p.elements = [flat(e) for e in sec] if sec is not None else []
    sec = root.find("Element_Classes")
    if sec is not None:
        for grp in sec:
            kind = grp.tag[:-6] if grp.tag.endswith("_Class") else grp.tag
            for c in grp:
                fl = flat(c)
                p.classes[fl.get("Element_name", c.tag)] = (kind, fl)
    sec = root.find("Constraints")
    if sec is not None:
        for c in sec:
            fl = flat(c)
            fl["_slaves"] = [s.text or "" for s in c.find("Slave_Nodes")] if c.find("Slave_Nodes") is not None else []
            p.constraints.append(fl)
    sec = root.find("Sections")
    p.sections = [flat(e) for e in sec] if sec is not None else []
    sec = root.find("Materials")
    p.materials = [flat(e) for e in sec] if sec is not None else []
    sec = root.find("Point_Loads")
    p.loads = [flat(e) for e in sec] if sec is not None else []
    return p


_NODE_TAG = re.compile(r"^Project_Element_node(\d+)$")


def element_node_names(e: dict) -> list[str]:
    nodes = sorted(((int(m.group(1)), v) for k, v in e.items() if (m := _NODE_TAG.match(k))))
    return [v for _, v in nodes]


def load_ssxml(path: str) -> Model:
    p = parse(path)
    m = Model(kind="ssxml", path=path, ndm=3, up="z")
    m.node_names = [n.get("Node_Name", "") for n in p.nodes]
    for n in p.nodes:
        m.coords.extend(float(n.get(k, "0")) for k in ("X_Coord", "Y_Coord", "Z_Coord"))
    idx = m.node_index()
    missing = 0
    for e in p.elements:
        m.elem_names.append(e.get("Project_Element_name", ""))
        cls = e.get("Project_Element_class", "")
        kind = p.classes.get(cls, ("type " + e.get("Project_Element_type", "?"), {}))[0]
        m.elem_types.append(kind)
        ids = []
        for s in element_node_names(e):
            if s in idx:
                ids.append(idx[s])
            else:
                missing += 1
        m.elem_nodes.append(ids)
    if missing:
        m.warnings.append(f"{missing} element node references do not match any node name")
    _overlays(p, m, idx)
    _definitions(p, m)
    prog = p.program
    m.info = [
        row("File", path),
        row("Format", f"SeismoStruct XML, Version {prog.get('Version')} Release {prog.get('Release')} "
                      f"Build {prog.get('Build')} (Version_No {prog.get('Version_No')})"),
        row("Nodes", len(m.node_names)),
        row("Elements", len(m.elem_names)),
        row("Element classes", len(p.classes)),
        row("Constraints", len(p.constraints)),
        row("Point loads", len(p.loads)),
        row("Supported nodes", len(m.supports)),
        row("Sections", len(p.sections)),
        row("Extruded elements", len(m.solid)),
    ] + [row(k, v) for k, v in p.units.items()]

    cache: dict = {}

    def maps():
        if not cache:
            n2e: dict[int, list[int]] = {}
            for e, ns in enumerate(m.elem_nodes):
                for j in ns:
                    n2e.setdefault(j, []).append(e)
            n2l: dict[str, list[dict]] = {}
            for ld in p.loads:
                n2l.setdefault(ld.get("Node", ""), []).append(ld)
            n2c: dict[str, list[tuple[dict, str]]] = {}
            for c in p.constraints:
                n2c.setdefault(c.get("Master_Node", ""), []).append((c, "master"))
                for s in c["_slaves"]:
                    n2c.setdefault(s, []).append((c, "slave"))
            cache.update(n2e=n2e, n2l=n2l, n2c=n2c)
        return cache["n2e"], cache["n2l"], cache["n2c"]

    def node_detail(i: int):
        n2e, n2l, n2c = maps()
        name = m.node_names[i]
        out = [section("Node", [row(k, v) for k, v in p.nodes[i].items()])]
        els = n2e.get(i, [])
        out.append(section(f"Connected elements ({len(els)})",
                           [row(m.elem_names[e], m.elem_types[e]) for e in els[:200]]))
        cons = n2c.get(name, [])
        if cons:
            out.append(section(f"Constraints ({len(cons)})", [
                dict(row(f"{c.get('Constraint_Type')} ({role})",
                         f"master {c.get('Master_Node')}, {len(c['_slaves'])} slave node(s)"),
                     **({"link": ["constraint", c["_k"]]} if "_k" in c else {})) for c, role in cons]))
        lds = n2l.get(name, [])
        if lds:
            out.append(section(f"Point loads ({len(lds)})", [
                dict(row(ld.get("Category", ""), f"{ld.get('Load_Type')} {ld.get('Direction')} = {ld.get('Load_Value')}"
                         + (f"  curve {ld['Curve_Name']}" if ld.get("Curve_Name") else "")),
                     **({"link": ["load", ld["_k"]]} if "_k" in ld else {})) for ld in lds]))
        return out

    def elem_detail(i: int):
        e = p.elements[i]
        out = [section("Element", [row(k, v) for k, v in e.items()])]
        dl = _def_links(m, i)
        if dl:
            out.append(dl)
        cls = e.get("Project_Element_class", "")
        if cls in p.classes:
            kind, fl = p.classes[cls]
            out.append(section(f"Element class {cls} ({kind})", [row(k, v) for k, v in fl.items()]))
            sec = secs.get(fl.get("Section", ""))
            if sec is not None:
                rows = [row(k, v) for k, v in sec.items() if not k.startswith(("Reinforcement_Patterns/",
                                                                                "Transverse_Reinforcement/"))]
                if i in m.solid:
                    rows.append(row("height direction (derived)", vec_text(m.solid[i][1]), "inf",
                                    "orientation rule derived from the samples (see NOTES.md)"))
                out.append(section(f"Section {fl.get('Section')}", rows))
        return out

    secs = {x.get("Name", ""): x for x in p.sections}

    def constraint_detail(k: int):
        c = p.constraints[m._cons_src[k]]
        _label, mi, si = m.constraints[k]
        rows = [link(kk, v, "node", mi) if kk == "Master_Node" else row(kk, v)
                for kk, v in c.items() if not kk.startswith(("_", "Slave_Nodes/"))]
        return [section("Constraint", rows),
                section(f"Slave nodes ({len(si)})", [link(f"slave {j + 1}", m.node_names[n], "node", n)
                                                     for j, n in enumerate(si[:2000])])]

    def load_detail(k: int):
        ld = p.loads[m._load_src[k]]
        return [section("Point load", [link(kk, v, "node", m.loads[k][0]) if kk == "Node" else row(kk, v)
                                       for kk, v in ld.items() if not kk.startswith("_")])]

    m.constraint_detail = constraint_detail
    m.load_detail = load_detail

    sec_index = {n: j for j, n in enumerate(m.defs["section"]["names"])}
    mat_index = {n: j for j, n in enumerate(m.defs["material"]["names"])}

    def def_detail(kind: str, k: int):
        name = m.defs[kind]["names"][k]
        users = _users(m, kind, k)
        if kind == "section":
            x = p.sections[k]
            rows = []
            for kk, v in x.items():
                mk = kk.split("/")[-1]
                if mk.startswith("Material_ID") and v in mat_index:
                    rows.append(link(kk, v, "material", mat_index[v]))
                else:
                    rows.append(row(kk, v))
            return [section(f"Section {name} ({x.get('Type', '?')})", rows), users]
        if kind == "class":
            ck, fl = p.classes[name]
            rows = [link(kk, v, "section", sec_index[v]) if kk == "Section" and v in sec_index else row(kk, v)
                    for kk, v in fl.items()]
            return [section(f"Element class {name} ({ck})", rows), users]
        xm = p.materials[k]
        secs = [j for j, ms in enumerate(m.section_materials) if k in ms]
        return [section(f"Material {name} ({xm.get('Type', '?')})", [row(kk, v) for kk, v in xm.items()]),
                section(f"Used by sections ({len(secs)})",
                        [link(m.defs["section"]["names"][j], m.defs["section"]["rows"][j][0], "section", j)
                         for j in secs[:500]]),
                users]

    m.def_detail = def_detail
    m.node_detail = node_detail
    m.elem_detail = elem_detail
    m.extra_tables = {
        "Sections": lambda: [section(f"Sections ({len(p.sections)})", [
            row(x.get("Name", ""), f"{x.get('Type')}  " + " x ".join(
                v for k, v in x.items() if k.startswith("Section_Dimensions/"))) for x in p.sections])],
        "Project data": lambda: [section("Program", [row(k, v) for k, v in p.program.items()]),
                                 section("Project data", [row(k, v) for k, v in p.project.items()])],
    }
    return m


_DIRS = {v: k for k, v in L.LOAD_DIRECTIONS.items()}


def _num_list(x: dict, keys) -> list[float]:
    return [_f(x, k) for k in keys if k in x]


def _definitions(p: XmlProject, m: Model):
    """Sections, element classes and materials for the Definitions tab (same columns as the .spf reader)."""
    mats = def_table("Materials", ["Type", "MeanStrength", "LBStrength", "Properties"])
    mat_index: dict[str, int] = {}
    for xm in p.materials:
        mat_index.setdefault(xm.get("Name", ""), len(mats["names"]))
        mats["names"].append(xm.get("Name", ""))
        n = int(_f(xm, "Number_of_Material_Properties"))
        mats["rows"].append([xm.get("Type", ""), _f(xm, "MeanStrength"), _f(xm, "LBStrength"),
                             _num_list(xm, [f"MaterialProperty{j}" for j in range(n)])])
    secs = def_table("Sections", ["Type", "Dimension_ID0 (height)", "Dimension_ID1 (width)", "Dimension_ID2",
                                  "Longitudinal bars (number x BarDimension)", "Stirrups (bar, spacing)",
                                  "Materials"])
    sec_index: dict[str, int] = {}
    prof_cache = {tuple(sorted(pr.items())): j for j, pr in enumerate(m.profiles)}
    t = "Transverse_Reinforcement/Transverse_Reinf_Pattern0/"
    for x in p.sections:
        name = x.get("Name", "")
        sec_index.setdefault(name, len(secs["names"]))
        secs["names"].append(name)
        dims = [_f(x, f"Section_Dimensions/Dimension_ID{j}") for j in range(3)]
        pats = []
        j = 0
        while f"Reinforcement_Patterns/Reinf_Pattern{j}/ReinfPatternType" in x:
            g = f"Reinforcement_Patterns/Reinf_Pattern{j}/"
            pats.append((int(_f(x, g + "ReinfPatternType")), int(_f(x, g + "Number_of_Bars")),
                         int(_f(x, g + "BarDimension"))))
            j += 1
        stir = [int(_f(x, t + "Trans_Bar_Dimension")), _f(x, t + "Trans_Bar_Spacing")] \
            if t + "Trans_Bar_Spacing" in x else []
        mnames = [x.get(f"Sections_Materials/Material_ID{j}", "") for j in range(3)]
        secs["rows"].append([x.get("Type", ""), *dims, bars_text(pats), stir, ", ".join(v for v in mnames if v)])
        m.section_materials.append([mat_index[v] for v in mnames if v in mat_index])
        prof = -1
        if x.get("Type") in L.SECTION_SHAPES and dims[0] > 0 and dims[1] > 0:
            prof = m.add_profile({"shape": "rect", "h": dims[0], "b": dims[1], "label": name}, prof_cache)
        m.section_profile.append(prof)
    classes = def_table("Element classes", ["Kind", "Section", "Values"])
    cls_index: dict[str, int] = {}
    cls_section: list[int] = []
    for name, (kind, fl) in p.classes.items():
        cls_index[name] = len(classes["names"])
        classes["names"].append(name)
        if kind == "elfrm":
            sname = fl.get("Section", "")
            vals = _num_list(fl, [f"Parameter{j}" for j in range(5)])
            cls_section.append(sec_index.get(sname, -1))
        else:
            sname = ""
            vals = _num_list(fl, [f"Damping_Parameters/Damping_Parameter_{j}" for j in range(6)]
                             + [f"masses/Mass_{j}" for j in range(6)])
            cls_section.append(-1)
        classes["rows"].append([kind, sname, vals])
    m.defs = {"section": secs, "class": classes, "material": mats}
    m.elem_class = [cls_index.get(e.get("Project_Element_class", ""), -1) for e in p.elements]
    m.elem_section = [cls_section[c] if c >= 0 else -1 for c in m.elem_class]


def _users(m: Model, kind: str, k: int) -> dict:
    from .spf.reader import _users as u
    return u(m, kind, k)


def _def_links(m: Model, i: int):
    from .spf.reader import _def_links as dl
    return dl(m, i)


def _f(x: dict, k: str) -> float:
    try:
        return float(x.get(k, "0"))
    except ValueError:
        return 0.0


def _overlays(p: XmlProject, m: Model, idx: dict):
    """Supports, constraints, loads, releases, offsets and extruded sections."""
    for i, n in enumerate(p.nodes):
        fx = [n.get(f"Fixed_Directions/Is_Fixed_Dir_{k}") == "true" for k in range(6)]
        if any(fx):
            m.supports.append((i, "".join("1" if b else "0" for b in fx)))
    m._cons_src = []
    for k, c in enumerate(p.constraints):
        mi = idx.get(c.get("Master_Node", ""))
        si = [idx[x] for x in c["_slaves"] if x in idx]
        if mi is None or len(si) != len(c["_slaves"]):
            m.warnings.append(f"constraint with master {c.get('Master_Node')!r} names nodes that do not exist; "
                              "not drawn")
            continue
        c["_k"] = len(m.constraints)
        m.constraints.append((c.get("Constraint_Type", "?"), mi, si))
        m._cons_src.append(k)
    m._load_src = []
    for k, ld in enumerate(p.loads):
        ni = idx.get(ld.get("Node", ""))
        if ni is None:
            continue
        ld["_k"] = len(m.loads)
        m.loads.append((ni, _DIRS.get(ld.get("Direction", ""), -1), _f(ld, "Load_Value"),
                        f"{ld.get('Category', '?')} ({ld.get('Load_Type', '?')})"))
        m._load_src.append(k)
    m.release_labels = [f"Release_{k}" for k in range(6)]
    secs = {x.get("Name", ""): x for x in p.sections}
    cache: dict = {}
    for i, e in enumerate(p.elements):
        if len(m.elem_nodes[i]) != 2:
            continue
        rel = [e.get(f"ElementReleases/Release_{k}") == "true" for k in range(6)]
        if any(rel):
            m.releases[i] = "".join("1" if b else "0" for b in rel)
        off = tuple(_f(e, f"Project_Element_Offset{a}{n}") for n in (1, 2) for a in "XYZ")
        if any(off):
            m.end_offsets[i] = off
        cls = p.classes.get(e.get("Project_Element_class", ""))
        if not cls or cls[0] != "elfrm":
            continue
        sec = secs.get(cls[1].get("Section", ""))
        if not sec or sec.get("Type") not in L.SECTION_SHAPES:
            continue
        hh, bb = _f(sec, "Section_Dimensions/Dimension_ID0"), _f(sec, "Section_Dimensions/Dimension_ID1")
        if not (hh > 0 and bb > 0):
            continue
        pts = [[_f(e, f"Project_Element_{a}{n}") for a in "XYZ"] for n in ("1", "2", "1_orient")]
        hdir, _ = L.height_direction(pts[0], pts[1], pts[2], e.get("Project_Element_node1_orient", ""))
        if hdir is None:
            continue
        m.solid[i] = (m.add_profile({"shape": "rect", "h": hh, "b": bb, "label": sec.get("Name", "")}, cache), hdir)
    m.solid_note = ("Extruded shapes: section height along the element's orientation direction (rule derived "
                    "from the samples), width across it. Only sections of type "
                    + ", ".join(sorted(L.SECTION_SHAPES)) + " are drawn.")
