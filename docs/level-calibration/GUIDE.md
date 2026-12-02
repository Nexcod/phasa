# Level calibration — rating videos by hand

The badge under a video's title shows an estimated level, A1–C2 (ADR 0011, capped by the delivery
in ADR 0013). Its anchors and weights are a first guess. This guide is how to rate 30–50 Thai
YouTube videos by hand so that `npm run levels:calibrate` can check the guess and fit better
numbers (plan §7.3).

**Time:** about 5–10 minutes a video, 4–6 hours for 40. It works in short sessions: every rated
row counts, and the script says where more are needed.

## Setup

Start a development build with the level hidden:

```sh
WXT_BLIND_LEVEL=1 npm run dev
```

The badge and its details then show no level, so you rate without seeing the guess. Everything
else stays: the share of known words, the measures, and the side panel's **Copy calibration row**
(development builds only).

Edit `tests/fixtures/levels.csv` in a text editor (VS Code or similar), not in Excel or Google
Sheets: the file must stay comma-separated with its header line as it is.

## What a level means here

Rate **the language of the video**, not the topic and not how well _you_ follow it: the lowest
level at which a learner, with Thai subtitles on, could follow the gist and most of the details
after one or two viewings.

| Level  | Who could follow it                    | What the video sounds like                                                                                                                                                          |
| ------ | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A1** | Someone who has just learned to read   | Single words and set phrases, slow and repeated, often with pictures: word lists, lessons for foreigners, children's songs.                                                         |
| **A2** | A learner after a few months           | Short simple sentences about everyday things, slower than natural speech, clear speaker: lessons and podcasts for learners, cartoons for small children.                            |
| **B1** | Can get by in everyday Thai            | Natural but unhurried talk on familiar topics, mostly common words, one or two clear speakers: cooking, simple vlogs, "a day in my life".                                           |
| **B2** | Comfortable in most conversations      | Natural speed, some topic vocabulary, light slang, several speakers taking turns: travel and lifestyle vlogs, product reviews, casual interviews.                                   |
| **C1** | Follows Thai media without much effort | Fast or dense: news, documentaries, talks with formal or technical vocabulary, interviews with overlapping speech.                                                                  |
| **C2** | Near-native                            | Very fast, idiomatic or specialised: talk shows with banter and wordplay, comedy, heated debate, political or legal language, regional speech, period drama (ราชาศัพท์, old forms). |

If you hesitate between two levels, pick the one where most of the video sits and add `unsure` to
the note. Don't rate a video you've only skimmed in one place: speech often speeds up after the
intro.

## Which videos

Aim for **about 40**, spread over the levels — the fit learns nothing about a level it hasn't
seen. A target to work toward (tick as you go):

| Level | Videos | Ideas (Thai subtitles, manual or auto-generated)                                                 |
| ----- | -----: | ------------------------------------------------------------------------------------------------ |
| A1    |    6–7 | lessons for foreigners (`เรียนภาษาไทย`), word lists with pictures, children's songs (`เพลงเด็ก`) |
| A2    |    6–7 | slow podcasts or lessons for learners, cartoons for small children, simple stories               |
| B1    |    7–8 | cooking, "a day in my life", calm one-person vlogs                                               |
| B2    |    7–8 | travel and lifestyle vlogs, reviews, relaxed interviews                                          |
| C1    |    6–7 | news, documentaries, talks and lectures                                                          |
| C2    |    4–6 | talk shows, comedy, debates, period or legal drama                                               |

Also:

- **Mix caption types.** Both manual and auto-generated Thai captions, at most levels. Auto
  captions change the measures (cue timing, cut words, ADR 0012), and the script reports how each
  kind does.
- **Include the edge cases of ADR 0013:** a slow word list with rare nouns (animals, fruit), a
  children's song, and an auto-captioned video with long pauses. These are where the delivery cap
  matters.
- **At most 2–3 videos per channel**, so one channel's style doesn't become "the B1 sound".
- The video needs **at least 30 counted Thai words** to get a level at all; a row below that is a
  miss for the unit test. Choose videos of a few minutes or more.

## For each video

1. Open the video in the development build. Make sure the Thai track loaded (subtitles show).
2. Watch enough to judge: the start, a part in the middle and a part near the end, 3–5 minutes in
   all. **Don't open the badge's details yet.**
3. Decide the level (table above) and write it down.
4. Open the side panel (toolbar button), expand the analysis card and click **Copy calibration
   row**.
5. Paste the row as a new line at the end of `tests/fixtures/levels.csv`. It looks like this, with
   the level and the note empty:

   ```csv
   dQw4w9WgXcQ,Some title,,1834,0.2110,0.1203,0.0911,0.0544,5.81,9.42,
   ```

6. Type the level into the empty third field and the note after the last comma:

   ```csv
   dQw4w9WgXcQ,Some title,B2,1834,0.2110,0.1203,0.0911,0.0544,5.81,9.42,vlog; auto
   ```

**Note tags**, separated by `;` (never a comma): the genre first (`lesson`, `kids`, `song`,
`vlog`, `cooking`, `review`, `interview`, `news`, `documentary`, `talk`, `talk show`, `drama`,
`comedy`…), then `manual` or `auto` for the captions, then anything worth flagging: `unsure`,
`slow`, `fast`, `dialect`, `many speakers`, `music`. The script groups its errors by these tags,
so keep the spelling consistent.

A second rater helps: if a Thai teacher or native speaker can rate 10–15 of the same videos, add
their level after yours in the note (`…; second rater B1`). Where you two disagree by more than
one level, the video is ambiguous; consider dropping it.

## Checking the estimate

```sh
npm run levels:calibrate
```

It reads `tests/fixtures/levels.csv` and prints:

- **Coverage:** videos per level, with a warning for levels with fewer than 3, fewer than 30 rows
  in all, and videos too short for a level.
- **Shipped model:** how often the badge's level matches your rating exactly and within one level,
  its bias (positive: it rates videos too hard), a rated × estimated table, how many scores the
  delivery cap set, every video off by two levels or more, and the bias by note tag.
- **Features against the ratings:** for each measure, how strongly it rises with your rating
  (Spearman ρ) and its median at each level. A measure with ρ near 0 tells the estimate nothing.
- **Fitted model:** the same formula with its anchors, weights and cap fitted to your ratings,
  pulled toward the current numbers so 40 videos can't drag it far. Judge it by the
  **leave-one-out** line (each video estimated by a model fitted without it), not by the line on
  its own data. The script says whether the fit beats the shipped model and prints the constants.

`npm test` checks the shipped model too: once the file has rows, the estimate must be within one
level of the rating for at least 80 % of them.

## Adopting a fit

When the leave-one-out numbers beat the shipped model's:

1. Replace `LEVEL_ANCHORS` and `DELIVERY_CAP` in `src/analysis/levels.ts` with the printed
   constants.
2. Run `npm test`. The hand-written cases in `tests/unit/analysis.test.ts` ("levels") may need
   new expected levels; check that each change makes sense (the kids' word list should stay low).
3. Write an ADR with the before/after lines of the report and the number of videos per level.

If the fit doesn't help, the report shows where to look instead: a level with too few videos, a
tag with a strong bias (say, auto captions rated too high), or a measure that doesn't track the
ratings — which would call for a new feature, not new numbers.
