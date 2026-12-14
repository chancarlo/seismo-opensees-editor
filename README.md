# SeismoView

Read-only local 3D viewer for structural models:

- **SeismoStruct project files (`.spf`)**, read directly from the binary format (reverse engineered,
  see [NOTES.md](NOTES.md)); SeismoStruct does not need to be installed.
- **SeismoStruct XML exports (`.xml`, or a `.zip` holding one)**.
- **OpenSeesPy scripts (`.py`)**: the script is run for model building only (needs `openseespy`) and the
  model is read back from OpenSees.

Everything runs locally and offline: a small Python web server bound to `127.0.0.1` and a page in your
browser. three.js is bundled; no file leaves your machine. Model files are only ever opened for reading.

## Run

```bash
python -m seismoview path/to/model.spf
```

or start without a file and use **Open…** in the page. Options:

```
--port N        fixed port (default: any free port)
--no-browser    only print the URL
--mode stop     OpenSeesPy: end the script at the first analysis command (default)
--mode skip     OpenSeesPy: skip analysis commands and run the script to the end
--timeout S     OpenSeesPy: time limit in seconds (default 300)
```

Requirements: Python 3.9+, no other packages for `.spf`/`.xml`; `pip install openseespy` for `.py`.
`pip install -e .` installs a `seismoview` command.

## Browser-only version

`seismoview/web/standalone.html` reads `.spf` and `.xml` files inside the page, with no Python and no
server (OpenSeesPy scripts are not supported there). `python tools/build_artifact.py` collects it into
`dist/artifact/`, which any static web server can serve. After changing `seismoview/spf/layout.py`, run
`python tools/export_layout_js.py` to regenerate the JavaScript copy of the layout.

## Portable Windows program (SeismoView.exe)

`SeismoView.exe` is one file of about 9 MB: no installation, no administrator rights, no Python. It holds
the browser-only viewer (`.spf` and `.xml`; not OpenSeesPy `.py`) and shows it in an app window.

- Open a model: drag a `.spf`, `.xml` or zipped `.xml` file onto `SeismoView.exe`; or right-click the model,
  **Open with**, choose `SeismoView.exe` (tick "Always use this app" to open models with a double-click); or
  start the program and choose a file; or drop a file on its window.
- The window is Microsoft Edge in app mode (no address bar or tabs); Chrome if there is no Edge, else the
  default browser.
- The program serves the page on `127.0.0.1` only (other computers cannot reach it, and Windows Firewall
  does not ask), opens the model read-only and writes no files. Edited levels and the member type prefixes are
  kept by the browser, as in the web version.
- Opening another model while it runs opens another window of the same program. It ends a few seconds after
  its last window is closed.
- The program is not signed: the first time, Windows may show "Windows protected your PC". Click
  **More info**, then **Run anyway**.
- Options (from a command prompt or a shortcut): `--port N` (default 47830; the next 9 are tried if it is
  taken by another program; the saved levels and prefixes belong to the port), `--version`.

Build it with Go 1.22+ (on any system; the icon and version details need
`go install github.com/tc-hib/go-winres@v0.3.3`):

```bash
python tools/build_exe.py
```

## Use

The page has three columns: the left panel (tabs **Display**, **Levels**, **Select**, **Definitions**,
**Checks**), the 3D view, and the **Properties** panel on the right. Tables open in a drawer below the view.

### Navigate

- Rotate: left drag. Pan: middle or right drag. Zoom: wheel (towards the cursor).
- Views: Fit, Iso, Top, Front, Side; vertical axis Z or Y. Top, Front and Side switch to an orthographic
  (unskewed) camera; **Persp / Ortho** switches by hand (key `5`). A scale bar shows the length unit.
- **Lines / Extruded** (key `E`): extruded mode draws frame members with their section shape and size,
  oriented by the element's local axes; opacity slider.
- Search (`/`) by node, element, section, material or class name; Enter jumps to the first match.

### Display tab

- **Colour by** member type (default), element type, orientation or section.
- **Member types** come from the element name prefix (`WL` wall pier, `CL` column, `BM` beam, `CB` coupling /
  transfer beam, `SG` slab strip, `RA` rigid arm, `RF` rigid frame, `LSH` shear link, `M_LEVEL_` floor mass;
  `RF` touching a floor mass node is shown as "Rigid frame (star)"). Elements whose name matches no prefix are
  classed from their geometry and tagged "guessed". **Prefixes…** edits the table (kept in the browser).
- Element types and layers: supports (■ fixed, ▲ pinned, ◆ partially restrained), constraints (rigid links,
  rigid diaphragms, equalDOF: lines from the master node), diaphragm outlines, diaphragm master restraints
  (off by default), nodal loads (arrows), nodal masses, element releases, rigid end offsets, zero-length
  elements (⊠) and one-node elements (dots). Each layer remembers whether it is on separately for Lines and
  Extruded mode (loads are off in Extruded mode). Nodes: key `N`; one-node elements: key `P`.
- In Extruded mode symbols behind a member are hidden; **show through** draws them on top. **Slabs**:
  solid, see-through, outline or hidden.
- **Labels**: element, member type, section or node names, drawn when fewer than 2,000 items are visible
  (overlapping labels are left out).

### Select

