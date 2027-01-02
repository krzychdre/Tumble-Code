"""Browser auth flow router.

Implements the browser-based authentication routes:
- GET /extension/sign-in
- GET /auth/clerk/callback
- GET /auth/error
"""

import hashlib
import logging
import re
import secrets
from typing import Optional

from fastapi import APIRouter, Depends, Query, Request
from itsdangerous import BadSignature, URLSafeTimedSerializer
from fastapi.responses import RedirectResponse, HTMLResponse, Response
from sqlalchemy.ext.asyncio import AsyncSession

from src.database import get_db
from src.auth.authentik import generate_pkce_pair, get_authorize_url
from src.auth.web_session import (
    WebUser,
    clear_session_cookie,
    cookie_should_be_secure,
    get_web_user_optional,
    set_session_cookie,
)
from src.services.auth_service import (
    store_oauth_state,
    get_oauth_state,
    get_or_create_user,
    create_session,
    create_ticket,
    client_callback_url,
    deactivate_session,
)
from src.auth.authentik import exchange_code_for_tokens, get_userinfo
from src.auth.network_access import client_allowed
from src.realtime.sio import end_web_session
from src.services.organizations import sync_organizations
from src.web.templating import templates
from config.auth import can_sign_in_on, front_channel
from config.settings import settings

# Marker stored as the OAuth `auth_redirect` for browser (web) logins. The
# shared /auth/clerk/callback branches on this: web logins set a session cookie
# and redirect to /app; everything else does the vscode:// bounce.
WEB_AUTH_REDIRECT = "web:/app"

logger = logging.getLogger(__name__)

# DEF-S3. The callback sends the browser, with a one-time sign-in ticket, to
# the stored auth_redirect, so only an editor's own callback URI (or a CLI's
# loopback callback, below) may be stored. An editor URI is a custom scheme,
# then "://publisher.name" and nothing else. That is exactly
# what the extension builds (packages/cloud/src/WebAuthService.ts:
# `${vscode.env.uriScheme}://${publisher}.${name}`), e.g.
# "vscode://QUB-IT.tumble-code", "vscode-insiders://...", "cursor://...".
# The callback path and the query are appended by the callback itself.
_AUTH_REDIRECT_RE = re.compile(
    r"(?P<scheme>[A-Za-z][A-Za-z0-9+.-]*)://[A-Za-z0-9-]+\.[A-Za-z0-9-]+"
)
# Schemes a browser opens itself (or that name local files) are never an
# editor callback, even when the rest of the value has the right shape.
_NON_EDITOR_SCHEMES = frozenset(
    {
        "http",
        "https",
        "javascript",
        "data",
        "file",
        "blob",
        "about",
        "ftp",
        "ws",
        "wss",
        "vbscript",
        "web",
    }
)


# The CLI's sign-in (RFC 8252 section 7.3, loopback redirect for native apps):
# the CLI listens on a port of this machine's loopback interface and asks for
# the ticket to come back there. Exactly "http://" + one of the three loopback
# names + ":" + a decimal port, and nothing after it: no path, query, fragment,
# user info or trailing slash (the callback appends "/auth/clerk/callback"
# itself, and a trailing slash would make that "//auth"). Lowercase only, as
# the CLI builds it. [0-9], not \d: in a str pattern \d also matches other
# scripts' digits. The first digit is never 0, so "08080" is refused; the
# range check below keeps the port in 1024..65535 (no privileged port, no
# overflow such as 99999). Nothing that resolves elsewhere gets through:
# "127.0.0.1.evil.com", "127.0.0.1:8080@evil.com", "0.0.0.0", "127.1" and a
# bare "localhost" without a port all fail the full match.
_LOOPBACK_REDIRECT_RE = re.compile(
    r"http://(?:127\.0\.0\.1|localhost|\[::1\]):(?P<port>[1-9][0-9]{3,4})"
)
_LOOPBACK_PORTS = range(1024, 65536)


def is_loopback_auth_redirect(value: str) -> bool:
    """True when ``value`` is a CLI's loopback callback, ``http://127.0.0.1:<port>`` and the like."""
    match = _LOOPBACK_REDIRECT_RE.fullmatch(value or "")
    return bool(match) and int(match.group("port")) in _LOOPBACK_PORTS


def is_allowed_auth_redirect(value: str) -> bool:
    """True when ``value`` is an editor callback URI or a CLI's loopback callback we may send a ticket to."""
    match = _AUTH_REDIRECT_RE.fullmatch(value or "")
    if match and match.group("scheme").lower() not in _NON_EDITOR_SCHEMES:
        return True
    return is_loopback_auth_redirect(value)


