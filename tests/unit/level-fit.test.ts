import { describe, expect, it } from 'vitest';
import type { CalibrationRow } from '@/src/analysis/calibration';
import { estimateLevel, levelOfScore, levelScore, type Anchor } from '@/src/analysis/levels';
import type { Level, VideoFeatures } from '@/src/analysis/types';
import {
  crossValidate,
  currentModel,
  evaluate,
  fitModel,
  levelIndex,
  loss,
  modelSource,
  spearman,
  startingModel,
} from '@/scripts/lib/level-fit';

function features(difficulty: number, overrides: Partial<VideoFeatures> = {}): VideoFeatures {
  return {
    tokens: 500,
    unique: 0,
    outside1000: 0.1 + difficulty * 0.2,
    outside3000: 0.04 + difficulty * 0.17,
    outside5000: 0.03 + difficulty * 0.13,
    outside10000: 0.015 + difficulty * 0.09,
    speechRate: 3.2 + difficulty * 3.5,
    avgCueLength: 5 + difficulty * 6,
    ...overrides,
  };
}

let rowCount = 0;

function row(level: Level, f: VideoFeatures, note = ''): CalibrationRow {
  return { videoId: `v${++rowCount}`, title: 't', level, features: f, note };
}

/** A "true" model the ratings follow, different from the shipped one. */
const TRUTH: Anchor[] = [
  { feature: 'outside1000', a1: 0.12, c2: 0.3, weight: 0.15 },
  { feature: 'outside3000', a1: 0.05, c2: 0.2, weight: 0.3 },
  { feature: 'outside10000', a1: 0.02, c2: 0.1, weight: 0.15 },
  { feature: 'speechRate', a1: 3.5, c2: 6.5, weight: 0.35 },
  { feature: 'avgCueLength', a1: 3, c2: 16, weight: 0.05 },
];

function ratedByTruth(count: number): CalibrationRow[] {
  return Array.from({ length: count }, (_, i) => {
    const difficulty = i / (count - 1);
    // Feature noise, deterministic, so the rows don't lie on one line.
    const wobble = Math.sin(i * 12.9898) * 0.5;
    const f = features(difficulty, {
      outside1000: 0.1 + difficulty * 0.2 + wobble * 0.03,
      speechRate: 3.2 + difficulty * 3.5 - wobble * 0.6,
    });
    return row(levelOfScore(levelScore(f, TRUTH, 1)), f);
  });
}

describe('spearman', () => {
  it('is 1 for a monotone relation and -1 for a reversed one', () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 25, 100])).toBeCloseTo(1);
    expect(spearman([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1);
  });

  it('gives ties their mean rank', () => {
    expect(spearman([1, 1, 2, 3], [1, 2, 3, 4])).toBeCloseTo(0.9487, 3);
  });

  it('is NaN for too few pairs or a constant', () => {
    expect(spearman([1, 2], [1, 2])).toBeNaN();
    expect(spearman([1, 1, 1], [1, 2, 3])).toBeNaN();
  });
});

describe('evaluate', () => {
  it('agrees with estimateLevel for the shipped model', () => {
    const rows = [0, 0.3, 0.6, 1].map((d) => row('B1', features(d)));
    const result = evaluate(rows, currentModel());
    expect(result.rows.map((r) => r.estimate)).toEqual(rows.map((r) => estimateLevel(r.features)));
  });

  it('counts exact, within one, bias and the confusion matrix', () => {
    const rows = [
      row('A1', features(0)), // estimated A1
      row('C2', features(0)), // estimated A1: off by 5
      row('A1', features(0, { tokens: 10 })), // too short: no estimate
    ];
    const result = evaluate(rows, currentModel());
    expect(result.total).toBe(3);
    expect(result.exact).toBe(1);
    expect(result.withinOne).toBe(1);
    expect(result.bias).toBeCloseTo(-2.5);
    expect(result.rows[2]?.estimate).toBeNull();
    expect(result.confusion[levelIndex('C2')]?.[levelIndex('A1')]).toBe(1);
    expect(result.confusion.flat().reduce((a, b) => a + b, 0)).toBe(2);
  });

  it('flags rows whose score the delivery cap set (ADR 0013)', () => {
    const wordList = features(1, { speechRate: 0.5, avgCueLength: 1.8 });
    const [result] = evaluate([row('A2', wordList)], currentModel()).rows;
    expect(result?.capped).toBe(true);
    expect(result?.estimate).toBe('A2');
  });
});

describe('fitModel', () => {
  it('starts from the shipped model with outside5000 at weight 0', () => {
    const start = startingModel();
    expect(start.anchors.find((a) => a.feature === 'outside5000')?.weight).toBe(0);
    const f = features(0.4);
    expect(levelScore(f, start.anchors, start.cap)).toBeCloseTo(levelScore(f));
  });

  it('moves toward the model the ratings follow', () => {
    const rows = ratedByTruth(40);
    const start = startingModel();
    const fitted = fitModel(rows, start);
    expect(loss(rows, fitted, start, 0)).toBeLessThan(loss(rows, start, start, 0));
    expect(evaluate(rows, fitted).exact).toBeGreaterThan(evaluate(rows, currentModel()).exact);
    expect(fitted.anchors.reduce((sum, a) => sum + a.weight, 0)).toBeCloseTo(1);
    for (const anchor of fitted.anchors) {
      expect(anchor.weight).toBeGreaterThanOrEqual(0);
      expect(anchor.c2).toBeGreaterThan(anchor.a1);
    }
  });

  it('cross-validates on held-out rows and keeps short videos as misses', () => {
    const rows = [...ratedByTruth(20), row('A1', features(0, { tokens: 5 }))];
    const held = crossValidate(rows, startingModel(), { maxSweeps: 60 });
    expect(held.total).toBe(21);
    expect(held.rows.at(-1)?.estimate).toBeNull();
    expect(held.withinOne).toBeGreaterThanOrEqual(18);
  });
});

describe('modelSource', () => {
  it('prints constants for src/analysis/levels.ts, leaving out unused features', () => {
    const source = modelSource(startingModel());
    expect(source).toContain("{ feature: 'outside3000', a1: 0.03, c2: 0.22, weight: 0.25 },");
    expect(source).not.toContain('outside5000');
    expect(source).toContain('export const DELIVERY_CAP = 1;');
  });
});
