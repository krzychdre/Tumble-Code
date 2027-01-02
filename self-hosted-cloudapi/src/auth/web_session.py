"""Browser session-cookie authentication for the web task viewer.

The extension authenticates with Bearer JWTs, but a browser page needs a
cookie-based session. We mint a signed cookie after the Authentik OAuth
callback (see routers/browser.py), carrying the existing Session row id. Each
request re-validates that the Session is still active, so a cloud logoff
(/v1/client/sessions/{id}/remove, which flips Session.is_active) also
invalidates the web session.

The cookie is signed (not encrypted) with the app secret_key via itsdangerous;
it carries no secret, only the session/user ids, and is validated server-side
against the DB on every request.
"""

from datetime import datetime, timezone
from typing import Optional, TypedDict
from urllib.parse import urlsplit

from fastapi import Depends, Request
from itsdangerous import URLSafeTimedSerializer, BadSignature, SignatureExpired
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.responses import RedirectResponse, Response

from config.settings import settings
from src.auth.network_access import client_allowed
from src.database import get_db
from src.models.user import Session, User

COOKIE_NAME = "tumble_session"
_SALT = "tumble-web-session"
# 30 days — the web session stays valid until it expires or the user logs off.
MAX_AGE_SECONDS = 30 * 24 * 60 * 60

_serializer = URLSafeTimedSerializer(settings.secret_key, salt=_SALT)


class WebUser(TypedDict):
    user_id: str
    session_id: str
    email: str
    name: str
    image_url: Optional[str]


def cookie_should_be_secure(request: Request) -> bool:
    """Should the session cookie set on this request's response be ``Secure``?

    Yes when the browser reached us over https: the request itself is https,
    or it arrived on the host of a public address configured as https
    (``API_BASE_URL`` or ``WEB_PUBLIC_URL``), which is how a TLS-terminating
    proxy in front of uvicorn looks. No for plain http, which the LAN setup
    uses: a ``Secure`` cookie would never be sent back there and nobody could
    stay signed in.
    """
    if request.url.scheme == "https":
        return True
    host = urlsplit(f"//{request.headers.get('host', '')}").hostname
    if not host:
        return False
    for public in (settings.api_base_url, settings.web_public_url):
        parts = urlsplit(public or "")
        if parts.scheme == "https" and parts.hostname == host:
            return True
    return False


def set_session_cookie(
    response: Response, session_id: str, user_id: str, *, secure: bool = False
) -> None:
    """Attach a signed session cookie to a response. Pass
    ``secure=cookie_should_be_secure(request)``."""
    token = _serializer.dumps({"sid": session_id, "uid": user_id})
    response.set_cookie(
        key=COOKIE_NAME,
        value=token,
        max_age=MAX_AGE_SECONDS,
        httponly=True,
        samesite="lax",
        secure=secure,
        path="/",
    )


def clear_session_cookie(response: Response, *, secure: bool = False) -> None:
    """Remove the session cookie (logout)."""
    response.delete_cookie(
        key=COOKIE_NAME, path="/", httponly=True, samesite="lax", secure=secure
    )


def _decode_cookie(raw: str) -> Optional[dict]:
    try:
        return _serializer.loads(raw, max_age=MAX_AGE_SECONDS)
    except (BadSignature, SignatureExpired):
        return None


async def live_session(db: AsyncSession, session_id: str) -> Optional[Session]:
    """The session ``session_id`` while it is active and not expired, else None.

    Also how the bridge re-checks a browser socket's session after its
    handshake (src/realtime/sio.py)."""
    result = await db.execute(
        select(Session).where(Session.id == session_id, Session.is_active == True)  # noqa: E712
    )
    session = result.scalar_one_or_none()
    if session is None:
        return None

    if session.expires_at is not None:
        expires_at = session.expires_at
        # SQLite's aiosqlite driver returns naive datetimes even for columns
        # declared as DateTime(timezone=True); Postgres returns aware ones.
        if expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if expires_at <= datetime.now(timezone.utc):
            return None
    return session


async def resolve_web_user(
    raw_cookie: Optional[str], db: AsyncSession
) -> Optional[WebUser]:
    """Validate a raw signed session cookie value against the DB → WebUser | None.

    Shared by the HTTP dependency (`get_web_user_optional`) and the socket.io
    handshake, which reads the cookie from the ASGI environ rather than from a
    FastAPI Request. Returns None for missing/invalid/expired cookies,
    deactivated sessions, expired sessions (``Session.expires_at`` in the
    past, checked here since R10 — an expired session is treated exactly like
    a nonexistent one), or a user that no longer exists.
    """
    if not raw_cookie:
        return None

    data = _decode_cookie(raw_cookie)
    if not data:
        return None

    session_id = data.get("sid")
    if not session_id:
        return None

    row = (
        await db.execute(
            select(Session, User)
            .join(User, User.id == Session.user_id)
            .where(Session.id == session_id, Session.is_active == True)  # noqa: E712
        )
    ).one_or_none()
    if row is None:
        return None

    session, user = row
    if session.expires_at is not None:
        expires_at = session.expires_at
        if expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if expires_at <= datetime.now(timezone.utc):
            return None

    name = (f"{user.first_name or ''} {user.last_name or ''}").strip() or user.email
    return WebUser(
        user_id=user.id,
        session_id=session.id,
        email=user.email,
        name=name,
        image_url=user.image_url,
    )


async def get_web_user_optional(
    request: Request,
    db: AsyncSession = Depends(get_db),
) -> Optional[WebUser]:
    """Resolve the current browser user from the session cookie, or None.

    ``require_web_user`` turns None into the redirect to /app/login. A cookie presented from outside
    ``WEB_ALLOWED_NETWORKS`` is ignored, so a session opened on an allowed
    network does not keep working from anywhere else (on ``/shared`` pages,
    which are not behind the panel's gate).
    """
    if not client_allowed(request.client.host if request.client else None):
        return None
    return await resolve_web_user(request.cookies.get(COOKIE_NAME), db)


# Where a reader without a session is sent. Exactly this path: no "next"
# parameter, so after signing in the reader lands on /app.
LOGIN_PATH = "/app/login"


class LoginRequired(Exception):
    """Raised by a web route (or ``require_web_user``) when nobody is signed in.

    ``redirect_to_login``, registered on the app in main.py, turns it into the
    303 to ``LOGIN_PATH``, so the redirect is written once instead of in every
    route.
    """


async def require_web_user(
    user: Optional[WebUser] = Depends(get_web_user_optional),
) -> WebUser:
    """The signed-in browser user; raises ``LoginRequired`` when there is none.

    Built on ``get_web_user_optional``, so overriding that dependency (as the
    tests do) also signs a reader in here.
    """
    if user is None:
        raise LoginRequired()
    return user


async def redirect_to_login(request: Request, exc: LoginRequired) -> RedirectResponse:
    """Exception handler for ``LoginRequired``: 303 to the login page."""
    return RedirectResponse(url=LOGIN_PATH, status_code=303)
