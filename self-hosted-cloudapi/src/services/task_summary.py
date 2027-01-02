"""Per-task display summary — derived at write time, stored on the rows.

Why this exists
---------------
The task list used to derive everything it shows (title, message count, tokens,
cost) by loading *every message of every task* and JSON-parsing it on each page
view. Measured against the live deployment that was 387 queries and 205 MB of
text per request — 2.47s of server time for 55 541 messages — and it grew
linearly with the corpus forever.

A stored message is immutable in content once finalized, so re-deriving its
numbers on every read is pure waste. The fix is two-level:

1. **Per message.** When a message is written we parse its payload once and
   store the tokens/cost it contributes as plain numeric columns on
   ``task_messages``. Parsing happens exactly once per message, ever.

2. **Per task.** ``tasks`` carries the rolled-up totals. They are refreshed by a
   single indexed ``SUM``/``COUNT`` aggregate over that task's message rows —
   numbers only, no JSON, no text. Rendering the list is then one query with no
   per-task work at all.

Why not accumulate incrementally into the task row? Because the live bridge
upserts the *same* ``ts`` repeatedly as a message streams (created → partial →
final), and an ``api_req_started`` only learns its real token/cost figures in
its final revision. Adding deltas would double-count every re-upsert. Re-summing
the rows is idempotent by construction, which is the property that matters here.

The aggregation itself matches the VS Code view (``consolidateTokenUsage``) and
``static/render.js:getMetrics``: sum ``tokensIn``/``tokensOut``/``cacheWrites``/
``cacheReads``/``cost`` over every ``api_req_started`` say-message, plus the cost
of any ``condense_context``. The task's duration is summed the same way, from
the ``durationMs`` both of them carry. ``contextTokens`` is deliberately not
summed: it is a live gauge of the *current* context, not a total.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Iterable, Optional

from sqlalchemy import case, distinct, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.task import Task, TaskMessage
from src.services.model_attribution import refresh_task_models
from src.services.session_quality import (
    KIND_COMPLETION,
    KIND_CONDENSE,
    KIND_ERROR,
    KIND_INTERVENTION,
    KIND_COMPLETION_REPLY,
    KIND_REQUEST,
    KIND_RESUME,
    KIND_RETRY,
    KIND_TOOL,
)
from src.services.task_tree import refresh_run_totals
from src.services.telemetry_vocab import API_REQ_STARTED, api_req_started_payload
from src.utils.format import (
    MAX_REQUEST_COST,
    MAX_REQUEST_MS,
    MAX_REQUEST_TOKENS,
    figure,
)

# Titles are a single line; anything longer is truncated with an ellipsis.
TITLE_MAX = 100
DEFAULT_TITLE = "Untitled task"

# The excerpt keeps the shape of the request the title flattened: roughly ten
# wrapped lines, enough for a paragraph or a short brief whole and for the first
# screen of a long specification. Capped so a 40 KB prompt costs the row nothing.
PROMPT_MAX = 1000
# Blank-line runs are collapsed to one: a pasted stack trace or a form-fed brief
# can carry a dozen, and in a hover tooltip they are only lost height.
_BLANK_RUN_RE = re.compile(r"\n\s*\n(?:\s*\n)+")

# Tumble Code's first user turn can reach the cloud in API-prompt form: the typed
# text wrapped in <user_message>/<task>/<feedback>, trailed by a machine-built
# <environment_details> block (current mode, open tabs, file tree, cost…). None
# of the environment block is the user's query, so strip it before deriving a
# title. Match the trailing/unclosed case too (the block is always last).
_ENV_DETAILS_RE = re.compile(
    r"<environment_details>.*?(?:</environment_details>|\Z)", re.DOTALL
)
_MSG_WRAPPER_OPEN_RE = re.compile(r"<(user_message|task|feedback)>")


def _first_wrapped(text: str) -> str | None:
    """The text inside the first ``<user_message>``, ``<task>`` or ``<feedback>``
    that is closed, or None.

    Found with ``find`` rather than one lazy regex: ``<(tag)>(.*?)</\\1>``
    rescans the rest of the text for each opener without a closer, so a message
    of ``<task>`` written 8 000 times held the event loop for seconds (the live
    bridge derives the title from every final message).
    """
    last_close: dict[str, int] = {}
    for opened in _MSG_WRAPPER_OPEN_RE.finditer(text):
        tag = opened.group(1)
        closer = f"</{tag}>"
        if tag not in last_close:
            last_close[tag] = text.rfind(closer)
        if last_close[tag] >= opened.end():
            return text[opened.end() : text.find(closer, opened.end())]
    return None


def strip_task_wrappers(text: str) -> str:
    """Reduce a raw conversation message to the human-authored query.

    Drops the machine ``<environment_details>`` appendix and unwraps the
    ``<user_message>``/``<task>``/``<feedback>`` tag to its inner content. Plain
    text (already clean) passes through unchanged.
    """
    if not text:
        return ""
    cleaned = _ENV_DETAILS_RE.sub("", text)
    wrapped = _first_wrapped(cleaned)
    if wrapped is not None:
        cleaned = wrapped
    return cleaned.strip()


def opening_query(messages: Iterable[dict]) -> str:
    """The task's opening request, machine framing stripped; empty without one.

    The opening request is the conversation's first message, when that is the
    prompt (``say: "text"``): every task starts with it. When the client's
    first messages never reached the cloud (the bridge connected after the task
    started), the first stored message is something else, and nothing later
    is the request: the next ``text`` is the model's answer, and an
    ``api_req_retry_delayed`` opens with its HTTP status ("423").

    What both the title and the excerpt are made of, unwrapped
    (``<environment_details>`` dropped, ``<task>`` unwrapped) so what comes
    back is what the user typed, not the mode/file tree the extension appended.
    """
    first = next(iter(messages), None)
    if not is_opening_prompt(first):
        return ""
    text = first.get("text")
    return strip_task_wrappers(text) if isinstance(text, str) else ""


def is_opening_prompt(msg: object) -> bool:
    """Whether a message has the shape of a task's opening prompt."""
    return (
        isinstance(msg, dict) and msg.get("type") == "say" and msg.get("say") == "text"
    )


