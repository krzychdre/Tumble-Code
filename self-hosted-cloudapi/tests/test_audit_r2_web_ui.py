"""Regression tests for Wave 6 cloud web UI & web router fixes."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
import re

from sqlalchemy import select

from config.settings import settings
from src.auth.web_session import get_web_user_optional
from src.models.error_report import ErrorReport
from src.models.llm_exchange import LlmExchange
from src.models.project import Project
from src.models.task import Task, TaskShare
from src.realtime.hub import EVT_INSTANCE_STATE, registry
from src.web.presenters.live_tasks import _payload
from src.web.presenters.task_list import ListView, _days
from tests.web_helpers import (
    PHONE_USER_AGENT,
    _add_message,
    _override_web_user,
    _seed_user,
    _summarize,
)

_STATIC = Path(__file__).resolve().parent.parent / "src" / "web" / "static"


def _get_as_user(client, path: str, **kwargs):
    _override_web_user(client.app)
    try:
        return client.get(path, **kwargs)
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)


def _post_as_user(client, path: str, **kwargs):
    _override_web_user(client.app)
    try:
        return client.post(path, **kwargs)
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)


def test_live_tasks_payload_guards_non_string_text():
    assert _payload({}) == {}
    assert _payload({"text": None}) == {}
    assert _payload({"text": 123}) == {}
    assert _payload({"text": ["a", "b"]}) == {}
    assert _payload({"text": "plain text"}) == {}
    assert _payload({"text": '{"question": "ok?"}'}) == {"question": "ok?"}


def test_mobile_stylesheets_have_no_color_literals():
    for name in ("session.css", "phonelist.css"):
        css = (_STATIC / name).read_text(encoding="utf-8")
        no_comments = re.sub(r"/\*.*?\*/", "", css, flags=re.DOTALL)
        literals = re.findall(r"#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)", no_comments)
        assert literals == [], (name, literals)


async def test_semantic_notices_on_settings_project_and_recording(
    client, db_session, monkeypatch
):
    await _seed_user(db_session)
    db_session.add(
        Project(
            id="prj_warn",
            tenant_id="user_test",
            user_id="user_test",
            key="repo:warn",
            name="warn-2",
            wanted_name="warn",
        )
    )
    await db_session.commit()

    # Settings validation error -> notice-error
    err_resp = _post_as_user(
        client, "/app/settings", data={"max_age_days": "999999"}
    )
    assert err_resp.status_code == 400
    assert "notice-error" in err_resp.text

    # Project renamed warning -> notice-warn
    prj_resp = _get_as_user(client, "/app/projects/prj_warn")
    assert prj_resp.status_code == 200
    assert "notice-warn" in prj_resp.text

    # Project error -> notice-error
    prj_err = _get_as_user(client, "/app/projects/prj_warn?error=bad_name")
    assert prj_err.status_code == 200
    assert "notice-error" in prj_err.text

    # Dataset recording telemetry disabled warning -> notice-warn
    monkeypatch.setattr(settings, "telemetry_enabled", False)
    rec_resp = _get_as_user(client, "/app/dataset/recording")
    assert rec_resp.status_code == 200
    assert "notice-warn" in rec_resp.text

    # Deleted notice -> notice-success
    rec_ok = _get_as_user(client, "/app/dataset/recording?deleted=3")
    assert "notice-success" in rec_ok.text


async def test_bulk_delete_protects_live_tasks(client, session_factory):
    registry.reset()
    try:
        async with session_factory() as s:
            await _seed_user(s)
            s.add(Task(id="live-t", user_id="user_test", title="Live task"))
            s.add(Task(id="idle-t", user_id="user_test", title="Idle task"))
            await s.commit()

        registry.attach("ext-1", "extension", "user_test")
        registry.note_task_event(
            "ext-1",
            "live-t",
            {"type": EVT_INSTANCE_STATE, "taskId": "live-t", "isRunning": True},
        )

        resp = _post_as_user(
            client,
            "/app/tasks/bulk-delete",
            data={"task_ids": ["live-t", "idle-t"]},
            follow_redirects=False,
        )
        assert resp.status_code == 303

        async with session_factory() as s:
            remaining = set(
                (await s.execute(select(Task.id))).scalars().all()
            )
            assert remaining == {"live-t"}
    finally:
        registry.reset()


async def test_task_list_live_shared_filters_and_duration_sort(
    client, session_factory
):
    registry.reset()
    try:
        now = datetime.now(timezone.utc)
        async with session_factory() as s:
            await _seed_user(s)
            s.add(
                Task(
                    id="t-live",
                    user_id="user_test",
                    title="Alpha live",
                    duration_ms=5000,
                    run_duration_ms=5000,
                    updated_at=now - timedelta(hours=2),
                )
            )
            s.add(
                Task(
                    id="t-shared",
                    user_id="user_test",
                    title="Beta shared",
                    duration_ms=90000,
                    run_duration_ms=90000,
                    updated_at=now - timedelta(hours=1),
                )
            )
            s.add(
                Task(
                    id="t-plain",
                    user_id="user_test",
                    title="Gamma plain",
                    duration_ms=1000,
                    run_duration_ms=1000,
                    updated_at=now,
                )
            )
            await s.flush()
            s.add(
                TaskShare(
                    task_id="t-shared",
                    share_token="tok-beta",
                    visibility="organization",
                    share_url="http://testserver/shared/tok-beta",
                )
            )
            await s.commit()

        registry.attach("ext-1", "extension", "user_test")
        registry.note_task_event(
            "ext-1",
            "t-live",
            {"type": EVT_INSTANCE_STATE, "taskId": "t-live", "isRunning": True},
        )

        live_html = _get_as_user(client, "/app?group=none&live=1").text
        live_rows = live_html[live_html.index('id="task-results"') :]
        assert "Alpha live" in live_rows
        assert "Beta shared" not in live_rows
        assert "Gamma plain" not in live_rows

        shared_html = _get_as_user(client, "/app?group=none&shared=1").text
        shared_rows = shared_html[shared_html.index('id="task-results"') :]
        assert "Beta shared" in shared_rows
        assert "Alpha live" not in shared_rows
        assert "Gamma plain" not in shared_rows

        dur_html = _get_as_user(
            client, "/app?group=none&sort=duration&dir=desc"
        ).text
        dur_rows = dur_html[dur_html.index('id="task-results"') :]
        assert (
            dur_rows.index("Beta shared")
            < dur_rows.index("Alpha live")
            < dur_rows.index("Gamma plain")
        )
        # Dead User grouping removed from desktop UI
        assert 'group=user' not in dur_html
    finally:
        registry.reset()


async def test_days_uses_single_ranged_query(db_session, session_factory, monkeypatch):
    from zoneinfo import ZoneInfo

    now = datetime(2026, 12, 20, 12, 0, tzinfo=timezone.utc)
    async with session_factory() as s:
        await _seed_user(s)
        for i in range(4):
            s.add(
                Task(
                    id=f"d-{i}",
                    user_id="user_test",
                    title=f"Day {i}",
                    updated_at=now - timedelta(days=i),
                    run_cost=1.0 + i,
                    cost=1.0 + i,
                )
            )
        await s.commit()

    calls = 0
    real_execute = db_session.execute

    async def counting_execute(*args, **kwargs):
        nonlocal calls
        calls += 1
        return await real_execute(*args, **kwargs)

    monkeypatch.setattr(db_session, "execute", counting_execute)
    rows = [
        {"updated_at": now - timedelta(days=i)} for i in range(4)
    ]
    view = ListView.parse(group="none")
    days = await _days(db_session, view, view.conditions("user_test"), rows, ZoneInfo("UTC"))
    assert len(days) == 4
    assert calls == 1


async def test_web_share_endpoint_creates_link_and_respects_policy(
    client, session_factory, monkeypatch
):
    async with session_factory() as s:
        await _seed_user(s)
        s.add(Task(id="sh-1", user_id="user_test", title="Share me"))
        await s.commit()

    monkeypatch.setattr(settings, "enable_task_sharing", True)
    monkeypatch.setattr(settings, "allow_public_task_sharing", False)

    # Public share blocked by policy -> redirects with share_error=public_disabled
    denied = _post_as_user(
        client,
        "/app/tasks/sh-1/share",
        data={"visibility": "public"},
        follow_redirects=False,
    )
    assert denied.status_code == 303
    assert "share_error=public_disabled" in denied.headers["location"]

    # Org share allowed -> creates TaskShare
    ok = _post_as_user(
        client,
        "/app/tasks/sh-1/share",
        data={"visibility": "organization"},
        follow_redirects=False,
    )
    assert ok.status_code == 303
    assert ok.headers["location"] == "/app/tasks/sh-1"

    detail = _get_as_user(client, "/app/tasks/sh-1").text
    assert "Copy link" in detail
    assert "Stop sharing" in detail

    # Disabling sharing entirely blocks creating new shares
    monkeypatch.setattr(settings, "enable_task_sharing", False)
    off = _post_as_user(
        client,
        "/app/tasks/sh-1/share",
        data={"visibility": "organization"},
        follow_redirects=False,
    )
    assert off.status_code == 303
    assert "share_error=disabled" in off.headers["location"]


async def test_task_detail_shows_fallback_model_when_no_completions(
    client, session_factory
):
    now = datetime.now(timezone.utc)
    async with session_factory() as s:
        await _seed_user(s)
        s.add(Task(id="fail-1", user_id="user_test", title="Failed early"))
        await s.flush()
        await _add_message(
            s, "fail-1", {"ts": 1, "type": "say", "say": "text", "text": "hi"}
        )
        s.add(
            ErrorReport(
                id="er-1",
                user_id="user_test",
                task_id="fail-1",
                category="api_error",
                provider="anthropic",
                model_id="claude-fallback-model",
                mode="code",
                app_version="1.0.0",
                summary="boom",
                signature="sig-1",
                occurred_at=now,
                created_at=now,
                payload="{}",
            )
        )
        s.add(
            TaskShare(
                task_id="fail-1",
                share_token="tok-fail",
                visibility="public",
                share_url="http://testserver/shared/tok-fail",
            )
        )
        await _summarize(s, "fail-1")
        await s.commit()

    owner_html = _get_as_user(client, "/app/tasks/fail-1").text
    assert "claude-fallback-model" in owner_html
    assert "badge-model" in owner_html

    shared_html = client.get("/shared/tok-fail").text
    assert "claude-fallback-model" in shared_html


async def test_unified_phone_header_and_confirm_dialog_across_sections(
    client, session_factory
):
    async with session_factory() as s:
        await _seed_user(s)
        await s.commit()

    for path, expected_title in (
        ("/app", "Tasks"),
        ("/app/metrics", "Metrics"),
        ("/app/diagnostics", "Problems"),
        ("/app/dataset", "Dataset"),
        ("/app/settings", "Settings"),
    ):
        resp = _get_as_user(
            client, path, headers={"user-agent": PHONE_USER_AGENT}
        )
        assert resp.status_code == 200, path
        html = resp.text
        assert 'class="l-bar"' in html, path
        assert f'<span class="l-title">{expected_title}</span>' in html, path
        assert 'id="l-account"' in html, path
        assert 'aria-modal="true"' in html, path
        assert 'id="confirm-dialog"' in html, path
        assert "With problems" not in html, path


async def test_dataset_audit_includes_tabs_and_preserves_export_filters(
    client, session_factory
):
    async with session_factory() as s:
        await _seed_user(s)
        s.add(
            LlmExchange(
                id="ex-audit-1",
                user_id="user_test",
                task_id="t-audit-1",
                sequence=0,
                occurred_at=datetime.now(timezone.utc),
                status="completed",
                model_id="m1",
                provider="p1",
                workspace_path="/tmp/repo",
                payload="{}",
            )
        )
        await s.commit()

    html = _get_as_user(
        client, "/app/dataset/audit?period=30d&client=cli"
    ).text
    assert "Dataset sections" in html
    assert 'href="/app/dataset/export?period=30d&amp;client=cli"' in html
    assert "Back to export" in html
