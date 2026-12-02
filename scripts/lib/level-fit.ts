/**
 * Calibration of the level estimate against hand ratings (plan §7.3, ADR 0011,
 * scripts/calibrate-levels.ts). Pure functions so they can be tested.
 *
 * The model keeps its form — a weighted mean of per-feature scores, each linear
 * between an A1 and a C2 anchor, capped `cap` levels above the delivery (ADR
 * 0013) — and only its numbers are fitted. With 30–50 rated videos a freer model
 * would learn the raters' noise, so the fit is also pulled toward the hand-set
 * starting point.
 */
import type { CalibrationRow } from '../../src/analysis/calibration';
import {
  DELIVERY,
  DELIVERY_CAP,
  LEVEL_ANCHORS,
  MIN_TOKENS_FOR_LEVEL,
  levelOfScore,
  levelScore,
  type Anchor,
} from '../../src/analysis/levels';
import { LEVELS, type Level, type VideoFeatures } from '../../src/analysis/types';

export interface LevelModel {
  anchors: Anchor[];
  cap: number;
}

/** The features levels.csv carries, in the order the reports list them. */
export const CALIBRATION_FEATURES = [
  'outside1000',
  'outside3000',
  'outside5000',
  'outside10000',
  'speechRate',
  'avgCueLength',
] as const satisfies readonly (keyof VideoFeatures)[];
export type CalibrationFeature = (typeof CALIBRATION_FEATURES)[number];

/** The shipped model (src/analysis/levels.ts). */
export function currentModel(): LevelModel {
  return { anchors: LEVEL_ANCHORS.map((anchor) => ({ ...anchor })), cap: DELIVERY_CAP };
}

/**
 * Where a fit starts: the shipped model, plus every feature it leaves out at weight 0 so the fit
 * may bring it in (`outside5000` gets anchors between those of its neighbours).
 */
export function startingModel(): LevelModel {
  const current = currentModel();
  const byFeature = new Map(current.anchors.map((anchor) => [anchor.feature, anchor]));
  const anchors = CALIBRATION_FEATURES.map((feature): Anchor => {
    const known = byFeature.get(feature);
    if (known) return known;
    const below = byFeature.get('outside3000');
    const above = byFeature.get('outside10000');
    if (feature === 'outside5000' && below && above) {
      return {
        feature,
        a1: (below.a1 + above.a1) / 2,
        c2: (below.c2 + above.c2) / 2,
        weight: 0,
      };
    }
    throw new Error(`no starting anchors for ${feature}`);
  });
  return { anchors, cap: current.cap };
}

export const levelIndex = (level: Level): number => LEVELS.indexOf(level);

/** Rows the estimate gives a level to (at least MIN_TOKENS_FOR_LEVEL counted words). */
export function scorable(rows: readonly CalibrationRow[]): CalibrationRow[] {
  return rows.filter((row) => row.features.tokens >= MIN_TOKENS_FOR_LEVEL);
}

export interface RowResult {
  row: CalibrationRow;
  /** Null when the video has too few words for a level. */
  score: number | null;
  estimate: Level | null;
  /** Estimate minus rating, in levels; null without an estimate. */
  error: number | null;
  /** The delivery cap (ADR 0013) set the score. */
  capped: boolean;
}

export interface Evaluation {
  rows: RowResult[];
  /** Rows with a rating, including those without an estimate. */
  total: number;
  exact: number;
  /** Within one level, the unit test's measure (rows without an estimate count as misses). */
  withinOne: number;
  /** Mean |estimate − rating| in levels, over rows with an estimate. */
  meanAbsError: number;
  /** Mean estimate − rating: > 0 means the estimate runs high. */
  bias: number;
  /** confusion[rated][estimated], LEVELS order. */
  confusion: number[][];
}

function capBinds(features: VideoFeatures, model: LevelModel): boolean {
  const uncapped = levelScore(features, model.anchors, Infinity);
  return levelScore(features, model.anchors, model.cap) < uncapped;
}

