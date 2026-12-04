# 0019. AI-formatted subtitles: the AI places breaks, the text stays YouTube's

- Status: Proposed (waiting for the manual check with a real model, docs/manual-checklist.md)
- Date: 2026-12-04
- Evidence: `tests/unit/captions-format.test.ts`, `tests/unit/format-service.test.ts`,
  `tests/unit/content-format.test.ts`, the tokenizer's `breaks` tests, `tests/e2e/ai.spec.ts`
  ("formats the subtitles with AI"); `npm run seg:eval` unchanged at F1 0.969

## Context

YouTube cuts subtitles by time, not by meaning. In auto-generated tracks a cue often ends in the
middle of a word (`…ผมจะ` | `พาไป…`) or a sentence, so a learner jumps back and forth between
cues to read one thought, and the tokenizer sees half words at cue ends. Manual tracks are better
but still split sentences for the screen. Users asked for an AI switch in the side panel that
re-divides the subtitles for learning: words whole, one thought per line, no huge blocks, and the
result shown in place of YouTube's lines in the transcript and over the video. One requirement is
absolute: **no word may change**. A learner who sees a word the speaker never said learns a wrong
thing, and a language model rewrites text when asked to copy it.

Choices made with the user: the switch is per video (remembered for that video, off by default);
the AI also places word boundaries inside lines; the AI writes the English of each new line, and
YouTube's translation is not used while formatting is on (its lines no longer match).

## Decision

**The AI places breaks; every character comes from the original.** The `formatCaptions` prompt
gets the video title and one chunk of the Thai track, a cue per line (pauses of 0.7 s or more
noted as `# pause N s`),
and answers `{ lines: [{ th, en }] }`, `th` being the chunk's text with `|` between words and
spaces between phrases. src/captions/format.ts aligns the answer to the original, ignoring `|` and
whitespace, with a bounded Myers diff: at most max(8, 3 %) edits per chunk, else the answer is
refused (`Prompt.check`, so the AI service asks once more and never caches it; then
`bad-output`). From an accepted answer only the positions are kept: where lines start, word
boundaries and phrase spaces, mapped to the original's offsets. The lines are cut out of the
original text, so a character the AI added is never shown and one it dropped stays in its line.
Joining two cues adds no space between Thai and Thai and one space otherwise, as YouTube shows it.

**Lines.** Aim for 40 graphemes, never more than 70: a longer line is cut at the phrase space
nearest its middle, else at a word boundary. A silence of 3 s or more always starts a line, so a
line never stays on screen over a pause. A line cut out of an AI line repeats its English.

**Timing.** Auto-generated json3 and srv3 tracks time every word (`tOffsetMs`, `<s t>`); the
parser now keeps those times through non-speech stripping, normalization and cue joining
(`CaptionCue.times`, `PROCESSING_VERSION` 2). A line starts when its first word is spoken and ends
when the next line starts or its last cue ends; inside a cue without word times the time is
interpolated by characters. Lines are at least 300 ms.

**Words.** The AI's boundaries reach the tokenizer as `breaks`: the text between two boundaries
is one word even if the dictionary lacks it, and the dictionary's merges and re-cuts are skipped.
The user's merge rules and saved phrases still join across AI boundaries (not across zero-width
hints), and required splits still apply: the convention's compositional headwords (ADR 0005) and
the user's split rules. A line whose AI "word" is longer than 24 graphemes (the AI did not split
it) gets no `breaks` and the usual tokenizer. Without `breaks` nothing changes: `seg:eval` is the
same.

**Jobs.** The service worker cuts the track into chunks of about 1 200 characters (at most 1 600)
at the longest pause; more than 60 chunks is "too long" and asks nothing. Two chunks run at once,
leaving the AI service's third slot to the user's own questions. Each chunk's answer is cached like
every AI answer, so a retry asks only what failed. Progress counts the Thai characters streamed.
A tab may start three formattings that need the AI per 10 minutes. The tracks are stored as
caption rows `<key>~ai` (Thai, with `formattedFrom` and `formatVersion`) and `<key>~ai>en`; they
are never listed as YouTube's tracks and are evicted with their video. `videos.aiFormat` holds the
switch; it is backed up. An error turns it off again.

**Showing.** The content script asks `ai/format-captions` when the switch is on for the video and
puts the formatted tracks in place of YouTube's in the session the overlay, the transcript and the
word popup read; turning the switch off (`ai/unformat-captions`) shows YouTube's at once.
Analysis of a formatted track counts its own words but takes the level and the delivery features
(speech rate, line length) from the source track, so the level does not move when the switch
does.

## Consequences

- No word can appear that the subtitles do not have; the worst a bad answer can do is cut lines
  or words in the wrong place, and the user can fix a word boundary as before.
- The whole Thai track and the video title go to OpenAI when the user turns the switch on
  (PRIVACY.md says so). A 20-minute video is roughly a dozen requests against the plan's usage.
- The formatted subtitles appear when the whole video is done, after a minute or more for a long
  video; nothing is swapped in part-way.
- Words saved while formatting is on keep the formatted line and the AI's English as their
  context.
- `PROCESSING_VERSION` 2 refetches every cached track once, on its next open.
- Revisit if the manual check shows bad line timing or boundaries; the next step would be scoring
  the AI's boundaries against tests/fixtures/segmentation.tsv like the tokenizer's.
