"""Per-model scorecard aggregation (cost, cache efficiency, latency, quality).

Spend, token, cache, and latency totals come from ``UsageRollup`` (using the
``organization_id`` snapshot added in migration ``f9a0b1c2d3e4``) so deleting
or retention-sweeping tasks never reduces historical spend totals. Quality
rates come from the stored ``Task`` quality marker columns.
"""

from __future__ import annotations

from datetime import datetime
from typing import Optional
from zoneinfo import ZoneInfo

from sqlalchemy import (
    BigInteger,
    TypeDecorator,
    and_,
    case,
    distinct,
    exists,
    func,
    or_,
    select,
    type_coerce,
)
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from src.models.event import UsageRollup, quarter_of
from src.models.task import Task
from src.services.metrics_service import DEFAULT_PERIOD, period_start
from src.services.telemetry_vocab import LLM_COMPLETION_EVENT
from src.utils.clientzone import UTC
from src.utils.format import fmt_duration, fmt_tokens


class _IntSum(TypeDecorator):
    """Coerce Postgres NUMERIC sums of BIGINT back to Python int."""

    impl = BigInteger
    cache_ok = True

    def process_result_value(self, value, dialect):
        return int(value) if value is not None else 0


def _isum(column):
    return type_coerce(func.sum(column), _IntSum())


def _pct(numerator: int, denominator: int) -> Optional[float]:
    if denominator <= 0:
        return None
    return round((numerator * 100.0) / denominator, 1)


def _fmt_pct(value: Optional[float]) -> str:
    if value is None:
        return "—"
    return f"{value:.1f}%"


def _fmt_latency(avg_ms: float, completions: int) -> str:
    if completions <= 0 or avg_ms <= 0:
        return "—"
    if avg_ms < 1000:
        return f"{round(avg_ms)} ms"
    return fmt_duration(avg_ms)


def _normalize_model(value: Optional[str]) -> str:
    text = (value or "").strip()
    return text if text else "unknown"


