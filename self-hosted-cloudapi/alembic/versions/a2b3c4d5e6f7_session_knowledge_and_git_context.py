"""Add session knowledge and git context columns to tasks.

- ``tasks.pinned_at``: nullable UTC timestamp for pinning sessions.
- ``tasks.tags``: JSON array of normalized lowercase unique tags (default ``[]``).
- ``tasks.note``: nullable owner-only session note (max 4,000 chars).
- ``tasks.git_branch``: nullable git branch name (max 255 chars).
- ``tasks.git_commit``: nullable git commit SHA (max 64 chars).
- ``ix_tasks_user_pinned``: composite index on ``(user_id, pinned_at)``.

Revision ID: a2b3c4d5e6f7
Revises: f9a0b1c2d3e4
Create Date: 2027-01-02 02:30:00.000000

"""

import sqlalchemy as sa
from alembic import op

revision = "a2b3c4d5e6f7"
down_revision = "f9a0b1c2d3e4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("tasks") as batch_op:
        batch_op.add_column(
            sa.Column("pinned_at", sa.DateTime(timezone=True), nullable=True)
        )
        batch_op.add_column(
            sa.Column("tags", sa.Text(), nullable=False, server_default="[]")
        )
        batch_op.add_column(sa.Column("note", sa.Text(), nullable=True))
        batch_op.add_column(
            sa.Column("git_branch", sa.String(length=255), nullable=True)
        )
        batch_op.add_column(
            sa.Column("git_commit", sa.String(length=64), nullable=True)
        )
        batch_op.create_index(
            "ix_tasks_user_pinned", ["user_id", "pinned_at"], unique=False
        )


def downgrade() -> None:
    with op.batch_alter_table("tasks") as batch_op:
        batch_op.drop_index("ix_tasks_user_pinned")
        batch_op.drop_column("git_commit")
        batch_op.drop_column("git_branch")
        batch_op.drop_column("note")
        batch_op.drop_column("tags")
        batch_op.drop_column("pinned_at")
