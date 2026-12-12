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

    node_detail: Callable[[int], list[dict]] | None = None
    elem_detail: Callable[[int], list[dict]] | None = None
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
        raise ValueError(kind)
