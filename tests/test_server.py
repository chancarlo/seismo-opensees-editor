import json
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import pytest

from seismoview.server import State, make_handler

from spf_synth import ELEMS, NODES, build_stream, zip_bytes


@pytest.fixture
def server(tmp_path):
    (tmp_path / "m.spf").write_bytes(zip_bytes(build_stream(NODES, ELEMS)))
    state = State(str(tmp_path), "stop", 60)
    port = [0]
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state, port))
    port[0] = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{port[0]}", state, tmp_path
    httpd.shutdown()
    httpd.server_close()


def call(url, token=None, body=None, host=None):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None)
    if token:
        req.add_header("X-SeismoView-Token", token)
    if host:
        req.add_header("Host", host)
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def test_static_page_served(server):
    base, _, _ = server
    code, body = call(base + "/")
    assert code == 200 and b"SeismoView" in body
    code, _ = call(base + "/vendor/three.module.js")
    assert code == 200
    code, _ = call(base + "/../server.py")
    assert code == 404


def test_api_requires_token(server):
    base, state, tmp = server
    assert call(base + "/api/state")[0] == 403
    assert call(base + "/api/open", "wrong", {"path": str(tmp / "m.spf")})[0] == 403
    assert state.model is None


def test_api_rejects_foreign_host(server):
    base, state, _ = server
    assert call(base + "/api/state", state.token, host="evil.example:80")[0] == 403


def test_open_details_table(server):
    base, state, tmp = server
    code, body = call(base + "/api/open", state.token, {"path": str(tmp / "m.spf")})
    assert code == 200
    geo = json.loads(body)
    assert geo["nodes"]["names"] == ["n1", "n2", "n3", "n4"]
    assert geo["elements"]["types"] == ["elfrm", "lmass", "linLink"]
    code, body = call(base + "/api/details?kind=element&i=1", state.token)
    assert code == 200 and json.loads(body)["sections"][0]["title"] == "Element"
    code, body = call(base + "/api/table?name=File%20structure", state.token)
    assert code == 200
    code, body = call(base + "/api/ls?path=" + str(tmp), state.token)
    assert [f["name"] for f in json.loads(body)["files"]] == ["m.spf"]


def test_open_error_is_reported(server):
    base, state, tmp = server
    (tmp / "bad.spf").write_bytes(zip_bytes(build_stream(NODES, ELEMS, version_no=999)))
    code, body = call(base + "/api/open", state.token, {"path": str(tmp / "bad.spf")})
    assert code == 422 and b"unsupported SeismoStruct file version" in body
