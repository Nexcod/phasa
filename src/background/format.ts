/**
 * AI formatting of caption tracks in the service worker (ADR 0019): the cached Thai track is cut
 * into chunks, each chunk goes to the AI (`formatCaptions`), and the answers become two stored
 * tracks: the Thai lines (`a.th~ai`) and their English (`a.th~ai>en`). Chunk answers are cached
 * like every AI answer, so a retry or a formatting made again asks only what is missing.
 */
import { FORMAT_CAPTIONS, type FormattedLines } from '../ai/prompts/format-captions';
import type { RunOptions } from '../ai/service';
import {
  FORMAT_VERSION,
  MAX_CHUNKS,
  applyAnswer,
  formattedEnglishKey,
  formattedKey,
  isFormattable,
  joinChunks,
  planChunks,
  type FormattedChunk,
} from '../captions/format';
import { PROCESSING_VERSION } from '../captions/types';
import type { PhasaDb } from '../db/db';
import type { CaptionTrackRow } from '../db/types';
import type { AiResult, AiStatus, FormatCaptionsResult, FormatProgress } from '../messaging/ai';
import { RpcFailure } from '../messaging/protocol';
import type { Prompt } from '../ai/prompts/types';
import { rowToTrack } from './captions';

export interface FormatDeps {
  db: () => PhasaDb;
  ai: {
    run<P, T>(prompt: Prompt<P, T>, params: P, options?: RunOptions<T>): Promise<AiResult<T>>;
    status(): Promise<AiStatus>;
  };
  now?: () => number;
}

export interface FormatOptions {
  onProgress?: (progress: FormatProgress) => void;
  /** Content-script requests are rate limited per tab. */
  tabId?: number;
}

export interface FormatService {
  format(
    videoId: string,
    sourceKey: string,
    options?: FormatOptions,
  ): Promise<FormatCaptionsResult>;
  /** Turns formatting off for the video. */
  turnOff(videoId: string): Promise<void>;
}

/** Chunks asked at once: the AI service runs three requests, one stays free for the user's clicks. */
const PARALLEL_CHUNKS = 2;
/** Formattings that need the AI, per tab in {@link TAB_WINDOW_MS}: each may be dozens of requests. */
export const TAB_FORMAT_LIMIT = 3;
const TAB_WINDOW_MS = 10 * 60_000;

/** The stored formatting of `sourceKey`, if it is current. */
async function storedFormatting(
  db: PhasaDb,
  videoId: string,
  sourceKey: string,
): Promise<{ thai: CaptionTrackRow; english: CaptionTrackRow } | null> {
  const [thai, english] = await db.captions.bulkGet([
    [videoId, formattedKey(sourceKey)],
    [videoId, formattedEnglishKey(sourceKey)],
  ]);
  const current = (row: CaptionTrackRow | undefined): row is CaptionTrackRow =>
    row?.processingVersion === PROCESSING_VERSION &&
    row.formatVersion === FORMAT_VERSION &&
    row.formattedFrom === sourceKey;
  return current(thai) && current(english) ? { thai, english } : null;
}

