import { describe, expect, it } from 'vitest';
import { FORMAT_CAPTIONS } from '@/src/ai/prompts/format-captions';
import {
  CHUNK_MAX_CHARS,
  LINE_MAX_GRAPHEMES,
  alignAnswer,
  applyAnswer,
  formattedEnglishKey,
  formattedKey,
  joinChunks,
  matchChars,
  planChunks,
  type FormattedChunk,
} from '@/src/captions/format';
import type { ProcessedCue } from '@/src/captions/types';
import { fakeFormatAnswer } from '../helpers/fake-openai';

const graphemes = new Intl.Segmenter('th', { granularity: 'grapheme' });
const graphemeCount = (text: string) => [...graphemes.segment(text)].length;

function formatted(cues: ProcessedCue[], lines: { th: string; en: string }[]): FormattedChunk {
  const result = applyAnswer(cues, lines);
  if (typeof result === 'string') throw new Error(result);
  return result;
}

/** Auto-generated cues: a sentence cut in the middle, every word timed. */
const SPLIT_SENTENCE: ProcessedCue[] = [
  {
    startMs: 1000,
    endMs: 3000,
    // สวัสดี|ครับ|วันนี้|ผม|จะ
    text: 'สวัสดีครับวันนี้ผมจะ',
    times: [
      [0, 1000],
      [6, 1400],
      [10, 1700],
      [16, 2200],
      [18, 2600],
    ],
  },
  {
    startMs: 3000,
    endMs: 5000,
    // พา|ไป|ตลาด|น้ำ|ครับ
    text: 'พาไปตลาดน้ำครับ',
    times: [
      [0, 3000],
      [2, 3300],
      [4, 3500],
      [8, 3900],
      [11, 4500],
    ],
  },
];

