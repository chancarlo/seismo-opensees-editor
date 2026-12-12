"""Read-only reader for SeismoStruct project files (.spf).

An .spf is a zip archive with a single entry ``SPF_fileStream.spf`` holding a
little-endian binary stream (layout in layout.py, findings in NOTES.md).
"""

from __future__ import annotations

import struct
import zipfile
from dataclasses import dataclass

from ..model import Model, bars_text, def_table, link, row, section, vec_text
from . import layout as L

STREAM_ENTRY = "SPF_fileStream.spf"


class SpfError(Exception):
    pass


class UnsupportedVersion(SpfError):
    pass


@dataclass
class Block:
    num: int
    start: int          # offset of the marker
    data: int           # offset of the first data byte (start + 13)
    end: int            # offset one past the last byte

    @property
    def size(self) -> int:
        return self.end - self.data


# ---------------------------------------------------------------- container
def read_stream(path: str) -> bytes:
    """Return the decompressed binary stream.  The file is only opened for reading."""
    with open(path, "rb") as fh:
        head = fh.read(4)
    if head[:2] != b"PK":
        # Accept an already-extracted stream (useful for reverse engineering).
        with open(path, "rb") as fh:
            data = fh.read()
        if not data.startswith(L.MAGIC.encode("utf-16le")):
            raise SpfError(f"{path}: not a zip archive and not a SeismoStruct stream")
        return data
    with zipfile.ZipFile(path, "r") as zf:
        names = zf.namelist()
        if STREAM_ENTRY not in names:
            raise SpfError(f"{path}: zip archive has no {STREAM_ENTRY} entry (entries: {names[:10]})")
        return zf.read(STREAM_ENTRY)


def parse_header(data: bytes) -> dict:
    if len(data) < L.HEADER_SIZE:
        raise SpfError("stream too short for the header")
    h = {f.name: L.decode(data, 0, f) for f in L.HEADER}
    if h["Program_ID"] != L.MAGIC:
        raise SpfError(f"not a SeismoStruct stream: program id {h['Program_ID']!r}")
    if h["Version_No"] not in L.KNOWN_FORMATS:
        known = ", ".join(f"{k} = {v}" for k, v in L.KNOWN_FORMATS.items())
        raise UnsupportedVersion(
            f"unsupported SeismoStruct file version: Version {h['Version']}, Release {h['Release']}, "
            f"Build {h['Build']}, Version_No {h['Version_No']}. Supported Version_No: {known}. "
            "Please provide an .spf + .xml pair saved by this version so the layout can be checked.")
    return h


def _marker_at(data: bytes, pos: int) -> int | None:
    if data[pos:pos + 9] == L.MARKER and pos + 13 <= len(data):
        return struct.unpack_from("<i", data, pos + 9)[0]
    return None


def locate_blocks(data: bytes, expected_size) -> tuple[list[Block], list[str]]:
    """Split the stream into blocks.

    Markers can also appear inside data as uninitialised garbage (stale copies
    of a marker already written), so a naive scan is wrong.  For blocks whose
    size can be computed from record counts, the computed end is used when a
    marker (or end of stream) is there; otherwise the next marker with a higher
    block number is taken.
    """
    warnings = []
    blocks: list[Block] = []
    pos = L.HEADER_SIZE
    candidates = []
    i = data.find(L.MARKER, pos)
    while i != -1:
        n = _marker_at(data, i)
        if n is not None:
            candidates.append((i, n))
        i = data.find(L.MARKER, i + 1)
    ci = 0
    n0 = _marker_at(data, pos)
    if n0 is None:
        raise SpfError(f"no block marker at offset {pos} after the header")
    while pos < len(data):
        num = _marker_at(data, pos)
        if num is None:
            raise SpfError(f"expected a block marker at offset {pos}")
        ds = pos + L.BLOCK_HEADER
        end = None
        try:
            size = expected_size(num, ds, blocks)
        except Exception:  # noqa: BLE001 - fall back to scanning
            size = None
        if size is not None:
            e = ds + size
            if e == len(data) or (e < len(data) and (_marker_at(data, e) or -1) > num):
                end = e
            else:
                warnings.append(f"block {num}: computed size {size} does not end at a block marker; "
                                "using marker scan")
        if end is None:
            while ci < len(candidates) and (candidates[ci][0] < ds or candidates[ci][1] <= num):
                ci += 1
            end = candidates[ci][0] if ci < len(candidates) else len(data)
        blocks.append(Block(num, pos, ds, end))
        pos = end
    return blocks, warnings


