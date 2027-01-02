"""Session knowledge (pin, tags, note) and Markdown export routes.

Endpoints:
- PATCH /api/tasks/{task_id}/knowledge (Bearer JSON, response_model_exclude_none=True)
- POST  /app/tasks/{task_id}/knowledge (Web session cookie, CSRF-protected; JSON or form)
- GET   /app/tasks/{task_id}/export/handoff.md (Web session cookie, owner-only attachment)
- GET   /app/tasks/{task_id}/export/skill-draft.md (Web session cookie, owner-only attachment)
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import JSONResponse, RedirectResponse, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.database import get_db
from src.dependencies import get_current_user
from src.models.task import Task
from src.routers.web_page import WebPage, not_found_page, require_web_page
from src.services.recall_cards import mark_dirty
from src.services.session_export import (
    build_handoff_markdown,
    build_skill_draft_markdown,
    export_filename,
)
from src.services.session_knowledge import (
    MAX_NOTE_LEN,
    MAX_TAGS,
    dump_tags,
    normalize_note,
    normalize_tags,
    parse_tags,
    parse_tags_input,
)
from src.utils.content_disposition import attachment
from src.web.presenters.task_detail import _load_task_messages

router = APIRouter()


class SessionKnowledgeUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pinned: Optional[bool] = None
    tags: Optional[list[str]] = Field(default=None, max_length=MAX_TAGS)
    note: Optional[str] = Field(default=None, max_length=MAX_NOTE_LEN)


class SessionKnowledgeResponse(BaseModel):
    taskId: str
    pinned: bool
    pinnedAt: Optional[str] = None
    tags: list[str]
    note: Optional[str] = None
    gitBranch: Optional[str] = None
    gitCommit: Optional[str] = None


def _iso_or_none(dt: Optional[datetime]) -> Optional[str]:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return dt.isoformat()


def _serialize_knowledge(task: Task) -> SessionKnowledgeResponse:
    return SessionKnowledgeResponse(
        taskId=task.id,
        pinned=task.pinned_at is not None,
        pinnedAt=_iso_or_none(task.pinned_at),
        tags=parse_tags(task.tags),
        note=task.note,
        gitBranch=task.git_branch,
        gitCommit=task.git_commit,
    )


async def _owned_task(db: AsyncSession, task_id: str, user_id: str) -> Optional[Task]:
    task = await db.scalar(select(Task).where(Task.id == task_id))
    if task is None or task.user_id != user_id:
        return None
    return task


async def _apply_knowledge_update(
    db: AsyncSession,
    task: Task,
    *,
    set_pinned: bool = False,
    pinned: Optional[bool] = None,
    set_tags: bool = False,
    tags: Optional[list[str]] = None,
    set_note: bool = False,
    note: Optional[str] = None,
) -> bool:
    """Apply validated changes to ``task``; return True if recall card is affected."""
    recall_changed = False
    if set_pinned and pinned is not None:
        if pinned and task.pinned_at is None:
            task.pinned_at = datetime.now(timezone.utc)
        elif not pinned and task.pinned_at is not None:
            task.pinned_at = None

    if set_tags:
        normalized_tags = normalize_tags(tags or [])
        encoded = dump_tags(normalized_tags)
        if encoded != (task.tags or "[]"):
            task.tags = encoded
            recall_changed = True

    if set_note:
        normalized_note = normalize_note(note)
        if normalized_note != task.note:
            task.note = normalized_note
            recall_changed = True

    if recall_changed:
        await mark_dirty(db, task.id)
    return recall_changed


@router.patch(
    "/api/tasks/{task_id}/knowledge",
    tags=["session-knowledge"],
    response_model=SessionKnowledgeResponse,
    response_model_exclude_none=True,
)
async def update_task_knowledge_api(
    task_id: str,
    body: SessionKnowledgeUpdate,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> SessionKnowledgeResponse:
    """Update pin state, tags, or note for a task the Bearer caller owns."""
    task = await _owned_task(db, task_id, current_user["user_id"])
    if task is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Task not found"
        )
    fields = body.model_fields_set
    try:
        await _apply_knowledge_update(
            db,
            task,
            set_pinned="pinned" in fields,
            pinned=body.pinned,
            set_tags="tags" in fields,
            tags=body.tags,
            set_note="note" in fields,
            note=body.note,
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)
        )
    await db.commit()
    return _serialize_knowledge(task)


@router.post("/app/tasks/{task_id}/knowledge", tags=["web"])
async def update_task_knowledge_web(
    task_id: str,
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """Update pin state, tags, or note from the web task detail page (CSRF-protected)."""
    db = web["db"]
    user = web["user"]
    content_type = (request.headers.get("content-type") or "").lower()
    is_json = "application/json" in content_type

    task = await _owned_task(db, task_id, user["user_id"])
    if task is None:
        if is_json:
            return JSONResponse(
                {"detail": "Task not found"}, status_code=status.HTTP_404_NOT_FOUND
            )
        return not_found_page(request, user)

    if is_json:
        try:
            payload = await request.json()
        except ValueError:
            return JSONResponse(
                {"detail": "Invalid JSON body"},
                status_code=status.HTTP_400_BAD_REQUEST,
            )
        if not isinstance(payload, dict):
            return JSONResponse(
                {"detail": "JSON body must be an object"},
                status_code=status.HTTP_400_BAD_REQUEST,
            )
        try:
            body = SessionKnowledgeUpdate.model_validate(payload)
        except Exception as exc:
            return JSONResponse(
                {"detail": str(exc)},
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            )
        fields = body.model_fields_set
        try:
            await _apply_knowledge_update(
                db,
                task,
                set_pinned="pinned" in fields,
                pinned=body.pinned,
                set_tags="tags" in fields,
                tags=body.tags,
                set_note="note" in fields,
                note=body.note,
            )
        except ValueError as exc:
            return JSONResponse(
                {"detail": str(exc)},
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            )
        await db.commit()
        return JSONResponse(
            _serialize_knowledge(task).model_dump(exclude_none=True),
            status_code=status.HTTP_200_OK,
        )

    form = await request.form()
    action = str(form.get("action") or "")
    set_pinned = False
    pinned: Optional[bool] = None
    if action == "toggle_pin":
        set_pinned = True
        pinned = task.pinned_at is None
    elif action == "pin":
        set_pinned = True
        pinned = True
    elif action == "unpin":
        set_pinned = True
        pinned = False
    elif "pinned" in form:
        set_pinned = True
        pinned = str(form.get("pinned") or "").lower() in ("1", "true", "on", "yes")

    set_tags = "tags" in form
    set_note = "note" in form
    try:
        parsed_tags = (
            parse_tags_input(str(form.get("tags") or "")) if set_tags else None
        )
        raw_note = str(form.get("note") or "") if set_note else None
        await _apply_knowledge_update(
            db,
            task,
            set_pinned=set_pinned,
            pinned=pinned,
            set_tags=set_tags,
            tags=parsed_tags,
            set_note=set_note,
            note=raw_note,
        )
    except ValueError:
        return RedirectResponse(
            url=f"/app/tasks/{task_id}?knowledge_error=invalid",
            status_code=status.HTTP_303_SEE_OTHER,
        )
    await db.commit()
    return RedirectResponse(
        url=f"/app/tasks/{task_id}", status_code=status.HTTP_303_SEE_OTHER
    )


def _markdown_download_response(content: str, filename: str) -> Response:
    return Response(
        content=content,
        media_type="text/markdown; charset=utf-8",
        headers={
            "Content-Disposition": attachment(filename),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        },
    )


@router.get("/app/tasks/{task_id}/export/handoff.md", tags=["web"])
async def export_handoff_markdown(
    task_id: str,
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """Download an agent-interchange-compatible handoff Markdown file (owner-only)."""
    db = web["db"]
    user = web["user"]
    task = await _owned_task(db, task_id, user["user_id"])
    if task is None:
        return not_found_page(request, user)
    messages = await _load_task_messages(db, task_id)
    content = build_handoff_markdown(task, messages)
    return _markdown_download_response(content, export_filename(task, "handoff"))


@router.get("/app/tasks/{task_id}/export/skill-draft.md", tags=["web"])
async def export_skill_draft_markdown(
    task_id: str,
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """Download a reusable SKILL.md draft generated from the session (owner-only)."""
    db = web["db"]
    user = web["user"]
    task = await _owned_task(db, task_id, user["user_id"])
    if task is None:
        return not_found_page(request, user)
    messages = await _load_task_messages(db, task_id)
    content = build_skill_draft_markdown(task, messages)
    return _markdown_download_response(content, export_filename(task, "skill-draft"))
