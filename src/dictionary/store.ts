/**
 * The dictionary in the service worker (docs/plan.md §6): the packaged
 * data/dict.json is loaded into the IndexedDB `dict` table once per dictionary
 * version; the tokenizer's lexicon snapshot is kept beside it in `meta`, so a
 * restarted service worker reads one row instead of every entry.
 */
import type { PhasaDb } from '../db/db';
import { snapshotFromEntries, type LexiconSnapshot } from './lexicon';
import type { DictEntry, DictFile, DictMeta } from './types';

const META_KEY = 'dictionary';
/** Rows per transaction when a new dictionary version is written. */
const WRITE_CHUNK = 500;

interface StoredDictionary {
  version: string;
  loadedAt: number;
  snapshot: LexiconSnapshot;
}

export interface DictionarySource {
  /** Header of the packaged dictionary (small). */
  meta(): Promise<DictMeta>;
  /** The whole packaged dictionary. */
  file(): Promise<DictFile>;
}

/** Reads data/dict.meta.json and data/dict.json from the extension package. */
export function packagedSource(resolve: (path: string) => string): DictionarySource {
  const get = async <T>(path: string): Promise<T> => {
    const response = await fetch(resolve(path));
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return (await response.json()) as T;
  };
  return {
    meta: () => get<DictMeta>('data/dict.meta.json'),
    file: () => get<DictFile>('data/dict.json'),
  };
}

export interface DictionaryStore {
  /** Loads the packaged dictionary if its version changed; resolves with the tokenizer lexicon. */
  lexicon(): Promise<LexiconSnapshot>;
  /** Dictionary entries of the given headwords that exist. */
  entries(words: Iterable<string>): Promise<Map<string, DictEntry>>;
  /** Resolves once a newly loaded dictionary is in IndexedDB (tests, backups). */
  settled(): Promise<void>;
}

export function createDictionaryStore(
  db: () => PhasaDb,
  source: DictionarySource,
  now: () => number = Date.now,
): DictionaryStore {
  let loading: Promise<LexiconSnapshot> | null = null;
  /**
   * A new dictionary version while it is being written to IndexedDB: ~100 000 rows take seconds,
   * so lookups are served from memory meanwhile instead of waiting (ADR 0018).
   */
  let pending: Map<string, DictEntry> | null = null;
  let writing: Promise<void> | null = null;

  async function write(file: DictFile, value: StoredDictionary): Promise<void> {
    const database = db();
    // The version is stored last, so a write cut short (the worker stopped) is redone next start.
    // Small transactions with a pause between them: cloning ~100 000 rows in one go would hold
    // the worker's thread for seconds and stall captions, lookups and restores meanwhile.
    await database.meta.delete(META_KEY);
    await database.dict.clear();
    for (let start = 0; start < file.entries.length; start += WRITE_CHUNK) {
      await database.dict.bulkPut(file.entries.slice(start, start + WRITE_CHUNK));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await database.meta.put({ key: META_KEY, value });
  }

  async function load(): Promise<LexiconSnapshot> {
    const database = db();
    const [stored, packaged] = await Promise.all([database.meta.get(META_KEY), source.meta()]);
    const current = stored?.value as StoredDictionary | undefined;
    if (current?.version === packaged.version) return current.snapshot;

    const file = await source.file();
    const snapshot = snapshotFromEntries(file.entries);
    const value: StoredDictionary = { version: file.meta.version, loadedAt: now(), snapshot };
    // Packaged entries only for now; AI-sourced entries (phase 5) will need to survive this.
    pending = new Map(file.entries.map((entry) => [entry.thai, entry]));
    writing = write(file, value)
      .catch((error: unknown) => {
        loading = null; // the next call loads again
        console.error('[phasa] dictionary write failed', error);
      })
      .finally(() => {
        pending = null;
        writing = null;
      });
    return snapshot;
  }

  const store: DictionaryStore = {
    lexicon() {
      loading ??= load().catch((error: unknown) => {
        loading = null; // let the next call retry
        throw error;
      });
      return loading;
    },
    async entries(words) {
      await store.lexicon();
      const keys = [...new Set(words)];
      const found = new Map<string, DictEntry>();
      const inMemory = pending;
      if (inMemory) {
        for (const key of keys) {
          const entry = inMemory.get(key);
          if (entry) found.set(key, entry);
        }
        return found;
      }
      const rows = await db().dict.bulkGet(keys);
      rows.forEach((row, index) => {
        const key = keys[index];
        if (row && key !== undefined) found.set(key, row);
      });
      return found;
    },
    async settled() {
      await store.lexicon();
      await writing;
    },
  };
  return store;
}
