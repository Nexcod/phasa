import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Prompt } from '@/src/ai/prompts/types';
import type { FormatChunkParams, FormattedLines } from '@/src/ai/prompts/format-captions';
import { getCachedTracks } from '@/src/background/captions';
import { TAB_FORMAT_LIMIT, createFormatService, type FormatDeps } from '@/src/background/format';
import { MAX_CHUNKS, formattedEnglishKey, formattedKey } from '@/src/captions/format';
import { PROCESSING_VERSION, type ProcessedCue } from '@/src/captions/types';
import { PhasaDb } from '@/src/db/db';
import type { AiResult, FormatProgress } from '@/src/messaging/ai';
import { RpcFailure } from '@/src/messaging/protocol';
import { fakeFormatAnswer } from '../helpers/fake-openai';

const VIDEO = 'abcdefghijk';

const CUES: ProcessedCue[] = [
  { startMs: 1000, endMs: 3000, text: 'สวัสดีครับวันนี้ผมจะ' },
  { startMs: 3000, endMs: 5000, text: 'พาไปตลาดน้ำครับ' },
];

/** The AI service as the format service uses it, answering like the fake OpenAI. */
function fakeAi(answer?: (params: FormatChunkParams) => AiResult<FormattedLines>) {
  const calls: FormatChunkParams[] = [];
  let release: (() => void) | null = null;
  let gate: Promise<void> | null = null;
  const ai: FormatDeps['ai'] & {
    calls: FormatChunkParams[];
    hold(): void;
    go(): void;
  } = {
    calls,
    hold() {
      gate = new Promise((resolve) => (release = resolve));
    },
    go() {
      release?.();
    },
    async run<P, T>(
      prompt: Prompt<P, T>,
      params: P,
      options?: { onProgress?: (p: never) => void },
    ) {
      const chunk = params as unknown as FormatChunkParams;
      calls.push(chunk);
      options?.onProgress?.({
        provider: 'chatgpt-plan',
        partial: { lines: [{ th: chunk.cues[0]?.text ?? '', en: '' }] },
      } as never);
      if (gate) await gate;
      const result: AiResult<FormattedLines> = answer
        ? answer(chunk)
        : {
            status: 'ok',
            value: fakeFormatAnswer(prompt.input(params)),
            cached: false,
            provider: 'chatgpt-plan',
            model: 'gpt-fake',
          };
      return result as unknown as AiResult<T>;
    },
    status: () => Promise.resolve({ ready: true, provider: 'chatgpt-plan' as const }),
  };
  return ai;
}

