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
