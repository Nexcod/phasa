import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { PhasaDb } from '@/src/db';
import { createDictionaryStore, type DictionarySource } from '@/src/dictionary/store';
import type { DictEntry, DictFile } from '@/src/dictionary/types';

const open: PhasaDb[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.delete();
});

function freshDb(): PhasaDb {
  const db = new PhasaDb(`phasa-test-${crypto.randomUUID()}`);
  open.push(db);
  return db;
}

const ENTRIES: DictEntry[] = [
  { thai: 'ข้าว', senses: [{ pos: 'noun', glosses: ['rice'] }], source: ['wiktionary'] },
  {
    thai: 'กินข้าวหรือยัง',
    senses: [{ pos: 'phrase', glosses: ['Have you eaten yet?'] }],
    source: ['volubilis'],
    lookupOnly: true,
  },
];

function source(version: string, entries: DictEntry[] = ENTRIES) {
  const file: DictFile = {
    meta: { version, builtAt: '2026-12-02', entries: entries.length, sources: [] },
    entries,
  };
  let reads = 0;
  const dictionarySource: DictionarySource = {
    meta: () => Promise.resolve(file.meta),
    file: () => {
      reads++;
      return Promise.resolve(file);
    },
  };
  return { dictionarySource, reads: () => reads };
}

describe('dictionary store', () => {
  it('answers lookups from memory before the write finishes, then from IndexedDB', async () => {
    const db = freshDb();
    const { dictionarySource } = source('v1');
    const store = createDictionaryStore(() => db, dictionarySource);

    expect((await store.lexicon()).words).toEqual(['ข้าว']);
    const early = await store.entries(['กินข้าวหรือยัง', 'ไม่มี']);
    expect([...early.keys()]).toEqual(['กินข้าวหรือยัง']);

    await store.settled();
    expect(await db.dict.count()).toBe(2);
    expect((await store.entries(['ข้าว'])).get('ข้าว')?.senses[0]?.glosses).toEqual(['rice']);
  });

  it('reloads only for a new version, and a finished write is kept', async () => {
    const db = freshDb();
    const first = source('v1');
    const store = createDictionaryStore(() => db, first.dictionarySource);
    await store.settled();

    const same = source('v1');
    await createDictionaryStore(() => db, same.dictionarySource).settled();
    expect(same.reads()).toBe(0);

    const next = source('v2', ENTRIES.slice(0, 1));
    await createDictionaryStore(() => db, next.dictionarySource).settled();
    expect(next.reads()).toBe(1);
    expect(await db.dict.count()).toBe(1);
  });

  it('loads again when a write was cut short before the version was stored', async () => {
    const db = freshDb();
    await db.dict.bulkPut(ENTRIES.slice(0, 1)); // rows from an interrupted write, no version row
    const again = source('v1');
    await createDictionaryStore(() => db, again.dictionarySource).settled();
    expect(again.reads()).toBe(1);
    expect(await db.dict.count()).toBe(2);
  });
});
