"""Record layouts of the SeismoStruct .spf binary stream (format Version_No 102).

Everything here was found by matching the binary against an XML export of the
same model (see NOTES.md and tools/spf_automap.py).  Each field carries a
status:

* ``ok``  - position verified: the XML value matched at exactly this offset
            for every record, with values that vary (or are distinctive).
* ``inf`` - position inferred from the layout (neighbouring verified fields,
            field order in the XML), but every record in the sample had the
            same value, so it is not proven.  Shown with its raw bytes.

Byte ranges not covered by any field are reported as raw hex by
``undecoded_rows``.  String fields are fixed-width UTF-16LE buffers terminated
by a NUL character; bytes after the terminator are uninitialised memory
(stale pointers, even copies of block markers) and must be ignored.
"""

from __future__ import annotations

import math
import struct
from dataclasses import dataclass

from ..model import row

_f8 = struct.Struct("<d")
_i4 = struct.Struct("<i")


@dataclass(frozen=True)
class F:
    name: str
    kind: str            # wstr | sstr | f8 | i4 | u1 | bool | enum
    off: int
    status: str = "ok"
    size: int = 0        # for wstr/sstr: field width in bytes
    enum: dict | None = None
    note: str = ""

    @property
    def width(self) -> int:
        if self.kind in ("wstr", "sstr"):
            return self.size
        return {"f8": 8, "i4": 4, "u1": 1, "bool": 1, "enum": 1}[self.kind]


def wstr(data: bytes, off: int, width: int = 128) -> str:
    """NUL-terminated UTF-16LE string in a fixed-width field."""
    end = off + width
    i = data.find(b"\x00\x00", off, end)
    while i != -1 and (i - off) % 2:
        i = data.find(b"\x00\x00", i + 1, end)
    if i == -1:
        i = end
    return data[off:i].decode("utf-16le", errors="replace")


def sstr(data: bytes, off: int, width: int) -> str:
    """Delphi ShortString: length byte followed by single-byte characters."""
    n = min(data[off], width - 1)
    return data[off + 1: off + 1 + n].decode("latin-1")


def decode(data: bytes, base: int, f: F):
    o = base + f.off
    k = f.kind
    if k == "wstr":
        return wstr(data, o, f.size)
    if k == "sstr":
        return sstr(data, o, f.size)
    if k == "f8":
        return _f8.unpack_from(data, o)[0]
    if k == "i4":
        return _i4.unpack_from(data, o)[0]
    if k == "u1":
        return data[o]
    if k == "bool":
        b = data[o]
        return {0: False, 1: True}.get(b, b)
    if k == "enum":
        b = data[o]
        return f.enum.get(b, b) if f.enum else b
    raise ValueError(k)


def raw_hex(data: bytes, start: int, end: int, limit: int = 96) -> str:
    chunk = data[start:end]
    if chunk and not any(chunk):
        return f"00 x {len(chunk)} (all zero)"
    h = chunk[:limit].hex(" ")
    if len(chunk) > limit:
        h += f" ... ({len(chunk)} bytes)"
    return h


def field_rows(data: bytes, base: int, fields: list[F], prefix: str = "") -> list[dict]:
    rows = []
    for f in fields:
        v = decode(data, base + 0, f)
        if f.kind == "enum" and isinstance(v, int):
            # value not in the verified enum table: show the raw number
            rows.append(row(prefix + f.name, v, "raw",
                            f"@{f.off} u1, value not yet mapped (known: {f.enum})"))
            continue
        if f.status == "ok":
            rows.append(row(prefix + f.name, v, "ok", f.note))
        else:
            raw = data[base + f.off: base + f.off + (f.width if f.kind not in ("wstr", "sstr") else 2)]
            note = f"@{f.off} {f.kind}, position inferred, not yet verified; raw {raw.hex(' ')}"
            if f.note:
                note += "; " + f.note
            rows.append(row(prefix + f.name, v, "inf", note))
    return rows


