# Gumroad Listing Copy — Ready to Paste

---

## 1. Main Product: The Production Agent Testing Kit

### Name
```
The Production Agent Testing Kit: Playbook & TypeScript Trajectory Harness
```

### Custom URL Slug
```
agent-testing-kit
```
*(Resulting URL: `gumroad.com/l/agent-testing-kit`)*

### Summary (Short pitch shown in the sidebar / checkout card — max ~200 chars)
```
Stop testing AI agents like static chatbots. Attribute failures across tools/RAG/prompts, import OTel/Langfuse/LangSmith traces, calibrate judges, and gate CI on pass^k & Wilson CIs.
```

### Call to Action Button
```
Get the Kit
```

### Description (Full Sales Page Copy)
```markdown
When traditional software breaks, you get a stack trace and an HTTP 500.
When a multi-step AI agent breaks, it fails politely, grammatically, and silently.

- A tool returns **200 OK with an empty `[]` payload**—and the agent confidently hallucinates an answer built on nothing.
- A write tool **times out on the client** after the server already processed it—so the agent retries and creates **two orders for one intent**.
- A reasoning model **burns its entire token budget thinking** and returns empty text (`finish_reason: "length"`).
- Your eval passes **1 out of 1** in CI—yet an 80% reliable agent drops to **51% `pass^3` consistency** across repeated customer runs.
- Your eval score drops 12%—and nobody knows whether to fix the **prompt, retrieval index, tool contract, or model**.

**The Production Agent Testing Kit** gives you both the practitioner playbook and the zero-bloat TypeScript harness (`zod`-only runtime, Vitest-ready) to catch, attribute, and gate these failures before your users do.

---

### What's Inside

#### 1. The Playbook & Interactive Statistical Calculator
- **Why agents break differently:** The 5 silent failure modes in tool-calling loops and side-effecting workflows.
- **Dataset-first bootstrapping:** Turning real production incidents and traces into PII-redacted golden sets (with deterministic `dev` vs. `heldout` splits to catch prompt overfitting).
- **The statistics of "does it work?":** Wilson score confidence intervals, unbiased $\tau$-bench `pass^k` vs. `pass@k`, paired A/B McNemar tests, sequential `3-or-N` early stopping, and the interactive `wilson-calculator.html` planner.
- **Trajectory, state & fault-injection testing:** Verifying intermediate tool contracts (`ok`, `empty`, `error`, `unknown`), database state diffs, and idempotent retries under injected timeouts/rate-limits.
- **Calibrated `$0`-first tiered grading:** Why raw LLM-judge agreement lies, how to short-circuit `$0` deterministic gates first, and how to calibrate judges with Dual-QA Cohen's $\kappa$ and bias diagnostics.

#### 2. The TypeScript Trajectory & Statistical Eval Harness (Tier 2 & 3)
Zero-bloat TypeScript package (`zod` is the only runtime dependency) with clean subpath exports (`/assertions`, `/stats`, `/faults`, `/pipeline`, `/compare`, `/adapters`, `/judge`, `/report`):
- **Trajectory & State Assertions (`assertions`, `harness`, `faults`):**
  - `assertFollowedTrajectory()`, `assertNoSilentEmptySuccess()`, `assertReadBackAfterWrite()`, `assertWriteIdempotency()`, `assertValidToolSchemas()`, `assertNoEmptyFinishReason()`.
  - `FaultInjector` (`timeout_after_commit`, `empty_result`, `malformed_result`, `rate_limited`, `expired_credential`), `FakeRecordStore`, `SideEffectLedger`, and stratified mutation testing (`evaluateStratifiedMutationSuite`) to *test your tests*.
- **Actionable Root-Cause Attribution (`attributeFailure`, `report`):**
  - Automatically buckets every failed run into **`retrieval_context`**, **`tool_contract`**, **`trajectory_loop`**, **`model_truncation`**, **`guardrail_budget`**, or **`rubric_or_prompt`** with concrete next-fix guidance in HTML, Markdown, JSON, and JUnit XML reports.
- **Observability Trace-to-Test Importers (`adapters`, `pipeline`):**
  - `fromOtelTrace()`, `fromLangfuseTrace()`, and `fromLangSmithRun()` convert production traces into PII-redacted `Trace` fixtures (`redactTrace`, `scanForPii`) and draft quarantined `TestCase`s via `draftCaseFromTrace()` & `captureAgentFailure()`.
- **`$0`-First Tiered Grader & Judge Calibration (`tiered-grader`, `judge`):**
  - `evaluateTiered()` cascades `$0` trace/state → `$0` schema/pattern/PII → `cheap_judge` → `strong_judge`, skipping LLM judge spend whenever deterministic checks fail.
  - Built-in anti-self-preference check (`validateGraderIndependence`), blind Dual-QA HTML labelling UI (`prepare-qa-labelling.ts`), chance-corrected Cohen's $\kappa$ ceiling calibration (`calibrateJudgeWithDualQa`), plus **verbosity correlation**, **format-perturbation**, and **pairwise position-swap** bias checks.
- **Statistical Release Gates & Drift Detection (`stats`, `compare`, `history-and-budgeting`):**
  - `releaseGate()`, `comparePaired()` (paired bootstrap + exact McNemar), unbiased `passToTheK()` / `suitePassToTheK()`, `overfitSignal()` (`dev` vs. `heldout` gap), `RunBudget` spend/step caps, change-impact test selection (`--changed-only`), and nightly `detectProviderDrift()`.
- **Collaborative PM/QA Curation & CI Recipes:**
  - Edit golden cases in `golden_cases.csv` (Google Sheets / Excel) synced to `golden_cases.md`, plus pre-wired `ci:pr` and `ci:nightly` scripts (`--enforce-gate`).

---

### Who This Is For
- Full-stack & AI engineers shipping multi-step agents with external tool calls (DB writes, payment/support APIs, RAG).
- Teams that already have tracing (OpenTelemetry, Langfuse, LangSmith) and need a local, zero-lock-in CI merge gate that turns real failures into regression tests.
- Tech leads tired of "prompt regression whack-a-mole," uncalibrated LLM judges, and flaky 1-run evals.
- Cross-functional teams bridging Engineering (TypeScript/Vitest contracts) with PM & QA (CSV/Markdown golden sets + blind Dual-QA judge calibration).

### Who This Is NOT For
- People looking for a generic "100 ChatGPT prompts" PDF.
- Teams only building simple single-turn text summarizers with no tool calls.
```

