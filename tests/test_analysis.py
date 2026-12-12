"""seismoview/web/analysis.js: member types, floor levels, grid lines, model checks."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from test_spf_xml_parity import PAIRS

HERE = Path(__file__).parent
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="node not installed")


def run(path: Path, up: str = "z") -> dict:
    out = subprocess.run([NODE, str(HERE / "analysis_dump.mjs"), str(path), up], capture_output=True, text=True,
                         check=True, timeout=600)
    return json.loads(out.stdout)


def frame(tmp_path: Path) -> Path:
    """Two storeys, 3 x 2 columns, beams in x at each floor, a zero-length link with
    its nodes apart, and a beam end attached to nothing else."""
    xyz, names = [], []
    def node(x, y, z):
        xyz.extend([x, y, z]); names.append(f"n{len(names)}"); return len(names) - 1
    grid = {}
    for k, z in enumerate((0.0, 3.0, 6.5)):
        for i, x in enumerate((0.0, 5.0, 10.0)):
            for j, y in enumerate((0.0, 4.0)):
                grid[i, j, k] = node(x, y, z)
    enames, conn, offs, types = [], [], [0], []
    def elem(name, ns, t=0):
        enames.append(name); conn.extend(ns); offs.append(len(conn)); types.append(t)
    for i in range(3):
        for j in range(2):
            for k in range(2):
                elem(f"C{i}{j}{k}", [grid[i, j, k], grid[i, j, k + 1]])
    for k in (1, 2):
        for j in range(2):
            for i in range(2):
                elem(f"B{i}{j}{k}", [grid[i, j, k], grid[i + 1, j, k]])
    a, b = node(10.0, 0.0, 3.0), node(10.0, 0.1, 3.0)
    elem("L1", [a, b], 1)
    free = node(12.0, 0.0, 6.5)
    elem("B_cantilever", [grid[2, 0, 2], free])
    sup = [grid[i, j, 0] for i in range(3) for j in range(2)]
    g = {"nodes": {"names": names, "xyz": xyz},
         "elements": {"names": enames, "type": types, "types": ["elasticBeamColumn", "zeroLength"],
                      "offsets": offs, "conn": conn},
         "supports": {"node": sup, "fix": ["111111"] * len(sup)},
         "constraints": {"type": [], "types": [], "master": [], "offsets": [0], "slaves": []},
         "masses": {"node": [], "value": []}, "solid": {"elems": [], "prof": [], "dir": [], "profiles": []}}
    p = tmp_path / "frame.json"
    p.write_text(json.dumps(g))
    return p


def test_synthetic_frame(tmp_path):
    r = run(frame(tmp_path))
    assert r["kinds"]["Column"] == [12, 12] and r["kinds"]["Beam"] == [9, 9] and r["kinds"]["Link"] == [1, 1]
    assert r["level_source"] == "horizontal members"
    assert [(lv["name"], lv["z"]) for lv in r["levels"]] == [("Base", 0.0), ("L1", 3.0), ("L2", 6.5)]
    assert sorted((g["axis"], g["v"]) for g in r["grids"]) == [(0, 0.0), (0, 5.0), (0, 10.0), (1, 0.0), (1, 4.0)]
    assert r["checks"]["Links whose two nodes do not coincide"] == [20]
    assert r["checks"]["Element ends attached to nothing else"] == [20, 21]
    assert len(r["checks"]["Element names that match no prefix"]) == 22
    assert r["cut"] == [[-1, -0.5, 1], [1, -0.5, 1], [1, 0.5, 1], [-1, 0.5, 1]]
    assert r["prefix"] == [True, False, True, True]


S52 = [p for p in PAIRS if p[0].stem == "S52_full_TH"]


@pytest.mark.skipif(not S52, reason="S52 sample not present")
def test_s52_member_types_and_levels():
    r = run(S52[0][0])
    assert r["kinds"] == {"Wall pier": [2352, 0], "Column": [446, 0], "Beam": [745, 0],
                          "Coupling / transfer beam": [1793, 0], "Slab strip": [10086, 0], "Rigid arm": [1502, 0],
                          "Rigid frame": [20, 0], "Shear link": [1176, 0], "Floor mass": [34, 0]}
    assert r["level_source"] == "rigid diaphragms"
    zs = [lv["z"] for lv in r["levels"]]
    assert len(zs) == 35 and zs[0] == -2.0 and r["levels"][0]["name"] == "Base"
    assert zs[1:4] == pytest.approx([2.0, 7.0, 12.0]) and zs[-1] == pytest.approx(137.0)
    # wall splits between floors are not levels
    assert not any(abs(z - 4.5) < 0.01 or abs(z) < 0.01 for z in zs)
    assert all(not v for v in r["checks"].values())