# Markdown a title shows as plain text. A title is one line, so only inline
# markup and the line's own block prefix (heading, quote, list item) occur.
# Scanned linearly without backtracking regexes so hostile lines stay O(n).
_PAIRED_MARKERS = ("**", "__", "~~")
_TITLE_SCAN = TITLE_MAX * 4


def _is_word_char(ch: str) -> bool:
    return ch.isalnum() or ch == "_"


def _strip_md_prefix(text: str) -> str:
    """Drop leading Markdown block prefixes (heading, quote, list marker)."""
    n = len(text)
    pos = 0
    while pos < n:
        i = pos
        while i < n and text[i].isspace():
            i += 1
        if i >= n:
            break
        ch = text[i]
        matched = False
        if ch == "#":
            j = i
            while j < n and text[j] == "#":
                j += 1
            if 1 <= j - i <= 6 and j < n and text[j].isspace():
                while j < n and text[j].isspace():
                    j += 1
                pos = j
                matched = True
        elif ch == ">":
            j = i + 1
            while j < n and text[j].isspace():
                j += 1
            pos = j
            matched = True
        elif ch in "-*+" and i + 1 < n and text[i + 1].isspace():
            j = i + 1
            while j < n and text[j].isspace():
                j += 1
            pos = j
            matched = True
        elif ch.isdecimal():
            j = i
            while j < n and text[j].isdecimal():
                j += 1
            if j + 1 < n and text[j] in ".)" and text[j + 1].isspace():
                j += 1
                while j < n and text[j].isspace():
                    j += 1
                pos = j
                matched = True
        if not matched:
            break
    return text[pos:]


