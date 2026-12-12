"""Open an OpenSeesPy script: run it (model building only) in a subprocess and
turn the dumped domain into a viewer Model.  The script file is never modified."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile

from ..model import Model, row, section


class OpenSeesError(Exception):
    pass


def lenient_json(text: str):
    """OpenSees' printModel JSON is occasionally invalid (nan/inf, trailing commas)."""
    try:
        return json.loads(text)
    except ValueError:
        pass
    t = re.sub(r"(?<![\w\"])-?(nan|inf|NaN|Inf|INF|NAN)(?![\w\"])", "null", text)
    t = re.sub(r",\s*([\]}])", r"\1", t)
    return json.loads(t)


def fmt_call(name: str, args: list) -> str:
    return f"{name}(" + ", ".join(repr(a) for a in args) + ")"


def run_script(path: str, mode: str = "stop", timeout: float = 300.0) -> dict:
    path = os.path.abspath(path)
    if not os.path.isfile(path):
        raise OpenSeesError(f"{path}: file not found")
    with tempfile.TemporaryDirectory(prefix="seismoview-") as tmp:
        out = os.path.join(tmp, "result.json")
        env = dict(os.environ, MPLBACKEND="Agg", PYTHONDONTWRITEBYTECODE="1")
        pkg_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        env["PYTHONPATH"] = pkg_root + os.pathsep + env.get("PYTHONPATH", "")
        cmd = [sys.executable, "-B", "-m", "seismoview.opensees._child", path, out, mode, str(timeout)]
        try:
            proc = subprocess.run(cmd, cwd=tmp, env=env, capture_output=True, text=True,
                                  errors="replace", timeout=timeout + 120, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired as e:
            raise OpenSeesError(f"the script did not finish within {timeout + 120:.0f} s and was killed") from e
        log = (proc.stdout or "") + (("\n" + proc.stderr) if proc.stderr else "")
        if not os.path.exists(out):
            raise OpenSeesError(f"the model process ended without a result (exit code {proc.returncode}).\n"
                                + log[-5000:])
        with open(out, encoding="utf-8") as fh:
            res = json.load(fh)
    res["log"] = log
    return res


def load_opensees(path: str, mode: str = "stop", timeout: float = 300.0) -> Model:
    res = run_script(path, mode, timeout)
    if res.get("status") == "error" and "model" not in res:
        raise OpenSeesError(res.get("error") or "unknown error")
    dom = res.get("model") or {}
    ndm = dom.get("ndm") or 3
    m = Model(kind="opensees", path=os.path.abspath(path), ndm=ndm, up="y" if ndm == 2 else "z")
    m.log = res.get("log", "")

    # ---- printModel JSON
    pj: dict = {}
    if dom.get("json"):
        try:
            pj = lenient_json(dom["json"]).get("StructuralAnalysisModel", {})
        except Exception as e:  # noqa: BLE001
            m.warnings.append(f"printModel JSON could not be parsed ({e}); element properties limited")
    elif dom.get("json_error"):
        m.warnings.append(f"printModel failed: {dom['json_error']}")
    props = pj.get("properties", {})
    geo = pj.get("geometry", {})
    j_nodes = {str(n.get("name")): n for n in geo.get("nodes", [])}
    j_elems = {str(e.get("name")): e for e in geo.get("elements", [])}
    j_props: dict[str, dict[str, dict]] = {}
    for group, items in props.items():
        if isinstance(items, list):
            j_props[group] = {str(x.get("name")): x for x in items if isinstance(x, dict)}

    # ---- recorded calls
    calls = res.get("calls", [])
    by_tag: dict[str, dict[str, list]] = {}
    per_node: dict[str, list] = {}
    constraints: list = []
    for c in calls:
        name, args = c[0], c[1]
        if name in ("node", "region"):
            if args:
                by_tag.setdefault(name, {})[str(args[0])] = c
        elif name in ("fix", "mass", "load", "sp"):
            if args:
                per_node.setdefault(str(args[0]), []).append(c)
        elif name in ("equalDOF", "equalDOF_Mixed", "rigidLink", "rigidDiaphragm"):
            constraints.append(c)
        elif name != "model" and len(args) > 1:
            by_tag.setdefault(name, {})[str(args[1])] = c

    # ---- geometry
    tag_index: dict[str, int] = {}
    nodes = dom.get("nodes", [])
    for i, n in enumerate(nodes):
        t = str(n["tag"])
        tag_index[t] = i
        m.node_names.append(t)
        crd = list(n.get("crd") or [])[:3] + [0.0] * (3 - min(3, len(n.get("crd") or [])))
        m.coords.extend(float(x) for x in crd)
    elems = dom.get("elements", [])
    missing = 0
    for e in elems:
        t = str(e["tag"])
        m.elem_names.append(t)
        etype = e.get("type") or j_elems.get(t, {}).get("type")
        if not etype:
            call = by_tag.get("element", {}).get(t)
            etype = call[1][0] if call else "element"
        m.elem_types.append(str(etype))
        ids = []
        for nt in e.get("nodes") or []:
            j = tag_index.get(str(nt))
            if j is None:
                missing += 1
            else:
                ids.append(j)
        m.elem_nodes.append(ids)
    if missing:
        m.warnings.append(f"{missing} element node references not found")

    status = res.get("status")
    if res.get("stopped_at"):
        m.warnings.append(f"script stopped at the first analysis command ({res['stopped_at']}); "
                          "everything defined before it is shown")
    if res.get("error"):
        m.warnings.append("script did not finish: " + res["error"].strip().splitlines()[-1][:300])
    skipped = res.get("skipped", {})
    if skipped:
        m.warnings.append("skipped commands: " + ", ".join(f"{k} x{v}" for k, v in sorted(skipped.items())))

    m.info = [
        row("File", m.path),
        row("Format", "OpenSeesPy script (run for model building only)"),
        row("Run", f"{status}, {res.get('script_seconds', '?')} s, {res.get('ncalls', 0)} OpenSees calls"),
        row("ndm", ndm),
        row("Nodes", len(m.node_names)),
        row("Elements", len(m.elem_names)),
    ]

    cache: dict = {}

    def n2e():
        if "n2e" not in cache:
            d: dict[int, list[int]] = {}
            for e, ns in enumerate(m.elem_nodes):
                for j in ns:
                    d.setdefault(j, []).append(e)
            n2c: dict[str, list] = {}
            for c in constraints:
                args = c[1]
                if c[0] == "rigidDiaphragm":
                    tags = [args[1]] + list(args[2:])
                else:
                    tags = list(args[:2]) if c[0] != "rigidLink" else list(args[1:3])
                for t in tags:
                    n2c.setdefault(str(t), []).append(c)
            cache["n2e"], cache["n2c"] = d, n2c
        return cache["n2e"], cache["n2c"]

    def ref_sections(obj: dict) -> list[dict]:
        """Definitions referenced from an element's JSON (transformation, sections, materials)."""
        out = []
        refs = []
        for k, v in obj.items():
            kl = k.lower()
            if "transf" in kl:
                refs.append(("geomTransf", "crdTransformations", v))
            elif "section" in kl:
                refs.append(("section", "sections", v))
            elif "material" in kl:
                refs.append(("uniaxialMaterial", "uniaxialMaterials", v))
                refs.append(("nDMaterial", "nDMaterials", v))
        seen = set()
        for cmd, group, v in refs:
            for tag in (v if isinstance(v, list) else [v]):
                key = (cmd, str(tag))
                if key in seen:
                    continue
                seen.add(key)
                rows = []
                call = by_tag.get(cmd, {}).get(str(tag))
                if call:
                    rows.append(row("defined by", fmt_call(call[0], call[1])))
                jo = j_props.get(group, {}).get(str(tag))
                if jo:
                    rows += [row(kk, vv) for kk, vv in jo.items()]
                if rows:
                    out.append(section(f"{cmd} {tag}", rows))
        return out

    def node_detail(i: int):
        t = m.node_names[i]
        n = nodes[i]
        jn = j_nodes.get(t, {})
        rows = [row("tag", t), row("coordinates", n.get("crd"))]
        if "ndf" in jn:
            rows.append(row("ndf", jn["ndf"]))
        if n.get("mass") and any(n["mass"]):
            rows.append(row("mass", n["mass"]))
        if n.get("fixed"):
            rows.append(row("fixed DOFs (1 = fixed)", n["fixed"]))
        rows += [row(k, v) for k, v in jn.items() if k not in ("name", "crd", "ndf", "mass")]
        out = [section("Node", rows)]
        defs = []
        if t in by_tag.get("node", {}):
            c = by_tag["node"][t]
            defs.append(row("node", fmt_call(c[0], c[1])))
        for c in per_node.get(t, []):
            label = c[0] + (f" (pattern {c[2]})" if len(c) > 2 and c[2] is not None else "")
            defs.append(row(label, fmt_call(c[0], c[1])))
        if defs:
            out.append(section("Definition (recorded calls)", defs))
        ne, n2c = n2e()
        els = ne.get(i, [])
        out.append(section(f"Connected elements ({len(els)})",
                           [row(m.elem_names[e], m.elem_types[e]) for e in els[:200]]))
        cons = n2c.get(t, [])
        if cons:
            out.append(section(f"Constraints ({len(cons)})", [row(c[0], fmt_call(c[0], c[1])) for c in cons[:200]]))
        return out

    def elem_detail(i: int):
        t = m.elem_names[i]
        e = elems[i]
        rows = [row("tag", t), row("type", m.elem_types[i]), row("nodes", e.get("nodes"))]
        je = j_elems.get(t, {})
        rows += [row(k, v) for k, v in je.items() if k not in ("name", "type", "nodes")]
        out = [section("Element", rows)]
        call = by_tag.get("element", {}).get(t)
        if call:
            out.append(section("Definition (recorded call)", [row("element", fmt_call(call[0], call[1]))]))
        # referenced definitions: from JSON keys, plus a geomTransf tag found in the call
        out += ref_sections(je)
        if call and not any(s["title"].startswith("geomTransf") for s in out):
            gt = by_tag.get("geomTransf", {})
            if "-transf" in call[1]:
                k = call[1].index("-transf")
                tag = call[1][k + 1] if k + 1 < len(call[1]) else None
                if tag is not None and str(tag) in gt:
                    out.append(section(f"geomTransf {tag}", [row("defined by", fmt_call("geomTransf", gt[str(tag)][1]))]))
        if not je:
            out.append(section("Note", [row("printModel JSON", "no entry for this element", "raw")]))
        return out

    def defs_table(cmds):
        def make():
            out = []
            for cmd in cmds:
                items = by_tag.get(cmd, {})
                if items:
                    out.append(section(f"{cmd} ({len(items)})",
                                       [row(str(tag), fmt_call(c[0], c[1])) for tag, c in list(items.items())[:5000]]))
            return out or [section("None", [])]
        return make

    def run_table():
        rows = [row("status", res.get("status")), row("mode", mode),
                row("stopped at", res.get("stopped_at") or "-"),
                row("script time (s)", res.get("script_seconds")),
                row("OpenSees calls", res.get("ncalls"))]
        rows += [row(f"skipped {k}", v) for k, v in sorted(skipped.items())]
        if res.get("error"):
            rows.append(row("error", res["error"], "raw"))
        return [section("Script run", rows), section("Console output (last 20,000 chars)",
                                                       [row("log", m.log[-20000:] or "(empty)")])]

    m.node_detail = node_detail
    m.elem_detail = elem_detail
    m.extra_tables = {
        "Script run": run_table,
        "Materials and sections": defs_table(["uniaxialMaterial", "nDMaterial", "section", "beamIntegration"]),
        "Transformations": defs_table(["geomTransf"]),
        "Constraints": lambda: [section(f"Constraints ({len(constraints)})",
                                        [row(c[0], fmt_call(c[0], c[1])) for c in constraints[:5000]])],
    }
    return m
