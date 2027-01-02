"""The public share-link target (/shared/{share_token}).

Who may look is decided by services/task_access; this route renders the
answer. The page is the task page's template, read-only unless the viewer owns
the task.
"""

from typing import Optional

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import HTMLResponse, Response
from sqlalchemy.ext.asyncio import AsyncSession

from config.settings import settings
from src.auth.web_session import LoginRequired, WebUser, get_web_user_optional
from src.database import get_db
from src.middleware.rate_limit import rate_limit
from src.realtime.hub import registry
from src.routers.task_images import TS_MAX, TS_MIN, image_response, serve_task_image
from src.routers.web_page import not_found_page
from src.services.task_access import ShareVerdict, shared_view_access
from src.services.task_summary import derive_title
from src.services.task_tree import descendant_count
from src.utils.json_script import json_for_script
from src.web.presenters.task_detail import (
    _load_task_messages,
    _model_context,
    _spend_summary,
    conversation_json,
)
from src.web.templating import templates

router = APIRouter(tags=["web"])


@router.get("/shared/{share_token}", response_class=HTMLResponse)
async def shared_task(
    share_token: str,
    request: Request,
    user: Optional[WebUser] = Depends(get_web_user_optional),
    db: AsyncSession = Depends(get_db),
):
    """Public share-link target. Anonymous when visibility=public, else requires login."""
    access = await shared_view_access(db, share_token, user)
    if access.verdict is ShareVerdict.LOGIN_REQUIRED:
        raise LoginRequired()
    if access.verdict is ShareVerdict.NOT_FOUND:
        return not_found_page(request, user)
    share, task, is_owner = access.share, access.task, access.is_owner
    task_id = share.task_id

    live = bool(settings.bridge_enabled and is_owner)
    owner_view = is_owner and task is not None
    subtask_count = 0
    delete_blocked = False
    if owner_view:
        subtask_count = await descendant_count(db, task_id, task.user_id)
        delete_blocked = task_id in registry.live_tasks(task.user_id)

    messages = await _load_task_messages(db, task_id)
    return templates.TemplateResponse(
        request,
        "task_detail.html",
        {
            "user": user,
            "task": task if owner_view else {"id": task_id},
            "title": (task.title if task is not None else None)
            or derive_title(messages),
            "messages_json": await conversation_json(messages),
            # Provenance travels with the transcript: a reader of a shared run
            # should be able to see what produced it, not just what it said.
            **await _model_context(
                db, task_id, task.user_id if task is not None else None, messages
            ),
            "share_url": share.share_url,
            "live": live,
            # The live header's figures, for the owner only, as before: a
            # reader of a shared link is shown the conversation, not its bill.
            "spend_table": _spend_summary(task, {})
            if live and task is not None
            else None,
            "subtask_count": subtask_count,
            "can_delete": owner_view,
            "delete_blocked": delete_blocked,
            "read_measure": True,
            "live_config_json": (
                json_for_script({"taskId": task_id, "bridgePath": settings.bridge_path})
                if live
                else json_for_script({})
            ),
            "image_base": f"/shared/{share_token}/images",
        },
    )


# Generous per-IP limit so shared tasks with many images load smoothly without
# opening an unauthenticated route to unlimited scraping or brute-force probes.
SHARED_IMAGE_RATE_LIMIT = "600/minute"


@router.get("/shared/{share_token}/images", response_class=Response)
@rate_limit(SHARED_IMAGE_RATE_LIMIT)
async def shared_task_image(
    share_token: str,
    request: Request,
    ts: int = Query(..., ge=TS_MIN, le=TS_MAX),
    path: str = Query(...),
    user: Optional[WebUser] = Depends(get_web_user_optional),
    db: AsyncSession = Depends(get_db),
):
    """An image of a shared task, for whoever may open the shared page.

    Same verdict as the page (services/task_access); a reader who may not see
    the task gets the same bare 404 as an image that was never uploaded.
    """
    access = await shared_view_access(db, share_token, user)
    if access.verdict is ShareVerdict.LOGIN_REQUIRED:
        raise LoginRequired()
    if access.verdict is not ShareVerdict.ALLOWED:
        return image_response(None)
    return await serve_task_image(
        db,
        access.share.task_id,
        ts,
        path,
        if_none_match=request.headers.get("if-none-match"),
    )
