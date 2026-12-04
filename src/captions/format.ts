/**
 * AI formatting of a Thai track (ADR 0019): the track is cut into chunks, the AI re-divides each
 * chunk's text into subtitle lines, marks the words and translates every line, and this module
 * turns its answer back into timed cues.
 *
 * The AI's answer only says where things break. Every character of a formatted line comes from
 * the original subtitles: the AI's copy of the text is aligned to the original, and its line
 * breaks, word boundaries and spaces are carried over to the original text. A word the AI
 * changed, dropped or made up can never appear on screen.
 */
import { isThaiLanguage } from './process';
import type { ProcessedCue, ProcessedTrack, WordTime } from './types';

/** One line of the AI's answer: Thai with `|` between words, and its English translation. */
export interface AiLine {
  th: string;
  en: string;
}

/** A chunk as the prompt gets it. */
export interface FormatChunkCue {
  text: string;
  startMs: number;
  endMs: number;
}

/** Bump when the assembly below changes its output: stored formatted tracks are made again. */
export const FORMAT_VERSION = 1;

const FORMAT_SUFFIX = '~ai';

/** Key of the formatted Thai track made from `sourceKey`: `a.th~ai`. */
export function formattedKey(sourceKey: string): string {
  return `${sourceKey}${FORMAT_SUFFIX}`;
}

/** Key of the AI's English lines for it: `a.th~ai>en`. */
export function formattedEnglishKey(sourceKey: string): string {
  return `${formattedKey(sourceKey)}>en`;
}

/** Lines the prompt aims for and the most a line may hold, in grapheme clusters. */
export const LINE_TARGET_GRAPHEMES = 40;
export const LINE_MAX_GRAPHEMES = 70;
/** A line never spans a silence this long. */
export const LONG_PAUSE_MS = 3000;
/** Silences the prompt points out. */
export const NOTED_PAUSE_MS = 700;
/** Text per request: about the target, at most the max (unless one cue is longer). */
export const CHUNK_TARGET_CHARS = 1200;
export const CHUNK_MAX_CHARS = 1600;
/** More requests than this: the video is too long to format (about two hours of speech). */
export const MAX_CHUNKS = 60;
/** The AI's copy of a chunk may differ from it in at most this share of characters (and 8). */
const MAX_EDIT_SHARE = 0.03;
const MIN_EDITS = 8;
/** An AI "word" longer than this is not a word: the line keeps the tokenizer's segmentation. */
const MAX_WORD_GRAPHEMES = 24;
/** Shortest line we time. */
const MIN_LINE_MS = 300;

const graphemes = new Intl.Segmenter('th', { granularity: 'grapheme' });

function graphemeCount(text: string): number {
  return [...graphemes.segment(text)].length;
}

function graphemeStarts(text: string): Set<number> {
  const starts = new Set<number>([text.length]);
  for (const { index } of graphemes.segment(text)) starts.add(index);
  return starts;
}

const THAI_CHAR = /[\u0E00-\u0E7F]/u;
/** Whitespace and zero-width characters in an AI answer. */
const AI_SPACE = /[\s\u200B-\u200D\u2060\uFEFF]/u;

export interface ChunkRange {
  /** First cue index. */
  start: number;
  /** One past the last cue index. */
  end: number;
}

/**
 * Consecutive cues per request. A chunk ends at the longest pause among the joints where it holds
 * at least half the target, so a sentence is rarely cut between two requests.
 */
export function planChunks(cues: readonly FormatChunkCue[]): ChunkRange[] {
  const out: ChunkRange[] = [];
  let start = 0;
  while (start < cues.length) {
    let chars = 0;
    let end = start;
    while (end < cues.length) {
      const length = cues[end]?.text.length ?? 0;
      if (end > start && chars + length > CHUNK_MAX_CHARS) break;
      chars += length;
      end++;
    }
    if (end >= cues.length) {
      out.push({ start, end: cues.length });
      break;
    }
    let cut = end;
    let longest = -Infinity;
    let held = 0;
    for (let k = start; k < end; k++) {
      held += cues[k]?.text.length ?? 0;
      if (held < CHUNK_TARGET_CHARS / 2) continue;
      const gap = (cues[k + 1]?.startMs ?? 0) - (cues[k]?.endMs ?? 0);
      if (gap >= longest) {
        longest = gap;
        cut = k + 1;
      }
    }
    out.push({ start, end: cut });
    start = cut;
  }
  return out;
}

/**
 * Indices of `b` matched to each character of `a` (-1: not in `b`) by Myers' diff, or null when
 * more than `maxEdits` insertions and deletions separate them.
 */
export function matchChars(a: string, b: string, maxEdits: number): Int32Array | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(maxEdits, n + m);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0));
      let x = down ? (v[offset + k + 1] ?? 0) : (v[offset + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, offset, n, m, d);
    }
  }
  return null;
}

