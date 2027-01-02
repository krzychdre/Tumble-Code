"""Applying a retention policy — and, first, saying exactly what it would do.

Design rule for this module: **nothing deletes without being able to say what it
is about to delete.** Every entry point comes in a pair — ``plan_*`` decides and
reports, ``apply_*`` executes exactly that plan. The settings page runs the plan
on every page load and shows it; the sweep runs the plan and then acts on it.
The two can never disagree, because they are the same function. The page skips
only the byte-size sums (``measure_size=False``), which read every payload and
cost ~20x the rest of the plan; it measures them when asked.

Two rules select tasks, and a task goes if *either* matches:

  age    older than ``max_age_days``, measured on ``updated_at`` (when the task
         was last written — the only time the row itself carries)
  count  beyond the newest ``max_tasks``

Shared tasks are exempt while ``keep_shared`` is set: a share URL was handed to
somebody, and a sweep should not silently break it.

Telemetry is swept separately and more aggressively, because ``Task Message``
events carry a full copy of every stored conversation — 146 MB duplicating the
479 MB in ``task_messages`` on this deployment. ``LLM Completion`` and
``Embedding Usage`` are **never** swept: the metrics page is built from them,
and the tasks cannot reconstruct the cost and indexing history they hold.
Error reports (``error_reports``) are swept with the telemetry, by the same
age, and counted in the same figure.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy import delete, func, literal, or_, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.error_report import ErrorReport
from src.models.event import TelemetryEvent
from src.models.llm_exchange import LlmBlob, LlmExchange
from src.models.retention import RetentionPolicy
from src.models.task import Task, TaskImage, TaskMessage, TaskShare
from src.services.problems.base import IN_CHUNK, chunks
from src.services.share_service import delete_tasks
from src.services.telemetry_vocab import EMBEDDING_EVENT, LLM_COMPLETION_EVENT

# Maximum rows deleted per batch statement during retention sweeps (PERF-C10).
DELETE_BATCH_SIZE = 5000

logger = logging.getLogger(__name__)

# Telemetry event types the sweep must never remove, whatever the policy says:
# every type the metrics page reads. LLM Completion holds the conversation
# totals and cost history, Embedding Usage the code-index figure; nothing else
# in the database can reproduce either. Taken from telemetry_vocab so the page
# and this list name the events the same way. Extend, never shrink.
PROTECTED_EVENT_TYPES = (LLM_COMPLETION_EVENT, EMBEDDING_EVENT)


@dataclass
class RetentionPlan:
    """What a sweep would delete, and why — computed without deleting anything."""

    task_ids: list[str] = field(default_factory=list)
    # task_id -> the rule that selected it, for the preview.
    reasons: dict[str, str] = field(default_factory=dict)
    message_count: int = 0
    # Telemetry events and error reports together: both are telemetry to the
    # reader, and the settings page shows one figure. ``report_count`` is the
    # error-report part of it.
    event_count: int = 0
    report_count: int = 0
    exchange_count: int = 0
    blob_count: int = 0
    # Approximate bytes reclaimed: the stored JSON payloads, which are the bulk
    # of both tables. Index and row overhead are not included, so this reads as
    # a floor rather than a promise.
    message_bytes: int = 0
    event_bytes: int = 0
    exempt_shared: int = 0
    # False when the plan was made with measure_size=False: the byte fields
    # are then 0 because nobody summed them, not because nothing would go.
    size_measured: bool = True

    @property
    def task_count(self) -> int:
        return len(self.task_ids)

    @property
    def total_bytes(self) -> int:
        return self.message_bytes + self.event_bytes

    @property
    def is_empty(self) -> bool:
        return not self.task_ids and not self.event_count


def _default_policy(user_id: str) -> RetentionPolicy:
    """A fresh policy with the stored defaults spelled out.

    Column defaults are applied only on INSERT, so an object that is never
    inserted would read ``None`` for ``keep_shared`` and the preview would stop
    exempting shared tasks. Setting them here keeps the unsaved default and the
    saved one identical.
    """
    return RetentionPolicy(
        user_id=user_id,
        enabled=False,
        keep_shared=True,
        purge_telemetry=False,
        last_deleted_tasks=0,
        last_deleted_events=0,
    )


async def _stored_policy(db: AsyncSession, user_id: str) -> Optional[RetentionPolicy]:
    result = await db.execute(
        select(RetentionPolicy).where(RetentionPolicy.user_id == user_id)
    )
    return result.scalar_one_or_none()


async def read_policy(db: AsyncSession, user_id: str) -> RetentionPolicy:
    """The user's policy for display, without writing anything.

    A user who never saved one gets an unsaved default that is not added to the
    session, so a GET that renders the settings page leaves the database as it
    found it. Use ``get_policy`` when the policy is about to be changed.
    """
    return await _stored_policy(db, user_id) or _default_policy(user_id)


async def get_policy(db: AsyncSession, user_id: str) -> RetentionPolicy:
    """The user's policy, creating the disabled default if there is none yet.

    For callers that are about to write to it (saving the form, "Run now"): it
    must be a stored row so the change persists. ``enabled`` is False, so
    creating it never arms anything.
    """
    policy = await _stored_policy(db, user_id)
    if policy is None:
        policy = _default_policy(user_id)
        db.add(policy)
        await db.flush()
    return policy


def age_cutoff(now: datetime, days: Optional[int]) -> Optional[datetime]:
    """The moment older than which a rule of ``days`` selects; None when off.

    An age reaching back before year 1 (a value stored before the settings
    form bounded it) selects nothing, as nothing is that old, instead of
    raising OverflowError on every preview and sweep.
    """
    if not days or days <= 0:
        return None
    try:
        return now - timedelta(days=days)
    except OverflowError:
        return None


async def plan_sweep(
    db: AsyncSession,
    user_id: str,
    policy: RetentionPolicy,
    now: Optional[datetime] = None,
    measure_size: bool = True,
) -> RetentionPlan:
    """Work out what applying ``policy`` would delete. Touches nothing.

    Runs whether or not the policy is enabled: the settings page shows the
    preview *before* you switch it on, which is the only point at which the
    preview is genuinely useful.

    ``measure_size=False`` counts the messages and events but does not sum
    their payload lengths. The sums read every stored conversation and event
    body (0.85 s of 0.9 s on the live corpus with everything selected, against
    40 ms for the counts), so the settings page leaves them to an explicit
    request. What is selected is identical either way.
    """
    now = now or datetime.now(timezone.utc)
    plan = RetentionPlan(size_measured=measure_size)

    shared_ids: set[str] = set()
    if policy.keep_shared:
        result = await db.execute(
            select(TaskShare.task_id)
            .join(Task, Task.id == TaskShare.task_id)
            .where(Task.user_id == user_id)
        )
        shared_ids = {row[0] for row in result.all()}

    result = await db.execute(
        select(Task.id, Task.updated_at)
        .where(Task.user_id == user_id)
        .order_by(Task.updated_at.desc())
    )
    rows = result.all()

    cutoff = age_cutoff(now, policy.max_age_days)

    for index, (task_id, updated_at) in enumerate(rows):
        reason = None
        if cutoff is not None and updated_at is not None:
            # Rows can come back naive from SQLite; compare like with like
            # rather than raising on the first task the sweep looks at.
            stamp = (
                updated_at
                if updated_at.tzinfo
                else updated_at.replace(tzinfo=timezone.utc)
            )
            if stamp < cutoff:
                reason = f"older than {policy.max_age_days} days"
        if reason is None and policy.max_tasks and index >= policy.max_tasks:
            reason = f"beyond the newest {policy.max_tasks}"
        if reason is None:
            continue
        if task_id in shared_ids:
            plan.exempt_shared += 1
            continue
        plan.task_ids.append(task_id)
        plan.reasons[task_id] = reason

    if plan.task_ids:
        for chunk in chunks(plan.task_ids):
            counted = await db.execute(
                _count_and_size(
                    TaskMessage.id, TaskMessage.message_data, measure_size
                ).where(TaskMessage.task_id.in_(chunk))
            )
            msg_count, msg_bytes = counted.one()
            plan.message_count += msg_count
            plan.message_bytes += msg_bytes
            if measure_size:
                # The images the messages point to go with them (delete_tasks),
                # and can outweigh the text.
                plan.message_bytes += (
                    await db.scalar(
                        select(func.coalesce(func.sum(TaskImage.size), 0)).where(
                            TaskImage.task_id.in_(chunk)
                        )
                    )
                    or 0
                )
            # Task-linked error reports, LLM exchanges, and blobs go with the
            # task in delete_tasks(); count them so the preview matches reality.
            r_count, r_bytes = (
                await db.execute(
                    _count_and_size(
                        ErrorReport.id, ErrorReport.payload, measure_size
                    ).where(
                        ErrorReport.task_id.in_(chunk), ErrorReport.user_id == user_id
                    )
                )
            ).one()
            plan.report_count += r_count
            plan.event_bytes += r_bytes
            e_count, e_bytes = (
                await db.execute(
                    _count_and_size(
                        LlmExchange.id, LlmExchange.payload, measure_size
                    ).where(
                        LlmExchange.task_id.in_(chunk), LlmExchange.user_id == user_id
                    )
                )
            ).one()
            plan.exchange_count += e_count
            plan.message_bytes += e_bytes
            b_count, b_bytes = (
                await db.execute(
                    _count_and_size(
                        LlmBlob.sha256, LlmBlob.content, measure_size
                    ).where(LlmBlob.task_id.in_(chunk), LlmBlob.user_id == user_id)
                )
            ).one()
            plan.blob_count += b_count
            plan.message_bytes += b_bytes

    event_cutoff = age_cutoff(now, policy.telemetry_max_age_days)
    if policy.purge_telemetry and event_cutoff is not None:
        counted = await db.execute(
            _count_and_size(
                TelemetryEvent.id, TelemetryEvent.properties, measure_size
            ).where(*_telemetry_filters(user_id, event_cutoff))
        )
        tel_count, tel_bytes = counted.one()
        plan.event_count += tel_count
        plan.event_bytes += tel_bytes
        report_count, report_bytes = await _count_unlinked_old_reports(
            db, user_id, event_cutoff, plan.task_ids, measure_size
        )
        plan.report_count += report_count
        plan.event_count += report_count
        plan.event_bytes += report_bytes

    return plan


def _count_and_size(id_column, payload_column, measure_size: bool):
    """``SELECT count(id), <bytes>``: the summed payload length, or a literal
    0 when the size is not wanted (the count alone never reads a payload)."""
    size = (
        func.coalesce(func.sum(func.length(payload_column)), 0)
        if measure_size
        else literal(0)
    )
    return select(func.count(id_column), size)


def _report_filters(user_id: str, cutoff: datetime):
    """Error reports a telemetry sweep may take: this user's, old enough.

    Swept with the ordinary telemetry, by the same age: a report is evidence
    for the problem report page, which reads recent periods, and it carries
    the tail of a conversation, which should not outlive the policy.
    """
    return (ErrorReport.user_id == user_id, ErrorReport.created_at < cutoff)


async def _count_unlinked_old_reports(
    db: AsyncSession,
    user_id: str,
    event_cutoff: datetime,
    exclude_task_ids: list[str],
    measure_size: bool,
) -> tuple[int, int]:
    """Count (and optionally size) aged error reports not deleted with ``exclude_task_ids``.

    Preserves ``ErrorReport.task_id IS NULL`` rows and avoids exceeding SQLite's
    bind-parameter limit when ``exclude_task_ids`` is larger than ``IN_CHUNK``.
    """
    base_filters = _report_filters(user_id, event_cutoff)
    if not exclude_task_ids:
        return (
            await db.execute(
                _count_and_size(
                    ErrorReport.id, ErrorReport.payload, measure_size
                ).where(*base_filters)
            )
        ).one()
    if len(exclude_task_ids) <= IN_CHUNK:
        return (
            await db.execute(
                _count_and_size(
                    ErrorReport.id, ErrorReport.payload, measure_size
                ).where(
                    *base_filters,
                    or_(
                        ErrorReport.task_id.is_(None),
                        ErrorReport.task_id.not_in(exclude_task_ids),
                    ),
                )
            )
        ).one()
    total_count, total_bytes = (
        await db.execute(
            _count_and_size(ErrorReport.id, ErrorReport.payload, measure_size).where(
                *base_filters
            )
        )
    ).one()
    for chunk in chunks(list(dict.fromkeys(exclude_task_ids)), IN_CHUNK):
        o_count, o_bytes = (
            await db.execute(
                _count_and_size(
                    ErrorReport.id, ErrorReport.payload, measure_size
                ).where(*base_filters, ErrorReport.task_id.in_(chunk))
            )
        ).one()
        total_count -= o_count
        total_bytes -= o_bytes
    return max(0, total_count), max(0, total_bytes)


def _telemetry_filters(user_id: str, cutoff: datetime):
    """Rows a telemetry sweep may take: this user's, old enough, not protected."""
    return (
        TelemetryEvent.user_id == user_id,
        TelemetryEvent.created_at < cutoff,
        TelemetryEvent.event_type.not_in(PROTECTED_EVENT_TYPES),
    )


