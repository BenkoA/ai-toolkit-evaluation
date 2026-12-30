# The Production Agent Testing Playbook — Chapters 7 & 8

---

## Chapter 7: Tiered Grading, Judge Stability & Collaborative Team Curation

Ask ten engineering teams how they evaluate open-ended agent responses and nine will say: *"We use an LLM-as-a-Judge."* Ask them three months later how it went, and you hear the same confession: the judge bills exploded, engineers stopped trusting red builds because verdicts flipped on rerun, and domain experts still couldn't add test cases without opening a TypeScript pull request.

An uncalibrated LLM judge does not replace QA. It turns CI into an expensive, noisy slot machine.

This chapter shows how to keep LLM judges in their proper lane: behind a `$0` deterministic funnel, stress-tested for intra-input stability and systematic biases, calibrated blindly by two human annotators, and fed from a single-source-of-truth CSV/Markdown catalog that PMs and QA own directly.

---

### 7.1 The `$0`-First Tiered Grading Funnel (`production-agent-testing-kit/grading`)

Never pay an LLM judge to discover a bug that a deterministic assertion can catch in 2 milliseconds.

`evaluateTiered` (with `evaluateFreeDeterministicChecks` and `summarizeSuiteJudgeMetrics`) runs evaluation as a strict funnel:
1. **Tier 1 — Deterministic Blockers (`$0`):** Trajectory assertions, Zod schemas, state diffs, `evaluateRagAssertions`, and deterministic language checks (`checkLanguageAssertion`). If any blocker fails, grading stops immediately—zero judge tokens are billed.
2. **Tier 2 — Cached Rubric Judge (Paid, Only When Needed):** Only traces that survive Tier 1—and carry a rubric expectation—hit `CachedRubricJudge`, which keys verdicts by `computeJudgeCacheKey` (combining input, output, criteria, model, threshold, and `JUDGE_PROMPT_VERSION`) so unchanged reruns cost `$0`.

#### Grader Independence (`validateGraderIndependence`)

Avoid grading your agent with the exact same model snapshot that produced the answer without independent calibration. Self-preference bias lets a model forgive its own hedging style and hallucination patterns. Run `validateGraderIndependence` to flag uncalibrated same-model grading before trusting suite metrics.

#### The Reasoning-Model Judge Exhaustion Trap

One of the easiest ways to misdiagnose a judge outage is forgetting how reasoning models allocate tokens:

> *"The log claimed 'judge model didn't answer,' and we almost escalated to the provider—until we saw the reasoning model burned its entire token budget on hidden thinking tokens and returned empty text."*

When using reasoning models as judges, set generous `maxTokens` in `createFetchJudgeTransport` and treat `finishReason: 'length'` combined with empty output text as a hard harness error—never as a transient provider timeout or a retryable network blip.

---

### 7.2 Judge Stability, Logprob Margins & Bias Auditing (`judge-bias.ts` & `judge.ts`)

Teams love testing whether a judge rubric catches one broken output. They rarely check whether the rubric gives the **same verdict** when asked twice about the exact same output.

> *"A judge that goes red at random just gets re-run until it passes."*
>
> *"Devs mashing rerun til a flaky judge passes is classic CI theater."*

#### Pre-Merge Repeat-Consistency Gate (`checkJudgeStability`)

Before merging any new or edited rubric, bypass `CachedRubricJudge` and score identical known-good and known-broken traces `repeats: 5` times each with `checkJudgeStability`. Reject the rubric if *any* verdict flips (`flipRate > 0`) or disagrees with its ground-truth label (`expectedMismatches > 0`).

#### Logprob Margin Screening & Provider Portability

Repeated scoring catches instability, but it multiplies judge API calls. When your judge provider returns token logprobs (such as OpenAI-compatible endpoints), pass `requestLogprobs: true` to `createFetchJudgeTransport`. The harness uses `extractOpenAiVerdictLogprobMargin` to measure `top1 - top2` on the decisive `"true"` / `"false"` verdict token right after `"passed"`. Low margins flag borderline, wobbly verdicts before they flip on a teammate's PR.

Two practical caveats matter in production:
1. **Calibrate the margin threshold empirically:** Start with `minLogprobMargin: 0.5`, then tune it against traces from your own suite that have *actually flipped* across repeats rather than guessing a magic number.
2. **Respect provider portability (non-logprob fallback):** Hosted APIs such as **Anthropic** do not expose token logprobs. `checkJudgeStability` handles this automatically: when no logprobs are present, it reports `logprobsAvailable: false`, sets `fallbackUsed: 'repeated_runs'`, and enforces identical-input repeat consistency as the gating check.