function backtrack(
  trace: readonly Int32Array[],
  offset: number,
  n: number,
  m: number,
  edits: number,
): Int32Array {
  const match = new Int32Array(n).fill(-1);
  let x = n;
  let y = m;
  for (let d = edits; d > 0; d--) {
    const v = trace[d];
    if (!v) break;
    const k = x - y;
    const down = k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0));
    const previousK = down ? k + 1 : k - 1;
    const previousX = v[offset + previousK] ?? 0;
    const previousY = previousX - previousK;
    while (x > previousX && y > previousY) {
      x--;
      y--;
      match[x] = y;
    }
    x = previousX;
    y = previousY;
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    match[x] = y;
  }
  return match;
}

/** The text of a chunk's cues, end to end, and where each cue starts in it. */
interface Stream {
  text: string;
  cueStarts: number[];
  /** Offsets where a line or word may begin: grapheme starts of each cue, and cue starts. */
  cuts: Set<number>;
}

function streamOf(cues: readonly { text: string }[]): Stream {
  let text = '';
  const cueStarts: number[] = [];
  const cuts = new Set<number>();
  for (const cue of cues) {
    cueStarts.push(text.length);
    for (const start of graphemeStarts(cue.text)) cuts.add(text.length + start);
    text += cue.text;
  }
  return { text, cueStarts, cuts };
}

