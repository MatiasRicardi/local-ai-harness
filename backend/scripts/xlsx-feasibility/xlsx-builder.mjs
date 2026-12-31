// Builds minimal OOXML (xlsx) packages for the feasibility spike.
// Part inventory mirrors what a real producer writes; the exact required set
// is confirmed empirically by the probe scenarios (the spike adds or drops
// parts until loadWorkbookStream accepts or rejects the package as expected).
import { buildZip } from './zip.mjs';

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const NS_DOC_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

const CT_RELS = 'application/vnd.openxmlformats-package.relationships+xml';
const CT_XML = 'application/xml';
const CT_WORKBOOK = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
const CT_WORKSHEET = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';
const CT_SHARED = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml';

/** One <row> element. `r` is optional (the attribute is optional in OOXML). */
export function row(rAttr, cellsXml) {
  return `<row${rAttr === undefined ? '' : ` r="${rAttr}"`}>${cellsXml}</row>`;
}

/** One <c> cell. type: 's' (shared string), 'inlineStr', or undefined (numeric). */
export function cell(ref, type, value) {
  if (type === 'inlineStr') {
    return `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
  }
  const tAttr = type ? ` t="${type}"` : '';
  return `<c r="${ref}"${tAttr}><v>${value}</v></c>`;
}

/**
 * Build a complete xlsx package.
 * @param {object} spec
 * @param {Array<{name: string, rowsXml: string}>} spec.sheets - sheet name + raw <sheetData> inner XML.
 * @param {string[]} [spec.sharedStrings] - shared string table entries (may be empty).
 * @param {Record<string, string>} [spec.overrideSheetXml] - path -> raw XML replacing a generated sheet (malformed fixtures).
 * @param {string[]} [spec.omitParts] - part paths to drop (simulates malformed packages).
 */
export function buildXlsx({ sheets, sharedStrings = [], overrideSheetXml = {}, omitParts = [] }) {
  const parts = {};
  const sheetPaths = sheets.map((_, i) => `xl/worksheets/sheet${i + 1}.xml`);
  const hasShared = sharedStrings.length > 0;

  const contentTypes =
    XML_DECL +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="${CT_RELS}"/>` +
    `<Default Extension="xml" ContentType="${CT_XML}"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="${CT_WORKBOOK}"/>` +
    sheets.map((_, i) => `<Override PartName="/${sheetPaths[i]}" ContentType="${CT_WORKSHEET}"/>`).join('') +
    (hasShared ? `<Override PartName="/xl/sharedStrings.xml" ContentType="${CT_SHARED}"/>` : '') +
    `</Types>`;
  parts['[Content_Types].xml'] = contentTypes;

  parts['_rels/.rels'] =
    XML_DECL +
    `<Relationships xmlns="${NS_PKG_REL}">` +
    `<Relationship Id="rId1" Type="${NS_DOC_REL}/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  parts['xl/workbook.xml'] =
    XML_DECL +
    `<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_DOC_REL}"><sheets>` +
    sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
    `</sheets></workbook>`;

  parts['xl/_rels/workbook.xml.rels'] =
    XML_DECL +
    `<Relationships xmlns="${NS_PKG_REL}">` +
    sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${NS_DOC_REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
    (hasShared ? `<Relationship Id="rId${sheets.length + 1}" Type="${NS_DOC_REL}/sharedStrings" Target="sharedStrings.xml"/>` : '') +
    `</Relationships>`;

  sheets.forEach((s, i) => {
    const path = sheetPaths[i];
    parts[path] =
      overrideSheetXml[path] ??
      (XML_DECL + `<worksheet xmlns="${NS_MAIN}"><sheetData>${s.rowsXml}</sheetData></worksheet>`);
  });

  if (hasShared) {
    parts['xl/sharedStrings.xml'] =
      XML_DECL +
      `<sst xmlns="${NS_MAIN}" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">` +
      sharedStrings.map((s) => `<si><t>${s}</t></si>`).join('') +
      `</sst>`;
  }

  for (const path of omitParts) delete parts[path];
  return buildZip(parts);
}