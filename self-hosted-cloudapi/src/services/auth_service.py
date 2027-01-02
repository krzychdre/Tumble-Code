"""Authentication service - handles sign-in, session, and user management."""

import hashlib
import logging
import secrets
import urllib.parse
from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import delete, or_, select, update
from sqlalchemy.exc import IntegrityError

from src.models.user import User, Session, ClientToken, Ticket
from src.models.oauth import AuthentikStateStore
from src.services.periodic import run_periodic
from config.settings import settings

logger = logging.getLogger(__name__)

# A used token's expiry is rewritten at most once per this interval, so the
# extension's refresh (about once a minute) does not write a row every time.
_EXPIRY_REFRESH_INTERVAL = timedelta(days=1)


def _client_token_expiry(now: datetime) -> Optional[datetime]:
    """Expiry for a client token used at ``now``; None when expiry is off."""
    days = settings.client_token_idle_days
    return now + timedelta(days=days) if days > 0 else None


def _as_utc(value: datetime) -> datetime:
    # SQLite's aiosqlite driver returns naive datetimes even for
    # DateTime(timezone=True) columns; Postgres returns aware ones.
    return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)


async def get_or_create_user(db: AsyncSession, userinfo: dict) -> User:
    """Create or update the user an Authentik userinfo response describes.

    Without ``given_name``/``family_name`` the names come from ``name``: its
    first word, and its last word when there are two or more.
    """
    raw_sub = userinfo.get("sub")
    if not isinstance(raw_sub, str) or not raw_sub.strip():
        raise ValueError("Missing or empty Authentik subject (sub)")
    authentik_id = raw_sub.strip()
    email = userinfo.get("email", "")
    name = userinfo.get("name", "")
    first_name = userinfo.get("given_name", name.split(" ")[0] if name else "")
    last_name = userinfo.get(
        "family_name", name.split(" ")[-1] if name and len(name.split()) > 1 else ""
    )
    image_url = userinfo.get("picture", "")

    result = await db.execute(select(User).where(User.authentik_id == authentik_id))
    user = result.scalar_one_or_none()

    if user is None:
        user = User(
            authentik_id=authentik_id,
            email=email,
            first_name=first_name,
            last_name=last_name,
            image_url=image_url,
        )
        db.add(user)
        await db.flush()
    else:
        user.email = email
        user.first_name = first_name
        user.last_name = last_name
        if image_url:
            user.image_url = image_url

    return user


async def create_session(
    db: AsyncSession,
    user_id: str,
) -> Session:
    """Create a new session for a user (no client token yet)."""
    session = Session(user_id=user_id)
    db.add(session)
    await db.flush()
    return session


async def create_client_token(
    db: AsyncSession,
    session_id: str,
) -> tuple[ClientToken, str]:
    """Issue a fresh client token bound to an existing session.

    The raw token is only returned here; the DB stores only its SHA-256 hash,
    so callers MUST hand the raw value back to the client in the same request.
    """
    raw_token = secrets.token_urlsafe(48)
    token_hash = hashlib.sha256(raw_token.encode()).hexdigest()

    client_token = ClientToken(
        session_id=session_id,
        token_hash=token_hash,
        expires_at=_client_token_expiry(datetime.now(timezone.utc)),
    )
    db.add(client_token)
    await db.flush()

    return client_token, raw_token


def client_callback_url(auth_redirect: str, ticket_code: str, state: str) -> str:
    """The client's callback URI that carries a sign-in ticket.

    The extension's handleUri() routes on the path "/auth/clerk/callback",
    while ``auth_redirect`` is only the base URI (e.g.
    "vscode://RooVeterinaryInc.roo-cline"), so the path is appended here. The
    query values are URL-encoded so that +, = or / in the ticket or the state
    do not corrupt the URI.
    """
    query = urllib.parse.urlencode({"code": ticket_code, "state": state})
    return f"{auth_redirect}/auth/clerk/callback?{query}"


async def create_ticket(
    db: AsyncSession,
    session_id: str,
    ttl_minutes: int = 5,
) -> str:
    """Create a single-use ticket for the Clerk sign-in flow."""
    code = secrets.token_urlsafe(32)
    ticket = Ticket(
        code=code,
        session_id=session_id,
        expires_at=datetime.now(timezone.utc) + timedelta(minutes=ttl_minutes),
    )
    db.add(ticket)
    await db.flush()
    return code


async def validate_ticket(
    db: AsyncSession,
    code: str,
) -> Optional[Session]:
    """Redeem a ticket and return its session; None when unknown, used or expired.

    One conditional UPDATE, so of two concurrent redemptions only one finds
    the ticket unused.
    """
    now = datetime.now(timezone.utc)
    session_id = await db.scalar(
        update(Ticket)
        .where(
            Ticket.code == code,
            Ticket.used.is_(False),
            Ticket.expires_at > now,
        )
        .values(used=True)
        .returning(Ticket.session_id)
    )
    if session_id is None:
        return None
    return await db.scalar(
        select(Session).where(
            Session.id == session_id,
            Session.is_active.is_(True),
            or_(Session.expires_at.is_(None), Session.expires_at > now),
        )
    )