/** Index of the cue holding stream offset `offset`. */
function cueAt(stream: Stream, offset: number): number {
  let lo = 0;
  let hi = stream.cueStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((stream.cueStarts[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** What the AI's answer says about the chunk's text, in stream offsets. */
interface Breaks {
  /** Where each AI line starts (every line has one; empty or unmatched lines take the previous). */
  lineStarts: number[];
  /** Word starts, including line starts and phrase starts. */
  words: Set<number>;
  /** Where the AI put a space before a character. */
  spaces: Set<number>;
}

/**
 * Aligns the AI's copy of the text with the chunk's text and maps its breaks onto it; a string
 * says why the answer can't be used.
 */
export function alignAnswer(
  cues: readonly { text: string }[],
  lines: readonly AiLine[],
): Breaks | string {
  if (lines.length === 0) return 'no lines';
  const stream = streamOf(cues);
  let source = '';
  const sourceOffsets: number[] = [];
  for (let i = 0; i < stream.text.length; i++) {
    const char = stream.text[i] ?? '';
    if (char === ' ') continue;
    source += char;
    sourceOffsets.push(i);
  }

  let copy = '';
  const lineOf: number[] = [];
  const wordStart: boolean[] = [];
  const spaceBefore: boolean[] = [];
  lines.forEach((line, index) => {
    let word = true;
    let space = false;
    let first = true;
    // UTF-16 units, as the source text is indexed.
    for (const char of line.th.normalize('NFC').split('')) {
      if (char === '|') {
        word = true;
      } else if (AI_SPACE.test(char)) {
        word = true;
        space = !first;
      } else {
        copy += char;
        lineOf.push(index);
        wordStart.push(word);
        spaceBefore.push(space);
        word = false;
        space = false;
        first = false;
      }
    }
  });

  const maxEdits = Math.max(MIN_EDITS, Math.ceil(source.length * MAX_EDIT_SHARE));
  const match = copy === source ? null : matchChars(copy, source, maxEdits);
  if (copy !== source && !match) return 'the text differs from the subtitles';
  const sourceIndex = (i: number) => (match ? (match[i] ?? -1) : i);

  // Each AI character's source offset: its own match, or the next matched character's.
  const at: number[] = new Array<number>(copy.length).fill(-1);
  let next = -1;
  for (let i = copy.length - 1; i >= 0; i--) {
    const index = sourceIndex(i);
    if (index >= 0) next = sourceOffsets[index] ?? -1;
    at[i] = next;
  }

  const lineStarts: number[] = new Array<number>(lines.length).fill(-1);
  const words = new Set<number>([0]);
  const spaces = new Set<number>();
  for (let i = 0; i < copy.length; i++) {
    const offset = at[i] ?? -1;
    if (offset < 0 || !stream.cuts.has(offset)) continue;
    const line = lineOf[i] ?? 0;
    if (lineStarts[line] === -1) lineStarts[line] = offset;
    if (wordStart[i]) words.add(offset);
    if (spaceBefore[i]) spaces.add(offset);
  }
  // Lines must start in order; one that would start before the previous one joins it.
  let previous = 0;
  for (let i = 0; i < lineStarts.length; i++) {
    const start = lineStarts[i] ?? -1;
    if (i === 0 || start < previous) lineStarts[i] = previous;
    previous = lineStarts[i] ?? previous;
  }
  lineStarts[0] = 0;
  for (const start of lineStarts) words.add(start);
  return { lineStarts, words, spaces };
}

/** Time at which the character at stream offset `offset` is spoken. */
function timeAt(stream: Stream, cues: readonly ProcessedCue[], offset: number): number {
  const index = cueAt(stream, offset);
  const cue = cues[index];
  if (!cue) return 0;
  const local = offset - (stream.cueStarts[index] ?? 0);
  if (local <= 0) return cue.startMs;
  const times: readonly WordTime[] = cue.times ?? [];
  let from: WordTime = [0, cue.startMs];
  let to: WordTime = [cue.text.length, cue.endMs];
  for (let i = 0; i < times.length; i++) {
    const time = times[i];
    if (!time) continue;
    if (time[0] <= local) {
      from = time;
      to = times[i + 1] ?? [cue.text.length, cue.endMs];
    }
  }
  const span = to[0] - from[0];
  const ms =
    from[0] === local || span <= 0
      ? from[1]
      : from[1] + ((local - from[0]) / span) * (to[1] - from[1]);
  return Math.round(Math.min(cue.endMs, Math.max(cue.startMs, ms)));
}

/** A line's text from stream range `[start, end)`, with each kept character's offset in it. */
function lineText(
  stream: Stream,
  breaks: Breaks,
  start: number,
  end: number,
): { text: string; at: Map<number, number> } {
  const joints = new Set(stream.cueStarts);
  let text = '';
  const at = new Map<number, number>();
  for (let i = start; i < end; i++) {
    const char = stream.text[i] ?? '';
    if (char === ' ') {
      if (text !== '' && !text.endsWith(' ')) text += ' ';
      continue;
    }
    if (text !== '' && !text.endsWith(' ')) {
      const before = stream.text[i - 1] ?? '';
      // Two cues of one sentence join without a space only between Thai characters.
      const joint = i > start && joints.has(i) && !(THAI_CHAR.test(before) && THAI_CHAR.test(char));
      if (breaks.spaces.has(i) || joint) text += ' ';
    }
    at.set(i, text.length);
    text += char;
  }
  return { text: text.trimEnd(), at };
}

/** Offsets in a line's text where its words begin, or undefined if they don't look like words. */
function wordBreaks(
  text: string,
  at: ReadonlyMap<number, number>,
  words: ReadonlySet<number>,
): number[] | undefined {
  const starts = graphemeStarts(text);
  const breaks: number[] = [];
  for (const offset of words) {
    const index = at.get(offset);
    if (index === undefined || index <= 0 || index >= text.length) continue;
    if (text[index - 1] === ' ' || !starts.has(index)) continue;
    breaks.push(index);
  }
  breaks.sort((a, b) => a - b);
  const edges = [0, ...breaks, text.length];
  for (let i = 0; i + 1 < edges.length; i++) {
    for (const piece of text.slice(edges[i], edges[i + 1]).split(' ')) {
      if (graphemeCount(piece) > MAX_WORD_GRAPHEMES) return undefined;
    }
  }
  return breaks;
}

/** Where a line that is too long is split: nearest the middle, at a space, else at a word. */
function splitPoint(stream: Stream, breaks: Breaks, start: number, end: number): number | null {
  const middle = graphemeCount(stream.text.slice(start, end)) / 2;
  const joints = new Set(stream.cueStarts);
  const phrase = (i: number) => breaks.spaces.has(i) || joints.has(i) || stream.text[i - 1] === ' ';
  for (const usable of [phrase, (i: number) => breaks.words.has(i)]) {
    let best: number | null = null;
    let distance = Infinity;
    for (let i = start + 1; i < end; i++) {
      if (stream.text[i] === ' ' || !stream.cuts.has(i) || !usable(i)) continue;
      const away = Math.abs(graphemeCount(stream.text.slice(start, i)) - middle);
      if (away < distance) {
        distance = away;
        best = i;
      }
    }
    if (best !== null) return best;
  }
  return null;
}

export interface FormattedChunk {
  thai: ProcessedCue[];
  /** One English line per Thai line, with its timing; lines the AI left empty are left out. */
  english: ProcessedCue[];
}

// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]+/g;

/** The chunk's cues re-divided as the AI's answer says, or why it can't be used. */
export function applyAnswer(
  cues: readonly ProcessedCue[],
  lines: readonly AiLine[],
): FormattedChunk | string {
  const breaks = alignAnswer(cues, lines);
  if (typeof breaks === 'string') return breaks;
  const stream = streamOf(cues);

  // Line ranges: the AI's lines, then a cut at every long silence and in every line too long.
  const starts = new Set(breaks.lineStarts);
  stream.cueStarts.forEach((start, i) => {
    const previous = cues[i - 1];
    const cue = cues[i];
    if (previous && cue && cue.startMs - previous.endMs >= LONG_PAUSE_MS) starts.add(start);
  });
  const ranges: [number, number][] = [];
  const sorted = [...starts].sort((a, b) => a - b);
  const pending: [number, number][] = sorted.map((start, i) => [
    start,
    sorted[i + 1] ?? stream.text.length,
  ]);
  while (pending.length > 0) {
    const range = pending.shift();
    if (!range) break;
    const [start, end] = range;
    const { text } = lineText(stream, breaks, start, end);
    if (text === '') continue;
    const cut =
      graphemeCount(text) > LINE_MAX_GRAPHEMES ? splitPoint(stream, breaks, start, end) : null;
    if (cut === null) ranges.push(range);
    else pending.unshift([start, cut], [cut, end]);
  }

  // English: each AI line's translation goes to the line its text starts in; a line cut out of
  // an AI line (a long silence, too long) repeats that line's translation.
  const english = ranges.map((): string[] => []);
  const owner = (offset: number) => ranges.findLastIndex(([start]) => start <= offset);
  lines.forEach((line, i) => {
    const en = line.en.replace(CONTROL, ' ').trim().slice(0, 1000);
    const index = owner(breaks.lineStarts[i] ?? 0);
    if (en && index >= 0) english[index]?.push(en);
  });
  ranges.forEach(([start], i) => {
    if ((english[i]?.length ?? 0) > 0) return;
    const covering = breaks.lineStarts.findLastIndex((lineStart) => lineStart <= start);
    const en = lines[covering]?.en.replace(CONTROL, ' ').trim().slice(0, 1000);
    if (en) english[i] = [en];
  });

  const thai: ProcessedCue[] = [];
  const out: ProcessedCue[] = [];
  let previousEnd = cues[0]?.startMs ?? 0;
  ranges.forEach(([start, end], i) => {
    const { text, at } = lineText(stream, breaks, start, end);
    const keys = [...at.keys()];
    const first = keys[0] ?? start;
    const last = keys.at(-1) ?? start;
    const nextRange = ranges[i + 1];
    const nextFirst = nextRange
      ? [...lineText(stream, breaks, nextRange[0], nextRange[1]).at.keys()][0]
      : undefined;
    const lastCue = cueAt(stream, last);
    const startMs = Math.max(previousEnd, timeAt(stream, cues, first));
    let endMs =
      nextFirst !== undefined && cueAt(stream, nextFirst) === lastCue
        ? timeAt(stream, cues, nextFirst)
        : (cues[lastCue]?.endMs ?? startMs);
    if (endMs - startMs < MIN_LINE_MS) endMs = startMs + MIN_LINE_MS;
    previousEnd = endMs;

    const cue: ProcessedCue = { startMs, endMs, text };
    const words = wordBreaks(text, at, breaks.words);
    if (words) cue.breaks = words;
    const hints: number[] = [];
    for (let k = cueAt(stream, first); k <= lastCue; k++) {
      for (const hint of cues[k]?.hints ?? []) {
        const index = at.get((stream.cueStarts[k] ?? 0) + hint);
        if (index !== undefined && index > 0 && text[index - 1] !== ' ') hints.push(index);
      }
    }
    if (hints.length > 0) cue.hints = hints;
    thai.push(cue);
    const en = english[i]?.join(' ');
    if (en) out.push({ startMs, endMs, text: en });
  });
  return { thai, english: out };
}

/**
 * The formatted chunks of a track, end to end. A line stretched to the shortest duration at the
 * end of a chunk ends where the next chunk begins.
 */
export function joinChunks(chunks: readonly FormattedChunk[]): FormattedChunk {
  const thai: ProcessedCue[] = [];
  const english: ProcessedCue[] = [];
  for (const chunk of chunks) {
    const start = chunk.thai[0]?.startMs;
    const last = thai.at(-1);
    if (last && start !== undefined && last.endMs > start) {
      const lastEnglish = english.at(-1);
      const endMs = Math.max(last.startMs + 1, start);
      if (lastEnglish?.startMs === last.startMs) lastEnglish.endMs = endMs;
      last.endMs = endMs;
    }
    thai.push(...chunk.thai.map((cue) => ({ ...cue })));
    english.push(...chunk.english.map((cue) => ({ ...cue })));
  }
  return { thai, english };
}

/** Whether a track can be formatted: a Thai track from YouTube, not a translation or a formatting. */
export function isFormattable(
  track: Pick<ProcessedTrack, 'languageCode' | 'translatedFrom' | 'formattedFrom'>,
): boolean {
  return isThaiLanguage(track.languageCode) && !track.translatedFrom && !track.formattedFrom;
}