function resultOf(row: CalibrationRow, model: LevelModel): RowResult {
  if (row.features.tokens < MIN_TOKENS_FOR_LEVEL) {
    return { row, score: null, estimate: null, error: null, capped: false };
  }
  const score = levelScore(row.features, model.anchors, model.cap);
  const estimate = levelOfScore(score);
  return {
    row,
    score,
    estimate,
    error: levelIndex(estimate) - levelIndex(row.level),
    capped: capBinds(row.features, model),
  };
}

function summarize(results: RowResult[]): Evaluation {
  const confusion = LEVELS.map(() => LEVELS.map(() => 0));
  for (const result of results) {
    if (result.estimate === null) continue;
    const line = confusion[levelIndex(result.row.level)];
    const column = levelIndex(result.estimate);
    if (line) line[column] = (line[column] ?? 0) + 1;
  }
  const errors = results.flatMap((result) => (result.error === null ? [] : [result.error]));
  const mean = (values: number[]) =>
    values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    rows: results,
    total: results.length,
    exact: errors.filter((error) => error === 0).length,
    withinOne: errors.filter((error) => Math.abs(error) <= 1).length,
    meanAbsError: mean(errors.map(Math.abs)),
    bias: mean(errors),
    confusion,
  };
}

export function evaluate(rows: readonly CalibrationRow[], model: LevelModel): Evaluation {
  return summarize(rows.map((row) => resultOf(row, model)));
}

function ranks(values: readonly number[]): number[] {
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
  const result = new Array<number>(values.length).fill(0);
  for (let start = 0; start < order.length;) {
    let end = start;
    while (end + 1 < order.length && order[end + 1]?.value === order[start]?.value) end++;
    const rank = (start + end) / 2 + 1;
    for (let k = start; k <= end; k++) result[order[k]?.index ?? 0] = rank;
    start = end + 1;
  }
  return result;
}

/** Spearman's rank correlation (ties get their mean rank); NaN for fewer than 3 pairs. */
export function spearman(xs: readonly number[], ys: readonly number[]): number {
  if (xs.length !== ys.length || xs.length < 3) return NaN;
  const rx = ranks(xs);
  const ry = ranks(ys);
  const mx = rx.reduce((a, b) => a + b, 0) / rx.length;
  const my = ry.reduce((a, b) => a + b, 0) / ry.length;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < rx.length; i++) {
    const a = (rx[i] ?? 0) - mx;
    const b = (ry[i] ?? 0) - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  return dx === 0 || dy === 0 ? NaN : num / Math.sqrt(dx * dy);
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? (sorted[mid] ?? NaN)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

// --- fitting -------------------------------------------------------------------------------

interface Parameter {
  get: (model: LevelModel) => number;
  set: (model: LevelModel, value: number) => void;
  /** Typical size: steps and the pull toward the start are measured in it. */
  scale: number;
}

function parameters(start: LevelModel): Parameter[] {
  const result: Parameter[] = [];
  start.anchors.forEach((anchor, i) => {
    const span = Math.abs(anchor.c2 - anchor.a1);
    const at = (model: LevelModel) => {
      const found = model.anchors[i];
      if (!found) throw new Error('anchor index out of range');
      return found;
    };
    result.push(
      { get: (m) => at(m).a1, set: (m, v) => (at(m).a1 = v), scale: span },
      { get: (m) => at(m).c2, set: (m, v) => (at(m).c2 = v), scale: span },
      { get: (m) => at(m).weight, set: (m, v) => (at(m).weight = v), scale: 0.1 },
    );
  });
  result.push({ get: (m) => m.cap, set: (m, v) => (m.cap = v), scale: 0.5 });
  return result;
}

function valid(model: LevelModel): boolean {
  if (model.cap < 0 || model.cap > 5) return false;
  let weights = 0;
  let deliveryWeights = 0;
  for (const anchor of model.anchors) {
    if (anchor.weight < 0) return false;
    // Higher values must mean harder: every feature here grows with difficulty.
    if (anchor.c2 - anchor.a1 <= 1e-6) return false;
    weights += anchor.weight;
    if (DELIVERY.has(anchor.feature)) deliveryWeights += anchor.weight;
  }
  return weights > 0 && deliveryWeights > 0;
}

export interface FitOptions {
  /** Pull toward the starting model; 0 turns it off. */
  prior?: number;
  maxSweeps?: number;
}

/** Mean squared distance of the score from the rating, plus the pull toward `start`. */
export function loss(
  rows: readonly CalibrationRow[],
  model: LevelModel,
  start: LevelModel,
  prior: number,
): number {
  let total = 0;
  for (const row of rows) {
    const diff = levelScore(row.features, model.anchors, model.cap) - levelIndex(row.level);
    total += diff * diff;
  }
  let penalty = 0;
  for (const parameter of parameters(start)) {
    const delta = (parameter.get(model) - parameter.get(start)) / parameter.scale;
    penalty += delta * delta;
  }
  return total / Math.max(1, rows.length) + prior * penalty;
}

/**
 * Pattern search (coordinate steps, halved when no step helps): the score has clamps and a min,
 * so it has no useful gradient everywhere, and there are only ~19 numbers. Deterministic.
 * Fits on the scorable rows only.
 */
export function fitModel(
  rows: readonly CalibrationRow[],
  start: LevelModel = startingModel(),
  options: FitOptions = {},
): LevelModel {
  const prior = options.prior ?? 0.02;
  const maxSweeps = options.maxSweeps ?? 400;
  const data = scorable(rows);
  const params = parameters(start);
  const model: LevelModel = structuredClone(start);
  const steps = params.map((parameter) => parameter.scale * 0.25);
  let best = loss(data, model, start, prior);
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let improved = false;
    for (const [i, parameter] of params.entries()) {
      const step = steps[i] ?? 0;
      const original = parameter.get(model);
      let moved = false;
      for (const direction of [1, -1]) {
        parameter.set(model, original + direction * step);
        if (valid(model)) {
          const value = loss(data, model, start, prior);
          if (value < best - 1e-12) {
            best = value;
            moved = true;
            break;
          }
        }
      }
      if (moved) improved = true;
      else parameter.set(model, original);
    }
    if (!improved) {
      let active = false;
      for (const [i, step] of steps.entries()) {
        steps[i] = step / 2;
        if (step / 2 > (params[i]?.scale ?? 1) * 1e-3) active = true;
      }
      if (!active) break;
    }
  }
  return normalized(model);
}

