"""Spend budgets for personal, project, and organization usage alerts."""

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    ForeignKey,
    Index,
    Integer,
    String,
    true,
)

from src.models.base import Base, TimestampMixin, generate_id

BUDGET_PERIOD_DAILY = "daily"
BUDGET_PERIOD_WEEKLY = "weekly"
BUDGET_PERIOD_MONTHLY = "monthly"
BUDGET_PERIODS: tuple[str, ...] = (
    BUDGET_PERIOD_DAILY,
    BUDGET_PERIOD_WEEKLY,
    BUDGET_PERIOD_MONTHLY,
)

# Max sane budget limit: $1,000,000.00 represented as integer microdollars.
MAX_BUDGET_LIMIT_MICROUSD = 1_000_000_000_000
DEFAULT_WARN_PCT = 80


class SpendBudget(Base, TimestampMixin):
    """A spend threshold evaluated against ``usage_rollup`` totals.

    Limits are stored as strictly positive integer microdollars (1 USD =
    1,000,000 microusd) to avoid floating-point NaN/Infinity/rounding bugs.
    """

    __tablename__ = "spend_budgets"
    __table_args__ = (
        CheckConstraint(
            "organization_id IS NOT NULL OR user_id IS NOT NULL",
            name="ck_spend_budgets_owner",
        ),
        Index("ix_spend_budgets_user_enabled", "user_id", "enabled"),
        Index("ix_spend_budgets_org_enabled", "organization_id", "enabled"),
    )

    id = Column(String(64), primary_key=True, default=lambda: generate_id("bgt_"))
    # Nullable with ON DELETE SET NULL so deleting an admin user who created an
    # organization budget never deletes the shared org budget. Personal budgets
    # (organization_id IS NULL) are guaranteed to have a user_id by
    # ck_spend_budgets_owner.
    user_id = Column(
        String(255),
        ForeignKey("users.id", ondelete="SET NULL", name="fk_spend_budgets_user_id"),
        nullable=True,
        index=True,
    )
    organization_id = Column(
        String(255),
        ForeignKey(
            "organizations.id",
            ondelete="CASCADE",
            name="fk_spend_budgets_org_id",
        ),
        nullable=True,
        index=True,
    )
    project_id = Column(
        String(255),
        ForeignKey(
            "projects.id",
            ondelete="SET NULL",
            name="fk_spend_budgets_project_id",
        ),
        nullable=True,
        index=True,
    )
    period = Column(String(16), nullable=False)
    limit_microusd = Column(BigInteger, nullable=False)
    warn_pct = Column(
        Integer,
        nullable=False,
        default=DEFAULT_WARN_PCT,
        server_default="80",
    )
    enabled = Column(
        Boolean,
        nullable=False,
        default=True,
        server_default=true(),
    )
