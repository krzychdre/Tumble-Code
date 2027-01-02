"""Cross-device / cross-agent cloud session handoff API (/api/tasks/{task_id}/handoff).

Enforces F3's centralized DB-verified team access policy (``services.task_access``):
- ``NONE`` and ``LIST_ONLY`` both return a uniform ``404`` (list-only viewers must
  never extract handoff briefings, notes, excerpts, or messages).
- ``OWNER`` receives the full handoff including private ``tags`` and ``note``.
- Team ``READ`` members receive the handoff **without** the owner's private
  ``tags`` or ``note`` (omitted from both JSON fields and ``handoffMarkdown``).

Reuses F4's ``services.session_export`` Markdown builder and secret redaction,
always running ``redact_secrets`` **before** truncating any string and
offloading CPU/JSON work to a worker thread via ``anyio.to_thread.run_sync``.
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any, Literal, Optional

import anyio
from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.database import get_db
from src.dependencies import get_current_user
from src.models.task import Task, TaskMessage
from src.routers.sessions import _strip_none
from src.services.anonymizer import redact_secrets
from src.services.session_export import (
    MAX_EXPORT_BYTES,
    MAX_EXPORT_MESSAGES,
    _clean_prompt,
    _iso_utc,
    _redact_clean,
    _redact_one_line,
    build_handoff_markdown,
)
from src.services.session_knowledge import parse_tags
from src.services.task_access import task_view_access_by_id
from src.services.task_summary import DEFAULT_TITLE
from src.web.presenters.task_detail import _parse_messages

router = APIRouter(prefix="/api/tasks", tags=["sessions"])

DEFAULT_HANDOFF_MESSAGE_LIMIT = 50
MAX_HANDOFF_MESSAGE_LIMIT = 200
MAX_HANDOFF_MESSAGE_CHARS = 4_000
MAX_HANDOFF_MESSAGES_BYTES = 128_000
MAX_HANDOFF_NOTE_CHARS = 10_000


class CloudTaskHandoffMessage(BaseModel):
    role: Literal["user", "assistant"]
    text: str
    ts: Optional[int] = None


class CloudTaskHandoffResponse(BaseModel):
    taskId: str
    title: str
    status: Literal["open", "done"]
    createdAt: str
    updatedAt: str
    gitBranch: Optional[str] = None
    gitCommit: Optional[str] = None
    workspacePath: Optional[str] = None
    tags: Optional[list[str]] = None
    note: Optional[str] = None
    handoffMarkdown: str
    truncated: bool
    messages: Optional[list[CloudTaskHandoffMessage]] = None


def _task_view_for_export(task: Task, *, include_private: bool) -> Any:
    """Return ``task`` for owners, or a read-only proxy without private fields."""
    if include_private:
        return task
    return SimpleNamespace(
        id=task.id,
        title=task.title,
        prompt_excerpt=task.prompt_excerpt,
        workspace_path=task.workspace_path,
        git_branch=task.git_branch,
        git_commit=task.git_commit,
        q_completed=task.q_completed,
        created_at=task.created_at,
        updated_at=task.updated_at,
        message_count=task.message_count,
        models=task.models,
        tokens_in=task.tokens_in,
        tokens_out=task.tokens_out,
        cost=task.cost,
        tags="[]",
        note=None,
    )


def _extract_ts(raw_ts: Any) -> Optional[int]:
    if isinstance(raw_ts, bool):
        return None
    if isinstance(raw_ts, int):
        return raw_ts
    if isinstance(raw_ts, float) and raw_ts.is_integer():
        return int(raw_ts)
    return None


def _reconstruct_messages(
    parsed_messages: list[dict], *, message_limit: int
) -> tuple[list[dict[str, Any]], bool]:
    """Reconstruct clean, redacted ``{role, text, ts?}`` entries with hard caps."""
    reconstructed: list[dict[str, Any]] = []
    truncated = False
    saw_initial_text = False

    for msg in parsed_messages:
        if not isinstance(msg, dict):
            continue
        raw_text = msg.get("text")
        if not isinstance(raw_text, str) or not raw_text:
            continue

        say = msg.get("say")
        role: Optional[Literal["user", "assistant"]] = None
        if say == "text":
            if not saw_initial_text:
                saw_initial_text = True
                role = "user"
            else:
                role = "assistant"
        elif say == "user_feedback":
            role = "user"
        elif say == "completion_result":
            role = "assistant"
        else:
            continue

        # _clean_prompt calls _redact_clean -> redact_secrets BEFORE trimming/truncating.
        cleaned = _clean_prompt(raw_text)
        if not cleaned:
            continue
        if len(cleaned) > MAX_HANDOFF_MESSAGE_CHARS:
            cleaned = cleaned[:MAX_HANDOFF_MESSAGE_CHARS]
            truncated = True

        entry: dict[str, Any] = {"role": role, "text": cleaned}
        ts = _extract_ts(msg.get("ts"))
        if ts is not None:
            entry["ts"] = ts
        reconstructed.append(_strip_none(entry))

    if len(reconstructed) > message_limit:
        truncated = True
        if message_limit == 1:
            selected = [reconstructed[0]]
        else:
            # Preserve the initial user goal plus the most recent context.
            selected = [reconstructed[0], *reconstructed[-(message_limit - 1) :]]
    else:
        selected = reconstructed

    bounded: list[dict[str, Any]] = []
    total_bytes = 0
    for item in selected:
        item_bytes = len(item["text"].encode("utf-8", errors="ignore"))
        if total_bytes + item_bytes > MAX_HANDOFF_MESSAGES_BYTES:
            truncated = True
            remaining = MAX_HANDOFF_MESSAGES_BYTES - total_bytes
            if remaining > 0 and not bounded:
                # Guarantee at least a redacted, capped prefix when the first item alone exceeds the cap.
                clipped = (
                    item["text"]
                    .encode("utf-8", errors="ignore")[:remaining]
                    .decode("utf-8", errors="ignore")
                )
                if clipped:
                    fallback = dict(item)
                    fallback["text"] = clipped
                    bounded.append(fallback)
            break
        total_bytes += item_bytes
        bounded.append(item)

    return bounded, truncated


async def _load_bounded_handoff_messages(
    db: AsyncSession, task_id: str
) -> tuple[list[dict], bool]:
    """Load at most F4's ``MAX_EXPORT_MESSAGES`` / ``MAX_EXPORT_BYTES``."""
    query = (
        select(TaskMessage.message_data)
        .where(TaskMessage.task_id == task_id)
        .order_by(TaskMessage.message_ts, TaskMessage.id)
        .limit(MAX_EXPORT_MESSAGES + 1)
    )
    rows = [payload for (payload,) in (await db.execute(query)).all()]
    # Release the read-only DB transaction before worker-thread JSON parsing.
    await db.commit()

    truncated = len(rows) > MAX_EXPORT_MESSAGES
    selected: list[str] = []
    total_bytes = 0
    for payload in rows[:MAX_EXPORT_MESSAGES]:
        if not payload:
            continue
        size = len(payload.encode("utf-8", errors="ignore"))
        if total_bytes + size > MAX_EXPORT_BYTES:
            truncated = True
            break
        total_bytes += size
        selected.append(payload)

    messages = await anyio.to_thread.run_sync(_parse_messages, selected)
    return messages, truncated