---

### Pricing Tiers (Gumroad "Versions")

| Version Name | Launch Price | Regular Price | What They Get |
|---|---|---|---|
| **Tier 1: The Playbook & Calculator** | **$39** | $49 | Full Practitioner PDF Playbook + Interactive `wilson-calculator.html` (`pass^k` & Sample-Size Planner) + 10-Point Pre-Flight Checklist |
| **Tier 2: Complete Starter Kit** *(Default / Recommended)* | **$79** | $99 | Everything in Tier 1 + Full TypeScript Eval Harness (`src/`, `tests/`, `scripts/`, OTel/Langfuse/LangSmith importers, failure-layer attribution, tiered grader, judge calibration & bias checks, PR/Nightly CI gates) |
| **Tier 3: Team & Commercial Bundle** | **$129** | $149 | Everything in Tier 1 & 2 + Commercial Multi-Seat License + PM/QA Golden Curation Workflow (`golden_cases.csv`/`.md` + Dual-QA Judge Labelling UI) + Priority Q&A |
| **Optional Add-On: Live Team Trace-to-CI Workshop** | **$1,500** | $2,500 | Everything in Tier 3 + 2-hour live engineering workshop converting 15–20 of your real production traces into a calibrated, merge-gated CI regression suite |

### Category & Tags (Discoverability)
- **Category:** Software Development / Programming
- **Tags:** `ai-agents`, `llm-evals`, `typescript`, `testing`, `vitest`, `opentelemetry`, `ai-engineering`

### Receipt / Post-Purchase Message
```
Thanks for grabbing The Production Agent Testing Kit!

Quickstart (5 minutes):
1. Unzip the starter-kit folder (if you grabbed Tier 2 or 3).
2. Run: `npm install && npm run ci:pr`
3. Open `reports/eval-report.html` and `tools/wilson-calculator.html` in your browser.
4. Import your first real traces with `fromOtelTrace` / `fromLangfuseTrace` / `fromLangSmithRun` or add cases in `test_cases/golden_cases.csv` (`npm run golden:sync`).

Hit reply to this email anytime if you run into a tricky agent failure mode or want to book a live Trace-to-CI team workshop—I read every message.
```

---

## 2. Free Lead Magnet: The 10-Point Pre-Flight Checklist

### Name
```
The 10-Point Production Agent Pre-Flight Checklist (Free PDF)
```

### Custom URL Slug
```
agent-preflight-checklist
```

### Pricing
```
$0+ (Pay what you want, minimum $0)
```
*(Enable email collection so buyers join your launch list.)*

### Summary
```
A 1-page production readiness gate for AI agents with live API and database access. Catch duplicate-write retries, silent 200 OK failures, and runaway token loops before you ship.
```

### Description
```markdown
Before you grant an AI agent write access to your database, payment APIs, or customer emails, run it through this **1-page, field-tested safety and evaluation gate**.

Synthesized from real production post-mortems across engineering teams, it covers:
1. **Write-Side Idempotency Keys** (preventing duplicate charges on timeouts)
2. **Strict Argument Schema Validation** (blocking placeholder hallucinations like `"N/A"`)
3. **Hard Max-Step Execution Bounds** (stopping runaway overnight token loops)
4. **Silent Swallowing Audit** (catching `200 OK` empty payloads)
5. **Upstream Timeout & Fallbacks**
6. **Context Poisoning Defense**
7. **Multi-Run Statistical Sampling ($N \ge 3$)**
8. **Anchor Non-Regression Gate**
9. **Trajectory Sequence Verification**
10. **1-Click "Failure-to-Test" Logging**

Free to download—just enter `$0` at checkout.
```
