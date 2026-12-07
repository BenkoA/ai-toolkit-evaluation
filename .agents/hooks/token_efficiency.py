#!/usr/bin/env python3
"""Antigravity token-efficiency lifecycle hook.

Implements:
1. PreToolUse (read_file): blocks redundant re-reads (>2x without edits) and
   unbounded reads on large files (>250 lines or >20 KB).
2. PreToolUse (edit_file|write_file): invalidates read-cache for modified paths
   so subsequent reads are allowed.
3. PreToolUse (run_command): blocks unbounded test/search/dump commands that
   lack output caps or quiet flags.
4. PreToolUse (call_mcp_tool): warns/blocks list/search MCP calls without a
   tight limit.
5. PreInvocation: monitors transcript context size and mid-session model
   switches, injecting a concise systemMessage when thresholds are crossed.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

MAX_READ_LINES_UNBOUNDED = 250
MAX_READ_BYTES_UNBOUNDED = 20_000
MAX_REDUNDANT_READS = 2
CONTEXT_THRESHOLDS = (180_000, 250_000, 350_000)
MODEL_SWITCH_WARN_CTX = 100_000

NOISY_TEST_RE = re.compile(r"\b(playwright|pytest|vitest|jest|npm\s+test|pnpm\s+test)\b")
TEST_BOUND_RE = re.compile(r"(--reporter|--grep|-k\s|-q\b|--quiet|\|\s*(tail|head)\b)")
UNBOUNDED_CAT_RE = re.compile(r"^\s*cat\s+([^\s|;&]+)\s*$")
UNBOUNDED_FIND_RE = re.compile(r"^\s*find\b")
FIND_BOUND_RE = re.compile(r"(-maxdepth|\|\s*(head|tail)\b)")


def state_file_for(conversation_id: str) -> Path:
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "_", conversation_id or "default")
    return Path(f"/tmp/agy_token_eff_{safe_id}.json")


def load_state(conversation_id: str) -> dict:
    p = state_file_for(conversation_id)
    if p.exists():
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"reads": {}, "warned_thresholds": [], "last_model": None}


def save_state(conversation_id: str, state: dict) -> None:
    p = state_file_for(conversation_id)
    try:
        p.write_text(json.dumps(state), encoding="utf-8")
    except Exception:
        pass


def deny(reason: str) -> dict:
    return {"decision": "deny", "reason": reason}


def allow() -> dict:
    return {"decision": "allow"}


def handle_read_file(args: dict, state: dict) -> dict:
    path = args.get("Path") or args.get("path") or ""
    if not path:
        return allow()

    start = args.get("StartLine")
    end = args.get("EndLine")
    has_range = start is not None or end is not None

    # 1. Redundant read check
    key = f"{path}:{start}:{end}"
    count = state["reads"].get(key, 0)
    if count >= MAX_REDUNDANT_READS:
        return deny(
            f"Token guard: '{os.path.basename(path)}' (range {start}-{end}) was already read "
            f"{count}x in this session without intervening edits. Reuse the content already in context "
            f"or use `rg -n` to locate a specific symbol."
        )

    # 2. Unbounded read check on large files
    if not has_range and os.path.isfile(path):
        try:
            size = os.path.getsize(path)
            if size > MAX_READ_BYTES_UNBOUNDED:
                return deny(
                    f"Token guard: '{os.path.basename(path)}' is {size:,} bytes (>{MAX_READ_BYTES_UNBOUNDED:,}B). "
                    f"Use `rg -n` to locate the target block, then call `read_file` with StartLine/EndLine (<=150 lines)."
                )
            with open(path, "rb") as f:
                lines = sum(1 for _ in f)
            if lines > MAX_READ_LINES_UNBOUNDED:
                return deny(
                    f"Token guard: '{os.path.basename(path)}' has {lines} lines (>{MAX_READ_LINES_UNBOUNDED}). "
                    f"Locate the symbol with `rg -n` first and read a <=150-line slice."
                )
        except OSError:
            pass

    state["reads"][key] = count + 1
    return allow()


def handle_write_or_edit(args: dict, state: dict) -> dict:
    path = args.get("Path") or args.get("path") or ""
    if path:
        prefix = f"{path}:"
        state["reads"] = {k: v for k, v in state["reads"].items() if not k.startswith(prefix)}
    return allow()


def handle_run_command(args: dict) -> dict:
    cmd = (args.get("CommandLine") or "").strip()
    if not cmd:
        return allow()

    if NOISY_TEST_RE.search(cmd) and not TEST_BOUND_RE.search(cmd):
        return deny(
            "Token guard: Add an output cap or concise reporter (e.g. `| tail -n 80`, `--reporter=list`, "
            "or `-q`) so test output does not flood the context window."
        )

    m = UNBOUNDED_CAT_RE.match(cmd)
    if m:
        target = m.group(1)
        if os.path.isfile(target) and os.path.getsize(target) > MAX_READ_BYTES_UNBOUNDED:
            return deny(
                f"Token guard: Avoid `cat` on large files ({target}). Use `read_file` with StartLine/EndLine or `rg -n`."
            )

    if UNBOUNDED_FIND_RE.match(cmd) and not FIND_BOUND_RE.search(cmd):
        return deny(
            "Token guard: Bound `find` with `-maxdepth` or `| head -n 100` to avoid huge directory dumps."
        )

    return allow()


def handle_mcp(args: dict) -> dict:
    tool_args = args.get("Arguments") or {}
    if isinstance(tool_args, dict):
        limit = tool_args.get("limit")
        if isinstance(limit, int) and limit > 25:
            return deny(
                f"Token guard: MCP `limit={limit}` is high. Cap `limit <= 25` or paginate to avoid large JSON dumps."
            )
    return allow()


def read_latest_context_tokens(transcript_path: str) -> int:
    if not transcript_path or not os.path.isfile(transcript_path):
        return 0
    latest = 0
    try:
        # Read last ~64KB to find most recent LLM step quickly
        size = os.path.getsize(transcript_path)
        with open(transcript_path, "rb") as f:
            if size > 65536:
                f.seek(size - 65536)
                f.readline()
            for raw in f:
                try:
                    obj = json.loads(raw.decode("utf-8", errors="replace"))
                except Exception:
                    continue
                inp = int(obj.get("input_tokens") or 0)
                cache = int(obj.get("cache_read_tokens") or 0)
                if inp or cache:
                    latest = inp + cache
    except OSError:
        return 0
    return latest


def handle_pre_invocation(payload: dict, state: dict) -> dict:
    messages = []
    ctx = read_latest_context_tokens(payload.get("transcriptPath") or "")
    model = payload.get("modelName") or ""

    prev_model = state.get("last_model")
    if prev_model and model and model != prev_model and ctx >= MODEL_SWITCH_WARN_CTX:
        messages.append(
            f"[Token Guard] Model switched ({prev_model} -> {model}) at ~{ctx:,} context tokens. "
            f"This invalidates prompt cache and bills full uncached input. Prefer keeping one model per session "
            f"or starting a fresh session."
        )
    if model:
        state["last_model"] = model

    warned = set(state.get("warned_thresholds") or [])
    for thresh in CONTEXT_THRESHOLDS:
        if ctx >= thresh and thresh not in warned:
            warned.add(thresh)
            messages.append(
                f"[Token Guard] Context reached ~{ctx:,} tokens (>{thresh:,}). "
                f"Run `/compact` or delegate remaining exploration/test loops to a subagent (`research` / `self`)."
            )
    state["warned_thresholds"] = sorted(warned)

    if not messages:
        return {}
    return {
        "injectSteps": [
            {"systemMessage": {"systemMessage": "\n".join(messages)}}
        ]
    }


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        print("{}")
        return 0

    event = payload.get("hookEventName") or ""
    conv_id = payload.get("conversationId") or "default"
    state = load_state(conv_id)

    if event == "PreToolUse":
        tc = payload.get("toolCall") or {}
        name = tc.get("name") or ""
        args = tc.get("args") or {}
        if name == "read_file":
            out = handle_read_file(args, state)
        elif name in ("edit_file", "write_file"):
            out = handle_write_or_edit(args, state)
        elif name == "run_command":
            out = handle_run_command(args)
        elif name == "call_mcp_tool":
            out = handle_mcp(args)
        else:
            out = allow()
    elif event == "PreInvocation":
        out = handle_pre_invocation(payload, state)
    else:
        out = {}

    save_state(conv_id, state)
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
