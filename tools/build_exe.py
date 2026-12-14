"""Build the portable Windows program dist/SeismoView.exe (needs Go 1.22+).

The program (launcher/) embeds the browser-only viewer (the same files as the
artifact, from tools/build_artifact.py) and serves it on 127.0.0.1; see the
comment at the top of launcher/main.go.

    python tools/build_exe.py                 # dist/SeismoView.exe
    python tools/build_exe.py --os linux      # dist/seismoview-launcher (for the tests)
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LAUNCHER = ROOT / "launcher"

sys.path.insert(0, str(ROOT / "tools"))
import build_artifact  # noqa: E402


def version() -> str:
    day = datetime.date.today().isoformat()
    try:
        rev = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=ROOT, capture_output=True,
                             text=True, check=True).stdout.strip()
        dirty = subprocess.run(["git", "status", "--porcelain", "--untracked-files=no"], cwd=ROOT,
                               capture_output=True, text=True, check=True).stdout.strip()
        return f"{day} ({rev}{'+' if dirty else ''})"
    except (OSError, subprocess.CalledProcessError):
        return day


def go_winres() -> str | None:
    """go-winres puts the icon and the name/version shown by Windows into the .exe.
    Install: go install github.com/tc-hib/go-winres@v0.3.3"""
    found = shutil.which("go-winres")
    home = Path.home() / "go" / "bin" / "go-winres"
    return found or (str(home) if home.exists() else None)


def windows_resources() -> None:
    for old in LAUNCHER.glob("rsrc_windows_*.syso"):
        old.unlink()
    tool = go_winres()
    if not tool:
        print("note: go-winres not found, building without icon and version details")
        return
    d = datetime.date.today()
    num = f"{d.year}.{d.month}.{d.day}.0"
    subprocess.run([tool, "simply", "--arch", "amd64", "--manifest", "gui", "--icon", "icon.png",
                    "--product-name", "SeismoView", "--file-description", "SeismoView model viewer",
                    "--original-filename", "SeismoView.exe", "--product-version", num, "--file-version", num,
                    "--out", "rsrc"], cwd=LAUNCHER, check=True)


def build(target_os: str = "windows", out: Path | None = None) -> Path:
    go = shutil.which("go")
    if not go:
        raise SystemExit("Go is not installed (https://go.dev/dl/)")
    web = LAUNCHER / "web"
    if web.exists():
        shutil.rmtree(web)
    shutil.copytree(build_artifact.build(), web)
    if out is None:
        out = ROOT / "dist" / ("SeismoView.exe" if target_os == "windows" else "seismoview-launcher")
    ldflags = f"-s -w -X 'main.version={version()}'"
    if target_os == "windows":
        ldflags += " -H windowsgui"   # no console window
        windows_resources()   # rsrc_windows_amd64.syso: only Windows builds use it
    env = dict(os.environ, GOOS=target_os, GOARCH="amd64", CGO_ENABLED="0")
    subprocess.run([go, "build", "-trimpath", "-ldflags", ldflags, "-o", str(out), "."],
                   cwd=LAUNCHER, env=env, check=True)
    return out


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--os", default="windows", choices=["windows", "linux", "darwin"])
    ap.add_argument("--out", type=Path)
    a = ap.parse_args()
    p = build(a.os, a.out)
    data = p.read_bytes()
    print(f"built {p} ({len(data) / 1e6:.1f} MB, sha256 {hashlib.sha256(data).hexdigest()})")
