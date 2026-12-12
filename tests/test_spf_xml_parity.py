"""Parity tests: every decoded .spf field must equal the XML export of the same model.

Pairs are looked up in tests/data/pairs/ (and in the directory named by the
SEISMOVIEW_PAIRS environment variable): ``NAME.spf`` next to ``NAME.xml`` or
``NAME.xml.zip``.  Model files are private and are not committed (see .gitignore);
tests are skipped when no pair is present.
"""

from __future__ import annotations

import os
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
def test_header(pair):
    spf, x = pair
    for k in ("Version", "Release", "Build", "Version_No"):
        assert str(spf.header[k]) == x.program[k]
    assert spf.header["Program_ID"] == x.program["Program_ID"]
    assert spf.header["VerifyProgramID"] == x.program["VerifyProgramID"]


def test_project_counts(pair):
    spf, x = pair
    for k, v in spf.project.items():
        assert same(v, x.project[k]), k


def test_units(pair):
    spf, x = pair
    for k, v in spf.units.items():
        assert same(v, x.units[k]), k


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
    assert len(spf.loads) == len(x.loads)
    errors: list = []
    for i, (o, xl) in enumerate(zip(spf.loads, x.loads)):
        check_fields(spf.data, o, L.LOAD, xl, lambda n: n, f"load {i}", errors)
    assert_no_errors(errors, "load")
