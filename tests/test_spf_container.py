import pytest

from seismoview.spf import SpfError, UnsupportedVersion, load_spf
from seismoview.spf.reader import SpfFile

from spf_synth import ELEMS, NODES, build_stream, zip_bytes


def write(tmp_path, data: bytes, name="m.spf"):
    p = tmp_path / name
    p.write_bytes(data)
    return str(p)


def test_reads_synthetic_model(tmp_path):
    m = load_spf(write(tmp_path, zip_bytes(build_stream(NODES, ELEMS))))
    assert m.node_names == ["n1", "n2", "n3", "n4"]
    assert m.coords[3:6] == [0.0, 0.0, 3.0]
    assert m.elem_names == ["C1", "B1", "C2", "M1", "L1"]
    assert m.elem_types == ["elfrm", "elfrm", "elfrm", "lmass", "linLink"]
    # unused node slots contain garbage and must not become nodes
    assert m.elem_nodes == [[0, 1], [1, 2], [2, 3], [1], [0, 3]]
    assert not m.warnings


def test_unknown_element_type_takes_valid_slots_only(tmp_path):
    elems = ELEMS + [("X1", 99, ["n1", "n2", "n3"])]
    m = load_spf(write(tmp_path, zip_bytes(build_stream(NODES, elems))))
    assert m.elem_types[-1] == "type 99"
    assert m.elem_nodes[-1] == [0, 1, 2]
    rows = m.details("element", len(elems) - 1)[0]["rows"]
    assert any(r["s"] == "raw" and "not yet identified" in str(r["v"]) for r in rows)


def test_garbage_marker_inside_block_is_ignored(tmp_path):
    f = SpfFile(write(tmp_path, zip_bytes(build_stream(NODES, ELEMS, garbage_marker_in_elements=True))))
    assert [b.num for b in f.blocks] == list(range(11))
    assert f.by_num[6].size == len(ELEMS) * 1976


def test_raw_stream_accepted(tmp_path):
    m = load_spf(write(tmp_path, build_stream(NODES, ELEMS), "stream.bin"))
    assert len(m.node_names) == 4


def test_unknown_version_fails_clearly(tmp_path):
    with pytest.raises(UnsupportedVersion, match=r"Version_No 103"):
        load_spf(write(tmp_path, zip_bytes(build_stream(NODES, ELEMS, version_no=103))))


def test_not_seismostruct(tmp_path):
    from spf_synth import header
    data = header(magic="something else") + b"\x00" * 100
    with pytest.raises(SpfError, match="not a SeismoStruct stream"):
        load_spf(write(tmp_path, zip_bytes(data)))


def test_zip_without_stream_entry(tmp_path):
    with pytest.raises(SpfError, match="no SPF_fileStream.spf"):
        load_spf(write(tmp_path, zip_bytes(b"abc", entry="other.bin")))


def test_details_have_statuses(tmp_path):
    m = load_spf(write(tmp_path, zip_bytes(build_stream(NODES, ELEMS))))
    secs = m.details("node", 1)
    rows = secs[0]["rows"]
    assert rows[0] == {"k": "Node_Name", "v": "n2", "s": "ok"}
    assert {r["s"] for r in rows} <= {"ok", "inf", "raw"}
    assert any(r["s"] == "inf" and "raw" in r["n"] for r in rows)
    undecoded = [s for s in secs if s["title"] == "Undecoded bytes"][0]["rows"]
    assert undecoded and all(r["s"] == "raw" for r in undecoded)
