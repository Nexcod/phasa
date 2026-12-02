/**
 * Calibrates the level estimate (src/analysis/levels.ts) against the videos rated
 * by hand in tests/fixtures/levels.csv (docs/level-calibration/GUIDE.md).
 *
 *   npm run levels:calibrate                    # report on tests/fixtures/levels.csv
 *   npm run levels:calibrate -- <file.csv>      # another file
 *   npm run levels:calibrate -- --no-fit        # only how the shipped model does
 *
 * Reports how the shipped model does (exact, within one level, bias, confusion
 * matrix, the worst misses), how each feature tracks the ratings, then fits the
 * model's anchors, weights and delivery cap and reports the fit by leave-one-out
 * cross-validation. It prints the fitted constants; nothing is written. Adopt them
 * only if the cross-validated numbers beat the shipped model's.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCalibration, type CalibrationRow } from '../src/analysis/calibration';
import { MIN_TOKENS_FOR_LEVEL } from '../src/analysis/levels';
import { LEVELS } from '../src/analysis/types';
import {
  CALIBRATION_FEATURES,
  crossValidate,
  currentModel,
  evaluate,
  fitModel,
  levelIndex,
  median,
  modelSource,
  scorable,
  spearman,
  startingModel,
  type Evaluation,
} from './lib/level-fit';

const ROOT = join(import.meta.dirname, '..');
const DEFAULT_FILE = join(ROOT, 'tests/fixtures/levels.csv');
/** The unit test's bar (tests/unit/analysis.test.ts). */
const PASS_SHARE = 0.8;
/** Plan §7.3. */
const TARGET_ROWS = 30;
/** Fewer rated videos than this at a level and its numbers are anecdotes. */
const MIN_PER_LEVEL = 3;

const args = process.argv.slice(2);
const noFit = args.includes('--no-fit');
const file = args.find((arg) => !arg.startsWith('--')) ?? DEFAULT_FILE;

const pct = (part: number, whole: number) =>
  whole === 0 ? '—' : `${Math.round((part / whole) * 100)}%`;
const signed = (value: number) => `${value >= 0 ? '+' : ''}${value.toFixed(2)}`;
const pad = (value: string | number, width: number) => String(value).padStart(width);

function summaryLine(label: string, evaluation: Evaluation): string {
  const { total, exact, withinOne, meanAbsError, bias } = evaluation;
  return (
    `${label.padEnd(26)} exact ${pad(exact, 2)}/${total} (${pad(pct(exact, total), 4)})  ` +
    `within one ${pad(withinOne, 2)}/${total} (${pad(pct(withinOne, total), 4)})  ` +
    `mean error ${meanAbsError.toFixed(2)}  bias ${signed(bias)}`
  );
}

function confusionTable(evaluation: Evaluation): string {
  const header = `rated \\ estimated  ${LEVELS.map((level) => pad(level, 3)).join(' ')}`;
  const lines = LEVELS.map((level, i) => {
    const cells = (evaluation.confusion[i] ?? []).map((count, j) =>
      pad(count === 0 ? '·' : i === j ? `[${count}]` : count, 3),
    );
    return `${level.padEnd(19)}${cells.join(' ')}`;
  });
  return [header, ...lines].join('\n');
}

function coverage(rows: CalibrationRow[]): string[] {
  const lines: string[] = [];
  const counts = LEVELS.map((level) => rows.filter((row) => row.level === level).length);
  lines.push(`Rated: ${LEVELS.map((level, i) => `${level} ${counts[i]}`).join(' · ')}`);
  const thin = LEVELS.filter((_, i) => (counts[i] ?? 0) < MIN_PER_LEVEL && i < LEVELS.length - 1);
  if (rows.length < TARGET_ROWS) {
    lines.push(
      `! ${rows.length} videos; the plan asks for ${TARGET_ROWS}–50 before trusting a fit.`,
    );
  }
  if (thin.length) {
    lines.push(`! Fewer than ${MIN_PER_LEVEL} videos at ${thin.join(', ')}: add some there first.`);
  }
  const short = rows.filter((row) => row.features.tokens < MIN_TOKENS_FOR_LEVEL);
  if (short.length) {
    lines.push(
      `! ${short.length} video(s) under ${MIN_TOKENS_FOR_LEVEL} counted words get no level ` +
        `(a miss in the unit test): ${short.map((row) => row.videoId).join(', ')}`,
    );
  }
  return lines;
}

function featureTable(rows: CalibrationRow[]): string {
  const data = scorable(rows);
  const rated = data.map((row) => levelIndex(row.level));
  const present = LEVELS.filter((level) => data.some((row) => row.level === level));
  const header =
    `${'feature'.padEnd(14)} ${pad('ρ', 6)}   median by rated level: ` +
    present.map((level) => pad(level, 6)).join(' ');
  const lines = CALIBRATION_FEATURES.map((feature) => {
    const values = data.map((row) => row.features[feature]);
    const rho = spearman(values, rated);
    const digits = feature.startsWith('outside') ? 3 : 2;
    const medians = present.map((level) =>
      pad(
        median(
          data.filter((row) => row.level === level).map((row) => row.features[feature]),
        ).toFixed(digits),
        6,
      ),
    );
    return `${feature.padEnd(14)} ${pad(Number.isNaN(rho) ? '—' : rho.toFixed(2), 6)}   ${' '.repeat(23)}${medians.join(' ')}`;
  });
  return [header, ...lines].join('\n');
}