def undecoded_rows(data: bytes, base: int, size: int, fields: list[F]) -> list[dict]:
    covered = bytearray(size)
    for f in fields:
        for i in range(f.off, min(size, f.off + f.width)):
            covered[i] = 1
    rows = []
    i = 0
    while i < size:
        if covered[i]:
            i += 1
            continue
        j = i
        while j < size and not covered[j]:
            j += 1
        rows.append(row(f"bytes @{i}..{j - 1}", raw_hex(data, base + i, base + j), "raw"))
        i = j
    return rows


# --------------------------------------------------------------------------
# Stream header (offset 0, 144 bytes)
HEADER_SIZE = 144
HEADER = [
    F("Program_ID", "wstr", 0, size=64),
    F("Version", "i4", 64),
    F("Release", "i4", 68),
    F("Build", "i4", 72),
    F("Version_No", "i4", 76),
    F("VerifyProgramID", "wstr", 80, size=64),
]

MAGIC = "/&SeismoStruct file&/"
MARKER = b"\x08Section:"         # ShortString "Section:" (length byte 8)
BLOCK_HEADER = 13                # marker (9 bytes) + int32 block number

# Version_No values whose layout is described in this module.
KNOWN_FORMATS = {
    101: "SeismoStruct 2026 (Version 2026, Release 2, Build 50)",
    102: "SeismoStruct 2027 (Version 2027, Release 1, Build 2)",
}
# Version_No 101 was checked against two small pairs (nodes, elements, classes,
# constraints, sections): every record layout matched 102.  Point loads were not
# present in the 101 sample .spf files, so the load layout is assumed unchanged.

# Element node counts and drawing: the viewer draws every element whatever its
# type; 1 node -> point, 2 nodes -> line (zero-length -> marker), 3+ -> panel.

BLOCK_NAMES = {
    0: "project data (counts)", 1: "units", 2: "materials", 3: "sections",
    4: "element classes", 5: "nodes", 6: "elements", 7: "constraints",
    8: "curves", 9: "stages", 10: "point loads",
}

# --------------------------------------------------------------------------
# Block 0: project data, offsets relative to the block data start.
# Values matched the XML <Project_Data>; ambiguous positions (equal values)
# were resolved by XML field order and are marked inf.
PROJECT = [
    F("Analysis_Type", "i4", 0, "inf", note="value 1 also at @20 and @216"),
    F("No_Mats", "i4", 4),
    F("NoSecs", "i4", 8),
    F("No_of_linLink_Classes", "i4", 40),
    F("No_of_elfrm_Classes", "i4", 48),
    F("No_of_lmass_Classes", "i4", 168),
    F("NoNodes", "i4", 200),
    F("NoElems", "i4", 204),
    F("NoConstr", "i4", 208),
    F("NoCrv", "i4", 212),
    F("NoStg", "i4", 216, "inf"),
    F("NoLod", "i4", 220),
]

# Block 1: units, six Delphi string[32] (length byte + 32 chars = 33 bytes).
UNITS = [
    F("Length_Unit", "sstr", 0, size=33),
    F("Force_Unit", "sstr", 33, size=33),
    F("Mass_Unit", "sstr", 66, size=33),
    F("Acceleration_Unit", "sstr", 99, size=33),
    F("Stress_Unit", "sstr", 132, size=33),
    F("Weight_Unit", "sstr", 165, size=33),
    F("UnitsType_Reinf", "i4", 198, "inf"),
]

# --------------------------------------------------------------------------
# Block 5: nodes, 170 bytes per record, NoNodes records, no count field.
NODE_SIZE = 170
NODE = [
    F("Node_Name", "wstr", 0, size=128),
    F("X_Coord", "f8", 128),
    F("Y_Coord", "f8", 136),
    F("Z_Coord", "f8", 144),
    F("Is_Structural_Node", "bool", 152, "inf"),
    F("Fixed_Dir_0 (x)", "bool", 153),
    F("Fixed_Dir_1 (y)", "bool", 154),
    F("Fixed_Dir_2 (z)", "bool", 155),
    F("Fixed_Dir_3 (rx)", "bool", 156, "inf", note="dir 3 and 4 always equal in sample"),
    F("Fixed_Dir_4 (ry)", "bool", 157, "inf", note="dir 3 and 4 always equal in sample"),
    F("Fixed_Dir_5 (rz)", "bool", 158),
    F("Output", "bool", 160),
    F("Loaded_in_Tsunami", "bool", 161, "inf"),
    F("Tsunami_Weighting_Factor", "f8", 162, "inf"),
]

