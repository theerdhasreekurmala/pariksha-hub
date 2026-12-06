import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_NORMALISATION_VERSION,
  computeNormalisedMerit,
  roundHalfAwayFromZero,
  type CandidateScoreInput,
} from "./normalisation.ts";

function makeCandidate(
  overrides: Partial<CandidateScoreInput> & { candidateId: string; shift: string; quarterPoints: number },
): CandidateScoreInput {
  return {
    centreId: "C1",
    seatNo: "1",
    dob: "2000-01-01",
    sheetId: `sheet-${overrides.candidateId}`,
    imageKey: `sheets/${overrides.candidateId}`,
    keyVersion: 1,
    scoringRunId: "run-1",
    correct: Math.max(0, Math.floor(overrides.quarterPoints / 4)),
    wrong: 0,
    blank: 0,
    ...overrides,
  };
}

describe("roundHalfAwayFromZero", () => {
  it("rounds positive and negative halves away from zero cleanly", () => {
    expect(roundHalfAwayFromZero(1.005, 2)).toBe(1.01);
    expect(roundHalfAwayFromZero(-1.005, 2)).toBe(-1.01);
    expect(roundHalfAwayFromZero(2.345, 2)).toBe(2.35);
    expect(roundHalfAwayFromZero(-2.345, 2)).toBe(-2.35);
    expect(roundHalfAwayFromZero(0.005, 2)).toBe(0.01);
    expect(roundHalfAwayFromZero(-0.005, 2)).toBe(-0.01);
    expect(roundHalfAwayFromZero(12.344, 2)).toBe(12.34);
    expect(roundHalfAwayFromZero(-0.004, 2)).toBe(0);
    expect(Object.is(roundHalfAwayFromZero(-0.004, 2), -0)).toBe(false);
  });
});

