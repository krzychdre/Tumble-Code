"""Task, TaskMessage, TaskShare and TaskImage models."""

import uuid
from sqlalchemy import (
    Column,
    String,
    Text,
    Float,
    Integer,
    Boolean,
    ForeignKey,
    DateTime,
    BigInteger,
    Index,
    LargeBinary,
    false,
)
from sqlalchemy.orm import relationship
from datetime import datetime, timezone

from src.models.base import Base, TimestampMixin, generate_id


class Task(Base, TimestampMixin):
    """Task model for tracking shared tasks."""

    __tablename__ = "tasks"

    id = Column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    # Indexed with updated_at below.
    user_id = Column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    # Indexed for the metrics page's organization space (routers/web_metrics).
    organization_id = Column(
        String,
        ForeignKey("organizations.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    # Absolute path of the VS Code workspace folder (worktree root) the task was
    # attached to, captured from the bridge's extension:register `workspacePath`
    # or the share/backfill payload. Nullable: legacy rows and tasks created
    # while the bridge was offline (and the client sent nothing) have no value.
    workspace_path = Column(String, nullable=True)
    # The client that ran the task, "vscode" or "cli" (services/client_kind).
    # "vscode" doubles as "nothing said otherwise yet": the bridge creates the
    # row from a message, which names no client, so the row starts as
    # "vscode" and the first record of the task from the CLI (a telemetry
    # event, a backfill) turns it to "cli". Never back: a task lives in one
    # client's storage only. See telemetry_service.stamp_task_client.
    client_kind = Column(
        String, nullable=False, default="vscode", server_default="vscode"
    )

    # The task that spawned this one, when it is a subtask. Denormalized from
    # task_relations (which is written from telemetry, often before either task
    # row exists) so the list and detail views can render the hierarchy without
    # a lookup per row. ON DELETE SET NULL: deleting a parent orphans its
    # children rather than cascading their conversations away. Named like
    # migration a7b8c9d0e1f2 names it, so its downgrade finds the key on a
    # create_all database too. Indexed with user_id below.
    parent_task_id = Column(
        String,
        ForeignKey("tasks.id", ondelete="SET NULL", name="fk_tasks_parent_task_id"),
        nullable=True,
    )

    # The project the task's folder is bound to (models/project), stamped when
    # the row is created or when the folder is first bound. NULL until then.
    # The key is named like migration b0c1d2e3f4a5 names it, for its downgrade.
    # Indexed with user_id below.
    project_id = Column(
        String,
        ForeignKey("projects.id", ondelete="SET NULL", name="fk_tasks_project_id"),
        nullable=True,
    )
    # The author keeps the task out of recall: no session card is built.
    recall_excluded = Column(Boolean, nullable=False, default=False, server_default="0")
    # --- session knowledge & git context (F4) ------------------------------
    # Owner-only pin timestamp, normalized lowercase JSON tag list, free-form
    # note (max 4,000 chars), and optional git branch/commit captured at sync.
    pinned_at = Column(DateTime(timezone=True), nullable=True)
    tags = Column(Text, nullable=False, default="[]", server_default="[]")
    note = Column(Text, nullable=True)
    git_branch = Column(String(255), nullable=True)
    git_commit = Column(String(64), nullable=True)
    # --- denormalized display summary -------------------------------------
    # Maintained by services/task_summary.refresh_task_summary() on every write
    # so the task list renders from one indexed query instead of re-parsing the
    # whole message corpus per page view. Nullable/zero-defaulted: rows written
    # before this existed are filled by the migration's backfill.
    title = Column(String, nullable=True)
    # The opening user query, capped (services/task_summary.PROMPT_MAX) — what
    # the title is a single truncated line of. Stored rather than read from the
    # first message because that message is the largest row in the conversation
    # (it carries the extension's <environment_details> appendix), and the list
    # shows it on every row's hover.
    prompt_excerpt = Column(String, nullable=True)
    message_count = Column(Integer, nullable=False, default=0, server_default="0")
    tokens_in = Column(BigInteger, nullable=False, default=0, server_default="0")
    tokens_out = Column(BigInteger, nullable=False, default=0, server_default="0")
    cache_reads = Column(BigInteger, nullable=False, default=0, server_default="0")
    cache_writes = Column(BigInteger, nullable=False, default=0, server_default="0")
    cost = Column(Float, nullable=False, default=0.0, server_default="0")
    # Sum of the task's model requests, each from sending it to the end of its
    # response; 0 for a task whose client did not measure them yet.
    duration_ms = Column(BigInteger, nullable=False, default=0, server_default="0")
    # ClineMessage.ts of the first/last stored message. Kept as the endpoints
    # rather than only their difference so an incremental refresh can widen the
    # span without re-reading the conversation.
    first_ts = Column(BigInteger, nullable=True)
    last_ts = Column(BigInteger, nullable=True)
    # Distinct model ids this task ran on, most-used first, comma-joined — the
    # one thing the stored conversation cannot say (`api_req_started` carries no
    # model). Derived from LLM Completion telemetry; see
    # services/model_attribution. NULL when no completion event is known.
    models = Column(String, nullable=True)
    # The first name of ``models``, the task list's model group; written with it.
    primary_model = Column(String, nullable=True)

    # --- run totals ----------------------------------------------------------
    # The task plus every task beneath it of the same owner: what a run row of
    # the list shows, sorts and groups by. Recomputed by services/task_tree.
    # refresh_run_totals whenever a member's messages or a parent link change.
    run_cost = Column(Float, nullable=False, default=0.0, server_default="0")
    run_tokens = Column(BigInteger, nullable=False, default=0, server_default="0")
    # Wall time: how long at least one model request of the run was running.
    # Parallel subtasks overlap, so it is less than the sum of their durations.
    run_duration_ms = Column(BigInteger, nullable=False, default=0, server_default="0")

    # --- session quality ---------------------------------------------------
    # Counts of deterministic markers in the conversation (services/
    # session_quality), rolled up the same way as the token totals so a list can
    # grade a run without reading it. Tokens say what a run cost; these say
    # whether it went well.
    q_requests = Column(Integer, nullable=False, default=0, server_default="0")
    q_errors = Column(Integer, nullable=False, default=0, server_default="0")
    q_retries = Column(Integer, nullable=False, default=0, server_default="0")
    q_interventions = Column(Integer, nullable=False, default=0, server_default="0")
    q_completion_replies = Column(
        Integer, nullable=False, default=0, server_default="0"
    )
    q_condense = Column(Integer, nullable=False, default=0, server_default="0")
    q_tools = Column(Integer, nullable=False, default=0, server_default="0")
    # Total and distinct (tool, path) pairs; their difference is repeated work.
    q_tool_paths = Column(Integer, nullable=False, default=0, server_default="0")
    q_distinct_tool_paths = Column(
        Integer, nullable=False, default=0, server_default="0"
    )
    q_completed = Column(Boolean, nullable=False, default=False, server_default="0")

    messages = relationship(
        "TaskMessage", back_populates="task", cascade="all, delete-orphan"
    )
    shares = relationship(
        "TaskShare", back_populates="task", cascade="all, delete-orphan"
    )

    __table_args__ = (
        # The list is always "this user's tasks, newest first": a composite index
        # makes that an index-ordered scan of just the page being shown, instead of
        # sorting every row the user owns on each request.
        Index("ix_tasks_user_updated", "user_id", "updated_at"),
        # A task's children of one owner, the step of every walk down a tree
        # (services/task_tree). With parent_task_id alone Postgres' generic plan
        # could AND an index on user_id into each step: 3.9 s instead of 92 ms
        # for 4,818 subtasks on the bench.
        Index("ix_tasks_parent_user", "parent_task_id", "user_id"),
        # Runs only (no parent), newest first: a user's pages of runs
        # (web/presenters/task_list) and the runs of a period in the metrics
        # page's quality panel, personal or an organization's
        # (services/quality_overview). Partial on Postgres; SQLite builds them
        # whole.
        Index(
            "ix_tasks_user_roots",
            "user_id",
            "updated_at",
            postgresql_where=parent_task_id.is_(None),
        ),
        Index(
            "ix_tasks_org_roots",
            "organization_id",
            "updated_at",
            postgresql_where=parent_task_id.is_(None),
        ),
        # The projects of a user's tasks (the list's project names), one probe
        # per visible project; it leads with project_id, so it also serves
        # every lookup by project.
        Index("ix_tasks_project_user", "project_id", "user_id"),
        # Project detail page session feed ordered newest first.
        Index("ix_tasks_project_updated", "project_id", "updated_at"),
        # The list's model picker reads a user's labels from the index alone.
        Index("ix_tasks_user_models", "user_id", "models"),
        Index("ix_tasks_user_workspace", "user_id", "workspace_path"),
        Index("ix_tasks_user_project", "user_id", "project_id"),
        Index("ix_tasks_user_pinned", "user_id", "pinned_at"),
    )


class TaskMessage(Base):
    """Task message model for backfill."""

    __tablename__ = "task_messages"

    id = Column(String, primary_key=True, default=lambda: generate_id("msg_"))
    task_id = Column(String, ForeignKey("tasks.id", ondelete="CASCADE"), nullable=False)
    message_data = Column(Text, nullable=False)
    # True while a live bridge message is still streaming (partial=True), so a
    # late longer partial can never overwrite an already finalized row.
    is_partial = Column(Boolean, nullable=False, default=False, server_default=false())
    # ClineMessage.ts of the stored message. Lets the live bridge upsert a
    # streaming message in place (created → partial updates → final) instead of
    # appending duplicate rows. Nullable for legacy/backfilled rows.
    message_ts = Column(BigInteger, nullable=True, index=True)
    created_at = Column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc)
    )

    # --- per-message token/cost/duration contribution ----------------------
    # Parsed once from `message_data` at write time (services/task_summary.
    # message_metrics) so the task rollup is a numeric SUM over an index rather
    # than a JSON parse of the whole conversation. Zero for the vast majority of
    # messages — only `api_req_started` and `condense_context` carry figures.
    tokens_in = Column(BigInteger, nullable=False, default=0, server_default="0")
    tokens_out = Column(BigInteger, nullable=False, default=0, server_default="0")
    cache_reads = Column(BigInteger, nullable=False, default=0, server_default="0")
    cache_writes = Column(BigInteger, nullable=False, default=0, server_default="0")
    cost = Column(Float, nullable=False, default=0.0, server_default="0")
    duration_ms = Column(BigInteger, nullable=False, default=0, server_default="0")

    # --- quality marker ----------------------------------------------------
    # What this message says about how the run is going: request / error /
    # retry / intervention / completion_reply / condense / tool / completion,
    # or NULL
    # for the majority that say nothing (see services/session_quality). Indexed
    # because the task rollup counts by it.
    q_kind = Column(String, nullable=True, index=True)
    # For a tool message, the "<tool>:<path>" it touched. Counting these against
    # their distinct values is how repeated work is measured.
    tool_path = Column(String, nullable=True)

    # The bridge upserts a streaming message in place via ON CONFLICT on this
    # pair. NULL message_ts stays distinct, so legacy/backfilled rows still
    # append. Declared as the unique INDEX migration d4e5f6a7b8c9 creates (not a
    # UniqueConstraint), so a fresh database built by create_all and a migrated
    # one hold the same object. ON CONFLICT must name the columns
    # (index_elements), never constraint="uq_task_messages_task_ts": Postgres
    # accepts ON CONFLICT ON CONSTRAINT only for a constraint, not for an index.
    __table_args__ = (
        Index("uq_task_messages_task_ts", "task_id", "message_ts", unique=True),
        # The timed messages of a task, all a run's wall time reads
        # (services/task_tree), from the index alone: about one message in a
        # hundred. Without it a run of 5,000 subtasks read 1.1 million rows,
        # 3.5 s per refresh. Partial on Postgres; SQLite builds it whole.
        Index(
            "ix_task_messages_timed",
            "task_id",
            "message_ts",
            "duration_ms",
            "q_kind",
            postgresql_where=duration_ms > 0,
        ),
        Index(
            "ix_task_messages_task_q_kind_ts",
            "task_id",
            "q_kind",
            "message_ts",
            postgresql_where=q_kind.is_not(None),
            sqlite_where=q_kind.is_not(None),
        ),
        Index(
            "ix_task_messages_task_tool_path_ts",
            "task_id",
            "tool_path",
            "message_ts",
            postgresql_where=tool_path.is_not(None),
            sqlite_where=tool_path.is_not(None),
        ),
    )

    task = relationship("Task", back_populates="messages")


