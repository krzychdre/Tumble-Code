"""Tests for scripts/cloud_health_report.py (SQLite, no Postgres required)."""

from __future__ import annotations

import importlib.util
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from src.models.base import Base
from src.models.error_report import ErrorReport
from src.models.event import TelemetryEvent
from src.models.llm_exchange import LlmExchange
from src.models.task import Task
from src.models.user import User

_SCRIPT_PATH = (
    Path(__file__).resolve().parent.parent / "scripts" / "cloud_health_report.py"
)
_SPEC = importlib.util.spec_from_file_location("cloud_health_report", _SCRIPT_PATH)
assert _SPEC and _SPEC.loader
cloud_health_report = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(cloud_health_report)


def test_normalize_async_url():
    assert (
        cloud_health_report.normalize_async_url("postgresql://u:p@h:5432/db")
        == "postgresql+asyncpg://u:p@h:5432/db"
    )
    assert (
        cloud_health_report.normalize_async_url("postgres://u:p@h:5432/db")
        == "postgresql+asyncpg://u:p@h:5432/db"
    )
    assert (
        cloud_health_report.normalize_async_url("postgresql+asyncpg://u:p@h/db")
        == "postgresql+asyncpg://u:p@h/db"
    )
    assert (
        cloud_health_report.normalize_async_url("sqlite:///tmp/test.db")
        == "sqlite+aiosqlite:///tmp/test.db"
    )


def test_parse_args_validation(monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    with pytest.raises(SystemExit):
        cloud_health_report.parse_args([])
    with pytest.raises(SystemExit):
        cloud_health_report.parse_args(
            ["--days", "0", "--database-url", "sqlite:///x.db"]
        )

    monkeypatch.setenv("DATABASE_URL", "postgresql://u:p@h/db")
    args = cloud_health_report.parse_args(["--days", "7"])
    assert args.days == 7
    assert args.database_url == "postgresql://u:p@h/db"


async def test_generate_report_renders_all_five_sections(tmp_path):
    db_file = tmp_path / "health.db"
    sync_url = f"sqlite:///{db_file}"
    now = datetime.now(timezone.utc)
    recent = now - timedelta(days=2)
    older_in_window = now - timedelta(days=15)
    outside_window = now - timedelta(days=45)

    engine = create_engine(sync_url)
    Base.metadata.create_all(engine)
    with Session(engine) as s:
        s.add(
            User(
                id="u1",
                authentik_id="ak1",
                email="u1@example.com",
                first_name="U",
                last_name="One",
            )
        )
        s.flush()
        s.add_all(
            [
                Task(
                    id="t1",
                    user_id="u1",
                    title="Good task",
                    primary_model="claude-sonnet-4",
                    q_completed=True,
                    q_requests=4,
                    q_errors=0,
                    q_retries=1,
                    q_interventions=0,
                    q_condense=1,
                    cost=0.5,
                    updated_at=recent,
                ),
                Task(
                    id="t2",
                    user_id="u1",
                    title="Errored task",
                    primary_model="claude-sonnet-4",
                    q_completed=False,
                    q_requests=2,
                    q_errors=2,
                    q_retries=3,
                    q_interventions=1,
                    q_condense=0,
                    cost=0.25,
                    updated_at=recent,
                ),
                Task(
                    id="t3",
                    user_id="u1",
                    title="Failed before usage",
                    primary_model=None,
                    q_completed=False,
                    q_requests=0,
                    q_errors=1,
                    cost=0.0,
                    updated_at=recent,
                ),
                Task(
                    id="t_old",
                    user_id="u1",
                    title="Outside window",
                    primary_model="old-model",
                    q_completed=True,
                    cost=99.0,
                    updated_at=outside_window,
                ),
            ]
        )
        s.add_all(
            [
                ErrorReport(
                    id="er1",
                    user_id="u1",
                    task_id="t2",
                    category="api_error",
                    model_id="claude-sonnet-4",
                    summary="Rate limit hit | retry",
                    signature="api_error:rate_limit",
                    occurred_at=recent,
                    created_at=recent,
                    payload="{}",
                ),
                ErrorReport(
                    id="er2",
                    user_id="u1",
                    task_id="t2",
                    category="api_error",
                    model_id="claude-sonnet-4",
                    summary="Rate limit hit | retry",
                    signature="api_error:rate_limit",
                    occurred_at=older_in_window,
                    created_at=older_in_window,
                    payload="{}",
                ),
            ]
        )
        s.add_all(
            [
                LlmExchange(
                    id="ex1",
                    user_id="u1",
                    task_id="t1",
                    occurred_at=recent,
                    created_at=recent,
                    status="completed",
                    issues="",
                    payload="{}",
                ),
                LlmExchange(
                    id="ex2",
                    user_id="u1",
                    task_id="t1",
                    occurred_at=recent,
                    created_at=recent,
                    status="completed",
                    issues="[]",
                    payload="{}",
                ),
                LlmExchange(
                    id="ex3",
                    user_id="u1",
                    task_id="t2",
                    occurred_at=recent,
                    created_at=recent,
                    status="error",
                    issues="api_error,truncated",
                    payload="{}",
                ),
            ]
        )
        s.add_all(
            [
                TelemetryEvent(
                    id="ev1",
                    user_id="u1",
                    event_type="Code Index Error",
                    properties=json.dumps(
                        {"message": "Qdrant timeout", "modelId": "embed-1"}
                    ),
                    created_at=recent,
                ),
                TelemetryEvent(
                    id="ev2",
                    user_id="u1",
                    event_type="Exception",
                    model_id="claude-sonnet-4",
                    properties=json.dumps(
                        {"name": "TypeError", "message": "Cannot read foo"}
                    ),
                    created_at=recent,
                ),
                TelemetryEvent(
                    id="ev3",
                    user_id="u1",
                    event_type="LLM Completion",
                    properties=json.dumps({"modelId": "claude-sonnet-4"}),
                    created_at=recent,
                ),
            ]
        )
        s.commit()
    engine.dispose()

    report = await cloud_health_report.generate_report(sync_url, days=30)

    # Section 1: Per-model stats
    assert "## 1. Per-Model Task Stats" in report
    assert "`claude-sonnet-4` | 2 | 1 | 50.0% | 2 | 4 | 1 | 1 | $0.7500" in report
    assert "old-model" not in report

    # Section 2: Top 20 error_reports with 30d=2, 7d=1 and escaped pipe
    assert "## 2. Top 20 Error Reports" in report
    assert "| 2 | 1 |" in report
    assert "api_error:rate_limit" in report
    assert "Rate limit hit \\| retry" in report

    # Section 3: llm_exchanges.issues breakdown (empty & [] excluded)
    assert "## 3. LLM Exchange Issues Breakdown" in report
    assert "Exchanges with non-empty `issues`: **1**" in report
    assert "`api_error` | 1" in report
    assert "`truncated` | 1" in report

    # Section 4: Code Index Error and Exception telemetry events
    assert "## 4. Top Code Index Error & Exception Telemetry Events" in report
    assert "Code Index Error" in report
    assert "Qdrant timeout" in report
    assert "Exception" in report
    assert "TypeError: Cannot read foo" in report

    # Section 5: Tasks with empty/NULL primary_model
    assert "## 5. Tasks With Empty / NULL `primary_model`" in report
    assert "**Total missing:** 1 (zero requests: 1, with errors: 1)" in report
    assert "`t3`" in report
