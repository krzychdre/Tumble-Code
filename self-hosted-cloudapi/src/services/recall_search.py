"""Recall: which session cards a reader may find, the search, and reading one.

The reader is a user working in project C (resolved from their folder within
their tenant, services/projects). The rule, symmetric by design:

* ``scope(C) = none``: nothing at all (the API answers 404);
* a card of C: ``owner`` shows only the reader's own, ``members`` and
  ``organization`` everyone's;
* a card of another project P: only when C and P are both ``organization``.

Nothing is ever visible across tenants. ``visible`` is the one place the rule
is written; the search and the read both filter with it.
"""

import json
import re
import time
from dataclasses import dataclass
from datetime import datetime, timezone

import anyio
from sqlalchemy import and_, case, func, select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import TextClause

from src.models.project import SCOPE_ORGANIZATION, SCOPE_OWNER, Project
from src.models.recall import RecallLog, SessionCard
from src.models.task import TaskMessage
from src.models.user import User
from src.services.anonymizer import redact_secrets
from src.services.organizations import membership_of
from src.services.recall_text import SIMPLE, query_words, tsquery, words
from src.services.session_quality import (
    KIND_COMPLETION,
    KIND_COMPLETION_REPLY,
    KIND_INTERVENTION,
)
from src.services.task_access import (
    TeamTaskVerdict,
    org_feed_verdict,
    org_settings_for,
    task_view_access_by_id,
)
from src.services.task_summary import strip_task_wrappers

QUERY_MAX = 200
LIMIT_MAX = 10
PAGE_CHARS = 8000
SNIPPET_CHARS = 300
SNIPPETS = 2
# A hit's weight halves every 90 days.
HALF_LIFE_MS = 90 * 24 * 3600 * 1000
STATEMENT_TIMEOUT_MS = 300
CANDIDATES = 100
# A subtask's title and prompt are the long brief a delegating agent wrote, so
# its words match often; the user's own sessions should come first.
SUBTASK_WEIGHT = 0.5


class BadQuery(Exception):
    pass


async def _org_team_verdict(
    db: AsyncSession, user_id: str, project: Project
) -> TeamTaskVerdict | None:
    """Resolve the organization feed verdict for ``project``; ``None`` for personal."""
    if project.organization_id is None:
        return None
    membership = await membership_of(db, project.organization_id, user_id)
    if membership is None:
        return TeamTaskVerdict.NONE
    org_settings = await org_settings_for(db, project.organization_id)
    return org_feed_verdict(membership.role, org_settings)


def visible(
    user_id: str,
    project: Project,
    wide: bool,
    *,
    team_verdict: TeamTaskVerdict | None = None,
):
    """The cards ``user_id`` working in ``project`` may see. ``wide`` asks for
    other projects too, which only an ``organization`` project gets.

    When ``team_verdict`` is provided (always done by ``search`` and ``read``
    for org projects), anything other than ``TeamTaskVerdict.READ`` restricts
    results strictly to ``SessionCard.author_id == user_id``.

    The projects are named by a subquery, not a join: joined, the planner
    drives the search from the projects table into the word index even for
    one project, and a common word then reads most of the tenant."""
    tenant = SessionCard.tenant_id == project.tenant_id
    owner_only = team_verdict is not None and team_verdict is not TeamTaskVerdict.READ
    if wide and project.recall_scope == SCOPE_ORGANIZATION:
        shared = select(Project.id).where(
            Project.tenant_id == project.tenant_id,
            Project.recall_scope == SCOPE_ORGANIZATION,
        )
        clause = and_(tenant, SessionCard.project_id.in_(shared))
        return and_(clause, SessionCard.author_id == user_id) if owner_only else clause
    same = and_(tenant, SessionCard.project_id == project.id)
    if project.recall_scope == SCOPE_OWNER or owner_only:
        return and_(same, SessionCard.author_id == user_id)
    return same


@dataclass(frozen=True)
class Hit:
    session_id: str
    project_name: str
    author: str
    last_ts: int
    title: str
    completed: bool
    snippets: list[str]


@dataclass(frozen=True)
class SearchResult:
    hits: list[Hit]
    too_broad: bool