function misses(evaluation: Evaluation): string[] {
  return evaluation.rows
    .filter((result) => result.error === null || Math.abs(result.error) > 1)
    .sort((a, b) => Math.abs(b.error ?? 9) - Math.abs(a.error ?? 9))
    .map((result) => {
      const { row } = result;
      const estimate = result.estimate ?? 'none';
      const score =
        result.score === null
          ? ''
          : ` (score ${result.score.toFixed(2)}${result.capped ? ', capped' : ''})`;
      const note = row.note ? ` — ${row.note}` : '';
      return `  ${row.videoId}  rated ${row.level}, estimated ${estimate}${score}  ${row.title}${note}`;
    });
}

/** Mean signed error by note tag (`;`-separated in the note column), tags on 2+ videos. */
function byTag(evaluation: Evaluation): string[] {
  const groups = new Map<string, number[]>();
  for (const result of evaluation.rows) {
    if (result.error === null) continue;
    for (const tag of result.row.note.split(';')) {
      const key = tag.trim().toLowerCase();
      if (!key) continue;
      groups.set(key, [...(groups.get(key) ?? []), result.error]);
    }
  }
  return [...groups]
    .filter(([, errors]) => errors.length >= 2)
    .sort((a, b) => b[1].length - a[1].length)
    .map(([tag, errors]) => {
      const bias = errors.reduce((sum, error) => sum + error, 0) / errors.length;
      const off = errors.filter((error) => Math.abs(error) > 1).length;
      return `  ${tag.padEnd(20)} ${pad(errors.length, 3)} videos  bias ${signed(bias)}  off by 2+: ${off}`;
    });
}

function main(): void {
  const rows = parseCalibration(readFileSync(file, 'utf8'));
  console.log(`Level calibration — ${file}\n`);
  if (rows.length === 0) {
    console.log('No rated videos yet. See docs/level-calibration/GUIDE.md.');
    return;
  }
  for (const line of coverage(rows)) console.log(line);

  const current = evaluate(rows, currentModel());
  console.log('\n## Shipped model (src/analysis/levels.ts)\n');
  console.log(summaryLine('In use now', current));
  const passes = current.withinOne / current.total >= PASS_SHARE;
  console.log(
    `Unit test (within one level for ${PASS_SHARE * 100}%): ${passes ? 'passes' : 'FAILS'}`,
  );
  console.log(`\n${confusionTable(current)}`);
  const capped = current.rows.filter((result) => result.capped).length;
  console.log(`\nThe delivery cap (ADR 0013) set the score of ${capped} video(s).`);
  const missLines = misses(current);
  if (missLines.length) console.log(`\nOff by two levels or more:\n${missLines.join('\n')}`);
  const tagLines = byTag(current);
  if (tagLines.length)
    console.log(`\nBy note tag (bias > 0: estimate too high):\n${tagLines.join('\n')}`);

  console.log('\n## Features against the ratings\n');
  console.log('ρ: Spearman correlation with the rated level; each should be clearly positive.\n');
  console.log(featureTable(rows));

  if (noFit) return;
  if (scorable(rows).length < 10) {
    console.log('\nFit skipped: fewer than 10 videos with a level.');
    return;
  }
  const fitted = fitModel(rows);
  const inSample = evaluate(rows, fitted);
  const held = crossValidate(rows);
  console.log('\n## Fitted model\n');
  console.log('Same form, numbers fitted to the ratings, pulled toward the shipped ones.\n');
  console.log(summaryLine('Shipped', current));
  console.log(summaryLine('Fitted, on its own data', inSample));
  console.log(summaryLine('Fitted, leave-one-out', held));
  console.log(`\n${confusionTable(held)}`);

  const better =
    held.withinOne >= current.withinOne && held.meanAbsError <= current.meanAbsError - 0.05;
  console.log(
    better
      ? '\nThe fit beats the shipped model on held-out videos. To adopt it, put these in ' +
          'src/analysis/levels.ts, run `npm test`, and note the numbers above in an ADR:\n'
      : '\nThe fit does not beat the shipped model on held-out videos: keep the shipped numbers, ' +
          'or rate more videos (above all at the levels flagged above). For reference:\n',
  );
  console.log(modelSource(fitted));
  const startCap = startingModel().cap;
  if (Math.abs(fitted.cap - startCap) > 0.25) {
    console.log(`\nThe delivery cap moved from ${startCap} to ${fitted.cap.toFixed(2)} levels.`);
  }
}

main();