# ---------------------------------------------------------------- reader
class SpfFile:
    """Parsed view of one .spf stream; keeps the bytes for lazy decoding."""

    def __init__(self, path: str):
        self.path = path
        self.data = read_stream(path)
        self.header = parse_header(self.data)
        self.warnings: list[str] = []
        self.project: dict = {}
        self.blocks, w = locate_blocks(self.data, self._expected_size)
        self.warnings += w
        self.by_num = {b.num: b for b in self.blocks}
        self.block_status: dict[int, str] = {}
        self._parse()

    # sizes that can be computed from the counts in block 0
    def _expected_size(self, num: int, ds: int, done: list[Block]):
        d = self.data
        if num == 0:
            return None
        if not self.project and done and done[0].num == 0:
            b0 = done[0]
            self.project = {f.name: L.decode(d, b0.data, f) for f in L.PROJECT}
        p = self.project
        if num == 5:
            return p["NoNodes"] * L.NODE_SIZE
        if num == 6:
            return p["NoElems"] * L.ELEM_SIZE
        if num == 10:
            return p["NoLod"] * L.LOAD_SIZE
        if num == 7:
            o = ds
            for _ in range(p["NoConstr"]):
                n = struct.unpack_from("<i", d, o + 136)[0]
                if not 0 <= n <= 10_000_000:
                    return None
                o += L.CONSTRAINT_FIXED + 128 * n
            return o - ds
        return None

    def _parse(self):
        d = self.data
        for need in (0, 5, 6):
            if need not in self.by_num:
                raise SpfError(f"block {need} ({L.BLOCK_NAMES.get(need)}) not found in stream")
        if not self.project:
            self.project = {f.name: L.decode(d, self.by_num[0].data, f) for f in L.PROJECT}
        self.block_status[0] = "partly decoded"
        p = self.project

        # units
        self.units = {}
        if 1 in self.by_num and self.by_num[1].size >= 202:
            self.units = {f.name: L.decode(d, self.by_num[1].data, f) for f in L.UNITS}
            self.block_status[1] = "partly decoded"

        # nodes
        b = self.by_num[5]
        n = p["NoNodes"]
        if b.size != n * L.NODE_SIZE:
            raise SpfError(f"nodes block has {b.size} bytes, expected {n} x {L.NODE_SIZE}")
        self.node_off = [b.data + i * L.NODE_SIZE for i in range(n)]
        xyz = struct.Struct("<3d")
        self.node_names = []
        self.coords = []
        for o in self.node_off:
            self.node_names.append(L.wstr(d, o, 128))
            self.coords.extend(xyz.unpack_from(d, o + 128))
        self.block_status[5] = "decoded"

        # elements
        b = self.by_num[6]
        n = p["NoElems"]
        if b.size != n * L.ELEM_SIZE:
            raise SpfError(f"elements block has {b.size} bytes, expected {n} x {L.ELEM_SIZE}")
        self.elem_off = [b.data + i * L.ELEM_SIZE for i in range(n)]
        self.elem_names, self.elem_class, self.elem_type, self.elem_node_names = [], [], [], []
        for o in self.elem_off:
            self.elem_names.append(L.wstr(d, o, 128))
            self.elem_class.append(L.wstr(d, o + 128, 128))
            self.elem_type.append(struct.unpack_from("<i", d, o + 256)[0])
            self.elem_node_names.append(self._elem_nodes(o, self.elem_type[-1]))
        self.block_status[6] = "decoded"

        self._parse_materials()
        self._parse_sections()
        self._parse_classes()
        self._parse_constraints()
        self._parse_loads()
        for blk in self.blocks:
            self.block_status.setdefault(blk.num, "raw (not decoded)")

    def _elem_nodes(self, o: int, etype: int) -> list[str]:
        """Node names of one element.

        Unused node slots are not cleared (they hold uninitialised memory), so
        the node count comes from the element type.  For types whose count is
        not known yet, slots are taken while they name an existing node.
        """
        d = self.data
        n = L.ELEM_NODE_COUNT.get(etype)
        if n is not None:
            return [L.wstr(d, o + L.ELEM_NODE_OFF + 128 * k, 128) for k in range(n)]
        if not hasattr(self, "_node_set"):
            self._node_set = set(self.node_names)
        out = []
        for k in range(L.ELEM_NODE_SLOTS):
            s = L.wstr(d, o + L.ELEM_NODE_OFF + 128 * k, 128)
            if s not in self._node_set:
                break
            out.append(s)
        return out

    def _parse_materials(self):
        self.materials: dict[str, tuple[str, int]] = {}   # name -> (type, offset)
        b = self.by_num.get(2)
        if b is None:
            return
        n = self.project.get("No_Mats", 0)
        if b.size != n * L.MATERIAL_SIZE:
            self.warnings.append(f"materials block is {b.size} bytes, expected {n} x {L.MATERIAL_SIZE}; "
                                 "materials are shown by name only")
            self.block_status[2] = "raw (size mismatch)"
            return
        for k in range(n):
            o = b.data + k * L.MATERIAL_SIZE
            self.materials[L.wstr(self.data, o)] = (L.sstr(self.data, o + 128, 17), o)
        self.block_status[2] = "decoded"

    def _parse_sections(self):
        self.sections: dict[str, tuple[str, int]] = {}   # name -> (type, offset)
        b = self.by_num.get(3)
        if b is None:
            return
        o = b.data
        for _ in range(self.project["NoSecs"]):
            if o + 145 > b.end:
                break
            typ = L.sstr(self.data, o + 128, 17)
            size = L.SECTION_SIZES.get(typ)
            if size is None:
                self.warnings.append(
                    f"section type {typ!r} has a record layout that is not known yet; sections from "
                    f"{L.wstr(self.data, o)!r} on are not decoded (no extruded shape for them)")
                self.block_status[3] = f"partly decoded (unknown section type {typ})"
                return
            self.sections[L.wstr(self.data, o)] = (typ, o)
            o += size
        if o != b.end or len(self.sections) != self.project["NoSecs"]:
            self.warnings.append("sections block size does not match its records; sections shown partially")
            self.block_status[3] = "partly decoded (size mismatch)"
        else:
            self.block_status[3] = "partly decoded (name, type, materials, dimensions)"

    def _parse_classes(self):
        self.classes: dict[str, tuple[str, int]] = {}   # name -> (kind, offset)
        b = self.by_num.get(4)
        if b is None:
            return
        p = self.project
        need = sum(p[cnt] * size for _, cnt, size, _ in L.CLASS_KINDS)
        if need != b.size:
            self.warnings.append(
                f"element class block is {b.size} bytes but the known class types account for {need}; "
                "it contains class types whose layout is not known yet, so classes are shown raw")
            self.block_status[4] = "raw (unknown class types present)"
            return
        o = b.data
        for kind, cnt, size, _lay in L.CLASS_KINDS:
            for _ in range(p[cnt]):
                self.classes[L.wstr(self.data, o, 128)] = (kind, o)
                o += size
        self.block_status[4] = "decoded"

    def _parse_constraints(self):
        self.constraints: list[int] = []
        b = self.by_num.get(7)
        if b is None:
            return
        o = b.data
        for _ in range(self.project["NoConstr"]):
            if o + L.CONSTRAINT_FIXED > b.end:
                break
            self.constraints.append(o)
            o += L.CONSTRAINT_FIXED + 128 * struct.unpack_from("<i", self.data, o + 136)[0]
        if o != b.end or len(self.constraints) != self.project["NoConstr"]:
            self.warnings.append("constraints block size does not match its records; constraints shown partially")
            self.block_status[7] = "partly decoded (size mismatch)"
        else:
            self.block_status[7] = "decoded"

    def _parse_loads(self):
        self.loads: list[int] = []
        b = self.by_num.get(10)
        if b is None:
            return
        n = self.project["NoLod"]
        if b.size != n * L.LOAD_SIZE:
            self.warnings.append(f"point load block is {b.size} bytes, expected {n} x {L.LOAD_SIZE}; shown raw")
            self.block_status[10] = "raw (size mismatch)"
            return
        self.loads = [b.data + i * L.LOAD_SIZE for i in range(n)]
        self.block_status[10] = "decoded"

    # ------------------------------------------------------------ helpers
    def constraint_nodes(self, o: int) -> tuple[str, list[str]]:
        d = self.data
        n = struct.unpack_from("<i", d, o + 136)[0]
        return L.wstr(d, o + 1, 128), [L.wstr(d, o + 140 + 128 * k, 128) for k in range(n)]

    def elem_xyz(self, o: int, k: int) -> tuple:
        return struct.unpack_from("<3d", self.data, o + L.ELEM_XYZ_OFF + 24 * k)

    def section_direction(self, o: int):
        """Direction of the section height of a 2-node element, and a status note."""
        return L.height_direction(self.elem_xyz(o, 0), self.elem_xyz(o, 1),
                                  struct.unpack_from("<3d", self.data, o + 1757), L.wstr(self.data, o + 1309))

    def section_reinf(self, o: int) -> list[tuple[int, int, int]]:
        return [struct.unpack_from("<3i", self.data, o + 1033 + 12 * k) for k in range(3)]

    def class_layout(self, kind: str):
        for k, _cnt, size, lay in L.CLASS_KINDS:
            if k == kind:
                return size, lay
        raise KeyError(kind)


