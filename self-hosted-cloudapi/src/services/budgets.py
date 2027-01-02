"""Spend budgets validation, CRUD, audit logging, and UsageRollup evaluation.

Period spend is computed strictly from ``UsageRollup`` (using the
``organization_id`` snapshot for org budgets and ``user_id`` for personal
budgets). Organization-wide and personal-wide budgets therefore survive
``Task`` deletion and retention sweeps intact; project-scoped budgets rely on
``Task.project_id`` because ``usage_rollup`` does not store a project column.
"""

from __future__ import annotations

import logging
import math
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import ROUND_HALF_UP, Decimal
from typing import Optional
from zoneinfo import ZoneInfo

from sqlalchemy import and_, exists, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from src.models.budget import (
    BUDGET_PERIOD_DAILY,
    BUDGET_PERIOD_MONTHLY,
    BUDGET_PERIOD_WEEKLY,
    BUDGET_PERIODS,
    DEFAULT_WARN_PCT,
    MAX_BUDGET_LIMIT_MICROUSD,
    SpendBudget,
)
from src.models.event import UsageRollup, quarter_of
from src.models.organization import Membership, Organization
from src.models.project import Project
from src.models.settings import OrganizationSettings
from src.models.task import Task
from src.services.organizations import ROLE_ADMIN
from src.services.task_access import TeamTaskVerdict, org_feed_verdict
from src.services.telemetry_vocab import LLM_COMPLETION_EVENT
from src.utils.clientzone import UTC, day_start_utc, today

logger = logging.getLogger(__name__)

PERIOD_LABELS: dict[str, str] = {
    BUDGET_PERIOD_DAILY: "Daily",
    BUDGET_PERIOD_WEEKLY: "Weekly",
    BUDGET_PERIOD_MONTHLY: "Monthly",
}
MIN_WARN_PCT = 1
MAX_WARN_PCT = 100
_MICRO = Decimal("1000000")
_USD_PATTERN = re.compile(r"\d+(?:\.\d+)?")
_MAX_USD_INPUT_LEN = 32
_PROJECT_SCOPE_ERROR = (
    "Selected project was not found or is not accessible in this scope."
)


class BudgetValidationError(ValueError):
    """Raised when budget form/input values fail strict validation."""


@dataclass(frozen=True)
class BudgetEvaluation:
    budget: SpendBudget
    scope: str  # "personal" | "organization"
    organization_name: Optional[str]
    project_name: Optional[str]
    spend_microusd: int
    limit_microusd: int
    warn_pct: int
    pct: float
    status: str  # "ok" | "warning" | "exceeded"
    period_start: datetime
    can_manage: bool = True
    period: Optional[str] = None
    organization_id: Optional[str] = None

    def __post_init__(self) -> None:
        # Snapshot scalar columns before any caller calls db.rollback(), which
        # expires live ORM attributes even when expire_on_commit=False.
        if self.period is None:
            object.__setattr__(self, "period", self.budget.period)
        if self.organization_id is None and self.budget.organization_id is not None:
            object.__setattr__(self, "organization_id", self.budget.organization_id)

    @property
    def label(self) -> str:
        period = self.period if self.period is not None else self.budget.period
        period_label = PERIOD_LABELS.get(period, period)
        if self.scope == "organization":
            owner = self.organization_name or "Organization"
        else:
            owner = "Personal"
        if self.project_name:
            return f"{owner} · {self.project_name} ({period_label})"
        return f"{owner} ({period_label})"

    @property
    def spend_fmt(self) -> str:
        return format_microusd(self.spend_microusd)

    @property
    def limit_fmt(self) -> str:
        return format_microusd(self.limit_microusd)

    @property
    def limit_input(self) -> str:
        value = Decimal(self.limit_microusd) / _MICRO
        text = f"{value:f}"
        if "." in text:
            text = text.rstrip("0").rstrip(".")
        return text

    @property
    def pct_fmt(self) -> str:
        return f"{self.pct:.0f}%" if self.pct.is_integer() else f"{self.pct:.1f}%"

    @property
    def meter_value(self) -> int:
        return max(0, min(100, int(round(self.pct))))

    @property
    def href(self) -> str:
        if self.scope == "organization" and self.organization_id:
            if self.can_manage:
                return f"/app/organizations/{self.organization_id}/settings#budgets"
            return f"/app/organizations/{self.organization_id}"
        return "/app/settings#budgets"

    @property
    def period_start_iso(self) -> str:
        dt = self.period_start
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_period(raw: object) -> str:
    value = str(raw if raw is not None else "").strip().lower()
    if value not in BUDGET_PERIODS:
        raise BudgetValidationError("Period must be daily, weekly, or monthly.")
    return value


