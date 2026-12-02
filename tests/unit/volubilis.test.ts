import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readFirstSheet } from '../../scripts/lib/xlsx';
import { createLexicon, snapshotFromEntries } from '@/src/dictionary/lexicon';
import {
  entriesFromVolubilis,
  isTokenizerUnit,
  volubilisClassifier,
  volubilisHeadwords,
  volubilisRows,
  volubilisSense,
  volubilisTags,
} from '@/src/dictionary/volubilis';

describe('volubilisHeadwords', () => {
  it('splits variant spellings and drops what cannot be a single token', () => {
    expect(volubilisHeadwords('อดีตชาติ ; อดีตภพ')).toEqual(['อดีตชาติ', 'อดีตภพ']);
    expect(volubilisHeadwords('อนุรักษนิยม = อนุรักษ์นิยม')).toEqual([
      'อนุรักษนิยม',
      'อนุรักษ์นิยม',
    ]);
    expect(volubilisHeadwords('มี่สั้ว [= มี่ซั่ว]')).toEqual(['มี่สั้ว', 'มี่ซั่ว']);
    expect(volubilisHeadwords('คณะรักษาความสงบแห่งชาติ (คสช.)')).toEqual([
      'คณะรักษาความสงบแห่งชาติ',
    ]);
    // Bound forms, ellipses, spaces, abbreviations with dots, ๆ.
    expect(volubilisHeadwords('อนุ-')).toEqual([]);
    expect(volubilisHeadwords('ดีกว่า...')).toEqual([]);
    expect(volubilisHeadwords('อาดัม มาลิก')).toEqual([]);
    expect(volubilisHeadwords('ดำ ๆ = ดำๆ')).toEqual([]);
    expect(volubilisHeadwords(undefined)).toEqual([]);
  });
});

describe('volubilis senses', () => {
  it('maps type, usage and classifier', () => {
    expect(
      volubilisSense({
        THA: 'อา',
        ENG: "uncle ; aunt ; father's younger brother",
        TYPE: 'n.',
        USAGE: '(obsol., poet.)',
        CLASSIF: 'khon (คน) ; tūa (ตัว)',
      }),
    ).toEqual({
      pos: 'noun',
      glosses: ["uncle; aunt; father's younger brother"],
      classifier: 'คน, ตัว',
      tags: ['obsolete', 'poetic'],
    });
  });

  it('leaves the part of speech out for unspecified types and skips rows without English', () => {
    expect(volubilisSense({ THA: 'อะ', ENG: '[final particle]', TYPE: 'X' })).toEqual({
      glosses: ['[final particle]'],
    });
    expect(volubilisSense({ THA: 'อะ', TYPE: 'X' })).toBeNull();
  });

  it('reads tags and classifiers loosely', () => {
    expect(volubilisTags('(inf. - neo.)')).toEqual(['informal', 'slang']);
    expect(volubilisTags('(reg., Isan)')).toEqual(['dialectal']);
    expect(volubilisTags('(m.)')).toEqual([]);
    expect(volubilisClassifier(' ')).toBeUndefined();
  });
});

