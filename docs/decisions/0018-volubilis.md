# 0018. Volubilis as a second dictionary

- Status: Accepted
- Date: 2026-12-02
- Evidence: docs/spikes.md §4; `npm run data:dict`, `npm run seg:eval` output below;
  `tests/unit/volubilis.test.ts`

## Context

ADR 0004 picked Volubilis (Francis Bastien, "Belisan") as the supplementary dictionary, pending its
license; ADR 0010 deferred it until after the plan's phases with five steps: license, format,
gain, convention, attribution. Wiktionary covers 4 088 of the 5 000 most frequent TNC words, and
the tokenizer's remaining errors on the real cues are mostly coverage (`หลวงพี่`, `ภาษาอังกฤษ`,
loanwords such as `สตูดิโอ`).

**License.** The release on SourceForge (project `belisan`) is a set of bare spreadsheets: no
license file inside, no license field on the project page. The author's own page,
https://belisan-volubilis.blogspot.com/, says under "CREATIVE COMMONS LICENSE": "VOLUBILIS
MULTILINGUAL THAI DICT. & DATABASE by Belisan is licensed under CC BY-SA 4.0", linked to
creativecommons.org/licenses/by-sa/4.0 (read 2026-12-02; PyThaiNLP redistributes a Volubilis word
list under the same license). That is the author's statement for the database we use and the same
license as Wiktionary, so the shipped data stays CC BY-SA 4.0.

**Format.** `VOLUBILIS Database.xlsx`, v. 26.3 (Nov. 2026), 11 MB, one sheet: a title row, a
header row, then 115 467 rows, one per sense. Columns used: `THA` (headword; variants as `X ; Y` or
`X = Y`, notes in parentheses), `ENG` (glosses separated by `;`), `TYPE` (74 values: `n.`, `n. exp.`,
`v.`, `v. exp.`, `adj.`, `n. prop.`, `X` for unspecified, …), `USAGE` (`(inf.)`, `(obsol.)`,
`(reg., Isan)`, …), `CLASSIF` (`tūa (ตัว)`), `THAIPHON` (Volubilis's own phonetic reading with tone
signs, proper names capitalized). Not used: the `THAIROM`/`EASYTHAI` romanizations (not Paiboon),
French, `DOM`, `SYN`, `ETYMO`, `SYLLAB`. 104 003 distinct `THA` cells; 6 478 hold spaces and
7 759 something other than Thai letters (names, abbreviations, bound forms such as `อนุ-`,
patterns such as `ดีกว่า...`). 7 812 rows have no English.

## Decision