def _refuse_auth_redirect() -> HTMLResponse:
    return HTMLResponse(
        content=_auth_error_html(
            "Invalid sign-in request.",
            "The sign-in link does not return to an editor or to the CLI. Start the sign-in again from the extension or the CLI.",
        ),
        status_code=400,
    )


router = APIRouter(tags=["browser-auth"])


# The OAuth state is bound to the browser that started the sign-in. The
# extension and the CLI choose the state, and the callback used to accept it
# from whichever browser arrived with it: a sign-in link started by somebody
# else, or a callback URL (code and state) handed to another browser, ended
# in that browser. /extension/sign-in and /app/login now set a signed cookie
# for the state, one per sign-in (named after the state's hash, so two
# sign-ins started in one browser both finish), sent only to the callback;
# the callback refuses a state without its cookie before spending it.
# SameSite=Lax still sends it on the top-level redirect back from Authentik.
STATE_COOKIE = "tumble_oauth_state"
STATE_COOKIE_PATH = "/auth/clerk/callback"
STATE_COOKIE_MAX_AGE = 10 * 60  # the state row's own lifetime
_state_serializer = URLSafeTimedSerializer(
    settings.secret_key, salt="tumble-oauth-state-binding"
)


def _state_digest(state: str) -> str:
    return hashlib.sha256(state.encode("utf-8")).hexdigest()[:32]


def state_cookie(state: str) -> tuple[str, str]:
    """The name and value of the cookie that binds ``state`` to a browser."""
    digest = _state_digest(state)
    return f"{STATE_COOKIE}_{digest[:16]}", _state_serializer.dumps(digest)


def _bind_state(request: Request, response: Response, state: str) -> Response:
    name, value = state_cookie(state)
    response.set_cookie(
        name,
        value,
        max_age=STATE_COOKIE_MAX_AGE,
        path=STATE_COOKIE_PATH,
        httponly=True,
        samesite="lax",
        secure=cookie_should_be_secure(request),
    )
    return response


def _state_is_bound(request: Request, state: str) -> bool:
    name, _ = state_cookie(state)
    raw = request.cookies.get(name)
    if not raw:
        return False
    try:
        digest = _state_serializer.loads(raw, max_age=STATE_COOKIE_MAX_AGE)
    except BadSignature:
        return False
    return digest == _state_digest(state)


def _release_state(request: Request, response: Response, state: str) -> Response:
    name, _ = state_cookie(state)
    response.delete_cookie(
        name,
        path=STATE_COOKIE_PATH,
        httponly=True,
        samesite="lax",
        secure=cookie_should_be_secure(request),
    )
    return response


def _auth_success_html(redirect_url: str) -> str:
    """Render an HTML page that navigates to a vscode:// URI.

    Browsers often block HTTP 307 redirects to custom protocol URIs, so we
    return an HTML page whose script follows a fallback link instead
    (templates/auth_success.html).
    """
    return templates.get_template("auth_success.html").render(redirect_url=redirect_url)


def _auth_error_html(reason: str, detail: str = "") -> str:
    """Render an HTML error page for authentication failures (templates/auth_error.html)."""
    return templates.get_template("auth_error.html").render(
        reason=reason, detail=detail
    )


async def _start_sign_in(
    request: Request,
    db: AsyncSession,
    state: str,
    auth_redirect: str,
) -> Response:
    """Body of the extension's sign-in route.

    Refuses a redirect that is not an editor callback (DEF-S3), stores the
    state with a fresh PKCE verifier, and sends the browser to Authentik's
    authorize URL.
    """
    if not is_allowed_auth_redirect(auth_redirect):
        return _refuse_auth_redirect()
    code_verifier, code_challenge = generate_pkce_pair()

    if not await store_oauth_state(db, state, auth_redirect, code_verifier):
        logger.warning("Sign-in refused: its state is already in use")
        return HTMLResponse(
            content=_auth_error_html(
                "Invalid sign-in request.",
                "This sign-in link was already used. Start the sign-in again from the extension or the CLI.",
            ),
            status_code=400,
        )

    authorize_url = get_authorize_url(
        state=state,
        code_challenge=code_challenge,
        auth_redirect=auth_redirect,
        front=front_channel(request.headers.get("host")),
    )
    return _bind_state(request, RedirectResponse(url=authorize_url), state)


@router.get("/extension/sign-in")
async def sign_in_page(
    request: Request,
    state: str = Query(...),
    auth_redirect: str = Query(...),
    db: AsyncSession = Depends(get_db),
):
    """Redirect to Authentik OAuth authorize URL for sign-in."""
    return await _start_sign_in(request, db, state, auth_redirect)


