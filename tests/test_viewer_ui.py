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


def run(model: Path, tmp_path: Path) -> dict:
    out = tmp_path / "ui.json"
    subprocess.run([NODE, str(HERE / "ui_smoke.cjs"), str(model), str(out)], check=True, timeout=600, cwd=HERE)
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
    r = run(S52[0][0], tmp_path)
    assert r["errors"] == []
    assert len(r["levels"]) == 35 and r["levels"][0] == ["Base", "-2"]
    assert r["plan"][0] == "Plan" and "storey below" in r["plan"][1] and r["plan"][2].startswith("Clip")
    assert r["planDown"].startswith("L9")
    assert "=" in r["elevation"]
    assert r["rangeAfterExit"].startswith("No range")
    assert r["all"].startswith("18,154 selected")
    assert r["defTitle"].startswith("Section ") and r["defActions"][0].startswith("Select users")
    assert all(c.endswith(" 0") for c in r["checks"]), r["checks"]
    assert r["prefixRows"] == 9
