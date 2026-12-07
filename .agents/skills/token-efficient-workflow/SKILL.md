---
name: token-efficient-workflow
description: >-
  Workflow for minimizing token consumption during large refactors, test-fix
  loops, PDF/MCP research, and long sessions. Use when working on multi-file
  changes, running Playwright/unit test suites, or when context exceeds 150K.
---

# Token-Efficient Workflow

## 1. Subagent Isolation Patterns

### Pattern A: `test-verifier` (Define & Reuse)
When running iterative build/test/fix loops (e.g. Playwright, Vitest, Pytest),
keep noisy stack traces and repeated file reads out of the main context by
defining a dedicated subagent:

```text
define_subagent(
  Name="test-verifier",
  Description="Runs tests/builds, inspects failures, applies targeted fixes, and returns a concise pass/fail summary.",
  EnableWriteTools=true,
  SystemPrompt="Run tests with concise output (--reporter=list or | tail -n 80). Locate failures with rg -n, read <=150-line slices, fix, re-run, and report only root cause + final status."
)
```

### Pattern B: `research` / `caveman-explore` for Discovery & PDFs
- For multi-file codebase orientation, use `research` (or `caveman-explore`) and
  request `path:line` citations only.
- For PDFs, extract text once to `<artifact_dir>/scratch/<name>.txt` (e.g., via
  `pdftotext` or Python `pypdf`) and query with `rg -n` instead of calling
  `read_file` on the PDF multiple times.

## 2. Batching & Output Hygiene
- Combine multiple edits to the same file into one `edit_file` call with `Edits`.
- For large data files (>300 lines), generate or transform them with a short
  Python/Node script rather than streaming 30 KB `write_file` payloads.
- For `call_mcp_tool`, always set `limit <= 25` and request only needed fields.

## 3. Session & Cache Discipline
- When `PreInvocation` warns that context crossed 180K tokens, run `/compact`
  before starting the next sub-task, or open a new session.
- Keep the same model for the duration of a high-context session (>100K) to
  preserve prompt cache hits.
- Pair with `/caveman` when doing pure implementation to cut output tokens.
