"""Markdown exports for sessions: agent-interchange handoffs and skill drafts.

Produces:
- ``build_handoff_markdown(task, messages)`` matching the exact frontmatter key
  order and quoting rules of ``packages/agent-interchange/src/handoffs.ts``.
- ``build_skill_draft_markdown(task, messages)`` producing a reusable
  ``SKILL.md`` draft.

Every text field and generated section passes through
``services.anonymizer.redact_secrets`` **before** any truncation so tokens,
keys, and PEM blocks are never sliced prior to matching. Frontmatter values use
JSON quoting whenever they contain anything outside ``[A-Za-z0-9._/-]``
(anchored with ``\\A...\\Z`` so trailing newlines are quoted).
"""

from __future__ import annotations

import json
import re
from collections import Counter, deque
from datetime import datetime, timezone
from typing import Iterable, Optional

from src.models.task import Task
from src.services.anonymizer import redact_secrets
from src.services.session_knowledge import parse_tags
from src.services.task_summary import DEFAULT_TITLE

# Exact key order from packages/agent-interchange/src/handoffs.ts FRONTMATTER_KEYS.
FRONTMATTER_KEYS = (
    "id",
    "title",
    "from",
    "to",
    "sourceSessionId",
    "cwd",
    "gitBranch",
    "status",
    "created",
    "updated",
    "pickedUpBy",
    "pickedUpSessionId",
)

_ALLOWED_AGENTS = frozenset({"claude-code", "tumble-code", "antigravity"})
# \A...\Z avoids Python's `$` matching just before a trailing `\n`.
_PLAIN_FRONTMATTER_RE = re.compile(r"\A[A-Za-z0-9._/-]+\Z")
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9_-]+")
_SLUG_RE = re.compile(r"[^a-z0-9]+")
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

_WRITE_TOOLS = frozenset(
    {
        "write_to_file",
        "apply_diff",
        "insert_content",
        "search_and_replace",
        "editedExistingFile",
        "newFileCreated",
        "applyPatch",
    }
)
_READ_TOOLS = frozenset(
    {
        "read_file",
        "readFile",
        "list_files",
        "listFilesTopLevel",
        "listFilesRecursive",
        "search_files",
        "searchFiles",
        "list_code_definition_names",
    }
)

MAX_EXPORT_MESSAGES = 500
MAX_EXPORT_BYTES = 4 * 1024 * 1024

_MAX_REQUEST_CHARS = 2000
_MAX_OUTCOME_CHARS = 2000
_MAX_COMMANDS = 25
_MAX_READ_FILES = 40
_MAX_WRITE_FILES = 50
_MAX_EXPORT_ID_LEN = 80


def escape_markdown_table_cell(text: str) -> str:
    """Escape a value for a single markdown table cell (matches agent-interchange)."""
    return (
        text.replace("\\", "\\\\")
        .replace("|", "\\|")
        .replace("\r\n", " ")
        .replace("\n", " ")
        .replace("\r", " ")
    )


def _quote_frontmatter(value: str) -> str:
    """Match ``quote()`` in ``packages/agent-interchange/src/handoffs.ts``."""
    if _PLAIN_FRONTMATTER_RE.match(value):
        return value
    return json.dumps(value, ensure_ascii=False)


def _redact_one_line(text: str, max_len: int = 120) -> str:
    """Redact secrets BEFORE normalizing whitespace or truncating."""
    redacted = redact_secrets(text)
    cleaned = _CONTROL_RE.sub("", redacted).replace("\r", " ").replace("\n", " ")
    collapsed = " ".join(cleaned.split())
    if len(collapsed) <= max_len:
        return collapsed
    return collapsed[: max_len - 1].rstrip() + "…"


def _redact_clean(text: str, max_len: Optional[int] = None) -> str:
    """Redact secrets BEFORE stripping control chars or truncating."""
    cleaned = (
        _CONTROL_RE.sub("", redact_secrets(text))
        .replace("\r\n", "\n")
        .replace("\r", "\n")
        .strip()
    )
    if max_len is not None and len(cleaned) > max_len:
        return cleaned[:max_len]
    return cleaned