class TaskShare(Base):
    """Task share model."""

    __tablename__ = "task_shares"

    id = Column(String, primary_key=True, default=lambda: generate_id("sh_"))
    task_id = Column(String, ForeignKey("tasks.id", ondelete="CASCADE"), nullable=False)
    visibility = Column(String, default="organization")
    # The link's secret (/shared/{share_token}), new on every share, so a
    # revoked link stays dead after a re-share.
    share_token = Column(String, nullable=False)
    share_url = Column(String, nullable=True)
    manage_url = Column(String, nullable=True)
    expires_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc)
    )

    # One share row per task, ever. POST /api/extension/share used to be a
    # non-atomic select-then-insert, so two concurrent requests both inserted
    # and every scalar_one_or_none() reader of a task's share (shared_view_access
    # et al.) started raising MultipleResultsFound. Declared as the unique INDEX
    # (not a UniqueConstraint) exactly like uq_task_messages_task_ts above, so a
    # fresh create_all database and a migrated one hold the same object, and the
    # service can upsert with ON CONFLICT naming index_elements.
    __table_args__ = (
        Index("uq_task_shares_task_id", "task_id", unique=True),
        Index("uq_task_shares_share_token", "share_token", unique=True),
    )

    task = relationship("Task", back_populates="shares")