async def _delete_in_batches(
    db: AsyncSession, model, pk_cols: tuple, filters: tuple
) -> None:
    """Delete rows matching ``filters`` in chunks of ``DELETE_BATCH_SIZE``."""
    while True:
        if len(pk_cols) == 1:
            ids = list(
                (
                    await db.scalars(
                        select(pk_cols[0]).where(*filters).limit(DELETE_BATCH_SIZE)
                    )
                ).all()
            )
            if not ids:
                return
            await db.execute(delete(model).where(pk_cols[0].in_(ids)))
        else:
            rows = (
                await db.execute(
                    select(*pk_cols).where(*filters).limit(DELETE_BATCH_SIZE)
                )
            ).all()
            if not rows:
                return
            await db.execute(delete(model).where(tuple_(*pk_cols).in_(rows)))
        if len(ids if len(pk_cols) == 1 else rows) < DELETE_BATCH_SIZE:
            return


async def apply_sweep(
    db: AsyncSession,
    user_id: str,
    policy: RetentionPolicy,
    now: Optional[datetime] = None,
) -> RetentionPlan:
    """Delete what ``plan_sweep`` selects, and record that it ran.

    ``now`` fixes the cut-off, so a caller that showed a plan to the user can
    pass the instant it planned with and the sweep acts on the same selection.
    """
    now = now or datetime.now(timezone.utc)
    plan = await plan_sweep(db, user_id, policy, now=now, measure_size=False)

    if plan.task_ids:
        # Reuses the ownership-checked delete: a retention sweep must obey the
        # same rule as a button press, not a looser one.
        await delete_tasks(db, plan.task_ids, user_id)

    event_cutoff = age_cutoff(now, policy.telemetry_max_age_days)
    if plan.event_count and policy.purge_telemetry and event_cutoff is not None:
        await _delete_in_batches(
            db,
            TelemetryEvent,
            (TelemetryEvent.id,),
            _telemetry_filters(user_id, event_cutoff),
        )
        await _delete_in_batches(
            db,
            ErrorReport,
            (ErrorReport.user_id, ErrorReport.id),
            _report_filters(user_id, event_cutoff),
        )

    policy.last_run_at = now
    policy.last_deleted_tasks = plan.task_count
    policy.last_deleted_events = plan.event_count
    await db.flush()

    if not plan.is_empty:
        logger.info(
            "[retention] %s: removed %s task(s), %s message(s), %s event(s)",
            user_id,
            plan.task_count,
            plan.message_count,
            plan.event_count,
        )
    return plan


async def sweep_all_enabled(db: AsyncSession, now: Optional[datetime] = None) -> int:
    """Run the sweep for every user who has switched retention on.

    Returns the number of policies processed. Each user commits independently
    and rolls back on failure so one failing user never poisons or blocks the
    others, and long sweeps do not hold a single huge transaction open across
    all accounts.
    """
    result = await db.execute(
        select(RetentionPolicy.user_id).where(RetentionPolicy.enabled == True)  # noqa: E712
    )
    user_ids = list(result.scalars().all())
    for user_id in user_ids:
        try:
            policy = await db.get(RetentionPolicy, user_id)
            if policy is None:
                continue
            await apply_sweep(db, user_id, policy, now=now)
            await db.commit()
        except Exception:  # one user's failure must not abort the rest
            await db.rollback()
            logger.exception("[retention] sweep failed for %s", user_id)
    return len(user_ids)