def _safe_slug(
    raw: str, fallback: str = "session", max_len: int = _MAX_EXPORT_ID_LEN
) -> str:
    cleaned = _SAFE_FILENAME_RE.sub("-", raw).strip("-_")
    if not cleaned:
        return fallback
    return cleaned[:max_len].strip("-_") or fallback


def _skill_slug(raw: str) -> str:
    slug = _SLUG_RE.sub("-", raw.lower()).strip("-")
    if not slug:
        return "session-workflow"
    return slug[:64].strip("-") or "session-workflow"


def export_filename(task: Task, prefix: str) -> str:
    """Return a traversal- and CRLF-free ``.md`` download filename."""
    safe_prefix = _safe_slug(prefix, fallback="export", max_len=32)
    safe_id = _safe_slug(
        str(task.id or ""), fallback="session", max_len=_MAX_EXPORT_ID_LEN
    )
    return f"{safe_prefix}-{safe_id}.md"


def _iso_utc(dt: Optional[datetime]) -> str:
    if dt is None:
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _serialize_frontmatter(meta: dict[str, Optional[str]]) -> str:
    lines = ["---"]
    for key in FRONTMATTER_KEYS:
        value = meta.get(key)
        if value is None or value == "":
            continue
        lines.append(f"{key}: {_quote_frontmatter(redact_secrets(str(value)))}")
    lines.append("---")
    return "\n".join(lines)


def _strip_tagged_block(text: str, open_tag: str, close_tag: str) -> str:
    out: list[str] = []
    cursor = 0
    while cursor < len(text):
        start = text.find(open_tag, cursor)
        if start == -1:
            out.append(text[cursor:])
            break
        out.append(text[cursor:start])
        end = text.find(close_tag, start + len(open_tag))
        if end == -1:
            out.append(text[start:])
            break
        cursor = end + len(close_tag)
    return "".join(out)


def _clean_prompt(text: str) -> str:
    cleaned = _redact_clean(text)
    for open_tag, close_tag in (
        ("<environment_details>", "</environment_details>"),
        ("<system-reminder>", "</system-reminder>"),
        ("<ide_selection>", "</ide_selection>"),
    ):
        cleaned = _strip_tagged_block(cleaned, open_tag, close_tag)
    for tag in ("task", "user_message", "feedback", "answer"):
        cleaned = cleaned.replace(f"<{tag}>", "").replace(f"</{tag}>", "")
    return cleaned.strip()