describe('format service', () => {
  let db: PhasaDb;
  beforeEach(async () => {
    db = new PhasaDb(`format-${crypto.randomUUID()}`);
    await db.videos.put({ videoId: VIDEO, title: 'Market', trackKind: 'asr' });
    await db.captions.put({
      videoId: VIDEO,
      vssId: 'a.th',
      languageCode: 'th',
      trackKind: 'asr',
      cues: CUES,
      fetchedAt: 1,
      usedAt: 1,
      processingVersion: PROCESSING_VERSION,
    });
  });
  afterEach(async () => {
    db.close();
    await db.delete();
  });

  it('formats a track, stores it next to the original and turns formatting on', async () => {
    const ai = fakeAi();
    const service = createFormatService({ db: () => db, ai, now: () => 50 });
    const progress: FormatProgress[] = [];
    const result = await service.format(VIDEO, 'a.th', { onProgress: (p) => progress.push(p) });
    expect(result).toMatchObject({
      status: 'ok',
      cached: false,
      thai: {
        key: formattedKey('a.th'),
        formattedFrom: 'a.th',
        languageCode: 'th',
        kind: 'asr',
        cues: [
          { startMs: 1000, text: 'สวัสดีครับ' },
          { text: 'วันนี้ผมจะพาไปตลาดน้ำครับ', endMs: 5000 },
        ],
      },
      english: {
        key: formattedEnglishKey('a.th'),
        languageCode: 'en',
        cues: [{ text: 'EN: สวัสดีครับ' }, { text: 'EN: วันนี้ผมจะพาไปตลาดน้ำครับ' }],
      },
    });
    expect(ai.calls).toEqual([{ videoTitle: 'Market', cues: CUES }]);
    expect(progress.at(-1)).toEqual({ done: 35, total: 35 });
    expect(progress.every((p) => p.done <= p.total)).toBe(true);
    expect((await db.videos.get(VIDEO))?.aiFormat).toBe(true);

    // Stored: asked again, it comes back without the AI; captions/get still lists YouTube's only.
    expect(await service.format(VIDEO, 'a.th')).toMatchObject({ status: 'ok', cached: true });
    expect(ai.calls).toHaveLength(1);
    const cached = await getCachedTracks(db, VIDEO, 60);
    expect(cached.aiFormat).toBe(true);
    expect(cached.tracks.map((track) => track.key)).toEqual(['a.th']);

    await service.turnOff(VIDEO);
    expect((await getCachedTracks(db, VIDEO, 70)).aiFormat).toBe(false);
  });

  it('turns formatting off again and stores nothing when the AI fails', async () => {
    const ai = fakeAi(() => ({
      status: 'error',
      error: { code: 'usage-limit', provider: 'chatgpt-plan' },
    }));
    const service = createFormatService({ db: () => db, ai });
    expect(await service.format(VIDEO, 'a.th')).toEqual({
      status: 'error',
      error: { code: 'usage-limit', provider: 'chatgpt-plan' },
    });
    expect((await db.videos.get(VIDEO))?.aiFormat).toBe(false);
    expect(await db.captions.get([VIDEO, formattedKey('a.th')])).toBeUndefined();
  });

  it('refuses tracks it can not format', async () => {
    const service = createFormatService({ db: () => db, ai: fakeAi() });
    await expect(service.format(VIDEO, '.th')).rejects.toBeInstanceOf(RpcFailure);
    await db.captions.put({
      videoId: VIDEO,
      vssId: 'a.th>en',
      languageCode: 'en',
      trackKind: 'asr',
      translatedFrom: 'a.th',
      cues: CUES,
      fetchedAt: 1,
      usedAt: 1,
      processingVersion: PROCESSING_VERSION,
    });
    await expect(service.format(VIDEO, 'a.th>en')).rejects.toBeInstanceOf(RpcFailure);
  });

  it('says when a video has too much text', async () => {
    const cues = Array.from({ length: MAX_CHUNKS + 1 }, (_, i) => ({
      startMs: i * 10_000,
      endMs: i * 10_000 + 5000,
      text: 'ก'.repeat(1500),
    }));
    await db.captions.update([VIDEO, 'a.th'], { cues });
    const ai = fakeAi();
    const service = createFormatService({ db: () => db, ai });
    expect(await service.format(VIDEO, 'a.th')).toEqual({ status: 'too-long' });
    expect(ai.calls).toHaveLength(0);
  });

  it('limits formattings per tab that need the AI', async () => {
    const ai = fakeAi();
    const service = createFormatService({ db: () => db, ai, now: () => 1000 });
    for (let i = 0; i < TAB_FORMAT_LIMIT; i++) {
      await db.captions.delete([VIDEO, formattedKey('a.th')]);
      expect(await service.format(VIDEO, 'a.th', { tabId: 7 })).toMatchObject({ status: 'ok' });
    }
    await db.captions.delete([VIDEO, formattedKey('a.th')]);
    expect(await service.format(VIDEO, 'a.th', { tabId: 7 })).toMatchObject({
      status: 'error',
      error: { code: 'rate-limited' },
    });
    // Another tab, and an extension page, may still.
    expect(await service.format(VIDEO, 'a.th', { tabId: 8 })).toMatchObject({ status: 'ok' });
  });

  it('shares one job between requests for the same track', async () => {
    const ai = fakeAi();
    ai.hold();
    const service = createFormatService({ db: () => db, ai });
    const first = service.format(VIDEO, 'a.th');
    const second = service.format(VIDEO, 'a.th');
    await new Promise((resolve) => setTimeout(resolve, 0));
    ai.go();
    expect((await first).status).toBe('ok');
    expect((await second).status).toBe('ok');
    expect(ai.calls).toHaveLength(1);
  });
});