def parse_limit_microusd(raw: object) -> int:
    """Parse a positive finite USD value into exact integer microdollars.

    Uses strict syntax validation (no signs, underscores, exponents, or
    arbitrary-precision Decimal rounding) before converting via pure integers.
    """
    if raw is None or isinstance(raw, bool):
        raise BudgetValidationError("Budget limit must be a positive USD amount.")
    text = str(raw).strip()
    if not text:
        raise BudgetValidationError("Budget limit must be a positive USD amount.")
    if text.startswith("$"):
        text = text[1:]
    if len(text) > _MAX_USD_INPUT_LEN or not _USD_PATTERN.fullmatch(text):
        raise BudgetValidationError(
            "Budget limit must be a plain positive USD amount (e.g. 25.00)."
        )
    if "." in text:
        whole_str, frac_str = text.split(".", 1)
        frac_sig = frac_str.rstrip("0")
        if len(frac_sig) > 6:
            raise BudgetValidationError(
                "Budget limit supports at most 6 decimal places (microdollars)."
            )
    else:
        whole_str = text
        frac_sig = ""
    result = int(whole_str) * 1_000_000 + int(frac_sig.ljust(6, "0") or "0")
    if result <= 0:
        raise BudgetValidationError("Budget limit must be greater than $0.")
    if result > MAX_BUDGET_LIMIT_MICROUSD:
        raise BudgetValidationError("Budget limit cannot exceed $1,000,000.")
    return result


def parse_warn_pct(raw: object) -> int:
    """Parse warning threshold percentage (1..100; empty defaults to 80)."""
    if raw is None:
        return DEFAULT_WARN_PCT
    if isinstance(raw, bool):
        raise BudgetValidationError(
            "Warning threshold must be a whole number from 1 to 100."
        )
    text = str(raw).strip()
    if not text:
        return DEFAULT_WARN_PCT
    try:
        value = int(text)
    except ValueError as exc:
        raise BudgetValidationError(
            "Warning threshold must be a whole number from 1 to 100."
        ) from exc
    if value < MIN_WARN_PCT or value > MAX_WARN_PCT:
        raise BudgetValidationError("Warning threshold must be between 1% and 100%.")
    return value


