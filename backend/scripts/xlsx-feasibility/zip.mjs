// Minimal deterministic ZIP writer for hermetic XLSX fixtures (spike only).
// Implements just enough of the ZIP format (store + deflate, no zip64, no
// data descriptors, fixed timestamps) to produce well-formed archives from
// fixed bytes. Not for production use.
import { deflateRawSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ -1) >>> 0;
}

// Fixed DOS timestamp (2020-01-01 00:00:00) so output bytes are deterministic.
const DOS_TIME = 0;
const DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1;

function u16(value) {
  const b = Buffer.alloc(2);
  b.writeUIntLE(value, 0, 2);
  return b;
}

function u32(value) {
  const b = Buffer.alloc(4);
  b.writeUIntLE(value, 0, 4);
  return b;
}

/**
 * Build a ZIP archive from a { path -> string | Uint8Array } map.
 * Entries are deflated when that shrinks them, stored otherwise.
 * Bytes are deterministic for the same inputs and Node build.
 */
export function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const [path, contentOrText] of Object.entries(entries)) {
    const content = Buffer.isBuffer(contentOrText)
      ? contentOrText
      : typeof contentOrText === 'string'
        ? Buffer.from(contentOrText, 'utf8')
        : Buffer.from(contentOrText);
    const deflated = deflateRawSync(content, { level: 6 });
    const useDeflate = deflated.length < content.length;
    const data = useDeflate ? deflated : content;
    const method = useDeflate ? 8 : 0;
    const name = Buffer.from(path, 'utf8');
    const crc = crc32(content);

    locals.push(
      Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        u16(20), u16(0), u16(method), u16(DOS_TIME), u16(DOS_DATE),
        u32(crc), u32(data.length), u32(content.length),
        u16(name.length), u16(0),
        name, data,
      ]),
    );
    centrals.push(
      Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x01, 0x02]),
        u16(20), u16(20), u16(0), u16(method), u16(DOS_TIME), u16(DOS_DATE),
        u32(crc), u32(data.length), u32(content.length),
        u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0),
        u32(offset),
        name,
      ]),
    );
    offset += locals[locals.length - 1].length;
  }

  const cd = Buffer.concat(centrals);
  const eocd = Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x05, 0x06]),
    u16(0), u16(0), u16(centrals.length), u16(centrals.length),
    u32(cd.length), u32(offset), u16(0),
  ]);

  return new Uint8Array(Buffer.concat([...locals, cd, eocd]));
}