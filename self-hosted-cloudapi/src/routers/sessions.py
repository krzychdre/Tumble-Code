"""Bearer JSON cloud sessions API (/api/tasks).

All endpoints require Bearer authentication via ``get_current_user``, scope
strictly to the authenticated owner's tasks (returning uniform 404 for unknown
or foreign task IDs), and set ``response_model_exclude_none=True`` so Zod
``.optional()`` schemas on clients never receive JSON ``null``.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any, Literal, Optional

import anyio
from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from src.database import get_db
from src.dependencies import get_current_user
from src.models.project import Project
from src.models.task import Task, TaskMessage, TaskShare
from src.realtime.hub import registry
from src.schemas.sessions import (
    CloudTaskDeleteResponse,
    CloudTaskDetail,
    CloudTaskListResponse,
    CloudTaskMessageItem,
    CloudTaskMessagesResponse,
    CloudTaskQuality,
    CloudTaskShareStatus,
    CloudTaskSubtask,
    CloudTaskSubtasksResponse,
    CloudTaskSummary,
)
from src.services.client_kind import CLIENT_VSCODE, parse_client
from src.services.projects import visible_to
from src.services.session_quality import quality_of
from src.services.share_service import delete_tasks
from src.services.task_access import share_expired
from src.services.task_summary import DEFAULT_TITLE
from src.services.task_tree import (
    descendant_count,
    descendant_ids,
    subtree_size,
    subtrees,
)
from src.web.presenters.task_list import task_search_clause

router = APIRouter(prefix="/api/tasks", tags=["sessions"])

MAX_LIST_LIMIT = 100
DEFAULT_LIST_LIMIT = 25
MAX_MESSAGES_LIMIT = 200
DEFAULT_MESSAGES_LIMIT = 50
MAX_QUERY_LEN = 200

_SORT_COLUMNS = {
    "updated": Task.updated_at,
    "created": Task.created_at,
    "cost": Task.run_cost,
    "tokens": Task.run_tokens,
    "messages": Task.message_count,
    "duration": Task.run_duration_ms,
}


def _iso(dt: Optional[datetime]) -> str:
    if dt is None:
        return (
            datetime.fromtimestamp(0, tz=timezone.utc)
            .isoformat()
            .replace("+00:00", "Z")
        )
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


_MAX_STRIP_DEPTH = 64


def _strip_none(value: Any) -> Any:
    """Iteratively drop ``None`` keys from dicts inside decoded JSON payloads.

    Preserves ``None`` elements inside lists so array indices/semantics stay
    intact, and uses an explicit stack (with a depth guard) so deeply nested
    JSON can never raise ``RecursionError``.
    """
    if not isinstance(value, (dict, list)):
        return value

    root: Any = {} if isinstance(value, dict) else [None] * len(value)
    # (source_container, target_container, depth)
    stack: list[tuple[Any, Any, int]] = [(value, root, 0)]
    while stack:
        src, dst, depth = stack.pop()
        if isinstance(src, dict):
            for k, v in src.items():
                if v is None:
                    continue
                if isinstance(v, (dict, list)) and depth < _MAX_STRIP_DEPTH:
                    child: Any = {} if isinstance(v, dict) else [None] * len(v)
                    dst[k] = child
                    stack.append((v, child, depth + 1))
                else:
                    dst[k] = v
        else:
            for idx, item in enumerate(src):
                if isinstance(item, (dict, list)) and depth < _MAX_STRIP_DEPTH:
                    child = {} if isinstance(item, dict) else [None] * len(item)
                    dst[idx] = child
                    stack.append((item, child, depth + 1))
                else:
                    dst[idx] = item
    return root


def _summary_of(
    task: Task,
    project_name: Optional[str],
    share: Optional[TaskShare],
) -> CloudTaskSummary:
    q = quality_of(task)
    is_shared = share is not None and not share_expired(share)
    return CloudTaskSummary(
        id=task.id,
        title=task.title or DEFAULT_TITLE,
        prompt_excerpt=task.prompt_excerpt or None,
        project_id=task.project_id or None,
        project_name=project_name or None,
        workspace_path=task.workspace_path or None,
        client_kind=task.client_kind or CLIENT_VSCODE,
        models=task.models or None,
        primary_model=task.primary_model or None,
        parent_task_id=task.parent_task_id or None,
        message_count=task.message_count or 0,
        tokens_in=task.tokens_in or 0,
        tokens_out=task.tokens_out or 0,
        cache_reads=task.cache_reads or 0,
        cache_writes=task.cache_writes or 0,
        cost=float(task.cost or 0.0),
        duration_ms=task.duration_ms or 0,
        run_cost=float(task.run_cost or 0.0),
        run_tokens=task.run_tokens or 0,
        run_duration_ms=task.run_duration_ms or 0,
        grade=q.grade,
        grade_label=q.grade_label,
        completed=q.completed,
        is_shared=is_shared,
        share_url=share.share_url if is_shared and share.share_url else None,
        share_visibility=share.visibility if is_shared and share.visibility else None,
        created_at=_iso(task.created_at),
        updated_at=_iso(task.updated_at),
        first_ts=task.first_ts,
        last_ts=task.last_ts,
    )


def _share_status_of(share: Optional[TaskShare]) -> Optional[CloudTaskShareStatus]:
    if share is None:
        return None
    expired = share_expired(share)
    return CloudTaskShareStatus(
        share_url=share.share_url if share.share_url else None,
        visibility=share.visibility or "organization",
        expires_at=_iso(share.expires_at) if share.expires_at is not None else None,
        expired=expired,
    )


def _subtask_node(tree: dict[str, list[Task]], task: Task) -> CloudTaskSubtask:
    q = quality_of(task)
    return CloudTaskSubtask(
        id=task.id,
        parent_task_id=task.parent_task_id,
        title=task.title or DEFAULT_TITLE,
        message_count=task.message_count or 0,
        cost=float(task.cost or 0.0),
        tokens_in=task.tokens_in or 0,
        tokens_out=task.tokens_out or 0,
        duration_ms=task.duration_ms or 0,
        run_cost=float(task.run_cost or 0.0),
        run_tokens=task.run_tokens or 0,
        run_duration_ms=task.run_duration_ms or 0,
        grade=q.grade,
        grade_label=q.grade_label,
        completed=q.completed,
        created_at=_iso(task.created_at),
        updated_at=_iso(task.updated_at),
        children=[_subtask_node(tree, child) for child in tree.get(task.id, [])],
    )


async def _owned_task_or_404(db: AsyncSession, task_id: str, user_id: str) -> Task:
    task = await db.scalar(select(Task).where(Task.id == task_id))
    if task is None or task.user_id != user_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Task not found",
        )
    return task


async def _project_names(
    db: AsyncSession, user_id: str, project_ids: set[str]
) -> dict[str, str]:
    if not project_ids:
        return {}
    rows = await db.execute(
        select(Project.id, Project.name).where(
            visible_to(user_id),
            Project.id.in_(project_ids),
        )
    )
    return {pid: name for pid, name in rows.all()}


@router.get("", response_model=CloudTaskListResponse, response_model_exclude_none=True)
async def list_cloud_tasks(
    q: Optional[str] = Query(None, max_length=MAX_QUERY_LEN),
    project_id: Optional[str] = Query(None, max_length=256),
    model: Optional[str] = Query(None, max_length=200),
    completed: Optional[bool] = Query(None),
    client_kind: Optional[str] = Query(None, max_length=32),
    sort: str = Query("updated"),
    direction: str = Query("desc", alias="dir"),
    include_subtasks: bool = Query(False),
    limit: int = Query(DEFAULT_LIST_LIMIT),
    offset: int = Query(0),
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> CloudTaskListResponse:
    """Paginated owner-only list of cloud tasks with summary columns and filters."""
    user_id = current_user["user_id"]
    clamped_limit = max(1, min(limit, MAX_LIST_LIMIT))
    clamped_offset = max(0, offset)

    filters = [Task.user_id == user_id]
    if not include_subtasks:
        filters.append(Task.parent_task_id.is_(None))
    if q and q.strip():
        dialect = db.bind.dialect.name if db.bind is not None else None
        filters.append(task_search_clause(user_id, q.strip()[:MAX_QUERY_LEN], dialect))
    if project_id and project_id.strip():
        filters.append(Task.project_id == project_id.strip())
    if model and model.strip():
        filters.append(Task.models.icontains(model.strip(), autoescape=True))
    if completed is True:
        filters.append(Task.q_completed.is_(True))
    elif completed is False:
        filters.append(Task.q_completed.is_(False))
    parsed_client = parse_client(client_kind)
    if parsed_client:
        filters.append(Task.client_kind == parsed_client)

    sort_col = _SORT_COLUMNS.get(sort, Task.updated_at)
    primary_order = sort_col.asc() if direction == "asc" else sort_col.desc()

    total = int(
        await db.scalar(select(func.count()).select_from(Task).where(*filters)) or 0
    )
    rows = list(
        (
            await db.scalars(
                select(Task)
                .where(*filters)
                .order_by(primary_order, Task.updated_at.desc(), Task.id)
                .limit(clamped_limit)
                .offset(clamped_offset)
            )
        ).all()
    )

    task_ids = [t.id for t in rows]
    shares: dict[str, TaskShare] = {}
    if task_ids:
        share_rows = await db.scalars(
            select(TaskShare).where(TaskShare.task_id.in_(task_ids))
        )
        shares = {s.task_id: s for s in share_rows.all()}

    project_ids = {t.project_id for t in rows if t.project_id}
    project_names = await _project_names(db, user_id, project_ids)

    items = [
        _summary_of(t, project_names.get(t.project_id or ""), shares.get(t.id))
        for t in rows
    ]
    return CloudTaskListResponse(
        tasks=items,
        total=total,
        limit=clamped_limit,
        offset=clamped_offset,
        has_more=(clamped_offset + len(items)) < total,
    )


@router.get(
    "/{task_id}", response_model=CloudTaskDetail, response_model_exclude_none=True
)
async def get_cloud_task(
    task_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> CloudTaskDetail:
    """Owner-only task metadata, summary, quality stats and share status."""
    user_id = current_user["user_id"]
    task = await _owned_task_or_404(db, task_id, user_id)
    share = await db.scalar(select(TaskShare).where(TaskShare.task_id == task_id))
    project_names = await _project_names(
        db, user_id, {task.project_id} if task.project_id else set()
    )
    summary = _summary_of(task, project_names.get(task.project_id or ""), share)
    q = quality_of(task)
    sub_count = await descendant_count(db, task_id, user_id)
    is_live = task_id in registry.live_tasks(user_id)

    return CloudTaskDetail(
        **summary.model_dump(),
        quality=CloudTaskQuality(
            grade=q.grade,
            grade_label=q.grade_label,
            requests=q.requests,
            errors=q.errors,
            retries=q.retries,
            interventions=q.interventions,
            completion_replies=q.completion_replies,
            condense=q.condense,
            tools=q.tools,
            tool_paths=q.tool_paths,
            distinct_tool_paths=q.distinct_tool_paths,
            repeated_work=q.repeated_work,
            completed=q.completed,
        ),
        share=_share_status_of(share),
        subtask_count=sub_count,
        is_live=is_live,
    )


@router.get(
    "/{task_id}/subtasks",
    response_model=CloudTaskSubtasksResponse,
    response_model_exclude_none=True,
)
async def get_cloud_task_subtasks(
    task_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> CloudTaskSubtasksResponse:
    """Owner-only subtask tree beneath ``task_id``."""
    user_id = current_user["user_id"]
    await _owned_task_or_404(db, task_id, user_id)
    tree = await subtrees(db, [task_id], user_id)
    children = [_subtask_node(tree, child) for child in tree.get(task_id, [])]
    return CloudTaskSubtasksResponse(
        task_id=task_id,
        total=subtree_size(tree, task_id),
        subtasks=children,
    )


@router.get(
    "/{task_id}/messages",
    response_model=CloudTaskMessagesResponse,
    response_model_exclude_none=True,
)
async def get_cloud_task_messages(
    task_id: str,
    order: Literal["asc", "desc"] = Query("asc"),
    limit: int = Query(DEFAULT_MESSAGES_LIMIT),
    offset: int = Query(0),
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> CloudTaskMessagesResponse:
    """Paginated owner-only messages for a task, ordered cleanly by ``message_ts``."""
    user_id = current_user["user_id"]
    await _owned_task_or_404(db, task_id, user_id)
    clamped_limit = max(1, min(limit, MAX_MESSAGES_LIMIT))
    clamped_offset = max(0, offset)

    total = int(
        await db.scalar(
            select(func.count())
            .select_from(TaskMessage)
            .where(TaskMessage.task_id == task_id)
        )
        or 0
    )

    if order == "desc":
        order_by = (
            TaskMessage.message_ts.desc().nullslast(),
            TaskMessage.created_at.desc(),
            TaskMessage.id.desc(),
        )
    else:
        order_by = (
            TaskMessage.message_ts.asc().nullslast(),
            TaskMessage.created_at.asc(),
            TaskMessage.id.asc(),
        )

    rows = list(
        (
            await db.scalars(
                select(TaskMessage)
                .where(TaskMessage.task_id == task_id)
                .order_by(*order_by)
                .limit(clamped_limit)
                .offset(clamped_offset)
            )
        ).all()
    )

    def _decode_rows(raw_rows: list[tuple]) -> list[CloudTaskMessageItem]:
        out: list[CloudTaskMessageItem] = []
        for (
            msg_id,
            msg_ts,
            is_partial,
            q_kind,
            tool_path,
            tokens_in,
            tokens_out,
            cost,
            duration_ms,
            message_data,
        ) in raw_rows:
            try:
                decoded: Any = json.loads(message_data)
            except (json.JSONDecodeError, TypeError):
                decoded = message_data
            out.append(
                CloudTaskMessageItem(
                    id=msg_id,
                    message_ts=msg_ts,
                    is_partial=bool(is_partial),
                    q_kind=q_kind,
                    tool_path=tool_path,
                    tokens_in=tokens_in or 0,
                    tokens_out=tokens_out or 0,
                    cost=float(cost or 0.0),
                    duration_ms=duration_ms or 0,
                    data=_strip_none(decoded),
                )
            )
        return out

    raw_rows = [
        (
            row.id,
            row.message_ts,
            row.is_partial,
            row.q_kind,
            row.tool_path,
            row.tokens_in,
            row.tokens_out,
            row.cost,
            row.duration_ms,
            row.message_data,
        )
        for row in rows
    ]
    await db.commit()
    items = await anyio.to_thread.run_sync(_decode_rows, raw_rows)

    return CloudTaskMessagesResponse(
        task_id=task_id,
        total=total,
        limit=clamped_limit,
        offset=clamped_offset,
        order=order,
        has_more=(clamped_offset + len(items)) < total,
        messages=items,
    )


@router.delete(
    "/{task_id}",
    response_model=CloudTaskDeleteResponse,
    response_model_exclude_none=True,
)
async def delete_cloud_task(
    task_id: str,
    include_subtasks: bool = Query(False),
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> CloudTaskDeleteResponse:
    """Owner-only delete of a cloud task, refusing live tasks with 409 Conflict."""
    user_id = current_user["user_id"]
    await _owned_task_or_404(db, task_id, user_id)

    live = registry.live_tasks(user_id)
    if task_id in live:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot delete a live task",
        )
    if include_subtasks and live:
        desc_rows = await db.execute(descendant_ids([task_id], user_id))
        if any(desc_id in live for (desc_id,) in desc_rows.all()):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Cannot delete a task with live subtasks",
            )

    deleted = await delete_tasks(
        db,
        [task_id],
        user_id,
        include_subtasks=include_subtasks,
    )
    return CloudTaskDeleteResponse(success=True, deleted=deleted)
