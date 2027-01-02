"""Which model answered — per request, and per task.

Why this is not simply read off the conversation
------------------------------------------------
A stored ``api_req_started`` message is the whole record of an API request, and
it carries no model::

    {"apiProtocol":"openai","tokensIn":16591,"tokensOut":498,
     "cacheWrites":0,"cacheReads":15872,"cost":0}

The ``LLM Completion`` telemetry event does — ``{taskId, modelId, mode,
apiProvider, inputTokens, outputTokens, cost}`` — and is emitted once per
completed request. So the model is known; it just lives in the other table.

Joining the two
---------------
Not on time: the message ``ts`` is stamped client-side when the request
*starts*, the event ``created_at`` server-side when it *finishes*. On the live
deployment those are minutes apart for a long turn.

On tokens. The ``(inputTokens, outputTokens)`` pair is reported by the same
provider response that produced both records, so it matches exactly and in
order. Verified against the live corpus (task ``019fa87b-2a52-…``: four
requests, four events, all four pairs identical and in sequence).

The match is greedy and ordered, and tolerates gaps on both sides — a cancelled
request emits no completion event, and telemetry can name a request whose
message was never stored. What it will not do is guess: an unmatched request in
a task that used more than one model gets no attribution at all, because a
wrong model name is worse than a blank one in a provenance display.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, Optional

from sqlalchemy import case, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.error_report import ErrorReport
from src.models.event import TelemetryEvent
from src.models.task import Task
from src.services.task_access import task_owner
from src.services.telemetry_vocab import (
    KIND_LABELS,
    LLM_COMPLETION_EVENT,
    TASK_KIND,
    api_req_started_payload,
    clean_name,
    parse_event_props,
)
from src.utils.format import fmt_tokens, num

# Telemetry event emitted when a task starts — before any completion event
# exists. Used only as a fallback when completions and error reports yield no
# model for the task.
TASK_CREATED_EVENT = "Task Created"


# How many model names a task badge spells out before it collapses to a count.
# One: local model ids are long ("GLM-5.2-MXFP4-A8"), and a badge naming two of
# them took so much of the row that titles were being truncated to "a." and
# "read…". The rest of the list is in the tooltip, and the detail page names
# every model in full.
MODELS_SHOWN = 1

# The longest ``tasks.models`` label, in UTF-8 bytes. ix_tasks_user_models
# indexes it, and Postgres refuses a btree entry over 2704 bytes; a label up
# to here leaves room for the user id beside it.
LABEL_MAX_BYTES = 2000


@dataclass(frozen=True)
class Completion:
    """One LLM Completion event, reduced to what attribution needs."""

    model: str
    mode: Optional[str]
    input_tokens: int
    output_tokens: int
    kind: str = TASK_KIND
    cost: float = 0.0
    provider: Optional[str] = None


async def completions_by_task(
    db: AsyncSession, user_id: str, task_ids: list[str]
) -> dict[str, list[Completion]]:
    """Each task's completions that name a model, oldest first, of the user's
    events only.

    One indexed query on ``telemetry_events.task_id``, reading the figures
    ingest lifted out of each event (``telemetry_vocab.event_columns``): no
    payload is decoded. A completion that names no model attributes nothing.
    """
    rows = await db.execute(
        select(
            TelemetryEvent.task_id,
            TelemetryEvent.model_id,
            TelemetryEvent.mode,
            TelemetryEvent.input_tokens,
            TelemetryEvent.output_tokens,
            TelemetryEvent.completion_kind,
            TelemetryEvent.cost,
            TelemetryEvent.provider,
        )
        .where(
            TelemetryEvent.task_id.in_(task_ids),
            TelemetryEvent.user_id == user_id,
            TelemetryEvent.event_type == LLM_COMPLETION_EVENT,
            TelemetryEvent.model_id.is_not(None),
        )
        .order_by(TelemetryEvent.created_at)
    )
    completions: dict[str, list[Completion]] = {}
    for row in rows.all():
        completions.setdefault(row.task_id, []).append(
            Completion(
                model=row.model_id,
                mode=row.mode,
                input_tokens=row.input_tokens,
                output_tokens=row.output_tokens,
                kind=row.completion_kind,
                cost=row.cost,
                provider=row.provider,
            )
        )
    return completions


async def completions_for_task(
    db: AsyncSession, task_id: str, user_id: str | None
) -> list[Completion]:
    """Every completion the task's owner recorded for it, oldest first.

    ``user_id`` is the owner of the task row, and only that account's events
    count. Task ids are generated by the client, so any signed-in account can
    send telemetry that names someone else's task; without the filter those
    events would decide which model a stranger's conversation is attributed
    to, on its owner view and on its public share page. No owner (no task row)
    means nothing can be attributed.
    """
    if not (task_id and user_id):
        return []
    return (await completions_by_task(db, user_id, [task_id])).get(task_id, [])


def _request_tokens(msg: dict) -> Optional[tuple[int, int]]:
    """The ``(in, out)`` pair of an api_req_started message, or None.

    None for anything that is not a request, and for a request still in flight
    (no tokens reported yet) — a ``(0, 0)`` key would match the first event with
    an empty usage report and attribute the wrong model to a row that has not
    even finished.
    """
    obj = api_req_started_payload(msg)
    if obj is None:
        return None
    pair = (int(num(obj.get("tokensIn"))), int(num(obj.get("tokensOut"))))
    return pair if pair != (0, 0) else None


def task_completions(completions: list[Completion]) -> list[Completion]:
    """Only the calls that are turns of the conversation.

    Everything the console says about the *conversation* is filtered through
    here. Once the extension began reporting condense/enhance/memory calls,
    those events started landing on the same ``taskId`` as the conversation —
    and the request join below matches on a token pair, so a condense event
    sitting between two turns would happily be matched to one of them and
    labelled with the background model. Kind-less rows predate the field and
    are conversation turns.
    """
    return [c for c in completions if c.kind == TASK_KIND]


def attribute_requests(
    messages: Iterable[dict], completions: list[Completion]
) -> dict[str, dict]:
    """Map each API request's message ``ts`` to the model that answered it.

    Returns ``{str(ts): {"model": …, "mode": … | None}}``, keyed by string
    because the caller hands it to the browser as JSON (where object keys are
    strings anyway) and the renderer looks it up by the row's ``data-ts``.
    """
    requests: list[tuple[object, tuple[int, int]]] = []
    for msg in messages:
        ts = msg.get("ts")
        if ts is None:
            continue
        pair = _request_tokens(msg)
        if pair is not None:
            requests.append((ts, pair))

    return {
        str(ts): {"model": c.model, "mode": c.mode}
        for ts, c in match_requests(requests, completions).items()
    }


def match_requests(
    requests: list[tuple[object, tuple[int, int]]], completions: list[Completion]
) -> dict[object, Completion]:
    """The completion that answered each request, by the request's ``ts``.

    ``requests`` are ``(ts, (tokens_in, tokens_out))`` in conversation order,
    the in-flight ``(0, 0)`` ones already left out. The join described in the
    module docstring; ``attribute_requests`` reads the pairs from stored
    messages, the problem report (services/diagnostics_service) from the
    ``tokens_in``/``tokens_out`` columns, without decoding a message.
    """
    completions = task_completions(completions)
    if not completions:
        return {}

    attributed: dict[object, Completion] = {}
    cursor = 0
    for ts, pair in requests:
        probe = cursor
        while probe < len(completions):
            candidate = completions[probe]
            if (candidate.input_tokens, candidate.output_tokens) == pair:
                attributed[ts] = candidate
                cursor = probe + 1
                break
            probe += 1

    # A task that only ever used one model leaves nothing to get wrong: every
    # request it made went to that model, matched or not. With two or more, an
    # unmatched request stays blank rather than being assigned by proximity.
    distinct = {c.model for c in completions}
    if len(distinct) == 1:
        only = completions[0]
        for ts, _pair in requests:
            attributed.setdefault(ts, only)

    return attributed


def models_summary(completions: list[Completion]) -> list[dict]:
    """Per-model rollup for the detail panel: name, modes, request count.

    Conversation turns only. A background model that condensed the history once
    did not answer the run, and putting it in the same list as the model that
    did would misread the transcript.

    Sorted by request count descending — the model that did most of the work
    reads first, which is also the order the compact label uses.
    """
    rollup: dict[str, dict] = {}
    for c in task_completions(completions):
        slot = rollup.setdefault(c.model, {"name": c.model, "count": 0, "modes": []})
        slot["count"] += 1
        if c.mode and c.mode not in slot["modes"]:
            slot["modes"].append(c.mode)
    return sorted(rollup.values(), key=lambda s: (-s["count"], s["name"]))


def models_label(completions: list[Completion]) -> Optional[str]:
    """Compact, storable label: distinct models, most-used first.

    ``None`` when nothing is known, so a refresh never overwrites a stored value
    with an empty one just because telemetry has not arrived yet.

    At most ``LABEL_MAX_BYTES``: the least-used names that do not fit are
    left out. A name is at most 256 bytes (telemetry_vocab.clean_name), so a
    task keeps at least its seven most-used models; one that ran through
    hundreds keeps writing instead of failing on the index.
    """
    label = None
    for row in models_summary(completions):
        longer = row["name"] if label is None else f"{label}, {row['name']}"
        if len(longer.encode()) > LABEL_MAX_BYTES:
            break
        label = longer
    return label


def split_models_label(label: str) -> list[str]:
    """The model names in a stored ``tasks.models`` label."""
    return [part.strip() for part in label.split(",") if part.strip()]


def primary_model(label: str) -> Optional[str]:
    """The model that did most of the work: the first name of a label, None
    when it names none (a model id of spaces).

    Stored as ``tasks.primary_model``, the key of the task list's model groups.
    """
    names = split_models_label(label)
    return names[0] if names else None


# How each non-conversation kind reads on the page: the one map in
# telemetry_vocab. Its ``task`` entry is never read here, because
# side_calls_summary skips conversation turns before it looks a label up.
SIDE_CALL_LABELS = KIND_LABELS


def side_calls_summary(completions: list[Completion]) -> list[dict]:
    """What the machinery around the conversation cost, per kind.

    Reported next to the conversation rather than inside it: condensing a
    history, rewriting a prompt and ranking memories are real requests on real
    models, and the point of showing them is that they are *not* turns — a run
    whose condensing costs as much as its answers is a run worth looking at.
    """
    rollup: dict[str, dict] = {}
    for c in completions:
        if c.kind == TASK_KIND:
            continue
        slot = rollup.setdefault(
            c.kind,
            {
                "kind": c.kind,
                "label": SIDE_CALL_LABELS.get(c.kind, c.kind),
                "count": 0,
                "tokens": 0,
                "cost": 0.0,
                "models": [],
            },
        )
        slot["count"] += 1
        slot["tokens"] += c.input_tokens + c.output_tokens
        slot["cost"] += c.cost
        if c.model not in slot["models"]:
            slot["models"].append(c.model)
    rows = sorted(rollup.values(), key=lambda s: (-s["tokens"], s["kind"]))
    for row in rows:
        row["tokens_fmt"] = fmt_tokens(row["tokens"])
    return rows


def models_badge(label: Optional[str]) -> Optional[dict]:
    """View-model for the one-line badge a list row shows.

    Spells out up to ``MODELS_SHOWN`` names and collapses the rest into a count,
    so a row that switched model three times does not push the figures off the
    grid. The full list stays in the tooltip.

    ``name`` and ``more`` are separate because the badge sits in a fixed track
    and the name is the part that ellipsises: kept as one string, a long model id
    would truncate away the ``+1`` — which is the whole signal that this run was
    not a single model.
    """
    names = split_models_label(label) if label else []
    if not names:
        return None
    remainder = len(names) - MODELS_SHOWN
    return {
        "name": ", ".join(names[:MODELS_SHOWN]),
        "more": f"+{remainder}" if remainder > 0 else "",
        "title": ", ".join(names),
        "count": len(names),
    }


async def fallback_model_for_task(
    db: AsyncSession, task_id: str, user_id: str | None
) -> Optional[str]:
    """Fallback model for a task that has no usable completion attribution.

    Tasks that fail before the first usage chunk emit no ``LLM Completion``
    event with a model id. Look up only the task owner's records (same
    scoping as ``completions_for_task``):

    1. Most recent non-empty ``error_reports.model_id`` for the task.
    2. Most recent ``Task Created`` telemetry event for the task, checking the
       ``model_id`` column first and then ``properties`` JSON ``modelId`` /
       ``apiModelId``.
    """
    if not (task_id and user_id):
        return None

    err_rows = await db.execute(
        select(ErrorReport.model_id)
        .where(
            ErrorReport.task_id == task_id,
            ErrorReport.user_id == user_id,
            ErrorReport.model_id.is_not(None),
            ErrorReport.model_id != "",
        )
        .order_by(ErrorReport.occurred_at.desc(), ErrorReport.created_at.desc())
        .limit(10)
    )
    for raw_model in err_rows.scalars():
        model = clean_name(raw_model)
        if model:
            return model

    created_rows = await db.execute(
        select(TelemetryEvent.model_id, TelemetryEvent.properties)
        .where(
            TelemetryEvent.task_id == task_id,
            TelemetryEvent.user_id == user_id,
            TelemetryEvent.event_type == TASK_CREATED_EVENT,
        )
        .order_by(TelemetryEvent.created_at.desc())
        .limit(10)
    )
    for model_col, properties in created_rows.all():
        model = clean_name(model_col)
        if model:
            return model
        props = parse_event_props(properties)
        if props:
            model = clean_name(props.get("modelId")) or clean_name(
                props.get("apiModelId")
            )
            if model:
                return model

    return None


async def refresh_task_models(db: AsyncSession, task_id: str) -> None:
    """Recompute and store ``tasks.models`` (and ``primary_model``) from the
    task's completion events, falling back to ``error_reports`` and
    ``Task Created`` telemetry when completions yield no model.

    Called from both write paths — message writes (``task_summary``) and
    telemetry ingest — because the two arrive in either order: a task can be
    shared long after it ran, or run live before it is ever shared.
    """
    owner = await task_owner(db, task_id)
    label = models_label(await completions_for_task(db, task_id, owner))
    primary = primary_model(label) if label else None
    if primary:
        await db.execute(
            update(Task)
            .where(Task.id == task_id)
            .values(models=label, primary_model=primary)
        )
        return

    fallback = await fallback_model_for_task(db, task_id, owner)
    if fallback is None:
        return
    await db.execute(
        update(Task)
        .where(
            Task.id == task_id,
            or_(Task.primary_model.is_(None), Task.primary_model == ""),
        )
        .values(
            models=case(
                (
                    or_(Task.models.is_(None), Task.models == ""),
                    fallback,
                ),
                else_=Task.models,
            ),
            primary_model=fallback,
        )
    )


async def note_completion_model(
    db: AsyncSession, task_id: str, user_id: str, model: str
) -> None:
    """Cheap ingest-time path: refresh only when a *new* model shows up.

    Recomputing the label on every completion would re-read the task's events
    thousands of times per run to arrive at the same string. A model already in
    the stored label changes nothing, so the common case is one indexed SELECT
    of a single column. Ordering by request count therefore settles when a new
    model appears, and on the next message write.

    A task with no row yet (telemetry for a run that was never shared) is left
    alone entirely: there is nothing to store it on, and the label is rebuilt
    from the events if and when the conversation does arrive. So is another
    user's task: task ids are chosen by the client, and an event naming one
    must not rewrite its row (its ``updated_at`` orders the owner's list and
    their retention).
    """
    if not (task_id and model):
        return
    row = (
        await db.execute(
            select(Task.id, Task.models).where(
                Task.id == task_id, Task.user_id == user_id
            )
        )
    ).one_or_none()
    if row is None:
        return
    current = row[1]
    if current and model in split_models_label(current):
        return
    await refresh_task_models(db, task_id)
