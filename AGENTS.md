---
description: Token-efficiency rules for coding, research, testing, and context hygiene.
---

# Token-Efficiency Rules

1. **Delegate Heavy Work to Subagents**
   - **Exploration / multi-file surveys / PDF extraction / web research**: Delegate to `research` (or `caveman-explore`). Keep only the concise summary in main context.
   - **Test-fix loops & noisy builds** (Playwright, Jest, Vitest, Pytest): Delegate to a `self` subagent so raw logs and iterative reads stay out of the main context.
   - **Large data/content generation** (>300 lines): Delegate or write via script rather than streaming massive inline `write_file` payloads in a bloated session.

2. **Economical File Reading & Editing**
   - Always locate symbols with `rg -n` before calling `read_file`.
   - Read ≤150-line slices (`StartLine`/`EndLine`); never read whole files >250 lines or >20 KB.
   - Do not re-read a file already in context unless you edited it.
   - Batch multiple edits to the same file into a single `edit_file` call using `Edits`.
   - Never re-read raw PDFs repeatedly; extract text to a scratch `.md`/`.txt` file once and search with `rg`.

3. **Bound Command & MCP Outputs**
   - Cap test/search output (`--reporter=list`, `-q`, `| tail -n 80`, `-maxdepth`).
   - Pass tight `limit` (≤25) and field filters to `call_mcp_tool`.

4. **Context & Cache Hygiene**
   - Run `/compact` when context exceeds ~180K tokens, or start a fresh session for a new/small task.
   - Avoid switching models mid-session once context exceeds 100K tokens (breaks prompt cache and bills full uncached input).
