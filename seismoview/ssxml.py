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

from .model import Model, row, section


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
                row(f"{c.get('Constraint_Type')} ({role})",
                    f"master {c.get('Master_Node')}, {len(c['_slaves'])} slave node(s)") for c, role in cons]))
        lds = n2l.get(name, [])
        if lds:
            out.append(section(f"Point loads ({len(lds)})", [
                row(ld.get("Category", ""), f"{ld.get('Load_Type')} {ld.get('Direction')} = {ld.get('Load_Value')}"
                    + (f"  curve {ld['Curve_Name']}" if ld.get("Curve_Name") else "")) for ld in lds]))
        return out

    def elem_detail(i: int):
        e = p.elements[i]
        out = [section("Element", [row(k, v) for k, v in e.items()])]
        cls = e.get("Project_Element_class", "")
        if cls in p.classes:
            kind, fl = p.classes[cls]
            out.append(section(f"Element class {cls} ({kind})", [row(k, v) for k, v in fl.items()]))
        return out

    m.node_detail = node_detail
    m.elem_detail = elem_detail
    m.extra_tables = {
        "Project data": lambda: [section("Program", [row(k, v) for k, v in p.program.items()]),
                                 section("Project data", [row(k, v) for k, v in p.project.items()])],
    }
    return m
