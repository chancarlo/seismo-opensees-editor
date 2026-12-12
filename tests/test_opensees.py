import os
from pathlib import Path

import pytest

pytest.importorskip("openseespy.opensees")

from seismoview.opensees.runner import load_opensees  # noqa: E402

DATA = Path(__file__).parent / "data" / "opensees"


def test_stop_mode_reads_model_before_first_analysis():
    m = load_opensees(str(DATA / "frame3d.py"), mode="stop")
    assert len(m.node_names) == 10 and len(m.elem_names) == 11
    assert "300" not in m.node_names            # defined after analyze()
    assert set(m.elem_types) == {"ForceBeamColumn3d", "ElasticBeam3d", "Truss", "ShellMITC4", "ZeroLength"}
    assert m.elem_nodes[m.elem_names.index("31")] == [m.node_names.index(t) for t in ("11", "12", "14", "13")]
    assert any("stopped at the first analysis command (analyze)" in w for w in m.warnings)


def test_skip_mode_runs_to_end():
    m = load_opensees(str(DATA / "frame3d.py"), mode="skip")
    assert "300" in m.node_names and "51" in m.elem_names


def test_geomtransf_vector_is_kept():
    m = load_opensees(str(DATA / "frame3d.py"))
    secs = m.details("element", m.elem_names.index("11"))
    gt = [s for s in secs if s["title"] == "geomTransf 2"][0]
    assert gt["rows"][0]["v"] == "geomTransf('Linear', 2, 0.0, 0.0, 1.0)"


def test_recorder_not_created():
    load_opensees(str(DATA / "frame3d.py"), mode="skip")
    assert not (DATA / "SHOULD_NOT_EXIST.out").exists()


def test_2d_star_import_helper_module_and_relative_file():
    m = load_opensees(str(DATA / "portal2d.py"))
    assert m.ndm == 2 and m.up == "y"
    assert len(m.node_names) == 4 and m.elem_types == ["ElasticBeam2d"] * 3
    assert m.coords[6:9] == [0.0, 3.5, 0.0]
    assert any("eigen" in w for w in m.warnings)


def test_timeout_keeps_partial_model(tmp_path):
    script = tmp_path / "loop.py"
    script.write_text("import openseespy.opensees as ops\nops.wipe()\nops.model('basic','-ndm',2,'-ndf',3)\n"
                      "ops.node(1,0,0)\nops.node(2,1,0)\nwhile True:\n    pass\n")
    m = load_opensees(str(script), timeout=2)
    assert m.node_names == ["1", "2"]
    assert any("time limit" in w for w in m.warnings)


def test_script_error_keeps_partial_model(tmp_path):
    script = tmp_path / "err.py"
    script.write_text("import openseespy.opensees as ops\nops.wipe()\nops.model('basic','-ndm',3,'-ndf',6)\n"
                      "ops.node(1,0,0,0)\nraise ValueError('boom')\n")
    m = load_opensees(str(script))
    assert m.node_names == ["1"]
    assert any("boom" in w for w in m.warnings)
    assert os.listdir(tmp_path) == ["err.py"]


def test_overlays_supports_constraints_loads_and_shapes():
    m = load_opensees(str(DATA / "overlays3d.py"))
    n = m.node_names.index
    e = m.elem_names.index
    assert dict(m.supports) == {n("1"): "111111", n("4"): "111000"}
    assert m.constraints == [("rigidLink beam", n("3"), [n("5")])]
    assert (n("2"), 0, 10.0, "load, pattern 1 (Plain)") in m.loads
    assert (n("2"), 2, -50.0, "load, pattern 1 (Plain)") in m.loads
    ground = [ld for ld in m.loads if ld[3].startswith("UniformExcitation")]
    assert sorted(ld[0] for ld in ground) == [n("1"), n("4")] and all(ld[1] == 0 for ld in ground)
    # circular fibre section from its patch, offset rectangle from its patch
    col = m.profiles[m.solid[e("1")][0]]
    assert col["shape"] == "circle" and abs(col["d"] - 0.6) < 1e-12
    beam = m.profiles[m.solid[e("3")][0]]
    assert beam["shape"] == "rect" and abs(beam["h"] - 0.6) < 1e-12 and abs(beam["b"] - 0.3) < 1e-12
    assert abs(beam["cy"] + 0.1) < 1e-12
    # local y = vecxz x local x: beam along +X with vecxz +Z -> local y = +Y
    assert m.solid[e("3")][1] == (0.0, 1.0, 0.0)
    assert m.end_offsets[e("3")] == (0.2, 0.0, 0.0, -0.2, 0.0, 0.0)
    assert m.releases[e("4")] == "0100"          # -releasez 2: Mz released at end J
    g = m.geometry()
    assert g["constraints"]["types"] == ["rigidLink beam"] and g["solid"]["elems"] == sorted(m.solid)
    assert m.details("constraint", 0)[0]["rows"][0]["v"] == "rigidLink('beam', 3, 5)"


def test_definitions_sections_materials_transformations():
    m = load_opensees(str(DATA / "overlays3d.py"))
    d = m.defs
    assert d["section"]["names"] == ["1", "2"] and d["section"]["rows"][0][0] == "Fiber"
    assert d["material"]["names"] == ["1"] and d["material"]["rows"][0][:2] == ["uniaxialMaterial", "Elastic"]
    assert d["class"]["names"] == ["1", "2"]
    assert m.section_materials == [[0], [0]]
    assert m.profiles[m.section_profile[0]]["shape"] == "circle"
    assert len(m.elem_class) == len(m.elem_names) and len(m.elem_section) == len(m.elem_names)
    titles = [s["title"] for s in m.details("section", 0)]
    assert "Patch, layer and fibre calls (1)" in titles and "Used by" in titles
    links = [r["link"] for s in m.details("element", 0) if s["title"] == "Definitions" for r in s["rows"]]
    assert ["section", 0] in links and ["class", 0] in links and ["material", 0] in links
