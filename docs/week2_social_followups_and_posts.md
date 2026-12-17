# Week 2+ Social Execution Kit: Reddit Follow-Ups, Wave 3 Posts & LinkedIn

Ready-to-paste copy for:
1. **Closing the loop on unanswered Dec 4–6 Reddit replies** (and converting top practitioners into beta readers).
2. **New Reddit Wave 3 discussion posts** (`r/LLMDevs`, `r/AI_Agents`, `r/LangChain`, `r/LocalLLaMA`).
3. **Two LinkedIn posts** (Build-in-Public fault-test breakdown + EM/Tech-Lead CI math & cost hook) with first-comment links.

---

## 1. Tailored Reddit Follow-Up Replies & Beta-Reader Invites

> **Why do these first:** Even 10 days later, replying sends a direct inbox notification to your highest-signal practitioners without spamming the subreddit feed. Since you actually built the exact mechanisms they described (`runMutationSuite`, scrub-on-write cassettes, `check:pii`, `3-or-8` stopping, block-first triage), telling them *"your comment pushed us to build this"* is the highest-converting way to recruit your 3–5 beta readers.

### 1A. Reply to `u/RE-call` (`r/AI_Agents` — Mutation-testing deterministic gates)
* **Direct comment link:** https://www.reddit.com/r/AI_Agents/comments/1yafynj/why_running_an_ai_agent_test_once_is/19tn0hxpihjz6/
* **Their point:** *"One gap on the blocker side: a deterministic gate that has only ever been seen green is not evidence yet... make the tool return `[]` on purpose and confirm the read-back check goes red."*

```markdown
Sorry for the late reply—was heads-down building, partly because this comment stuck in my head all week.

>"a deterministic gate that has only ever been seen green is not evidence yet... fail in its own assertion, not in an import error or a timeout."

We ended up wiring a dedicated broken-agent mutation runner (`runMutationSuite`) directly into our TypeScript harness around that exact rule: every gate has to kill its paired fault-injected mutant (`200 OK` with `[]`, `timeout_after_commit` blind retry, PII leak, max-step loop) and fail in its own assertion ID—otherwise the suite treats the gate itself as unverified.

We also separated author-written synthetic mutants from real frozen incident traces so we don't fool ourselves with tests coupled to our own mocks.

Since your comment directly shaped that module—would you be open to me DMing you a link/zip to tear apart the early draft? Brutal feedback welcome.
```

---

### 1B. Reply to `u/NeuralNomad87` (`r/ArtificialInteligence` — Cassette scrub-on-write & schema rot)
* **Direct comment link:** https://www.reddit.com/r/ArtificialInteligence/comments/1yag0ni/why_running_an_ai_agent_test_once_is/19tlmic64j284/
* **Their point:** *"Two things bit us: tokens and auth headers ending up in the recordings (scrub on write, not on read), and cassettes going stale when a tool's response schema changed."*

```markdown
Late thank-you on this—"scrub on write, not on read" plus failing fast when a recorded cassette violates the current Zod schema saved us from two nasty traps over the past week.

We ended up implementing both in our TypeScript cassette recorder (`redactTrace` before serialization + a CI `check:pii` fixture gate scanning `test_cases/` and `cassettes/` so an unredacted token, email, or card number breaks the PR immediately, plus schema validation on replay).

Quick follow-up question: when a tool's response schema *legitimately* evolves, do you re-record affected cassettes selectively in CI/locally, or run a migration script over the JSON fixtures? (Also happy to share our starter kit repo/draft if you ever want to compare setups!)
```

---

### 1C. Reply to `u/Deynekin` (`r/AI_Agents` — "Block first, then classify" flaky triage)
* **Direct comment link:** https://www.reddit.com/r/AI_Agents/comments/1yafynj/why_running_an_ai_agent_test_once_is/19tlvs1w7eaub/
* **Their point:** *"Block first, then classify... Quarantine only earns its place after the classification, and even then it is debt, not a resolution."*

```markdown
"Quarantine only earns its place after the classification, and even then it is debt, not a resolution"—that is going verbatim into our engineering playbook (with credit if you want it!).

We just finished coding the `releaseGate` + `triage` flow in TypeScript around that exact sequence: any anchor flip blocks the PR first, triggers a 3+2 / sequential classification run to separate hard regression from owned flake, and refuses silent "ignore" buckets so broken anchors can't hide inside a suite average.

We have an early beta of the playbook + Vitest starter kit ready now. Since several of the sharpest rules in there align with how you run your 14-task suite, could I send you a free copy via DM for an honest sanity check?
```

