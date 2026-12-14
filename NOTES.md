# NOTES: status and file-format knowledge

Read this first when continuing the work in a new session.

## Status (2026-12-14)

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
- Tests: 104 passing (2 skipped on purpose, see "probe pairs" below), including `.spf`↔`.xml` parity on
  three pairs (S52: 13,160 nodes, 18,154 elements, 722 classes, 2,459 constraints, 9,779 loads, 549
  sections: every decoded field matches), JS↔Python parity for `.spf` (node) and `.xml` (headless Chromium).
- Second round (user: "all elements viewable including points, links, mass, loads; extruded view; releases,
  offsets"): `Model` carries supports, constraints, nodal loads, nodal masses, releases, end offsets and
  extruded section shapes (`Model.geometry()` payload keys `dofs, supports, constraints, loads, masses,
  end_offsets, releases, solid`), filled by all three readers and the JS ports. Constraints and loads are
  selectable items (`details('constraint'|'load', i)`). The viewer draws: supports (■ fixed, ▲ pinned,
  ◆ partial), constraint lines master→slave (diaphragms faint), load arrows (fixed length; moments as
  double heads), nodal masses (OpenSees), release rings, rigid end offsets, zero-length 2-node elements as ⊠,
  1-node elements (masses) as dots; every layer has a legend toggle. "Extruded" mode draws members with their
  section (one mesh, ray-cast picking; built on first use, S52 in ~0.3 s); colour by element type,
  orientation or section; opacity slider; key `E` toggles the mode.
- Layer panel group "Points" (first): Nodes (synced with the header checkbox, key `N`) and one-node
  elements (key `P`). Picking skips point and zero-length symbols whose layer is off.

- Definitions data (third round): `Model.defs[kind]` for kind in section / class / material, each
  `{title, cols, names, rows}` (a cell is a string, a number or a list of numbers), plus per-element
  `elem_class`, `elem_section`, per-section `section_materials` and `section_profile` (index in
  `solid.profiles`). `details('section'|'class'|'material', i)` gives a definition's full page. Filled by the
  `.spf` and `.xml` readers, the JS ports and the OpenSeesPy runner (where `class` holds the geomTransf
  transformations).
- Interface round (user's plan, approved as "Below floor 2. Clip 3. Yes 4. Do all at once"), all in
  `seismoview/web/`:
  - `analysis.js` (pure functions, no three.js; tested by `tests/test_analysis.py` through
    `tests/analysis_dump.mjs`): `memberKinds` (member type from the name prefix, else from the geometry,
    flagged `guessed`), `detectLevels`, `detectGrids`, `modelChecks`, `prismCut` (cut faces), `cluster`
    (returns the median of each cluster, a value taken from the data).
  - Member type prefixes (user's convention, from their table): WL wall pier, CL column, BM beam, CB coupling /
    transfer beam, SG slab strip, RA rigid arm, RF rigid frame, LSH shear link, M_LEVEL_ floor mass. An RF
    element touching a floor mass node is "Rigid frame (star)". Links (second table from the user): zero-length
    linear springs written by the user's exporter, element name "L" + role code, class `LIN_<code>_<n>` (LIN =
    linear elastic link class, n only an index): LVT vertical tie (joins coincident nodes where wall piers
    meet), LCS coupling-beam shear link (carries coupling-beam shear at mid-span), LSH wall shear (in-plane
    shear spring at the bottom of each wall pier-storey; nonlinear in the user's nonlinear variant), LRS rotation
    spring and LHG hinge (older options, not used in S78). Prefix match is case-insensitive, longest
    prefix first, and the prefix must end the name's leading letters (`RA` does not match `RAMP1`) unless it
    ends with a non-letter itself (`M_LEVEL_`). Unmatched names (flagged guessed): one node → Point element,
    more than two → Shell / area element, zero length or a link/spring/bearing element type → Link, vertical →
    Wall pier if the section aspect is ≥ 4 else Column, horizontal → Slab strip if the section is ≥ 3 times
    wider than deep else Beam, inclined → Brace.
  - Levels: rigid diaphragm master heights; else floor masses (if few per height); else heights where many
    horizontal members start. The lowest support height is "Base". Heights closer than 1e-5 × the model's
    height are one level.
  - Level clearance (so a cut at a floor does not slice the slab/beams there): for each level, the largest
    half vertical extent of the horizontal extruded members at that level ×1.02, at least 2% and at most 45%
    of the smaller adjacent storey. A bound "at level k" is z_k ± that clearance (side +1 = just above the
    floor's members). Plan of level k = from just above level k−1 to just above level k.
  - Clip mode: GPU clipping planes (half-spaces n·p ≤ c in centred coordinates) plus cut faces drawn on
    extruded members crossing a plane. Filter mode: an element is shown when its centroid is in the range.
    A node is shown when an element using it is shown, or it is free and in the range, or it is a diaphragm
    master with a visible slave. Hidden, clipped and filtered items cannot be picked.
  - One per-element visibility mask (`elemVis` = isolate/hide stack × range × slab mode) drives every layer;
    symbols carry an owner (`own`) element or node.
  - Extruded view: slabs (member type Slab strip) can be solid / see-through / outline / hidden. Symbols are
    lifted towards the camera in the vertex shader (`uLift`, 1.25 × the 90th percentile of half the smaller
    section dimension) so those behind a solid are hidden;
    "show through" turns off their depth test. Layer on/off state is kept separately for Lines and
    Extruded mode; loads start off in Extruded mode, diaphragm master restraints (their own layer) in both.
  - Orthographic camera (frustum = model radius, zoom changes the scale) with a scale bar; Top/Front/Side
    use it. Elevations along a grid line or a drawn line keep a slab of ± slice thickness.
  - Selection: click / Ctrl+click / Shift+drag (window left→right, crossing right→left) / select by;
    multi-selection summary in Properties.
  - Browser storage (localStorage): `seismoview-prefixes` (the prefix table, stored as `{v: 2, rows}`; an
    older plain-array table gets the prefixes added in v2, `PREFIXES_ADDED_V2`, appended when missing) and
    `seismoview-levels:<file name>:<node count>:<element count>:<up axis>` (edited levels).
  - `sectionsvg.js` draws a rect or circle section with dimensions (size in the file's length unit).
  - UI test: `tests/test_viewer_ui.py` runs `tests/ui_smoke.cjs` (headless Chromium) on a synthetic `.spf` and,
    when present, on S52 and S78: no console errors; levels, plan, elevation, selection, isolate/hide/back,
    range, definitions, checks, labels, the prefix dialog, the element summaries, the plan mouse (middle-drag
    pans, left-drag gives a 3D storey) and the Reference E dialog work.
  - Plans (user: "make the plan more intuitive; select a plan to view"): toolbar picker `#plan-pick`, Levels
    tab rows (top level first; a click opens the plan; inputs only behind "Edit levels"), PgUp / PgDn, and a
    level list along the view's right edge. A plan switches to Extruded (when there are extruded members) so
    walls and columns show as footprints, ortho camera straight down, and fits the plan with its grid
    bubbles into the part of the view the bars leave free. Mouse (user: "to rotate from plan to 3D I just
    want to use the mouse"; "middle button pans"): left drag rotates everywhere; in a plan it turns the
    storey into 3D ("3D storey" once the camera is more than 1° off straight down, `planTilted()`; the
    grid bubbles hide; "Plan view" snaps back, as does Top). PgUp / PgDn and the level list move the camera
    with the storey, keeping the angle. Middle and right drag pan (`controls.mouseButtons`; middle-button
    auto-scroll is prevented), wheel zooms. Each view keeps its
    own ticks (`visKey()` = 'plan' in a plan): plans start without slab strips, rigid arms, star rigid frames,
    floor masses, links/springs and point elements (`PLAN_HIDDEN_KINDS`; ticks in Show ▾ or the Display
    tab). Members that start at the plan's level and go up are left out (`elemZlo/elemZhi`), so the
    clearance above the floor does not show (or let a click pick) the storey above. Grid lines are drawn
    dashed with bubbles: numbers for lines at constant x, letters for constant y (`gridLabels`, model-wide,
    so a grid keeps its label on every level). Search or a link to an item outside the plan's storey moves
    the plan to that item's level (`planLevelFor`). Exit restores the range, slab mode, view mode and camera
    from before the plan. When the view bar and the selection bar would overlap, the selection bar moves
    under it (`placeBars`).
  - Element Properties (user: "section size, material, releases, stiffness modifiers"): a summary built
    from the definitions (`elementSummary`): member (type, length, storey), section (size, height direction,
    bars, figure), the section's materials (mean strength, E), stiffness from the element class, ends
    (releases, rigid offsets), nodes; then the full record collapsed ("All record fields"). Rows marked
    "derived" carry a meaning worked out from the values (see the class notes in the format section).
    "Effective modulus" = class stiffness ÷ gross section property (rectangle: A = bh, I = bh³/12, J by the
    usual series; circle), not shown for rigid members. Columns not understood (e.g. Dimension_ID2) stay in
    the full record only. OpenSees elastic beams show their own E, G, A, J, Iy, Iz.
  - Stiffness modifiers (user: "see the equivalent stiffness modifiers for a member"): modifier = class
    stiffness ÷ (reference E × gross property), G = E ÷ 2(1 + ν), ν 0.2 by default (fits S78: column GJ
    then gives 0.70 like their EI). The file has no E for these classes, so a Reference E table (dialog from
    the Display tab or the "reference E" row) gives E per member type and storey range (from just above
    level A up to and including level B; an "All other members" row as fallback), saved in the browser per
    model (`seismoview-refe:<file>:<nodes>:<elements>:<up>`). Until the user saves one, a suggestion is used
    (`suggestRefE`): for wall piers, columns and coupling beams, per storey the most common EA ÷ A of the
    storey's columns and coupling beams (their EA taken as not reduced), in bands of equal E; for beams the
    most common EA ÷ A of all beams. S78 suggestion: 35.4 GPa up to L19, 29.6 GPa above, beams 29.5 GPa;
    modifiers then walls 0.51 / 0.51 / 0.26 / 0.25, columns 1.00 / 0.70 / 0.70 / 0.70, coupling beams
    1.00 / 0.20 / 0.20 / 0.10. Slab strips get no row (their in-plane values are not a material stiffness).
    Properties shows a table (stiffness, modifier, effective modulus) right under Member; a multi-selection
    groups the members by modifier set (EA / EI / EI / GJ).

- Portable Windows program (user chose "Option A"): `launcher/` (Go, standard library only) embeds the
  browser-only viewer (the artifact files, copied to `launcher/web/` by `tools/build_exe.py`, git-ignored) and
  builds as `dist/SeismoView.exe` (~9 MB, `-H windowsgui`: no console; icon and version details from
  `launcher/icon.png` via go-winres, optional). Design:
  - serves on 127.0.0.1, port 47830 (fixed so the page origin, and with it the browser's saved levels and
    prefixes, stays the same between runs; the next 9 ports are tried when another program holds it);
  - a model named on the command line (drag onto the .exe, "Open with") is registered as `/?f=<id>`; the page
    gets `window.SEISMOVIEW_EXE = {live, open: {url, name}}` injected before `</head>`, fetches
    `/api/file/<id>?t=<token>` (random token per run) and parses it in the page as a dropped file would be;
  - a second start finds the running copy (`GET /api/hello`), hands its files over (`POST /api/open`, needs
    header `X-SeismoView: open`, which another site's page cannot send without a CORS preflight), opens the
    windows and ends;
  - every request must have Host 127.0.0.1:<port> or localhost:<port> (DNS rebinding); `Cache-Control:
    no-store`; content types from its own table (the Windows registry can map .js to text/plain);
  - each page holds an EventSource on `/api/live`; the program ends 5 s after the last one closes (a reload
    reconnects within 1 s), or 2 minutes after start if no page ever connects;
  - windows: `msedge.exe --app=<url>` (Program Files (x86), Program Files, LocalAppData), then Chrome, then
    `rundll32 url.dll,FileProtocolHandler`; errors and `--version` go to a message box.
  The Linux build of the same code is tested by `tests/test_launcher.py` + `tests/exe_smoke.cjs` (serving,
  hand-over, refusals, ending, model files unchanged). The Windows .exe itself has not been run here: Wine 9.0
  crashes at start in this container. First confirmation on Windows is up to the user.

Performance: S52 (57 MB stream) loads in ~0.5 s; a synthetic 15k-node/25k-element model loads in
~0.4 s; the browser builds the scene in ~60 ms (one draw call per layer, screen-space CPU picking).

Not done / next steps:
- Decode blocks 2 (materials), the rest of 3 (sections: only name/type/materials/dimensions of rcrs and rcars
  are known), 8 (curves), 9 (stages), 11-23 (settings etc.). Other section types need their record size
  (block 3 is walked record by record; an unknown type stops decoding with a warning).
- Other element/class types (infrmFB, infrmDB, truss, infill, shell, NL links, dashpots, ...): type
  numbers, node counts and class record layouts are unknown. Elements of unknown types are still drawn
  (node slots taken while they name existing nodes) and flagged.
- Confirm the "unverified" (`inf`) fields with new pairs (list below).
- Which element end/DOF each `Release_k` flag means is not known (drawn at mid-length). Ask the user what
  BM1/BM3/BM5/BM7 in probe_releases release in SeismoStruct (they set Release_0..3 respectively).
- Element offsets (@1805) are still unverified: every sample has zero offsets. The pair named
  "probe_rigidlink_offset" models the offset with a rigid link instead (n2→n3, DOF_0 only).
- Viewer: reinforcing bars are not drawn in the section figure; extruded shells/infills (thickness) are not
  drawn; no colour by class. Members whose section has no known shape are not extruded (the check "Members
  with no section drawn" lists them).
- `Damping_Parameter` (class records): what the value means is not verified.

### Sample files

Pairs received: `S52_full_TH.spf` + `S52_full_TH.xml.zip` (Version_No 102), `probe_releases.spf/.xml` and
`probe_rigidlink_offset.spf/.xml` (Version_No 101, SeismoStruct 2026 R2 B50). In both probe pairs the
`.spf` has Analysis_Type 5 and no point loads while the `.xml` has Analysis_Type 1 and time-history loads:
they were saved from different model states, so `test_point_loads` and the NoLod/Analysis_Type checks skip
for them (`states_differ` in the parity test). Everything else matches, which verified: format 101 = 102
layout, Fixed_Dir_0/1, DOF_0/1, Release_0..3, sections (type rcars, record 25,709 bytes).

`S78_TH_base.spf` + `S78_TH_base.zip` (the XML zipped): the `.spf` was saved by Version 2027 Release 1
**Build 5** (Version_No 102), the XML says Build 2. The layout is the same as Build 2: every decoded field
matches the XML (16,861 nodes, 27,368 elements: 23,716 elfrm, 3,618 linLink, 34 lmass; 2,279 classes; 2,045
sections; 3 materials; 10,037 point loads; 114 supported nodes; 2 elements with releases; no constraints) except
two values that really differ in the files: Build (5 vs 2) and Weight_Unit (`.spf` stores `KN/m3`, the XML
`kN/m3`); `KNOWN_DIFFERENCES` in `tests/test_spf_xml_parity.py` lists them. The orientation rule holds for
all 23,716 elfrm (+X reference for vertical members, +Z otherwise; deg 0/90/180/270 and 2 at deg=0.0003).
Without diaphragms the viewer takes the levels from the 34 floor masses (Base -2 m, L1 2 m, L2 7 m, ...,
137 m). Element names `LVT*` (1,468) and `LCS*` (974), both linLink, are vertical ties and coupling-beam
shear links (the user's second table, see the member type prefixes above).
Stiffness found in S78 (class Parameter0..3 divided by the gross section of the drawn profile): columns and
coupling beams give E (from EA) of 29.6 or 35.4 GPa (two grades; e.g. 4700√f'c for f'c ≈ 40 and 57 MPa);
with E from EA as the base, columns EI 0.70, coupling beams and most beams EI 0.20, walls EI in-plane 0.99
and out-of-plane 0.51 with E from EA itself about half (15–18 GPa), so walls are about 0.5 / 0.5 / 0.26 of
the gross EA / EI in-plane / EI out-of-plane. Slab strips give 300–550 GPa from EA: their in-plane values are
not a material stiffness (probably set for the floor diaphragm). The file's concrete material
(Default_Existing_con_ma, fc 20 MPa, E 21,019 MPa = 4700√20) is not what these values use: E is not an input
of the elfrm class, the exporter writes the stiffnesses themselves.
Project_Element_X2/Y2/Z2_orient hold garbage here too (e.g. -6.1e19), shown as stored.

The pairs are NOT committed
(`tests/data/pairs/` is git-ignored: the user's models are private). Ask the user to upload pairs again
and put them in `tests/data/pairs/`. Parity tests skip when no pair is present.

### Pairs still needed (what each one proves)

1. Fixity: rx and ry set separately (dir 3/4 always equal so far); a non-structural node; releases 4 and 5
   (never set so far) and which end/DOF each release flag means.
2. Element rigid offsets (Project_Element_Offset*, non-zero) at both ends; IsPrimary, Detailing, Brittle, Smooth, Accessible, OutPutStrs
   changed; Lap_Length_Index, Xcor100Long/Trans non-zero.
3. Long names (60+ characters) for node, element, class, section: confirm the 128-byte string field width.
4. One element of each other type; their classes (sizes and fields of block 4 records).
5. Point loads in rx/ry/rz, other load types/categories; constraints with single DOFs; damping types
   other than No_Damping; diaphragm types other than XYplane.
6. Several material and section types (to start block 2; other section types for the extruded view:
   steel I/H, circular, T, L, box, ...).
8. Any pair where the `.spf` is saved right after the `.xml` export (same state), with point loads, in
   format 101 (to confirm the load layout for 2026 files).
7. Any file saved by another SeismoStruct version (to learn how the layout changes with Version_No).

## Tools

- `tests/js_dump.mjs` / `tests/js_dump_browser.cjs`: dump what the browser parser produces (Node, or headless
  Chromium for XML since Node has no DOMParser) for the JS↔Python parity test.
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

Block 3, sections: records in sequence, size by section type (sstr Type @128): rcrs (rectangular RC)
25,781 bytes, rcars 25,709 bytes. Name wstr @0; Type `string[16]` @128 (17 bytes); Material_ID0..2 wstr
@145, @273, @401; Dimension_ID0..2 f8 @913, @921, @929 (all verified on 549 + 1 + 1 sections). For both
types Dimension_ID0 = height, Dimension_ID1 = width (Dimension_ID2 = cover 0.025). The other ~24.8 kB
(reinforcement patterns, confinement, shear capacity, ...) are not decoded.

Element orientation (used by the extruded view): node 2 → (X1_orient, Y1_orient, Z1_orient) is a unit
reference vector normal to the axis: +X for vertical members, +Z for all others (S52: 16,944 elfrm, no
exception). `node1_orient` = `deg=a` rotates it about the axis (node 1 → node 2) by a; the result is the
direction of the section HEIGHT, the width lies across it. Evidence: in S52, 3,088 wall rigid links end at
exactly ±height/2 along that direction (deg 0/180: along the reference vector; deg 90/270: across it); slab
strips (`SG*`, 2.4 x 0.23 at deg=90) and beams (`BM*` 0.5 x 0.9, `CB*` 0.3 x 1.4) come out with their width
horizontal. The sign of the rotation is not verified (irrelevant for symmetric sections). Orientations that
are not `deg=` (e.g. an orientation node) use the stored point unrotated (flagged).

Block 4, element classes: records of each class type in sequence; S52 order elfrm (549), linLink (139),
lmass (34). The reader checks that counts x sizes equal the block size and otherwise shows the block raw.
- elfrm, 355 bytes: name wstr @0; @128 one unknown byte (0); Section wstr @129; Parameter0..4 f8 @257..289
  (4 inf); damping pattern @297; Element_Mass f8 @347 (inf). Meaning worked out from S52/S78 values (not
  given by the file; the viewer marks it "derived"): Parameter0 = EA, Parameter1 = EI with the section height
  bending (b·h³/12), Parameter2 = EI the other way (h·b³/12), Parameter3 = GJ; Parameter4 always 0.
- linLink, 226 bytes: name @0; Damping_Parameter_0..5 f8 @128..168 (XML calls them damping parameters;
  they act as the six spring stiffnesses, local x, y, z, rx, ry, rz: "derived" in the viewer); damping
  pattern @176.
- Material parameter lists (derived from the values): con_ma Properties = [fc, ft, Ec, εc, γ] (E index 2),
  stl_mp = [Es, fy, μ, R0, A1, A2, A3, A4, ?, γ] (E index 0); `MATERIAL_E` in app.js.
- lmass, 226 bytes: name @0; Mass_0..5 f8 @128..168; damping pattern @176.
- damping pattern (50 bytes): Type_of_Damping u8 (3 = No_Damping, only value seen), Mass_Parameter,
  Stiffness_Parameter, Period_1, Damping_Ratio_1, Period_2, Damping_Ratio_2 (f8), Is_Tangent_Stiffness (u8).

Block 5, nodes: NoNodes x 170 bytes, no count field. Node_Name wstr @0; X, Y, Z f8 @128, 136, 144;
Is_Structural_Node @152 (inf); Fixed_Dir_0..5 @153..158 (0, 1, 2, 5 verified; 3/4 inf); @159 unknown;
Output @160; Loaded_in_Tsunami @161 (inf); Tsunami_Weighting_Factor f8 @162 (inf).

Block 6, elements: NoElems x 1976 bytes. name wstr @0; class wstr @128; type i32 @256 (4 = elfrm,
8 = lmass, 20 = linLink; node counts 2, 1, 2); i32 @260 = index of the class within its class type for
elfrm/linLink (not lmass), repeated @280; node names: 8 slots of 128 bytes @285 (slots beyond the node
count are garbage); node1_orient wstr @1309, node2_orient wstr @1437 (e.g. `deg=90.0000`, `default`);
coordinates: 8 slots of X, Y, Z f8 @1565 (24 bytes each); orientation points X1o, Y1o, Z1o @1757 and
X2o, Y2o, Z2o @1781 (often garbage, even NaN); offsets X1..Z2 f8 @1805..1845 (inf, all zero); releases
0..5 @1853..1858 (0..3 verified; 4, 5 never set); Activation f8 @1859 (-1e20); Deactivation f8 @1867 (1e20); OutPut @1875; OutPutStrs @1876,
IsPrimary @1877, Detailing @1878, Brittle @1879, Smooth @1880, Accessible @1881 (inf); Lap_Type i32
@1882; Lap_Length_Index i32 @1886 (inf); Lap_Length f8 @1890; Xcor100Long f8 @1898, Xcor100Trans f8 @1906
(inf); 1914..1975 unknown (zero).

Block 7, constraints: NoConstr variable-size records, 140 + 128 x n bytes. Constraint_Type u8 @0
(0 = Rigid_Diaphragm, 1 = Rigid_Link); Master_Node wstr @1; Diaphragm_Type u8 @129 (0 = XYplane);
DOF_0..5 u8 @130..135 (0, 1, 2 verified; 3/4/5 always equal so far); No_Slave_Nodes i32 @136; slave
names wstr x n @140.

Block 9, stages (identified, not wired in): f8 Stage_Beggining @0 (0.0), f8 Stage_End @8 (150.0),
i32 Stage_No_of_Steps @16 (3000), f8 Stage_DT @20 (0.05). One stage in S52.

Block 10, point loads: NoLod x 270 bytes. Category u8 @0 (0 = Permanent Load, 1 = Dynamic Time-history
Load); Node wstr @1; Direction u8 @129 (0 = x, 1 = y, 2 = z); @130..132 unknown (0); Load_Type u8 @133
(0 = force, 2 = acceleration); Load_Value f8 @134; Curve_Name wstr @142.

XML export notes: numbers are rounded (e.g. `67.4919`, `3.0397E+007`), so comparisons use half a unit in
the last written digit. Element node tags are `Project_Element_node1..N`. Element classes are grouped by
type under `Element_Classes/<kind>_Class`.

## Version_No 101 (SeismoStruct 2026 Release 2 Build 50)

Same layout as 102 for everything checked (header, blocks 0, 1, 3, 4, 5, 6, 7; block sizes 0: 399, 1: 202).
Point loads not present in the 101 samples (block 10 empty), so their layout is assumed unchanged.

## OpenSeesPy notes

- Viewer overlays: supports from `getFixedNodes/getFixedDOFs`; constraints from the recorded `rigidLink`,
  `rigidDiaphragm`, `equalDOF(_Mixed)` calls; loads from recorded `load`/`sp` calls (with their pattern),
  plus one arrow per support for `pattern('UniformExcitation', ...)`; nodal masses from `nodeMass`;
  releases from the JSON `releasez/releasey/release` (1 = I, 2 = J, 3 = both); joint offsets from the
  recorded `geomTransf ... -jntOffset`; extruded shapes: section from the recorded `patch` calls (all `circ`
  with one centre → circle; else extent of the patches), else from the printModel fibres (extent ± half the
  fibre size), else an equivalent rectangle from A, Iz (, Iy); trusses an equivalent circle from A. Height
  along local y = vecxz × x (JSON `vecInLocXZPlane`), width along local z. `patch/layer/fiber` calls are
  recorded with the tag of the section being defined.
- openseespy 3.8.0 works on Python 3.13 (Linux x86_64; the package imports `openseespylinux.opensees`).
- `getNDM()` returns a list; `nodeDOFs()` is empty before an analysis numbers the DOFs (use `ndf` from
  printModel JSON); `eleType(tag)` gives the C++ class name (e.g. `ForceBeamColumn3d`).
- printModel JSON: `StructuralAnalysisModel.properties` (uniaxialMaterials, nDMaterials, sections,
  crdTransformations) and `.geometry` (nodes, elements). It can contain invalid JSON (nan, trailing
  commas): `runner.lenient_json` repairs that. Elements reference `crdTransformation` and `sections` by name.
- Timeouts use `_thread.interrupt_main` (works on Windows too); the model built so far is still read.
