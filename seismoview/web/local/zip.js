// Minimal read-only zip reader (stored and deflate entries) using the browser's
// DecompressionStream. Enough for .spf archives and zipped XML exports.

export class ZipError extends Error {}

function findEOCD(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) return i;
  }
  throw new ZipError('not a zip archive (no end-of-central-directory record)');
}

export function listZip(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const eocd = findEOCD(u8);
  const n = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  if (p === 0xffffffff) throw new ZipError('zip64 archives are not supported');
  const td = new TextDecoder();
  const entries = [];
  for (let k = 0; k < n; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new ZipError('corrupt zip central directory');
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const usize = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = td.decode(u8.subarray(p + 46, p + 46 + nlen));
    entries.push({ name, method, csize, usize, local });
    p += 46 + nlen + xlen + clen;
  }
  return entries;
}

export async function readEntry(u8, entry) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const p = entry.local;
  if (dv.getUint32(p, true) !== 0x04034b50) throw new ZipError('corrupt zip local header');
  const start = p + 30 + dv.getUint16(p + 26, true) + dv.getUint16(p + 28, true);
  const data = u8.subarray(start, start + entry.csize);
  if (entry.method === 0) return data;
  if (entry.method !== 8) throw new ZipError(`unsupported zip compression method ${entry.method}`);
  if (typeof DecompressionStream === 'undefined') throw new ZipError('this browser cannot decompress zip data');
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function isZip(u8) { return u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4b; }
