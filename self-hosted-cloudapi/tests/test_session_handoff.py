"""Tests for Feature F2: GET /api/tasks/{task_id}/handoff."""

from __future__ import annotations

import json
from datetime import datetime, timezone

from src.dependencies import get_current_user
from src.models.organization import Membership, Organization
from src.models.settings import OrganizationSettings
from src.models.task import Task, TaskMessage
from src.models.user import User
from src.routers.session_handoff import MAX_HANDOFF_MESSAGE_CHARS
from src.services.task_access import VISIBILITY_ALL, VISIBILITY_LIST_ONLY


def _assert_no_json_nulls(value, path="$"):
    """Ensure Bearer JSON payload contains zero JSON ``null`` values."""
    assert value is not None, f"Unexpected JSON null at {path}"
    if isinstance(value, dict):
        for k, v in value.items():
            _assert_no_json_nulls(v, f"{path}.{k}")
    elif isinstance(value, list):
        for i, item in enumerate(value):
            _assert_no_json_nulls(item, f"{path}[{i}]")


def _as_user(client, user_id: str, org_id: str | None = None):
    client.app.dependency_overrides[get_current_user] = lambda: {
        "user_id": user_id,
        "org_id": org_id,
        "token_type": "auth",
    }


async def _seed_handoff_fixtures(db_session, *, visibility: str = VISIBILITY_ALL):
    now = datetime(2027, 1, 2, 12, 0, 0, tzinfo=timezone.utc)
    owner = User(id="u_owner", authentik_id="ak_owner", email="owner@example.com")
    teammate = User(id="u_mate", authentik_id="ak_mate", email="mate@example.com")
    outsider = User(id="u_out", authentik_id="ak_out", email="out@example.com")
    org = Organization(id="org_1", name="Acme", slug="acme")
    db_session.add_all([owner, teammate, outsider, org])
    await db_session.flush()

    db_session.add_all(
        [
            Membership(
                id="m_owner",
                organization_id="org_1",
                user_id="u_owner",
                role="org:admin",
            ),
            Membership(
                id="m_mate",
                organization_id="org_1",
                user_id="u_mate",
                role="org:member",
            ),
            OrganizationSettings(
                id="os_1",
                organization_id="org_1",
                allow_members_view_all_tasks=True,
                workspace_task_visibility=visibility,
            ),
        ]
    )
    await db_session.flush()

    secret_token = "sk-ant-api03-SUPERSECRETKEY1234567890ABCDEF"
    bearer_secret = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sigvalue123456"
    task = Task(
        id="task_h1",
        user_id="u_owner",
        organization_id="org_1",
        title=f"Fix OAuth refresh with {secret_token}",
        prompt_excerpt="Fix token refresh edge case",
        workspace_path=f"/home/owner/repo/{secret_token}",
        git_branch="feat/oauth-handoff",
        git_commit="abc123def456",
        tags=json.dumps(["auth", "private-tag", secret_token]),
        note=f"Owner private note with Bearer {bearer_secret}",
        q_completed=False,
        message_count=4,
        created_at=now,
        updated_at=now,
    )
    db_session.add(task)
    await db_session.flush()

    msgs = [
        {
            "ts": 1000,
            "type": "say",
            "say": "text",
            "text": f"<task>Investigate token leak {secret_token}</task><environment_details>ignore me</environment_details>",
        },
        {
            "ts": 2000,
            "type": "say",
            "say": "tool",
            "text": json.dumps({"tool": "read_file", "path": "src/auth.ts"}),
        },
        {
            "ts": 3000,
            "type": "say",
            "say": "user_feedback",
            "text": "Also double check refresh rotation.",
        },
        {
            "ts": 4000,
            "type": "say",
            "say": "text",
            "text": "Updated src/auth.ts and kept unit tests green.",
        },
    ]
    for idx, payload in enumerate(msgs):
        db_session.add(
            TaskMessage(
                id=f"tm_{idx}",
                task_id="task_h1",
                message_ts=payload["ts"],
                message_data=json.dumps(payload),
                is_partial=False,
            )
        )
    await db_session.commit()
    return secret_token, bearer_secret


def _flatten_routes(routes, prefix=""):
    try:  # FastAPI 0.141+ keeps included routers as lazy _IncludedRouter entries.
        from fastapi.routing import _IncludedRouter
    except ImportError:  # pragma: no cover
        _IncludedRouter = ()

    for route in routes:
        if _IncludedRouter and isinstance(route, _IncludedRouter):
            yield from _flatten_routes(
                route.original_router.routes, prefix + route.include_context.prefix
            )
        else:
            yield prefix + getattr(route, "path", ""), route


def test_handoff_route_uses_exclude_none(client):
    matches = [
        route
        for path, route in _flatten_routes(client.app.router.routes)
        if path == "/api/tasks/{task_id}/handoff"
    ]
    assert len(matches) == 1
    assert matches[0].response_model_exclude_none is True