# ---------------------------------------------------------------- model
def _type_label(t: int) -> str:
    return L.ELEM_TYPES.get(t, f"type {t}")


def load_spf(path: str) -> Model:
    f = SpfFile(path)
    d = f.data
    h = f.header
    m = Model(kind="spf", path=path, ndm=3, up="z")
    m.warnings = list(f.warnings)
    m.node_names = f.node_names
    m.coords = f.coords
    m.elem_names = f.elem_names
    m.elem_types = [_type_label(t) for t in f.elem_type]
    idx = m.node_index()
    missing = 0
    for names in f.elem_node_names:
        ids = []
        for s in names:
            j = idx.get(s)
            if j is None:
                missing += 1
            else:
                ids.append(j)
        m.elem_nodes.append(ids)
    if missing:
        m.warnings.append(f"{missing} element node references do not match any node name")
    if len(idx) != len(f.node_names):
        m.warnings.append("duplicate node names found")

    # ---- supports, constraints, loads, releases, offsets, extruded sections
    for i, o in enumerate(f.node_off):
        fx = d[o + 153:o + 159]
        if any(fx):
            m.supports.append((i, "".join("1" if b else "0" for b in fx)))
    cons_ok = []
    for o in f.constraints:
        master, slaves = f.constraint_nodes(o)
        t = d[o]
        label = L.CONSTRAINT_TYPES.get(t, f"constraint type {t}")
        mi = idx.get(master)
        si = [idx[x] for x in slaves if x in idx]
        if mi is None or len(si) != len(slaves):
            m.warnings.append(f"constraint with master {master!r} names nodes that do not exist; not drawn")
            continue
        m.constraints.append((label, mi, si))
        cons_ok.append(o)
    loads_ok = []
    for o in f.loads:
        ni = idx.get(L.wstr(d, o + 1, 128))
        if ni is None:
            continue
        dirn = d[o + 129]
        cat = L.LOAD_CATEGORIES.get(d[o], f"load category {d[o]}")
        typ = L.LOAD_TYPES.get(d[o + 133], f"load type {d[o + 133]}")
        m.loads.append((ni, dirn if dirn in L.LOAD_DIRECTIONS else -1,
                        struct.unpack_from("<d", d, o + 134)[0], f"{cat} ({typ})"))
        loads_ok.append(o)
    m.release_labels = [f"Release_{k}" for k in range(6)]
    prof_cache: dict = {}
    for i, o in enumerate(f.elem_off):
        if len(m.elem_nodes[i]) != 2:
            continue
        rel = d[o + 1853:o + 1859]
        if any(rel):
            m.releases[i] = "".join("1" if b else "0" for b in rel)
        off = struct.unpack_from("<6d", d, o + 1805)
        if any(off):
            m.end_offsets[i] = off
        cls = f.classes.get(f.elem_class[i])
        if not cls or cls[0] != "elfrm":
            continue
        sec = f.sections.get(L.wstr(d, cls[1] + 129))
        if not sec or sec[0] not in L.SECTION_SHAPES:
            continue
        hdir, _note = f.section_direction(o)
        if hdir is None:
            continue
        so = sec[1]
        hh, bb = struct.unpack_from("<2d", d, so + 913)
        if not (hh > 0 and bb > 0):
            continue
        p = m.add_profile({"shape": "rect", "h": hh, "b": bb, "label": L.wstr(d, so)}, prof_cache)
        m.solid[i] = (p, hdir)
    if m.end_offsets:
        m.warnings.append(f"{len(m.end_offsets)} elements have non-zero end offsets; the offset fields are not "
                          "verified yet (all samples have zero offsets), so they are drawn as unverified")
    m.solid_note = ("Extruded shapes: section height along the element's orientation direction (rule derived "
                    "from the samples), width across it. Only sections of type "
                    + ", ".join(sorted(L.SECTION_SHAPES)) + " are drawn.")

    _definitions(f, m)

    m.info = [
        row("File", path),
        row("Format", f"SeismoStruct .spf, Version {h['Version']} Release {h['Release']} "
                      f"Build {h['Build']} (Version_No {h['Version_No']})"),
        row("Nodes", len(m.node_names)),
        row("Elements", len(m.elem_names)),
        row("Element classes", len(f.classes)),
        row("Constraints", len(f.constraints)),
        row("Point loads", len(f.loads)),
        row("Supported nodes", len(m.supports)),
        row("Sections", len(f.sections)),
        row("Extruded elements", len(m.solid)),
    ] + [row(k, v) for k, v in f.units.items()]

    # indexes built on first use
    cache: dict = {}

    def node_maps():
        if "n2e" not in cache:
            n2e: dict[int, list[int]] = {}
            for e, ns in enumerate(m.elem_nodes):
                for j in ns:
                    n2e.setdefault(j, []).append(e)
            n2c: dict[str, list[tuple[int, str]]] = {}
            for o in f.constraints:
                master, slaves = f.constraint_nodes(o)
                n2c.setdefault(master, []).append((o, "master"))
                for s in slaves:
                    n2c.setdefault(s, []).append((o, "slave"))
            n2l: dict[str, list[int]] = {}
            for o in f.loads:
                n2l.setdefault(L.wstr(d, o + 1, 128), []).append(o)
            cache["n2e"], cache["n2c"], cache["n2l"] = n2e, n2c, n2l
        return cache["n2e"], cache["n2c"], cache["n2l"]

    def node_detail(i: int) -> list[dict]:
        o = f.node_off[i]
        name = f.node_names[i]
        n2e, n2c, n2l = node_maps()
        out = [section("Node", L.field_rows(d, o, L.NODE))]
        els = n2e.get(i, [])
        out.append(section(f"Connected elements ({len(els)})",
                           [row(m.elem_names[e], f"{m.elem_types[e]}  class {f.elem_class[e]}") for e in els[:200]]))
        cons = n2c.get(name, [])
        if cons:
            rows = []
            for co, role in cons:
                master, slaves = f.constraint_nodes(co)
                ctype = L.decode(d, co, L.CONSTRAINT[0])
                r = row(f"{ctype} ({role})", f"master {master}, {len(slaves)} slave node(s)")
                if co in cindex:
                    r["link"] = ["constraint", cindex[co]]
                rows.append(r)
            out.append(section(f"Constraints ({len(cons)})", rows))
        lds = n2l.get(name, [])
        if lds:
            rows = []
            for lo in lds:
                vals = {r["k"]: r["v"] for r in L.field_rows(d, lo, L.LOAD)}
                r = row(f"{vals['Category']}", f"{vals['Load_Type']} {vals['Direction']} = "
                        f"{vals['Load_Value']:g}" + (f"  curve {vals['Curve_Name']}" if vals['Curve_Name'] else ""))
                if lo in lindex:
                    r["link"] = ["load", lindex[lo]]
                rows.append(r)
            out.append(section(f"Point loads ({len(lds)})", rows))
        out.append(section("Undecoded bytes", L.undecoded_rows(d, o, L.NODE_SIZE, L.NODE)))
        return out

    def elem_detail(i: int) -> list[dict]:
        o = f.elem_off[i]
        etype = f.elem_type[i]
        nused = L.ELEM_NODE_COUNT.get(etype)
        # node slots beyond the element's node count hold uninitialised memory:
        # list them only when the count for this type is not known
        hide = set()
        if nused is not None:
            for s in range(nused + 1, L.ELEM_NODE_SLOTS + 1):
                hide.add(f"Project_Element_node{s}")
                hide.update(f"Project_Element_{a}{s}" for a in "XYZ")
        keep = [r for r in L.field_rows(d, o, L.ELEM) if r["k"] not in hide]
        if nused is None:
            keep.insert(3, row("Element type", f"type {etype} not yet identified", "raw",
                               "node count unknown: node slots are taken while they name existing nodes"))
        out = [section("Element", keep)]
        dl = _def_links(m, i)
        if dl:
            out.append(dl)
        cls = f.elem_class[i]
        if cls in f.classes:
            kind, co = f.classes[cls]
            size, lay = f.class_layout(kind)
            out.append(section(f"Element class {cls} ({kind})", L.field_rows(d, co, lay)))
            out.append(section("Element class: undecoded bytes", L.undecoded_rows(d, co, size, lay)))
        else:
            out.append(section("Element class", [row(cls, "class record not decoded", "raw")]))
        if cls in f.classes and f.classes[cls][0] == "elfrm":
            sname = L.wstr(d, f.classes[cls][1] + 129)
            if sname in f.sections:
                styp, so = f.sections[sname]
                rows = L.field_rows(d, so, L.SECTION)
                hdir, note = f.section_direction(o)
                if hdir is not None:
                    rows.append(row("height direction (derived)", vec_text(hdir), "inf", note))
                if i not in m.solid:
                    rows.append(row("extruded view", f"section type {styp} is not drawn as a solid yet", "raw"))
                rows.append(row("other bytes", f"{L.SECTION_SIZES[styp] - 937} bytes of the section record "
                                "are not decoded yet", "raw"))
                out.append(section(f"Section {sname} ({styp})", rows))
            else:
                out.append(section("Section", [row(sname, "section record not decoded", "raw")]))
        out.append(section("Element: undecoded bytes", L.undecoded_rows(d, o, L.ELEM_SIZE, L.ELEM)))
        return out

    cindex = {o: k for k, o in enumerate(cons_ok)}
    lindex = {o: k for k, o in enumerate(loads_ok)}

    def constraint_detail(k: int) -> list[dict]:
        o = cons_ok[k]
        _label, mi, si = m.constraints[k]
        rows = L.field_rows(d, o, L.CONSTRAINT)
        rows[1] = link(rows[1]["k"], rows[1]["v"], "node", mi, rows[1]["s"])
        out = [section("Constraint", rows),
               section(f"Slave nodes ({len(si)})", [link(f"slave {j + 1}", m.node_names[n], "node", n)
                                                    for j, n in enumerate(si[:2000])])]
        out.append(section("Undecoded bytes", L.undecoded_rows(d, o, L.CONSTRAINT_FIXED, L.CONSTRAINT)))
        return out

    def load_detail(k: int) -> list[dict]:
        o = loads_ok[k]
        rows = L.field_rows(d, o, L.LOAD)
        rows[1] = link(rows[1]["k"], rows[1]["v"], "node", m.loads[k][0], rows[1]["s"])
        return [section("Point load", rows),
                section("Undecoded bytes", L.undecoded_rows(d, o, L.LOAD_SIZE, L.LOAD))]

    def blocks_table() -> list[dict]:
        rows = [row(f"Block {b.num}: {L.BLOCK_NAMES.get(b.num, '?')}",
                    f"offset {b.start}, {b.size} bytes, {f.block_status.get(b.num)}",
                    "ok" if f.block_status.get(b.num, "").startswith("decoded") else "raw")
                for b in f.blocks]
        hdr = [row(k, v) for k, v in f.header.items()]
        return [section("Stream header", hdr), section("Blocks", rows)]

    def project_table() -> list[dict]:
        b0 = f.by_num[0]
        rows = L.field_rows(d, b0.data, L.PROJECT)
        known = {fl.off for fl in L.PROJECT}
        raw = []
        for off in range(0, min(b0.size, 400) - 3, 4):
            if off in known:
                continue
            v = struct.unpack_from("<i", d, b0.data + off)[0]
            if v:
                raw.append(row(f"i4 @{off}", v, "raw"))
        return [section("Project data (block 0)", rows),
                section("Other non-zero int32 values in block 0", raw)]

    def classes_table() -> list[dict]:
        rows = []
        for name, (kind, co) in f.classes.items():
            if kind == "elfrm":
                rows.append(row(name, f"elfrm, section {L.wstr(d, co + 129, 128)}"))
            else:
                rows.append(row(name, kind))
        return [section(f"Element classes ({len(rows)})", rows)]

    def constraints_table() -> list[dict]:
        rows = []
        for o in f.constraints[:5000]:
            master, slaves = f.constraint_nodes(o)
            ctype = L.decode(d, o, L.CONSTRAINT[0])
            dofs = "".join("1" if d[o + 130 + k] else "0" for k in range(6))
            rows.append(row(f"{ctype} master {master}", f"DOFs {dofs}; slaves: " + ", ".join(slaves[:20])
                            + (f" ... ({len(slaves)})" if len(slaves) > 20 else "")))
        return [section(f"Constraints ({len(f.constraints)})", rows)]

    def sections_table() -> list[dict]:
        rows = []
        for name, (typ, so) in f.sections.items():
            hh, bb = struct.unpack_from("<2d", d, so + 913)
            rows.append(row(name, f"{typ}  {hh:g} x {bb:g}"))
        return [section(f"Sections ({len(rows)} of {f.project['NoSecs']} decoded)", rows)]

    def def_detail(kind: str, k: int) -> list[dict]:
        name = m.defs[kind]["names"][k]
        users = _users(m, kind, k)
        if kind == "section":
            typ, so = f.sections[name]
            rows = L.field_rows(d, so, L.section_fields(typ))
            for j, r in enumerate(rows):
                if r["k"].startswith("Material_ID") and r["v"] in mat_index:
                    rows[j] = link(r["k"], r["v"], "material", mat_index[r["v"]], r["s"])
            nf = sum(fl.width for fl in L.section_fields(typ))
            rows.append(row("other bytes", f"{L.SECTION_SIZES[typ] - nf} bytes of the section record are not "
                            "decoded yet", "raw"))
            return [section(f"Section {name} ({typ})", rows), users]
        if kind == "class":
            ck, co = f.classes[name]
            size, lay = f.class_layout(ck)
            rows = L.field_rows(d, co, lay)
            if ck == "elfrm":
                sname = L.wstr(d, co + 129)
                if sname in sec_index:
                    rows[1] = link(rows[1]["k"], rows[1]["v"], "section", sec_index[sname], rows[1]["s"])
            return [section(f"Element class {name} ({ck})", rows), users,
                    section("Undecoded bytes", L.undecoded_rows(d, co, size, lay))]
        # material
        if name in f.materials:
            typ, mo = f.materials[name]
            rows = L.field_rows(d, mo, L.material_fields(typ))
            if typ not in L.MATERIAL_PROP_COUNT:
                rows.append(row("properties", f"the number of properties of material type {typ!r} is not known "
                                "yet; they are not shown", "raw"))
            out = [section(f"Material {name} ({typ})", rows)]
        else:
            out = [section(f"Material {name}", [row("record", "not found in the materials block", "raw")])]
        secs = [j for j, ms in enumerate(m.section_materials) if k in ms]
        out.append(section(f"Used by sections ({len(secs)})",
                           [link(m.defs["section"]["names"][j], m.defs["section"]["rows"][j][0], "section", j)
                            for j in secs[:500]]))
        out.append(users)
        return out

    sec_index = {n: j for j, n in enumerate(m.defs["section"]["names"])}
    mat_index = {n: j for j, n in enumerate(m.defs["material"]["names"])}

    m.node_detail = node_detail
    m.elem_detail = elem_detail
    m.constraint_detail = constraint_detail
    m.load_detail = load_detail
    m.def_detail = def_detail
    m.extra_tables = {
        "File structure": blocks_table,
        "Project data": project_table,
        "Sections": sections_table,
        "Element classes": classes_table,
        "Constraints": constraints_table,
    }
    m._spf = f  # for tests / diagnostics
    return m