async def compute_model_scorecard(
    db: AsyncSession,
    user_id: str,
    *,
    period: str = DEFAULT_PERIOD,
    now: Optional[datetime] = None,
    client: Optional[str] = None,
    zone: ZoneInfo = UTC,
    organization_id: Optional[str] = None,
    project_id: Optional[str] = None,
    narrow_events=None,
    narrow_tasks=None,
) -> dict:
    """Compute per-model scorecard rows scoped to user, org, or project.

    - Global personal view: ``organization_id=None, project_id=None``
    - Org admin view: ``organization_id=<org_id>``
    - Project view: ``project_id=<project_id>`` (with ``organization_id`` set
      only when the caller verified team visibility for that org project)
    """
    start = period_start(period, now=now, zone=zone)

    # --- 1. Spend, tokens, cache & latency from UsageRollup -----------------
    if organization_id is None:
        rollup_stmt = (
            select(
                UsageRollup.model_id.label("model_id"),
                _isum(UsageRollup.input_tokens).label("input_tokens"),
                _isum(UsageRollup.output_tokens).label("output_tokens"),
                _isum(UsageRollup.cache_read_tokens).label("cache_read_tokens"),
                _isum(UsageRollup.cache_write_tokens).label("cache_write_tokens"),
                func.coalesce(func.sum(UsageRollup.cost), 0.0).label("cost"),
                _isum(UsageRollup.duration_ms).label("duration_ms"),
                _isum(UsageRollup.events).label("completions"),
                func.count(distinct(UsageRollup.task_id)).label("rollup_tasks"),
            )
            .select_from(UsageRollup)
            .outerjoin(
                Task, and_(Task.id == UsageRollup.task_id, Task.user_id == user_id)
            )
            .where(UsageRollup.user_id == user_id)
        )
    else:
        other_owner_task = aliased(Task, name="sc_other_owner_task")
        rollup_stmt = (
            select(
                UsageRollup.model_id.label("model_id"),
                _isum(UsageRollup.input_tokens).label("input_tokens"),
                _isum(UsageRollup.output_tokens).label("output_tokens"),
                _isum(UsageRollup.cache_read_tokens).label("cache_read_tokens"),
                _isum(UsageRollup.cache_write_tokens).label("cache_write_tokens"),
                func.coalesce(func.sum(UsageRollup.cost), 0.0).label("cost"),
                _isum(UsageRollup.duration_ms).label("duration_ms"),
                _isum(UsageRollup.events).label("completions"),
                func.count(distinct(UsageRollup.task_id)).label("rollup_tasks"),
            )
            .select_from(UsageRollup)
            .outerjoin(
                Task,
                and_(
                    Task.id == UsageRollup.task_id,
                    Task.user_id == UsageRollup.user_id,
                ),
            )
            .where(
                or_(
                    UsageRollup.organization_id == organization_id,
                    and_(
                        UsageRollup.organization_id.is_(None),
                        Task.organization_id == organization_id,
                    ),
                ),
                or_(
                    Task.id.is_not(None),
                    ~exists(
                        select(1).where(other_owner_task.id == UsageRollup.task_id)
                    ),
                ),
            )
        )

    rollup_stmt = rollup_stmt.where(UsageRollup.event_type == LLM_COMPLETION_EVENT)
    if project_id is not None:
        rollup_stmt = rollup_stmt.where(Task.project_id == project_id)
    if start is not None:
        rollup_stmt = rollup_stmt.where(UsageRollup.quarter >= quarter_of(start))
    if client is not None:
        rollup_stmt = rollup_stmt.where(UsageRollup.client_kind == client)
    if narrow_events is not None:
        rollup_stmt = rollup_stmt.where(narrow_events)

    rollup_rows = (await db.execute(rollup_stmt.group_by(UsageRollup.model_id))).all()

    # --- 2. Quality markers from Task ---------------------------------------
    task_filters = [
        Task.user_id == user_id
        if organization_id is None
        else Task.organization_id == organization_id
    ]
    if project_id is not None:
        task_filters.append(Task.project_id == project_id)
    if start is not None:
        task_filters.append(Task.updated_at >= start)
    if client is not None:
        task_filters.append(Task.client_kind == client)
    if narrow_tasks is not None:
        task_filters.append(narrow_tasks)

    task_stmt = (
        select(
            Task.primary_model.label("model_id"),
            func.count(Task.id).label("task_count"),
            func.coalesce(
                func.sum(case((Task.q_completed.is_(True), 1), else_=0)), 0
            ).label("completed_tasks"),
            func.coalesce(func.sum(Task.q_requests), 0).label("requests"),
            func.coalesce(func.sum(Task.q_errors), 0).label("errors"),
            func.coalesce(func.sum(Task.q_retries), 0).label("retries"),
            func.coalesce(func.sum(Task.q_interventions), 0).label("interventions"),
            func.coalesce(func.sum(Task.q_condense), 0).label("condense"),
        )
        .where(*task_filters)
        .group_by(Task.primary_model)
    )
    quality_rows = (await db.execute(task_stmt)).all()

    # --- 3. Merge by normalized model name ----------------------------------
    buckets: dict[str, dict] = {}

    def _slot(name: str) -> dict:
        return buckets.setdefault(
            name,
            {
                "model": name,
                "tokens_in": 0,
                "tokens_out": 0,
                "cache_read": 0,
                "cache_write": 0,
                "cost": 0.0,
                "duration_ms": 0,
                "completions": 0,
                "rollup_tasks": 0,
                "quality_tasks": 0,
                "completed_tasks": 0,
                "requests": 0,
                "errors": 0,
                "retries": 0,
                "interventions": 0,
                "condense": 0,
            },
        )

    for row in rollup_rows:
        slot = _slot(_normalize_model(row.model_id))
        slot["tokens_in"] += int(row.input_tokens or 0)
        slot["tokens_out"] += int(row.output_tokens or 0)
        slot["cache_read"] += int(row.cache_read_tokens or 0)
        slot["cache_write"] += int(row.cache_write_tokens or 0)
        slot["cost"] += float(row.cost or 0.0)
        slot["duration_ms"] += int(row.duration_ms or 0)
        slot["completions"] += int(row.completions or 0)
        slot["rollup_tasks"] += int(row.rollup_tasks or 0)

    for row in quality_rows:
        slot = _slot(_normalize_model(row.model_id))
        slot["quality_tasks"] += int(row.task_count or 0)
        slot["completed_tasks"] += int(row.completed_tasks or 0)
        slot["requests"] += int(row.requests or 0)
        slot["errors"] += int(row.errors or 0)
        slot["retries"] += int(row.retries or 0)
        slot["interventions"] += int(row.interventions or 0)
        slot["condense"] += int(row.condense or 0)

    rows_out: list[dict] = []
    for slot in buckets.values():
        total_tokens = slot["tokens_in"] + slot["tokens_out"]
        cache_denom = slot["tokens_in"] + slot["cache_read"]
        cache_hit_pct = (
            round(min(100.0, (slot["cache_read"] * 100.0) / cache_denom), 1)
            if cache_denom > 0
            else None
        )
        avg_latency_ms = (
            slot["duration_ms"] / slot["completions"]
            if slot["completions"] > 0 and slot["duration_ms"] > 0
            else 0.0
        )
        q_tasks = slot["quality_tasks"]
        reqs = slot["requests"]
        completion_rate = _pct(slot["completed_tasks"], q_tasks)
        error_rate = _pct(slot["errors"], reqs)
        retry_rate = _pct(slot["retries"], reqs)
        intervention_rate = _pct(slot["interventions"], reqs)
        condense_rate = _pct(slot["condense"], reqs)
        rows_out.append(
            {
                "model": slot["model"],
                "cost": slot["cost"],
                "tokens_in": slot["tokens_in"],
                "tokens_out": slot["tokens_out"],
                "total_tokens": total_tokens,
                "tokens_in_fmt": fmt_tokens(slot["tokens_in"]),
                "tokens_out_fmt": fmt_tokens(slot["tokens_out"]),
                "total_tokens_fmt": fmt_tokens(total_tokens),
                "cache_read": slot["cache_read"],
                "cache_write": slot["cache_write"],
                "cache_hit_ratio": (
                    cache_hit_pct / 100.0 if cache_hit_pct is not None else None
                ),
                "cache_hit_pct": cache_hit_pct,
                "cache_hit_fmt": _fmt_pct(cache_hit_pct),
                "duration_ms": slot["duration_ms"],
                "avg_latency_ms": round(avg_latency_ms, 1),
                "avg_latency_fmt": _fmt_latency(avg_latency_ms, slot["completions"]),
                "completions": slot["completions"],
                "task_count": max(slot["rollup_tasks"], q_tasks),
                "quality_task_count": q_tasks,
                "completion_rate": completion_rate,
                "completion_rate_fmt": _fmt_pct(completion_rate),
                "error_rate": error_rate,
                "error_rate_fmt": _fmt_pct(error_rate),
                "retry_rate": retry_rate,
                "retry_rate_fmt": _fmt_pct(retry_rate),
                "intervention_rate": intervention_rate,
                "intervention_rate_fmt": _fmt_pct(intervention_rate),
                "condense_rate": condense_rate,
                "condense_rate_fmt": _fmt_pct(condense_rate),
                "errors": slot["errors"],
                "retries": slot["retries"],
                "interventions": slot["interventions"],
                "condense": slot["condense"],
                "requests": reqs,
            }
        )

    rows_out.sort(key=lambda r: (-r["cost"], -r["total_tokens"], r["model"]))
    return {"has_data": bool(rows_out), "rows": rows_out}