# --------------------------------------------------------------------------
# Block 6: elements, 1976 bytes per record, NoElems records.
ELEM_SIZE = 1976
ELEM_NODE_SLOTS = 8
ELEM_NODE_OFF = 285          # 8 node-name slots of 128 bytes
ELEM_XYZ_OFF = 1565          # 8 coordinate triples (f8 x3)
ELEM_TYPES = {4: "elfrm", 8: "lmass", 20: "linLink"}   # verified via class membership
ELEM_NODE_COUNT = {4: 2, 8: 1, 20: 2}                  # verified against the XML node lists
# Node slots beyond an element's node count are NOT cleared: they contain
# uninitialised memory, so they cannot be used to find the node count.

ELEM = [
    F("Project_Element_name", "wstr", 0, size=128),
    F("Project_Element_class", "wstr", 128, size=128),
    F("Project_Element_type", "i4", 256),
    F("class index (within its class type)", "i4", 260, "inf",
      note="equals the class's position in its class list for elfrm and linLink; repeated at @280"),
    F("(copy of @260)", "i4", 280, "inf"),
]
for _k in range(ELEM_NODE_SLOTS):
    ELEM.append(F(f"Project_Element_node{_k + 1}", "wstr", ELEM_NODE_OFF + 128 * _k,
                  "ok" if _k < 2 else "inf", size=128))
ELEM += [
    F("Project_Element_node1_orient", "wstr", 1309, size=128),
    F("Project_Element_node2_orient", "wstr", 1437, size=128),
]
for _k in range(ELEM_NODE_SLOTS):
    for _j, _a in enumerate("XYZ"):
        ELEM.append(F(f"Project_Element_{_a}{_k + 1}", "f8", ELEM_XYZ_OFF + 24 * _k + 8 * _j,
                      "ok" if _k < 2 else "inf"))
ELEM += [
    F("Project_Element_X1_orient", "f8", 1757),
    F("Project_Element_Y1_orient", "f8", 1765),
    F("Project_Element_Z1_orient", "f8", 1773),
    F("Project_Element_X2_orient", "f8", 1781),
    F("Project_Element_Y2_orient", "f8", 1789),
    F("Project_Element_Z2_orient", "f8", 1797),
]
for _k, _n in enumerate(["OffsetX1", "OffsetY1", "OffsetZ1", "OffsetX2", "OffsetY2", "OffsetZ2"]):
    ELEM.append(F(f"Project_Element_{_n}", "f8", 1805 + 8 * _k, "inf",
                  note="all offsets are 0 in every sample"))
for _k in range(6):
    ELEM.append(F(f"Release_{_k}", "bool", 1853 + _k, "ok" if _k < 4 else "inf",
                  note="" if _k < 4 else "never set in the samples"))
ELEM += [
    F("Project_Element_Activation", "f8", 1859),
    F("Project_Element_Deactivation", "f8", 1867),
    F("Project_Element_OutPut", "bool", 1875),
    F("Project_Element_OutPutStrs", "bool", 1876, "inf"),
    F("Project_Element_IsPrimary", "bool", 1877, "inf"),
    F("Project_Element_Detailing", "bool", 1878, "inf"),
    F("Project_Element_Brittle", "bool", 1879, "inf"),
    F("Project_Element_Smooth", "bool", 1880, "inf"),
    F("Project_Element_Accessible", "bool", 1881, "inf"),
    F("Project_Element_Lap_Type", "i4", 1882),
    F("Project_Element_Lap_Length_Index", "i4", 1886, "inf"),
    F("Project_Element_Lap_Length", "f8", 1890),
    F("Project_Element_Xcor100Long", "f8", 1898, "inf"),
    F("Project_Element_Xcor100Trans", "f8", 1906, "inf"),
]