---

### 1D. Reply to `u/TyTerminater` (`r/LangChain` — Multi-tier model noise & "check the instrument first")
* **Direct comment link:** https://www.reddit.com/r/LangChain/comments/1yag07g/why_running_an_ai_agent_test_once_is/19tq6r1q69qow/
* **Their point:** *"With 5 tasks and up to 5 runs each the standard error was around 13 points, so anything under ~26 was basically noise... before I believe a surprising result I check the instrument first."*

```markdown
13-point standard error on a 5×5 grid is sobering—reading a +15 point swing and realizing later it was sampling noise (or a bug in the scorer) is a rite of passage nobody warns you about.

Requiring a change to beat baseline across >=2 model tiers before flipping it on by default is a super smart heuristic against overfitting prompts to one model's quirks. We paired McNemar's exact test (`comparePaired` on matched seeds/cases) with deterministic fault-injection replays for the exact reason you mentioned at the end: once a failure is captured as a deterministic trace replay, you need zero statistics to gate it on every PR.

Curious—when you "check the instrument first" on a surprising jump, do you have an automated sanity check on the scorer, or do you manually inspect discordant transcripts (`pass -> fail` vs `fail -> pass`)?
```

---

### 1E. Optional Quick DM / Reply to `u/Kodenstudio` (`r/AgentsOfAI`) or `u/QuanTradin` (`r/AIAgentsInAction`)
* **`u/Kodenstudio` link:** https://www.reddit.com/r/AgentsOfAI/comments/1yafx85/why_running_an_ai_agent_test_once_is/19tljpl5vgz8i/
* **`u/QuanTradin` link:** https://www.reddit.com/r/AIAgentsInAction/comments/1yafzu7/why_running_an_ai_agent_test_once_is/19tl8na7fjlj6/

```markdown
Hey! Quick follow-up to our thread last week on empty-payload oracles and side-effect checks for multi-step agents. We just wrapped up the first working version of our TypeScript trajectory + fault-injection harness (zero API keys for PR checks, catches `200 OK []` hallucinations and `timeout_after_commit` duplicate writes in ~8ms).

Not selling anything—looking for 2–3 engineers who've actually been burned by silent exits in prod to poke holes in the early draft. Mind if I send it over?
```

---

## 2. New Reddit Posts (Wave 3)

> **Target subreddits:** Prioritize **`r/LLMDevs`** and **`r/LocalLLaMA`** (neither has seen Waves 1–2 yet), plus **`r/AI_Agents`** and **`r/LangChain`**. Keep links out of the main post body so spam filters don't bury the thread; share the free calculator or checklist only in comments if someone asks.

### Option 2A (Recommended First): "Who tests the agent tests?"
**Title:** A deterministic AI agent eval that has only ever been green isn't evidence yet. How do you "test the tests"?

```markdown
Over the past couple of weeks, after talking with ~35 engineers running tool-calling agents in production, we rebuilt our CI eval setup from scratch.

The biggest trap we ran into wasn't model variance—it was **vacuous green checks**:
- An assertion checking that "no error was thrown" while the lookup tool returned `200 OK` with `[]` and the agent confidently hallucinated a confirmation.
- A retry test that passed against a clean 500 mock, while in prod the write actually committed on the server *before* timing out on the client (`timeout_after_commit`), causing duplicate mutations.
- Recorded tool/LLM cassettes quietly going stale after a tool's schema changed—or leaking auth tokens/PII into git fixtures.

Here is the 3-part architecture we converged on to keep PRs at **$0 and < 2 seconds** without trusting blind green builds:

1. **Mutation-test every deterministic gate ("kill the mutant"):** Every new eval check (`no_silent_empty_success`, `read_back_after_write`, `max_steps`, PII redaction) has to run against a deliberately broken fault-injected trace and fail *in its own assertion*—not an import error or generic timeout. If a gate hasn't killed its paired mutant, its green doesn't count.
2. **Scrub-on-write cassettes + schema validation on replay:** Record tool and model turns keyed by `(model, promptHash, toolsetHash, input)`, scrub PII/secrets *before* writing to disk, and fail the replay if a recorded payload no longer validates against the current Zod tool schema.
3. **Split CI (`$0` PR gate vs. `3-or-8` sequential nightly):** PRs only run deterministic fault-injection, schema, PII, and cassette regression checks ($0 API cost). Live model sampling runs nightly using `3-or-8` sequential stopping (stop at `3/3` or `0/3`, expand to `8` only when mixed—cutting stable-case token spend by **62.5%** vs. fixed `N=8`) paired with McNemar tests on discordant cases.

Two questions for teams running agent evals in CI right now:
1. How do you verify a new eval rule or judge rubric actually catches the failure mode you wrote it for (especially without overfitting tests to your own synthetic mocks)?
2. When a tool contract changes, how do you handle cassette/fixture drift without developers just blindly re-recording broken behavior as the new golden baseline?
```

