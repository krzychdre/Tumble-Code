"""Task sharing service."""

import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, delete, update

from config.auth import public_base_url
from src.database import dialect_insert
from src.models.error_report import ErrorReport
from src.models.llm_exchange import LlmBlob, LlmExchange
from src.models.recall import RecallDirty
from src.models.task import Task, TaskImage, TaskMessage, TaskShare
from src.realtime.hub import registry
from src.schemas.share import ShareResponse
from src.services.problems.base import chunks
from src.services.share_policy import sharing_policy
from src.services.task_tree import (
    descendant_ids,
    lock_for_delete,
    refresh_run_totals,
)


async def share_task(
    db: AsyncSession,
    task_id: str,
    user_id: str,
    visibility: str = "organization",
) -> ShareResponse:
    """Share a task and return a share URL.

    Sharing an already shared task rewrites its visibility, gives it a new
    link (the old one stops working) and restarts its expiry from the
    current policy.
    """
    # Check if task exists
    result = await db.execute(select(Task).where(Task.id == task_id))
    task = result.scalar_one_or_none()

    if task is None or task.user_id != user_id:
        return ShareResponse(success=False, error="Task not found")

    # Enforce the sharing policy server-side: the extension checks
    # canSharePublicly() client-side, but a direct API call can bypass that.
    policy = await sharing_policy(db, task)
    if not policy.enabled:
        return ShareResponse(success=False, error=policy.disabled_reason)
    if visibility == "public" and not policy.public_allowed:
        return ShareResponse(success=False, error=policy.public_disabled_reason)

    # Absolute URLs so the link the extension copies to the clipboard is
    # directly openable in a browser.
    base = public_base_url()
    share_token = secrets.token_urlsafe(32)
    share_url = f"{base}/shared/{share_token}"
    manage_url = f"{base}/app/tasks/{task_id}"
    # Sharing again starts the organization's period afresh.
    expires_at = share_expiry(policy.expiration_days)

    # Race-proof creation, not select-then-insert. Two concurrent share
    # requests (a double click, two tabs) used to both pass the "no share
    # yet" SELECT and both INSERT, leaving two rows for one task — and every
    # reader of a task's share uses scalar_one_or_none(), so the duplicates
    # broke the shared page outright. The unique index uq_task_shares_task_id
    # (migration b4c5d6e7f8a9) backs an ON CONFLICT DO NOTHING insert: exactly
    # one racing caller's row lands (rowcount 1, is_new_share=True); the
    # others conflict and get rowcount 0, then refresh the surviving row.
    # index_elements (never constraint=...): Postgres only accepts ON CONFLICT
    # ON CONSTRAINT for a constraint, not a unique index.
    result = await db.execute(
        dialect_insert(db)(TaskShare)
        .values(
            task_id=task_id,
            visibility=visibility,
            share_token=share_token,
            share_url=share_url,
            manage_url=manage_url,
            expires_at=expires_at,
        )
        .on_conflict_do_nothing(index_elements=["task_id"])
    )
    created = result.rowcount == 1

    if not created:
        # A share row already exists (sequential re-share, or a racing caller
        # that lost the insert): refresh visibility, token and URLs in place.
        # A plain UPDATE by task_id: no uniqueness decision left to race.
        await db.execute(
            update(TaskShare)
            .where(TaskShare.task_id == task_id)
            .values(
                visibility=visibility,
                share_token=share_token,
                share_url=share_url,
                manage_url=manage_url,
                expires_at=expires_at,
            )
        )
    await db.flush()

    return ShareResponse(
        success=True,
        share_url=share_url,
        is_new_share=created,
        manage_url=manage_url,
    )


def share_expiry(
    days: Optional[int], now: Optional[datetime] = None
) -> Optional[datetime]:
    """When a link shared now with a policy of ``days`` stops working."""
    if not days:
        return None
    # Bounded: an organization row can hold any integer, and a date past
    # year 9999 would raise instead of meaning "practically never".
    days = min(days, 36500)
    return (now or datetime.now(timezone.utc)) + timedelta(days=days)


async def unshare_task(db: AsyncSession, task_id: str, user_id: str) -> bool:
    """Revoke the share link of a task ``user_id`` owns. True when one was removed;
    an unknown task, another user's task or a task never shared is a no-op."""
    owner = await db.scalar(select(Task.user_id).where(Task.id == task_id))
    if owner is None or owner != user_id:
        return False
    result = await db.execute(delete(TaskShare).where(TaskShare.task_id == task_id))
    await db.flush()
    return result.rowcount > 0