def _definitions(f: SpfFile, m: Model):
    """Sections, element classes and materials for the Definitions tab."""
    d = f.data
    mats = def_table("Materials", ["Type", "MeanStrength", "LBStrength", "Properties"])
    mat_index: dict[str, int] = {}

    def mat(name: str) -> int:
        if name not in mat_index:
            mat_index[name] = len(mats["names"])
            mats["names"].append(name)
            if name in f.materials:
                typ, mo = f.materials[name]
                n = L.MATERIAL_PROP_COUNT.get(typ, 0)
                mats["rows"].append([typ, struct.unpack_from("<d", d, mo + 955)[0],
                                     struct.unpack_from("<d", d, mo + 963)[0],
                                     list(struct.unpack_from(f"<{n}d", d, mo + L.MATERIAL_PROPS_OFF))])
            else:
                mats["rows"].append(["(not in the materials block)", "", "", []])
        return mat_index[name]

    for name in f.materials:
        mat(name)
    secs = def_table("Sections", ["Type", "Dimension_ID0 (height)", "Dimension_ID1 (width)", "Dimension_ID2",
                                  "Longitudinal bars (number x BarDimension)", "Stirrups (bar, spacing)",
                                  "Materials"])
    sec_index: dict[str, int] = {}
    prof_cache = {tuple(sorted(p.items())): j for j, p in enumerate(m.profiles)}
    for name, (typ, so) in f.sections.items():
        sec_index[name] = len(secs["names"])
        secs["names"].append(name)
        dims = list(struct.unpack_from("<3d", d, so + 913))
        end = so + L.SECTION_SIZES[typ]
        stir = [struct.unpack_from("<i", d, end - 456)[0], struct.unpack_from("<d", d, end - 452)[0]]
        mnames = [L.wstr(d, so + off) for off in (145, 273, 401)]
        secs["rows"].append([typ, *dims, bars_text(f.section_reinf(so)), stir, ", ".join(x for x in mnames if x)])
        m.section_materials.append([mat(x) for x in mnames if x])
        prof = -1
        if typ in L.SECTION_SHAPES and dims[0] > 0 and dims[1] > 0:
            prof = m.add_profile({"shape": "rect", "h": dims[0], "b": dims[1], "label": name}, prof_cache)
        m.section_profile.append(prof)
    classes = def_table("Element classes", ["Kind", "Section", "Values"])
    cls_index: dict[str, int] = {}
    cls_section: list[int] = []
    for name, (kind, co) in f.classes.items():
        cls_index[name] = len(classes["names"])
        classes["names"].append(name)
        if kind == "elfrm":
            sname = L.wstr(d, co + 129)
            vals = list(struct.unpack_from("<5d", d, co + 257))
            cls_section.append(sec_index.get(sname, -1))
        else:
            sname = ""
            vals = list(struct.unpack_from("<6d", d, co + 128))
            cls_section.append(-1)
        classes["rows"].append([kind, sname, vals])
    m.defs = {"section": secs, "class": classes, "material": mats}
    m.elem_class = [cls_index.get(c, -1) for c in f.elem_class]
    m.elem_section = [cls_section[c] if c >= 0 else -1 for c in m.elem_class]


def _users(m: Model, kind: str, k: int) -> dict:
    """Number of elements using a definition."""
    if kind == "section":
        n = sum(1 for s in m.elem_section if s == k)
    elif kind == "class":
        n = sum(1 for c in m.elem_class if c == k)
    else:
        secs = {j for j, ms in enumerate(m.section_materials) if k in ms}
        n = sum(1 for s in m.elem_section if s in secs)
    return section("Used by", [row("elements", n)])


def _def_links(m: Model, i: int):
    rows = []
    if m.elem_class and m.elem_class[i] >= 0:
        c = m.elem_class[i]
        rows.append(link("element class", m.defs["class"]["names"][c], "class", c))
    if m.elem_section and m.elem_section[i] >= 0:
        sj = m.elem_section[i]
        rows.append(link("section", m.defs["section"]["names"][sj], "section", sj))
        for mj in m.section_materials[sj]:
            rows.append(link("material", m.defs["material"]["names"][mj], "material", mj))
    return section("Definitions", rows) if rows else None
