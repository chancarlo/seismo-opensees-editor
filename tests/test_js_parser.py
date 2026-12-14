"""The browser parser (seismoview/web/local/*.js) must give the same model as the Python reader."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from seismoview.loader import load_model
from seismoview.server import clean

from spf_synth import ELEMS, NODES, build_stream, zip_bytes
from test_spf_xml_parity import PAIRS

HERE = Path(__file__).parent
ROOT = HERE.parent
NODE = shutil.which("node")


def _has_playwright() -> bool:
    if NODE is None:
        return False
    return subprocess.run([NODE, "-e", "require('playwright')"], capture_output=True, cwd=HERE).returncode == 0


HAS_PLAYWRIGHT = _has_playwright()


def test_layout_js_is_up_to_date():
    import importlib.util
    spec = importlib.util.spec_from_file_location("export_layout_js", ROOT / "tools" / "export_layout_js.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert (ROOT / "seismoview/web/local/layout.js").read_text(encoding="utf-8") == mod.render(), \
        "run: python tools/export_layout_js.py"


def strip(sections):
    """Compare titles, keys, values and statuses (notes are formatted differently)."""
    sections = clean(sections)
    out = []
    for s in sections:
        rows = [] if s["title"].startswith("Point loads") else [(r["k"], r["v"], r["s"]) for r in s["rows"]]
        out.append((s["title"], rows))
    return json.loads(json.dumps(out), parse_int=_num)


def _num(text):
    """JSON integers as Python ints, except those that only a double can hold:
    JS writes e.g. -6.104650625426286e19 as -61046506254262860000."""
    v = int(text)
    return float(v) if abs(v) > 2 ** 53 else v


OVERLAY_KEYS = ("dofs", "supports", "constraints", "loads", "masses", "end_offsets", "releases")
DEF_KEYS = ("defs", "elem_class", "elem_section", "section_materials", "section_profile")


def compare(path: Path, tmp_path: Path, nodes: list, elems: list, cons=(0, 1, 5), loads=(0, 1, 5),
            browser: bool = False):
    out = tmp_path / "js.json"
    dumper = "js_dump_browser.cjs" if browser else "js_dump.mjs"
    subprocess.run([NODE, str(HERE / dumper), str(path), str(out),
                    ",".join(map(str, nodes)), ",".join(map(str, elems)),
                    ",".join(map(str, cons)), ",".join(map(str, loads))], check=True, timeout=600)
    js = json.loads(out.read_text())
    m = load_model(str(path))
    py = json.loads(json.dumps(m.geometry()))
    for k in ("nodes", "elements", "ndm", "up") + OVERLAY_KEYS + DEF_KEYS:
        assert js["geo"][k] == py[k], k
    a, b = js["geo"]["solid"], py["solid"]
    assert (a["elems"], a["prof"], a["profiles"], a["note"]) == (b["elems"], b["prof"], b["profiles"], b["note"])
    assert len(a["dir"]) == len(b["dir"]) and all(abs(x - y) < 1e-12 for x, y in zip(a["dir"], b["dir"]))
    for i, d in js["constraints"].items():
        assert strip(d) == strip(m.details("constraint", int(i))), f"constraint {i}"
    for i, d in js["loads"].items():
        assert strip(d) == strip(m.details("load", int(i))), f"load {i}"
    for kind, items in js["defs"].items():
        for i, d in items.items():
            assert strip(d) == strip(m.details(kind, int(i))), f"{kind} {i}"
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
    n = len(load_model(str(spf)).node_names)
    pick = lambda xs, top: sorted({min(x, top - 1) for x in xs})  # noqa: E731
    nodes = pick([0, 1, 2, 5000, 13159], n)
    elems = pick([0, 1, 2, 3, 100, 4814, 16944, 17000, 18153], len(load_model(str(spf)).elem_names))
    compare(spf, tmp_path, nodes, elems)


@pytest.mark.skipif(not HAS_PLAYWRIGHT or not PAIRS, reason="node + playwright or .spf/.xml pairs missing")
@pytest.mark.parametrize("pair", PAIRS, ids=lambda p: p[1].name)
def test_js_matches_python_on_xml(pair, tmp_path):
    _, xml = pair
    m = load_model(str(xml))
    n, ne = len(m.node_names), len(m.elem_names)
    compare(xml, tmp_path, sorted({0, 1, n - 1}), sorted({0, 1, 2, min(4814, ne - 1), ne - 1}), browser=True)
