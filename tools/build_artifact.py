"""Assemble the browser-only viewer (no server) into dist/artifact/.

The result is a static folder: index.html + scripts + bundled three.js. Files
are parsed inside the page. It is published as a claude.ai artifact, and can
also be opened from any static web server.

    python tools/build_artifact.py
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "seismoview" / "web"
OUT = ROOT / "dist" / "artifact"

sys.path.insert(0, str(ROOT / "tools"))
import export_layout_js  # noqa: E402

FILES = ["app.js", "analysis.js", "sectionsvg.js", "style.css", "local/backend.js", "local/layout.js", "local/overlay.js", "local/spf.js", "local/ssxml.js",
         "local/zip.js", "vendor/three.module.js", "vendor/three.core.js", "vendor/OrbitControls.js",
         "vendor/LICENSE-three.txt"]


def build() -> Path:
    if (WEB / "local" / "layout.js").read_text(encoding="utf-8") != export_layout_js.render():
        raise SystemExit("seismoview/web/local/layout.js is stale: run python tools/export_layout_js.py")
    if OUT.exists():
        shutil.rmtree(OUT)
    (OUT / "local").mkdir(parents=True)
    (OUT / "vendor").mkdir()
    shutil.copy(WEB / "standalone.html", OUT / "index.html")
    for f in FILES:
        shutil.copy(WEB / f, OUT / f)
    return OUT


if __name__ == "__main__":
    print(f"built {build()}")