# --------------------------------------------------------------------------
# Block 4: element classes.  Records of each class type follow each other;
# observed order: elfrm, linLink, lmass.  Other class types: layout unknown.
DAMPING_TYPES = {3: "No_Damping"}


def _damping(off: int) -> list[F]:
    return [
        F("Type_of_Damping", "enum", off, enum=DAMPING_TYPES),
        F("Mass_Parameter", "f8", off + 1, "inf"),
        F("Stiffness_Parameter", "f8", off + 9, "inf"),
        F("Period_1", "f8", off + 17, "inf"),
        F("Damping_Ratio_1", "f8", off + 25, "inf"),
        F("Period_2", "f8", off + 33, "inf"),
        F("Damping_Ratio_2", "f8", off + 41, "inf"),
        F("Is_Tangent_Stiffness", "bool", off + 49, "inf"),
    ]


ELFRM_SIZE = 355
ELFRM = [
    F("Element_name", "wstr", 0, size=128),
    F("Section", "wstr", 129, size=128),
    F("Parameter0", "f8", 257),
    F("Parameter1", "f8", 265),
    F("Parameter2", "f8", 273),
    F("Parameter3", "f8", 281),
    F("Parameter4", "f8", 289, "inf"),
] + _damping(297) + [
    F("Element_Mass", "f8", 347, "inf"),
]
# Period_1/Period_2 = -1.0 matched exactly at @314/@330 for elfrm; mark verified.
ELFRM = [F(f.name, f.kind, f.off, "ok", f.size, f.enum, f.note)
         if f.name in ("Period_1", "Period_2") else f for f in ELFRM]

LINLINK_SIZE = 226
LINLINK = [F("Element_name", "wstr", 0, size=128)] + [
    F(f"Damping_Parameter_{k}", "f8", 128 + 8 * k, "ok" if k >= 2 else "inf",
      note="(XML tag name; parameters 0 and 1 always equal in sample)" if k < 2 else "(XML tag name)")
    for k in range(6)
] + _damping(176)

LMASS_SIZE = 226
LMASS = [F("Element_name", "wstr", 0, size=128)] + [
    F(f"Mass_{k}", "f8", 128 + 8 * k, "ok" if k == 5 else "inf",
      note="masses 0/1 equal and 2-4 zero in sample") for k in range(6)
] + _damping(176)

# (class kind, count field name in PROJECT, record size, layout) in block order
CLASS_KINDS = [
    ("elfrm", "No_of_elfrm_Classes", ELFRM_SIZE, ELFRM),
    ("linLink", "No_of_linLink_Classes", LINLINK_SIZE, LINLINK),
    ("lmass", "No_of_lmass_Classes", LMASS_SIZE, LMASS),
]

# --------------------------------------------------------------------------
# Block 7: constraints, variable size: 140 + 128 * No_Slave_Nodes.
CONSTRAINT_TYPES = {0: "Rigid_Diaphragm", 1: "Rigid_Link"}
DIAPHRAGM_TYPES = {0: "XYplane"}
CONSTRAINT = [
    F("Constraint_Type", "enum", 0, enum=CONSTRAINT_TYPES),
    F("Master_Node", "wstr", 1, size=128),
    F("Diaphragm_Type", "enum", 129, enum=DIAPHRAGM_TYPES),
    F("DOF_0", "bool", 130),
    F("DOF_1", "bool", 131),
    F("DOF_2", "bool", 132),
    F("DOF_3", "bool", 133, "inf", note="DOF 3-5 always equal in sample"),
    F("DOF_4", "bool", 134, "inf", note="DOF 3-5 always equal in sample"),
    F("DOF_5", "bool", 135, "inf", note="DOF 3-5 always equal in sample"),
    F("No_Slave_Nodes", "i4", 136),
]
CONSTRAINT_FIXED = 140

