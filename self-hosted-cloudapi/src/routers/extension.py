"""Extension API router.

Implements endpoints under /api/extension:
- POST /api/extension/share
- DELETE /api/extension/share/{task_id}
- GET /api/extension/bridge/config
"""

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from src.database import get_db
from src.dependencies import get_current_user
from src.schemas.share import ShareTaskRequest, ShareResponse
from src.services.share_service import share_task, unshare_task
from src.services.bridge_service import get_bridge_config
from src.services.user_service import effective_org_id
from config.settings import settings

router = APIRouter(prefix="/api/extension", tags=["extension"])


# response_model_exclude_none is REQUIRED: the client parses this body with the
# Zod shareResponseSchema (packages/types/src/cloud.ts) whose optional fields use
# `.optional()`, which accepts `undefined` but REJECTS `null`. On the success path
# `error` (and any other unset Optional) would otherwise serialize as JSON `null`,
# the Zod parse in CloudAPI.shareTask would throw, and the extension would show
# "Failed to share task" even though the task persisted and the share row exists.
# Same contract as /api/extension-settings (see routers/settings.py).
@router.post("/share", response_model_exclude_none=True)
async def share_task_endpoint(
    body: ShareTaskRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> ShareResponse:
    """Share a task.

    Returns HTTP 404 when the task does not exist yet. The extension relies on
    this: on a 404 (TaskNotFoundError) it backfills the task messages via
    /api/events/backfill and retries this endpoint. Returning 200 with
    success=false would skip that backfill, so the task would never persist.
    """
    result = await share_task(
        db=db,
        task_id=body.task_id,
        user_id=current_user["user_id"],
        visibility=body.visibility,
    )
    if not result.success:
        err = (result.error or "").lower()
        if err == "task not found":
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Task not found",
            )
        # Policy violations: the caller has already proven ownership (the
        # service only returns these after the ownership check passes), so a
        # 403 is explicit and non-leaking — no information about the task's
        # existence is revealed to a non-owner.
        if "sharing is disabled" in err:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=result.error,
            )
    return result


@router.delete("/share/{task_id}", response_model_exclude_none=True)
async def unshare_task_endpoint(
    task_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Revoke a task's share link; the link answers not found from now on.

    Owner only. Another user's task, an unknown one and a task never shared
    all answer HTTP 404, so the answer discloses nothing.
    """
    revoked = await unshare_task(db, task_id, current_user["user_id"])
    if not revoked:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Task share not found",
        )
    return {"success": True, "revoked": True}


@router.get("/bridge/config")
async def bridge_config_endpoint(
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    """Get bridge/websocket config."""
    if not settings.bridge_enabled:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Bridge is not enabled",
        )

    claimed_org = current_user.get("org_id")
    org_id = None
    if claimed_org:
        # Open a DB session lazily so personal-space requests (no org claim)
        # do not touch the database at all.
        db_dep = request.app.dependency_overrides.get(get_db, get_db)
        agen = db_dep()
        try:
            db = await agen.__anext__()
            org_id = await effective_org_id(db, current_user["user_id"], claimed_org)
        finally:
            await agen.aclose()
    return await get_bridge_config(
        user_id=current_user["user_id"],
        org_id=org_id,
        request_host=request.headers.get("host"),
    )