async def validate_client_token(
    db: AsyncSession,
    raw_token: str,
) -> Optional[Session]:
    """Validate a client token and return the associated session.

    Client tokens expire after ``client_token_idle_days`` without use (DEF-S11).
    Each use moves the expiry forward. A token issued before expiry existed
    (``expires_at`` NULL) is still accepted and gets its first expiry here, so
    nobody is signed out by the upgrade.
    """
    token_hash = hashlib.sha256(raw_token.encode()).hexdigest()

    result = await db.execute(
        select(ClientToken).where(ClientToken.token_hash == token_hash)
    )
    client_token = result.scalar_one_or_none()

    if client_token is None:
        return None

    now = datetime.now(timezone.utc)
    if client_token.expires_at is not None and _as_utc(client_token.expires_at) <= now:
        return None

    session = await db.scalar(
        select(Session).where(
            Session.id == client_token.session_id,
            Session.is_active.is_(True),
            or_(Session.expires_at.is_(None), Session.expires_at > now),
        )
    )
    if session is None:
        return None

    new_expiry = _client_token_expiry(now)
    if new_expiry is not None and (
        client_token.expires_at is None
        or new_expiry - _as_utc(client_token.expires_at) >= _EXPIRY_REFRESH_INTERVAL
    ):
        client_token.expires_at = new_expiry
        await db.flush()

    return session


async def store_oauth_state(
    db: AsyncSession,
    state: str,
    auth_redirect: str,
    code_verifier: str,
    ttl_minutes: int = 10,
) -> bool:
    """Store OAuth state and PKCE code verifier. False when ``state`` is taken.

    The extension and the CLI choose the state themselves, so a second
    sign-in with a state already stored (expired or not) is refused instead
    of failing the request on the primary key. Call it before anything else
    is written in the request: a lost insert race rolls the session back.
    """
    if await db.get(AuthentikStateStore, state) is not None:
        return False
    state_store = AuthentikStateStore(
        state=state,
        auth_redirect=auth_redirect,
        code_verifier=code_verifier,
        expires_at=datetime.now(timezone.utc) + timedelta(minutes=ttl_minutes),
    )
    db.add(state_store)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        return False
    return True


async def get_oauth_state(
    db: AsyncSession,
    state: str,
) -> Optional[AuthentikStateStore]:
    """Retrieve, validate, and consume OAuth state.

    The row is single-use (R10): it is atomically deleted and returned in one
    statement, so of two concurrent callbacks carrying the same state only one
    receives it and a replayed callback finds nothing. On the not-found path
    nothing is deleted, and expired rows wait for ``purge_expired_auth_rows``.
    """
    result = await db.execute(
        delete(AuthentikStateStore)
        .where(
            AuthentikStateStore.state == state,
            AuthentikStateStore.expires_at > datetime.now(timezone.utc),
        )
        .execution_options(synchronize_session=False)
        .returning(AuthentikStateStore)
    )
    state_store = result.scalar_one_or_none()
    if state_store is not None:
        await db.flush()
    return state_store


async def deactivate_session(
    db: AsyncSession,
    session_id: str,
) -> None:
    """Deactivate a session (logout)."""
    result = await db.execute(select(Session).where(Session.id == session_id))
    session = result.scalar_one_or_none()
    if session:
        session.is_active = False
        await db.flush()


async def purge_expired_auth_rows(
    db: AsyncSession, now: Optional[datetime] = None
) -> int:
    """Delete expired single-use and idle-expired auth rows; return how many.

    R10: OAuth state rows, login tickets and client tokens carry an expiry but
    were never removed, so the three tables only ever grew. Tickets are
    removed once expired, used or not — a used ticket is dead weight the same
    way an expired one is, and ``validate_ticket`` has already made it
    unusable. Client tokens are removed only when expiry is actually on
    (``client_token_idle_days > 0``): a NULL ``expires_at`` means never-expire
    by configuration, and such rows must stay.

    Not per-user: these tables have no owner-facing retention policy and
    expiry is intrinsic to each row, so this runs in its own loop
    (``run_auth_purge_loop``), whether or not the retention sweep is on.
    """
    now = now or datetime.now(timezone.utc)
    total = 0

    # Callers may pass a naive ``now`` (SQLite habits); make it explicitly UTC
    # so the bound value compares like with like on both databases.
    expired = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)

    states = await db.execute(
        delete(AuthentikStateStore).where(AuthentikStateStore.expires_at < expired)
    )
    total += states.rowcount or 0

    tickets = await db.execute(delete(Ticket).where(Ticket.expires_at < expired))
    total += tickets.rowcount or 0

    if settings.client_token_idle_days > 0:
        tokens = await db.execute(
            delete(ClientToken).where(ClientToken.expires_at < expired)
        )
        total += tokens.rowcount or 0

    if total:
        await db.flush()
    return total


AUTH_PURGE_SECONDS = 3600


async def _purge(db: AsyncSession) -> None:
    purged = await purge_expired_auth_rows(db)
    await db.commit()
    if purged:
        logger.info("[auth] purged %s expired auth row(s)", purged)


async def run_auth_purge_loop() -> None:
    """Purge expired auth rows now and then every ``AUTH_PURGE_SECONDS``,
    forever."""
    await run_periodic("auth", AUTH_PURGE_SECONDS, _purge, sleep_first=False)