def statement_timeout(milliseconds) -> TextClause:
    """``SET LOCAL statement_timeout`` as a statement with a bound parameter.

    SET takes no bind parameters, so the value used to be formatted into the
    SQL text. It is a module constant today, but a value formatted into SQL
    is one refactor away from an injection; ``set_config(..., true)`` is the
    same transaction-local setting and takes the value as a parameter, which
    must be a positive integer number of milliseconds.
    """
    value = int(milliseconds)
    if value < 1:
        raise ValueError(f"statement timeout must be positive, not {value}")
    return text("SELECT set_config('statement_timeout', :timeout, true)").bindparams(
        timeout=str(value)
    )


async def search(
    db: AsyncSession,
    user_id: str,
    project: Project,
    query: str,
    wide: bool,
    limit: int,
    exclude_task_id: str | None,
) -> SearchResult:
    if not query or not query.strip():
        raise BadQuery()
    expression = tsquery(query)
    if not expression:
        raise BadQuery()
    started = time.monotonic()
    ts_query = func.to_tsquery(SIMPLE, expression)
    now_ms = int(time.time() * 1000)
    clamped_last_ts = case(
        (SessionCard.last_ts > now_ms, now_ms), else_=SessionCard.last_ts
    )
    score = (
        func.ts_rank(SessionCard.search_vector, ts_query)
        * func.power(0.5, (now_ms - clamped_last_ts) / HALF_LIFE_MS)
        * case((SessionCard.is_subtask, SUBTASK_WEIGHT), else_=1.0)
    )
    team_verdict = await _org_team_verdict(db, user_id, project)
    # Two steps: the most recent matching cards, then the best of those. A
    # common word matches most of a tenant; ranking every match would read
    # them all, while the newest CANDIDATES come straight off the recency
    # index. An older card ranks lower anyway (the age decay).
    candidates = (
        select(SessionCard.task_id)
        .where(
            visible(user_id, project, wide, team_verdict=team_verdict),
            SessionCard.search_vector.op("@@")(ts_query),
        )
        .order_by(SessionCard.last_ts.desc())
        .limit(CANDIDATES)
    )
    if exclude_task_id:
        candidates = candidates.where(SessionCard.task_id != exclude_task_id)
    candidates = candidates.subquery()
    statement = (
        select(SessionCard, Project.name, User)
        .join(candidates, candidates.c.task_id == SessionCard.task_id)
        .join(Project, Project.id == SessionCard.project_id)
        .join(User, User.id == SessionCard.author_id, isouter=True)
        .order_by(score.desc())
        .limit(limit)
    )

    try:
        # The timeout lives and dies with the savepoint, so a cancelled search
        # leaves the session usable for the log row below.
        async with db.begin_nested():
            await db.execute(statement_timeout(STATEMENT_TIMEOUT_MS))
            rows = (await db.execute(statement)).all()
    except DBAPIError as error:
        if not _is_statement_timeout(error):
            raise
        await _log(db, user_id, project, "search", query, 0, started)
        return SearchResult([], too_broad=True)

    terms = query_words(query)
    hits = [
        Hit(
            session_id=card.task_id,
            project_name=name,
            author=_author(author),
            last_ts=card.last_ts,
            title=card.title,
            completed=card.completed,
            snippets=snippets(card.body, terms),
        )
        for card, name, author in rows
    ]
    await _log(db, user_id, project, "search", query, len(hits), started)
    return SearchResult(hits, too_broad=False)


@dataclass(frozen=True)
class Page:
    hit: Hit
    part: str
    text: str
    next_offset: int | None


async def read(
    db: AsyncSession,
    user_id: str,
    project: Project,
    session_id: str,
    part: str,
    offset: int,
) -> Page | None:
    """One page of a session the reader may see; None when it is not one."""
    started = time.monotonic()
    team_verdict = await _org_team_verdict(db, user_id, project)
    row = (
        await db.execute(
            select(SessionCard, Project.name, User)
            .join(Project, Project.id == SessionCard.project_id)
            .join(User, User.id == SessionCard.author_id, isouter=True)
            .where(
                visible(user_id, project, wide=True, team_verdict=team_verdict),
                SessionCard.task_id == session_id,
            )
        )
    ).first()
    if row is None:
        return None
    card, name, author = row
    if card.author_id != user_id:
        access = await task_view_access_by_id(db, card.task_id, user_id)
        if not access.can_read_body:
            return None
    full = card.body if part == "summary" else await _conversation(db, session_id)
    page = full[offset : offset + PAGE_CHARS]
    end = offset + len(page)
    await _log(db, user_id, project, "read", None, 1, started)
    return Page(
        hit=Hit(
            session_id=card.task_id,
            project_name=name,
            author=_author(author),
            last_ts=card.last_ts,
            title=card.title,
            completed=card.completed,
            snippets=[],
        ),
        part=part,
        text=page,
        next_offset=end if end < len(full) else None,
    )


