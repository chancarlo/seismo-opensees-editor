"""Pick the reader for a model file."""

from __future__ import annotations

import os
import zipfile

from .model import Model


def detect(path: str) -> str:
    low = path.lower()
    if low.endswith(".py"):
        return "opensees"
    if low.endswith(".spf"):
        return "spf"
    if low.endswith(".xml"):
        return "ssxml"
    if low.endswith(".zip"):
        with zipfile.ZipFile(path) as zf:
            names = zf.namelist()
        if "SPF_fileStream.spf" in names:
            return "spf"
        if any(n.lower().endswith(".xml") for n in names):
            return "ssxml"
    raise ValueError(f"unsupported file type: {os.path.basename(path)} (expected .spf, .xml or .py)")


def load_model(path: str, mode: str = "stop", timeout: float = 300.0) -> Model:
    kind = detect(path)
    if kind == "spf":
        from .spf import load_spf  # noqa: PLC0415
        return load_spf(path)
    if kind == "ssxml":
        from .ssxml import load_ssxml  # noqa: PLC0415
        return load_ssxml(path)
    from .opensees.runner import load_opensees  # noqa: PLC0415
    return load_opensees(path, mode=mode, timeout=timeout)