def _strip_md_links(text: str, *, images: bool) -> str:
    """Replace ``![alt](url)`` or ``[label](url)`` with its label in O(n)."""
    opener = "![" if images else "["
    opener_len = len(opener)
    n = len(text)
    out: list[str] = []
    pos = 0
    while pos < n:
        open_idx = text.find(opener, pos)
        if open_idx == -1:
            out.append(text[pos:])
            break
        label_start = open_idx + opener_len
        label_end = text.find("]", label_start)
        if label_end == -1:
            out.append(text[pos:])
            break
        if label_end + 1 < n and text[label_end + 1] == "(":
            url_end = text.find(")", label_end + 2)
            if url_end == -1:
                out.append(text[pos:])
                break
            out.append(text[pos:open_idx])
            out.append(text[label_start:label_end])
            pos = url_end + 1
        else:
            out.append(text[pos : label_end + 1])
            pos = label_end + 1
    return "".join(out)


def _strip_md_paired(text: str) -> str:
    """Unwrap paired ``**...**``, ``__...__``, and ``~~...~~`` in O(n)."""
    last_marker = {m: text.rfind(m) for m in _PAIRED_MARKERS}
    if all(idx == -1 for idx in last_marker.values()):
        return text
    n = len(text)
    out: list[str] = []
    start = 0
    i = 0
    while i + 1 < n:
        ch = text[i]
        if ch in "*_~" and text[i + 1] == ch:
            marker = ch + ch
            if last_marker[marker] >= i + 3:
                close = text.find(marker, i + 3)
                out.append(text[start:i])
                out.append(text[i + 2 : close])
                i = close + 2
                start = i
                continue
            i += 2
            continue
        i += 1
    out.append(text[start:])
    return "".join(out)


def _strip_md_emphasis(text: str, marker: str, *, forbid_same_neighbor: bool) -> str:
    """Unwrap single-marker emphasis (``*em*`` or ``_em_``) in O(n)."""
    if marker not in text:
        return text
    n = len(text)

    def _boundary_blocked(idx: int) -> bool:
        if idx < 0 or idx >= n:
            return False
        ch = text[idx]
        return _is_word_char(ch) or (forbid_same_neighbor and ch == marker)

    closes = [
        j
        for j in range(1, n)
        if text[j] == marker
        and not text[j - 1].isspace()
        and not _boundary_blocked(j + 1)
    ]
    if not closes:
        return text

    out: list[str] = []
    start = 0
    i = 0
    close_pos = 0
    num_closes = len(closes)
    while i < n:
        if (
            text[i] == marker
            and i + 1 < n
            and not text[i + 1].isspace()
            and not _boundary_blocked(i - 1)
        ):
            while close_pos < num_closes and closes[close_pos] < i + 2:
                close_pos += 1
            if close_pos >= num_closes:
                break
            close = closes[close_pos]
            out.append(text[start:i])
            out.append(text[i + 1 : close])
            i = close + 1
            start = i
            close_pos += 1
            continue
        i += 1
    out.append(text[start:])
    return "".join(out)


def plain_title(line: str) -> str:
    """One line of Markdown as the plain text it reads as."""
    text = line[:_TITLE_SCAN]
    text = _strip_md_prefix(text)
    text = _strip_md_links(text, images=True)
    text = _strip_md_links(text, images=False)
    text = text.replace("`", "")
    text = _strip_md_paired(text)
    text = _strip_md_emphasis(text, "*", forbid_same_neighbor=True)
    text = _strip_md_emphasis(text, "_", forbid_same_neighbor=False)
    return " ".join(text.split())


def derive_title(messages: Iterable[dict]) -> str:
    """The first line of the opening request, as plain text.

    A single line, so the list's title column stays one row tall; the rest of
    the request is kept by ``derive_prompt``.
    """
    first_line = opening_query(messages).splitlines()[:1]
    line = plain_title(first_line[0]) if first_line else ""
    if not line:
        return DEFAULT_TITLE
    return line[:TITLE_MAX] + ("…" if len(line) > TITLE_MAX else "")