def _build_handoff_payload(
    *,
    task: Task,
    is_owner: bool,
    messages: list[dict],
    load_truncated: bool,
    include_messages: bool,
    message_limit: int,
) -> CloudTaskHandoffResponse:
    export_task = _task_view_for_export(task, include_private=is_owner)
    markdown = build_handoff_markdown(export_task, messages, truncated=load_truncated)

    truncated = load_truncated
    raw_title = task.title or task.prompt_excerpt or DEFAULT_TITLE
    title = _redact_one_line(raw_title, 120) or DEFAULT_TITLE
    workspace_path = (
        _redact_one_line(task.workspace_path, 255) if task.workspace_path else None
    )
    git_branch = _redact_one_line(task.git_branch, 255) if task.git_branch else None
    git_commit = _redact_one_line(task.git_commit, 64) if task.git_commit else None

    tags: Optional[list[str]] = None
    note: Optional[str] = None
    if is_owner:
        tags = [redact_secrets(tag) for tag in parse_tags(task.tags)]
        if task.note:
            redacted_note = _redact_clean(task.note)
            if len(redacted_note) > MAX_HANDOFF_NOTE_CHARS:
                redacted_note = redacted_note[:MAX_HANDOFF_NOTE_CHARS]
                truncated = True
            note = redacted_note or None

    reconstructed_models: Optional[list[CloudTaskHandoffMessage]] = None
    if include_messages:
        reconstructed, msg_truncated = _reconstruct_messages(
            messages, message_limit=message_limit
        )
        truncated = truncated or msg_truncated
        reconstructed_models = [
            CloudTaskHandoffMessage(**item) for item in reconstructed
        ]

    return CloudTaskHandoffResponse(
        taskId=task.id,
        title=title,
        status="done" if task.q_completed else "open",
        createdAt=_iso_utc(task.created_at),
        updatedAt=_iso_utc(task.updated_at or task.created_at),
        gitBranch=git_branch or None,
        gitCommit=git_commit or None,
        workspacePath=workspace_path or None,
        tags=tags,
        note=note,
        handoffMarkdown=markdown,
        truncated=truncated,
        messages=reconstructed_models,
    )


@router.get(
    "/{task_id}/handoff",
    response_model=CloudTaskHandoffResponse,
    response_model_exclude_none=True,
)
async def get_cloud_task_handoff(
    task_id: str,
    include_messages: bool = Query(False),
    message_limit: int = Query(DEFAULT_HANDOFF_MESSAGE_LIMIT),
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> CloudTaskHandoffResponse:
    """Return a redacted, structured handoff briefing for a readable task."""
    access = await task_view_access_by_id(
        db,
        task_id,
        current_user["user_id"],
        claimed_org_id=current_user.get("org_id"),
    )
    # Both NONE and LIST_ONLY return uniform 404: list-only cannot extract handoff briefings or messages.
    if not access.can_read_body or access.task is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Task not found",
        )

    task = access.task
    is_owner = access.is_owner
    # Snapshot scalar ORM fields before releasing the transaction.
    task_snapshot = SimpleNamespace(
        id=task.id,
        title=task.title,
        prompt_excerpt=task.prompt_excerpt,
        workspace_path=task.workspace_path,
        git_branch=task.git_branch,
        git_commit=task.git_commit,
        q_completed=task.q_completed,
        created_at=task.created_at,
        updated_at=task.updated_at,
        message_count=task.message_count,
        models=task.models,
        tokens_in=task.tokens_in,
        tokens_out=task.tokens_out,
        cost=task.cost,
        tags=task.tags,
        note=task.note,
    )
    clamped_limit = max(1, min(message_limit, MAX_HANDOFF_MESSAGE_LIMIT))
    messages, load_truncated = await _load_bounded_handoff_messages(db, task_id)

    return await anyio.to_thread.run_sync(
        lambda: _build_handoff_payload(
            task=task_snapshot,
            is_owner=is_owner,
            messages=messages,
            load_truncated=load_truncated,
            include_messages=include_messages,
            message_limit=clamped_limit,
        )
    )
