"""The browser parser (seismoview/web/local/*.js) must give the same model as the Python reader."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from seismoview.loader import load_model

from spf_synth import ELEMS, NODES, build_stream, zip_bytes
from test_spf_xml_parity import PAIRS

HERE = Path(__file__).parent
ROOT = HERE.parent
NODE = shutil.which("node")


def test_layout_js_is_up_to_date():
    import importlib.util
    spec = importlib.util.spec_from_file_location("export_layout_js", ROOT / "tools" / "export_layout_js.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert (ROOT / "seismoview/web/local/layout.js").read_text(encoding="utf-8") == mod.render(), \
        "run: python tools/export_layout_js.py"


def strip(sections):
    """Compare titles, keys, values and statuses (notes are formatted differently)."""
    out = []
    for s in sections:
        rows = [] if s["title"].startswith("Point loads") else [(r["k"], r["v"], r["s"]) for r in s["rows"]]
        out.append((s["title"], rows))
    return json.loads(json.dumps(out))


def compare(path: Path, tmp_path: Path, nodes: list, elems: list):
    out = tmp_path / "js.json"
    subprocess.run([NODE, str(HERE / "js_dump.mjs"), str(path), str(out),
                    ",".join(map(str, nodes)), ",".join(map(str, elems))], check=True, timeout=300)
    js = json.loads(out.read_text())
    m = load_model(str(path))
    py = json.loads(json.dumps(m.geometry()))
    for k in ("nodes", "elements", "ndm", "up"):
        assert js["geo"][k] == py[k], k
    assert js["geo"]["warnings"] == py["warnings"]
    assert [r["k"] for r in js["geo"]["info"]] == [r["k"] for r in py["info"]]
    for i in nodes:
        assert strip(js["nodes"][str(i)]) == strip(m.details("node", i)), f"node {i}"
    for i in elems:
        assert strip(js["elements"][str(i)]) == strip(m.details("element", i)), f"element {i}"
    for name, fn in m.extra_tables.items():
        assert strip(js["tables"][name]) == strip(fn()), name


@pytest.mark.skipif(NODE is None, reason="node not installed")
def test_js_matches_python_synthetic(tmp_path):
    p = tmp_path / "m.spf"
    p.write_bytes(zip_bytes(build_stream(NODES, ELEMS + [("X1", 99, ["n1", "n2", "n3"])])))
    compare(p, tmp_path, [0, 1, 2, 3], [0, 1, 2, 3, 4, 5])


@pytest.mark.skipif(NODE is None or not PAIRS, reason="node or .spf/.xml pairs missing")
@pytest.mark.parametrize("pair", PAIRS, ids=lambda p: p[0].stem)
def test_js_matches_python_on_pairs(pair, tmp_path):
    spf, _ = pair
    compare(spf, tmp_path, [0, 1, 2, 5000, 13159], [0, 1, 100, 16944, 17000, 18153])
