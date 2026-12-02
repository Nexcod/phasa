/**
 * A minimal .xlsx reader for the dictionary build: the first worksheet as rows
 * of cell strings. Handles what spreadsheet exports actually use (stored or
 * deflated zip members, shared and inline strings, rich-text runs); no styles,
 * formulas or dates. Avoids a runtime dependency for one build step.
 */
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

function zipEntries(zip: Buffer): Map<string, Buffer> {
  // End of central directory: the last 0x06054b50 within the trailing comment window.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip file');
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('bad zip central directory');
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength);
    const localStart =
      localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const data = zip.subarray(localStart, localStart + compressedSize);
    if (method === 0) entries.set(name, data);
    else if (method === 8) entries.set(name, inflateRawSync(data));
    else throw new Error(`${name}: unsupported zip method ${method}`);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/giu, (match, ref: string) => {
    if (ref.startsWith('#x') || ref.startsWith('#X'))
      return String.fromCodePoint(parseInt(ref.slice(2), 16));
    if (ref.startsWith('#')) return String.fromCodePoint(parseInt(ref.slice(1), 10));
    return ENTITIES[ref] ?? match;
  });
}

/** The text of an `<si>` or `<is>` element: all its `<t>` runs, phonetic runs left out. */
function stringItem(xml: string): string {
  const withoutPhonetic = xml.replace(/<rPh\b.*?<\/rPh>/gsu, '');
  let text = '';
  for (const match of withoutPhonetic.matchAll(/<t(?:\s[^>]*)?>(.*?)<\/t>/gsu))
    text += match[1] ?? '';
  return unescapeXml(text);
}

/** Column letters of a cell reference (`AB12` → 27, zero-based). */
function columnIndex(ref: string): number {
  let index = 0;
  for (const char of ref) {
    const code = char.charCodeAt(0);
    if (code < 65 || code > 90) break;
    index = index * 26 + (code - 64);
  }
  return index - 1;
}

/** Rows of the workbook's first sheet; empty cells are `undefined`. */
export function readFirstSheet(path: string): (string | undefined)[][] {
  const entries = zipEntries(readFileSync(path));
  const sheetName = [...entries.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/u.test(name))
    .sort()[0];
  if (!sheetName) throw new Error(`${path}: no worksheet`);
  const shared: string[] = [];
  const sharedXml = entries.get('xl/sharedStrings.xml')?.toString('utf8') ?? '';
  for (const match of sharedXml.matchAll(/<si>(.*?)<\/si>/gsu))
    shared.push(stringItem(match[1] ?? ''));

  const sheet = entries.get(sheetName)?.toString('utf8') ?? '';
  const rows: (string | undefined)[][] = [];
  for (const rowMatch of sheet.matchAll(/<row\b[^>]*?(?:\/>|>(.*?)<\/row>)/gsu)) {
    const row: (string | undefined)[] = [];
    for (const cell of (rowMatch[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>(.*?)<\/c>)/gsu)) {
      const attributes = cell[1] ?? '';
      const body = cell[2] ?? '';
      const ref = /\br="([A-Z]+)\d+"/u.exec(attributes)?.[1];
      const type = /\bt="(\w+)"/u.exec(attributes)?.[1];
      const column = ref ? columnIndex(ref) : row.length;
      let value: string | undefined;
      if (type === 'inlineStr') value = stringItem(body);
      else {
        const raw = /<v>(.*?)<\/v>/su.exec(body)?.[1];
        if (raw !== undefined) value = type === 's' ? shared[Number(raw)] : unescapeXml(raw);
      }
      row[column] = value;
    }
    rows.push(row);
  }
  return rows;
}
