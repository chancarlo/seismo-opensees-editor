# NOTES: status and file-format knowledge

Read this first when continuing the work in a new session.

## Status (2026-12-12)

Done (minimal first version):
- `.spf` reader (`seismoview/spf/`): container, header and version check, block splitting, project
  counts, units, nodes, elements, element classes (elfrm, linLink, lmass), constraints, point loads.
  Everything else is shown as raw blocks (Tables → File structure).
- SeismoStruct XML reader (`seismoview/ssxml.py`): ground truth for parity tests; also openable in the viewer.
- OpenSeesPy runner (`seismoview/opensees/`): runs the script in a subprocess with a recording wrapper.
- Local server (`seismoview/server.py`) and browser viewer (`seismoview/web/`, three.js r187 bundled).
- Browser-only viewer (no Python, no server) for `.spf` and `.xml`: `seismoview/web/standalone.html` +
  `seismoview/web/local/*.js` (JS port of the readers; `local/layout.js` is GENERATED from
  `seismoview/spf/layout.py` by `tools/export_layout_js.py`). `tools/build_artifact.py` assembles it into
  `dist/artifact/`, published as the claude.ai artifact "SeismoView model viewer"
  (https://claude.ai/artifact/TPFWjaCF7zJmCb4z1BJG3k, slug d5a8e96e-6e6e-4bf6-8c4e-b30904df70c3).
  Republish after changes with publish_files (slug + base_version). `tests/test_js_parser.py` checks the
  JS parser against the Python reader (needs node). `.py` scripts cannot run in the page.
- Tests: 35 passing, including 10 `.spf`↔`.xml` parity tests on the user's `S52_full_TH` pair (13,160 nodes,
  18,154 elements, 722 classes, 2,459 constraints, 9,779 loads: every decoded field matches).

Performance: S52 (57 MB stream) loads in ~0.5 s; a synthetic 15k-node/25k-element model loads in
~0.4 s; the browser builds the scene in ~60 ms (one draw call per layer, screen-space CPU picking).

Not done / next steps:
- Decode blocks 2 (materials), 3 (sections), 8 (curves), 9 (stages), 11-23 (settings etc.).
- Other element/class types (infrmFB, infrmDB, truss, infill, shell, NL links, dashpots, ...): type
  numbers, node counts and class record layouts are unknown. Elements of unknown types are still drawn
  (node slots taken while they name existing nodes) and flagged.
- Confirm the "unverified" (`inf`) fields with new pairs (list below).
- Viewer ideas: show constraints (rigid links/diaphragms) and supports, labels, orthographic camera,
  colour by class/section.

### Sample files

