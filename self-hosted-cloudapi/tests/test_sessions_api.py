"""Tests for the Bearer JSON cloud sessions API (/api/tasks) and unshare 404 contract."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

from src.auth.web_session import get_web_user_optional
from src.dependencies import get_current_user
from src.models.project import Project
from src.models.recall import SessionCard
from src.models.task import Task, TaskMessage, TaskShare
from src.realtime.hub import EVT_INSTANCE_STATE, registry
from tests.web_helpers import _override_current_user, _override_web_user, _seed_user


def _find_nulls(obj, path=""):
    """Return dotted paths of every JSON ``null`` found anywhere in ``obj``."""
    out = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if v is None:
                out.append(f"{path}.{k}")
            else:
                out.extend(_find_nulls(v, f"{path}.{k}"))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            if v is None:
                out.append(f"{path}[{i}]")
            else:
                out.extend(_find_nulls(v, f"{path}[{i}]"))
    return out


async def _seed_fixtures(db_session, session_factory):
    now = datetime.now(timezone.utc)
    await _seed_user(db_session, user_id="owner", email="owner@example.com")
    await _seed_user(db_session, user_id="other", email="other@example.com")

    async with session_factory() as s:
        s.add(
            Project(
                id="proj-a",
                tenant_id="owner",
                user_id="owner",
                key="repo:a",
                name="Alpha Repo",
                recall_scope="owner",
            )
        )
        s.add(
            Project(
                id="proj-b",
                tenant_id="other",
                user_id="other",
                key="repo:b",
                name="Beta Repo",
                recall_scope="owner",
            )
        )
        await s.flush()
        s.add_all(
            [
                Task(
                    id="t-root-1",
                    user_id="owner",
                    project_id="proj-a",
                    title="Fix 100% retry_bug in payment flow",
                    prompt_excerpt="Investigate payment retry",
                    workspace_path="/work/alpha",
                    client_kind="vscode",
                    models="claude-sonnet-4",
                    primary_model="claude-sonnet-4",
                    message_count=3,
                    tokens_in=1000,
                    tokens_out=250,
                    cost=0.12,
                    duration_ms=5000,
                    run_cost=0.18,
                    run_tokens=1500,
                    run_duration_ms=7000,
                    q_requests=2,
                    q_completed=True,
                    updated_at=now,
                    created_at=now - timedelta(hours=2),
                ),
                Task(
                    id="t-root-2",
                    user_id="owner",
                    project_id="proj-a",
                    title="Explore session card indexing",
                    prompt_excerpt="Check gin index",
                    workspace_path="/work/alpha",
                    client_kind="cli",
                    models="gpt-4o",
                    primary_model="gpt-4o",
                    message_count=1,
                    tokens_in=400,
                    tokens_out=100,
                    cost=0.03,
                    duration_ms=1000,
                    run_cost=0.03,
                    run_tokens=500,
                    run_duration_ms=1000,
                    q_requests=1,
                    q_completed=False,
                    updated_at=now - timedelta(hours=1),
                    created_at=now - timedelta(hours=3),
                ),
                Task(
                    id="t-sub-1",
                    user_id="owner",
                    project_id="proj-a",
                    parent_task_id="t-root-1",
                    title="Run unit tests",
                    client_kind="vscode",
                    message_count=1,
                    tokens_in=200,
                    tokens_out=50,
                    cost=0.06,
                    duration_ms=2000,
                    run_cost=0.06,
                    run_tokens=250,
                    run_duration_ms=2000,
                    q_requests=1,
                    q_completed=True,
                    updated_at=now - timedelta(minutes=30),
                    created_at=now - timedelta(hours=1, minutes=30),
                ),
                Task(
                    id="t-other",
                    user_id="other",
                    project_id="proj-b",
                    title="Secret foreign task",
                    client_kind="vscode",
                    models="claude-sonnet-4",
                    primary_model="claude-sonnet-4",
                    message_count=1,
                    q_completed=True,
                    updated_at=now,
                ),
            ]
        )
        await s.flush()
        s.add(
            TaskShare(
                task_id="t-root-1",
                visibility="organization",
                share_token="tok-root-1",
                share_url="http://testserver/shared/tok-root-1",
            )
        )
        s.add(
            TaskShare(
                task_id="t-other",
                visibility="organization",
                share_token="tok-other",
                share_url="http://testserver/shared/tok-other",
            )
        )
        s.add_all(
            [
                TaskMessage(
                    id="m-1",
                    task_id="t-root-1",
                    message_ts=1000,
                    message_data=json.dumps(
                        {
                            "ts": 1000,
                            "type": "say",
                            "say": "text",
                            "text": "Hello",
                            "images": None,
                        }
                    ),
                ),
                TaskMessage(
                    id="m-2",
                    task_id="t-root-1",
                    message_ts=2000,
                    message_data=json.dumps(
                        {"ts": 2000, "type": "say", "say": "text", "text": "Middle"}
                    ),
                ),
                TaskMessage(
                    id="m-3",
                    task_id="t-root-1",
                    message_ts=3000,
                    message_data=json.dumps(
                        {
                            "ts": 3000,
                            "type": "say",
                            "say": "completion_result",
                            "text": "Done",
                        }
                    ),
                ),
            ]
        )
        s.add(
            SessionCard(
                task_id="t-root-2",
                tenant_id="owner",
                project_id="proj-a",
                author_id="owner",
                title="Explore session card indexing",
                body="Discussed unique_needle_token inside session body",
                search_vector="unique needle token session body",
                last_ts=5000,
                completed=False,
                is_subtask=False,
                built_at=now,
            )
        )
        s.add(
            SessionCard(
                task_id="t-other",
                tenant_id="other",
                project_id="proj-b",
                author_id="other",
                title="Secret foreign task",
                body="unique_needle_token inside foreign session",
                search_vector="unique needle token foreign",
                last_ts=5000,
                completed=True,
                is_subtask=False,
                built_at=now,
            )
        )
        await s.commit()


async def test_list_filters_search_and_no_nulls(client, db_session, session_factory):
    await _seed_fixtures(db_session, session_factory)
    from src.main import app

    _override_current_user(app, user_id="owner")
    try:
        resp = client.get("/api/tasks")
        assert resp.status_code == 200
        body = resp.json()
        assert _find_nulls(body) == []
        # Default list shows only owner's root tasks (excludes subtask and foreign task).
        assert [t["id"] for t in body["tasks"]] == ["t-root-1", "t-root-2"]
        assert body["total"] == 2
        assert body["hasMore"] is False
        assert body["tasks"][0]["isShared"] is True
        assert body["tasks"][0]["shareUrl"] == "http://testserver/shared/tok-root-1"
        assert body["tasks"][0]["projectName"] == "Alpha Repo"

        # Filter by completed, client_kind, model, project_id.
        assert [
            t["id"] for t in client.get("/api/tasks?completed=true").json()["tasks"]
        ] == ["t-root-1"]
        assert [
            t["id"] for t in client.get("/api/tasks?client_kind=cli").json()["tasks"]
        ] == ["t-root-2"]
        assert [
            t["id"] for t in client.get("/api/tasks?model=gpt-4o").json()["tasks"]
        ] == ["t-root-2"]
        assert len(client.get("/api/tasks?project_id=proj-a").json()["tasks"]) == 2
        assert client.get("/api/tasks?project_id=proj-b").json()["tasks"] == []

        # Search hits session_cards body for owner only (never foreign card).
        card_hits = client.get("/api/tasks?q=unique_needle_token").json()["tasks"]
        assert [t["id"] for t in card_hits] == ["t-root-2"]

        # LIKE wildcard characters are escaped literally: "%" does not match every task.
        pct_hits = client.get("/api/tasks?q=100%25").json()["tasks"]
        assert [t["id"] for t in pct_hits] == ["t-root-1"]
        underscore_hits = client.get("/api/tasks?q=retry_bug").json()["tasks"]
        assert [t["id"] for t in underscore_hits] == ["t-root-1"]
        assert client.get("/api/tasks?q=%25").json()["tasks"] == [
            t for t in body["tasks"] if t["id"] == "t-root-1"
        ]
        assert client.get("/api/tasks?q=_").json()["tasks"] == body["tasks"]
        assert client.get("/api/tasks?q=x_y").json()["tasks"] == []
    finally:
        app.dependency_overrides.pop(get_current_user, None)


async def test_pagination_bounds_are_clamped(client, db_session, session_factory):
    await _seed_fixtures(db_session, session_factory)
    from src.main import app

    _override_current_user(app, user_id="owner")
    try:
        high = client.get("/api/tasks?limit=9999&offset=-10")
        assert high.status_code == 200
        assert high.json()["limit"] == 100
        assert high.json()["offset"] == 0

        low = client.get("/api/tasks?limit=0")
        assert low.status_code == 200
        assert low.json()["limit"] == 1
        assert len(low.json()["tasks"]) == 1
        assert low.json()["hasMore"] is True

        msg_resp = client.get(
            "/api/tasks/t-root-1/messages?limit=9999&offset=-5&order=desc"
        )
        assert msg_resp.status_code == 200
        msg_body = msg_resp.json()
        assert _find_nulls(msg_body) == []
        assert msg_body["limit"] == 200
        assert msg_body["offset"] == 0
        assert [m["messageTs"] for m in msg_body["messages"]] == [3000, 2000, 1000]
    finally:
        app.dependency_overrides.pop(get_current_user, None)


async def test_detail_subtasks_messages_and_cross_user_404(
    client, db_session, session_factory
):
    await _seed_fixtures(db_session, session_factory)
    from src.main import app

    _override_current_user(app, user_id="owner")
    try:
        detail = client.get("/api/tasks/t-root-1")
        assert detail.status_code == 200
        d = detail.json()
        assert _find_nulls(d) == []
        assert d["quality"]["completed"] is True
        assert d["share"]["visibility"] == "organization"
        assert d["subtaskCount"] == 1
        assert d["isLive"] is False

        subs = client.get("/api/tasks/t-root-1/subtasks")
        assert subs.status_code == 200
        s_body = subs.json()
        assert _find_nulls(s_body) == []
        assert s_body["total"] == 1
        assert s_body["subtasks"][0]["id"] == "t-sub-1"

        msgs = client.get("/api/tasks/t-root-1/messages?limit=2&offset=0&order=asc")
        assert msgs.status_code == 200
        m_body = msgs.json()
        assert _find_nulls(m_body) == []
        assert [m["messageTs"] for m in m_body["messages"]] == [1000, 2000]
        assert m_body["hasMore"] is True
        # Embedded null inside message_data JSON was stripped too.
        assert "images" not in m_body["messages"][0]["data"]

        # Cross-user and unknown IDs return uniform 404 on every endpoint.
        for tid in ("t-other", "does-not-exist"):
            assert client.get(f"/api/tasks/{tid}").status_code == 404
            assert client.get(f"/api/tasks/{tid}/subtasks").status_code == 404
            assert client.get(f"/api/tasks/{tid}/messages").status_code == 404
            assert client.delete(f"/api/tasks/{tid}").status_code == 404
            assert client.delete(f"/api/extension/share/{tid}").status_code == 404
    finally:
        app.dependency_overrides.pop(get_current_user, None)


async def test_delete_live_task_guard_and_owner_delete_unshare(
    client, db_session, session_factory
):
    await _seed_fixtures(db_session, session_factory)
    from src.main import app

    registry.attach("ext-live", "extension", "owner")
    registry.note_task_event(
        "ext-live",
        "t-sub-1",
        {"type": EVT_INSTANCE_STATE, "isRunning": True},
    )
    _override_current_user(app, user_id="owner")
    try:
        # Subtask itself is live -> 409.
        assert client.delete("/api/tasks/t-sub-1").status_code == 409
        # Parent with include_subtasks=true when descendant is live -> 409.
        assert (
            client.delete("/api/tasks/t-root-1?include_subtasks=true").status_code
            == 409
        )

        # Once subtask is no longer live, unshare and delete succeed without nulls.
        registry.forget_tasks(["t-sub-1"])

        unshare_resp = client.delete("/api/extension/share/t-root-1")
        assert unshare_resp.status_code == 200
        assert _find_nulls(unshare_resp.json()) == []
        assert unshare_resp.json() == {"success": True, "revoked": True}
        # Repeat unshare returns 404.
        assert client.delete("/api/extension/share/t-root-1").status_code == 404

        del_resp = client.delete("/api/tasks/t-root-1?include_subtasks=true")
        assert del_resp.status_code == 200
        assert _find_nulls(del_resp.json()) == []
        assert del_resp.json() == {"success": True, "deleted": 2}
        assert client.get("/api/tasks/t-root-1").status_code == 404
    finally:
        registry.detach("ext-live")
        app.dependency_overrides.pop(get_current_user, None)


async def test_web_app_search_uses_session_cards_safely(
    client, db_session, session_factory
):
    await _seed_fixtures(db_session, session_factory)
    from src.main import app

    _override_web_user(app, user_id="owner", email="owner@example.com")
    try:
        resp = client.get("/app?q=unique_needle_token&group=none")
        assert resp.status_code == 200
        assert "Explore session card indexing" in resp.text
        assert "Fix 100% retry_bug" not in resp.text
        assert "Secret foreign task" not in resp.text
    finally:
        app.dependency_overrides.pop(get_web_user_optional, None)


def test_strip_none_preserves_array_nulls_and_handles_deep_nesting():
    from src.routers.sessions import _strip_none

    payload = {"a": None, "arr": [1, None, {"x": None, "y": 2}], "keep": "ok"}
    assert _strip_none(payload) == {"arr": [1, None, {"y": 2}], "keep": "ok"}

    # Depth well beyond Python's default recursion limit must not raise RecursionError.
    nested: dict = {"leaf": None, "v": 1}
    for _ in range(1500):
        nested = {"child": nested, "drop": None}
    stripped = _strip_none(nested)
    assert isinstance(stripped, dict)
    assert "drop" not in stripped
    assert "child" in stripped