describe("computeNormalisedMerit", () => {
  it("computes exact population-SD normalisation across shifts", () => {
    // S1: raw 10, 20 -> shiftMean = 15, shiftSD = 5
    // S2: raw 30, 50 -> shiftMean = 40, shiftSD = 10
    // Overall: [10, 20, 30, 50] -> mean = 27.5
    // Variance = ((17.5^2)+(7.5^2)+(2.5^2)+(22.5^2))/4 = (306.25+56.25+6.25+506.25)/4 = 218.75
    // overallSD = sqrt(218.75) = 14.79019945774904
    // S1 raw 20 -> z = +1 -> 27.5 + 14.790199... = 42.29
    // S2 raw 50 -> z = +1 -> 42.29
    // S1 raw 10 -> z = -1 -> 27.5 - 14.790199... = 12.71
    // S2 raw 30 -> z = -1 -> 12.71
    const inputs: CandidateScoreInput[] = [
      makeCandidate({ candidateId: "c1", shift: "S1", quarterPoints: 40, wrong: 2, dob: "2000-01-01" }),
      makeCandidate({ candidateId: "c2", shift: "S1", quarterPoints: 80, wrong: 1, dob: "1999-05-01" }),
      makeCandidate({ candidateId: "c3", shift: "S2", quarterPoints: 120, wrong: 0, dob: "2001-01-01" }),
      makeCandidate({ candidateId: "c4", shift: "S2", quarterPoints: 200, wrong: 3, dob: "1998-01-01" }),
    ];

    const { stats, results } = computeNormalisedMerit(inputs, DEFAULT_NORMALISATION_VERSION.params);
    expect(stats.overallMean).toBeCloseTo(27.5, 6);
    expect(stats.overallSd).toBeCloseTo(Math.sqrt(218.75), 5);
    expect(stats.shifts.S1.mean).toBe(15);
    expect(stats.shifts.S1.sd).toBe(5);
    expect(stats.shifts.S2.mean).toBe(40);
    expect(stats.shifts.S2.sd).toBe(10);

    // c2 (42.29, wrong 1) beats c4 (42.29, wrong 3); c3 (12.71, wrong 0) beats c1 (12.71, wrong 2)
    expect(results.map((r) => [r.candidateId, r.normalisedScore, r.rank])).toEqual([
      ["c2", 42.29, 1],
      ["c4", 42.29, 2],
      ["c3", 12.71, 3],
      ["c1", 12.71, 4],
    ]);
  });

  it("assigns overall mean for zero-SD shifts", () => {
    const inputs: CandidateScoreInput[] = [
      makeCandidate({ candidateId: "s1-a", shift: "S1", quarterPoints: 100 }), // 25
      makeCandidate({ candidateId: "s1-b", shift: "S1", quarterPoints: 100 }), // 25 (zero SD!)
      makeCandidate({ candidateId: "s2-a", shift: "S2", quarterPoints: 40 }), // 10
      makeCandidate({ candidateId: "s2-b", shift: "S2", quarterPoints: 160 }), // 40
    ];
    // overallMean = (25 + 25 + 10 + 40) / 4 = 25
    const { stats, results } = computeNormalisedMerit(inputs, DEFAULT_NORMALISATION_VERSION.params);
    expect(stats.shifts.S1.zeroSd).toBe(true);
    expect(stats.shifts.S1.sd).toBe(0);
    const s1a = results.find((r) => r.candidateId === "s1-a")!;
    const s1b = results.find((r) => r.candidateId === "s1-b")!;
    expect(s1a.normalisedScore).toBe(25);
    expect(s1b.normalisedScore).toBe(25);
  });

  it("breaks ties strictly by normalised desc, wrong asc, dob asc, candidateId asc", () => {
    const inputs: CandidateScoreInput[] = [
      makeCandidate({ candidateId: "cand-b", shift: "S1", quarterPoints: 100, wrong: 2, dob: "1999-01-01" }),
      makeCandidate({ candidateId: "cand-a", shift: "S1", quarterPoints: 100, wrong: 2, dob: "1999-01-01" }),
      makeCandidate({ candidateId: "cand-older", shift: "S1", quarterPoints: 100, wrong: 2, dob: "1998-12-31" }),
      makeCandidate({ candidateId: "cand-fewer-wrong", shift: "S1", quarterPoints: 100, wrong: 1, dob: "2002-01-01" }),
    ];
    const { results } = computeNormalisedMerit(inputs, DEFAULT_NORMALISATION_VERSION.params);
    expect(results.map((r) => r.candidateId)).toEqual([
      "cand-fewer-wrong",
      "cand-older",
      "cand-a",
      "cand-b",
    ]);
  });

  it("satisfies determinism, finiteness, and strict total order under property testing", () => {
    const candidateArb = fc.record({
      shift: fc.constantFrom("S1", "S2", "S3"),
      quarterPoints: fc.integer({ min: -150, max: 600 }),
      wrong: fc.integer({ min: 0, max: 150 }),
      dobYear: fc.integer({ min: 1990, max: 2006 }),
      dobMonth: fc.integer({ min: 1, max: 12 }),
      dobDay: fc.integer({ min: 1, max: 28 }),
    });

    fc.assert(
      fc.property(fc.array(candidateArb, { minLength: 1, maxLength: 50 }), (rawList) => {
        const inputs = rawList.map((item, idx) =>
          makeCandidate({
            candidateId: `cand-${String(idx).padStart(3, "0")}`,
            shift: item.shift,
            quarterPoints: item.quarterPoints,
            wrong: item.wrong,
            dob: `${item.dobYear}-${String(item.dobMonth).padStart(2, "0")}-${String(item.dobDay).padStart(2, "0")}`,
          }),
        );

        const out1 = computeNormalisedMerit(inputs, DEFAULT_NORMALISATION_VERSION.params);
        const out2 = computeNormalisedMerit([...inputs].reverse(), DEFAULT_NORMALISATION_VERSION.params);

        expect(out1.results.length).toBe(inputs.length);
        expect(out1.results.map((r) => r.candidateId)).toEqual(out2.results.map((r) => r.candidateId));

        for (let i = 0; i < out1.results.length; i++) {
          const cur = out1.results[i];
          expect(Number.isFinite(cur.normalisedScore)).toBe(true);
          expect(cur.rank).toBe(i + 1);
          if (i > 0) {
            const prev = out1.results[i - 1];
            const ordered =
              prev.normalisedScore > cur.normalisedScore ||
              (prev.normalisedScore === cur.normalisedScore &&
                (prev.wrong < cur.wrong ||
                  (prev.wrong === cur.wrong &&
                    (prev.dob < cur.dob ||
                      (prev.dob === cur.dob && prev.candidateId < cur.candidateId)))));
            expect(ordered).toBe(true);
          }
        }
      }),
      { numRuns: 100 },
    );
  });
});
