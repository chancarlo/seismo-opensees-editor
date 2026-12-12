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

## Use

- Rotate: left drag. Pan: right drag. Zoom: wheel (towards the cursor).
- Click a node, element, support, constraint or load to see all its properties; click again on the same spot to cycle through
  overlapping items. Esc clears the selection.
- Search (`/`) by node or element name; Enter jumps to the first match.
- Views: Fit, Iso, Top, Front, Side; vertical axis Z or Y; show/hide nodes and element types.
- **Lines / Extruded** (key `E`): extruded mode draws frame members with their section shape and size,
  oriented by the element's local axes; colour by element type, orientation or section; opacity slider.
- Supports (■ fixed, ▲ pinned, ◆ partially restrained), constraints (rigid links, rigid diaphragms,
  equalDOF: lines from the master node), nodal loads (arrows), nodal masses, element releases and rigid end
  offsets are drawn, each with a toggle in the left panel; click one to see its properties. Zero-length
  elements (links, springs) are drawn as ⊠ and one-node elements (masses) as dots.
- **Points** (top of the same panel): switch nodes (key `N`) and one-node elements such as lumped masses
  (key `P`) on and off; hidden points cannot be clicked.
- **Tables** (left panel) show file-level data: for `.spf` the file structure and decoding status of every
  block, project counts, element classes, constraints; for `.py` the script run log, materials, sections,
  transformations and constraints.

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
