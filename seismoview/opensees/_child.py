"""Runs an OpenSeesPy script in a separate process and dumps the model it builds.

Usage: python -m seismoview.opensees._child SCRIPT OUT_JSON MODE TIMEOUT

The script's ``openseespy.opensees`` module is replaced by a thin wrapper that
records every call (so arguments that ops.printModel does not report, such as
geomTransf vectors, are kept) and that does not run analyses:

* MODE "stop": the first analysis command (analyze, eigen, ...) ends the script.
* MODE "skip": analysis commands are skipped; analyze() returns -1 (failure,
  so analysis loops end) and eigen() returns placeholder values of 1.0.

Commands that write files (recorder, printModel to a file, database, logFile,
...) are always skipped.  When the script ends (or fails, or times out), the
model is read back from the real OpenSees domain with getNodeTags/nodeCoord/
eleNodes/... and ops.printModel('-JSON') into a temporary directory.
"""

from __future__ import annotations

import _thread
import json
import math
import os
import runpy
import sys
import tempfile
import threading
import time
import traceback
import types

ANALYSIS = {"analyze", "eigen", "modalProperties", "responseSpectrumAnalysis", "runFORMAnalysis",
            "runFOSMAnalysis", "runSORMAnalysis", "runImportanceSamplingAnalysis", "findDesignPoint",
            "sdfResponse", "solveCPU"}
# analysis set-up: harmless in itself but skipped so solver choices cannot fail the run
ANALYSIS_SETUP = {"constraints", "numberer", "system", "test", "algorithm", "integrator", "analysis"}
# commands that write files or reach the network
WRITERS = {"recorder", "record", "database", "save", "logFile", "printA", "printB", "printGID",
           "printX", "convertBinaryToText", "convertTextToBinary", "stripXML", "searchPeerNGA"}
# model-definition commands whose calls are kept per tag
TAGGED = {"node": 0, "element": 1, "geomTransf": 1, "uniaxialMaterial": 1, "nDMaterial": 1,
          "section": 1, "beamIntegration": 1, "timeSeries": 1, "pattern": 1, "frictionModel": 1,
          "limitCurve": 1, "damping": 1, "region": 0}
PER_NODE = {"fix": 0, "fixX": None, "fixY": None, "fixZ": None, "mass": 0, "load": 0, "sp": 0}
CONSTRAINT_CMDS = {"equalDOF", "equalDOF_Mixed", "rigidLink", "rigidDiaphragm"}
# fibre-section contents: recorded with the tag of the section being defined
SECTION_PARTS = {"patch", "layer", "fiber"}

MAX_CALLS = 2_000_000


class StopModelBuilding(BaseException):
    """Raised at the first analysis command in MODE 'stop'."""


def jsonable(v):
    if isinstance(v, float):
        return v if math.isfinite(v) else str(v)
    if isinstance(v, (int, str, bool)) or v is None:
        return v
    if isinstance(v, (list, tuple)):
        return [jsonable(x) for x in v]
    if isinstance(v, dict):
        return {str(k): jsonable(x) for k, x in v.items()}
    return repr(v)


class Recorder:
    def __init__(self, real, mode: str):
        self.real = real
        self.mode = mode
        self.calls: list = []            # (name, args) for model-definition commands
        self.skipped: dict[str, int] = {}
        self.ncalls = 0
        self.pattern = None              # current load pattern tag
        self.section = None              # current section tag

    def make(self, name: str, fn):
        rec = self

        def wrapper(*args, **kwargs):
            rec.ncalls += 1
            if name in ANALYSIS:
                if rec.mode == "stop":
                    raise StopModelBuilding(name)
                rec.skipped[name] = rec.skipped.get(name, 0) + 1
                if name == "analyze":
                    return -1
                if name == "eigen":
                    n = next((a for a in args if isinstance(a, int)), 1)
                    return [1.0] * n
                return 0
            if name in ANALYSIS_SETUP or name in WRITERS or (name == "printModel" and "-file" in args):
                rec.skipped[name] = rec.skipped.get(name, 0) + 1
                return 0
            out = fn(*args, **kwargs)
            if (name in TAGGED or name in PER_NODE or name in CONSTRAINT_CMDS or name in SECTION_PARTS
                    or name == "model"):
                if len(rec.calls) < MAX_CALLS:
                    entry = [name, jsonable(list(args))]
                    if name == "load" or name == "sp":
                        entry.append(rec.pattern)
                    elif name in SECTION_PARTS:
                        entry.append(rec.section)
                    rec.calls.append(entry)
                if name == "pattern" and len(args) > 1:
                    rec.pattern = args[1]
                elif name == "section" and len(args) > 1:
                    rec.section = args[1]
            elif name == "wipe":
                rec.calls.clear()
                rec.pattern = None
            return out

        wrapper.__name__ = name
        wrapper.__doc__ = getattr(fn, "__doc__", None)
        return wrapper