---

### Option 2B (Follow-Up Wave / Alternate): The LLM-as-a-Judge Calibration Trap
**Title:** Before putting an LLM-as-a-judge in CI, do two humans on your team even agree on pass/fail?

```markdown
Whenever a team can't test an agent step with a clean DB state diff or Zod schema check, the default move is adding an LLM-as-a-judge prompt and gating CI on "> 85% score."

The problem we keep seeing: teams optimize the judge prompt or swap judge models without ever checking the **human agreement ceiling**.

If two engineers or QA reviewers independently grade 50 real production traces against your rubric and only agree at Cohen's κ = 0.45 because the rubric itself is ambiguous on edge cases (e.g., partial tool data, polite abstentions, hedged answers), an LLM judge reporting 92% pass rate isn't measuring quality—it's just amplifying rubric noise.

When we wired judge calibration into our eval kit this week, we forced two rules:
1. **Deterministic state & trajectory gates always run first.** If `lookup_order` returned `[]` and the agent claimed a refund was issued, no LLM judge gets a vote—that's a hard deterministic fail.
2. **No synthetic κ claims.** For open-ended responses that *do* need a rubric judge, two humans blindly label a 50-trace sample first to establish human-human κ, and the judge has to clear a κ threshold against that consensus before it's allowed to block a release gate.

Curious how others handle the non-deterministic / subjective slice of agent behavior:
- Are you calibrating LLM judges against blind human labels, using pairwise comparisons instead of binary rubrics, or avoiding LLM-as-a-judge in blocking CI altogether?
```

---

## 3. Ready-to-Publish LinkedIn Posts