**Build.** `npm run data:dict` downloads the sheet into `data/raw/volubilis-database.xlsx` next to
the kaikki file and reads it with a small built-in .xlsx reader (scripts/lib/xlsx.ts, no new
dependency). src/dictionary/volubilis.ts turns rows into entries: every variant of a `THA` cell
that is a valid headword (the same `headwordKey` as Wiktionary's), one sense per row with English,
part of speech, usage tags and classifiers mapped to ours, ≤ 10 senses, glosses ≤ 240 characters,
`source: ['volubilis']`.

**Only where Wiktionary has no entry.** Where both have a headword, Wiktionary's entry stays as it
is: it has the pronunciation, syllables and tones; Volubilis has no Paiboon. Volubilis adds
81 601 headwords.

**Expressions are lookup-only.** Volubilis lists many set phrases and whole clauses
(`อากาศร้อนมาก`, `กินข้าวหรือยัง`, `ก็คือ`); as tokenizer units they merged across the convention's
boundaries (F1 0.924 with all of them). A Volubilis headword is a tokenizer unit only if a row gives
it a noun type (`n.`, `n. prop.`), or a single-word type (not `exp.`, `xp`, `loc.` or unspecified)
and it is in the TNC frequency list. The rest, 57 591, are marked `lookupOnly`: they are in the
`dict` table for lookups (a selected phrase, an ICU token) but not in the lexicon snapshot
(src/dictionary/lexicon.ts). Rules tried on the real cues:

| Volubilis headwords as tokenizer units               | Units added | F1 real cues |
| ---------------------------------------------------- | ----------: | -----------: |
| none (Wiktionary only)                               |           0 |        0.963 |
| all                                                  |      81 601 |        0.924 |
| in the frequency list                                |       9 311 |        0.959 |
| single-word type and in the frequency list           |       8 321 |        0.962 |
| **nouns, or single-word type in the frequency list** |  **24 010** |    **0.967** |

**Convention.** The convention's rules (src/thai/convention.ts) check with Paiboon that a split
doesn't cut inside a syllable. For Volubilis headwords the whole and its parts are compared by the
spelling rules instead (src/thai/romanize.ts), and only for headwords that have a `THAIPHON`
reading, aren't nouns and aren't capitalized names: the spelling rules took Pali spellings such as
`กิจจะ`, `สัจจะ` for `X|จะ` and `มาเลย์` for `มา|X`. The nine splits that remain, all reviewed:
`ดี|แล้ว`, `ถือ|ว่า`, `นับ|ว่า`, `ทุก|หน`, `ทุก|เมื่อ`, `ทุก|แห่ง`, `ทุก|หัวระแหง`, `เหล่า|นั้น`,
`ไม่|ชอบมาพากล`. Parts must be tokenizer units, so lookup-only headwords are never parts.

**Offline rebuilds.** kaikki.org can't always be reached (this build ran where it was blocked).
`--wiktionary-from <dict.json>` takes the Wiktionary entries of an earlier build, without ranks and
parts, with that build's source record; rebuilding the committed file with `--no-volubilis` gives
the old version `42b77dc51d65c8b2` again, and rebuilding the new file from itself is stable.

**Attribution.** data/build/ATTRIBUTION.md (shipped as `data/ATTRIBUTION.md`), the options page's
About text and the store listing credit Volubilis.

## Results

Build of 2026-12-02 (Wiktionary entries from build `42b77dc51d65c8b2`):

|                                       | Before (ADR 0010) |                       After |
| ------------------------------------- | ----------------: | --------------------------: |
| headwords                             |            17 367 | 98 968 (57 591 lookup-only) |
| tokenizer units                       |            17 367 |                      41 377 |
| 5 000 most frequent TNC words covered |             4 088 |                       4 781 |
| headwords with a frequency rank       |            10 108 |                      19 419 |
| compositional                         |                51 |                          60 |
| `dict.json`                           |  6.6 MB / 1.28 gz |           17.2 MB / 3.11 gz |
| extension zip                         |                 — |                      3.5 MB |

`npm run seg:eval`, Node 22 / ICU 78.3, dictionary `93b7905319d9e098`:

| Rows      |   n |     P |     R |        F1 |        exact |
| --------- | --: | ----: | ----: | --------: | -----------: |
| all       | 299 | 96.8% | 97.1% | **0.969** | 67.6% (63.5) |
| real cues | 249 | 96.6% | 96.9% | **0.967** | 66.3% (61.0) |

Compared line by line with the Wiktionary-only build, 38 gold lines got closer and 24 further.
Fixed: `ภาษาไทย` / `ภาษาอังกฤษ` (19 lines), `หลวงพี่` (13), names (`ปทุมวัน`, `บางแค`, `ลีโอ`),
loanwords (`สตูดิโอ`, `แพลน`, `โพล`), `นาฏศิลป์`, `ใกล้ชิด`, `โบยบิน`. New errors: Volubilis nouns that the
gold set splits (`คนเรา`, `ตัวเรา`, `ตอนแรก`, `ตอนกลางคืน`, `ความเชี่ยวชาญ`, `การซื้อ`,
`สนามบินสุวรรณภูมิ`, `จังหวัดสุพรรณบุรี`), `นี่แหละ`, and ranked verbs that cut across a line's words
(`ตกใน`, `หาความ`, `อดใจ`, `ลองดู`, `ปฏิบัติธรรม`).

## Consequences

- Every installed copy reloads the dictionary once (new version). Writing ~99 k rows into `dict`
  took 5 s in one transaction in headless Chromium and held the worker's thread, which stalled
  captions and restores in the e2e suite. The store (src/dictionary/store.ts) now returns the
  lexicon right after parsing (~0.3 s), answers lookups from memory while it writes in
  transactions of 500 rows with a pause between them, and stores the version only once all rows
  are in, so a write cut short is redone on the next start.
- A lookup-only headword is not in the snapshot, so its lookup also shows its parts.
- Volubilis entries have no dictionary pronunciation: the popup falls back to the parts' entries
  or the spelling rules, labelled "approximate". `THAIPHON` has tones and syllables and could give
  them later.
- The gold set and the type rules were tuned together on 249 cues; the native-speaker review of the
  gold set (README, "After phase 7") should re-check both.
- Updating Volubilis: `npm run data:dict -- --refresh` (or delete the cached sheet); it releases
  about twice a year.
