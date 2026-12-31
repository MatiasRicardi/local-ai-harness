// Fixture and scenario inventory for the XLSX feasibility spike.
// Every fixture is built from deterministic bytes (no network, no real Excel).
// Scenarios describe what the probe child should do with a fixture.
import { buildXlsx, row, cell } from './xlsx-builder.mjs';

/** Tiny valid workbook: one sheet, one shared string, one number. */
export function minimalValid() {
  return buildXlsx({
    sheets: [
      { name: 'Sheet1', rowsXml: row(1, cell('A1', 's', 0) + cell('B1', undefined, 42)) },
    ],
    sharedStrings: ['hello'],
  });
}

/** Two sheets, each with one row. */
export function twoSheets() {
  return buildXlsx({
    sheets: [
      { name: 'Alpha', rowsXml: row(1, cell('A1', 's', 0)) },
      { name: 'Beta', rowsXml: row(1, cell('A1', 's', 1) + cell('B1', undefined, 7)) },
    ],
    sharedStrings: ['alpha-text', 'beta-text'],
  });
}

/**
 * Sparse sheet: rows 1 and 1,000,000 exist, nothing in between.
 * Whole-sheet streaming must not materialize the gap.
 */
export function sparseRows() {
  return buildXlsx({
    sheets: [
      {
        name: 'Sheet1',
        rowsXml: row(1, cell('A1', 's', 0)) + row(1000000, cell('A1000000', 's', 0)),
      },
    ],
    sharedStrings: ['sparse'],
  });
}

/** Five rows, used to exercise contentLimits (maxRows / maxCells). */
export function fiveRows() {
  const rowsXml = [1, 2, 3, 4, 5]
    .map((r) => row(r, cell(`A${r}`, 's', 0) + cell(`B${r}`, undefined, r)))
    .join('');
  return buildXlsx({ sheets: [{ name: 'Sheet1', rowsXml }], sharedStrings: ['row'] });
}

/** Shared-string index points past the end of the table (lenient: empty cell). */
export function danglingSharedString() {
  return buildXlsx({
    sheets: [{ name: 'Sheet1', rowsXml: row(1, cell('A1', 's', 99)) }],
    sharedStrings: ['only-one'],
  });
}

/** Malformed XML inside <sheetData>: unclosed <c> element. */
export function malformedSheetDataXml() {
  return buildXlsx({
    sheets: [{ name: 'Sheet1', rowsXml: '' }],
    overrideSheetXml: {
      'xl/worksheets/sheet1.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<sheetData><row r="1"><c r="A1"><v>1</v></row></sheetData></worksheet>',
    },
  });
}

/** Valid archive whose central directory is corrupted (truncated tail). */
export function malformedZip() {
  const bytes = minimalValid();
  // Chop the last 12 bytes: EOCD becomes unreadable, central directory broken.
  return bytes.slice(0, bytes.length - 12);
}

/**
 * Large compressible sheet: one inline-string cell with N repeated 'A'
 * characters. Deterministic; expansion size is the knob.
 */
export function bigCompressible(expandedChars = 8_000_000) {
  const payload = 'A'.repeat(expandedChars);
  return buildXlsx({
    sheets: [{ name: 'Sheet1', rowsXml: row(1, cell('A1', 'inlineStr', payload)) }],
  });
}

/**
 * Adversarial probe: a valid archive whose ZIP headers LIE about the
 * uncompressed size of the sheet entry (declared 64 B, actually ~8 MB).
 * Tests whether the guard revalidates declared vs. actual sizes or relies on
 * runtime inflation charging. Only the sheet1 entry is patched; the central
 * directory is walked to find both header locations.
 */
