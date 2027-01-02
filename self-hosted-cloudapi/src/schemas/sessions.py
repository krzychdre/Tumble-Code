"""Schemas for the Bearer JSON cloud sessions API (/api/tasks)."""

from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel


class _CamelModel(BaseModel):
    model_config = ConfigDict(
        populate_by_name=True, alias_generator=to_camel, serialize_by_alias=True
    )


class CloudTaskShareStatus(_CamelModel):
    share_url: Optional[str] = None
    visibility: str
    expires_at: Optional[str] = None
    expired: bool


class CloudTaskQuality(_CamelModel):
    grade: str
    grade_label: str
    requests: int
    errors: int
    retries: int
    interventions: int
    completion_replies: int
    condense: int
    tools: int
    tool_paths: int
    distinct_tool_paths: int
    repeated_work: int
    completed: bool


class CloudTaskSummary(_CamelModel):
    id: str
    title: str
    prompt_excerpt: Optional[str] = None
    project_id: Optional[str] = None
    project_name: Optional[str] = None
    workspace_path: Optional[str] = None
    client_kind: str
    models: Optional[str] = None
    primary_model: Optional[str] = None
    parent_task_id: Optional[str] = None
    message_count: int
    tokens_in: int
    tokens_out: int
    cache_reads: int
    cache_writes: int
    cost: float
    duration_ms: int
    run_cost: float
    run_tokens: int
    run_duration_ms: int
    grade: str
    grade_label: str
    completed: bool
    is_shared: bool
    share_url: Optional[str] = None
    share_visibility: Optional[str] = None
    created_at: str
    updated_at: str
    first_ts: Optional[int] = None
    last_ts: Optional[int] = None


class CloudTaskListResponse(_CamelModel):
    tasks: list[CloudTaskSummary]
    total: int
    limit: int
    offset: int
    has_more: bool


class CloudTaskDetail(CloudTaskSummary):
    quality: CloudTaskQuality
    share: Optional[CloudTaskShareStatus] = None
    subtask_count: int
    is_live: bool


class CloudTaskSubtask(_CamelModel):
    id: str
    parent_task_id: Optional[str] = None
    title: str
    message_count: int
    cost: float
    tokens_in: int
    tokens_out: int
    duration_ms: int
    run_cost: float
    run_tokens: int
    run_duration_ms: int
    grade: str
    grade_label: str
    completed: bool
    created_at: str
    updated_at: str
    children: list["CloudTaskSubtask"] = []


class CloudTaskSubtasksResponse(_CamelModel):
    task_id: str
    total: int
    subtasks: list[CloudTaskSubtask]


class CloudTaskMessageItem(_CamelModel):
    id: str
    message_ts: Optional[int] = None
    is_partial: bool
    q_kind: Optional[str] = None
    tool_path: Optional[str] = None
    tokens_in: int
    tokens_out: int
    cost: float
    duration_ms: int
    data: Any


class CloudTaskMessagesResponse(_CamelModel):
    task_id: str
    total: int
    limit: int
    offset: int
    order: Literal["asc", "desc"]
    has_more: bool
    messages: list[CloudTaskMessageItem]


class CloudTaskDeleteResponse(_CamelModel):
    success: bool
    deleted: int
