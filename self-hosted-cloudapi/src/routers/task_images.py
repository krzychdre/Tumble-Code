"""Images a task's messages point to by path.

Implements:
- POST /api/tasks/{task_id}/images (the client uploads a referenced file)

and ``image_response``, which the task page (/app/tasks/{id}/images) and the
shared page (/shared/{token}/images) answer with. See
ai_plans/2026-10-12_18-00_cloud-web-task-images.md.
"""

import re
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from src.database import get_db
from src.middleware.rate_limit import not_rate_limited
from src.dependencies import get_current_user
from src.models.task import TaskImage
from src.routers.events import capped_request
from src.routers.upload_gate import upload_slot
from src.services.task_access import task_owner
from src.services.task_images import (
    MAX_IMAGE_BYTES,
    MAX_PATH_BYTES,
    load_task_image,
    load_task_image_meta,
    sniff_image_mime,
    store_task_image,
)

router = APIRouter(prefix="/api", tags=["task-images"])

# Room for the multipart framing and the two text fields around the file, so
# a file of exactly MAX_IMAGE_BYTES is not refused for its envelope.
_ENVELOPE_BYTES = 64 * 1024

# message_ts is a BigInteger column: a timestamp outside it cannot name a row.
TS_MIN = -(2**63)
TS_MAX = 2**63 - 1
# ASCII digits only, at most 19 of them, before int() is called: str.isdigit()
# also accepted "--5" (after lstrip("-")) and other scripts' digits, and an
# unbounded digit string, which int() refuses or the column cannot hold.
_TS_RE = re.compile(r"-?[0-9]{1,19}")


def parse_message_ts(raw) -> Optional[int]:
    """A form's ``messageTs`` as an int the column can hold, else None."""
    if not isinstance(raw, str) or not _TS_RE.fullmatch(raw.strip()):
        return None
    value = int(raw.strip())
    return value if TS_MIN <= value <= TS_MAX else None


# The bytes for one (task, ts, path) only change when the client re-uploads,
# which is rare; an hour keeps a reread page from fetching every image again.
IMAGE_CACHE_CONTROL = "private, max-age=3600"


def _bad_request(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)


# Outside the per-IP limit: the extension uploads each image of each chat
# message as the message arrives. The Bearer token, the owner check and the
# size cap guard it.
@router.post("/tasks/{task_id}/images", status_code=status.HTTP_204_NO_CONTENT)
@not_rate_limited
async def upload_task_image_endpoint(
    task_id: str,
    request: Request,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Store an image a message of the caller's task points to.

    Multipart form fields: ``messageTs`` (integer), ``path`` (the reference as
    written in the Markdown) and ``file``. 204 stored or replaced, 404 unknown
    or someone else's task (the same answer, so the id's owner is not
    disclosed), 413 over 10 MB, 415 not PNG, JPEG, GIF or WebP.
    """
    if await task_owner(db, task_id) != current_user["user_id"]:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Task not found"
        )
    # Release the read-only transaction before reading the multipart upload.
    await db.rollback()

    async with upload_slot(current_user["user_id"]):
        form = await capped_request(request, MAX_IMAGE_BYTES + _ENVELOPE_BYTES).form()
        try:
            message_ts = parse_message_ts(form.get("messageTs"))
            if message_ts is None:
                raise _bad_request("messageTs must be an integer")

            path = form.get("path")
            if not isinstance(path, str) or not path:
                raise _bad_request("path is required")
            if len(path.encode("utf-8")) > MAX_PATH_BYTES:
                raise _bad_request(f"path longer than {MAX_PATH_BYTES} bytes")

            upload = form.get("file")
            if upload is None or isinstance(upload, str):
                raise _bad_request("file is required")
            # One byte past the cap is enough to know it is too large.
            data = await upload.read(MAX_IMAGE_BYTES + 1)
            if len(data) > MAX_IMAGE_BYTES:
                raise HTTPException(
                    status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                    detail=f"Image larger than {MAX_IMAGE_BYTES} bytes",
                )
        finally:
            await form.close()

        mime = sniff_image_mime(data[:16])
        if mime is None:
            raise HTTPException(
                status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
                detail="Only PNG, JPEG, GIF and WebP images are accepted",
            )

        await store_task_image(db, task_id, message_ts, path, mime, data)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _etag_matches(if_none_match: Optional[str], etag: str) -> bool:
    if not if_none_match:
        return False
    for part in if_none_match.split(","):
        token = part.strip()
        if token == "*" or token == etag or token == f"W/{etag}":
            return True
    return False


async def serve_task_image(
    db: AsyncSession,
    task_id: str,
    message_ts: int,
    path: str,
    *,
    if_none_match: Optional[str] = None,
) -> Response:
    """Serve an image with ``ETag`` and ``304 Not Modified`` before reading the blob."""
    meta = await load_task_image_meta(db, task_id, message_ts, path)
    if meta is None:
        return image_response(None)
    sha256, mime = meta
    etag = f'"{sha256}"'
    headers = {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": IMAGE_CACHE_CONTROL,
        "ETag": etag,
    }
    if _etag_matches(if_none_match, etag):
        return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=headers)
    image = await load_task_image(db, task_id, message_ts, path)
    if image is None:
        return image_response(None)
    return Response(content=image.data, media_type=mime, headers=headers)


def image_response(image: Optional[TaskImage]) -> Response:
    """The stored image as a response, or a bare 404 when there is none.

    ``nosniff`` keeps the browser to the stored (sniffed) type; the bytes were
    already checked to be a raster image, so nothing here can run as a page.
    """
    if image is None:
        return Response(status_code=status.HTTP_404_NOT_FOUND)
    headers = {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": IMAGE_CACHE_CONTROL,
    }
    sha256 = getattr(image, "sha256", None)
    if sha256:
        headers["ETag"] = f'"{sha256}"'
    return Response(content=image.data, media_type=image.mime, headers=headers)