def _extract_facts(messages: Iterable[dict], *, pre_truncated: bool = False) -> dict:
    request = ""
    follow_ups: list[str] = []
    files_written: list[str] = []
    files_read: list[str] = []
    commands: list[str] = []
    outcome = ""
    closing_notes: deque[str] = deque(maxlen=3)
    tool_counts: Counter[str] = Counter()
    truncated = pre_truncated
    seen_messages = 0
    seen_bytes = 0

    def _add_unique(target: list[str], value: str) -> None:
        if value and value not in target:
            target.append(value)

    for msg in messages:
        seen_messages += 1
        if seen_messages > MAX_EXPORT_MESSAGES:
            truncated = True
            break
        if not isinstance(msg, dict):
            continue
        raw_text = msg.get("text")
        text = raw_text if isinstance(raw_text, str) else ""
        seen_bytes += len(text.encode("utf-8", errors="ignore"))
        if seen_bytes > MAX_EXPORT_BYTES:
            truncated = True
            break

        msg_type = msg.get("type")
        say = msg.get("say")
        ask = msg.get("ask")

        if say == "text" and text:
            cleaned = _clean_prompt(text)
            if cleaned:
                if not request:
                    request = cleaned[:_MAX_REQUEST_CHARS]
                elif len(cleaned) > 80:
                    closing_notes.append(cleaned[:800])
        elif say == "user_feedback" and text:
            cleaned = _redact_one_line(_clean_prompt(text), 160)
            if cleaned:
                follow_ups.append(cleaned)
        elif say == "completion_result" and text:
            outcome = _redact_clean(text, _MAX_OUTCOME_CHARS)
        elif (ask == "command" or say == "command") and text:
            cmd = _redact_one_line(text, 160)
            if cmd:
                _add_unique(commands, cmd)
                tool_counts["execute_command"] += 1
        elif (ask == "tool" or say == "tool") and text:
            try:
                parsed = json.loads(text)
            except (json.JSONDecodeError, TypeError):
                parsed = None
            if isinstance(parsed, dict):
                tool_name = parsed.get("tool")
                if isinstance(tool_name, str) and tool_name:
                    safe_tool = _redact_one_line(tool_name, 80)
                    if safe_tool:
                        tool_counts[safe_tool] += 1
                    path = parsed.get("path")
                    if isinstance(path, str) and path.strip():
                        clean_path = _redact_one_line(path.strip(), 240)
                        if tool_name in _WRITE_TOOLS:
                            _add_unique(files_written, clean_path)
                        elif tool_name in _READ_TOOLS:
                            _add_unique(files_read, clean_path)
        elif msg_type == "say" and say == "reasoning":
            continue

    return {
        "request": request,
        "follow_ups": follow_ups[:20],
        "files_written": files_written[:_MAX_WRITE_FILES],
        "files_read": files_read[:_MAX_READ_FILES],
        "commands": commands[:_MAX_COMMANDS],
        "outcome": outcome,
        "closing_notes": list(closing_notes),
        "tool_counts": tool_counts,
        "truncated": truncated,
    }


def _handoff_id(task: Task, created_iso: str) -> str:
    stamp = (
        created_iso.replace("-", "").replace(":", "").split(".", 1)[0].replace("T", "-")
    )
    suffix = _safe_slug(str(task.id or "task"), fallback="task", max_len=12).lower()
    return f"{stamp}-tc2tc-{suffix}"


def _redacted_tags(task: Task) -> list[str]:
    return [redact_secrets(tag) for tag in parse_tags(task.tags)]


def _format_meta_lines(
    task: Task, tags: list[str], created_iso: str, updated_iso: str
) -> list[str]:
    lines = [
        f"**Agent:** Tumble Code · **Session:** `{redact_secrets(str(task.id or ''))}`"
    ]
    workspace_parts: list[str] = []
    if task.workspace_path:
        workspace_parts.append(
            f"**Workspace:** `{_redact_one_line(task.workspace_path, 240)}`"
        )
    if task.git_branch:
        workspace_parts.append(
            f"**Branch:** `{_redact_one_line(task.git_branch, 255)}`"
        )
    if task.git_commit:
        workspace_parts.append(f"**Commit:** `{_redact_one_line(task.git_commit, 64)}`")
    if workspace_parts:
        lines.append(" · ".join(workspace_parts))

    when_parts = [
        f"**Started:** {created_iso[:16].replace('T', ' ')}",
        f"**Last activity:** {updated_iso[:16].replace('T', ' ')}",
    ]
    if task.message_count:
        when_parts.append(f"**Messages:** {task.message_count}")
    lines.append(" · ".join(when_parts))

    how_parts: list[str] = []
    if task.models:
        how_parts.append(f"**Model:** {_redact_one_line(task.models, 160)}")
    how_parts.append(f"**Status:** {'done' if task.q_completed else 'open'}")
    if how_parts:
        lines.append(" · ".join(how_parts))

    cost_parts: list[str] = []
    if task.tokens_in or task.tokens_out:
        cost_parts.append(
            f"**Tokens:** {task.tokens_in or 0} in / {task.tokens_out or 0} out"
        )
    if task.cost:
        cost_parts.append(f"**Cost:** ${float(task.cost):.4f}")
    if cost_parts:
        lines.append(" · ".join(cost_parts))

    if tags:
        lines.append(f"**Tags:** {', '.join(f'`{t}`' for t in tags)}")
    return lines


