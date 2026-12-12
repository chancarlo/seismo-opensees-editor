"""Command line entry point: ``python -m seismoview [FILE]``."""

from __future__ import annotations

import argparse
import os

from .server import serve


def main(argv=None):
    ap = argparse.ArgumentParser(prog="seismoview",
                                 description="Read-only local 3D viewer for SeismoStruct (.spf, .xml) "
                                             "and OpenSeesPy (.py) models.")
    ap.add_argument("file", nargs="?", help="model file to open at start")
    ap.add_argument("--port", type=int, default=0, help="port on 127.0.0.1 (default: a free port)")
    ap.add_argument("--no-browser", action="store_true", help="do not open a browser window")
    ap.add_argument("--mode", choices=("stop", "skip"), default="stop",
                    help="OpenSeesPy scripts: 'stop' ends the script at the first analysis command "
                         "(default); 'skip' skips analysis commands and continues")
    ap.add_argument("--timeout", type=float, default=300.0,
                    help="OpenSeesPy scripts: time limit in seconds (default 300)")
    a = ap.parse_args(argv)
    start_dir = os.path.dirname(os.path.abspath(a.file)) if a.file else os.getcwd()
    serve(start_dir, port=a.port, mode=a.mode, timeout=a.timeout, open_file=a.file,
          open_browser=not a.no_browser)


if __name__ == "__main__":
    main()