describe('applyAnswer', () => {
  it('rejoins a sentence split between subtitles and times the lines by their words', () => {
    const result = formatted(SPLIT_SENTENCE, [
      { th: 'สวัสดี|ครับ', en: 'Hello.' },
      {
        th: 'วันนี้|ผม|จะ|พา|ไป|ตลาด|น้ำ|ครับ',
        en: 'Today I will take you to the floating market.',
      },
    ]);
    expect(result.thai).toEqual([
      // Ends when วันนี้ is spoken, the next line's first word in the same subtitle.
      { startMs: 1000, endMs: 1700, text: 'สวัสดีครับ', breaks: [6] },
      {
        startMs: 1700,
        endMs: 5000,
        text: 'วันนี้ผมจะพาไปตลาดน้ำครับ',
        breaks: [6, 8, 10, 12, 14, 18, 21],
      },
    ]);
    expect(result.english).toEqual([
      { startMs: 1000, endMs: 1700, text: 'Hello.' },
      { startMs: 1700, endMs: 5000, text: 'Today I will take you to the floating market.' },
    ]);
  });

  it('keeps the words of the subtitles when the answer changed or added some', () => {
    const cues: ProcessedCue[] = [{ startMs: 0, endMs: 2000, text: 'ผมชอบกินข้าวผัด' }];
    const result = formatted(cues, [{ th: 'ผม|ชอบ|กิน|ข้าวพัด|มาก', en: 'I like fried rice.' }]);
    expect(result.thai.map((cue) => cue.text)).toEqual(['ผมชอบกินข้าวผัด']);
    expect(result.thai[0]?.breaks).toEqual([2, 5, 8]);
  });

  it('refuses an answer that rewrote the text', () => {
    const cues: ProcessedCue[] = [{ startMs: 0, endMs: 2000, text: 'ผมชอบกินข้าวผัด' }];
    const lines = [{ th: 'ฉัน|ไม่|ชอบ|อะไร|เลย|สัก|อย่าง|จริง|ๆ', en: 'I like nothing.' }];
    expect(applyAnswer(cues, lines)).toBe('the text differs from the subtitles');
    expect(alignAnswer(cues, [])).toBe('no lines');
  });

  it('never keeps a line across a long silence', () => {
    const cues: ProcessedCue[] = [
      { startMs: 0, endMs: 1000, text: 'ไปกัน' },
      { startMs: 5000, endMs: 6000, text: 'เถอะครับ' },
    ];
    const result = formatted(cues, [{ th: 'ไป|กัน|เถอะ|ครับ', en: "Let's go." }]);
    expect(result.thai.map(({ startMs, endMs, text }) => [startMs, endMs, text])).toEqual([
      [0, 1000, 'ไปกัน'],
      [5000, 6000, 'เถอะครับ'],
    ]);
    // A line cut out of an AI line repeats its translation.
    expect(result.english.map((cue) => cue.text)).toEqual(["Let's go.", "Let's go."]);
  });

  it('cuts a line that is too long at the space nearest its middle', () => {
    const text = Array.from({ length: 10 }, () => 'สวัสดีครับ').join(' ');
    expect(graphemeCount(text)).toBeGreaterThan(LINE_MAX_GRAPHEMES);
    const cues: ProcessedCue[] = [{ startMs: 0, endMs: 10_000, text }];
    const th = Array.from({ length: 10 }, () => 'สวัสดี|ครับ').join(' ');
    const result = formatted(cues, [{ th, en: 'Hello ×10' }]);
    expect(result.thai).toHaveLength(2);
    for (const cue of result.thai)
      expect(graphemeCount(cue.text)).toBeLessThanOrEqual(LINE_MAX_GRAPHEMES);
    expect(result.thai.map((cue) => cue.text).join(' ')).toBe(text);
    expect(result.thai[0]?.endMs).toBe(result.thai[1]?.startMs);
  });

  it('joins Thai subtitles without a space and other text with one', () => {
    const thai = formatted(
      [
        { startMs: 0, endMs: 1000, text: 'ผมชอบ' },
        { startMs: 1000, endMs: 2000, text: 'ดูหนัง' },
      ],
      [{ th: 'ผม|ชอบ|ดู|หนัง', en: 'I like movies.' }],
    );
    expect(thai.thai[0]?.text).toBe('ผมชอบดูหนัง');
    const latin = formatted(
      [
        { startMs: 0, endMs: 1000, text: 'ชอบ YouTube' },
        { startMs: 1000, endMs: 2000, text: 'Shorts มาก' },
      ],
      [{ th: 'ชอบ YouTube Shorts มาก', en: 'Likes YouTube Shorts a lot.' }],
    );
    expect(latin.thai[0]?.text).toBe('ชอบ YouTube Shorts มาก');
  });

  it('adds the spaces the answer puts between phrases', () => {
    const result = formatted(
      [{ startMs: 0, endMs: 2000, text: 'สวัสดีครับวันนี้อากาศดี' }],
      [{ th: 'สวัสดี|ครับ วันนี้|อากาศ|ดี', en: 'Hello, nice weather today.' }],
    );
    expect(result.thai[0]).toMatchObject({ text: 'สวัสดีครับ วันนี้อากาศดี', breaks: [6, 17, 22] });
  });

  it('moves zero-width hints with their text', () => {
    const result = formatted(
      [
        { startMs: 0, endMs: 1000, text: 'ครับ' },
        { startMs: 1000, endMs: 2000, text: 'กินข้าว', hints: [3] },
      ],
      [{ th: 'ครับ|กิน|ข้าว', en: 'Yes, eat.' }],
    );
    expect(result.thai[0]).toMatchObject({ text: 'ครับกินข้าว', hints: [7], breaks: [4, 7] });
  });

  it('leaves a line to the tokenizer when its "words" are too long to be words', () => {
    const text = 'สวัสดีครับวันนี้ผมจะพาไปตลาดน้ำครับ';
    const result = formatted([{ startMs: 0, endMs: 3000, text }], [{ th: text, en: 'Hi.' }]);
    expect(result.thai[0]?.text).toBe(text);
    expect(result.thai[0]?.breaks).toBeUndefined();
  });

  it('interpolates within a subtitle without word timings', () => {
    const result = formatted(
      [{ startMs: 0, endMs: 2000, text: 'ไปไหนมา ไปตลาด' }],
      [
        { th: 'ไป|ไหน|มา', en: 'Where have you been?' },
        { th: 'ไป|ตลาด', en: 'To the market.' },
      ],
    );
    // ไปตลาด starts at character 8 of 14.
    expect(result.thai.map(({ startMs, endMs }) => [startMs, endMs])).toEqual([
      [0, 1143],
      [1143, 2000],
    ]);
  });

  it('works with the answers of the fake OpenAI', () => {
    const answer = fakeFormatAnswer(
      FORMAT_CAPTIONS.input({ videoTitle: 'Test', cues: SPLIT_SENTENCE }),
    );
    const result = formatted(SPLIT_SENTENCE, answer.lines);
    expect(result.thai.map((cue) => cue.text)).toEqual(['สวัสดีครับ', 'วันนี้ผมจะพาไปตลาดน้ำครับ']);
  });
});