_SPEAKERS = {
    KIND_INTERVENTION: "User",
    KIND_COMPLETION_REPLY: "User",
    KIND_COMPLETION: "Result",
}


async def _conversation(db: AsyncSession, task_id: str) -> str:
    """The user's messages and the completion results in order, no tool output."""
    first_row = (
        await db.execute(
            select(TaskMessage.id, TaskMessage.message_data)
            .where(TaskMessage.task_id == task_id)
            .order_by(TaskMessage.message_ts)
            .limit(1)
        )
    ).first()
    first_id = first_row.id if first_row else None
    first_data = first_row.message_data if first_row else None
    rows_query = (
        select(TaskMessage.q_kind, TaskMessage.message_data)
        .where(
            TaskMessage.task_id == task_id,
            TaskMessage.q_kind.in_(list(_SPEAKERS)),
        )
        .order_by(TaskMessage.message_ts)
    )
    if first_id is not None:
        rows_query = rows_query.where(TaskMessage.id != first_id)
    rows = await db.execute(rows_query)
    # A whole conversation: parsed and redacted off the event loop.
    return await anyio.to_thread.run_sync(
        _redacted_conversation, first_data, rows.all()
    )


def _redacted_conversation(first, rows) -> str:
    turns = [f"User: {strip_task_wrappers(_text(first))}"] if first else []
    turns += [
        f"{_SPEAKERS[kind]}: {strip_task_wrappers(_text(data))}" for kind, data in rows
    ]
    return redact_secrets("\n\n".join(turns))


def _text(message_data: str) -> str:
    try:
        parsed = json.loads(message_data)
    except (json.JSONDecodeError, TypeError):
        return ""
    if not isinstance(parsed, dict):
        return ""
    text = parsed.get("text")
    return text if isinstance(text, str) else ""


_BODY_WORD_RE = re.compile(r"[^\W_]+", re.UNICODE)


def snippets(body: str, terms: list[str]) -> list[str]:
    """Up to ``SNIPPETS`` windows of the body around words of the query, an
    identifier matching by its parts too."""
    if not terms:
        return []
    windows: list[tuple[int, int]] = []
    for match in _BODY_WORD_RE.finditer(body):
        found = words(match.group(0))
        if not any(w in terms for w in found):
            continue
        if windows and match.start() < windows[-1][1]:
            continue
        start = max(0, match.start() - SNIPPET_CHARS // 3)
        windows.append((start, min(len(body), start + SNIPPET_CHARS)))
        if len(windows) == SNIPPETS:
            break
    if not windows:
        return [body[:SNIPPET_CHARS]]
    return [
        ("..." if start else "") + body[start:end] + ("..." if end < len(body) else "")
        for start, end in windows
    ]


def _author(user: User | None) -> str:
    if user is None:
        return "unknown"
    name = " ".join(
        part.strip()
        for part in (user.first_name, user.last_name)
        if part and part.strip()
    )
    return name or user.email or "unknown"


def iso(ts_ms: int) -> str:
    return (
        datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc)
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z")
    )


def _is_statement_timeout(error: DBAPIError) -> bool:
    orig = error.orig
    sqlstate = getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None)
    if sqlstate is not None:
        return sqlstate == "57014"
    return "statement timeout" in str(orig)


async def _log(db, user_id, project, kind, query, hits, started) -> None:
    safe_query = redact_secrets(query) if query is not None else None
    db.add(
        RecallLog(
            user_id=user_id,
            project_id=project.id,
            kind=kind,
            query=safe_query,
            hits=hits,
            took_ms=int((time.monotonic() - started) * 1000),
            created_at=datetime.now(timezone.utc),
        )
    )
    await db.flush()
