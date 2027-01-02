"""Schemas for the Bearer JSON spend budgets summary API (/api/budgets/summary)."""

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel


class _CamelModel(BaseModel):
    model_config = ConfigDict(
        populate_by_name=True, alias_generator=to_camel, serialize_by_alias=True
    )


class BudgetSummaryItem(_CamelModel):
    id: str
    scope: Literal["personal", "organization"]
    organization_id: Optional[str] = None
    organization_name: Optional[str] = None
    project_id: Optional[str] = None
    project_name: Optional[str] = None
    period: Literal["daily", "weekly", "monthly"]
    spend_microusd: int
    limit_microusd: int
    warn_pct: int
    pct: float
    status: Literal["ok", "warning", "exceeded"]
    enabled: bool
    period_start: str


class BudgetSummaryResponse(_CamelModel):
    budgets: list[BudgetSummaryItem]
    has_warning: bool
    has_exceeded: bool