/** Weights summing to 1 (the score doesn't change). */
export function normalized(model: LevelModel): LevelModel {
  const sum = model.anchors.reduce((total, anchor) => total + anchor.weight, 0);
  return {
    cap: model.cap,
    anchors: model.anchors.map((anchor) => ({ ...anchor, weight: anchor.weight / sum })),
  };
}

/**
 * Leave-one-out: each scorable row estimated by a model fitted without it. The honest measure of
 * a fitted model on 30–50 rows; its in-sample accuracy flatters it.
 */
export function crossValidate(
  rows: readonly CalibrationRow[],
  start: LevelModel = startingModel(),
  options: FitOptions = {},
): Evaluation {
  const data = scorable(rows);
  return summarize(
    rows.map((row) => {
      if (row.features.tokens < MIN_TOKENS_FOR_LEVEL) return resultOf(row, start);
      const model = fitModel(
        data.filter((other) => other !== row),
        start,
        options,
      );
      return resultOf(row, model);
    }),
  );
}

const round = (value: number, digits: number) => Number(value.toFixed(digits));

/** The model as source for src/analysis/levels.ts (features at weight 0 left out). */
export function modelSource(model: LevelModel): string {
  const lines = model.anchors
    .filter((anchor) => anchor.weight >= 0.005)
    .map((anchor) => {
      const digits = anchor.feature.startsWith('outside') ? 3 : 2;
      return `  { feature: '${anchor.feature}', a1: ${round(anchor.a1, digits)}, c2: ${round(anchor.c2, digits)}, weight: ${round(anchor.weight, 2)} },`;
    });
  return [
    'export const LEVEL_ANCHORS: readonly Anchor[] = [',
    ...lines,
    '];',
    '',
    `export const DELIVERY_CAP = ${round(model.cap, 2)};`,
  ].join('\n');
}
