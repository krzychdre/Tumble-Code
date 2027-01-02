"""Add (user_id, occurred_at) index on llm_exchanges.

The dataset overview, export, and audit queries filter and sort a user's
exchanges by ``occurred_at``; indexing ``(user_id, occurred_at)`` matches
that access pattern directly.

Revision ID: e9f0a1b2c3d4
Revises: d7e8f9a0b1c3
Create Date: 2027-01-02 01:00:00.000000

"""

from alembic import op

revision = "e9f0a1b2c3d4"
down_revision = "d7e8f9a0b1c3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_index(
        "ix_llm_exchanges_user_occurred",
        "llm_exchanges",
        ["user_id", "occurred_at"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("ix_llm_exchanges_user_occurred", table_name="llm_exchanges")
