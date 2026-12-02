/**
 * Converts rows of the Volubilis database (Francis Bastien, "Belisan",
 * CC BY-SA 4.0; ADR 0004, ADR 0018) into compact {@link DictEntry} records.
 * Volubilis has one row per sense; its `THA` cell can hold variant spellings
 * (`X ; Y`, `X = Y`). Pure functions; reading the .xlsx and merging with
 * Wiktionary live in scripts/build-dictionary.ts.
 */
import { headwordKey, MAX_GLOSS_CHARS, MAX_SENSES } from './kaikki';
import type { DictEntry, DictSense, PartOfSpeech, SenseTag } from './types';

/** The columns the build reads, by their header (first line of row 2 of the sheet). */
export interface VolubilisRow {
  /** Thai headword(s). */
  THA?: string;
  /** English glosses, `;`-separated. */
  ENG?: string;
  /** Part of speech (`n.`, `v. exp.`, `n. prop.`…). */
  TYPE?: string;
  /** Register (`(inf.)`, `(obsol.)`…). */
  USAGE?: string;
  /** Classifiers, `tūa (ตัว) ; khon (คน)`. */
  CLASSIF?: string;
  /** Volubilis's phonetic reading with tone signs, `-dī ¯laēo`; proper names are capitalized. */
  THAIPHON?: string;
}

const POS: Readonly<Record<string, PartOfSpeech>> = {
  'n.': 'noun',
  'n. exp.': 'noun',
  'n. (loc.)': 'noun',
  'n. (abv)': 'noun',
  'v.': 'verb',
  'v. exp.': 'verb',
  'v. (loc.)': 'verb',
  'v. (aux.)': 'verb',
  'adj.': 'adj',
  'adj. (loc.)': 'adj',
  'adv.': 'adv',
  'adv. (loc.)': 'adv',
  'n. prop.': 'name',
  'org.': 'name',
  '[TM]': 'name',
  'pr.': 'pron',
  'pr. pers.': 'pron',
  'interj.': 'intj',
  'excl.': 'intj',
  'onomat.': 'intj',
  'num.': 'num',
  'adj. num.': 'num',
  'prep.': 'prep',
  'conj.': 'conj',
  'part.': 'particle',
  'part. (interr.)': 'particle',
  'pref.': 'prefix',
  'suff.': 'suffix',
  xp: 'phrase',
  'loc.': 'phrase',
};

/**
 * Types for multi-word expressions and set phrases. Volubilis lists many of them
 * (`อากาศร้อนมาก`, `กินข้าวหรือยัง`); they stay available for lookups but are
 * not tokenizer units, or the tokenizer would merge whole clauses (ADR 0018).
 */
const PHRASAL_TYPES = new Set([
  'n. exp.',
  'v. exp.',
  'xp',
  'loc.',
  'n. (loc.)',
  'v. (loc.)',
  'adj. (loc.)',
  'adv. (loc.)',
]);

/** Noun types: a noun headword is a unit even without a corpus frequency (`หลวงพี่`, `สตูดิโอ`). */
const NOUN_TYPES = new Set(['n.', 'n. prop.']);

/** Volubilis's usage labels → ours; labels without an equivalent (`(m.)`, `(reg.)` aside) are dropped. */
const TAGS: Readonly<Record<string, SenseTag>> = {
  'obsol.': 'obsolete',
  oral: 'colloquial',
  'poet.': 'poetic',
  poet: 'poetic',
  'inf.': 'informal',
  'fam.': 'informal',
  'reg.': 'dialectal',
  royal: 'royal',
  'vulg.': 'vulgar',
  'form.': 'formal',
  'pej.': 'derogatory',
  'lit.': 'literary',
  'neo.': 'slang',
};

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Collapses Volubilis's spacing, no-break spaces included (`\s` matches U+00A0). */
function clean(text: string | undefined): string {
  return (text ?? '').replace(/\s+/gu, ' ').trim();
}

/** Headword keys in a `THA` cell: variants split on `;` and `=`, parenthesized notes dropped. */
export function volubilisHeadwords(cell: string | undefined): string[] {
  const text = clean(cell)
    .replace(/\[=\s*([^\]]*)\]/gu, '= $1')
    .replace(/\([^)]*\)/gu, ' ');
  const keys = text
    .split(/[;=]/u)
    .map((variant) => variant.trim())
    .flatMap((variant) => {
      const key = variant === '' ? null : headwordKey(variant);
      return key ? [key] : [];
    });
  return [...new Set(keys)];
}

/** Tags from a `USAGE` cell such as `(inf., neo.)` or `(reg., Isan)`. */
export function volubilisTags(cell: string | undefined): SenseTag[] {
  const labels = clean(cell)
    .replace(/^\(|\)$/gu, '')
    .split(/[,–-]/u)
    .map((label) => label.trim());
  const tags = labels.flatMap((label) => (TAGS[label] ? [TAGS[label]] : []));
  return [...new Set(tags)];
}