describe('entriesFromVolubilis', () => {
  const rows = [
    { THA: 'ขากลับ', ENG: 'return trip', TYPE: 'n.', THAIPHON: '/khā_klap' },
    { THA: 'ขากลับ', ENG: 'on the way back', TYPE: 'adv.', THAIPHON: '/khā_klap' },
    { THA: 'ขากลับ', ENG: 'on the way back', TYPE: 'adv.', THAIPHON: '/khā_klap' },
    { THA: 'กินข้าวหรือยัง', ENG: 'Have you eaten yet?', TYPE: 'xp', THAIPHON: '-kin \\khāo' },
    { THA: 'ดีแล้ว', ENG: 'all right', TYPE: 'adj.', THAIPHON: '-dī ¯laēo' },
    { THA: 'มาเลย์', ENG: 'Malay', TYPE: 'adj.', THAIPHON: '-Mā-lē' },
    { THA: 'หลวงพี่', ENG: 'Venerable Elder', TYPE: 'n. prop.' },
  ];
  const entries = entriesFromVolubilis(rows);

  it('folds rows into one entry per headword without repeating a sense', () => {
    expect(entries.get('ขากลับ')?.entry).toEqual({
      thai: 'ขากลับ',
      senses: [
        { pos: 'noun', glosses: ['return trip'] },
        { pos: 'adv', glosses: ['on the way back'] },
      ],
      source: ['volubilis'],
    });
    expect(entries.get('หลวงพี่')?.entry.isProperNoun).toBe(true);
  });

  it('makes nouns and corpus-attested single words tokenizer units, not expressions', () => {
    const unit = (word: string, ranked: boolean) => isTokenizerUnit(entries.get(word)!, ranked);
    expect(unit('หลวงพี่', false)).toBe(true);
    expect(unit('ดีแล้ว', false)).toBe(false);
    expect(unit('ดีแล้ว', true)).toBe(true);
    expect(unit('กินข้าวหรือยัง', true)).toBe(false);
  });

  it('lets the convention split only readings that are neither nouns nor names', () => {
    expect(entries.get('ดีแล้ว')?.splittable).toBe(true);
    expect(entries.get('มาเลย์')?.splittable).toBe(false);
    expect(entries.get('ขากลับ')?.splittable).toBe(false);
    expect(entries.get('หลวงพี่')?.splittable).toBe(false);
  });
});

describe('volubilisRows', () => {
  it('reads columns by the header row, whatever comes before it', () => {
    const sheet = [
      ['VOLUBILIS Database', 'v. 26.3 (Nov. 2026)'],
      [
        'THAIROM\nLucida',
        'THAIPHON\nLucida',
        'THA (Thai)\nTahoma 11',
        'ENG (English)',
        'TYPE',
        'USAGE',
        'CLASSIF',
      ],
      ['ā', '-ā', 'อา', 'uncle', 'n.'],
    ];
    expect(volubilisRows(sheet)).toEqual([{ THAIPHON: '-ā', THA: 'อา', ENG: 'uncle', TYPE: 'n.' }]);
    expect(() => volubilisRows([['nothing']])).toThrow(/THA/u);
  });
});

/** A one-sheet .xlsx: deflated members, shared and inline strings, a gap between cells. */
function tinyXlsx(): string {
  const files: [string, string][] = [
    [
      'xl/sharedStrings.xml',
      '<sst><si><t>THA</t></si><si><r><t>EN</t></r><r><t>G &amp; more</t></r></si><si><t>อา</t></si></sst>',
    ],
    [
      'xl/worksheets/sheet1.xml',
      '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"/><c r="C2" t="inlineStr"><is><t>uncle</t></is></c></row>' +
        '<row r="3"/></sheetData></worksheet>',
    ],
  ];
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = deflateRawSync(Buffer.from(text));
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  const path = join(mkdtempSync(join(tmpdir(), 'phasa-xlsx-')), 'tiny.xlsx');
  writeFileSync(path, Buffer.concat([...locals, directory, end]));
  return path;
}

describe('readFirstSheet', () => {
  it('reads shared, rich and inline strings into their columns', () => {
    expect(readFirstSheet(tinyXlsx())).toEqual([
      ['THA', undefined, 'ENG & more'],
      ['อา', undefined, 'uncle'],
      [],
    ]);
  });
});

describe('lookup-only entries', () => {
  it('stay out of the tokenizer lexicon', () => {
    const snapshot = snapshotFromEntries([
      { thai: 'ข้าว', freqRank: 300 },
      { thai: 'กินข้าวหรือยัง', lookupOnly: true, freqRank: 9000 },
    ]);
    expect(snapshot).toEqual({ words: ['ข้าว'], parts: {}, ranks: { ข้าว: 300 } });
    expect(createLexicon(snapshot).isWord('กินข้าวหรือยัง')).toBe(false);
  });
});
