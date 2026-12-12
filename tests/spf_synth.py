"""Build small synthetic .spf streams from the known layout (for container tests).

These only exercise the reader's handling of the container and block
structure; the field layout itself is verified by the XML parity tests.
"""

from __future__ import annotations

import io
import struct
import zipfile

from seismoview.spf import layout as L


def wfield(s: str, width: int = 128, garbage: bytes = b"") -> bytes:
    b = s.encode("utf-16le") + b"\x00\x00"
    b += garbage[: max(0, width - len(b))]
    return b.ljust(width, b"\x00")[:width]


def marker(num: int) -> bytes:
    return L.MARKER + struct.pack("<i", num)


def header(version_no: int = 102, magic: str = L.MAGIC) -> bytes:
    h = bytearray(L.HEADER_SIZE)
    h[0:64] = wfield(magic, 64)
    struct.pack_into("<4i", h, 64, 2027, 1, 2, version_no)
    h[80:144] = wfield(magic, 64)
    return bytes(h)


def build_stream(nodes, elements, version_no=102, garbage_marker_in_elements=False) -> bytes:
    """nodes: [(name, x, y, z)], elements: [(name, type, [node names])]"""
    out = bytearray(header(version_no))
    b0 = bytearray(399)
    struct.pack_into("<i", b0, 200, len(nodes))
    struct.pack_into("<i", b0, 204, len(elements))
    out += marker(0) + b0
    b1 = bytearray(202)
    for k, u in enumerate(["m", "kN", "tonne", "m/sec2", "kPa", "kN/m3"]):
        b1[33 * k] = len(u)
        b1[33 * k + 1: 33 * k + 1 + len(u)] = u.encode()
    out += marker(1) + b1
    for num in (2, 3, 4):
        out += marker(num)
    out += marker(5)
    for name, x, y, z in nodes:
        r = bytearray(L.NODE_SIZE)
        r[0:128] = wfield(name)
        struct.pack_into("<3d", r, 128, x, y, z)
        r[152] = 1
        out += r
    out += marker(6)
    for k, (name, etype, ns) in enumerate(elements):
        r = bytearray(L.ELEM_SIZE)
        r[0:128] = wfield(name)
        r[128:256] = wfield("cls_" + name)
        struct.pack_into("<i", r, 256, etype)
        for j in range(L.ELEM_NODE_SLOTS):
            if j < len(ns):
                r[L.ELEM_NODE_OFF + 128 * j: L.ELEM_NODE_OFF + 128 * (j + 1)] = wfield(ns[j])
            else:   # unused slots hold uninitialised memory in real files
                r[L.ELEM_NODE_OFF + 128 * j: L.ELEM_NODE_OFF + 128 * (j + 1)] = (b"\x01\x03\xd0\x8d" * 32)
        if garbage_marker_in_elements and k == 0:
            # a stale copy of a block marker inside a string field, as seen in real files
            r[700:713] = marker(7)
        out += r
    out += marker(7) + marker(8) + marker(9) + marker(10)
    return bytes(out)


def zip_bytes(stream: bytes, entry: str = "SPF_fileStream.spf") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(entry, stream)
    return buf.getvalue()


NODES = [("n1", 0.0, 0.0, 0.0), ("n2", 0.0, 0.0, 3.0), ("n3", 4.0, 0.0, 3.0), ("n4", 4.0, 0.0, 0.0)]
ELEMS = [("C1", 4, ["n1", "n2"]), ("B1", 4, ["n2", "n3"]), ("C2", 4, ["n3", "n4"]),
         ("M1", 8, ["n2"]), ("L1", 20, ["n1", "n4"])]