describe('joinChunks', () => {
  it('ends a line where the next chunk begins', () => {
    const a: FormattedChunk = {
      thai: [{ startMs: 0, endMs: 5000, text: 'ก' }],
      english: [{ startMs: 0, endMs: 5000, text: 'a' }],
    };
    const b: FormattedChunk = {
      thai: [{ startMs: 4800, endMs: 6000, text: 'ข' }],
      english: [{ startMs: 4800, endMs: 6000, text: 'b' }],
    };
    const joined = joinChunks([a, b]);
    expect(joined.thai.map((cue) => [cue.startMs, cue.endMs])).toEqual([
      [0, 4800],
      [4800, 6000],
    ]);
    expect(joined.english[0]?.endMs).toBe(4800);
    expect(a.thai[0]?.endMs).toBe(5000);
  });
});

describe('planChunks', () => {
  it('cuts at the longest pause and covers every cue once', () => {
    const cues = Array.from({ length: 40 }, (_, i) => ({
      text: 'ก'.repeat(100),
      startMs: i * 1000 + (i >= 10 ? 2000 : 0),
      endMs: i * 1000 + 900 + (i >= 10 ? 2000 : 0),
    }));
    const chunks = planChunks(cues);
    expect(chunks[0]).toEqual({ start: 0, end: 10 });
    let next = 0;
    for (const chunk of chunks) {
      expect(chunk.start).toBe(next);
      const chars = cues.slice(chunk.start, chunk.end).reduce((sum, c) => sum + c.text.length, 0);
      expect(chars).toBeLessThanOrEqual(CHUNK_MAX_CHARS);
      next = chunk.end;
    }
    expect(next).toBe(cues.length);
  });

  it('keeps a short track in one chunk', () => {
    expect(planChunks(SPLIT_SENTENCE)).toEqual([{ start: 0, end: 2 }]);
    expect(planChunks([])).toEqual([]);
  });
});

describe('matchChars', () => {
  it('matches characters around small edits and gives up on large ones', () => {
    expect([...(matchChars('abcd', 'abxd', 4) ?? [])]).toEqual([0, 1, -1, 3]);
    expect([...(matchChars('abcd', 'abcd', 0) ?? [])]).toEqual([0, 1, 2, 3]);
    expect([...(matchChars('', 'ab', 2) ?? [])]).toEqual([]);
    expect(matchChars('abcdef', 'uvwxyz', 4)).toBeNull();
  });
});

describe('formatCaptions prompt', () => {
  it('sends the title, the subtitles and the pauses between them', () => {
    const input = FORMAT_CAPTIONS.input({
      videoTitle: 'Market',
      cues: [
        { text: 'สวัสดีครับ', startMs: 0, endMs: 1000 },
        { text: 'วันนี้', startMs: 1200, endMs: 2000 },
        { text: 'ไปตลาด', startMs: 3500, endMs: 4000 },
      ],
    });
    expect(input).toBe(
      'Video title: Market\n\nSubtitles:\nสวัสดีครับ\nวันนี้\n# pause 1.5 s\nไปตลาด',
    );
  });

  it('flags an answer that changed the text, and streams only finished lines', () => {
    const params = { videoTitle: '', cues: SPLIT_SENTENCE };
    expect(
      FORMAT_CAPTIONS.check?.(params, fakeFormatAnswer(FORMAT_CAPTIONS.input(params))),
    ).toEqual([]);
    expect(FORMAT_CAPTIONS.check?.(params, { lines: [{ th: 'อะไร|ก็|ไม่|รู้', en: '' }] })).toEqual(
      ['the text differs from the subtitles'],
    );
    expect(
      FORMAT_CAPTIONS.partial({ lines: [{ th: 'สวัสดี|ครับ', en: 'Hi' }, { th: 'วัน' }] }),
    ).toEqual({ lines: [{ th: 'สวัสดี|ครับ', en: 'Hi' }] });
  });
});

describe('formatted track keys', () => {
  it('extend the source key', () => {
    expect(formattedKey('a.th')).toBe('a.th~ai');
    expect(formattedEnglishKey('a.th')).toBe('a.th~ai>en');
  });
});
