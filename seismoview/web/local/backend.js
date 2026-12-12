// Browser-only backend: parses a model file chosen by the user, entirely in the page.
// Nothing is uploaded anywhere; the file is read with File.arrayBuffer().
import { loadSpf } from './spf.js';
import { loadSsxml } from './ssxml.js';
import { isZip, listZip, readEntry } from './zip.js';

export async function openLocalFile(file) {
  const name = file.name;
  const low = name.toLowerCase();
  if (low.endsWith('.py')) {
    throw new Error('OpenSeesPy scripts (.py) need Python and OpenSees, which cannot run in a web page. ' +
      'Open them with the local app: python -m seismoview model.py');
  }
  const u8 = new Uint8Array(await file.arrayBuffer());
  if (low.endsWith('.xml')) return loadSsxml(new TextDecoder().decode(u8), name);
  if (isZip(u8)) {
    const entries = listZip(u8);
    if (entries.some((e) => e.name === 'SPF_fileStream.spf')) return loadSpf(u8, name);
    const xml = entries.filter((e) => e.name.toLowerCase().endsWith('.xml'));
    if (xml.length === 1) return loadSsxml(new TextDecoder().decode(await readEntry(u8, xml[0])), name);
    throw new Error('this zip holds neither SPF_fileStream.spf nor a single .xml file');
  }
  if (low.endsWith('.spf')) return loadSpf(u8, name);   // also accepts an already-extracted stream
  throw new Error(`unsupported file type: ${name} (expected .spf, .xml or a .zip of either)`);
}
