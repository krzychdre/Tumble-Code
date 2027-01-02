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

from collections import OrderedDict
import itertools
import threading
import time
from typing import Any, Callable, Optional

from fastapi.routing import iter_route_contexts
from limits import parse as parse_limit
from limits.storage import MemoryStorage
from slowapi import Limiter
from slowapi.errors import RateLimitExceeded
from slowapi.middleware import (
    _rate_limit_exceeded_handler,
    _should_exempt,
    sync_check_limits,
)
from slowapi.util import get_remote_address
from slowapi.wrappers import Limit
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import Match
from starlette.types import Scope

from config.settings import settings


_MAX_RATE_KEYS = 10_000
_ROUTE_CACHE_MAX = 512
_SKIP_PREFIXES = ("/static/", "/bridge/")


class _NoopTimer:
    """Replaces ``MemoryStorage.timer`` so background expiry never races pruning."""

    def cancel(self) -> None:
        pass

    def start(self) -> None:
        pass

    def is_alive(self) -> bool:
        return True


class BoundedMemoryStorage(MemoryStorage):
    """``MemoryStorage`` with bounded key cardinality and empty-key cleanup.

    Parent ``MemoryStorage`` runs an unguarded daemon ``threading.Timer`` that
    mutates ``events``, ``storage``, ``expirations``, and ``locks`` without
    holding ``_prune_lock``. We cancel that timer and install a no-op stub so
    ``MemoryStorage.__schedule_expiry`` never restarts it; all pruning happens
    exclusively under ``_prune_lock``.
    """

    def __init__(self, max_keys: int = _MAX_RATE_KEYS, **options: Any) -> None:
        self._max_keys = max_keys
        self._last_prune = time.monotonic()
        self._prune_lock = threading.RLock()
        super().__init__(**options)
        old_timer = getattr(self, "timer", None)
        if old_timer is not None:
            old_timer.cancel()
        self.timer = _NoopTimer()  # type: ignore[assignment]

    def _prune_if_needed(self) -> None:
        now = time.monotonic()
        periodic_due = now - self._last_prune >= 60
        over_events = len(self.events) > self._max_keys
        over_storage = len(self.storage) > self._max_keys
        if not periodic_due and not over_events and not over_storage:
            return
        with self._prune_lock:
            now = time.monotonic()
            periodic_due = now - self._last_prune >= 60
            over_events = len(self.events) > self._max_keys
            over_storage = len(self.storage) > self._max_keys
            if not periodic_due and not over_events and not over_storage:
                return
            now_wall = time.time()
            target = int(self._max_keys * 0.9)

            if periodic_due:
                self._last_prune = now
                # MemoryStorage.events stores list[Entry] (newest first) with .expiry.
                for key in list(self.events.keys()):
                    key_lock = self.locks.get(key)
                    if key_lock is not None:
                        with key_lock:
                            kept = [
                                e
                                for e in self.events.get(key, ())
                                if e.expiry > now_wall
                            ]
                            if kept:
                                self.events[key] = kept
                            else:
                                self.events.pop(key, None)
                                self.locks.pop(key, None)
                    else:
                        self.events.pop(key, None)

                for key in list(self.expirations.keys()):
                    exp = self.expirations.get(key)
                    if exp is not None and exp <= now_wall:
                        self.storage.pop(key, None)
                        self.expirations.pop(key, None)
                        self.locks.pop(key, None)

            if len(self.events) > self._max_keys:
                excess = len(self.events) - target
                for key in list(itertools.islice(self.events.keys(), excess)):
                    self.events.pop(key, None)
                    self.locks.pop(key, None)

            if len(self.storage) > self._max_keys:
                excess = len(self.storage) - target
                for key in list(itertools.islice(self.storage.keys(), excess)):
                    self.storage.pop(key, None)
                    self.expirations.pop(key, None)
                    self.locks.pop(key, None)

    def acquire_entry(self, key: str, limit: int, expiry: int, amount: int = 1) -> bool:
        with self._prune_lock:
            self._prune_if_needed()
            return super().acquire_entry(key, limit, expiry, amount)

    def incr(self, key: str, expiry: float, amount: int = 1) -> int:
        with self._prune_lock:
            self._prune_if_needed()
            return super().incr(key, expiry, amount)

    def get(self, key: str) -> int:
        with self._prune_lock:
            return super().get(key)

    def decr(self, key: str, amount: int = 1) -> int:
        with self._prune_lock:
            return super().decr(key, amount)

    def clear(self, key: str) -> None:
        with self._prune_lock:
            super().clear(key)

    def get_moving_window(self, key: str, limit: int, expiry: int) -> tuple[float, int]:
        with self._prune_lock:
            return super().get_moving_window(key, limit, expiry)

    def reset(self) -> int | None:
        with self._prune_lock:
            return super().reset()