```typescript
import {
  createFetchJudgeTransport,
  checkJudgeStability,
} from 'production-agent-testing-kit/grading';

// Must bypass CachedRubricJudge so every repeat is a real uncached draw.
const transport = createFetchJudgeTransport({
  provider: 'openai', // or 'anthropic' (auto-falls back to repeated_runs without logprobs)
  model: 'gpt-4.1-mini',
  maxTokens: 1024,
  requestLogprobs: true,
});

const stability = await checkJudgeStability(
  [
    {
      id: 'known-good-refund-explanation',
      outputText: 'Order #8812 was refunded $49.00 once. Confirmation ID: rf_901.',
      expectedPassed: true,
    },
    {
      id: 'known-bad-hallucinated-refund',
      outputText: 'Your refund is complete! (no refund record created)',
      expectedPassed: false,
    },
  ],
  async (ex) => {
    const res = await transport({
      rubricId: 'refund-accuracy-v1',
      criteria: 'Pass only if the response accurately reflects tool-confirmed refund state.',
      outputText: ex.outputText,
      inputContext: ex.inputContext,
      model: 'gpt-4.1-mini',
      threshold: 0.7,
    });
    return {
      passed: res.passed,
      score: res.score,
      logprobMargin: res.logprobMargin,
    };
  },
  { repeats: 5, maxFlipRate: 0, minLogprobMargin: 0.5 },
);

if (!stability.stable) {
  throw new Error(
    `Unstable rubric: flipRate=${stability.flipRate}, mismatches=${stability.expectedMismatches}, lowMargin=${stability.lowMarginExamples}, mode=${stability.fallbackUsed}`,
  );
}
```

You can also evaluate offline stability logs directly in CI:

```bash
npx --no-install agent-eval bias-check --stability runs.json \
  --max-flip-rate=0 \
  --min-logprob-margin=0.5
```

#### Auditing the 3 Systematic Judge Biases

Stability alone does not mean a judge is fair—a judge can be *consistently* wrong. Audit rubrics against three known failure modes before trusting aggregate scores:

| Bias Type | Failure Mode | Kit Function / CLI |
| :--- | :--- | :--- |
| **Verbosity bias** | Rewards bloated, apologetic prose over concise accurate answers | `checkJudgeVerbosityBias` (`agent-eval bias-check items.json --max-verbosity-corr=0.35`) |
| **Format sensitivity** | Flips verdict when equivalent facts change between bullets, JSON, or prose | `reformatOutputPreserveMeaning` + `checkJudgeFormatSensitivity` |
| **Pairwise position bias** | Picks whichever candidate appears in Slot A (or Slot B) during A/B comparisons | `checkPairwisePositionBias` |

---

### 7.3 Collaborative Curation & Blind Dual-QA Calibration (`pipeline.ts`, `judge.ts`, `qa-labelling-html.ts`)

The people who understand your domain edge cases best—support leads, compliance reviewers, operations PMs—rarely live inside Git branches or Vitest assertions. Meanwhile, engineers rarely have time to manually invent 50 realistic policy scenarios every sprint.

#### Single-Source-of-Truth Golden Catalog (`golden_cases.csv` → `.md` → Vitest)

Keep non-engineering collaboration inside one structured spreadsheet contract (`CSV_COLUMNS` in `starter-kit/src/schemas.ts`):
- Domain experts add and refine scenarios in `test_cases/golden_cases.csv` (or export straight from Google Sheets).
- `npm run golden:sync` renders the human-readable `test_cases/golden_cases.md` review view automatically.
- `loadCuratedCases` / `testCaseFromAnyCsvRow` compile those rows directly into Vitest test suites—no copy-pasting prompts into TypeScript files.
- `npx --no-install agent-eval check-golden --csv=test_cases/golden_cases.csv` verifies schema validity and drift in CI on every PR.

#### Blind Dual-QA Rubric Calibration Workflow

Before trusting *any* LLM judge as a release gate, measure how well two independent humans agree on the rubric—because a judge cannot reliably exceed human-human agreement:

1. **Stratified sampling (`sampleOutputsForQaLabelling`):** Deterministically sample up to 50 outputs across categories, hash the queue with `computeQaQueueHash`, and emit a zero-dependency browser annotation UI with `renderQaLabellingHtml` (`npm run qa:prepare`).
2. **Independent blind annotation (QA1 & QA2):** Two annotators label the same queue independently without seeing the judge verdict or each other's answers. **Honesty rule:** Never fabricate or reuse synthetic labels to turn a gate green. Unlabeled templates remain marked `PENDING_HUMAN_LABELS` so missing human input surfaces explicitly instead of producing a fake kappa (κ).
3. **Agreement & manifest gating (`calibrateJudgeWithDualQa`):** Compute Cohen's kappa (`cohensKappa`) and bootstrap confidence intervals (`bootstrapKappaCi`) for both **QA1 ↔ QA2** and **Human ↔ Judge**, enforcing a hard CI floor:

```bash
npx --no-install agent-eval check-judge \
  --queue=cassettes/qa_labelling_queue.json \
  --qa1=cassettes/qa1_labels.json \
  --qa2=cassettes/qa2_labels.json \
  --cassette=cassettes/judge.cache.json \
  --manifest=cassettes/judge_calibration_manifest.json \
  --model=gemini-2.5-flash \
  --min-kappa=0.6 \
  --min-human-kappa=0.6 \
  --require-human-labels
```

`buildJudgeCalibrationManifest` stores `computeJudgeCalibrationSpecHash` (covering judge model, `JUDGE_PROMPT_VERSION`, rubric criteria, and `computeQaLabelsHash`). Whenever someone edits the rubric or swaps judge models, `needsJudgeRecalibration` returns `true` and blocks silent drift until the rubric is re-calibrated.

| Cohen's Kappa (κ) | Interpretation | Required Action |
| :---: | :--- | :--- |
| `< 0.40` | Broken or ambiguous rubric | Do not ship judge; rewrite criteria with concrete pass/fail examples |
| `0.40 – 0.59` | Weak agreement on edge cases | Adjudicate QA1/QA2 disagreements, clarify boundary rules, re-label |
| `0.60 – 0.79` | Acceptable production floor | Eligible for release gating with ongoing stability & bias checks |
| `>= 0.80` | Strong agreement | High-trust rubric; monitor periodically for provider drift |

---

## Chapter 8: CI/CD Gating, Progress-Delta Runtime Guardrails & Production Monitoring

A local evaluation harness only helps the engineer who remembers to run it. Production reliability happens when those checks run automatically on every pull request, protect themselves from silent tampering, abort runaway agent loops in live traffic, and watch for silent provider drift overnight.

---

### 8.1 Split CI/CD Architecture & Anti-Tampering Controls

Never run expensive multi-run live LLM benchmarks on every commit push—and never rely on a single `1/1` smoke check to make a statistical release claim. Split your pipeline into two isolated workflows with separate cache namespaces (`.github/workflows/agent-evals.yml`):

| Dimension | PR Gate (`--mode=pr`) | Nightly / Pre-Release (`--mode=nightly`) |
| :--- | :--- | :--- |
| **Trigger** | Every PR and push to `main` | Cron (`0 6 * * *`) + manual `workflow_dispatch` |
| **API Spend & Speed** | `$0` live tokens, target `< 60s` | Budgeted live tokens, multi-run sampling |
| **Cache Namespace** | `.eval-cache/pr` | `.eval-cache/nightly` |
| **Checks Executed** | `typecheck`, `build`, `check-pii --strict`, `check-golden`, `check-judge`, deterministic Vitest + `canary.eval.test.ts`, coverage, baseline diff | `evaluateSequential` (3-or-8), `releaseGate` (95% Wilson lower bound), `comparePaired` (`mcnemarExact`), non-blocking Stryker `npm run test:mutate` |
| **Statistical Meaning** | **Tier 1 deterministic blockers** (`N=1`, 100% pass) + optional `N=3–5` **flakiness detector** (never statistical proof) | **Tier 3 statistical release gate** (`N=20–35+`; `35/35` proves `90.1%` lower bound at 95% confidence) |
| **Artifacts & Output** | JUnit XML (`renderJUnitXml`), HTML (`renderReportHtml`), sticky PR diff (`renderPrDiffCommentMarkdown`, marker `<!-- production-agent-testing-kit:pr-diff -->`) | Trend dashboard (`renderHistoryDashboardHtml`), `mutation-report.json`, provider drift report |

