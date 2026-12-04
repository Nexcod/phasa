import { describe, expect, it } from 'vitest';
import type { ProcessedTrack, VideoInfo } from '@/src/captions/types';
import {
  createFormatManager,
  withFormatting,
  type FormatView,
  type FormattedTracks,
} from '@/src/content/format';
import type { SessionState } from '@/src/content/session';
import type { FormatCaptionsResult, FormatProgress } from '@/src/messaging/ai';
import { parsePanelToTab } from '@/src/messaging/panel';

const VIDEO: VideoInfo = {
  videoId: 'abcdefghijk',
  title: 'Market',
  channel: 'Channel',
  durationSec: 10,
  isLive: false,
  tracks: [],
};

const track = (key: string, extra: Partial<ProcessedTrack> = {}): ProcessedTrack => ({
  videoId: VIDEO.videoId,
  key,
  languageCode: 'th',
  kind: 'asr',
  cues: [{ startMs: 0, endMs: 1000, text: 'สวัสดีครับ' }],
  fetchedAt: 1,
  processingVersion: 2,
  ...extra,
});

const ready = (aiFormat: boolean, thai = track('a.th')): SessionState => ({
  status: 'ready',
  video: VIDEO,
  thai,
  english: { status: 'unavailable' },
  loadMs: 1,
  aiFormat,
});

const FORMATTED: FormattedTracks = {
  thai: track('a.th~ai', {
    formattedFrom: 'a.th',
    cues: [
      { startMs: 0, endMs: 500, text: 'สวัสดี' },
      { startMs: 500, endMs: 1000, text: 'ครับ' },
    ],
  }),
  english: track('a.th~ai>en', {
    formattedFrom: 'a.th',
    languageCode: 'en',
    cues: [
      { startMs: 0, endMs: 500, text: 'Hello' },
      { startMs: 500, endMs: 1000, text: '(polite)' },
    ],
  }),
};

/** A client whose `ai/format-captions` answers wait until the test settles them. */
function fakeClient() {
  const requests: { method: string; params: unknown }[] = [];
  const pending: {
    resolve: (result: FormatCaptionsResult) => void;
    reject: (error: Error) => void;
    progress?: (progress: FormatProgress) => void;
  }[] = [];
  const client = {
    request(method: string, params: unknown, options?: { onProgress?: (p: never) => void }) {
      requests.push({ method, params });
      if (method !== 'ai/format-captions') return Promise.resolve({});
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject, progress: options?.onProgress as never });
      });
    },
  };
  return { client: client as never, requests, pending };
}

function manager() {
  const fake = fakeClient();
  const views: FormatView[] = [];
  let tracks: FormattedTracks | null = null;
  const formatter = createFormatManager(fake.client, (view, next) => {
    views.push(view);
    tracks = next;
  });
  return { ...fake, formatter, views, tracks: () => tracks };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('format manager', () => {
  it('formats a video whose switch is on, with progress', async () => {
    const m = manager();
    m.formatter.setSession(ready(true));
    expect(m.requests).toEqual([
      { method: 'ai/format-captions', params: { videoId: VIDEO.videoId, trackKey: 'a.th' } },
    ]);
    m.pending[0]?.progress?.({ done: 10, total: 35 });
    m.pending[0]?.resolve({ status: 'ok', ...FORMATTED, cached: false });
    await settle();
    expect(m.views).toEqual([
      { status: 'running', done: 0, total: 0 },
      { status: 'running', done: 10, total: 35 },
      { status: 'on' },
    ]);
    expect(m.tracks()).toEqual(FORMATTED);
    // The same track again (its English line loaded): nothing new.
    m.formatter.setSession({ ...ready(true) });
    expect(m.requests).toHaveLength(1);
  });

  it('leaves a video alone whose switch is off, until the user turns it on', async () => {
    const m = manager();
    m.formatter.setSession(ready(false));
    expect(m.requests).toEqual([]);
    expect(m.views).toEqual([{ status: 'off' }]);
    m.formatter.setOn(true);
    m.pending[0]?.resolve({ status: 'too-long' });
    await settle();
    expect(m.views.at(-1)).toEqual({ status: 'error', error: 'too-long' });
  });

  it('drops an answer that comes after the switch went off', async () => {
    const m = manager();
    m.formatter.setSession(ready(true));
    m.formatter.setOn(false);
    expect(m.requests.at(-1)).toEqual({
      method: 'ai/unformat-captions',
      params: { videoId: VIDEO.videoId },
    });
    m.pending[0]?.resolve({ status: 'ok', ...FORMATTED, cached: false });
    await settle();
    expect(m.views.at(-1)).toEqual({ status: 'off' });
    expect(m.tracks()).toBeNull();
  });

  it('reports errors, also of the connection', async () => {
    const m = manager();
    m.formatter.setSession(ready(true));
    m.pending[0]?.resolve({
      status: 'error',
      error: { code: 'not-configured', provider: 'chatgpt-plan' },
    });
    await settle();
    expect(m.views.at(-1)).toEqual({
      status: 'error',
      error: { code: 'not-configured', provider: 'chatgpt-plan' },
    });
    m.formatter.setOn(true);
    m.pending[1]?.reject(new Error('disconnected'));
    await settle();
    expect(m.views.at(-1)).toMatchObject({ status: 'error', error: { code: 'network' } });
  });

  it('starts over for another video', () => {
    const m = manager();
    m.formatter.setSession(ready(true));
    m.formatter.setSession({ status: 'loading', video: VIDEO });
    expect(m.views.at(-1)).toEqual({ status: 'off' });
  });
});

describe('withFormatting', () => {
  it("shows the formatted tracks in place of YouTube's, with their English line by line", () => {
    const session = withFormatting(ready(true), FORMATTED);
    expect(session).toMatchObject({
      status: 'ready',
      thai: { key: 'a.th~ai' },
      english: { status: 'ready', lines: ['Hello', '(polite)'] },
    });
  });

  it("keeps YouTube's tracks when the formatting belongs to another track", () => {
    const session = ready(true, track('.th'));
    expect(withFormatting(session, FORMATTED)).toBe(session);
    expect(withFormatting(session, null)).toBe(session);
  });
});

describe('panel messages', () => {
  it('accepts the format switch', () => {
    expect(parsePanelToTab({ type: 'format', on: true })).toEqual({ type: 'format', on: true });
    expect(parsePanelToTab({ type: 'format', on: 'yes' })).toBeNull();
  });
});
