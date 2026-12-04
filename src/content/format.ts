/**
 * AI-formatted subtitles in the tab (ADR 0019): follows the per-video switch, asks the service
 * worker for the formatting of the Thai track on screen, and reports its progress. The
 * controller shows the formatted tracks in place of YouTube's while formatting is on.
 */
import { alignTranslation } from '../captions/tracks';
import type { ProcessedTrack } from '../captions/types';
import type { Client } from '../messaging/client';
import type { PanelFormat } from '../messaging/panel';
import { RpcFailure } from '../messaging/protocol';
import type { SessionState } from './session';

export type FormatView = PanelFormat;

export interface FormattedTracks {
  thai: ProcessedTrack;
  english: ProcessedTrack;
}

export interface FormatManager {
  /** The session changed: a new Thai track follows its video's switch. */
  setSession(session: SessionState): void;
  /** The user's switch for the video on screen. */
  setOn(on: boolean): void;
  dispose(): void;
}

/** Formatting a long video takes minutes; this only catches a request nobody answers any more. */
const FORMAT_TIMEOUT_MS = 30 * 60_000;

/** The session with the formatted tracks shown in place of YouTube's, when they belong to it. */
export function withFormatting(
  session: SessionState,
  tracks: FormattedTracks | null,
): SessionState {
  if (session.status !== 'ready' || !tracks) return session;
  const { thai, english } = tracks;
  if (thai.videoId !== session.video.videoId || thai.formattedFrom !== session.thai.key) {
    return session;
  }
  return {
    ...session,
    thai,
    english: { status: 'ready', track: english, lines: alignTranslation(thai.cues, english.cues) },
  };
}

export function createFormatManager(
  client: Pick<Client, 'request'>,
  emit: (view: FormatView, tracks: FormattedTracks | null) => void,
): FormatManager {
  let target: { videoId: string; trackKey: string } | null = null;
  let view: FormatView = { status: 'off' };
  let tracks: FormattedTracks | null = null;
  /** Bumped by every switch and video change: older answers are dropped. */
  let generation = 0;

  const update = (next: FormatView, nextTracks: FormattedTracks | null) => {
    view = next;
    tracks = nextTracks;
    emit(view, tracks);
  };

  const start = () => {
    const current = target;
    if (!current) return;
    const run = ++generation;
    const live = () => run === generation;
    update({ status: 'running', done: 0, total: 0 }, null);
    client
      .request('ai/format-captions', current, {
        timeoutMs: FORMAT_TIMEOUT_MS,
        onProgress: ({ done, total }) => {
          if (live()) update({ status: 'running', done, total }, null);
        },
      })
      .then(
        (result) => {
          if (!live()) return;
          if (result.status === 'ok') {
            update({ status: 'on' }, { thai: result.thai, english: result.english });
          } else {
            update(
              { status: 'error', error: result.status === 'too-long' ? 'too-long' : result.error },
              null,
            );
          }
        },
        (error: unknown) => {
          if (!live()) return;
          const timeout = error instanceof RpcFailure && error.code === 'timeout';
          update(
            {
              status: 'error',
              error: {
                code: timeout ? 'timeout' : 'network',
                provider: 'chatgpt-plan',
                detail: error instanceof Error ? error.message : String(error),
              },
            },
            null,
          );
        },
      );
  };

  return {
    setSession(session) {
      const next =
        session.status === 'ready'
          ? { videoId: session.video.videoId, trackKey: session.thai.key }
          : null;
      if (next?.videoId === target?.videoId && next?.trackKey === target?.trackKey) return;
      generation++;
      target = next;
      if (session.status === 'ready' && session.aiFormat) start();
      else update({ status: 'off' }, null);
    },

    setOn(on) {
      if (!target) return;
      if (on) {
        start();
        return;
      }
      generation++;
      update({ status: 'off' }, null);
      client.request('ai/unformat-captions', { videoId: target.videoId }).catch(() => undefined);
    },

    dispose() {
      generation++;
    },
  };
}