# --------------------------------------------------------------------------
# Block 10: point loads, 270 bytes per record.
LOAD_SIZE = 270
LOAD_CATEGORIES = {0: "Permanent Load", 1: "Dynamic Time-history Load"}
LOAD_DIRECTIONS = {0: "x", 1: "y", 2: "z"}
LOAD_TYPES = {0: "force", 2: "acceleration"}
LOAD = [
    F("Category", "enum", 0, enum=LOAD_CATEGORIES),
    F("Node", "wstr", 1, size=128),
    F("Direction", "enum", 129, enum=LOAD_DIRECTIONS),
    F("Load_Type", "enum", 133, enum=LOAD_TYPES),
    F("Load_Value", "f8", 134),
    F("Curve_Name", "wstr", 142, size=128),
]


# --------------------------------------------------------------------------
# Block 3: sections.  Records follow each other; the record size depends on
# the section type, so the block can only be walked while every type met so
# far has a known size.
SECTION_SIZES = {"rcrs": 25781, "rcars": 25709}
SECTION = [
    F("Name", "wstr", 0, size=128),
    F("Type", "sstr", 128, size=17),
    F("Material_ID0", "wstr", 145, size=128),
    F("Material_ID1", "wstr", 273, size=128),
    F("Material_ID2", "wstr", 401, size=128),
    F("Dimension_ID0", "f8", 913),
    F("Dimension_ID1", "f8", 921),
    F("Dimension_ID2", "f8", 929),
]
# Block 2: materials, No_Mats records of MATERIAL_SIZE bytes.  Properties are
# an f8 array from @145; slots past the material's property count hold
# uninitialised memory.  The count is not located in the record: it is taken
# per material type from the XML Number_of_Material_Properties of the samples.
MATERIAL_SIZE = 1099
MATERIAL = [
    F("Name", "wstr", 0, size=128),
    F("Type", "sstr", 128, size=17),
    F("MeanStrength", "f8", 955),
    F("LBStrength", "f8", 963),
]
MATERIAL_PROPS_OFF = 145
MATERIAL_PROP_COUNT = {"stl_mp": 10, "con_ma": 5}


def material_fields(typ: str) -> list[F]:
    n = MATERIAL_PROP_COUNT.get(typ, 0)
    props = [F(f"MaterialProperty{k}", "f8", MATERIAL_PROPS_OFF + 8 * k) for k in range(n)]
    return MATERIAL[:2] + props + MATERIAL[2:]


# Longitudinal reinforcement: (pattern type, number of bars, bar diameter)
# int32 triplets from @1033.  Verified on rcrs (S52, 549 sections: types 3/4/1)
# and rcars (probes: types 8/9/10) with different values.  Every sample has
# exactly three patterns and the bytes after the third are uninitialised; where
# the pattern count is stored is not known, so three are always read.
_REINF_NOTE = "three patterns are read: every sample has three; the pattern count is not located yet"
SECTION_REINF = [
    F(f"Reinf_Pattern{k}/{name}", "i4", 1033 + 12 * k + 4 * j,
      "ok", note=_REINF_NOTE if j == 0 else "")
    for k in range(3) for j, name in enumerate(("ReinfPatternType", "Number_of_Bars", "BarDimension"))
]
# Fields at a fixed distance from the END of the record (the record sizes of
# rcrs and rcars differ by 72 bytes somewhere in between; these fields sit at
# the same distance from the end in both).  (name, kind, bytes before the
# end, status, note).  "inf": every sample has the same value.
SECTION_TAIL = [
    ("Transverse_Reinf_Pattern0/TransReinfType", "i4", 468, "inf", ""),
    ("Transverse_Reinf_Pattern0/NoBars22", "i4", 464, "inf", "NoBars22 and NoBars33 are equal in every sample"),
    ("Transverse_Reinf_Pattern0/NoBars33", "i4", 460, "inf", "NoBars22 and NoBars33 are equal in every sample"),
    ("Transverse_Reinf_Pattern0/Trans_Bar_Dimension", "i4", 456, "inf", ""),
    ("Transverse_Reinf_Pattern0/Trans_Bar_Spacing", "f8", 452, "ok", ""),
    ("FRP_Thickness", "f8", 209, "inf", ""),
    ("FRP_Ef", "f8", 201, "inf", "FRP_Ef and FRP_ffu are equal in every sample"),
    ("FRP_ffu", "f8", 193, "inf", "FRP_Ef and FRP_ffu are equal in every sample"),
    ("FRP_efu", "f8", 185, "inf", ""),
    ("FRP_Spacing", "f8", 138, "ok", ""),
    ("FRP_Width", "f8", 130, "ok", ""),
    ("FRP_Angle", "f8", 122, "inf", ""),
    ("FRP_Radius", "f8", 109, "ok", ""),
    ("Conf_Region_0_Conf_Factor", "f8", 91, "inf", ""),
    ("Conf_Region_1_Conf_Factor", "f8", 83, "ok", ""),
    ("ShearCap_2_2", "f8", 24, "ok", ""),
    ("ShearCap_3_3", "f8", 16, "ok", ""),
]


