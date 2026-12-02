# Data attribution

Data files in this directory are built by `scripts/build-dictionary.ts` and
`scripts/build-frequency.ts` (phase 3) and are licensed under the
[Creative Commons Attribution-ShareAlike 4.0 International License](https://creativecommons.org/licenses/by-sa/4.0/)
unless stated otherwise. The source code is licensed under AGPL-3.0-or-later (see `LICENSE`).

Sources (ADR 0004):

- **Wiktionary** — Thai entries of the English Wiktionary, © Wiktionary contributors,
  CC BY-SA 4.0 / GFDL. https://en.wiktionary.org/
  Extracted with wiktextract (Tatu Ylonen, "Wiktextract: Wiktionary as Machine-Readable Structured
  Data", LREC 2022) via https://kaikki.org/dictionary/Thai/
- **Volubilis** — VOLUBILIS Multilingual Thai Dict. & Database, © Francis Bastien ("Belisan"),
  CC BY-SA 4.0. https://belisan-volubilis.blogspot.com/ ·
  https://sourceforge.net/projects/belisan/ — English glosses, parts of speech, usage labels and
  classifiers for the headwords Wiktionary lacks (ADR 0018). Volubilis's own romanizations are not
  used.
- **Thai National Corpus / Thai Textbook Corpus word frequencies** — via PyThaiNLP, CC0-1.0.
  https://github.com/PyThaiNLP/pythainlp

Files:

- `dict.json`, `dict.meta.json` — Thai headwords with glosses, romanization and syllables derived
  from Wiktionary (CC BY-SA 4.0), more headwords with glosses from Volubilis (CC BY-SA 4.0; each
  entry's `source` says which), frequency ranks from the corpora above. Built by
  `npm run data:dict`; sources, retrieval dates and checksums are in `dict.meta.json`.
- `freq.json` — the 30 000 most frequent Thai words of the Thai National Corpus (CC0-1.0). Built by
  `npm run data:freq`. Shipped with the extension since phase 4 for the video analysis and the
  known-word onboarding (ADR 0011).

All three files ship in the extension package under `data/`, with this file as
`data/ATTRIBUTION.md` (ADR 0017).
