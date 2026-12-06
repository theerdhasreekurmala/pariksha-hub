import type { NormalisationParams, RevisionStats, ShiftStats } from "./schema.ts";

export const DEFAULT_NORMALISATION_VERSION = {
  version: 1,
  name: "z-score-population-v1",
  formula: "z_score_population",
  params: {
    sdType: "population",
    roundMode: "half_away_from_zero",
    decimals: 2,
    zeroSdFallback: "overall_mean",
    scaleMultiplier: 1,
    offset: 0,
  } satisfies NormalisationParams,
  active: true,
  description:
    "Normalised = ((raw - shiftMean) / shiftSD) * overallSD + overallMean; population SD; raw in points (quarterPoints / 4); round half away from zero to 2 dp; zero-SD shift falls back to overall mean.",
};

export interface CandidateScoreInput {
  candidateId: string;
  shift: string;
  centreId: string;
  seatNo: string;
  dob: string;
  sheetId: string;
  imageKey: string;
  keyVersion: number;
  scoringRunId: string;
  quarterPoints: number;
  correct: number;
  wrong: number;
  blank: number;
}

export interface RankedCandidateResult extends CandidateScoreInput {
  rawScore: number;
  normalisedScore: number;
  rank: number;
}

/**
 * Round half away from zero to `decimals` decimal places.
 * Uses 15-significant-digit normalization before floor(+0.5) so binary float
 * artifacts like 1.005 * 100 === 100.49999999999999 round accurately.
 */
export function roundHalfAwayFromZero(value: number, decimals = 2): number {
  if (!Number.isFinite(value)) throw new Error(`Cannot round non-finite value: ${value}`);
  if (value === 0) return 0;
  const factor = 10 ** decimals;
  const sign = value < 0 ? -1 : 1;
  const absScaled = Number((Math.abs(value) * factor).toPrecision(15));
  const rounded = Math.floor(absScaled + 0.5) / factor;
  return rounded === 0 ? 0 : sign * rounded;
}

/** Round half to even (banker's rounding), supported as an optional data-driven mode. */
export function roundHalfEven(value: number, decimals = 2): number {
  if (!Number.isFinite(value)) throw new Error(`Cannot round non-finite value: ${value}`);
  if (value === 0) return 0;
  const factor = 10 ** decimals;
  const sign = value < 0 ? -1 : 1;
  const absScaled = Number((Math.abs(value) * factor).toPrecision(15));
  const floor = Math.floor(absScaled);
  const frac = absScaled - floor;
  let intVal: number;
  if (frac > 0.5) intVal = floor + 1;
  else if (frac < 0.5) intVal = floor;
  else intVal = floor % 2 === 0 ? floor : floor + 1;
  const rounded = intVal / factor;
  return rounded === 0 ? 0 : sign * rounded;
}

export function roundScore(value: number, params: NormalisationParams): number {
  const decimals = params.decimals ?? 2;
  return params.roundMode === "half_even"
    ? roundHalfEven(value, decimals)
    : roundHalfAwayFromZero(value, decimals);
}

