/**
 * Builds data/build/dict.json from English Wiktionary's Thai entries
 * (wiktextract via kaikki.org, CC BY-SA 4.0 + GFDL; docs/plan.md §6, ADR 0004)
 * and, for headwords Wiktionary lacks, the Volubilis database (CC BY-SA 4.0;
 * ADR 0018).
 *
 *   npm run data:dict                        # kaikki's Thai JSONL + Volubilis, cached in data/raw/
 *   npm run data:dict -- --refresh           # download them again
 *   npm run data:dict -- --raw-dump <file>   # filter a full wiktextract dump (.jsonl or .jsonl.gz)
 *   npm run data:dict -- --wiktionary-from data/build/dict.json
 *                                            # reuse a previous build's Wiktionary entries
 *   npm run data:dict -- --no-volubilis      # Wiktionary only
 *
 * `--wiktionary-from` keeps the Wiktionary side fixed (and offline) while
 * Volubilis or the frequency list changes: it takes the entries sourced from
 * Wiktionary out of an earlier dict.json, as they were before frequency ranks
 * and parts were added, with that build's source record.
 *
 * kaikki marks its per-language files deprecated; `--raw-dump` reads the full
 * English-Wiktionary extraction (https://kaikki.org/dictionary/rawdata.html)
 * and keeps `lang_code == "th"`, the long-term path.
 *
 * Reads data/build/freq.json (`npm run data:freq`) for frequency ranks and
 * marks compositional headwords for the tokenizer (src/thai/convention.ts).
 * One entry per line keeps git diffs of the committed file readable; the
 * header also goes to data/build/dict.meta.json. Both ship in the extension
 * under data/ (wxt.config.ts).
 */
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { gzipSync, createGunzip } from 'node:zlib';
import { entryFromKaikki, mergeEntries, type KaikkiEntry } from '../src/dictionary/kaikki';
import type { DictEntry, DictFile, DictMeta } from '../src/dictionary/types';
import { entriesFromVolubilis, isTokenizerUnit, volubilisRows } from '../src/dictionary/volubilis';
import { conventionalParts, type ConventionLexicon } from '../src/thai/convention';
import { romanizeByRules } from '../src/thai/romanize';
import { BUILD_DIR, contentVersion, ensureRaw, sourceMeta, type RawSource } from './lib/raw-data';
import { readFirstSheet } from './lib/xlsx';

const KAIKKI_THAI = 'https://kaikki.org/dictionary/Thai/kaikki.org-dictionary-Thai.jsonl';
/** The Thai–English–French sheet of Volubilis (https://belisan-volubilis.blogspot.com/). */
const VOLUBILIS_DATABASE =
  'https://downloads.sourceforge.net/project/belisan/VOLUBILIS%20Database.xlsx';
/** docs/plan.md §6: at most 20 MB compressed. */
const BUDGET_GZIP_BYTES = 20 * 1024 * 1024;

async function rawDumpSource(path: string): Promise<RawSource> {
  if (!existsSync(path)) throw new Error(`${path}: no such file`);
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return {
    name: `wiktextract raw dump ${basename(path)} (lang_code th)`,
    url: 'https://kaikki.org/dictionary/rawdata.html',
    path,
    retrievedAt: statSync(path).mtime.toISOString().slice(0, 10),
    sha256: hash.digest('hex'),
  };
}

async function* jsonLines(path: string): AsyncGenerator<KaikkiEntry> {
  const stream = createReadStream(path);
  const input = path.endsWith('.gz') ? stream.pipe(createGunzip()) : stream;
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (line.trim() === '') continue;
    // A full dump holds every language; skip others before the expensive parse when possible.
    if (!line.includes('"lang_code": "th"') && !line.includes('"lang_code":"th"')) continue;
    yield JSON.parse(line) as KaikkiEntry;
  }
}

