"""Add Round-5 performance indexes on usage_rollup, session_cards, and tasks.

- ``ix_usage_rollup_org_event_quarter`` on ``usage_rollup (organization_id, event_type, quarter)``
- ``ix_session_cards_author_id`` on ``session_cards (author_id)``
- ``ix_tasks_project_updated`` on ``tasks (project_id, updated_at)``

Revision ID: c4d5e6f7a8b9
Revises: b3c4d5e6f7a8
Create Date: 2027-01-02 04:00:00.000000

"""

from alembic import op

revision = "c4d5e6f7a8b9"
down_revision = "b3c4d5e6f7a8"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_index(
        "ix_usage_rollup_org_event_quarter",
        "usage_rollup",
        ["organization_id", "event_type", "quarter"],
        unique=False,
    )
    op.create_index(
        "ix_session_cards_author_id",
        "session_cards",
        ["author_id"],
        unique=False,
    )
    op.create_index(
        "ix_tasks_project_updated",
        "tasks",
        ["project_id", "updated_at"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("ix_tasks_project_updated", table_name="tasks")
    op.drop_index("ix_session_cards_author_id", table_name="session_cards")
    op.drop_index("ix_usage_rollup_org_event_quarter", table_name="usage_rollup")