- Click a node, element, support, constraint or load to see its properties; click the same spot again to
  cycle through overlapping items. For an element, Properties starts with a summary: member type, length and
  storey; section size (with a drawing), height direction and bars; the section's materials (strength, E);
  the stiffness of its element class (EA, EI both ways, GJ) with the stiffness modifier (stiffness ÷
  (reference E × gross section property)) and the effective modulus (stiffness ÷ gross section property);
  releases and rigid end offsets; nodes. The file does not hold the E the stiffnesses were made from: set it
  per member type and storey range in **Reference E…** (Display tab, or click "reference E" in Properties).
  Until you save a table, a suggestion from the file is used (per storey, the E that columns and coupling
  beams give from EA ÷ area). With several elements selected, Properties groups them by modifier set. Values whose meaning was worked out from the
  numbers rather than read from a named field are marked "derived". Every field as stored in the file
  follows under "All record fields". Ctrl+click adds or removes. Esc clears the selection; Ctrl+A selects every
  visible element.
- Shift+drag draws a box: left to right selects what is fully inside (window), right to left what the box
  touches (crossing).
- **Select tab**: select by member type, element type, class, section, level range, name (wildcards `*` `?`)
  or elements connected to the selection; replace, add to, remove from, or keep within the selection.
- The bar at the top right of the view: **Isolate** (`I`), **Hide** (`H`), **Show all** (`U`), **Invert**,
  **Zoom to** (`Z`), **Back** (`B`, undoes the last isolate/hide). Hidden, clipped and filtered items cannot
  be clicked.
- With several items selected, Properties shows a summary by member type, element type, section and level;
  click a group to select only it.

### Levels tab

- Floor levels are found from the rigid diaphragm master nodes; without diaphragms, from floor masses or
  from the heights of horizontal members. The lowest support level is "Base". The list shows the top level
  first; click a level to open its plan. Tick **Edit levels** to rename, add or remove levels; edits are kept
  in the browser for that file (**Detect again** goes back to the detected ones).
- **Range** (From / To level, or typed heights that snap to a level): **Clip** cuts members at the planes
  and draws the cut faces in Extruded mode; **Filter** keeps whole elements whose centre lies in the range.
  An optional section box limits x and y too.
- **Plans**: pick one from **Plans…** in the toolbar, click a level in the Levels tab, or use PgUp / PgDn.
  A plan shows that floor from straight above with the walls and columns of the storey below as footprints,
  dashed grid lines with numbered / lettered bubbles, a legend, and a level list on the right to jump to
  another floor. Slab strips, rigid arms, links and floor masses start hidden (**Show ▾** brings them back).
  Drag with the left mouse button to turn the storey into 3D (PgUp / PgDn keep the angle); **Plan view** or
  **Top** goes back to the plan; **Exit** returns to the view you had before.
- **Elevations**: along a grid line (found from column and wall positions) or along a line you draw with two
  clicks in a plan; slice thickness sets how much of the model either side is shown.

### Definitions tab

Sections, element classes (transformations for OpenSeesPy), materials and constraints (rigid diaphragms,
rigid links) in sortable, searchable tables with "used by" counts. A definition's page lists its fields,
draws the section shape with dimensions, links to related definitions and selects, adds or isolates the
elements that use it. A diaphragm's page has **Show in plan** and **Zoom to**.

### Checks tab

Model checks, each with a count and **Select** / **Isolate** buttons for the elements found: links whose
two nodes do not coincide, element ends attached to nothing else, element names that match no prefix, and members with
no section drawn. A count of 0 means nothing was found.

### Tables (Checks tab)

File-level data: for `.spf` the file structure and decoding status of every block, project counts, element
classes, constraints; for `.py` the script run log, materials, sections, transformations and constraints.

### Keys

| Key | Action | Key | Action |
|---|---|---|---|
| `/` | search | `E` | lines / extruded |
| Esc | clear selection, cancel line | `5` | perspective / orthographic |
| `F` | fit | `N` / `P` | nodes / one-node elements |
| `O` | open a file | PgUp / PgDn | plan of the level above / below |
| `I` `H` `U` `B` `Z` | isolate, hide, show all, back, zoom to | Ctrl+A | select all visible elements |

### What the badges mean (`.spf`)

- no badge: decoded and verified against an XML export of the same model;
- **unverified**: the value read at a position inferred from the record layout, not yet confirmed (the raw
  bytes and offset are in the tooltip);
- **raw**: bytes not decoded yet, shown in hex.

Values are never guessed. A file whose version is not known yet is refused with a message naming the
version found.

### OpenSeesPy scripts

The script runs in a separate Python process, in its own folder (so it can import its helper modules and
read its input files). `openseespy.opensees` is replaced by a thin wrapper that records the model-building
calls (shown as "Definition (recorded call)", which keeps e.g. `geomTransf` vectors) and that

- stops at (mode `stop`) or skips (mode `skip`) analysis commands: `analyze`, `eigen`, ...;
- skips the analysis set-up commands and every command that writes files (`recorder`, `printModel` to a
  file, `database`, `logFile`, ...).

Your own Python code in the script still runs as written, so a script that writes files itself will still
do so. The model is then read back with `getNodeTags`, `eleNodes`, `eleType`, ... and
`printModel('-JSON')` (written to a temporary folder).

## Tests

```bash
pip install pytest numpy openseespy
python -m pytest
```

`.spf`/`.xml` parity tests run for every pair `NAME.spf` + `NAME.xml` (or `NAME.xml.zip`) placed in
`tests/data/pairs/` (git-ignored: model files are private) or in the folder named by `SEISMOVIEW_PAIRS`.

`tests/test_analysis.py` (member types, levels, grids, checks, cut faces) and `tests/test_viewer_ui.py` (the
page driven in headless Chromium by `tests/ui_smoke.cjs`) need `node`; the UI test also needs Playwright with
Chromium, and both skip when these are missing. `tests/test_launcher.py` builds the portable program for the
system the tests run on (needs Go) and drives it with `tests/exe_smoke.cjs`.