The user's pair `S52_full_TH.spf` + `S52_full_TH.xml.zip` (XML zipped, 64 MB unzipped) is NOT committed
(`tests/data/pairs/` is git-ignored: the user's models are private). Ask the user to upload pairs again
and put them in `tests/data/pairs/`. Parity tests skip when no pair is present.

### Pairs still needed (what each one proves)

1. Fixity: nodes with each of the 6 fixity directions set alone; a non-structural node; element ends with
   each release set alone (currently dir 0/1 and 3/4 always equal; releases 0, 2, 4, 5 never set).
2. Element rigid offsets at both ends; IsPrimary, Detailing, Brittle, Smooth, Accessible, OutPutStrs
   changed; Lap_Length_Index, Xcor100Long/Trans non-zero.
3. Long names (60+ characters) for node, element, class, section: confirm the 128-byte string field width.
4. One element of each other type; their classes (sizes and fields of block 4 records).
5. Point loads in rx/ry/rz, other load types/categories; constraints with single DOFs; damping types
   other than No_Damping; diaphragm types other than XYplane.
6. Several material and section types (to start blocks 2 and 3).
7. Any file saved by another SeismoStruct version (to learn how the layout changes with Version_No).

## Tools

- `tools/spf_automap.py SPF XML nodes|elements|loads|raw|hexdump ...`: for every XML field prints the
  record offsets where the value matches in all records (float64 within the XML rounding, int32, bool,
  UTF-16 string). This is how every offset below was found. Needs numpy.
- `seismoview/spf/layout.py` holds every field (name, type, offset, status ok/inf).

## SeismoStruct .spf format (Version 2027 Release 1 Build 2, Version_No 102)

General:
- Zip archive with one entry `SPF_fileStream.spf`, a little-endian binary stream. The program is
  written in Delphi: records are packed (no alignment), `string[n]` ShortStrings are used for units.
- Strings: fixed 128-byte fields of UTF-16LE (64 WideChars), NUL-terminated. **Bytes after the NUL are
  uninitialised memory**: stale pointers (`... f7 7f 00 00`, `... 69 00 00 00`) and even stale copies
  of block markers. Never interpret them.
- Unused element node slots are not cleared either (garbage, not empty strings).
- Values: float64 and int32; bools are one byte 0/1; enums one byte.

Header (offset 0, 144 bytes): Program_ID wstr[64 bytes] `/&SeismoStruct file&/`; i32 Version @64 (2027),
Release @68 (1), Build @72 (2), Version_No @76 (102); VerifyProgramID wstr[64 bytes] @80. The reader
accepts only Version_No values listed in `layout.KNOWN_FORMATS` and otherwise fails with a message.

Blocks: each starts with the ShortString marker `08 "Section:"` and an int32 block number (13 bytes),
data follows. Blocks 0..23 appear in order. Block sizes are not stored. **Stale marker copies occur
inside block data** (e.g. `Section:` + 6 inside element records), so the reader computes block ends
from record counts where it can (nodes, elements, constraints, loads) and otherwise takes the next
marker whose number is higher than the current block's.

Observed block sizes in S52 (data bytes): 0: 399, 1: 202, 2: 3297 (3 materials, 1099 each?),
3: 14,153,769 (549 sections, not a whole multiple of 549), 4: 233,993, 5: 2,237,200, 6: 35,872,304,
7: 2,018,500, 8: 97,286 (2 curves x 3000 steps), 9: 28, 10: 2,640,330, 11-16: 0, 17: 756, 18: 0,
19: 4580, 20: 546, 21: 322, 22: 186, 23: 281.

Block 0, project data (offsets from data start, int32): Analysis_Type @0 (inf), No_Mats @4, NoSecs @8,
No_of_linLink_Classes @40, No_of_elfrm_Classes @48, No_of_lmass_Classes @168, NoNodes @200, NoElems @204,
NoConstr @208, NoCrv @212, NoStg @216 (inf), NoLod @220. Probably the XML order: infrmDB @36?, NLlink @44?,
elfrmH @52? ... (all zero in S52, unverified). @16 holds a pointer-like garbage value.

Block 1, units: six `string[32]` (33 bytes: length byte + 32 chars) at 0, 33, 66, 99, 132, 165: Length,
Force, Mass, Acceleration, Stress, Weight. UnitsType_Reinf i32 @198 (inf).

Block 4, element classes: records of each class type in sequence; S52 order elfrm (549), linLink (139),
lmass (34). The reader checks that counts x sizes equal the block size and otherwise shows the block raw.
- elfrm, 355 bytes: name wstr @0; @128 one unknown byte (0); Section wstr @129; Parameter0..4 f8 @257..289
  (4 inf); damping pattern @297; Element_Mass f8 @347 (inf).
- linLink, 226 bytes: name @0; Damping_Parameter_0..5 f8 @128..168 (XML calls them damping parameters,
  they look like stiffnesses); damping pattern @176.
- lmass, 226 bytes: name @0; Mass_0..5 f8 @128..168; damping pattern @176.
- damping pattern (50 bytes): Type_of_Damping u8 (3 = No_Damping, only value seen), Mass_Parameter,
  Stiffness_Parameter, Period_1, Damping_Ratio_1, Period_2, Damping_Ratio_2 (f8), Is_Tangent_Stiffness (u8).

Block 5, nodes: NoNodes x 170 bytes, no count field. Node_Name wstr @0; X, Y, Z f8 @128, 136, 144;
Is_Structural_Node @152 (inf); Fixed_Dir_0..5 @153..158 (2 and 5 verified, others inf); @159 unknown;
Output @160; Loaded_in_Tsunami @161 (inf); Tsunami_Weighting_Factor f8 @162 (inf).

Block 6, elements: NoElems x 1976 bytes. name wstr @0; class wstr @128; type i32 @256 (4 = elfrm,
8 = lmass, 20 = linLink; node counts 2, 1, 2); i32 @260 = index of the class within its class type for
elfrm/linLink (not lmass), repeated @280; node names: 8 slots of 128 bytes @285 (slots beyond the node
count are garbage); node1_orient wstr @1309, node2_orient wstr @1437 (e.g. `deg=90.0000`, `default`);
coordinates: 8 slots of X, Y, Z f8 @1565 (24 bytes each); orientation points X1o, Y1o, Z1o @1757 and
X2o, Y2o, Z2o @1781; offsets X1..Z2 f8 @1805..1845 (inf, all zero); releases 0..5 @1853..1858 (1, 3
verified); Activation f8 @1859 (-1e20); Deactivation f8 @1867 (1e20); OutPut @1875; OutPutStrs @1876,
IsPrimary @1877, Detailing @1878, Brittle @1879, Smooth @1880, Accessible @1881 (inf); Lap_Type i32
@1882; Lap_Length_Index i32 @1886 (inf); Lap_Length f8 @1890; Xcor100Long f8 @1898, Xcor100Trans f8 @1906
(inf); 1914..1975 unknown (zero).

Block 7, constraints: NoConstr variable-size records, 140 + 128 x n bytes. Constraint_Type u8 @0
(0 = Rigid_Diaphragm, 1 = Rigid_Link); Master_Node wstr @1; Diaphragm_Type u8 @129 (0 = XYplane);
DOF_0..5 u8 @130..135 (2 verified; 0/1 and 3/4/5 always equal in S52); No_Slave_Nodes i32 @136; slave
names wstr x n @140.

Block 9, stages (identified, not wired in): f8 Stage_Beggining @0 (0.0), f8 Stage_End @8 (150.0),
i32 Stage_No_of_Steps @16 (3000), f8 Stage_DT @20 (0.05). One stage in S52.

Block 10, point loads: NoLod x 270 bytes. Category u8 @0 (0 = Permanent Load, 1 = Dynamic Time-history
Load); Node wstr @1; Direction u8 @129 (0 = x, 1 = y, 2 = z); @130..132 unknown (0); Load_Type u8 @133
(0 = force, 2 = acceleration); Load_Value f8 @134; Curve_Name wstr @142.

XML export notes: numbers are rounded (e.g. `67.4919`, `3.0397E+007`), so comparisons use half a unit in
the last written digit. Element node tags are `Project_Element_node1..N`. Element classes are grouped by
type under `Element_Classes/<kind>_Class`.

## OpenSeesPy notes

- openseespy 3.8.0 works on Python 3.13 (Linux x86_64; the package imports `openseespylinux.opensees`).
- `getNDM()` returns a list; `nodeDOFs()` is empty before an analysis numbers the DOFs (use `ndf` from
  printModel JSON); `eleType(tag)` gives the C++ class name (e.g. `ForceBeamColumn3d`).
- printModel JSON: `StructuralAnalysisModel.properties` (uniaxialMaterials, nDMaterials, sections,
  crdTransformations) and `.geometry` (nodes, elements). It can contain invalid JSON (nan, trailing
  commas): `runner.lenient_json` repairs that. Elements reference `crdTransformation` and `sections` by name.
- Timeouts use `_thread.interrupt_main` (works on Windows too); the model built so far is still read.
