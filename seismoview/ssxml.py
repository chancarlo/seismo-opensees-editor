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

from .model import Model, link, row, section, vec_text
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
