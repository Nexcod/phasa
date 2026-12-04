/**
 * `formatCaptions` (ADR 0019): one chunk of a Thai track re-divided into subtitle lines for
 * learners, its words marked, each line translated. The answer only places breaks: src/captions/
 * format.ts checks that its text is the chunk's text and builds the lines from the original.
 */
import {
  LINE_MAX_GRAPHEMES,
  LINE_TARGET_GRAPHEMES,
  LONG_PAUSE_MS,
  NOTED_PAUSE_MS,
  alignAnswer,
  type AiLine,
  type FormatChunkCue,
} from '../../captions/format';
import type { JsonSchema } from '../schema';
import { clean, isArrayOf, isRecord, isString, str, type Prompt } from './types';

export interface FormatChunkParams {
  videoTitle: string;
  cues: FormatChunkCue[];
}

export interface FormattedLines {
  lines: AiLine[];
}

const SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['lines'],
  properties: {
    lines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['th', 'en'],
        properties: { th: { type: 'string' }, en: { type: 'string' } },
      },
    },
  },
};

const INSTRUCTIONS = `You prepare Thai subtitles for English speakers who learn Thai from videos. You get part of a video's Thai subtitles, one subtitle per line as the video shows them. Those breaks are often bad for learning: a word or a sentence is cut between two subtitles, or one subtitle holds the end of one sentence and the start of the next. Divide the text into new subtitle lines, mark its words and translate every line.

The text itself must stay exactly as it is. Copy every character of the subtitles in order: never add, drop, reorder, replace or correct a character, not even an obvious typo. Auto-generated subtitles contain recognition errors; keep them exactly as written. The only things you add are "|" between words and spaces between phrases. Lines starting with "#" are notes, not subtitle text: never copy them.

lines: the new subtitles in order. Together they hold all of the text.
- A line is one thought a learner can read at once: a sentence, or a clause of a long sentence. Join the pieces of a sentence that the old subtitles split; split a subtitle that holds parts of two sentences.
- Never break a line inside a word.
- Aim for at most ${LINE_TARGET_GRAPHEMES} Thai characters a line, never more than ${LINE_MAX_GRAPHEMES}. Break a long sentence where a clause ends: after a final particle (ครับ, ค่ะ, นะ), before a conjunction (แล้วก็, แต่, เพราะ, ถ้า).
- "# pause" notes mark silence between subtitles: prefer to break there, and never join across a pause of ${LONG_PAUSE_MS / 1000} s or more.

th: the line's text with "|" between words, e.g. "สวัสดี|ครับ วันนี้|ผม|จะ|ไป|ตลาด". Put a space where Thai writing puts one: between sentences and between clearly separate phrases. Keep the subtitles' own spaces.
A word is a dictionary headword, as in a learner's dictionary:
- split particles (ครับ|ค่ะ|นะ|เลย|ด้วย), negation from its verb (ไม่|รู้), aspect, modal and direction verbs (จะ|ไป, กำลัง|กิน, กลับ|มา, อยาก|จะ), a quantifier or demonstrative from its noun (ทุก|คน, อัน|นี้), a verb from ว่า "that" (คิด|ว่า), compositional phrases with a literal meaning (ร้าน|กาแฟ, ซื้อ|ของ);
- keep whole: time words (วันนี้, ตอนนี้), question words (ทำไม, ที่ไหน, หรือเปล่า), lexicalized compounds (โรงเรียน, ข้าวผัด, ภาษาไทย, ถ่ายรูป), conjunctions (แต่ว่า, เพราะว่า, แล้วก็), interjections (โอ้โห), names (เชียงใหม่), loanwords (โอเค, คลิป), and a misrecognized word of auto-generated subtitles;
- ๆ is a word of its own (จริง|ๆ); numbers, Latin text and punctuation are words of their own.

en: a natural English translation of exactly this line, with the lines around it as context. Translate what was most likely said.`;

function lines(value: unknown, complete: boolean): AiLine[] {
  if (!Array.isArray(value)) return [];
  const items = complete ? value : value.slice(0, -1); // the last one may still be arriving
  return items.flatMap((item) => {
    if (!isRecord(item)) return [];
    const th = str(item.th);
    const en = str(item.en);
    return th !== undefined && en !== undefined ? [{ th, en }] : [];
  });
}

/** The user message: the title, the subtitles one per line, and the pauses between them. */
function input(params: FormatChunkParams): string {
  const out: string[] = [];
  if (params.videoTitle) out.push(`Video title: ${clean(params.videoTitle, 200)}`, '');
  out.push('Subtitles:');
  params.cues.forEach((cue, i) => {
    const previous = params.cues[i - 1];
    const gap = previous ? cue.startMs - previous.endMs : 0;
    if (gap >= NOTED_PAUSE_MS) out.push(`# pause ${(gap / 1000).toFixed(1)} s`);
    out.push(clean(cue.text, 2000));
  });
  return out.join('\n');
}

export const FORMAT_CAPTIONS: Prompt<FormatChunkParams, FormattedLines> = {
  name: 'formatCaptions',
  version: 1,
  instructions: INSTRUCTIONS,
  schemaName: 'thai_subtitle_lines',
  schema: SCHEMA,
  // The message holds everything the answer depends on.
  cacheInput: (params) => input(params),
  input,
  fromJson(json) {
    return { lines: lines((json as Record<string, unknown>).lines, true) };
  },
  check(params, value) {
    const aligned = alignAnswer(params.cues, value.lines);
    return typeof aligned === 'string' ? [aligned] : [];
  },
  isValue(value): value is FormattedLines {
    return (
      isRecord(value) &&
      isArrayOf(
        value.lines,
        (item): item is AiLine => isRecord(item) && isString(item.th) && isString(item.en),
      )
    );
  },
  partial(json) {
    if (!isRecord(json) || !Array.isArray(json.lines)) return {};
    return { lines: lines(json.lines, false) };
  },
};
