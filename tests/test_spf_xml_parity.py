"""Parity tests: every decoded .spf field must equal the XML export of the same model.

Pairs are looked up in tests/data/pairs/ (and in the directory named by the
SEISMOVIEW_PAIRS environment variable): ``NAME.spf`` next to ``NAME.xml`` or
``NAME.xml.zip``.  Model files are private and are not committed (see .gitignore);
tests are skipped when no pair is present.
"""

from __future__ import annotations

import os
import math
import re
import struct
from pathlib import Path

import pytest

from seismoview import ssxml
from seismoview.spf import layout as L
from seismoview.spf.reader import SpfFile

HERE = Path(__file__).parent


def find_pairs() -> list[tuple[Path, Path]]:
    dirs = [HERE / "data" / "pairs"]
    if os.environ.get("SEISMOVIEW_PAIRS"):
        dirs.append(Path(os.environ["SEISMOVIEW_PAIRS"]))
    pairs = []
    for d in dirs:
        if not d.is_dir():
            continue
        for spf in sorted(d.glob("*.spf")):
            for cand in (spf.with_suffix(".xml"), spf.with_suffix(".xml.zip"), spf.with_suffix(".zip")):
                if cand.exists():
                    pairs.append((spf, cand))
                    break
    return pairs


PAIRS = find_pairs()
pytestmark = pytest.mark.skipif(not PAIRS, reason="no .spf/.xml pairs in tests/data/pairs")

_cache: dict = {}


@pytest.fixture(scope="module", params=PAIRS or [None], ids=lambda p: p[0].stem if p else "none")
def pair(request):
    spf, xml = request.param
    if spf not in _cache:
        _cache[spf] = (SpfFile(str(spf)), ssxml.parse(str(xml)))
    return _cache[spf]


# ------------------------------------------------------------------ helpers
_NUM = re.compile(r"^-?\d*\.?(\d*)(?:[eE]([+-]?\d+))?$")


def tolerance(text: str) -> float:
    """Half a unit in the last digit written in the XML."""
    m = _NUM.match(text.strip())
    if not m:
        raise ValueError(text)
    dec = len(m.group(1))
    exp = int(m.group(2) or 0)
    return 0.5 * 10 ** (exp - dec) * 1.000001


def same(value, text: str) -> bool:
    if isinstance(value, bool):
        return text == ("true" if value else "false")
    if isinstance(value, float):
        x = float(text)
        return abs(value - x) <= max(tolerance(text), abs(x) * 1e-12)
    if isinstance(value, int):
        return text.strip() == str(value)
    return value == text


def check_fields(data: bytes, base: int, fields: list[L.F], xml: dict, keymap, where: str, errors: list):
    for f in fields:
        key = keymap(f.name)
        if key is None or key not in xml:
            continue
        v = L.decode(data, base, f)
        if not same(v, xml[key]):
            errors.append(f"{where}: {f.name} (@{f.off}) = {v!r}, XML {key} = {xml[key]!r}")


def assert_no_errors(errors: list, what: str):
    assert not errors, f"{len(errors)} {what} mismatches, first: " + "; ".join(errors[:10])


# ------------------------------------------------------------------ tests
# Values that really differ between the two files of a pair (checked in the raw
# bytes), keyed by the .spf file name: (value in the .spf, value in the .xml).
# S78_TH_base: the .spf was saved by Build 5, the XML says Build 2, and the
# .spf stores the weight unit as "KN/m3".
KNOWN_DIFFERENCES = {
    "S78_TH_base": {"Build": ("5", "2"), "Weight_Unit": ("KN/m3", "kN/m3")},
}


def known_difference(spf, key, a, b) -> bool:
    d = KNOWN_DIFFERENCES.get(Path(spf.path).stem, {})
    return key in d and (str(a), str(b)) == d[key]


def test_header(pair):
    spf, x = pair
    for k in ("Version", "Release", "Build", "Version_No"):
        assert str(spf.header[k]) == x.program[k] or known_difference(spf, k, spf.header[k], x.program[k]), k
    assert spf.header["Program_ID"] == x.program["Program_ID"]
    assert spf.header["VerifyProgramID"] == x.program["VerifyProgramID"]


def states_differ(spf, x) -> bool:
    """True when the .spf and the .xml were saved from different model states.

    Seen in the probe pairs: the .spf has Analysis_Type 5 and no point loads,
    the .xml Analysis_Type 1 with time-history loads.  Point loads cannot be
    compared then.
    """
    return not same(spf.project["Analysis_Type"], x.project["Analysis_Type"])


def test_project_counts(pair):
    spf, x = pair
    skip = {"Analysis_Type", "NoLod"} if states_differ(spf, x) else set()
    for k, v in spf.project.items():
        if k not in skip:
            assert same(v, x.project[k]), k


