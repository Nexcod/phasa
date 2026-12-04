/**
 * Side panel ↔ YouTube tab channel (docs/decisions/0007-captions-runtime.md).
 *
 * The side panel connects straight to the content script of the tab it shows
 * (`tabs.connect`, port {@link PANEL_PORT_NAME}): the transcript, the playing
 * cue and seeks are live page state, not database state, and must not depend
 * on the service worker being awake. No database access or credentials cross
 * this channel.
 */
import type { TrackKind } from '../captions/types';
import { parseSettingsPatch, type Settings } from '../settings';
import type { AiErrorInfo } from './ai';

export const PANEL_PORT_NAME = 'phasa-panel';

export interface PanelVideo {
  videoId: string;
  title: string;
  channel: string;
}

export interface PanelCue {
  startMs: number;
  endMs: number;
  text: string;
  /** Aligned English line, if a translation is loaded. */
  translation?: string;
}

/** AI formatting of the Thai track on screen (ADR 0019); `done` and `total` count characters. */
export type PanelFormat =
  | { status: 'off' }
  | { status: 'running'; done: number; total: number }
  | { status: 'on' }
  | { status: 'error'; error: AiErrorInfo | 'too-long' };

export type PanelSession =
  | { status: 'idle' }
  | { status: 'loading'; video: PanelVideo }
  | { status: 'no-thai'; video: PanelVideo }
  | { status: 'error'; video: PanelVideo; error: string }
  | {
      status: 'ready';
      video: PanelVideo;
      kind: TrackKind;
      /** The Thai track shown, for `analysis/*` requests. */
      trackKey: string;
      /** The English track of the second line, when there is one. */
      englishKey?: string;
      cues: PanelCue[];
      format: PanelFormat;
    };

export type TabToPanel =
  | { type: 'session'; session: PanelSession; activeIndex: number }
  | { type: 'active'; index: number }
  /** Only the formatting changed (its progress): the transcript stays. */
  | { type: 'format'; format: PanelFormat };

export type PanelToTab =
  | { type: 'seek'; index: number }
  /** Seek to a time, e.g. a saved word's context in the video on screen. */
  | { type: 'seekMs'; ms: number }
  | { type: 'retry' }
  /** AI-formatted subtitles on or off for the video on screen. */
  | { type: 'format'; on: boolean }
  /** The panel changed settings; the tab may not hear the SW broadcast (its port can be asleep). */
  | { type: 'settings'; settings: Partial<Settings> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parsePanelToTab(value: unknown): PanelToTab | null {
  if (!isRecord(value)) return null;
  if (value.type === 'seek' && Number.isInteger(value.index)) {
    return { type: 'seek', index: value.index as number };
  }
  if (
    value.type === 'seekMs' &&
    typeof value.ms === 'number' &&
    Number.isFinite(value.ms) &&
    value.ms >= 0
  ) {
    return { type: 'seekMs', ms: value.ms };
  }
  if (value.type === 'retry') return { type: 'retry' };
  if (value.type === 'format' && typeof value.on === 'boolean') {
    return { type: 'format', on: value.on };
  }
  if (value.type === 'settings') {
    const settings = parseSettingsPatch(value.settings);
    return settings ? { type: 'settings', settings } : null;
  }
  return null;
}