/** Thai classifiers of a `CLASSIF` cell (`tūa (ตัว) ; khon (คน)` → `ตัว, คน`). */
export function volubilisClassifier(cell: string | undefined): string | undefined {
  const thai = [...clean(cell).matchAll(/\(([฀-๿]+)\)/gu)].map((match) => match[1]);
  return thai.length > 0 ? [...new Set(thai)].join(', ') : undefined;
}

/** One sense from a row, or null if it has no English gloss. */
export function volubilisSense(row: VolubilisRow): DictSense | null {
  const gloss = clean(row.ENG)
    .split(/\s*;\s*/u)
    .filter((part) => part !== '')
    .join('; ');
  if (gloss === '') return null;
  const sense: DictSense = { glosses: [truncate(gloss, MAX_GLOSS_CHARS)] };
  const pos = POS[clean(row.TYPE)];
  if (pos) sense.pos = pos;
  const classifier = pos === 'noun' ? volubilisClassifier(row.CLASSIF) : undefined;
  if (classifier) sense.classifier = classifier;
  const tags = volubilisTags(row.USAGE);
  if (clean(row.TYPE) === 'abv.' || clean(row.TYPE) === 'n. (abv)') tags.push('abbreviation');
  if (tags.length > 0) sense.tags = tags;
  return sense;
}

export interface VolubilisHeadword {
  entry: DictEntry;
  /** Some row gives it a single-word type (`n.`, `v.`, `adj.`…), not an expression type. */
  singleWord: boolean;
  /** Some row gives it a noun or proper-noun type. */
  noun: boolean;
  /**
   * The segmentation convention may split it (src/thai/convention.ts): it has a
   * reading, none capitalized (a name), and isn't a noun. Without Paiboon the
   * convention can only check syllables by spelling rules, which take Pali
   * spellings such as `กิจจะ` or `สัจจะ` for `X|จะ` (ADR 0018).
   */
  splittable: boolean;
}

/**
 * Whether a Volubilis-only headword should be a tokenizer unit (ADR 0018): a
 * noun, or a single word that the frequency corpus also has as a word.
 * Everything else is kept for lookups only.
 */
export function isTokenizerUnit(headword: VolubilisHeadword, ranked: boolean): boolean {
  return headword.noun || (headword.singleWord && ranked);
}

/**
 * Folds the rows into one entry per headword, senses in sheet order. A
 * headword is a proper noun only when all its senses are names.
 */
export function entriesFromVolubilis(rows: Iterable<VolubilisRow>): Map<string, VolubilisHeadword> {
  const byWord = new Map<string, VolubilisHeadword>();
  for (const row of rows) {
    const sense = volubilisSense(row);
    if (!sense) continue;
    const type = clean(row.TYPE);
    const singleWord = POS[type] !== undefined && !PHRASAL_TYPES.has(type);
    const noun = NOUN_TYPES.has(type);
    const reading = clean(row.THAIPHON);
    const plainReading = reading !== '' && !/\p{Lu}/u.test(reading);
    for (const thai of volubilisHeadwords(row.THA)) {
      const headword = byWord.get(thai);
      if (!headword) {
        byWord.set(thai, {
          entry: { thai, senses: [sense], source: ['volubilis'] },
          singleWord,
          noun,
          splittable: plainReading && !noun,
        });
        continue;
      }
      headword.singleWord ||= singleWord;
      headword.noun ||= noun;
      headword.splittable &&= plainReading && !noun;
      const entry = headword.entry;
      if (
        entry.senses.length < MAX_SENSES &&
        !entry.senses.some((s) => s.glosses[0] === sense.glosses[0] && s.pos === sense.pos)
      )
        entry.senses.push(sense);
    }
  }
  for (const { entry } of byWord.values())
    if (entry.senses.every((sense) => sense.pos === 'name')) entry.isProperNoun = true;
  return byWord;
}

/** Rows of the sheet as records keyed by the header row (`THA (Thai)\nTahoma 11` → `THA`). */
export function volubilisRows(sheet: readonly (readonly (string | undefined)[])[]): VolubilisRow[] {
  const headerIndex = sheet.findIndex((row) => row.some((cell) => cell?.startsWith('THA')));
  if (headerIndex < 0) throw new Error('Volubilis: no header row with a THA column');
  const header = (sheet[headerIndex] ?? []).map((cell) => cell?.split(/[\s(]/u)[0] ?? '');
  const column = (name: keyof VolubilisRow) => header.indexOf(name);
  const columns = (['THA', 'ENG', 'TYPE', 'USAGE', 'CLASSIF', 'THAIPHON'] as const).map(
    (name) => [name, column(name)] as const,
  );
  for (const [name, index] of columns)
    if (index < 0) throw new Error(`Volubilis: no ${name} column`);
  return sheet.slice(headerIndex + 1).map((cells) => {
    const row: VolubilisRow = {};
    for (const [name, index] of columns) {
      const value = cells[index];
      if (value !== undefined) row[name] = value;
    }
    return row;
  });
}