def install_wrapper(mode: str):
    import openseespy.opensees as real  # noqa: PLC0415
    rec = Recorder(real, mode)
    mod = types.ModuleType("openseespy.opensees")
    for name in dir(real):
        if name.startswith("_"):
            continue
        obj = getattr(real, name)
        setattr(mod, name, rec.make(name, obj) if callable(obj) and not isinstance(obj, type) else obj)
    mod.__all__ = [n for n in dir(mod) if not n.startswith("_")]
    sys.modules["openseespy.opensees"] = mod
    import openseespy  # noqa: PLC0415
    openseespy.opensees = mod
    for alias in ("openseespylinux.opensees", "openseespywin.opensees", "openseespymac.opensees"):
        if alias in sys.modules:
            sys.modules[alias] = mod
    return rec


def safe(fn, *a, default=None):
    try:
        return fn(*a)
    except Exception:  # noqa: BLE001
        return default


def read_model(real, tmpdir: str) -> dict:
    out: dict = {"ndm": None, "nodes": [], "elements": [], "json": None, "json_error": None}
    ndm = safe(real.getNDM, default=None)
    out["ndm"] = ndm[0] if isinstance(ndm, (list, tuple)) and ndm else ndm
    fixed = {}
    for t in safe(real.getFixedNodes, default=[]) or []:
        fixed[t] = safe(real.getFixedDOFs, t, default=[])
    for t in safe(real.getNodeTags, default=[]) or []:
        crd = safe(real.nodeCoord, t, default=[])
        out["nodes"].append({
            "tag": t, "crd": crd,
            "mass": safe(real.nodeMass, t, default=None),
            "fixed": fixed.get(t, []),
        })
    for t in safe(real.getEleTags, default=[]) or []:
        out["elements"].append({
            "tag": t,
            "nodes": safe(real.eleNodes, t, default=[]),
            "type": safe(real.eleType, t, default=None) if hasattr(real, "eleType") else None,
        })
    path = os.path.join(tmpdir, "model.json")
    try:
        real.printModel("-JSON", "-file", path)
        with open(path, encoding="utf-8", errors="replace") as fh:
            out["json"] = fh.read()
    except Exception as e:  # noqa: BLE001
        out["json_error"] = repr(e)
    return out


def main():
    script, out_json, mode, timeout = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
    os.environ.setdefault("MPLBACKEND", "Agg")      # no plot windows
    result = {"status": "ok", "error": None, "stopped_at": None, "timed_out": False}
    t0 = time.time()
    try:
        rec = install_wrapper(mode)
    except Exception as e:  # noqa: BLE001
        result.update(status="error", error=f"cannot import openseespy: {e!r}")
        with open(out_json, "w", encoding="utf-8") as fh:
            json.dump(result, fh)
        return

    timer = threading.Timer(timeout, _thread.interrupt_main)
    timer.daemon = True
    timer.start()
    script_dir = os.path.dirname(os.path.abspath(script))
    sys.path.insert(0, script_dir)
    os.chdir(script_dir)
    sys.argv = [script]
    try:
        runpy.run_path(script, run_name="__main__")
    except StopModelBuilding as e:
        result["stopped_at"] = str(e)
    except KeyboardInterrupt:
        result["timed_out"] = True
        result["status"] = "partial"
        result["error"] = f"script stopped after the {timeout:.0f} s time limit"
    except SystemExit as e:
        if e.code not in (None, 0):
            result["status"] = "partial"
            result["error"] = f"script called exit({e.code})"
    except BaseException:  # noqa: BLE001
        result["status"] = "partial"
        result["error"] = traceback.format_exc(limit=20)
    finally:
        timer.cancel()
    result["script_seconds"] = round(time.time() - t0, 3)
    with tempfile.TemporaryDirectory(prefix="seismoview-") as tmp:
        try:
            result["model"] = read_model(rec.real, tmp)
        except Exception:  # noqa: BLE001
            result["status"] = "error"
            result["error"] = (result["error"] or "") + "\nreading the model failed:\n" + traceback.format_exc()
    result["calls"] = rec.calls
    result["skipped"] = rec.skipped
    result["ncalls"] = rec.ncalls
    with open(out_json, "w", encoding="utf-8") as fh:
        json.dump(result, fh)


if __name__ == "__main__":
    main()