export function createFormatService(deps: FormatDeps): FormatService {
  const now = deps.now ?? Date.now;
  const jobs = new Map<
    string,
    { promise: Promise<FormatCaptionsResult>; listeners: Set<(progress: FormatProgress) => void> }
  >();
  const tabJobs = new Map<number, number[]>();

  function rateLimited(tabId: number | undefined): boolean {
    if (tabId === undefined) return false;
    const since = now() - TAB_WINDOW_MS;
    const recent = (tabJobs.get(tabId) ?? []).filter((at) => at > since);
    const limited = recent.length >= TAB_FORMAT_LIMIT;
    if (!limited) recent.push(now());
    tabJobs.set(tabId, recent);
    return limited;
  }

  async function setFlag(videoId: string, on: boolean): Promise<void> {
    await deps.db().videos.update(videoId, { aiFormat: on });
  }

  async function run(
    videoId: string,
    sourceKey: string,
    tabId: number | undefined,
    emit: (progress: FormatProgress) => void,
  ): Promise<FormatCaptionsResult> {
    const db = deps.db();
    const stored = await storedFormatting(db, videoId, sourceKey);
    if (stored) {
      return {
        status: 'ok',
        thai: rowToTrack(stored.thai),
        english: rowToTrack(stored.english),
        cached: true,
      };
    }
    const source = await db.captions.get([videoId, sourceKey]);
    const track = source && rowToTrack(source);
    if (
      !source ||
      !track ||
      source.processingVersion !== PROCESSING_VERSION ||
      !isFormattable(track)
    ) {
      throw new RpcFailure('bad_request', 'No cached Thai captions for this track');
    }
    const ranges = planChunks(source.cues);
    if (ranges.length > MAX_CHUNKS) return { status: 'too-long' };
    if (rateLimited(tabId)) {
      const { provider } = await deps.ai.status();
      return {
        status: 'error',
        error: { code: 'rate-limited', provider, detail: 'Too many formattings from this tab' },
      };
    }

    const videoTitle = (await db.videos.get(videoId))?.title ?? '';
    const chunks = ranges.map((range) => source.cues.slice(range.start, range.end));
    const sizes = chunks.map((cues) => cues.reduce((sum, cue) => sum + cue.text.length, 0));
    const total = sizes.reduce((sum, size) => sum + size, 0);
    const done = sizes.map(() => 0);
    const report = () => emit({ done: done.reduce((sum, size) => sum + size, 0), total });
    report();

    const formatted: (FormattedChunk | undefined)[] = chunks.map(() => undefined);
    let failure: FormatCaptionsResult | undefined;
    let next = 0;
    const worker = async () => {
      while (!failure && next < chunks.length) {
        const index = next++;
        const cues = chunks[index] ?? [];
        const size = sizes[index] ?? 0;
        const result = await deps.ai.run(
          FORMAT_CAPTIONS,
          {
            videoTitle,
            cues: cues.map(({ text, startMs, endMs }) => ({ text, startMs, endMs })),
          },
          {
            onProgress: ({ partial }: { partial: Partial<FormattedLines> }) => {
              const streamed = (partial.lines ?? []).reduce(
                (sum, line) => sum + line.th.replace(/[|\s]/gu, '').length,
                0,
              );
              // Never report a chunk done before its answer is checked.
              done[index] = Math.min(Math.round(size * 0.95), streamed);
              report();
            },
          },
        );
        if (result.status !== 'ok') {
          failure ??=
            result.status === 'error'
              ? { status: 'error', error: result.error }
              : { status: 'error', error: { code: 'failed', provider: 'chatgpt-plan' } };
          return;
        }
        const chunk = applyAnswer(cues, result.value.lines);
        if (typeof chunk === 'string') {
          failure ??= {
            status: 'error',
            error: { code: 'bad-output', provider: result.provider, detail: chunk },
          };
          return;
        }
        formatted[index] = chunk;
        done[index] = size;
        report();
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_CHUNKS, chunks.length) }, worker));
    if (failure) return failure;

    const { thai, english } = joinChunks(formatted.filter((chunk) => chunk !== undefined));
    const fetchedAt = now();
    const row = (vssId: string, languageCode: string, cues: CaptionTrackRow['cues']) => ({
      videoId,
      vssId,
      languageCode,
      trackKind: source.trackKind,
      formattedFrom: sourceKey,
      formatVersion: FORMAT_VERSION,
      cues,
      fetchedAt,
      usedAt: fetchedAt,
      processingVersion: PROCESSING_VERSION,
    });
    const thaiRow: CaptionTrackRow = row(formattedKey(sourceKey), source.languageCode, thai);
    const englishRow: CaptionTrackRow = row(formattedEnglishKey(sourceKey), 'en', english);
    await db.captions.bulkPut([thaiRow, englishRow]);
    return {
      status: 'ok',
      thai: rowToTrack(thaiRow),
      english: rowToTrack(englishRow),
      cached: false,
    };
  }

  return {
    async format(videoId, sourceKey, options = {}) {
      await setFlag(videoId, true);
      const key = `${videoId}\n${sourceKey}`;
      let job = jobs.get(key);
      if (!job) {
        const listeners = new Set<(progress: FormatProgress) => void>();
        const promise = run(videoId, sourceKey, options.tabId, (progress) => {
          for (const listener of listeners) listener(progress);
        }).finally(() => jobs.delete(key));
        job = { promise, listeners };
        jobs.set(key, job);
      }
      const { onProgress } = options;
      if (onProgress) job.listeners.add(onProgress);
      try {
        const result = await job.promise;
        if (result.status !== 'ok') await setFlag(videoId, false);
        return result;
      } catch (error) {
        await setFlag(videoId, false);
        throw error;
      } finally {
        if (onProgress) job.listeners.delete(onProgress);
      }
    },

    turnOff: (videoId) => setFlag(videoId, false),
  };
}
