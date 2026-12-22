import { wilson } from './stats.js';

export interface WilsonInterval {
  successes: number;
  total: number;
  passRate: number;
  lowerBound: number;
  upperBound: number;
  confidence: number;
}

const Z_SCORES: Record<number, number> = {
  0.9: 1.6448536269514722,
  0.95: 1.959963984540054,
  0.99: 2.5758293035489004,
};

/**
 * Computes the Wilson score confidence interval for a binomial pass rate.
 * Recommended over naive normal approximation for small sample sizes (N = 3..30).
 *
 * @deprecated Use v2 `wilson(passes, runs)` from `production-agent-testing-kit/stats`.
 * @see wilson — Recommended v2 core helper in `production-agent-testing-kit/stats`.
 * @see releaseGate — Recommended v2 multi-task release gate in `production-agent-testing-kit/compare`.
 */
export function wilsonScoreInterval(
  successes: number,
  total: number,
  confidence: 0.9 | 0.95 | 0.99 = 0.95
): WilsonInterval {
  if (total <= 0) {
    throw new Error('Total runs must be greater than 0.');
  }
  if (successes < 0 || successes > total) {
    throw new Error('Successes must be between 0 and total.');
  }

  const z = Z_SCORES[confidence];
  if (Number.isInteger(successes) && Number.isInteger(total)) {
    const { rate, low, high } = wilson(successes, total, z);
    return {
      successes,
      total,
      passRate: rate,
      lowerBound: low,
      upperBound: high,
      confidence,
    };
  }

  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin =
    (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;

  return {
    successes,
    total,
    passRate: p,
    lowerBound: Math.max(0, center - margin),
    upperBound: Math.min(1, center + margin),
    confidence,
  };
}

export interface MultiRunReport extends WilsonInterval {
  passed: boolean;
  minLowerBound: number;
  errors: string[];
}

/**
 * Runs a non-deterministic evaluation N times and gates on the Wilson lower bound
 * rather than a single lucky pass.
 *
 * @see evaluateSequential — Sequential 3-or-N stopping rule to cut eval token spend.
 * @see releaseGate — Recommended v2 suite-level release gate (`production-agent-testing-kit/compare`).
 */
export async function evaluateMultiRun(
  fn: (runIndex: number) => Promise<void>,
  runs = 5,
  minLowerBound = 0.5,
  confidence: 0.9 | 0.95 | 0.99 = 0.95
): Promise<MultiRunReport> {
  let successes = 0;
  const errors: string[] = [];

  for (let i = 0; i < runs; i++) {
    try {
      await fn(i);
      successes++;
    } catch (err) {
      errors.push(`Run ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const interval = wilsonScoreInterval(successes, runs, confidence);
  return {
    ...interval,
    minLowerBound,
    passed: interval.lowerBound >= minLowerBound,
    errors,
  };
}

export interface SequentialRunReport extends WilsonInterval {
  stoppedEarly: boolean;
  errors: string[];
}

/**
 * Sequential stopping evaluator (3-or-N rule):
 * Runs `initialRuns` (default 3). If unanimous (all pass or all fail), stops early
 * to save token budget. Only expands up to `maxRuns` (default 8) when results are mixed.
 */
export async function evaluateSequential(
  fn: (runIndex: number) => Promise<void>,
  initialRuns = 3,
  maxRuns = 8,
  confidence: 0.9 | 0.95 | 0.99 = 0.95
): Promise<SequentialRunReport> {
  let successes = 0;
  let total = 0;
  const errors: string[] = [];

  for (let i = 0; i < initialRuns; i++) {
    total++;
    try {
      await fn(i);
      successes++;
    } catch (err) {
      errors.push(`Run ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Unanimous pass or unanimous fail -> stop early
  if (successes === initialRuns || successes === 0) {
    return {
      ...wilsonScoreInterval(successes, total, confidence),
      stoppedEarly: true,
      errors,
    };
  }

  for (let i = initialRuns; i < maxRuns; i++) {
    total++;
    try {
      await fn(i);
      successes++;
    } catch (err) {
      errors.push(`Run ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    ...wilsonScoreInterval(successes, total, confidence),
    stoppedEarly: false,
    errors,
  };
}

export interface CaseVerdict {
  caseId: string;
  passed: boolean;
}

/**
 * Per-case non-regression prohibition ("no previously passing case may fail").
 * Prevents suite-level averages from hiding individual anchor regressions.
 *
 * @deprecated Use v2 `comparePaired` from `production-agent-testing-kit/compare`.
 * @see comparePaired — Recommended v2 paired A/B evaluation (`production-agent-testing-kit/compare`).
 */
export function assertNoRegression(
  baseline: CaseVerdict[],
  candidate: CaseVerdict[]
): void {
  const candidateMap = new Map(candidate.map((c) => [c.caseId, c.passed]));
  const regressions: string[] = [];

  for (const base of baseline) {
    if (base.passed && candidateMap.get(base.caseId) === false) {
      regressions.push(base.caseId);
    }
  }

  if (regressions.length > 0) {
    throw new Error(
      `Regression detected: previously passing case(s) failed: ${regressions.join(', ')}`
    );
  }
}
