"""Add spend_budgets table for personal, project, and organization spend alerts.

- ``spend_budgets.limit_microusd`` stores strictly positive integer microdollars.
- ``spend_budgets.organization_id`` nullable FK to ``organizations.id`` (CASCADE).
- ``spend_budgets.project_id`` nullable FK to ``projects.id`` (SET NULL).
- Composite lookup indexes ``ix_spend_budgets_user_enabled`` and
  ``ix_spend_budgets_org_enabled``.

Revision ID: b3c4d5e6f7a8
Revises: a2b3c4d5e6f7
Create Date: 2027-01-02 03:00:00.000000

"""

import sqlalchemy as sa
from alembic import op

revision = "b3c4d5e6f7a8"
down_revision = "a2b3c4d5e6f7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "spend_budgets",
        sa.Column("id", sa.String(length=64), nullable=False),
        sa.Column("user_id", sa.String(length=255), nullable=True),
        sa.Column("organization_id", sa.String(length=255), nullable=True),
        sa.Column("project_id", sa.String(length=255), nullable=True),
        sa.Column("period", sa.String(length=16), nullable=False),
        sa.Column("limit_microusd", sa.BigInteger(), nullable=False),
        sa.Column("warn_pct", sa.Integer(), server_default="80", nullable=False),
        sa.Column("enabled", sa.Boolean(), server_default=sa.true(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.CheckConstraint(
            "organization_id IS NOT NULL OR user_id IS NOT NULL",
            name="ck_spend_budgets_owner",
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name="fk_spend_budgets_user_id",
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["organization_id"],
            ["organizations.id"],
            name="fk_spend_budgets_org_id",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["projects.id"],
            name="fk_spend_budgets_project_id",
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_spend_budgets_user_id", "spend_budgets", ["user_id"], unique=False
    )
    op.create_index(
        "ix_spend_budgets_organization_id",
        "spend_budgets",
        ["organization_id"],
        unique=False,
    )
    op.create_index(
        "ix_spend_budgets_project_id", "spend_budgets", ["project_id"], unique=False
    )
    op.create_index(
        "ix_spend_budgets_user_enabled",
        "spend_budgets",
        ["user_id", "enabled"],
        unique=False,
    )
    op.create_index(
        "ix_spend_budgets_org_enabled",
        "spend_budgets",
        ["organization_id", "enabled"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("ix_spend_budgets_org_enabled", table_name="spend_budgets")
    op.drop_index("ix_spend_budgets_user_enabled", table_name="spend_budgets")
    op.drop_index("ix_spend_budgets_project_id", table_name="spend_budgets")
    op.drop_index("ix_spend_budgets_organization_id", table_name="spend_budgets")
    op.drop_index("ix_spend_budgets_user_id", table_name="spend_budgets")
    op.drop_table("spend_budgets")
