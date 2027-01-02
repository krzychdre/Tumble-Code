"""Per-IP rate limiting.

Every route allows RATE_LIMIT_REQUESTS_PER_MINUTE requests a minute per
client address (slowapi's default limit, counted per route), except the routes marked
``@not_rate_limited``: the extension's own high-volume channels, which a
signed-in client calls once per message.

slowapi's own middleware finds a request's handler by looking for an
``endpoint`` on the top-level routes. FastAPI wraps every ``include_router``
in one route without an endpoint, so it found no handler for any route of a
router, treated them all as exempt, and the limit applied to ``/health``
alone. ``route_endpoint`` looks through the included routers instead
(tests/test_rate_limit.py checks it finds every route of the app).
"""

from typing import Any, Callable, Optional

from fastapi.routing import iter_route_contexts
from limits import parse as parse_limit
from slowapi import Limiter
from slowapi.errors import RateLimitExceeded
from slowapi.middleware import (
    _rate_limit_exceeded_handler,
    _should_exempt,
    sync_check_limits,
)
from slowapi.util import get_remote_address
from slowapi.wrappers import Limit
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import Match
from starlette.types import Scope

from config.settings import settings


def make_limiter(requests_per_minute: int) -> Limiter:
    """The limiter the app uses: ``requests_per_minute`` per client address and route."""
    return Limiter(
        key_func=get_remote_address,
        default_limits=[f"{requests_per_minute}/minute"],
        # Counted per route, not per URL: /shared/<token> with a different token
        # each time is still one route.
        key_style="endpoint",
    )


limiter = (
    make_limiter(settings.rate_limit_requests_per_minute)
    if settings.rate_limit_enabled
    else None
)

_NOT_RATE_LIMITED = "__not_rate_limited__"
_CUSTOM_RATE_LIMIT = "__rate_limit__"


def not_rate_limited(endpoint: Callable[..., Any]) -> Callable[..., Any]:
    """Leave the endpoint out of the per-IP limit. Its guard is the Bearer token
    or session cookie and its own size caps; say at the endpoint why it needs this."""
    setattr(endpoint, _NOT_RATE_LIMITED, True)
    return endpoint


def rate_limit(limit_value: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """Override the default per-IP rate limit for this endpoint (e.g. '600/minute')."""

    def decorator(endpoint: Callable[..., Any]) -> Callable[..., Any]:
        setattr(endpoint, _CUSTOM_RATE_LIMIT, limit_value)
        return endpoint

    return decorator


def _check_custom_limit(
    active: Limiter,
    request: Request,
    handler: Callable[..., Any],
    limit_value: str,
) -> tuple[Optional[Response], bool]:
    key = active._key_func(request)
    endpoint_name = (
        f"{handler.__module__}.{handler.__name__}" if handler else request["path"]
    )
    endpoint_key = request["path"] if active._key_style == "url" else endpoint_name
    parsed = parse_limit(limit_value)
    request.state.view_rate_limit = (parsed, [key, endpoint_key])
    if not active._limiter.hit(parsed, key, endpoint_key):
        limit = Limit(
            parsed,
            active._key_func,
            endpoint_key,
            per_method=False,
            methods=None,
            error_message=None,
            exempt_when=None,
            cost=1,
            override_defaults=True,
        )
        exception_handler = request.app.exception_handlers.get(
            RateLimitExceeded, _rate_limit_exceeded_handler
        )
        return exception_handler(request, RateLimitExceeded(limit)), False
    return None, False


def route_endpoint(app: Any, scope: Scope) -> Optional[Callable[..., Any]]:
    """The endpoint that will answer ``scope``, through included routers; None
    for a mount (static files, the bridge) or no route."""
    for route in iter_route_contexts(app.router.routes):
        match, _ = route.matches(scope)
        if match == Match.FULL:
            return route.endpoint
    return None


class RateLimitMiddleware(BaseHTTPMiddleware):
    """slowapi's SlowAPIMiddleware with the handler found by ``route_endpoint``."""

    async def dispatch(
        self, request: Request, call_next: RequestResponseEndpoint
    ) -> Response:
        active: Limiter = request.app.state.limiter
        if not active.enabled:
            return await call_next(request)

        handler = route_endpoint(request.app, request.scope)
        if getattr(handler, _NOT_RATE_LIMITED, False) or _should_exempt(
            active, handler
        ):
            return await call_next(request)

        custom_limit = getattr(handler, _CUSTOM_RATE_LIMIT, None)
        if custom_limit is not None:
            error_response, inject_headers = _check_custom_limit(
                active, request, handler, custom_limit
            )
        else:
            error_response, inject_headers = sync_check_limits(
                active, request, handler, request.app
            )
        if error_response is not None:
            return error_response

        response = await call_next(request)
        if inject_headers:
            response = active._inject_headers(response, request.state.view_rate_limit)
        return response