def build_handoff_markdown(
    task: Task,
    messages: Iterable[dict],
    *,
    target_agent: str = "tumble-code",
    truncated: bool = False,
) -> str:
    """Build an ``agent-interchange``-compatible handoff Markdown document."""
    to_agent = target_agent if target_agent in _ALLOWED_AGENTS else "tumble-code"
    created_iso = _iso_utc(task.created_at)
    updated_iso = _iso_utc(task.updated_at or task.created_at)
    raw_title = task.title or task.prompt_excerpt or DEFAULT_TITLE
    title = _redact_one_line(raw_title, 120) or DEFAULT_TITLE
    tags = _redacted_tags(task)
    facts = _extract_facts(messages, pre_truncated=truncated)
    status = "done" if task.q_completed else "open"

    meta: dict[str, Optional[str]] = {
        "id": _handoff_id(task, created_iso),
        "title": title,
        "from": "tumble-code",
        "to": to_agent,
        "sourceSessionId": str(task.id or ""),
        "cwd": _redact_one_line(task.workspace_path, 255)
        if task.workspace_path
        else None,
        "gitBranch": _redact_one_line(task.git_branch, 255)
        if task.git_branch
        else None,
        "status": status,
        "created": created_iso,
        "updated": updated_iso,
        "pickedUpBy": None,
        "pickedUpSessionId": None,
    }

    lines: list[str] = [
        _serialize_frontmatter(meta),
        "",
        f"# {title}",
        "",
        *_format_meta_lines(task, tags, created_iso, updated_iso),
        "",
    ]

    if facts["truncated"]:
        lines.extend(
            [
                f"> _Note: Export truncated after {MAX_EXPORT_MESSAGES} messages or "
                f"{MAX_EXPORT_BYTES // (1024 * 1024)} MB of text._",
                "",
            ]
        )

    request_text = facts["request"] or (
        _redact_clean(task.prompt_excerpt, _MAX_REQUEST_CHARS)
        if task.prompt_excerpt
        else ""
    )
    if request_text:
        lines.extend(["## The request", "", request_text, ""])

    if facts["follow_ups"]:
        lines.extend(["## What the user added along the way", ""])
        for item in facts["follow_ups"]:
            lines.append(f"- {item}")
        lines.append("")

    if task.note:
        lines.extend(["## Session notes", "", _redact_clean(task.note), ""])

    if facts["files_written"]:
        lines.extend([f"## Files changed ({len(facts['files_written'])})", ""])
        for path in facts["files_written"]:
            lines.append(f"- `{path}`")
        lines.append("")

    if facts["files_read"]:
        lines.extend([f"## Files read ({len(facts['files_read'])})", ""])
        for path in facts["files_read"]:
            lines.append(f"- `{path}`")
        lines.append("")

    if facts["commands"]:
        lines.extend([f"## Commands run ({len(facts['commands'])})", ""])
        for cmd in facts["commands"]:
            lines.append(f"- `{cmd}`")
        lines.append("")

    if facts["closing_notes"]:
        lines.extend(["## The agent's own closing notes", ""])
        for note_block in facts["closing_notes"]:
            lines.extend([*(f"> {ln}" for ln in note_block.split("\n")), ""])

    if facts["outcome"]:
        lines.extend(["## Reported outcome", "", facts["outcome"], ""])

    if facts["tool_counts"]:
        summary = ", ".join(
            f"{escape_markdown_table_cell(name)} ×{count}"
            for name, count in facts["tool_counts"].most_common()
        )
        lines.extend(["## Tool usage", "", summary, ""])

    next_steps: list[str] = []
    if not task.q_completed:
        next_steps.append("Review the briefing and continue the remaining work.")
    if facts["files_written"]:
        next_steps.append("Verify the modified files and run the relevant tests.")

    lines.extend(
        [
            "## Handoff",
            "",
            f"Exported from Tumble Code Cloud for handoff to {to_agent}.",
            "",
            "### Next steps",
            "",
            *(
                [f"- [ ] {step}" for step in next_steps]
                if next_steps
                else ["- [ ] _None recorded — read the briefing and decide._"]
            ),
            "",
        ]
    )
    if task.note:
        lines.extend(
            [
                "### Notes from the previous agent",
                "",
                _redact_clean(task.note),
                "",
            ]
        )

    lines.extend(
        [
            "### Log",
            "",
            f"- {updated_iso} — exported from Tumble Code Cloud",
            "",
        ]
    )

    body = "\n".join(lines)
    return body if body.endswith("\n") else body + "\n"


