"""FastAPI application factory and lifespan management."""

import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI
from starlette.middleware.gzip import GZipMiddleware

from config.auth import is_loopback_host
from config.settings import settings
from src.auth.network_access import WebAccessMiddleware, describe_policy
from src.auth.web_session import LoginRequired, redirect_to_login
from src.auth.origins import trusted_origins
from src.logging_setup import configure_logging
from src.middleware.content_security_policy import ContentSecurityPolicyMiddleware
from src.middleware.cors import setup_cors
from src.middleware.csrf import CsrfOriginMiddleware
from src.middleware.request_logging import RequestLoggingMiddleware
from src.middleware.rate_limit import RateLimitMiddleware, limiter
from src.services.auth_service import run_auth_purge_loop
from src.services.organizations import run_organization_sync_loop
from src.services.recall_cards import run_recall_loop
from src.routers import (
    auth,
    budgets,
    extension,
    settings as settings_router,
    events,
    error_reports,
    browser,
    llm_exchanges,
    recall,
    sessions,
)
from src.routers import task_images
from src.routers import session_handoff
from src.routers import session_knowledge
from src.routers import (
    shared,
    web_dataset,
    web_diagnostics,
    web_metrics,
    web_organizations,
    web_projects,
    web_settings,
    web_tasks,
)
from src.web.static_files import VersionedStaticFiles


configure_logging(settings.log_level)
logger = logging.getLogger(__name__)