> **LinkedIn best practice:** Keep external links out of the main post body (or add them after 10 minutes / in Comment #1) so feed reach isn't throttled, and paste the **First Comment** immediately after publishing.

### LinkedIn Post 3A (Publish First — Build-in-Public Proof + Concrete Output)

```text
When traditional backend code breaks, you get a stack trace and an HTTP 500.
When a tool-calling AI agent breaks, it fails politely, grammatically, and silently.

Over the past two weeks, after analyzing 35+ real practitioner post-mortems, I built a zero-API-key fault-injection harness in TypeScript to reproduce the silent bugs that standard "final-text" evals miss.

Here is what happens when you inject real production faults into a Refund Support Agent (runs locally in 8ms, $0 API spend):

1. Happy Path Refund -> PASS (6 steps, 1 refund, 1 email)
2. Lookup returns 200 OK with empty [] (naive agent) -> CAUGHT BUG (hallucinated refund confirmation on 0 records)
3. Lookup returns 200 OK with empty [] (guarded agent) -> PASS (abstained & asked user to verify order ID; 0 writes)
4. Write times out on client AFTER server commit (naive retry) -> CAUGHT BUG (created 2 duplicate refunds for 1 intent)
5. Read-back before retry + PII redaction -> PASS (1 refund via status check + idempotency; 6 PII tokens scrubbed on write)

Three takeaways if your agents have write access to APIs or databases:

1. Define "pass" by external state deltas, not polite prose.
If an agent didn't verify the state change via a read-back or deterministic contract, a confident final message is a liability.

2. Treat client timeouts on mutations as `unknown`, never `error`.
Blindly retrying a timed-out POST without a deterministic idempotency key (no attempt timestamp!) and a read-back check is the #1 cause of duplicate transactions.

3. Split your CI into $0 PR blockers and sampled nightly gates.
You don't need an expensive LLM-as-a-judge on every PR to catch empty-payload hallucinations, schema drift, or duplicate writes. Deterministic fault injection + scrubbed cassette replay runs in milliseconds.

How is your team currently testing tool-calling agents before merging prompt or harness changes?

(Dropping our free 1-page 10-Point Production Agent Pre-Flight Checklist and interactive pass-rate calculator in the comments 👇)
```

**First Comment for LinkedIn Post 3A:**
```text
Two free resources we put together from this research (no login required for the calculator):

1. Interactive Agent Pass-Rate & Wilson Confidence Calculator (check sample sizes, v1-vs-v2 comparisons & CI token spend):
https://benkoa.github.io/ai-toolkit-evaluation/wilson-calculator.html

2. The 10-Point Production Agent Pre-Flight Checklist (free 1-page PDF):
https://drinupages.gumroad.com/l/agent-preflight-checklist
```

---

### LinkedIn Post 3B (Publish 2–3 Days Later — Tech Lead / EM Cost & Reliability Hook)

```text
4 out of 5 passing runs in CI feels like an 80% reliable AI agent.
Statistically, its 95% Wilson confidence floor is 37.6%.

On the flip side, running every golden test case 10–20 times on every pull request destroys CI speed and blows up your token budget.

Here is the middle ground that actually works in production CI:

1. Never use multi-run sampling for deterministic bugs.
Duplicate writes on timeout, `200 OK` empty-payload hallucinations, runaway step loops, and leaked PII in traces should be caught by 1/1 fault-injection unit gates on every PR ($0 token cost, < 2 seconds).

2. Use `3-or-8` sequential stopping for live capability gates.
Run a scenario 3 times first:
- If it goes `3/3` or `0/3`, stop early.
- Only expand to `8` runs when the initial 3 are mixed (`2/3` or `1/3`) to separate a real regression from owned flakiness.
On stable suites, sequential stopping cuts live eval token bills by 62.5% compared to fixed N=8 runs.

3. Gate on per-case non-regression, not just suite averages.
On a 15-case golden suite, a single broken core workflow only moves the suite average by ~6.7 points—small enough to hide inside normal LLM sampling noise unless every previously passing anchor case is protected by a hard block-first rule.

4. Mutation-test your eval gates.
An eval assertion that has only ever been green isn't proven yet. Inject the fault on purpose and watch the gate turn red before you trust it to protect production.

Are you running multi-sample agent evals on a nightly schedule, on every PR, or still figuring out the CI budget trade-off?
```

**First Comment for LinkedIn Post 3B:**
```text
If you want to run the exact Wilson lower-bound math on your own eval pass counts (e.g., 3/3 vs. 4/5 vs. 18/20) or estimate nightly CI token spend, here's the free browser calculator we built:
https://benkoa.github.io/ai-toolkit-evaluation/wilson-calculator.html
```

---

## 4. Recommended 5-Day Rollout Schedule

| Day | Channel | Action | Goal |
|---|---|---|---|
| **Today (Day 1)** | Reddit Comments / DMs | Post **1A–1D** replies (`u/RE-call`, `u/NeuralNomad87`, `u/Deynekin`, `u/TyTerminater`) + **1E** DM | Lock in 2–4 beta readers for the Starter Kit & Playbook |
| **Day 2 (Morning/Midday)** | LinkedIn | Publish **LinkedIn Post 3A** + First Comment links | Drive Checklist downloads, calculator traffic & EM/builder comments |
| **Day 2 (Afternoon)** | Reddit (`r/LLMDevs` & `r/AI_Agents`) | Publish **Reddit Wave 3 — Option 2A** (*"Who tests the agent tests?"*) | Spark deep practitioner thread in a fresh high-signal sub (`r/LLMDevs`) |
| **Day 3** | Reddit (`r/LangChain` or `r/LocalLLaMA`) | Cross-adapt **Option 2A** (for `r/LocalLLaMA`, mention local-model A/B variance across quant/size tiers) + reply to Day 2 comments | Expand discovery funnel without duplicate spam |
| **Day 5** | LinkedIn (+ optional Reddit) | Publish **LinkedIn Post 3B** (*`4/5` trap & `3-or-8` stopping*) and/or **Reddit Option 2B** (*LLM-as-a-Judge calibration*) | Second touchpoint leading straight into Gumroad launch week |