def derive_prompt(messages: Iterable[dict]) -> str:
    """The opening query in full, to ``PROMPT_MAX`` — what the title truncated.

    Newlines survive (a prompt's shape is half of how it reads); an over-long
    one is cut back to the last word boundary so the excerpt never ends mid-word.
    """
    query = _BLANK_RUN_RE.sub("\n\n", opening_query(messages))
    if len(query) <= PROMPT_MAX:
        return query
    head = query[:PROMPT_MAX]
    # Only honour a word boundary that is actually near the end — a 1000-char
    # prompt with no whitespace at all (a pasted blob) must still be cut.
    boundary = max(head.rfind(" "), head.rfind("\n"))
    if boundary > PROMPT_MAX - 120:
        head = head[:boundary]
    return head.rstrip() + "…"


@dataclass(frozen=True)
class MessageMetrics:
    """What a single message contributes to its task's totals.

    All-zero for the overwhelming majority of messages (only ``api_req_started``
    and ``condense_context`` carry numbers), which is exactly why storing them
    per row is cheap.
    """

    tokens_in: int = 0
    tokens_out: int = 0
    cache_reads: int = 0
    cache_writes: int = 0
    cost: float = 0.0
    duration_ms: int = 0

    def as_columns(self) -> dict:
        return {
            "tokens_in": self.tokens_in,
            "tokens_out": self.tokens_out,
            "cache_reads": self.cache_reads,
            "cache_writes": self.cache_writes,
            "cost": self.cost,
            "duration_ms": self.duration_ms,
        }


_ZERO = MessageMetrics()


def message_metrics(msg: dict) -> MessageMetrics:
    """Extract one message's token/cost contribution. Parses at most one JSON doc.

    Returns all-zero rather than None for a non-contributing message so callers
    can write the columns unconditionally; a partial ``api_req_started`` (whose
    ``text`` is not yet valid JSON, or has no figures yet) is naturally zero and
    is corrected when its final revision overwrites the row. A figure is read
    with the bounds of one request (``utils/format.figure``), as telemetry is:
    the client writes these messages, and the run totals sum them across tasks.
    """
    if not isinstance(msg, dict) or msg.get("type") != "say":
        return _ZERO

    say = msg.get("say")

    if say == API_REQ_STARTED:
        obj = api_req_started_payload(msg)
        if obj is None:
            return _ZERO
        return MessageMetrics(
            tokens_in=int(figure(obj.get("tokensIn"), MAX_REQUEST_TOKENS)),
            tokens_out=int(figure(obj.get("tokensOut"), MAX_REQUEST_TOKENS)),
            cache_reads=int(figure(obj.get("cacheReads"), MAX_REQUEST_TOKENS)),
            cache_writes=int(figure(obj.get("cacheWrites"), MAX_REQUEST_TOKENS)),
            cost=float(figure(obj.get("cost"), MAX_REQUEST_COST)),
            duration_ms=int(figure(obj.get("durationMs"), MAX_REQUEST_MS)),
        )

    if say == "condense_context":
        condense = msg.get("contextCondense")
        if isinstance(condense, dict):
            return MessageMetrics(
                cost=float(figure(condense.get("cost"), MAX_REQUEST_COST)),
                duration_ms=int(figure(condense.get("durationMs"), MAX_REQUEST_MS)),
            )

    return _ZERO


