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
Stop testing AI agents like static chatbots. Catch silent 200 OK failures, prevent duplicate-write retries, verify multi-step tool trajectories, and gate CI with statistical confidence.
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
- Your eval passes **1 out of 1** in CI—yet a 70% reliable agent still passes on the first try 70% of the time.

**The Production Agent Testing Kit** gives you both the practitioner playbook and the drop-in TypeScript harness to catch these failures before your users do.

---

### What's Inside

#### 1. The Playbook (PDF)
- **Why agents break differently:** The 5 silent failure modes in tool-calling loops.
- **Designing test cases:** How to bootstrap from real failures instead of useless synthetic happy paths.
- **The statistics of "does it work?":** Wilson score confidence intervals, `pass@k` vs. `pass^k`, the 3+2 flaky-task rule, and why a single green run proves almost nothing.
- **Trajectory testing:** Verifying the decision graph, intermediate tool statuses (`ok`, `empty`, `error`, `unknown`), and read-back-after-write invariants.
- **CI/CD & cost control:** Tiered PR checks ($0 deterministic assertions in < 1s) vs. nightly probabilistic runs.

#### 2. The TypeScript Trajectory Eval Harness (Tier 2 & 3)
Zero-bloat, Vitest + Zod starter kit ready to drop into your repo:
- `assertFollowedTrajectory()` — Exact or subsequence tool-path checks + `maxSteps` loop ceiling.
- `assertNoSilentEmptySuccess()` — Catches `200 OK` empty/error payloads when the agent still claims success.
- `assertReadBackAfterWrite()` & `assertWriteIdempotency()` — Blocks unsafe ghost retries on timed-out mutations.
- `assertValidToolSchemas()` — Strict Zod validation on intermediate tool arguments.
- `assertNoEmptyFinishReason()` — Catches reasoning-model token exhaustion.
- `wilsonScoreInterval()` & `evaluateMultiRun()` — Gate releases on the 95% Wilson lower bound, not luck.
- `captureAgentFailure()` — **1-click "Failure-to-Test" middleware** that serializes broken production traces into Git-ready regression JSON files.
- **Collaborative Curation Parser** — Let PMs and QA add golden cases in `golden_cases.md` or `golden_cases.csv` (Google Sheets) and run them straight in Vitest.
- **GitHub Actions CI Recipe** — Pre-configured workflow for fast PR gating.

---

### Who This Is For
- Full-stack & AI engineers shipping multi-step agents with external tool calls (DB writes, APIs, RAG).
- Tech leads tired of "prompt regression whack-a-mole" and slow, expensive LLM-as-a-judge CI suites.
- Teams bridging developers (TypeScript assertions) with PMs/QA (Markdown/CSV golden sets).

### Who This Is NOT For
- People looking for a generic "100 ChatGPT prompts" PDF.
- Teams only building simple single-turn text summarizers with no tool calls.
```

---

### Pricing Tiers (Gumroad "Versions")

| Version Name | Launch Price | Regular Price | What They Get |
|---|---|---|---|
| **Tier 1: The Playbook** | **$39** | $49 | Full Practitioner PDF Playbook + 10-Point Pre-Flight Checklist + Sample-Size Cheat Sheet |
| **Tier 2: Complete Starter Kit** *(Default / Recommended)* | **$79** | $99 | Everything in Tier 1 + Full TypeScript Trajectory Harness (`src/`, `tests/`, `test_cases/`, GitHub Actions CI workflow) |
| **Tier 3: Team & Commercial Bundle** | **$129** | $149 | Everything in Tier 1 & 2 + Commercial Multi-Seat License + PM/QA Collaborative Curation Templates (`golden_cases.md`/`.csv`) + Priority Q&A |

### Category & Tags (Discoverability)
- **Category:** Software Development / Programming
- **Tags:** `ai-agents`, `llm-evals`, `typescript`, `testing`, `vitest`, `ai-engineering`

### Receipt / Post-Purchase Message
```
Thanks for grabbing The Production Agent Testing Kit!

Quickstart (5 minutes):
1. Unzip the starter-kit folder (if you grabbed Tier 2 or 3).
2. Run: `npm install && npm test`
3. Start with `test_cases/golden_cases.md` to add your first 5 failure-driven scenarios.

Hit reply to this email anytime if you run into a tricky agent failure mode—I read every message.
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