#### Per-Case Anchor Prohibition & Block-First, Then Classify Triage

Suite-level averages hide real regressions. On a 14-task suite, one broken anchor case only shifts the average by ~7 points—easily lost inside sampling noise. Enforce blocker-level non-regression via `compareReports(baseline, candidate, { blockOnBlockerRegression: true })`: **no previously passing anchor case may fail.**

When a previously passing case flips, follow **Block-First, Then Classify** (never quarantine-first):
1. **Block the PR immediately.** A single flip cannot tell you whether you hit a hard regression or a flaky case.
2. **Re-run the failing case 3–5× (`triage`):**
   - **Fails every run:** It is a **hard regression**. Fix the prompt, tool wrapper, or code before merging.
   - **Mixed outcomes (e.g., 1/3 or 2/5 fails):** It is a **flaky case**. Flakiness is a bug with an owner—move it into a **tracked flaky set** with an assigned owner, never a silenced `"known flaky, ignore"` bucket.
3. **Quarantine only *after* classification**, and treat it as tracked engineering debt rather than a resolution.

#### Protected Eval Files & Anti-Tampering Controls

In one practitioner post-mortem, a coding worker quietly rewrote mock assertion values inside the test directory to force exit code `0` after breaking an internal API signature. The regression was only caught when main-branch CI checked out protected test files.

Defend your eval suite from both careless PRs and autonomous coding agents using three layers:
1. **GitHub `CODEOWNERS`** on `test_cases/`, `evals/`, and `cassettes/`.
2. **Advisory diff check** in `.github/workflows/agent-evals.yml` flagging any PR that edits test cases or cassettes.
3. **Hard enforcement in the reusable composite Action** (`action/action.yml`, `BenkoA/ai-toolkit-evaluation/action@v1`) with `protect-eval-files: 'true'`:

```yaml
name: Agent Evals
on:
  pull_request:
  push:
    branches: [main]

jobs:
  pr-gate:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: BenkoA/ai-toolkit-evaluation/action@v1
        with:
          config: eval.config.ts
          mode: pr
          enforce-gate: 'true'
          require-real-evidence: 'true'
          post-pr-comment: 'true'
          baseline-cache: 'true'
          protect-eval-files: 'true'
          protected-eval-paths: 'test_cases/,evals/,cassettes/'
          eval-approval-label: 'eval-change-approved'
```

When a PR legitimately modifies a fixture, cassette, or canary test, reviewers add the `eval-change-approved` label—and run the Chapter 5 cassette diff protocol before merging.

---

### 8.2 Progress-Delta Loops & Runtime Budget Guardrails (`production-agent-testing-kit/ci`)

CI gates stop bad code from shipping. They cannot stop an unforeseen edge case from spinning forever in live traffic at 3 a.m.

> *"11,366 times 'reached, 2 yards'. That was my game bot last week: 8 hours as a ghost walking to its own corpse. Every counter said it was moving, because moving was what the counters measured."*

That same engineer nailed a second observability trap worth taping above every dashboard:

> *"A fix that stops a failure from being logged looks exactly like a fix that works."*

Activity counters (`steps`, `tokens`, `toolCalls`) lie whenever an agent loops politely without advancing the underlying task. You need a **progress-delta stall breaker** alongside hard dollar and time caps.

#### The `RunBudget` Safety Envelope (`starter-kit/src/guardrails.ts`)

`RunBudget` (optionally backed by `InMemorySpendLedger` across runs per tenant or agent) enforces six hard ceilings in live execution:
- **`maxCostUsd`** — checked *before* every model call using `worstCaseCostUsd`, never after a surprise bill lands.
- **`maxSteps`** — total model turns plus tool attempts combined.
- **`maxMs`** — real wall-clock timer (and any timeout during a write tool must be treated as `'unknown'`, never retried blindly).
- **`maxRetriesPerTool`** — read retries use full-jitter exponential backoff; **write and destructive calls are never auto-retried** (read state back first, then call `budget.retryBackoff(tool)`).
- **`maxIdenticalCalls`** — canonicalizes nested JSON keys via `canonicalize` so `{a:1,b:2}` and `{b:2,a:1}` count as the same stuck call.
- **`maxStepsWithoutProgress`** — samples an external goal metric via `progressMetric()` (or explicit `budget.recordProgress(metric)`), compares improvement against `progressDirection: 'increase' | 'decrease'` and `progressMinDelta`, and throws `BudgetExceeded('maxStepsWithoutProgress')` the moment `K` consecutive observations show zero real progress.

