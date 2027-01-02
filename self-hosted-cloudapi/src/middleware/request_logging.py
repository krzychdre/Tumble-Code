"""Pure ASGI request logging and correlation ID middleware."""

import logging
import re
import time
import uuid

from starlette.types import ASGIApp, Message, Receive, Scope, Send

logger = logging.getLogger(__name__)

_REQUEST_ID_HEADER = b"x-request-id"
_SAFE_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")


def _extract_request_id(scope: Scope) -> str:
    for key, value in scope.get("headers") or ():
        if key.lower() == _REQUEST_ID_HEADER:
            candidate = value.decode("latin-1").strip()
            if _SAFE_REQUEST_ID_RE.fullmatch(candidate):
                return candidate
            break
    return uuid.uuid4().hex


class RequestLoggingMiddleware:
    """Propagate ``X-Request-ID`` and log request duration at DEBUG level."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        request_id = _extract_request_id(scope)
        scope.setdefault("state", {})["request_id"] = request_id
        debug = logger.isEnabledFor(logging.DEBUG)
        start_time = time.monotonic() if debug else 0.0
        status_code = 0

        async def send_wrapper(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = message["status"]
                headers = list(message.get("headers") or [])
                if not any(k.lower() == _REQUEST_ID_HEADER for k, _ in headers):
                    headers.append((_REQUEST_ID_HEADER, request_id.encode("ascii")))
                    message = {**message, "headers": headers}
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        finally:
            if debug:
                duration = time.monotonic() - start_time
                logger.debug(
                    "[%s] %s %s -> %s (%.3fs)",
                    request_id,
                    scope.get("method", ""),
                    scope.get("path", ""),
                    status_code,
                    duration,
                )
