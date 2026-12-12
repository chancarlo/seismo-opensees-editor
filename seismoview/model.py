"""Format-independent model container used by the viewer.

Every reader (SeismoStruct .spf, SeismoStruct .xml, OpenSeesPy .py) produces a
``Model``.  Geometry is kept in flat lists so it can be sent to the browser
quickly; the per-item property tables are produced lazily by callbacks, so
opening a 25,000-element model does not build 25,000 property dictionaries.

Property tables are lists of sections::

    {"title": "Element", "rows": [Row, ...]}

and each row is a dict ``{"k": label, "v": value, "s": status, "n": note}``
where status is one of

* ``"ok"``   - decoded and verified (for .spf: matched against XML ground truth)
* ``"inf"``  - the raw value at a position that is inferred from the record
               layout but not yet verified against a differing XML value
* ``"raw"``  - not decoded; ``v`` is the raw bytes in hex
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable


def row(k: str, v: Any, s: str = "ok", n: str = "") -> dict:
    r = {"k": k, "v": v, "s": s}
    if n:
        r["n"] = n
    return r


def section(title: str, rows: list[dict]) -> dict:
    return {"title": title, "rows": rows}


@dataclass
class Model:
    kind: str                      # "spf" | "ssxml" | "opensees"
    path: str
    ndm: int = 3
    up: str = "z"                  # suggested vertical axis for the viewer
    info: list[dict] = field(default_factory=list)       # summary rows
    warnings: list[str] = field(default_factory=list)
    log: str = ""                  # e.g. OpenSees console output

    node_names: list[str] = field(default_factory=list)
    coords: list[float] = field(default_factory=list)    # x0,y0,z0,x1,...
    elem_names: list[str] = field(default_factory=list)
    elem_types: list[str] = field(default_factory=list)  # display label per element
    elem_nodes: list[list[int]] = field(default_factory=list)  # node indices

    # ---- what is drawn besides nodes and elements (all optional)
    # supports: (node index, fixity string such as "111000", one char per DOF)
    supports: list[tuple[int, str]] = field(default_factory=list)
    # constraints: (type label, master node index, [slave node indexes])
    constraints: list[tuple[str, int, list[int]]] = field(default_factory=list)
    # nodal loads: (node index, dof 0-5 or -1 if unknown, value, category label)
    loads: list[tuple[int, int, float, str]] = field(default_factory=list)
    # nodal masses that are not elements (OpenSees): (node index, mass)
    masses: list[tuple[int, float]] = field(default_factory=list)
    # element index -> rigid end offsets (dx1, dy1, dz1, dx2, dy2, dz2), global axes
    end_offsets: dict[int, tuple] = field(default_factory=dict)
    # element index -> released DOF flags, e.g. "100000"
    releases: dict[int, str] = field(default_factory=dict)
    release_labels: list[str] = field(default_factory=list)   # meaning of each flag
    # extruded view: element index -> (profile index, (dx, dy, dz) direction of the section height)
    solid: dict[int, tuple[int, tuple]] = field(default_factory=dict)
    # profiles: {"shape": "rect", "h": .., "b": .., "label": ..} or {"shape": "circle", "d": ..}
    # optional "cy"/"cz": centre offset along the height / width direction
    profiles: list[dict] = field(default_factory=list)
    solid_note: str = ""
    dof_labels: list[str] = field(default_factory=lambda: ["x", "y", "z", "rx", "ry", "rz"])

    # ---- definitions (Definitions tab).  defs[kind] for kind in DEF_KINDS:
    # {"title": .., "cols": [column labels], "names": [..], "rows": [[cell, ..], ..]}
    # A cell is a string, a number, or a list of numbers.
    defs: dict[str, dict] = field(default_factory=dict)
    elem_class: list[int] = field(default_factory=list)     # per element: index in defs["class"], -1 if none
    elem_section: list[int] = field(default_factory=list)   # per element: index in defs["section"], -1 if none
    section_materials: list[list[int]] = field(default_factory=list)   # per section: material indexes
    section_profile: list[int] = field(default_factory=list)  # per section: index in profiles, -1 if none

    node_detail: Callable[[int], list[dict]] | None = None
    elem_detail: Callable[[int], list[dict]] | None = None
    constraint_detail: Callable[[int], list[dict]] | None = None
    load_detail: Callable[[int], list[dict]] | None = None
    def_detail: Callable[[str, int], list[dict]] | None = None   # (kind, index) for kinds in DEF_KINDS
    extra_tables: dict[str, Callable[[], list[dict]]] = field(default_factory=dict)

    # ------------------------------------------------------------------ helpers
    def node_index(self) -> dict[str, int]:
        return {n: i for i, n in enumerate(self.node_names)}

    def geometry(self) -> dict:
        """Compact geometry payload for the browser."""
        type_labels: list[str] = []
        type_ids: dict[str, int] = {}
        etype = []
        for t in self.elem_types:
            if t not in type_ids:
                type_ids[t] = len(type_labels)
                type_labels.append(t)
            etype.append(type_ids[t])
        offsets = [0]
        conn: list[int] = []
        for ns in self.elem_nodes:
            conn.extend(ns)
            offsets.append(len(conn))

        def labels(seq):
            names: list[str] = []
            ids: dict[str, int] = {}
            out = []
            for t in seq:
                if t not in ids:
                    ids[t] = len(names)
                    names.append(t)
                out.append(ids[t])
            return out, names

        ctype, ctypes = labels(c[0] for c in self.constraints)
        coff = [0]
        cslaves: list[int] = []
        for c in self.constraints:
            cslaves.extend(c[2])
            coff.append(len(cslaves))
        lcat, lcats = labels(ld[3] for ld in self.loads)
        sol = sorted(self.solid.items())
        eo = sorted(self.end_offsets.items())
        rel = sorted(self.releases.items())
        return {
            "kind": self.kind,
            "path": self.path,
            "ndm": self.ndm,
            "up": self.up,
            "info": self.info,
            "warnings": self.warnings,
            "log": self.log[-200_000:],
            "tables": list(self.extra_tables),
            "nodes": {"names": self.node_names, "xyz": self.coords},
            "elements": {
                "names": self.elem_names,
                "type": etype,
                "types": type_labels,
                "offsets": offsets,
                "conn": conn,
            },
            "dofs": self.dof_labels,
            "supports": {"node": [s[0] for s in self.supports], "fix": [s[1] for s in self.supports]},
            "constraints": {"type": ctype, "types": ctypes, "master": [c[1] for c in self.constraints],
                            "offsets": coff, "slaves": cslaves},
            "loads": {"node": [ld[0] for ld in self.loads], "dof": [ld[1] for ld in self.loads],
                      "value": [ld[2] for ld in self.loads], "cat": lcat, "cats": lcats},
            "masses": {"node": [x[0] for x in self.masses], "value": [x[1] for x in self.masses]},
            "end_offsets": {"elems": [e for e, _ in eo], "d": [v for _, d in eo for v in d]},
            "releases": {"elems": [e for e, _ in rel], "flags": [f for _, f in rel], "labels": self.release_labels},
            "defs": self.defs,
            "elem_class": self.elem_class,
            "elem_section": self.elem_section,
            "section_materials": self.section_materials,
            "section_profile": self.section_profile,
            "solid": {"elems": [e for e, _ in sol], "prof": [p for _, (p, _) in sol],
                      "dir": [v for _, (_, d) in sol for v in d], "profiles": self.profiles,
                      "note": self.solid_note},
        }

    def details(self, kind: str, i: int) -> list[dict]:
        if kind == "node":
            if not 0 <= i < len(self.node_names):
                raise IndexError(i)
            return self.node_detail(i) if self.node_detail else []
        if kind == "element":
            if not 0 <= i < len(self.elem_names):
                raise IndexError(i)
            return self.elem_detail(i) if self.elem_detail else []
        if kind == "constraint":
            if not 0 <= i < len(self.constraints):
                raise IndexError(i)
            return self.constraint_detail(i) if self.constraint_detail else []
        if kind == "load":
            if not 0 <= i < len(self.loads):
                raise IndexError(i)
            return self.load_detail(i) if self.load_detail else []
        if kind in DEF_KINDS:
            names = self.defs.get(kind, {}).get("names", [])
            if not 0 <= i < len(names):
                raise IndexError(i)
            return self.def_detail(kind, i) if self.def_detail else []
        raise ValueError(kind)

    def dof_label(self, k: int) -> str:
        return self.dof_labels[k] if 0 <= k < len(self.dof_labels) else "unknown direction"

    def add_profile(self, prof: dict, cache: dict) -> int:
        """Index of an equal profile, adding it if new (cache: key -> index)."""
        key = tuple(sorted(prof.items()))
        if key not in cache:
            cache[key] = len(self.profiles)
            self.profiles.append(prof)
        return cache[key]


DEF_KINDS = ("section", "class", "material")


def def_table(title: str, cols: list[str]) -> dict:
    return {"title": title, "cols": cols, "names": [], "rows": []}


def bars_text(patterns) -> str:
    """Longitudinal bars as '4x20 (type 3), 2x16 (type 4)' from (type, number, size) triplets."""
    return ", ".join(f"{n}x{d} (type {t})" for t, n, d in patterns)


def vec_text(v) -> str:
    """A direction as text with 6 decimals (same output as the browser port)."""
    return ", ".join(f"{t:.6f}".rstrip("0").rstrip(".") for t in v)


def link(k: str, v, kind: str, i: int, s: str = "ok") -> dict:
    """A property row whose value selects another item when clicked."""
    return {"k": k, "v": v, "s": s, "link": [kind, i]}