async def delete_tasks(
    db: AsyncSession,
    task_ids: list[str],
    user_id: str,
    *,
    include_subtasks: bool = False,
) -> int:
    """Delete every task in ``task_ids`` that ``user_id`` owns. Returns the count.

    Ownership is re-checked here against the database rather than trusted from
    the request: a bulk form posts a list of ids, and nothing stops a caller
    from adding somebody else's. Ids that are unknown or owned by another user
    are dropped silently, so a partly-wrong list still deletes exactly the part
    the caller was entitled to delete, and reveals nothing about the rest.

    With ``include_subtasks`` the selection is expanded downwards through the
    task tree first. Without it, a deleted parent's children survive as roots
    rather than disappearing with work the caller never selected.

    Children are deleted explicitly (messages, then shares, then the task)
    rather than via ORM relationship cascade: under async SQLAlchemy the cascade
    would try to lazy-load ``task.messages``/``task.shares``, which raises.
    """
    if not task_ids:
        return 0

    owned = await _owned_ids(db, task_ids, user_id)
    if include_subtasks:
        owned = await _with_descendants(db, owned, user_id)
    if not owned:
        return 0

    # Before the first write, in the order the writers of a run take them.
    await lock_for_delete(db, owned)
    owned_set = frozenset(owned)
    # The runs that lose these tasks: read before the links are cut.
    above_set: set[str] = set()
    for chunk in chunks(owned):
        parents = await db.scalars(
            select(Task.parent_task_id).where(
                Task.id.in_(chunk), Task.parent_task_id.is_not(None)
            )
        )
        for parent_id in parents.all():
            if parent_id not in owned_set:
                above_set.add(parent_id)
    above = list(above_set)

    # Orphan surviving children explicitly rather than leaving it to the
    # ON DELETE SET NULL on tasks.parent_task_id. Postgres honours that
    # constraint; SQLite does not enforce foreign keys unless the connection
    # asks it to, so the two engines would disagree — and a child left pointing
    # at a deleted parent disappears from the list entirely, because the default
    # view selects on `parent_task_id IS NULL`.
    for chunk in chunks(owned):
        await db.execute(
            update(Task)
            .where(Task.parent_task_id.in_(chunk))
            .values(parent_task_id=None)
        )

        await db.execute(delete(TaskMessage).where(TaskMessage.task_id.in_(chunk)))
        # The images the messages pointed to. The foreign key cascades too; done
        # here like every other child, so the delete does not depend on it.
        await db.execute(delete(TaskImage).where(TaskImage.task_id.in_(chunk)))
        # Error reports carry the tail of the task's conversation; they go with
        # it. Not a foreign key (a report can name a task that was never stored),
        # so it is done here, for this user's reports only.
        await db.execute(
            delete(ErrorReport).where(
                ErrorReport.task_id.in_(chunk), ErrorReport.user_id == user_id
            )
        )
        # Recorded LLM exchanges and their blobs hold the whole conversation as the
        # model saw it; they go with the task too (also not foreign keys).
        await db.execute(
            delete(LlmExchange).where(
                LlmExchange.task_id.in_(chunk), LlmExchange.user_id == user_id
            )
        )
        await db.execute(
            delete(LlmBlob).where(
                LlmBlob.task_id.in_(chunk), LlmBlob.user_id == user_id
            )
        )
        await db.execute(delete(RecallDirty).where(RecallDirty.task_id.in_(chunk)))
        await db.execute(delete(TaskShare).where(TaskShare.task_id.in_(chunk)))
        await db.execute(delete(Task).where(Task.id.in_(chunk)))
    await db.flush()
    await refresh_run_totals(db, above)
    registry.forget_tasks(owned)
    # `task_relations` rows are deliberately kept. They are the durable record
    # of what telemetry said, they carry no foreign keys, and keeping them means
    # re-sharing a deleted task restores its place in the tree.
    return len(owned)


async def _owned_ids(db: AsyncSession, task_ids: list[str], user_id: str) -> list[str]:
    owned: list[str] = []

    # A bulk-delete form posts a list of any length; SQLite and asyncpg cap the
    # parameters of one statement, so the IN list goes in chunks.
    for chunk in chunks(task_ids):
        result = await db.execute(
            select(Task.id).where(Task.id.in_(chunk), Task.user_id == user_id)
        )
        owned.extend(row[0] for row in result.all())

    return owned


async def _with_descendants(
    db: AsyncSession, task_ids: list[str], user_id: str
) -> list[str]:
    """Expand a selection to include every subtask beneath it, at any depth.

    One query per chunk whatever the depth (``task_tree.descendant_ids``, which
    also ends on a cycle in the client-supplied parent links).
    """
    seen = set(task_ids)
    below: list[str] = []
    for chunk in chunks(task_ids):
        result = await db.execute(descendant_ids(chunk, user_id))
        for (desc_id,) in result.all():
            if desc_id not in seen:
                seen.add(desc_id)
                below.append(desc_id)
    return list(task_ids) + below
