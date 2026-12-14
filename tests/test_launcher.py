"""The portable launcher (launcher/, built as SeismoView.exe for Windows).

Builds the same program for Linux and checks: it serves the viewer on
127.0.0.1 and hands it the model named on the command line; a second start
hands its file to the running copy; requests from other sites are refused;
it ends once its pages are closed (or when none connects); model files are not
changed. The pages run in headless Chromium (tests/exe_smoke.cjs). Skipped when
Go, node or Playwright is missing.
"""

import hashlib
import json
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest

from spf_synth import ELEMS, NODES, build_stream, zip_bytes

HERE = Path(__file__).parent
ROOT = HERE.parent
NODE = shutil.which("node")
GO = shutil.which("go")


def _playwright() -> bool:
    if NODE is None:
        return False
    return subprocess.run([NODE, "-e", "require('playwright')"], capture_output=True, cwd=HERE).returncode == 0


pytestmark = pytest.mark.skipif(GO is None or not _playwright(), reason="Go, node or Playwright not available")


@pytest.fixture(scope="module")
def launcher(tmp_path_factory) -> Path:
    sys.path.insert(0, str(ROOT / "tools"))
    import build_exe
    return build_exe.build("linux", tmp_path_factory.mktemp("bin") / "seismoview-launcher")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def status(url, method="GET", headers=None, data=None) -> int:
    req = urllib.request.Request(url, method=method, headers=headers or {}, data=data)
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


def wait_exit(proc, seconds) -> int:
    try:
        return proc.wait(timeout=seconds)
    except subprocess.TimeoutExpired:
        proc.kill()
        pytest.fail(f"launcher still running after {seconds} s")


def test_launcher_serves_hands_over_and_ends(launcher, tmp_path):
    files = []
    for name in ("first.spf", "second.spf"):
        p = tmp_path / name
        p.write_bytes(zip_bytes(build_stream(NODES, ELEMS)))
        files.append(p)
    before = [(p.stat().st_mtime_ns, hashlib.sha256(p.read_bytes()).hexdigest()) for p in files]
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    first = subprocess.Popen([str(launcher), "--no-browser", "--port", str(port), "--idle-exit", "1s",
                              "--first-wait", "60s", str(files[0])], stdout=subprocess.PIPE, text=True)
    try:
        url1 = first.stdout.readline().split()[-1]
        assert url1 == f"{base}/?f=1"
        second = subprocess.run([str(launcher), "--no-browser", "--port", str(port), str(files[1])],
                                capture_output=True, text=True, timeout=30)
        assert second.returncode == 0
        url2 = second.stdout.split()[-1]
        assert url2 == f"{base}/?f=2"

        # refused: another host name (DNS rebinding), a hand-over without the header
        # (another site's page), a model without this run's token, paths outside the page
        assert status(base + "/api/hello") == 200
        assert status(base + "/", headers={"Host": f"evil.example:{port}"}) == 403
        assert status(base + "/api/open", "POST", data=json.dumps({"path": str(files[0])}).encode()) == 403
        assert status(base + "/api/file/1") == 403
        assert status(base + "/api/file/1?t=0") == 403
        assert status(base + "/../../etc/passwd") == 404

        out = tmp_path / "pages.json"
        subprocess.run([NODE, str(HERE / "exe_smoke.cjs"), str(out), url1, url2, base + "/"],
                       check=True, timeout=300, cwd=HERE)
        res = json.loads(out.read_text())
        assert "error" not in res, res.get("error")
        p1, p2, p3 = res["pages"]
        for p, name in ((p1, "first.spf"), (p2, "second.spf")):
            assert p["errors"] == []
            assert p["status"].startswith(f"{len(NODES)} nodes, {len(ELEMS)} elements"), p["status"]
            assert p["title"] == f"SeismoView — {name}"
        assert p3["errors"] == [] and p3["dropHint"] and "open" not in p3["exe"]
        # all pages are closed now: the launcher ends
        assert wait_exit(first, 15) == 0
    finally:
        if first.poll() is None:
            first.kill()
    assert before == [(p.stat().st_mtime_ns, hashlib.sha256(p.read_bytes()).hexdigest()) for p in files]


def test_launcher_ends_when_no_window_connects(launcher):
    proc = subprocess.Popen([str(launcher), "--no-browser", "--port", str(free_port()), "--first-wait", "1s"],
                            stdout=subprocess.DEVNULL)
    assert wait_exit(proc, 10) == 0


def test_launcher_refuses_missing_file(launcher, tmp_path):
    r = subprocess.run([str(launcher), "--no-browser", "--port", str(free_port()), str(tmp_path / "nope.spf")],
                       capture_output=True, text=True, timeout=30)
    assert r.returncode == 1 and "Cannot open" in r.stderr
