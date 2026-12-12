"""Opening a model must never modify or add files next to it."""

import hashlib
import importlib.util
import os
import shutil
from pathlib import Path

import pytest

from seismoview.loader import load_model

from spf_synth import ELEMS, NODES, build_stream, zip_bytes

DATA = Path(__file__).parent / "data"


def snapshot(d: Path) -> dict:
    out = {}
    for p in sorted(d.rglob("*")):
        if p.is_file():
            st = p.stat()
            out[str(p.relative_to(d))] = (hashlib.sha256(p.read_bytes()).hexdigest(), st.st_mtime_ns, st.st_size)
    return out


def test_spf_untouched(tmp_path):
    (tmp_path / "m.spf").write_bytes(zip_bytes(build_stream(NODES, ELEMS)))
    os.chmod(tmp_path / "m.spf", 0o444)
    before = snapshot(tmp_path)
    m = load_model(str(tmp_path / "m.spf"))
    m.details("node", 0)
    m.details("element", 0)
    for fn in m.extra_tables.values():
        fn()
    assert snapshot(tmp_path) == before


@pytest.mark.skipif(importlib.util.find_spec("openseespy") is None, reason="openseespy not installed")
def test_opensees_script_folder_untouched(tmp_path):
    for f in ("frame3d.py", "portal2d.py", "helper2d.py", "accel.txt"):
        shutil.copy(DATA / "opensees" / f, tmp_path / f)
    before = snapshot(tmp_path)
    for f, mode in (("frame3d.py", "stop"), ("frame3d.py", "skip"), ("portal2d.py", "stop")):
        load_model(str(tmp_path / f), mode=mode)
    assert snapshot(tmp_path) == before
