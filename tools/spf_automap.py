"""Reverse-engineering helper: find where XML field values sit in .spf records.

For a block of fixed-size records and the matching XML records, prints for each
XML field every byte offset where the value matches in ALL records, read as
float64 (within the XML's rounding), int32, bool byte or UTF-16 string.
A field with one candidate and varying values ("uniq" > 1) is located.

Usage (needs numpy, development only):
    python tools/spf_automap.py MODEL.spf MODEL.xml nodes
    python tools/spf_automap.py MODEL.spf MODEL.xml elements
    python tools/spf_automap.py MODEL.spf MODEL.xml loads
    python tools/spf_automap.py MODEL.spf MODEL.xml raw BLOCK_NUM RECORD_SIZE XML_SECTION [START_OFFSET]
      e.g. ... raw 2 1099 Materials       (materials block, guessed record size 1099)
    python tools/spf_automap.py MODEL.spf MODEL.xml hexdump BLOCK_NUM [OFFSET] [LENGTH]
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from seismoview import ssxml  # noqa: E402
from seismoview.spf.reader import SpfFile, locate_blocks, parse_header, read_stream  # noqa: E402

_NUM = re.compile(r"^-?\d*\.?(\d*)(?:[eE]([+-]?\d+))?$")


def tol(text: str) -> float:
    m = _NUM.match(text.strip())
    return 0.5 * 10 ** (int(m.group(2) or 0) - len(m.group(1))) * 1.0001 if m else 0.0


def automap(recs: np.ndarray, rows: list[dict], max_show: int = 8):
    n, size = recs.shape
    fields: list[str] = []
    for r in rows:
        fields += [k for k in r if k not in fields and not k.startswith("_")]
    for f in fields:
        idx = [i for i, r in enumerate(rows) if f in r]
        vals = [rows[i][f] for i in idx]
        sub = recs[idx]
        cands = []
        if all(v in ("true", "false") for v in vals):
            want = np.array([v == "true" for v in vals], dtype=np.uint8)
            cands += [("bool", int(o)) for o in np.nonzero((sub == want[:, None]).all(0))[0]]
        else:
            try:
                fv = np.array([float(v) for v in vals])
                tv = np.array([tol(v) for v in vals])
            except ValueError:
                fv = None
            if fv is not None:
                with np.errstate(invalid="ignore"):
                    for o in range(size - 7):
                        d = np.ascontiguousarray(sub[:, o:o + 8]).view("<f8")[:, 0]
                        if np.all(np.abs(d - fv) <= np.maximum(tv, np.abs(fv) * 1e-9)):
                            cands.append(("f8", o))
                if all(re.fullmatch(r"-?\d+", v) for v in vals):
                    iv = np.array([int(v) for v in vals])
                    for o in range(size - 3):
                        if np.all(np.ascontiguousarray(sub[:, o:o + 4]).view("<i4")[:, 0] == iv):
                            cands.append(("i4", o))
            enc = [v.encode("utf-16le") + b"\0\0" for v in vals]
            for o in range(size - 1):
                if all(bytes(sub[k, o:o + len(e)]) == e for k, e in enumerate(enc)):
                    cands.append(("wstr", o))
        more = f" ... ({len(cands)} candidates)" if len(cands) > max_show else ""
        print(f"{f:55s} uniq={len(set(vals)):<6d} {cands[:max_show]}{more}")


def main():
    spf_path, xml_path, what = sys.argv[1:4]
    if what == "hexdump":
        data = read_stream(spf_path)
        parse_header(data)
        blocks, _ = locate_blocks(data, lambda *a: None)
        b = {x.num: x for x in blocks}[int(sys.argv[4])]
        off = int(sys.argv[5], 0) if len(sys.argv) > 5 else 0
        ln = int(sys.argv[6], 0) if len(sys.argv) > 6 else 512
        chunk = data[b.data + off: b.data + off + ln]
        for i in range(0, len(chunk), 16):
            c = chunk[i:i + 16]
            print(f"{off + i:8d}  {c.hex(' '):48s} {''.join(chr(x) if 32 <= x < 127 else '.' for x in c)}")
        return
    f = SpfFile(spf_path)
    x = ssxml.parse(xml_path)
    d = np.frombuffer(f.data, dtype=np.uint8)
    if what == "nodes":
        recs = np.stack([d[o:o + 170] for o in f.node_off])
        automap(recs, x.nodes)
    elif what == "elements":
        recs = np.stack([d[o:o + 1976] for o in f.elem_off])
        automap(recs, x.elements)
    elif what == "loads":
        recs = np.stack([d[o:o + 270] for o in f.loads])
        automap(recs, x.loads)
    elif what == "raw":
        num, size, section = int(sys.argv[4]), int(sys.argv[5]), sys.argv[6]
        start = int(sys.argv[7]) if len(sys.argv) > 7 else 0
        import xml.etree.ElementTree as ET  # noqa: PLC0415
        root = ET.parse(xml_path).getroot()
        rows = [ssxml.flat(e) for e in root.find(section)]
        b = f.by_num[num]
        n = min(len(rows), (b.size - start) // size)
        recs = d[b.data + start: b.data + start + n * size].reshape(n, size)
        automap(recs, rows[:n])
    else:
        raise SystemExit(__doc__)


if __name__ == "__main__":
    main()