def test_units(pair):
    spf, x = pair
    for k, v in spf.units.items():
        assert same(v, x.units[k]) or known_difference(spf, k, v, x.units[k]), k


def test_blocks_are_contiguous(pair):
    spf, _ = pair
    assert spf.blocks[0].start == L.HEADER_SIZE
    for a, b in zip(spf.blocks, spf.blocks[1:]):
        assert a.end == b.start
        assert b.num > a.num
    assert spf.blocks[-1].end == len(spf.data)


def node_key(name: str) -> str:
    m = re.match(r"Fixed_Dir_(\d)", name)
    if m:
        return f"Fixed_Directions/Is_Fixed_Dir_{m.group(1)}"
    return name


def test_nodes(pair):
    spf, x = pair
    assert len(spf.node_off) == len(x.nodes)
    errors: list = []
    for i, (o, xn) in enumerate(zip(spf.node_off, x.nodes)):
        check_fields(spf.data, o, L.NODE, xn, node_key, f"node {i}", errors)
    assert_no_errors(errors, "node")


def elem_key(name: str) -> str:
    if name.startswith("Release_"):
        return "ElementReleases/" + name
    return name


def test_elements(pair):
    spf, x = pair
    assert len(spf.elem_off) == len(x.elements)
    errors: list = []
    for i, (o, xe) in enumerate(zip(spf.elem_off, x.elements)):
        nnodes = len(ssxml.element_node_names(xe))
        fields = [f for f in L.ELEM if not re.match(r"Project_Element_(node|[XYZ])(\d)$", f.name)
                  or int(re.search(r"(\d)$", f.name).group(1)) <= nnodes]
        check_fields(spf.data, o, fields, xe, elem_key, f"element {i}", errors)
        names = spf.elem_node_names[i]
        if names != ssxml.element_node_names(xe):
            errors.append(f"element {i}: nodes {names} != XML {ssxml.element_node_names(xe)}")
    assert_no_errors(errors, "element")


def test_element_types_and_node_counts(pair):
    spf, x = pair
    for t, xe in zip(spf.elem_type, x.elements):
        if t in L.ELEM_TYPES:
            kind = x.classes[xe["Project_Element_class"]][0]
            assert L.ELEM_TYPES[t] == kind
            assert L.ELEM_NODE_COUNT[t] == len(ssxml.element_node_names(xe))


def class_key(name: str) -> str:
    if name in ("Type_of_Damping", "Mass_Parameter", "Stiffness_Parameter", "Period_1", "Damping_Ratio_1",
                "Period_2", "Damping_Ratio_2", "Is_Tangent_Stiffness"):
        return "Damping_Pattern/" + name
    if name.startswith("Damping_Parameter_"):
        return "Damping_Parameters/" + name
    if name.startswith("Mass_"):
        return "masses/" + name
    return name


def test_element_classes(pair):
    spf, x = pair
    if spf.block_status.get(4) != "decoded":
        pytest.skip("element class block contains class types not decoded yet")
    assert set(spf.classes) == set(x.classes)
    errors: list = []
    for name, (kind, o) in spf.classes.items():
        xkind, xf = x.classes[name]
        assert kind == xkind, name
        _, lay = spf.class_layout(kind)
        check_fields(spf.data, o, lay, xf, class_key, f"class {name}", errors)
    assert_no_errors(errors, "class")


def test_constraints(pair):
    spf, x = pair
    assert len(spf.constraints) == len(x.constraints)
    errors: list = []
    for i, (o, xc) in enumerate(zip(spf.constraints, x.constraints)):
        check_fields(spf.data, o, L.CONSTRAINT, xc,
                     lambda n: "Constrained_DOFS/" + n if n.startswith("DOF_") else n, f"constraint {i}", errors)
        master, slaves = spf.constraint_nodes(o)
        if slaves != xc["_slaves"]:
            errors.append(f"constraint {i}: slave nodes differ")
        n = struct.unpack_from("<i", spf.data, o + 136)[0]
        if str(n) != xc["No_Slave_Nodes"]:
            errors.append(f"constraint {i}: slave count {n} != {xc['No_Slave_Nodes']}")
    assert_no_errors(errors, "constraint")


def test_point_loads(pair):
    spf, x = pair
    if states_differ(spf, x):
        pytest.skip("the .spf and .xml were saved with different analysis types (and load sets)")
    assert len(spf.loads) == len(x.loads)
    errors: list = []
    for i, (o, xl) in enumerate(zip(spf.loads, x.loads)):
        check_fields(spf.data, o, L.LOAD, xl, lambda n: n, f"load {i}", errors)
    assert_no_errors(errors, "load")