export function formatScore(value: number, decimals = 2): string {
  const normalized = value === 0 ? 0 : value;
  return normalized.toFixed(decimals);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Strict deterministic merit comparator:
 *   1. normalisedScore DESC
 *   2. wrong ASC
 *   3. dob ASC (older candidate first; ISO YYYY-MM-DD lexical order)
 *   4. candidateId ASC
 */
export function compareMerit(a: Omit<RankedCandidateResult, "rank">, b: Omit<RankedCandidateResult, "rank">): number {
  if (a.normalisedScore !== b.normalisedScore) return b.normalisedScore - a.normalisedScore;
  if (a.wrong !== b.wrong) return a.wrong - b.wrong;
  const dobCmp = compareStrings(a.dob, b.dob);
  if (dobCmp !== 0) return dobCmp;
  return compareStrings(a.candidateId, b.candidateId);
}

function computeMeanAndSd(
  quarterPointsList: number[],
  sdType: "population" | "sample",
): { mean: number; sd: number; zeroSd: boolean } {
  const n = quarterPointsList.length;
  if (n === 0) return { mean: 0, sd: 0, zeroSd: true };

  let minQp = quarterPointsList[0];
  let maxQp = quarterPointsList[0];
  let sumQp = 0;
  for (let i = 0; i < n; i++) {
    const qp = quarterPointsList[i];
    if (qp < minQp) minQp = qp;
    if (qp > maxQp) maxQp = qp;
    sumQp += qp;
  }

  const mean = sumQp / (4 * n);
  if (minQp === maxQp || (sdType === "sample" && n <= 1)) {
    return { mean, sd: 0, zeroSd: true };
  }

  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const diff = quarterPointsList[i] / 4 - mean;
    sumSq += diff * diff;
  }
  const denom = sdType === "sample" ? n - 1 : n;
  const sd = Math.sqrt(sumSq / denom);
  return { mean, sd, zeroSd: sd === 0 };
}

/**
 * Compute normalised scores and deterministic merit ranks for all candidates in a run
 * according to the data-driven `NormalisationParams` from `normalisation_versions`.
 */
export function computeNormalisedMerit(
  inputs: CandidateScoreInput[],
  params: NormalisationParams,
): { stats: RevisionStats; results: RankedCandidateResult[] } {
  if (inputs.length === 0) {
    return {
      stats: { overallCount: 0, overallMean: 0, overallSd: 0, shifts: {} },
      results: [],
    };
  }

  const sdType = params.sdType ?? "population";
  const scaleMultiplier = params.scaleMultiplier ?? 1;
  const offset = params.offset ?? 0;

  const allQp = inputs.map((r) => r.quarterPoints);
  const overall = computeMeanAndSd(allQp, sdType);

  const byShift = new Map<string, number[]>();
  for (const row of inputs) {
    let arr = byShift.get(row.shift);
    if (!arr) {
      arr = [];
      byShift.set(row.shift, arr);
    }
    arr.push(row.quarterPoints);
  }

  const shifts: Record<string, ShiftStats> = {};
  for (const [shift, qps] of [...byShift.entries()].sort((a, b) => compareStrings(a[0], b[0]))) {
    const s = computeMeanAndSd(qps, sdType);
    shifts[shift] = {
      count: qps.length,
      mean: s.mean,
      sd: s.sd,
      zeroSd: s.zeroSd,
    };
  }

  const scored: Omit<RankedCandidateResult, "rank">[] = inputs.map((row) => {
    const rawScore = row.quarterPoints / 4;
    const shiftStat = shifts[row.shift];
    let unrounded: number;
    if (shiftStat.zeroSd) {
      unrounded = params.zeroSdFallback === "raw" ? rawScore : overall.mean;
    } else {
      unrounded = ((rawScore - shiftStat.mean) / shiftStat.sd) * overall.sd + overall.mean;
    }
    const adjusted = unrounded * scaleMultiplier + offset;
    const normalisedScore = roundScore(adjusted, params);
    return {
      ...row,
      rawScore: roundHalfAwayFromZero(rawScore, 2),
      normalisedScore,
    };
  });

  scored.sort(compareMerit);

  const results: RankedCandidateResult[] = scored.map((row, idx) => ({
    ...row,
    rank: idx + 1,
  }));

  const stats: RevisionStats = {
    overallCount: inputs.length,
    overallMean: roundHalfAwayFromZero(overall.mean, 6),
    overallSd: roundHalfAwayFromZero(overall.sd, 6),
    shifts: Object.fromEntries(
      Object.entries(shifts).map(([k, v]) => [
        k,
        {
          count: v.count,
          mean: roundHalfAwayFromZero(v.mean, 6),
          sd: roundHalfAwayFromZero(v.sd, 6),
          zeroSd: v.zeroSd,
        },
      ]),
    ),
  };

  return { stats, results };
}