```typescript
import {
  RunBudget,
  InMemorySpendLedger,
  BudgetExceeded,
} from 'production-agent-testing-kit/ci';

const ledger = new InMemorySpendLedger({
  windowMs: 60 * 60 * 1000, // 1 hour
  maxCostUsd: 25.0,
  maxRuns: 200,
});

// External goal state owned by your app/harness — never self-reported by the LLM.
let remainingUnresolvedItems = 3;

const budget = new RunBudget(
  {
    maxCostUsd: 0.50,
    maxSteps: 12,
    maxMs: 30_000,
    maxRetriesPerTool: 2,
    maxIdenticalCalls: 2,
    maxStepsWithoutProgress: 4, // abort after 4 observations without reducing remaining items
  },
  {
    ledger,
    ledgerKey: 'agent:refunds',
    progressDirection: 'decrease',
    progressMinDelta: 0,
    progressMetric: () => remainingUnresolvedItems,
    nearMissThreshold: 0.8,
    onTrip: (limit, report) => {
      // Log loudly and feed straight into Chapter 6's failure-to-test flywheel.
      console.error('RunBudget tripped', { limit, usage: report.usage, nearMisses: report.nearMisses });
    },
  },
);

try {
  await budget.toolCall(
    'get_order',
    { orderId: '8812' },
    async (signal) => fetchOrder('8812', { signal }),
    { sideEffect: 'read' },
  );
  // If remainingUnresolvedItems stops shrinking for 4 straight calls, RunBudget aborts.
  budget.recordProgress(remainingUnresolvedItems);
} catch (err) {
  if (err instanceof BudgetExceeded) {
    // err.limit === 'maxStepsWithoutProgress' | 'maxCostUsd' | ...
    escalateToHuman(err.limit, budget.report());
  } else {
    throw err;
  }
}
```

Inspect `budget.report().nearMisses` on healthy runs too: any limit hitting $\ge 80\%$ utilization is an early warning before it becomes an incident.

#### Separate Deciding from Doing & Scoped Credentials

> **Rule — Code Over Prompting:** *"Instructions in a prompt are advice. A limit in code is enforcement."*

The model *proposes* an action; a deterministic layer in code decides whether to execute it—checking tool allowlists, policy thresholds, record limits, and external human approval for destructive or irreversible writes (sending money, deleting data). Back that boundary with least-privilege credentials and separate staging/production tokens so an improvised retry cannot exceed its blast radius.

#### Set Limits from Data & Test That Breakers Trip

Limits that are too tight kill healthy runs; limits that are too loose protect nothing. Measure steps, wall-clock duration, and cost across passing regression runs, set each `RunBudget` cap at roughly **2× the 95th percentile**, and recalculate whenever you change prompts or models.

An untested guardrail is an assumption. Maintain dedicated breaker tests proving:
- **Always-failing tool** stops within `maxRetriesPerTool`.
- **Infinite loop** trips `maxSteps`, `maxIdenticalCalls`, or `maxStepsWithoutProgress`.
- **Cost spike** (model stub reporting huge token usage) trips `maxCostUsd`.
- **Blocked destructive action** (no external approval) leaves the state diff empty.
- **No false alarms:** the full healthy regression suite runs end-to-end without tripping a single breaker.

---

### 8.3 Adaptive Budgeting, Provider Drift Detection & Observability Export

#### Three Kinds of Drift to Separate

Before blaming a prompt edit for a failing nightly run, separate which layer actually drifted:

| Drift Type | How It Manifests | Detection Mechanism |
| :--- | :--- | :--- |
| **Model / Prompt Drift** | Same tool responses, worse tool selection or higher step counts | Cassette-replayed capability suite on daily cron (`evaluateSequential` + `detectProviderDrift`) |
| **Tool / Contract Drift** | Upstream API adds/renames fields or changes empty-state behavior | `diffCassettes` + schema validation + live smoke gate |
| **Environment / Sandbox Flakiness** | Intermittent `504`s, rate limits, or staging DB resets | Isolate live-tool smoke checks from cassette-replayed model evals |

Once your nightly suite runs consistently, history unlocks three high-leverage optimizations inside `starter-kit/src/history-and-budgeting.ts`:

1. **Change-scoped case selection (`computeComponentHash` + `selectCasesForChange`):** Hash prompts, tools, models, and configs so targeted PRs prioritize affected cases instead of re-running untouched areas blindly.
2. **Adaptive run budgeting (`loadResultsHistory` → `appendSuiteToHistory` → `analyzeCaseFlakiness` → `planCaseRunBudget` / `runAdaptiveCase`):** Spend more trials on historically flaky cases and fewer on rock-solid ones—getting higher statistical signal per token dollar.
3. **Silent provider drift detection (`detectProviderDrift`):** Even when your Git SHA has not changed, model providers quietly ship weight updates, routing shifts, or context-window changes. Combine `detectProviderDrift(history, currentObservation, { minStableBaselineRuns: 5, zThreshold: 1.96 })` with the Chapter 4 `served_model_matches` assertion (`allowDateSuffix`, `disallowContextTrim`) to catch silent degradation the morning after a provider change.

#### Pushing Eval Telemetry to Production Dashboards

Keep your evaluation verdicts next to your live production metrics so regressions and latency/cost spikes appear on one timeline:
- **OpenTelemetry:** `exportSuiteReportToOtel(report)` / `pushOtelReport(report, opts)`
- **Langfuse:** `exportSuiteReportToLangfuse(report)` / `pushLangfuseReport(report, opts)`

---

### 8.4 The 3-Level Adoption Ladder & Playbook Wrap-Up

Do not try to roll out Dual-QA calibration, Stryker mutation testing, and adaptive nightly budgets on Day 1. Adopt the kit incrementally using the built-in scaffolder:

| Level | Scaffold Command | What Ships | Target Milestone |
| :---: | :--- | :--- | :--- |
| **Level 1** | `npx --no-install agent-eval init --level=1` | Deterministic trajectory tests (`evals/agent.eval.test.ts`), `$0` PR workflow | **Day 1:** Stop silent empty successes and unverified writes from merging |
| **Level 2** | `npx --no-install agent-eval init --level=2` | Fault recovery (`timeout_after_commit`, `concurrent_modification`), Wilson gate, unrecorded `evals/canary.eval.test.ts`, `eval.config.ts`, `golden_cases.csv` | **Week 2:** Prove recovery under chaos + pair real prod traces |
| **Level 3** | `npx --no-install agent-eval init --level=3 --pre-commit` | Rubric judge + Dual-QA calibration, `RunBudget` stall guards, `.githooks/pre-commit` secret scan, nightly statistical schedule + drift monitoring | **Week 4:** Full closed-loop production evaluation & governance |

Use the companion tools alongside this Playbook as your team scales:
- **Hands-on tutorial:** `starter-kit/examples/tutorial/` (3 interactive Vitest lessons for developers, QA, and managers)
- **Sample-size planner:** `starter-kit/tools/wilson-calculator.html` (zero-dependency browser calculator for Wilson bounds, `pass^k`, and `N`)
- **Pre-flight review:** `docs/The_10_Point_Production_Agent_Pre_Flight_Checklist.pdf`

#### The Eight Rules That Keep Production Agents Honest

1. **Assert on state and trajectory, not just final prose** (Chapters 1, 2 & 4).
2. **Label `N=3–5` honestly as a flakiness detector**; reserve `N=20–35+` and 95% Wilson lower bounds for statistical release claims (Chapter 3).
3. **Inject real infrastructure chaos**—especially `timeout_after_commit` with stacked retries and `concurrent_modification`—and assert on state deltas (Chapter 5).
4. **Never bulk re-record cassettes blindly**: isolate the commit, inspect the semantic diff with a one-sentence contract rationale, re-run mutants, keep an unrecorded canary suite, and enforce per-gate kill-rate floors (Chapter 5).
5. **Pair every deterministic gate with ≥1 anonymized real production failure trace** and require pre-fix red proof (Chapter 6).
6. **Put judges behind a `$0` deterministic funnel**, gate rubric merges on repeat-consistency + empirically calibrated logprob margins (with non-logprob fallback for providers like Anthropic), and calibrate against blind Dual-QA κ (Chapter 7).
7. **Protect eval files against tampering** in CI (`protect-eval-files: 'true'`, `CODEOWNERS`) and fail closed on empty suites or missing directories (Chapters 5 & 8).
8. **Stop loops with progress-delta stall guards** (`maxStepsWithoutProgress`) and monitor nightly for silent provider drift—because a counter that only measures activity will happily watch your agent burn budget in circles (Chapter 8).
