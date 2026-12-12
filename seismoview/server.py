"""Local web server for the viewer.

Binds to 127.0.0.1 only.  API calls need a random per-session token (passed
to the browser in the URL fragment) and a localhost Host header, so other web
pages open in the browser cannot make the server open files or run scripts.
Static files (the viewer page and the bundled three.js) need no token.
"""

from __future__ import annotations

import json
import math
import mimetypes
import os
import secrets
import threading
import time
import traceback
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from .loader import load_model

WEB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")
MODEL_EXTS = (".spf", ".py", ".xml", ".zip")


def clean(o):
    """Make values JSON-safe for the browser (no NaN/Infinity, no bytes)."""
    if isinstance(o, float):
        return o if math.isfinite(o) else str(o)
    if isinstance(o, dict):
        return {str(k): clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [clean(v) for v in o]
    if isinstance(o, (bytes, bytearray)):
        return o.hex(" ")
    return o


class State:
    def __init__(self, start_dir: str, mode: str, timeout: float):
        self.lock = threading.Lock()
        self.model = None
        self.geometry_json: bytes | None = None
        self.start_dir = start_dir
        self.mode = mode
        self.timeout = timeout
        self.token = secrets.token_urlsafe(24)


def make_handler(state: State, port_holder: list):
    class Handler(BaseHTTPRequestHandler):
        server_version = "SeismoView"

        def log_message(self, fmt, *args):  # quiet
            pass

        # ------------------------------------------------------------ utils
        def _send(self, code: int, body: bytes, ctype: str):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(body)

        def _json(self, obj, code=200):
            self._send(code, json.dumps(clean(obj), separators=(",", ":")).encode(), "application/json")

        def _error(self, msg: str, code=400):
            self._json({"error": msg}, code)

        def _host_ok(self) -> bool:
            host = (self.headers.get("Host") or "").lower()
            port = port_holder[0]
            return host in (f"127.0.0.1:{port}", f"localhost:{port}")

        def _api_ok(self) -> bool:
            if not self._host_ok():
                self._error("bad host", 403)
                return False
            if not secrets.compare_digest(self.headers.get("X-SeismoView-Token", ""), state.token):
                self._error("missing or wrong session token; reopen the URL printed by seismoview", 403)
                return False
            return True

        # ------------------------------------------------------------ GET
        def do_GET(self):
            u = urlparse(self.path)
            if u.path.startswith("/api/"):
                if not self._api_ok():
                    return
                q = {k: v[0] for k, v in parse_qs(u.query).items()}
                try:
                    if u.path == "/api/state":
                        return self._json({"start_dir": state.start_dir, "mode": state.mode,
                                           "loaded": state.model is not None})
                    if u.path == "/api/geometry":
                        if state.geometry_json is None:
                            return self._error("no model loaded", 404)
                        return self._send(200, state.geometry_json, "application/json")
                    if u.path == "/api/details":
                        if state.model is None:
                            return self._error("no model loaded", 404)
                        return self._json({"sections": state.model.details(q.get("kind", ""), int(q.get("i", "-1")))})
                    if u.path == "/api/table":
                        if state.model is None:
                            return self._error("no model loaded", 404)
                        fn = state.model.extra_tables.get(q.get("name", ""))
                        if fn is None:
                            return self._error("unknown table", 404)
                        return self._json({"sections": fn()})
                    if u.path == "/api/ls":
                        return self._json(list_dir(q.get("path") or state.start_dir))
                except Exception as e:  # noqa: BLE001
                    return self._error(f"{type(e).__name__}: {e}", 500)
                return self._error("unknown endpoint", 404)
            if not self._host_ok():
                return self._error("bad host", 403)
            # static files
            rel = u.path.lstrip("/") or "index.html"
            full = os.path.normpath(os.path.join(WEB_DIR, rel))
            if not full.startswith(WEB_DIR + os.sep) or not os.path.isfile(full):
                return self._send(404, b"not found", "text/plain")
            ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
            if full.endswith(".js"):
                ctype = "text/javascript"
            with open(full, "rb") as fh:
                self._send(200, fh.read(), ctype)

        # ------------------------------------------------------------ POST
        def do_POST(self):
            u = urlparse(self.path)
            if not self._api_ok():
                return
            n = int(self.headers.get("Content-Length") or 0)
            try:
                body = json.loads(self.rfile.read(n) or b"{}")
            except ValueError:
                return self._error("bad JSON body")
            if u.path == "/api/open":
                path = os.path.expanduser(str(body.get("path", "")).strip().strip('"'))
                mode = body.get("mode") or state.mode
                if mode not in ("stop", "skip"):
                    return self._error("mode must be 'stop' or 'skip'")
                if not os.path.isfile(path):
                    return self._error(f"file not found: {path}")
                t0 = time.time()
                try:
                    with state.lock:
                        model = load_model(path, mode=mode, timeout=state.timeout)
                        geo = model.geometry()
                        geo["load_seconds"] = round(time.time() - t0, 3)
                        state.model = model
                        state.geometry_json = json.dumps(clean(geo), separators=(",", ":")).encode()
                        state.start_dir = os.path.dirname(os.path.abspath(path))
                except Exception as e:  # noqa: BLE001
                    tb = traceback.format_exc(limit=5)
                    return self._json({"error": f"{type(e).__name__}: {e}", "trace": tb}, 422)
                return self._send(200, state.geometry_json, "application/json")
            return self._error("unknown endpoint", 404)

    return Handler


def list_dir(path: str) -> dict:
    path = os.path.abspath(os.path.expanduser(path))
    if os.path.isfile(path):
        path = os.path.dirname(path)
    dirs, files = [], []
    try:
        with os.scandir(path) as it:
            for e in it:
                if e.name.startswith("."):
                    continue
                try:
                    if e.is_dir():
                        dirs.append(e.name)
                    elif e.name.lower().endswith(MODEL_EXTS):
                        files.append({"name": e.name, "size": e.stat().st_size})
                except OSError:
                    continue
    except OSError as e:
        return {"path": path, "parent": os.path.dirname(path), "dirs": [], "files": [], "error": str(e)}
    dirs.sort(key=str.lower)
    files.sort(key=lambda f: f["name"].lower())
    return {"path": path, "parent": os.path.dirname(path), "dirs": dirs, "files": files, "sep": os.sep}


def serve(start_dir: str, port: int = 0, mode: str = "stop", timeout: float = 300.0,
          open_file: str | None = None, open_browser: bool = True):
    state = State(start_dir, mode, timeout)
    port_holder = [0]
    httpd = ThreadingHTTPServer(("127.0.0.1", port), make_handler(state, port_holder))
    port_holder[0] = httpd.server_address[1]
    url = f"http://127.0.0.1:{port_holder[0]}/#token={state.token}"
    if open_file:
        url += "&open=" + _quote(os.path.abspath(open_file))
    print(f"SeismoView running at {url}\n(press Ctrl+C to stop)", flush=True)
    if open_browser:
        import webbrowser  # noqa: PLC0415
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


def _quote(s: str) -> str:
    from urllib.parse import quote  # noqa: PLC0415
    return quote(s, safe="")