@router.get("/app/login")
async def web_login(
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    """Start the Authentik OAuth flow for a browser (web viewer) login.

    Uses the same redirect URI as the extension flow; the callback distinguishes
    web logins via the WEB_AUTH_REDIRECT marker stored in the OAuth state.

    A browser that reached us under a name with no registered callback (the
    machine's second address, say) is first moved to ``WEB_PUBLIC_URL``: a
    sign-in started there can come back there, and the session cookie lands on
    the host the reader then keeps using.
    """
    host = request.headers.get("host")
    if settings.web_public_url and not can_sign_in_on(host):
        return RedirectResponse(
            url=f"{settings.web_public_url}/app/login", status_code=303
        )

    state = secrets.token_urlsafe(32)
    code_verifier, code_challenge = generate_pkce_pair()
    await store_oauth_state(db, state, WEB_AUTH_REDIRECT, code_verifier)
    authorize_url = get_authorize_url(
        state=state,
        code_challenge=code_challenge,
        auth_redirect=WEB_AUTH_REDIRECT,
        front=front_channel(host),
    )
    return _bind_state(request, RedirectResponse(url=authorize_url), state)


@router.post("/app/logout")
async def web_logout(
    request: Request,
    user: Optional[WebUser] = Depends(get_web_user_optional),
    db: AsyncSession = Depends(get_db),
):
    """Deactivate the session, clear the cookie, and land on the signed-out page.

    A POST (R10): logout changes server state, and a GET link can be forged:
    an ``<img src="/app/logout">`` on any same-site page used to be able to
    sign the reader out. The session row is deactivated too, so the logout
    ends the session everywhere (the extension's client tokens for the same
    Session stop working), not just in the browser that clicked.

    Nobody signed in gets the same redirect and cookie clear: a stale cookie
    for a session that is gone and a second click both land on the
    signed-out page.

    The redirect goes to /app/signed-out, never /app/login: /app/login
    redirects on to Authentik, another origin, and a browser applies the
    panel's ``form-action 'self'`` to every redirect that follows a form
    post, so the whole sign-out was refused. Authentik's own session also
    outlives ours, so going straight to it signed the reader back in.
    """
    if user is not None:
        await deactivate_session(db, user["session_id"])
        # Committed before the open tabs' sockets are closed, so their
        # reconnect finds the session gone.
        await db.commit()
        await end_web_session(user["session_id"])
    response = RedirectResponse(url="/app/signed-out", status_code=303)
    clear_session_cookie(response, secure=cookie_should_be_secure(request))
    return response


@router.get("/app/signed-out", response_class=HTMLResponse)
async def web_signed_out(request: Request):
    """Where a sign-out ends: a same-origin page with a link to sign in again."""
    return templates.TemplateResponse(request, "signed_out.html", {"user": None})


@router.get("/auth/clerk/callback")
async def auth_callback(
    request: Request,
    code: str = Query(...),
    state: str = Query(...),
    db: AsyncSession = Depends(get_db),
):
    """Authentik OAuth callback.

    Exchange code for tokens, create user/session, generate ticket,
    then render an HTML page that navigates back to VS Code via the
    vscode:// custom-protocol URI. A CLI's loopback redirect
    (http://127.0.0.1:<port>) gets a plain 303 instead, see below.

    Why HTML instead of HTTP 307 redirect?
    ---------------------------------------
    Many browsers (especially Chromium-based) block HTTP 3xx redirects
    to custom-protocol URIs (e.g. vscode://).  Returning an HTML page
    with window.location.assign() and a manual fallback link is the
    standard technique used by OAuth providers (Clerk, Auth0, etc.).
    """
    # Only the browser that started this sign-in may finish it; checked before
    # the state is read, so another browser's attempt does not spend it.
    if not _state_is_bound(request, state):
        logger.warning(
            "Auth callback refused: state %s was not started in this browser",
            state[:8] if state else "empty",
        )
        return HTMLResponse(
            content=_auth_error_html(
                "This sign-in was started in another browser.",
                "Finish the sign-in in the browser that opened the sign-in page, or start it again here.",
            ),
            status_code=400,
        )

    # Retrieve and consume stored state, then commit before outbound Authentik
    # HTTP calls so no database transaction/connection is held across the network.
    state_store = await get_oauth_state(db, state)
    if state_store is None:
        logger.warning(
            "Auth callback received with invalid or expired state: %s",
            state[:8] if state else "empty",
        )
        return HTMLResponse(
            content=_auth_error_html(
                "Invalid or expired authentication state.",
                "The authentication session may have timed out. Please try signing in again.",
            ),
            status_code=400,
        )
    auth_redirect = state_store.auth_redirect
    code_verifier = state_store.code_verifier
    await db.commit()

    # A web sign-in ends in a panel session cookie, so it is refused to a client
    # the panel itself would refuse, before the code is spent. The extension's
    # flow is not the panel and is not gated.
    client = request.client.host if request.client else None
    if auth_redirect == WEB_AUTH_REDIRECT and not client_allowed(client):
        logger.warning("[web-access] refused a web sign-in callback from %s", client)
        return HTMLResponse(
            content=_auth_error_html(
                "This panel is not open to your address.",
                "The server answers the web panel only to the networks listed in WEB_ALLOWED_NETWORKS.",
            ),
            status_code=403,
        )

    # A state row whose redirect is neither the web marker nor an editor or
    # loopback callback (stored before DEF-S3 was fixed, say) never gets a
    # ticket.
    if auth_redirect != WEB_AUTH_REDIRECT and not is_allowed_auth_redirect(
        auth_redirect
    ):
        logger.warning(
            "Auth callback refused: the stored auth_redirect is not an editor callback URI"
        )
        return _refuse_auth_redirect()

    # Exchange authorization code for tokens. The browser followed the
    # authorization request's redirect URI to get here, so the host it arrived
    # on names that same redirect URI.
    redirect_uri = front_channel(request.headers.get("host")).redirect_uri
    try:
        tokens = await exchange_code_for_tokens(
            code, code_verifier, redirect_uri=redirect_uri
        )
    except Exception as e:
        logger.error("Token exchange failed (redirect_uri %s): %s", redirect_uri, e)
        return HTMLResponse(
            content=_auth_error_html(
                "Token exchange failed.",
                "The authorization code could not be exchanged for tokens. Please try again.",
            ),
            status_code=502,
        )

    access_token = tokens.get("access_token", "")

    # Get user info from Authentik
    try:
        userinfo = await get_userinfo(access_token)
    except Exception as e:
        logger.error("Userinfo fetch failed: %s", e)
        return HTMLResponse(
            content=_auth_error_html(
                "Failed to retrieve user information.",
                "The user info endpoint returned an error. Please try again.",
            ),
            status_code=502,
        )

    try:
        user = await get_or_create_user(db, userinfo)
    except ValueError:
        logger.error("Userinfo response missing subject (sub)")
        return HTMLResponse(
            content=_auth_error_html(
                "Failed to retrieve user information.",
                "The identity provider returned an incomplete profile. Please try again.",
            ),
            status_code=502,
        )
    # Commits the user before sync_organizations fetches Authentik groups outside the TX.
    await db.commit()
    await sync_organizations(db)

    # Create only the session here. The client token is minted later, at
    # POST /v1/client/sign_ins, so the raw token can be handed back to the
    # extension in the same request (the DB only stores its hash, so a token
    # created here would be unrecoverable).
    session = await create_session(db, user.id)

    # Browser (web viewer) login: set a signed session cookie and redirect to
    # the task list instead of bouncing back to VS Code.
    if auth_redirect == WEB_AUTH_REDIRECT:
        # The internal user id, never the e-mail address: logs are read and
        # kept by more people and for longer than the users table.
        logger.info("Web auth callback successful for user %s", user.id)
        response = _release_state(
            request, RedirectResponse(url="/app", status_code=303), state
        )
        set_session_cookie(
            response,
            session_id=session.id,
            user_id=user.id,
            secure=cookie_should_be_secure(request),
        )
        return response

    ticket_code = await create_ticket(db, session.id)
    redirect_url = auth_redirect
    vscode_uri = client_callback_url(redirect_url, ticket_code, state)

    # A CLI's loopback redirect is plain http, which a browser follows from a
    # 3xx, so no page is needed. A redirect also suits a CLI on another
    # machine (an ssh session): the browser then fails to reach the port, but
    # its address bar holds the whole callback URL, which the reader copies
    # into the terminal. no-store keeps the ticket out of any cache.
    if is_loopback_auth_redirect(redirect_url):
        logger.info(
            "Auth callback successful for user %s, redirecting to the CLI", user.id
        )
        return _release_state(
            request,
            RedirectResponse(
                url=vscode_uri, status_code=303, headers={"Cache-Control": "no-store"}
            ),
            state,
        )

    logger.info("Auth callback successful for user %s, redirecting to VS Code", user.id)

    return _release_state(
        request, HTMLResponse(content=_auth_success_html(vscode_uri)), state
    )


@router.get("/auth/error")
async def auth_error_page(
    reason: str = Query("unknown"),
):
    """Display an authentication error page."""
    reasons = {
        "invalid_state": "Invalid or expired authentication state.",
        "token_exchange_failed": "Token exchange failed.",
        "userinfo_failed": "Failed to retrieve user information.",
    }
    message = reasons.get(reason, "An unknown authentication error occurred.")
    return HTMLResponse(content=_auth_error_html(message), status_code=400)
