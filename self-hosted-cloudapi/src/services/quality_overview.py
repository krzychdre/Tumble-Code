"""How a user's runs, or an organization's, went over a period, in aggregate
(the metrics page panel)."""

from zoneinfo import ZoneInfo

from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.task import Task
from src.services.metrics_service import period_start
from src.services.session_quality import (
    GRADE_CLEAN,
    GRADE_FRICTION,
    GRADE_LABELS,
    GRADE_UNFINISHED,
    quality_of,
)
from src.services.task_summary import DEFAULT_TITLE
from src.utils.clientzone import UTC

# The columns quality_overview reads for the roughest runs list.
_QUALITY_COLUMNS = (
    Task.id,
    Task.title,
    Task.q_requests,
    Task.q_errors,
    Task.q_retries,
    Task.q_interventions,
    Task.q_completion_replies,
    Task.q_condense,
    Task.q_tools,
    Task.q_tool_paths,
    Task.q_distinct_tool_paths,
    Task.q_completed,
)


async def quality_overview(
    db: AsyncSession,
    user_id: str,
    period: str,
    client: str | None = None,
    zone: ZoneInfo = UTC,
    narrow=None,
    organization_id: str | None = None,
) -> dict:
    """How the user's runs went over the period, in aggregate.

    Grades and totals are aggregated in SQL over the stored per-task counts;
    only the top 8 roughest runs are fetched as rows.
    """
    owner = (
        Task.user_id == user_id
        if organization_id is None
        else Task.organization_id == organization_id
    )
    filters = [owner, Task.parent_task_id.is_(None)]
    start = period_start(period, zone=zone)
    if start is not None:
        filters.append(Task.updated_at >= start)
    if client is not None:
        filters.append(Task.client_kind == client)
    if narrow is not None:
        filters.append(narrow)

    repeated_expr = case(
        (
            Task.q_tool_paths > Task.q_distinct_tool_paths,
            Task.q_tool_paths - Task.q_distinct_tool_paths,
        ),
        else_=0,
    )
    friction_expr = (
        func.coalesce(Task.q_errors, 0)
        + func.coalesce(Task.q_retries, 0)
        + func.coalesce(Task.q_interventions, 0)
        + func.coalesce(Task.q_condense, 0)
        + repeated_expr
    )

    agg = (
        await db.execute(
            select(
                func.count(Task.id),
                func.coalesce(
                    func.sum(
                        case(
                            (
                                Task.q_completed.is_(True) & (friction_expr == 0),
                                1,
                            ),
                            else_=0,
                        )
                    ),
                    0,
                ),
                func.coalesce(
                    func.sum(
                        case(
                            (
                                Task.q_completed.is_(True) & (friction_expr > 0),
                                1,
                            ),
                            else_=0,
                        )
                    ),
                    0,
                ),
                func.coalesce(
                    func.sum(case((Task.q_completed.is_(False), 1), else_=0)),
                    0,
                ),
                func.coalesce(func.sum(Task.q_interventions), 0),
                func.coalesce(func.sum(Task.q_completion_replies), 0),
                func.coalesce(func.sum(Task.q_errors), 0),
                func.coalesce(func.sum(Task.q_retries), 0),
                func.coalesce(func.sum(Task.q_condense), 0),
                func.coalesce(func.sum(repeated_expr), 0),
                func.coalesce(func.sum(Task.q_requests), 0),
            ).where(*filters)
        )
    ).one()

    total = int(agg[0] or 0)
    if not total:
        return {"has_data": False}

    grades = {
        GRADE_CLEAN: int(agg[1] or 0),
        GRADE_FRICTION: int(agg[2] or 0),
        GRADE_UNFINISHED: int(agg[3] or 0),
    }
    totals = {
        "interventions": int(agg[4] or 0),
        "completion_replies": int(agg[5] or 0),
        "errors": int(agg[6] or 0),
        "retries": int(agg[7] or 0),
        "condense": int(agg[8] or 0),
        "repeated_work": int(agg[9] or 0),
        "requests": int(agg[10] or 0),
    }

    rough_rows = (
        await db.execute(
            select(*_QUALITY_COLUMNS)
            .where(*filters, friction_expr > 0)
            .order_by(friction_expr.desc(), Task.id)
            .limit(8)
        )
    ).all()
    ranked = []
    for task in rough_rows:
        q = quality_of(task)
        ranked.append(
            {
                "id": task.id,
                "title": task.title or DEFAULT_TITLE,
                "friction": q.friction_events,
                "reasons": "; ".join(q.reasons()),
            }
        )

    return {
        "has_data": True,
        "total": total,
        "grades": [
            {
                "key": key,
                "label": GRADE_LABELS[key],
                "count": grades[key],
                "share": round(100 * grades[key] / total),
            }
            for key in (GRADE_CLEAN, GRADE_FRICTION, GRADE_UNFINISHED)
        ],
        "totals": totals,
        # Enough to act on, not a second full list.
        "roughest": ranked,
    }