async def test_owner_receives_full_redacted_handoff_with_tags_and_note(
    client, db_session
):
    secret_token, bearer_secret = await _seed_handoff_fixtures(db_session)
    _as_user(client, "u_owner", "org_1")

    res = client.get("/api/tasks/task_h1/handoff")
    assert res.status_code == 200
    body = res.json()
    _assert_no_json_nulls(body)

    assert body["taskId"] == "task_h1"
    assert body["status"] == "open"
    assert body["gitBranch"] == "feat/oauth-handoff"
    assert body["gitCommit"] == "abc123def456"
    assert body["truncated"] is False
    assert "messages" not in body
    assert "tags" in body and "auth" in body["tags"] and "private-tag" in body["tags"]
    assert "note" in body and "Owner private note" in body["note"]

    # Secrets must be redacted everywhere.
    serialized = json.dumps(body)
    assert secret_token not in serialized
    assert bearer_secret not in serialized
    assert "[REDACTED_SECRET]" in body["title"]
    assert "[REDACTED_SECRET]" in body["workspacePath"]
    assert "[REDACTED_SECRET]" in body["note"]
    assert "[REDACTED_SECRET]" in body["handoffMarkdown"]
    assert "---\nid:" in body["handoffMarkdown"]
    assert "sourceSessionId: task_h1" in body["handoffMarkdown"]


async def test_team_read_member_does_not_receive_owner_private_tags_or_note(
    client, db_session
):
    await _seed_handoff_fixtures(db_session, visibility=VISIBILITY_ALL)
    _as_user(client, "u_mate", "org_1")

    res = client.get("/api/tasks/task_h1/handoff?include_messages=true")
    assert res.status_code == 200
    body = res.json()
    _assert_no_json_nulls(body)

    assert "tags" not in body
    assert "note" not in body
    assert "Owner private note" not in body["handoffMarkdown"]
    assert "private-tag" not in body["handoffMarkdown"]
    assert body["gitBranch"] == "feat/oauth-handoff"
    assert len(body["messages"]) == 3


async def test_list_only_member_and_non_member_receive_uniform_404(client, db_session):
    await _seed_handoff_fixtures(db_session, visibility=VISIBILITY_LIST_ONLY)

    # Team member under list-only MUST get uniform 404.
    _as_user(client, "u_mate", "org_1")
    res_list_only = client.get("/api/tasks/task_h1/handoff?include_messages=true")
    assert res_list_only.status_code == 404

    # Foreign / non-member user MUST get identical 404.
    _as_user(client, "u_out", "org_1")
    res_outsider = client.get("/api/tasks/task_h1/handoff")
    assert res_outsider.status_code == 404
    assert res_outsider.json() == res_list_only.json()

    # Unknown task ID gets identical 404.
    _as_user(client, "u_owner", "org_1")
    res_missing = client.get("/api/tasks/does-not-exist/handoff")
    assert res_missing.status_code == 404
    assert res_missing.json() == res_list_only.json()


async def test_include_messages_is_bounded_and_redacts_before_truncation(
    client, db_session
):
    now = datetime(2027, 1, 2, 12, 0, 0, tzinfo=timezone.utc)
    owner = User(id="u_red", authentik_id="ak_red", email="red@example.com")
    db_session.add(owner)
    await db_session.flush()

    secret_at_edge = "sk-ant-api03-EDGESECRETVALUE9876543210ZYXWVU"
    task = Task(
        id="task_edge",
        user_id="u_red",
        title="Edge truncation redaction",
        q_completed=True,
        created_at=now,
        updated_at=now,
    )
    db_session.add(task)
    await db_session.flush()

    # Place secret straddling the MAX_HANDOFF_MESSAGE_CHARS boundary.
    prefix = "a" * (MAX_HANDOFF_MESSAGE_CHARS - 8)
    edge_text = f"{prefix}{secret_at_edge} trailing"
    messages = [
        {"ts": 100, "type": "say", "say": "text", "text": edge_text},
    ]
    for i in range(1, 10):
        messages.append(
            {
                "ts": 100 + i * 10,
                "type": "say",
                "say": "text" if i % 2 == 0 else "completion_result",
                "text": f"message {i}",
            }
        )
    for idx, msg in enumerate(messages):
        db_session.add(
            TaskMessage(
                id=f"tm_edge_{idx}",
                task_id="task_edge",
                message_ts=msg["ts"],
                message_data=json.dumps(msg),
                is_partial=False,
            )
        )
    await db_session.commit()

    _as_user(client, "u_red")
    res = client.get(
        "/api/tasks/task_edge/handoff?include_messages=true&message_limit=3"
    )
    assert res.status_code == 200
    body = res.json()
    _assert_no_json_nulls(body)

    assert body["status"] == "done"
    assert body["truncated"] is True
    assert len(body["messages"]) == 3
    assert body["messages"][0]["role"] == "user"
    assert "sk-ant-api03-" not in body["messages"][0]["text"]
    assert secret_at_edge not in json.dumps(body)
    # Initial goal + 2 most recent messages preserved.
    assert body["messages"][1]["text"] == "message 8"
    assert body["messages"][2]["text"] == "message 9"
    # Maximum length respected.
    assert len(body["messages"][0]["text"]) <= MAX_HANDOFF_MESSAGE_CHARS
    # Message without numeric ts omits ts rather than returning null.
    assert body["messages"][0]["ts"] == 100