export function lyingHeaderZip() {
  const bytes = bigCompressible(8_000_000);
  const out = new Uint8Array(bytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // Locate the end-of-central-directory record (scan backwards for PK\x05\x06).
  let eocd = -1;
  for (let i = out.length - 22; i >= 0; i--) {
    if (out[i] === 0x50 && out[i + 1] === 0x4b && out[i + 2] === 0x05 && out[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('EOCD not found');
  const cdOffset = view.getUint32(eocd + 16, true);
  const cdCount = view.getUint16(eocd + 10, true);

  // Walk central directory records; patch the sheet1 entry's declared size.
  let pos = cdOffset;
  for (let n = 0; n < cdCount; n++) {
    if (view.getUint32(pos, true) !== 0x02014b50) throw new Error('bad central record');
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = new TextDecoder().decode(out.subarray(pos + 46, pos + 46 + nameLen));
    if (name === 'xl/worksheets/sheet1.xml') {
      // Central directory record: uncompressed size is at +24.
      view.setUint32(pos + 24, 64, true);
      // Local file header: uncompressed size is at +22 (the filename length is
      // at +26, so writing at +24 would clobber it and corrupt the archive).
      view.setUint32(localOffset + 22, 64, true);
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/**
 * Fixture registry. Keys are used by run-all.mjs to write files and by the
 * scenario table to reference them.
 */
export const fixtures = {
  'minimal-valid': minimalValid,
  'two-sheets': twoSheets,
  'sparse-rows': sparseRows,
  'five-rows': fiveRows,
  'dangling-shared-string': danglingSharedString,
  'malformed-sheetdata': malformedSheetDataXml,
  'malformed-zip': malformedZip,
  'big-compressible-8mb': () => bigCompressible(8_000_000),
  'lying-header-8mb': lyingHeaderZip,
};

/**
 * Scenario table. Each scenario: fixture key + probe options.
 * `opts` maps to loadWorkbookStream options; `iterOpts` to iterRows options.
 */
export const scenarios = [
  { name: 'valid-minimal-whole', fixture: 'minimal-valid' },
  { name: 'valid-two-sheets-whole', fixture: 'two-sheets', allSheets: true },
  { name: 'valid-sparse-whole', fixture: 'sparse-rows' },
  { name: 'band-minrow2', fixture: 'minimal-valid', iterOpts: { minRow: 2 } },
  { name: 'band-five-rows-min3', fixture: 'five-rows', iterOpts: { minRow: 3 } },
  { name: 'shared-string-dangling', fixture: 'dangling-shared-string' },
  { name: 'malformed-sheetdata-xml', fixture: 'malformed-sheetdata' },
  { name: 'malformed-zip', fixture: 'malformed-zip' },
  { name: 'content-limit-rows', fixture: 'five-rows', opts: { contentLimits: { maxRows: 2 } } },
  { name: 'content-limit-cells', fixture: 'five-rows', opts: { contentLimits: { maxCells: 3 } } },
  {
    name: 'bomb-default-limits-8mb',
    fixture: 'big-compressible-8mb',
    // No explicit limits: package defaults apply (entry 512 MiB, ratio 1000).
  },
  {
    name: 'bomb-tight-entry-cap',
    fixture: 'big-compressible-8mb',
    opts: { decompressionLimits: { maxEntryUncompressedBytes: 1_048_576 } },
  },
  {
    name: 'bomb-tight-total-cap',
    fixture: 'big-compressible-8mb',
    // Raise the ratio cap so the run reaches the total-bytes cap instead.
    opts: { decompressionLimits: { maxCompressionRatio: 10_000, maxTotalUncompressedBytes: 2_097_152 } },
  },
  {
    name: 'lying-header-tight-entry-cap',
    fixture: 'lying-header-8mb',
    opts: { decompressionLimits: { maxEntryUncompressedBytes: 1_048_576 } },
    note: 'declared size lies (64 B); tests runtime charging vs header trust',
  },
  {
    // Companion evidence: the same lying archive with the guard disabled must
    // read successfully, proving the fixture is a valid archive that lies about
    // its size rather than a corrupt one.
    name: 'lying-header-guard-disabled',
    fixture: 'lying-header-8mb',
    opts: { decompressionLimits: false },
    note: 'same lying fixture, guard off; must read the row (fixture validity proof)',
  },
  {
    name: 'guard-disabled-8mb',
    fixture: 'big-compressible-8mb',
    opts: { decompressionLimits: false },
    note: 'documents what the false sentinel permits; trusted sources only',
  },
];