def build_skill_draft_markdown(
    task: Task,
    messages: Iterable[dict],
    *,
    truncated: bool = False,
) -> str:
    """Build a reusable ``SKILL.md`` draft from a task session."""
    raw_title = task.title or task.prompt_excerpt or DEFAULT_TITLE
    title = _redact_one_line(raw_title, 120) or DEFAULT_TITLE
    tags = _redacted_tags(task)
    facts = _extract_facts(messages, pre_truncated=truncated)
    name = _skill_slug(tags[0] if tags else title)
    desc_source = task.prompt_excerpt or facts["request"] or title
    description = _redact_one_line(desc_source, 200)

    lines = [
        "---",
        f"name: {_quote_frontmatter(name)}",
        f"description: {_quote_frontmatter(description)}",
        "---",
        "",
        f"# {title}",
        "",
    ]

    if facts["truncated"]:
        lines.extend(
            [
                f"> _Note: Export truncated after {MAX_EXPORT_MESSAGES} messages or "
                f"{MAX_EXPORT_BYTES // (1024 * 1024)} MB of text._",
                "",
            ]
        )

    lines.extend(
        [
            "## When to use",
            "",
            (
                f"Use this workflow when handling tasks similar to: {description}"
                if description
                else "Describe when an agent should load this skill."
            ),
            "",
        ]
    )

    context_rows: list[tuple[str, str]] = []
    if task.git_branch:
        context_rows.append(("Git branch", _redact_one_line(task.git_branch, 255)))
    if task.git_commit:
        context_rows.append(("Git commit", _redact_one_line(task.git_commit, 64)))
    if task.models:
        context_rows.append(("Model(s)", _redact_one_line(task.models, 160)))
    if tags:
        context_rows.append(("Tags", ", ".join(tags)))
    if context_rows:
        lines.extend(["## Context", "", "| Field | Value |", "| --- | --- |"])
        for k, v in context_rows:
            lines.append(
                f"| {escape_markdown_table_cell(k)} | {escape_markdown_table_cell(v)} |"
            )
        lines.append("")

    lines.extend(["## Workflow", ""])
    step_num = 1
    if facts["files_read"]:
        lines.append(f"{step_num}. Inspect the relevant files:")
        for path in facts["files_read"][:10]:
            lines.append(f"   - `{path}`")
        step_num += 1
    if facts["files_written"]:
        lines.append(f"{step_num}. Apply the required changes to:")
        for path in facts["files_written"][:15]:
            lines.append(f"   - `{path}`")
        step_num += 1
    if facts["commands"]:
        lines.append(f"{step_num}. Verify with:")
        for cmd in facts["commands"][:10]:
            lines.append(f"   - `{cmd}`")
        step_num += 1
    if step_num == 1:
        lines.append("1. Document the concrete steps derived from this session.")
    lines.append("")

    if facts["outcome"]:
        lines.extend(["## Expected outcome", "", facts["outcome"], ""])

    pitfalls: list[str] = []
    if task.note:
        pitfalls.append(_redact_clean(task.note))
    if task.q_errors:
        pitfalls.append(
            f"- Observed {task.q_errors} error(s) during the original session."
        )
    if task.q_retries:
        pitfalls.append(
            f"- Observed {task.q_retries} provider retry/retries during the original session."
        )
    if pitfalls:
        lines.extend(["## Notes & pitfalls", "", *pitfalls, ""])

    if tags:
        lines.extend(["## Tags", "", ", ".join(f"`{t}`" for t in tags), ""])

    return "\n".join(lines)
