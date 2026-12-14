"""Smoke test of the browser viewer: views, ranges, plans, selection, definitions, checks.

Runs tests/ui_smoke.cjs in headless Chromium (the pre-installed Playwright); skipped
when node or Playwright is not available.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from spf_synth import ELEMS, NODES, build_stream, zip_bytes
from test_spf_xml_parity import PAIRS

HERE = Path(__file__).parent
NODE = shutil.which("node")


def _playwright() -> bool:
    if NODE is None:
        return False
    r = subprocess.run([NODE, "-e", "require('playwright')"], capture_output=True, cwd=HERE)
    return r.returncode == 0


pytestmark = pytest.mark.skipif(not _playwright(), reason="node with Playwright not available")


def run(model: Path, tmp_path: Path, elements: str = "", refe: str = "") -> dict:
    """elements: comma-separated element names whose Properties summary is read;
    refe: "<member type>:<E>:<element>" sets that type's first Reference E row, then reads the element."""
    out = tmp_path / "ui.json"
    args = [NODE, str(HERE / "ui_smoke.cjs"), str(model), str(out), elements, refe]
    subprocess.run(args, check=True, timeout=600, cwd=HERE)
    return json.loads(out.read_text())


def test_synthetic_portal(tmp_path):
    p = tmp_path / "portal.spf"
    p.write_bytes(zip_bytes(build_stream(NODES, ELEMS)))
    r = run(p, tmp_path)
    assert r["errors"] == []
    assert "nodes" in r["status"]
    assert r["all"].startswith(f"{len(ELEMS)} selected")
    assert "isolated" in r["isolated"] and "hidden" in r["hidden"] and "isolated" in r["back"]
    assert r["box"].startswith(f"{len(ELEMS)} selected")
    assert r["rangeAfterExit"].startswith("No range")


S52 = [p for p in PAIRS if p[0].stem == "S52_full_TH"]


@pytest.mark.skipif(not S52, reason="S52 sample not present")
def test_s52(tmp_path):
    r = run(S52[0][0], tmp_path, "WL5")
    assert r["errors"] == []
    assert len(r["levels"]) == 35 and r["levels"][0] == ["Base", "-2"]
    # levels tab: top level first, inputs only while editing; plan picker in the toolbar
    assert r["levelsTopFirst"][0] == 34 and r["levelsTopFirst"][-1] == 0
    assert r["editInputs"] == 35 and r["pickerOptions"] == 36
    assert r["plan"][0] == "Plan" and "storey L9–L10" in r["plan"][1] and r["plan"][2].startswith("Clip")
    assert r["planProj"] == "ortho" and r["planStrip"] == "L10"
    assert "Wall pier" in r["planLegend"] and "Slab strip" not in r["planLegend"]
    assert r["planDown"].startswith("L9") and r["planPicked"].startswith("Base")
    # mouse: middle button pans (still a plan), left drag gives a 3D storey that PgDn keeps
    assert r["afterMiddle"] == "Plan" and r["afterDrag"] == ["3D storey", False]
    assert r["afterDragDown"] == "3D storey" and r["afterPlanTop"] == "Plan"
    assert r["stripAfterExit"] is True
    wall = r["elems"]["WL5"]
    assert wall["title"].startswith("Element WL5") and wall["raw"] == 1
    assert wall["heads"] == ["Member", "Stiffness (element class)", "Section", "Materials (of the section)", "Ends", "Nodes"]
    for words in ("size", "reference E", "derived", "releases"):
        assert words in wall["text"], words
    assert "=" in r["elevation"]
    assert r["rangeAfterExit"].startswith("No range")
    assert r["all"].startswith("18,154 selected")
    assert r["defTitle"].startswith("Section ") and r["defActions"][0].startswith("Select users")
    assert all(c.endswith(" 0") for c in r["checks"]), r["checks"]
    assert r["prefixRows"] == 13


S78 = [p for p in PAIRS if p[0].stem == "S78_TH_base"]


@pytest.mark.skipif(not S78, reason="S78 sample not present")
def test_s78_summaries(tmp_path):
    r = run(S78[0][0], tmp_path, "WL1,CL5062,BM5040,RA21085,LCS25185", "Beam:35.401:BM5040")
    assert r["errors"] == []
    wall, col, beam, arm, link = (r["elems"][n] for n in ("WL1", "CL5062", "BM5040", "RA21085", "LCS25185"))
    # suggested reference E: 35.4 GPa up to L19 for walls, columns and coupling beams
    assert "35.4 GPa" in wall["text"] and "Wall pier, up to L19" in wall["text"]
    assert "35.4 GPa" in col["text"] and "Column, up to L19" in col["text"]
    assert "Release_1\treleased" in beam["text"]
    assert "not shown: a rigid member" in arm["text"]
    assert "Coupling-beam shear link" in link["title"] and "stiffness, local y" in link["text"]
    rows = {(k, n) for k, _, n in r["refeRows"]}
    assert ("Wall pier", "1,656") in rows and ("Beam", "757") in rows
    # beams set to 35.401 GPa: BM5040's EA modifier becomes 1.00
    assert r["refeAfter"][0][2] == "1.00" and "35.4 GPa" in r["refeRowText"]