def test_sections(pair):
    spf, x = pair
    assert len(spf.sections) == len(x.sections), spf.block_status.get(3)
    errors: list = []
    for (name, (typ, o)), xs in zip(spf.sections.items(), x.sections):
        assert name == xs["Name"]
        check_fields(spf.data, o, L.section_fields(typ), xs, L.section_xml_key, f"section {name}", errors)
    assert_no_errors(errors, "section")


def test_section_fields_all_in_xml(pair):
    """Every decoded section field has an XML counterpart (so test_sections checks it)."""
    spf, x = pair
    for (typ, _o), xs in zip(spf.sections.values(), x.sections):
        missing = [f.name for f in L.section_fields(typ) if L.section_xml_key(f.name) not in xs]
        assert not missing, missing


def test_materials(pair):
    spf, x = pair
    assert spf.block_status.get(2) == "decoded"
    assert list(spf.materials) == [xm["Name"] for xm in x.materials]
    errors: list = []
    for (name, (typ, o)), xm in zip(spf.materials.items(), x.materials):
        assert typ == xm["Type"]
        assert L.MATERIAL_PROP_COUNT[typ] == int(xm["Number_of_Material_Properties"])
        check_fields(spf.data, o, L.material_fields(typ), xm, lambda n: n, f"material {name}", errors)
    assert_no_errors(errors, "material")


def test_section_orientation_matches_xml_orient_point(pair):
    """The reference vector is node 2 -> orientation point, as in the XML."""
    spf, x = pair
    for i, (o, xe) in enumerate(zip(spf.elem_off, x.elements)):
        if spf.elem_type[i] != 4:
            continue
        q = [float(xe[f"Project_Element_{a}1_orient"]) for a in "XYZ"]
        p2 = [float(xe[f"Project_Element_{a}2"]) for a in "XYZ"]
        v = [a - b for a, b in zip(q, p2)]
        h, _ = spf.section_direction(o)
        deg = float(xe["Project_Element_node1_orient"][4:])
        dot = sum(a * b for a, b in zip(h, v)) / max(1e-12, sum(t * t for t in v) ** 0.5)
        assert abs(dot - math.cos(math.radians(deg))) < 1e-3, (i, deg, h, v)


@pytest.mark.parametrize("pair_paths", PAIRS, ids=lambda p: p[0].stem)
def test_viewer_overlays_same_from_spf_and_xml(pair_paths):
    """Supports, constraints, loads, releases and extruded shapes drawn from the
    .spf must equal those drawn from the XML of the same model."""
    from seismoview.spf import load_spf
    spf_path, xml_path = pair_paths
    a, b = load_spf(str(spf_path)), ssxml.load_ssxml(str(xml_path))
    assert a.supports == b.supports
    assert a.constraints == b.constraints
    assert a.releases == b.releases
    assert a.end_offsets == b.end_offsets
    assert a.solid.keys() == b.solid.keys()
    for k, (pa, da) in a.solid.items():
        pb, db = b.solid[k]
        assert max(abs(x - y) for x, y in zip(da, db)) < 1e-3, k
        for dim in ("h", "b"):
            assert abs(a.profiles[pa][dim] - b.profiles[pb][dim]) <= 1e-3 * max(1, b.profiles[pb][dim]), k
    if not states_differ(SpfFile(str(spf_path)), ssxml.parse(str(xml_path))):
        assert [(n, d, c) for n, d, _, c in a.loads] == [(n, d, c) for n, d, _, c in b.loads]


def _close(a, b) -> bool:
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_close(x, y) for x, y in zip(a, b))
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(a - b) <= 1e-4 * max(1.0, abs(b))
    return a == b


@pytest.mark.parametrize("pair_paths", PAIRS, ids=lambda p: p[0].stem)
def test_definitions_same_from_spf_and_xml(pair_paths):
    """Sections, element classes and materials (Definitions tab) agree between .spf and XML."""
    from seismoview.spf import load_spf
    spf_path, xml_path = pair_paths
    a, b = load_spf(str(spf_path)), ssxml.load_ssxml(str(xml_path))
    for kind in ("section", "class", "material"):
        da, db = a.defs[kind], b.defs[kind]
        assert da["cols"] == db["cols"]
        assert da["names"] == db["names"], kind
        bad = [n for n, ra, rb in zip(da["names"], da["rows"], db["rows"]) if not _close(ra, rb)]
        assert not bad, (kind, bad[:5])
    assert a.elem_class == b.elem_class
    assert a.elem_section == b.elem_section
    assert a.section_materials == b.section_materials
    assert all(min(x, 0) == min(y, 0) for x, y in zip(a.section_profile, b.section_profile))