def section_fields(typ: str) -> list[F]:
    """All decoded fields of a section record of a known type, in record order."""
    size = SECTION_SIZES[typ]
    tail = [F(n, k, size - d, s, note=nt) for n, k, d, s, nt in SECTION_TAIL]
    return SECTION + SECTION_REINF + tail


# XML tag paths of the section fields (for the parity tests and the XML reader)
SECTION_XML_GROUP = {
    "Material_": "Sections_Materials/", "Dimension_": "Section_Dimensions/",
    "Reinf_Pattern": "Reinforcement_Patterns/", "Transverse_": "Transverse_Reinforcement/",
    "FRP_": "FRP_wrapping/", "Conf_Region": "Confinement_Data/Confinement_Regions/",
    "ShearCap": "Shear_Capacity/",
}


def section_xml_key(name: str) -> str:
    for pre, grp in SECTION_XML_GROUP.items():
        if name.startswith(pre):
            return grp + name
    return name


# Section types drawn in the extruded view: Dimension_ID0 is the height,
# measured along the element's section "height direction" (see
# section_direction in reader.py), Dimension_ID1 the width.
SECTION_SHAPES = {"rcrs": "rect", "rcars": "rect"}

# Element orientation (verified on S52: 3,000+ wall rigid links end exactly at
# +-height/2 along this direction, and slab strips / beams get their width
# horizontal): the point at Project_Element_X1_orient minus node 2 is a unit
# reference vector (+X for vertical members, +Z otherwise); the
# "deg=<angle>" orientation rotates it about the element axis (node 1 -> 2).
# The result is the direction of the section height.  The sign of the
# rotation is not verified (it does not matter for symmetric sections).


def height_direction(p1, p2, q, orient: str):
    """Unit direction of the section height, and a note (None if undefined).

    p1, p2: element end coordinates; q: the orientation point
    (Project_Element_X1_orient...); orient: Project_Element_node1_orient.
    """
    ax = [b - a for a, b in zip(p1, p2)]
    n = math.sqrt(sum(t * t for t in ax))
    if n == 0:
        return None, "zero-length element"
    ax = [t / n for t in ax]
    v = [a - b for a, b in zip(q, p2)]
    dv = sum(x * y for x, y in zip(v, ax))
    v = [a - ax[k] * dv for k, a in enumerate(v)]          # normal to the axis
    nv = math.sqrt(sum(t * t for t in v))
    if nv < 1e-9:
        return None, "orientation point lies on the element axis"
    v = [t / nv for t in v]
    deg = 0.0
    note = "orientation rule derived from the samples (see NOTES.md)"
    if orient.startswith("deg="):
        try:
            deg = float(orient[4:])
        except ValueError:
            note = f"orientation {orient!r} not understood; angle 0 used"
    else:
        note = f"orientation {orient!r} is not an angle; the stored orientation point is used unrotated"
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    w = [ax[1] * v[2] - ax[2] * v[1], ax[2] * v[0] - ax[0] * v[2], ax[0] * v[1] - ax[1] * v[0]]
    h = [c * a + s * b for a, b in zip(v, w)]
    return tuple(0.0 if abs(t) < 1e-12 else t for t in h), note