def make_limiter(requests_per_minute: int) -> Limiter:
    """The limiter the app uses: ``requests_per_minute`` per client address and route."""
    active = Limiter(
        key_func=get_remote_address,
        default_limits=[f"{requests_per_minute}/minute"],
        # Counted per route, not per URL: /shared/<token> with a different token
        # each time is still one route.
        key_style="endpoint",
    )
    old_storage = active._storage
    if old_storage is not None and getattr(old_storage, "timer", None) is not None:
        old_storage.timer.cancel()
    bounded = BoundedMemoryStorage()
    active._storage = bounded
    active._limiter.storage = bounded
    return active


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


_route_cache: OrderedDict[tuple[int, str, str], Optional[Callable[..., Any]]] = (
    OrderedDict()
)


def route_endpoint(app: Any, scope: Scope) -> Optional[Callable[..., Any]]:
    """The endpoint that will answer ``scope``, through included routers; None
    for a mount (static files, the bridge) or no route."""
    path = scope.get("path", "")
    if path.startswith(_SKIP_PREFIXES):
        return None
    cache_key = (id(app.router), scope.get("method", ""), path)
    if cache_key in _route_cache:
        _route_cache.move_to_end(cache_key)
        return _route_cache[cache_key]
    endpoint: Optional[Callable[..., Any]] = None
    matched_template: Optional[str] = None
    for route in iter_route_contexts(app.router.routes):
        match, _ = route.matches(scope)
        if match == Match.FULL:
            endpoint = route.endpoint
            matched_template = getattr(route, "path", None)
            break
    # Cache only matched static route templates (no path parameters) to avoid
    # cache thrashing / unbounded memory from URLs like /shared/<random-token>.
    if (
        endpoint is not None
        and isinstance(matched_template, str)
        and "{" not in matched_template
    ):
        if len(_route_cache) >= _ROUTE_CACHE_MAX:
            _route_cache.popitem(last=False)
        _route_cache[cache_key] = endpoint
    return endpoint


class RateLimitMiddleware:
    """Pure ASGI rate limiter with fast mount skip and cached route lookup."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = scope.get("path", "")
        if path.startswith(_SKIP_PREFIXES):
            await self.app(scope, receive, send)
            return
        request = Request(scope, receive)
        active: Limiter = request.app.state.limiter
        if not active.enabled:
            await self.app(scope, receive, send)
            return

        handler = route_endpoint(request.app, scope)
        if getattr(handler, _NOT_RATE_LIMITED, False) or _should_exempt(
            active, handler
        ):
            await self.app(scope, receive, send)
            return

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
            await error_response(scope, receive, send)
            return

        if not inject_headers:
            await self.app(scope, receive, send)
            return

        async def send_with_headers(message: Any) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers") or [])
                dummy = Response()
                active._inject_headers(dummy, request.state.view_rate_limit)
                for k, v in dummy.raw_headers:
                    headers.append((k, v))
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_headers)