def _log_banner() -> None:
    """Log the effective configuration once at startup."""
    logger.info("Tumble Cloud API started")
    logger.info("  API Base URL: %s", settings.api_base_url)
    logger.info("  Authentik URL: %s", settings.authentik_base_url)
    logger.info("  JWT Algorithm: %s", settings.jwt_algorithm)
    logger.info("  Web panel open to: %s", describe_policy())
    if settings.web_public_url:
        logger.info("  Web panel public URL: %s", settings.web_public_url)
    elif settings.web_allowed_networks and is_loopback_host(
        urlsplit(settings.authentik_base_url).hostname
    ):
        # The allowlist lets other machines in, but sign-in would still send
        # them to localhost, which on their side is themselves.
        logger.warning(
            "WEB_ALLOWED_NETWORKS is set but WEB_PUBLIC_URL is not; "
            "other machines can open the panel but cannot sign in"
        )
    logger.info("  Trusted web origins: %s", ", ".join(trusted_origins()))
    if settings.cors_origins_has_wildcard:
        # Kept running rather than refused: every .env copied from an older
        # .env.example carries "*", and a rebuild must not stop the service.
        logger.warning(
            "CORS_ORIGINS contains '*', which is no longer honoured "
            "(it let any web page act with a signed-in reader's cookie); "
            "remove it and list extra origins explicitly if you need any"
        )
    logger.info(
        "  Telemetry: %s", "enabled" if settings.telemetry_enabled else "disabled"
    )
    logger.info("  Bridge: %s", "enabled" if settings.bridge_enabled else "disabled")
    logger.info(
        "  Retention sweep: %s",
        f"every {settings.retention_sweep_hours}h"
        if settings.retention_sweep_enabled
        else "disabled",
    )


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application lifespan: startup and shutdown events.

    No create_all here: the schema is db-migrate.sh's job (the container runs
    it before uvicorn, `make migrate` runs it locally), see src/db_bootstrap.py.
    Building tables at startup left them without an alembic_version row, so a
    later migrate took the database for LEGACY and the migrations that create
    tables failed on tables that already existed.
    """
    # Imported here so tests can point src.database.engine elsewhere.
    from src.auth.authentik import close_http_client, init_http_client
    from src.database import engine
    from src.realtime.sio import flush_pending_messages, sio

    init_http_client()
    _log_banner()

    sweeper = None
    if settings.retention_sweep_enabled:
        from src.services.retention_scheduler import run_retention_loop

        sweeper = asyncio.create_task(run_retention_loop())

    card_builder = asyncio.create_task(run_recall_loop())
    organization_sync = asyncio.create_task(run_organization_sync_loop())
    auth_purge = asyncio.create_task(run_auth_purge_loop())

    yield

    # Shutdown
    for loop_task in (sweeper, card_builder, organization_sync, auth_purge):
        if loop_task is None:
            continue
        loop_task.cancel()
        try:
            await loop_task
        except asyncio.CancelledError:
            pass
    if settings.bridge_enabled:
        # Close the bridge: stop engine.io's background tasks and disconnect
        # every client, so shutdown does not wait on them (and so a connecting
        # client cannot ride a half-closed server). The service task starts
        # lazily on the first connection, so shutdown() is only awaited when
        # there is something to stop (calling it before any connection exists
        # would await a None task handle).
        if sio.eio.service_task_handle is not None:
            await sio.shutdown()
    # Streamed partial rows the bridge is still holding back (the disconnects
    # above wrote their sockets' rows already): write them before the engine
    # goes away. Nothing is held when the bridge is off.
    await flush_pending_messages()
    await close_http_client()
    await engine.dispose()
    logger.info("Tumble Cloud API stopped")


app = FastAPI(
    title="Tumble Code Cloud API",
    description="Self-hosted Tumble Code Cloud API compatible with the Tumble Code VS Code extension",
    version="0.1.0",
    lifespan=lifespan,
)

# Setup middleware
# Innermost, so it sees each response exactly as the app produced it: the
# BaseHTTPMiddleware layers above re-stream a body in chunks, and outside them
# GZip would compress even a 30-byte /health answer. Every response the client
# accepts gzip for leaves compressed: socket.io from 67 KB to 17 KB,
# app.css from 58 KB to 14 KB, pages and JSON alike. Bodies under 1 KB stay plain
# (not worth the CPU). Starlette skips text/event-stream and anything already
# carrying a Content-Encoding, which covers the socket.io bridge's own
# compression.
app.add_middleware(GZipMiddleware, minimum_size=1024)
setup_cors(app)
# Outside CORS (a preflight is an OPTIONS and passes), inside the request
# logging, so a refused forgery is still logged with its 403.
app.add_middleware(CsrfOriginMiddleware)
# Inside the request logging, so a refused request is still logged with its 403.
app.add_middleware(WebAccessMiddleware)
app.add_middleware(RequestLoggingMiddleware)
# Outermost of these, so the 403 page the access middleware renders carries
# the policy too. It only adds a header to /app and /shared HTML responses.
app.add_middleware(ContentSecurityPolicyMiddleware)

# Apply rate limiter if enabled
if settings.rate_limit_enabled and limiter is not None:
    app.state.limiter = limiter
    app.add_middleware(RateLimitMiddleware)

# A web route that needs a signed-in reader raises LoginRequired (usually via
# the require_web_user dependency); this sends the browser to the login page.
app.add_exception_handler(LoginRequired, redirect_to_login)

# Register routers
# Clerk-compatible auth facade
app.include_router(auth.router)

# Browser auth flow routes
app.include_router(browser.router)

# Extension API
app.include_router(extension.router)

# Cross-session recall for the extension
app.include_router(recall.router)

# Cloud sessions JSON API for the extension and CLI
app.include_router(sessions.router)

# Spend budgets JSON API (/api/budgets/summary) and settings CRUD
app.include_router(budgets.router)
app.include_router(budgets.web_router)

# Settings API
app.include_router(settings_router.router)

# Events API
app.include_router(events.router)

# Error reports from the extension (the problem report page reads them)
app.include_router(error_reports.router)

# LLM exchange recording (the dataset page reads them)
app.include_router(llm_exchanges.router)

# Images the task messages point to by path (the task page shows them)
app.include_router(task_images.router)

# Session handoff API (cross-device / cross-agent)
app.include_router(session_handoff.router)

# Session knowledge (pins, tags, notes) and Markdown exports
app.include_router(session_knowledge.router)


# Web UI: task list and task page, metrics, diagnostics, retention settings,
# organizations, projects, share links.
# /app/tasks/{task_id} (GET) is registered before /app/tasks/bulk-delete (POST),
# as it always was; tests/test_route_table.py pins the pairs whose paths overlap.
app.include_router(web_tasks.router)
app.include_router(web_metrics.router)
app.include_router(web_diagnostics.router)
app.include_router(web_dataset.router)
app.include_router(web_settings.router)
app.include_router(web_organizations.router)
app.include_router(web_projects.router)
app.include_router(shared.router)

# Static assets for the web UI (CSS, vendored JS, the renderer). A URL with the
# current ?v= token is cached for a year, see src/web/static_files.py.
_STATIC_DIR = Path(__file__).resolve().parent / "web" / "static"
app.mount("/static", VersionedStaticFiles(directory=str(_STATIC_DIR)), name="static")


# Live remote-control bridge (socket.io). Mounted as a sub-app so `app` stays a
# FastAPI instance (tests rely on app.dependency_overrides). The engine.io
# endpoint lands at settings.bridge_path (default /bridge/socket.io), the same
# value the extension and the web panel are told to connect to.
#
# NOTE: starlette's Mount (>=0.50) no longer strips the mount prefix from
# scope["path"]; it only adjusts root_path. engine.io matches its endpoint
# against the raw scope["path"] and ignores root_path, so socketio_path must
# repeat the mount prefix or every handshake falls through to a 404, which
# crashes the WebSocket with "Expected ASGI message 'websocket.accept'...".
def mount_bridge(target: FastAPI, bridge_path: str) -> None:
    """Mount the socket.io app so its endpoint is exactly ``bridge_path``.

    ``/bridge/socket.io`` mounts at ``/bridge`` with socketio_path
    ``bridge/socket.io``. Settings guarantees at least two segments.
    """
    import socketio
    from src.realtime.sio import sio

    prefix = bridge_path.rsplit("/", 1)[0]
    target.mount(prefix, socketio.ASGIApp(sio, socketio_path=bridge_path.lstrip("/")))


if settings.bridge_enabled:
    mount_bridge(app, settings.bridge_path)


@app.get("/health")
async def health_check():
    """Liveness: the process answers. Never touches the database, so a dead
    DB does not take the whole container down with it."""
    return {"status": "ok", "version": "0.1.0"}


@app.get("/health/ready")
async def readiness_check():
    """Readiness: the app can actually serve requests, i.e. the database
    answers ``SELECT 1``. Returns 503 when it does not, so orchestrators and
    the Docker healthcheck route traffic or restart accordingly."""
    from sqlalchemy import text

    # Imported here (like lifespan does) so tests can point src.database.engine
    # at their own fixture.
    from src.database import engine

    try:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
    except Exception as exc:
        logger.warning("readiness check failed: %s", exc)
        from fastapi.responses import JSONResponse

        return JSONResponse({"status": "unavailable"}, status_code=503)
    return {"status": "ready", "version": "0.1.0"}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "src.main:app",
        host="0.0.0.0",
        port=settings.port,
        reload=True,
    )