def cost_to_microusd(cost: float | Decimal | None) -> int:
    if cost is None or isinstance(cost, bool):
        return 0
    if isinstance(cost, Decimal):
        if not cost.is_finite() or cost <= 0:
            return 0
        amount = cost
    else:
        value = float(cost)
        if not math.isfinite(value) or value <= 0:
            return 0
        amount = Decimal(str(value))
    return int((amount * _MICRO).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def format_microusd(microusd: int) -> str:
    value = Decimal(max(0, int(microusd))) / _MICRO
    if microusd % 10_000 == 0:
        return f"${value:,.2f}"
    if microusd % 100 == 0:
        return f"${value:,.4f}"
    return f"${value:,.6f}"


def budget_period_start(
    period: str, now: Optional[datetime] = None, zone: ZoneInfo = UTC
) -> datetime:
    current = today(zone, now)
    if period == BUDGET_PERIOD_DAILY:
        return day_start_utc(current, zone)
    if period == BUDGET_PERIOD_WEEKLY:
        return day_start_utc(current - timedelta(days=current.weekday()), zone)
    if period == BUDGET_PERIOD_MONTHLY:
        return day_start_utc(current.replace(day=1), zone)
    raise BudgetValidationError("Invalid budget period.")


def _evaluate_status(
    spend_microusd: int, limit_microusd: int, warn_pct: int
) -> tuple[float, str]:
    if limit_microusd <= 0:
        return 0.0, "ok"
    pct = round((spend_microusd * 100.0) / limit_microusd, 1)
    # Exact integer comparisons avoid float rounding errors at boundaries.
    if spend_microusd >= limit_microusd:
        return pct, "exceeded"
    if spend_microusd * 100 >= limit_microusd * warn_pct:
        return pct, "warning"
    return pct, "ok"


async def validate_budget_project(
    db: AsyncSession,
    project_id: Optional[str],
    *,
    user_id: str,
    organization_id: Optional[str],
) -> Optional[str]:
    clean = (project_id or "").strip()
    if not clean:
        return None
    project = await db.get(Project, clean)
    if project is None:
        raise BudgetValidationError(_PROJECT_SCOPE_ERROR)
    if organization_id is None:
        if project.organization_id is not None or project.user_id != user_id:
            raise BudgetValidationError(_PROJECT_SCOPE_ERROR)
    else:
        if project.organization_id != organization_id:
            raise BudgetValidationError(_PROJECT_SCOPE_ERROR)
    return project.id


async def get_personal_budget(
    db: AsyncSession, user_id: str, budget_id: str
) -> Optional[SpendBudget]:
    return await db.scalar(
        select(SpendBudget).where(
            SpendBudget.id == budget_id,
            SpendBudget.user_id == user_id,
            SpendBudget.organization_id.is_(None),
        )
    )


async def get_org_budget(
    db: AsyncSession, org_id: str, budget_id: str
) -> Optional[SpendBudget]:
    return await db.scalar(
        select(SpendBudget).where(
            SpendBudget.id == budget_id,
            SpendBudget.organization_id == org_id,
        )
    )


def _log_org_budget_audit(
    event: str,
    *,
    org_id: str,
    actor_user_id: str,
    budget_id: str,
    period: str,
    limit_microusd: int,
) -> None:
    logger.info(
        "event=%s org_id=%s actor_user_id=%s budget_id=%s period=%s limit_microusd=%s",
        event,
        org_id,
        actor_user_id,
        budget_id,
        period,
        limit_microusd,
        extra={
            "event": event,
            "org_id": org_id,
            "actor_user_id": actor_user_id,
            "budget_id": budget_id,
            "period": period,
            "limit_microusd": limit_microusd,
        },
    )


async def create_budget(
    db: AsyncSession,
    *,
    user_id: str,
    organization_id: Optional[str],
    project_id: Optional[str],
    period_raw: object,
    limit_raw: object,
    warn_pct_raw: object,
    enabled: bool = True,
) -> SpendBudget:
    period = parse_period(period_raw)
    limit_microusd = parse_limit_microusd(limit_raw)
    warn_pct = parse_warn_pct(warn_pct_raw)
    verified_project_id = await validate_budget_project(
        db, project_id, user_id=user_id, organization_id=organization_id
    )
    budget = SpendBudget(
        user_id=user_id,
        organization_id=organization_id,
        project_id=verified_project_id,
        period=period,
        limit_microusd=limit_microusd,
        warn_pct=warn_pct,
        enabled=bool(enabled),
    )
    db.add(budget)
    await db.flush()
    if organization_id is not None:
        _log_org_budget_audit(
            "org_budget_updated",
            org_id=organization_id,
            actor_user_id=user_id,
            budget_id=budget.id,
            period=budget.period,
            limit_microusd=int(budget.limit_microusd),
        )
    return budget


async def update_budget(
    db: AsyncSession,
    budget: SpendBudget,
    *,
    actor_user_id: str,
    project_id: Optional[str],
    period_raw: object,
    limit_raw: object,
    warn_pct_raw: object,
    enabled: bool,
) -> SpendBudget:
    period = parse_period(period_raw)
    limit_microusd = parse_limit_microusd(limit_raw)
    warn_pct = parse_warn_pct(warn_pct_raw)
    verified_project_id = await validate_budget_project(
        db,
        project_id,
        user_id=actor_user_id,
        organization_id=budget.organization_id,
    )
    budget.project_id = verified_project_id
    budget.period = period
    budget.limit_microusd = limit_microusd
    budget.warn_pct = warn_pct
    budget.enabled = bool(enabled)
    await db.flush()
    if budget.organization_id is not None:
        _log_org_budget_audit(
            "org_budget_updated",
            org_id=budget.organization_id,
            actor_user_id=actor_user_id,
            budget_id=budget.id,
            period=budget.period,
            limit_microusd=int(budget.limit_microusd),
        )
    return budget


async def delete_budget(
    db: AsyncSession, budget: SpendBudget, *, actor_user_id: str
) -> None:
    org_id = budget.organization_id
    budget_id = budget.id
    period = budget.period
    limit_microusd = int(budget.limit_microusd)
    await db.delete(budget)
    await db.flush()
    if org_id is not None:
        _log_org_budget_audit(
            "org_budget_deleted",
            org_id=org_id,
            actor_user_id=actor_user_id,
            budget_id=budget_id,
            period=period,
            limit_microusd=limit_microusd,
        )


async def evaluate_budgets(
    db: AsyncSession,
    budgets: list[SpendBudget],
    *,
    user_id: str,
    now: Optional[datetime] = None,
    zone: ZoneInfo = UTC,
    org_names: Optional[dict[str, str]] = None,
    project_names: Optional[dict[str, str]] = None,
    org_roles: Optional[dict[str, str]] = None,
) -> list[BudgetEvaluation]:
    """Evaluate a list of budgets against ``UsageRollup`` in batched queries."""
    if not budgets:
        return []

    period_starts = {
        p: budget_period_start(p, now=now, zone=zone) for p in BUDGET_PERIODS
    }
    period_quarters = {p: quarter_of(dt) for p, dt in period_starts.items()}

    # Lookup missing org/project display names in one batch each.
    org_ids = {b.organization_id for b in budgets if b.organization_id is not None}
    project_ids = {b.project_id for b in budgets if b.project_id is not None}
    if org_names is None:
        org_names = {}
        if org_ids:
            rows = (
                await db.execute(
                    select(Organization.id, Organization.name).where(
                        Organization.id.in_(org_ids)
                    )
                )
            ).all()
            org_names = {oid: name for oid, name in rows}
    if project_names is None:
        project_names = {}
        if project_ids:
            rows = (
                await db.execute(
                    select(Project.id, Project.name).where(Project.id.in_(project_ids))
                )
            ).all()
            project_names = {pid: name for pid, name in rows}

    # --- Batched UsageRollup queries (survive Task deletion) ----------------
    personal_budgets = [b for b in budgets if b.organization_id is None]
    org_budgets = [b for b in budgets if b.organization_id is not None]

    personal_rows: list[tuple[int, Optional[str], float]] = []
    if personal_budgets:
        min_q = min(period_quarters[b.period] for b in personal_budgets)
        has_project_scope = any(b.project_id is not None for b in personal_budgets)
        if has_project_scope:
            stmt = (
                select(
                    UsageRollup.quarter,
                    Task.project_id,
                    func.coalesce(func.sum(UsageRollup.cost), 0.0),
                )
                .select_from(UsageRollup)
                .outerjoin(
                    Task,
                    and_(Task.id == UsageRollup.task_id, Task.user_id == user_id),
                )
                .where(
                    UsageRollup.user_id == user_id,
                    UsageRollup.event_type == LLM_COMPLETION_EVENT,
                    UsageRollup.quarter >= min_q,
                )
                .group_by(UsageRollup.quarter, Task.project_id)
            )
            personal_rows = [
                (int(q), pid, float(cost or 0.0))
                for q, pid, cost in (await db.execute(stmt)).all()
            ]
        else:
            stmt = (
                select(
                    UsageRollup.quarter,
                    func.coalesce(func.sum(UsageRollup.cost), 0.0),
                )
                .where(
                    UsageRollup.user_id == user_id,
                    UsageRollup.event_type == LLM_COMPLETION_EVENT,
                    UsageRollup.quarter >= min_q,
                )
                .group_by(UsageRollup.quarter)
            )
            personal_rows = [
                (int(q), None, float(cost or 0.0))
                for q, cost in (await db.execute(stmt)).all()
            ]

    org_rows: list[tuple[str, int, Optional[str], float]] = []
    if org_budgets:
        target_org_ids = {b.organization_id for b in org_budgets if b.organization_id}
        min_q = min(period_quarters[b.period] for b in org_budgets)
        other_owner_task = aliased(Task, name="bgt_other_owner_task")
        org_expr = func.coalesce(UsageRollup.organization_id, Task.organization_id)
        stmt = (
            select(
                org_expr.label("org_id"),
                UsageRollup.quarter,
                Task.project_id,
                func.coalesce(func.sum(UsageRollup.cost), 0.0),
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
                UsageRollup.event_type == LLM_COMPLETION_EVENT,
                UsageRollup.quarter >= min_q,
                # Split coalesce so Postgres can use ix_usage_rollup_organization_id.
                or_(
                    UsageRollup.organization_id.in_(target_org_ids),
                    and_(
                        UsageRollup.organization_id.is_(None),
                        Task.organization_id.in_(target_org_ids),
                    ),
                ),
                or_(
                    Task.id.is_not(None),
                    ~exists(
                        select(1).where(other_owner_task.id == UsageRollup.task_id)
                    ),
                ),
            )
            .group_by(org_expr, UsageRollup.quarter, Task.project_id)
        )
        org_rows = [
            (str(oid), int(q), pid, float(cost or 0.0))
            for oid, q, pid, cost in (await db.execute(stmt)).all()
        ]

    evaluations: list[BudgetEvaluation] = []
    for b in budgets:
        q_min = period_quarters[b.period]
        if b.organization_id is None:
            total_cost = sum(
                cost
                for q, pid, cost in personal_rows
                if q >= q_min and (b.project_id is None or pid == b.project_id)
            )
            scope = "personal"
        else:
            total_cost = sum(
                cost
                for oid, q, pid, cost in org_rows
                if oid == b.organization_id
                and q >= q_min
                and (b.project_id is None or pid == b.project_id)
            )
            scope = "organization"
        spend_microusd = cost_to_microusd(total_cost)
        pct, alert_status = _evaluate_status(
            spend_microusd, int(b.limit_microusd), int(b.warn_pct)
        )
        can_manage = (
            True
            if b.organization_id is None
            else (
                org_roles.get(b.organization_id) == ROLE_ADMIN
                if org_roles is not None
                else True
            )
        )
        evaluations.append(
            BudgetEvaluation(
                budget=b,
                scope=scope,
                organization_name=org_names.get(b.organization_id)
                if b.organization_id
                else None,
                project_name=project_names.get(b.project_id) if b.project_id else None,
                spend_microusd=spend_microusd,
                limit_microusd=int(b.limit_microusd),
                warn_pct=int(b.warn_pct),
                pct=pct,
                status=alert_status,
                period_start=period_starts[b.period],
                can_manage=can_manage,
            )
        )
    return evaluations


async def list_personal_budgets(
    db: AsyncSession,
    user_id: str,
    *,
    now: Optional[datetime] = None,
    zone: ZoneInfo = UTC,
    include_disabled: bool = True,
) -> list[BudgetEvaluation]:
    stmt = select(SpendBudget).where(
        SpendBudget.user_id == user_id,
        SpendBudget.organization_id.is_(None),
    )
    if not include_disabled:
        stmt = stmt.where(SpendBudget.enabled.is_(True))
    rows = list(
        (await db.scalars(stmt.order_by(SpendBudget.created_at, SpendBudget.id))).all()
    )
    return await evaluate_budgets(db, rows, user_id=user_id, now=now, zone=zone)


async def list_org_budgets(
    db: AsyncSession,
    org_id: str,
    *,
    actor_user_id: str,
    now: Optional[datetime] = None,
    zone: ZoneInfo = UTC,
    include_disabled: bool = True,
) -> list[BudgetEvaluation]:
    stmt = select(SpendBudget).where(SpendBudget.organization_id == org_id)
    if not include_disabled:
        stmt = stmt.where(SpendBudget.enabled.is_(True))
    rows = list(
        (await db.scalars(stmt.order_by(SpendBudget.created_at, SpendBudget.id))).all()
    )
    return await evaluate_budgets(db, rows, user_id=actor_user_id, now=now, zone=zone)


async def list_user_budgets_with_status(
    db: AsyncSession,
    user_id: str,
    *,
    now: Optional[datetime] = None,
    zone: ZoneInfo = UTC,
    include_disabled: bool = False,
) -> list[BudgetEvaluation]:
    """Return personal budgets + active org budgets for orgs the user belongs to."""
    memberships = (
        await db.execute(
            select(Membership.organization_id, Membership.role).where(
                Membership.user_id == user_id
            )
        )
    ).all()
    org_roles = {org_id: role for org_id, role in memberships}
    settings_by_org: dict[str, OrganizationSettings] = {}
    if org_roles:
        settings_rows = (
            await db.scalars(
                select(OrganizationSettings).where(
                    OrganizationSettings.organization_id.in_(org_roles.keys())
                )
            )
        ).all()
        settings_by_org = {s.organization_id: s for s in settings_rows}
    # Match web_metrics.py: never expose aggregate org spend/project names
    # when the org's visibility policy denies org data to the caller's role.
    active_org_ids = [
        org_id
        for org_id, role in org_roles.items()
        if org_feed_verdict(role, settings_by_org.get(org_id))
        is not TeamTaskVerdict.NONE
    ]
    scope_filter = and_(
        SpendBudget.user_id == user_id, SpendBudget.organization_id.is_(None)
    )
    if active_org_ids:
        scope_filter = or_(
            scope_filter, SpendBudget.organization_id.in_(active_org_ids)
        )
    stmt = select(SpendBudget).where(scope_filter)
    if not include_disabled:
        stmt = stmt.where(SpendBudget.enabled.is_(True))
    rows = list(
        (await db.scalars(stmt.order_by(SpendBudget.created_at, SpendBudget.id))).all()
    )
    if not rows:
        return []
    return await evaluate_budgets(
        db, rows, user_id=user_id, now=now, zone=zone, org_roles=org_roles
    )


async def alert_banners_for_user(
    db: AsyncSession,
    user_id: str,
    *,
    now: Optional[datetime] = None,
    zone: ZoneInfo = UTC,
) -> list[BudgetEvaluation]:
    """Return only enabled budgets in ``warning`` or ``exceeded`` state.

    Fast path: if the user has no enabled personal or active-org budgets, this
    returns immediately without querying ``usage_rollup``.
    """
    evaluations = await list_user_budgets_with_status(
        db, user_id, now=now, zone=zone, include_disabled=False
    )
    alerts = [e for e in evaluations if e.status in ("warning", "exceeded")]
    alerts.sort(key=lambda e: (0 if e.status == "exceeded" else 1, -e.pct))
    return alerts


async def personal_projects_for(db: AsyncSession, user_id: str) -> list[Project]:
    return list(
        (
            await db.scalars(
                select(Project)
                .where(Project.user_id == user_id, Project.organization_id.is_(None))
                .order_by(func.lower(Project.name), Project.id)
            )
        ).all()
    )


async def org_projects_for(db: AsyncSession, org_id: str) -> list[Project]:
    return list(
        (
            await db.scalars(
                select(Project)
                .where(Project.organization_id == org_id)
                .order_by(func.lower(Project.name), Project.id)
            )
        ).all()
    )