async def refresh_task_summary(
    db: AsyncSession,
    task_id: str,
    *,
    title: Optional[str] = None,
    prompt: Optional[str] = None,
    force_title: bool = False,
) -> None:
    """Roll the task's message rows up onto the task row.

    One aggregate over numeric columns, keyed by the existing ``task_id`` index —
    no JSON is touched. Idempotent, so it is safe to call after every write.

    ``title`` is applied when supplied AND either the task has no real title yet
    or ``force_title`` is set. A title is derived from the opening user message,
    which never changes within a conversation, so re-deriving it on later live
    writes would be wasted work — but a backfill *replaces* the conversation
    wholesale and must be able to overwrite a stale placeholder.

    ``prompt`` (the same message at more length, see ``derive_prompt``) rides
    with the title under that one decision, so the two can never end up
    describing different messages.
    """

    # One pass over the task's rows produces both the token totals and the
    # quality counts: the markers are stored per message (see
    # services/session_quality), so grading a run is a COUNT, not a re-read.
    def _kind(kind: str):
        return func.coalesce(
            func.sum(case((TaskMessage.q_kind == kind, 1), else_=0)), 0
        )

    # The span is measured over the run's own messages only. A `resume_task` ask
    # is written when the user reopens a task from history, often hours after
    # the last real step; it says the user came back, not that the run did
    # anything, so it does not move the task's last activity.
    span_ts = case(
        (TaskMessage.q_kind.is_distinct_from(KIND_RESUME), TaskMessage.message_ts)
    )

    aggregate = await db.execute(
        select(
            func.count(TaskMessage.id),
            func.coalesce(func.sum(TaskMessage.tokens_in), 0),
            func.coalesce(func.sum(TaskMessage.tokens_out), 0),
            func.coalesce(func.sum(TaskMessage.cache_reads), 0),
            func.coalesce(func.sum(TaskMessage.cache_writes), 0),
            func.coalesce(func.sum(TaskMessage.cost), 0.0),
            func.coalesce(func.sum(TaskMessage.duration_ms), 0),
            func.min(span_ts),
            func.max(span_ts),
            _kind(KIND_REQUEST),
            _kind(KIND_ERROR),
            _kind(KIND_RETRY),
            _kind(KIND_INTERVENTION),
            _kind(KIND_COMPLETION_REPLY),
            _kind(KIND_CONDENSE),
            _kind(KIND_TOOL),
            func.count(TaskMessage.tool_path),
            func.count(distinct(TaskMessage.tool_path)),
            _kind(KIND_COMPLETION),
        ).where(TaskMessage.task_id == task_id)
    )
    (
        count,
        t_in,
        t_out,
        c_read,
        c_write,
        cost,
        duration,
        first_ts,
        last_ts,
        q_requests,
        q_errors,
        q_retries,
        q_interventions,
        q_completion_replies,
        q_condense,
        q_tools,
        q_tool_paths,
        q_distinct_paths,
        q_completions,
    ) = aggregate.one()

    values = {
        "message_count": int(count or 0),
        "tokens_in": int(t_in or 0),
        "tokens_out": int(t_out or 0),
        "cache_reads": int(c_read or 0),
        "cache_writes": int(c_write or 0),
        "cost": float(cost or 0.0),
        "duration_ms": int(duration or 0),
        "first_ts": int(first_ts) if first_ts is not None else None,
        "last_ts": int(last_ts) if last_ts is not None else None,
        "q_requests": int(q_requests or 0),
        "q_errors": int(q_errors or 0),
        "q_retries": int(q_retries or 0),
        "q_interventions": int(q_interventions or 0),
        "q_completion_replies": int(q_completion_replies or 0),
        "q_condense": int(q_condense or 0),
        "q_tools": int(q_tools or 0),
        "q_tool_paths": int(q_tool_paths or 0),
        "q_distinct_tool_paths": int(q_distinct_paths or 0),
        "q_completed": bool(q_completions),
    }

    if title:
        applies = force_title
        if not applies:
            existing = await db.execute(select(Task.title).where(Task.id == task_id))
            current = existing.scalar_one_or_none()
            applies = not current or current == DEFAULT_TITLE
        if applies:
            values["title"] = title
            # Written together with the title even when empty: a re-share that
            # replaced the opening message must not leave the previous
            # conversation's excerpt behind.
            values["prompt_excerpt"] = prompt or None

    await db.execute(update(Task).where(Task.id == task_id).values(**values))
    # The run this task belongs to shows its figures too.
    await refresh_run_totals(db, [task_id])

    # Which model answered is the one thing the messages cannot say, so it is
    # rolled up from the task's completion telemetry instead. Only run when
    # models is still NULL; once set, note_completion_model keeps it fresh.
    current_models = await db.scalar(select(Task.models).where(Task.id == task_id))
    if current_models is None:
        await refresh_task_models(db, task_id)
