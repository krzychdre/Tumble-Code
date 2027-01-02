"""Security, dataset, and performance schema updates.

- Composite primary keys ``(user_id, id)`` on ``error_reports`` and
  ``llm_exchanges`` so one account cannot collide with or suppress another's
  rows (SEC-3, DS-7).
- ``usage_rollup.organization_id`` nullable FK snapshotted at ingest so org
  metrics survive task deletion and retention sweeps (SEC-11).
- ``task_messages.is_partial`` boolean so a late longer ``partial: true`` live
  bridge message can never overwrite a finalized row (SEC-7).
- ``users.first_error_report_at`` durable timestamp so retention purges never
  shift diagnostics legacy cutoffs forward (SEC-8).
- ``recall_dirty.attempts`` retry counter so poison cards do not spin forever
  (SEC-12, PERF-C21).
- Missing FK, composite, and partial indexes (PERF-C5).
- Drop 5 redundant single-column indexes already covered as leading columns of
  composite/unique indexes (PERF-C20).

Revision ID: f9a0b1c2d3e4
Revises: e9f0a1b2c3d4
Create Date: 2027-01-02 02:00:00.000000

"""

import sqlalchemy as sa
from alembic import op

revision = "f9a0b1c2d3e4"
down_revision = "e9f0a1b2c3d4"
branch_labels = None
depends_on = None


def _swap_pk(table: str, pk_name: str, cols: list[str]) -> None:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        with op.batch_alter_table(table, recreate="always") as batch_op:
            batch_op.create_primary_key(pk_name, cols)
    else:
        op.drop_constraint(pk_name, table, type_="primary")
        op.create_primary_key(pk_name, table, cols)