class TaskImage(Base):
    """An image file a task's message points to by path.

    The CLI and the extension write Markdown like ``![chart](monitoring/x.png)``
    with a path into the user's workspace; the cloud only ever receives the
    text, so the client uploads the file itself (POST /api/tasks/{id}/images)
    and the task page asks for it by the message's ts and the path as written.
    See ai_plans/2026-10-12_18-00_cloud-web-task-images.md.
    """

    __tablename__ = "task_images"

    id = Column(String, primary_key=True, default=lambda: generate_id("img_"))
    task_id = Column(String, ForeignKey("tasks.id", ondelete="CASCADE"), nullable=False)
    # ClineMessage.ts of the message whose text holds the reference.
    message_ts = Column(BigInteger, nullable=False)
    # The reference target exactly as the Markdown wrote it, not the resolved
    # absolute path: that is what the page has in hand when it asks.
    path = Column(String, nullable=False)
    # Sniffed from the bytes at upload (services/task_images), never the
    # declared type.
    mime = Column(String, nullable=False)
    size = Column(Integer, nullable=False)
    sha256 = Column(String, nullable=False)
    data = Column(LargeBinary, nullable=False)
    created_at = Column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc)
    )

    # One image per (task, message, path); a re-upload replaces it through ON
    # CONFLICT on these columns. A unique INDEX like uq_task_messages_task_ts,
    # for the same reason. Its leading task_id also serves the per-task delete.
    __table_args__ = (
        Index(
            "uq_task_images_task_ts_path", "task_id", "message_ts", "path", unique=True
        ),
    )