function argument(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${flag} needs a file path`);
  return value;
}

const dumpPath = argument('--raw-dump');
const previousBuild = argument('--wiktionary-from');
if (dumpPath && previousBuild)
  throw new Error('--raw-dump and --wiktionary-from exclude each other');

const byWord = new Map<string, DictEntry>();
let rawEntries = 0;
let wiktionarySource: Omit<RawSource, 'path'>;
if (previousBuild) {
  const previous = JSON.parse(readFileSync(previousBuild, 'utf8')) as DictFile;
  const recorded = previous.meta.sources.find((source) => source.name.includes('wiktextract'));
  if (!recorded) throw new Error(`${previousBuild}: no Wiktionary source in its meta`);
  wiktionarySource = recorded;
  for (const entry of previous.entries) {
    if (!entry.source.includes('wiktionary')) continue;
    rawEntries++;
    const rest: DictEntry = { ...entry, source: ['wiktionary'] };
    delete rest.freqRank;
    delete rest.parts;
    byWord.set(entry.thai, rest);
  }
} else {
  const source = dumpPath
    ? await rawDumpSource(dumpPath)
    : await ensureRaw('kaikki.org Thai (wiktextract)', KAIKKI_THAI, 'kaikki-thai.jsonl');
  wiktionarySource = sourceMeta(source);
  for await (const raw of jsonLines(source.path)) {
    rawEntries++;
    const entry = entryFromKaikki(raw);
    if (!entry) continue;
    const existing = byWord.get(entry.thai);
    byWord.set(entry.thai, existing ? mergeEntries(existing, entry) : entry);
  }
}
const wiktionaryWords = new Set(byWord.keys());

const freqPath = join(BUILD_DIR, 'freq.json');
if (!existsSync(freqPath)) throw new Error(`${freqPath} is missing: run npm run data:freq first`);
const freq = JSON.parse(readFileSync(freqPath, 'utf8')) as {
  meta: { sources: DictMeta['sources'] };
  words: string[];
};
const rank = new Map(freq.words.map((word, index) => [word, index + 1]));

// Volubilis fills in headwords Wiktionary lacks; where both have a word, Wiktionary's entry
// (with its pronunciation and syllables) stays as it is. Its expressions are lookup-only
// (ADR 0018).
const sources = [wiktionarySource];
let volubilisRowsRead = 0;
const unsplittable = new Set<string>();
if (!process.argv.includes('--no-volubilis')) {
  const volubilis = await ensureRaw(
    'Volubilis Database (Belisan)',
    VOLUBILIS_DATABASE,
    'volubilis-database.xlsx',
  );
  const sheet = readFirstSheet(volubilis.path);
  const title = sheet[0]?.filter((cell) => cell !== undefined).join(' · ');
  const rows = volubilisRows(sheet);
  volubilisRowsRead = rows.length;
  for (const [thai, headword] of entriesFromVolubilis(rows)) {
    if (byWord.has(thai)) continue;
    const entry = headword.entry;
    if (!isTokenizerUnit(headword, rank.has(thai))) entry.lookupOnly = true;
    else if (!headword.splittable) unsplittable.add(thai);
    byWord.set(thai, entry);
  }
  sources.push({ ...sourceMeta(volubilis), name: `Volubilis Database (Belisan): ${title}` });
}

/** The convention only splits into tokenizer units, so lookup-only entries don't count here. */
const lexicon: ConventionLexicon = {
  has: (word: string) => byWord.has(word) && !byWord.get(word)?.lookupOnly,
  partsOfSpeech: (word: string) => byWord.get(word)?.senses.flatMap((s) => s.pos ?? []) ?? [],
  tags: (word: string) => byWord.get(word)?.senses.flatMap((s) => s.tags ?? []) ?? [],
  paiboon: (word: string) => byWord.get(word)?.romanization?.paiboon,
};
/**
 * Volubilis gives no Paiboon, which the convention needs to check that a split doesn't cut
 * inside a syllable. For a headword without it, the whole and its parts are compared by the
 * spelling rules alike (src/thai/romanize.ts), so the check stays like for like.
 */
const byRules: ConventionLexicon = {
  ...lexicon,
  paiboon: (word: string) =>
    romanizeByRules(word)
      ?.map((syllable) => syllable.paiboon)
      .join('-'),
};
let compositional = 0;
const entries = [...byWord.values()]
  .map((entry) => {
    const out: DictEntry = { ...entry };
    const freqRank = rank.get(entry.thai);
    if (freqRank !== undefined) out.freqRank = freqRank;
    const parts =
      entry.lookupOnly || unsplittable.has(entry.thai)
        ? null
        : conventionalParts(entry.thai, entry.romanization?.paiboon ? lexicon : byRules);
    if (parts) {
      out.parts = parts;
      compositional++;
    }
    return out;
  })
  .sort((a, b) => (a.thai < b.thai ? -1 : a.thai > b.thai ? 1 : 0));

const lines = entries.map((entry) => JSON.stringify(entry));
const meta: DictMeta = {
  version: contentVersion(lines.join('\n')),
  builtAt: new Date().toISOString().slice(0, 10),
  entries: entries.length,
  sources: [...sources, ...freq.meta.sources],
};
const text = `{"meta":${JSON.stringify(meta)},\n"entries":[\n${lines.join(',\n')}\n]}\n`;
const out = join(BUILD_DIR, 'dict.json');
writeFileSync(out, text);
// The service worker reads this small file on start to decide whether to reload the dictionary.
writeFileSync(join(BUILD_DIR, 'dict.meta.json'), `${JSON.stringify(meta, null, 2)}\n`);

const gzipBytes = gzipSync(text).length;
const withRoman = entries.filter((entry) => entry.romanization?.paiboon).length;
const ranked = entries.filter((entry) => entry.freqRank !== undefined).length;
const top5000 = freq.words.slice(0, 5000).filter((word) => byWord.has(word)).length;
const top5000Wiktionary = freq.words
  .slice(0, 5000)
  .filter((word) => wiktionaryWords.has(word)).length;
const fromVolubilis = entries.length - wiktionaryWords.size;
const lookupOnly = entries.filter((entry) => entry.lookupOnly).length;
console.log(`${out}
  ${rawEntries} Wiktionary entries → ${wiktionaryWords.size} headwords; ${volubilisRowsRead} Volubilis rows → ${fromVolubilis} more (${lookupOnly} lookup-only)
  ${entries.length} headwords (version ${meta.version})
  Paiboon romanization: ${withRoman} · frequency rank: ${ranked} · compositional: ${compositional}
  coverage of the 5000 most frequent words: ${top5000} (Wiktionary alone: ${top5000Wiktionary})
  size ${(text.length / 1e6).toFixed(1)} MB, gzip ${(gzipBytes / 1e6).toFixed(2)} MB`);
if (gzipBytes > BUDGET_GZIP_BYTES) throw new Error('Dictionary exceeds the 20 MB budget (plan §6)');