def upgrade() -> None:
    # 1. Durable per-user first_error_report_at (SEC-8), backfilled from live rows.
    with op.batch_alter_table("users") as batch_op:
        batch_op.add_column(
            sa.Column(
                "first_error_report_at", sa.DateTime(timezone=True), nullable=True
            )
        )
    op.execute(
        sa.text(
            "UPDATE users SET first_error_report_at = ("
            "  SELECT MIN(created_at) FROM error_reports "
            "  WHERE error_reports.user_id = users.id"
            ") WHERE EXISTS ("
            "  SELECT 1 FROM error_reports WHERE error_reports.user_id = users.id"
            ")"
        )
    )

    # 2. usage_rollup.organization_id (SEC-11), backfilled from surviving tasks.
    with op.batch_alter_table("usage_rollup") as batch_op:
        batch_op.add_column(sa.Column("organization_id", sa.String(), nullable=True))
        batch_op.create_foreign_key(
            "fk_usage_rollup_organization_id",
            "organizations",
            ["organization_id"],
            ["id"],
            ondelete="SET NULL",
        )
        batch_op.create_index(
            "ix_usage_rollup_organization_id", ["organization_id"], unique=False
        )
    op.execute(
        sa.text(
            "UPDATE usage_rollup SET organization_id = ("
            "  SELECT tasks.organization_id FROM tasks "
            "  WHERE tasks.id = usage_rollup.task_id "
            "    AND tasks.user_id = usage_rollup.user_id"
            ") WHERE task_id IS NOT NULL AND EXISTS ("
            "  SELECT 1 FROM tasks "
            "  WHERE tasks.id = usage_rollup.task_id "
            "    AND tasks.user_id = usage_rollup.user_id "
            "    AND tasks.organization_id IS NOT NULL"
            ")"
        )
    )

    # 3. task_messages.is_partial (SEC-7).
    with op.batch_alter_table("task_messages") as batch_op:
        batch_op.add_column(
            sa.Column(
                "is_partial",
                sa.Boolean(),
                nullable=False,
                server_default=sa.text("0"),
            )
        )

    # 4. recall_dirty.attempts (SEC-12, PERF-C21).
    with op.batch_alter_table("recall_dirty") as batch_op:
        batch_op.add_column(
            sa.Column(
                "attempts",
                sa.Integer(),
                nullable=False,
                server_default=sa.text("0"),
            )
        )

    # 5. Drop 5 redundant single-column indexes (PERF-C20).
    op.drop_index("ix_task_messages_task_id", table_name="task_messages")
    op.drop_index("ix_task_shares_task_id", table_name="task_shares")
    op.drop_index("ix_llm_exchanges_user_id", table_name="llm_exchanges")
    op.drop_index("ix_error_reports_user_id", table_name="error_reports")
    op.drop_index("ix_memberships_user_id", table_name="memberships")

    # 6. Composite PK (user_id, id) on error_reports and llm_exchanges (SEC-3, DS-7).
    _swap_pk("error_reports", "error_reports_pkey", ["user_id", "id"])
    _swap_pk("llm_exchanges", "llm_exchanges_pkey", ["user_id", "id"])

    # 7. Missing FK / composite / partial indexes (PERF-C5).
    op.create_index(
        "ix_llm_exchanges_organization_id",
        "llm_exchanges",
        ["organization_id"],
        unique=False,
    )
    op.create_index(
        "ix_projects_organization_id",
        "projects",
        ["organization_id"],
        unique=False,
    )
    op.create_index(
        "ix_authentik_state_store_expires_at",
        "authentik_state_store",
        ["expires_at"],
        unique=False,
    )
    op.create_index(
        "ix_client_tokens_expires_at",
        "client_tokens",
        ["expires_at"],
        unique=False,
    )
    op.create_index(
        "ix_tickets_expires_at",
        "tickets",
        ["expires_at"],
        unique=False,
    )
    op.create_index(
        "ix_tasks_user_workspace",
        "tasks",
        ["user_id", "workspace_path"],
        unique=False,
    )
    op.create_index(
        "ix_tasks_user_project",
        "tasks",
        ["user_id", "project_id"],
        unique=False,
    )
    op.create_index(
        "ix_telemetry_events_task_user_type_created",
        "telemetry_events",
        ["task_id", "user_id", "event_type", "created_at"],
        unique=False,
    )
    op.create_index(
        "ix_task_messages_task_q_kind_ts",
        "task_messages",
        ["task_id", "q_kind", "message_ts"],
        unique=False,
        postgresql_where=sa.text("q_kind IS NOT NULL"),
        sqlite_where=sa.text("q_kind IS NOT NULL"),
    )
    op.create_index(
        "ix_task_messages_task_tool_path_ts",
        "task_messages",
        ["task_id", "tool_path", "message_ts"],
        unique=False,
        postgresql_where=sa.text("tool_path IS NOT NULL"),
        sqlite_where=sa.text("tool_path IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_task_messages_task_tool_path_ts", table_name="task_messages")
    op.drop_index("ix_task_messages_task_q_kind_ts", table_name="task_messages")
    op.drop_index(
        "ix_telemetry_events_task_user_type_created", table_name="telemetry_events"
    )
    op.drop_index("ix_tasks_user_project", table_name="tasks")
    op.drop_index("ix_tasks_user_workspace", table_name="tasks")
    op.drop_index("ix_tickets_expires_at", table_name="tickets")
    op.drop_index("ix_client_tokens_expires_at", table_name="client_tokens")
    op.drop_index(
        "ix_authentik_state_store_expires_at", table_name="authentik_state_store"
    )
    op.drop_index("ix_projects_organization_id", table_name="projects")
    op.drop_index("ix_llm_exchanges_organization_id", table_name="llm_exchanges")

    _swap_pk("llm_exchanges", "llm_exchanges_pkey", ["id"])
    _swap_pk("error_reports", "error_reports_pkey", ["id"])

    op.create_index("ix_memberships_user_id", "memberships", ["user_id"])
    op.create_index("ix_error_reports_user_id", "error_reports", ["user_id"])
    op.create_index("ix_llm_exchanges_user_id", "llm_exchanges", ["user_id"])
    op.create_index("ix_task_shares_task_id", "task_shares", ["task_id"])
    op.create_index("ix_task_messages_task_id", "task_messages", ["task_id"])

    with op.batch_alter_table("recall_dirty") as batch_op:
        batch_op.drop_column("attempts")

    with op.batch_alter_table("task_messages") as batch_op:
        batch_op.drop_column("is_partial")

    with op.batch_alter_table("usage_rollup") as batch_op:
        batch_op.drop_index("ix_usage_rollup_organization_id")
        batch_op.drop_constraint("fk_usage_rollup_organization_id", type_="foreignkey")
        batch_op.drop_column("organization_id")

    with op.batch_alter_table("users") as batch_op:
        batch_op.drop_column("first_error_report_at")
