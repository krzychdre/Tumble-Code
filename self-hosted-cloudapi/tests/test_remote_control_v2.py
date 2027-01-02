"""Tests for Feature F5: Cloud Remote Control v2 (rich start & live subtask tree).

Uses ``client.app.dependency_overrides`` (never module-level ``from src.main import app``)
so tests survive ``src.main`` reloads in other test modules.
"""

from __future__ import annotations

import base64
from html.parser import HTMLParser
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from src.auth.web_session import get_web_user_optional
from src.models.relation import TaskRelation
from src.models.task import Task
from src.models.user import Session, User
from src.realtime import sio as sio_module
from src.realtime.hub import registry
from src.realtime.sio import (
    EVT_INSTANCE_STATE,
    EVT_MESSAGE,
    EVT_SUBTASK_TREE,
    TASK_RELAYED_COMMAND,
    TASK_RELAYED_EVENT,
)
from src.services.projects import resolve_project
from tests.web_helpers import _override_web_user

OWNER = "rc_owner"
OTHER = "rc_other"
PROJECT_DIR = "/home/rc/proj"

# Valid minimal magic-byte payloads for each allowed image MIME type.
VALID_PNG_BYTES = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15c4\x00\x00\x00\nIDATx\x9cc\x00\x01\x00\x00"
    b"\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)
VALID_JPEG_BYTES = (
    b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"
)
VALID_GIF_BYTES = b"GIF89a\x01\x00\x01\x00\x00\x00\x00;"
VALID_WEBP_BYTES = b"RIFF\x0c\x00\x00\x00WEBPVP8 \x00\x00\x00\x00"


def _data_url(mime: str, raw: bytes) -> str:
    return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"


PNG_URL = _data_url("image/png", VALID_PNG_BYTES)
JPEG_URL = _data_url("image/jpeg", VALID_JPEG_BYTES)
GIF_URL = _data_url("image/gif", VALID_GIF_BYTES)
WEBP_URL = _data_url("image/webp", VALID_WEBP_BYTES)


@pytest.fixture(autouse=True)
def _clean_bridge():
    registry.reset()
    sio_module._command_limiter.storage.reset()
    yield
    registry.reset()
    sio_module._command_limiter.storage.reset()


@pytest.fixture
def emit_spy(monkeypatch):
    emit = AsyncMock()
    enter = AsyncMock()
    leave = AsyncMock()
    disconnect = AsyncMock()
    monkeypatch.setattr(sio_module.sio, "emit", emit)
    monkeypatch.setattr(sio_module.sio, "enter_room", enter)
    monkeypatch.setattr(sio_module.sio, "leave_room", leave)
    monkeypatch.setattr(sio_module.sio, "disconnect", disconnect)
    return emit


@pytest.fixture
async def rc_env(db_session, session_factory, monkeypatch):
    monkeypatch.setattr(sio_module, "async_session_factory", session_factory)
    for uid in (OWNER, OTHER):
        db_session.add(
            User(
                id=uid,
                authentik_id=f"ak_{uid}",
                email=f"{uid}@example.com",
                first_name=uid,
                last_name="Test",
            )
        )
    await db_session.flush()
    db_session.add(Session(id="sess_owner", user_id=OWNER, is_active=True))
    db_session.add(Session(id="sess_other", user_id=OTHER, is_active=True))
    db_session.add(Session(id="sess_revoked", user_id=OWNER, is_active=False))
    db_session.add(Task(id="t_owner", user_id=OWNER, workspace_path=PROJECT_DIR))
    db_session.add(Task(id="t_other", user_id=OTHER, workspace_path="/home/other/proj"))
    await db_session.commit()

    project = await resolve_project(db_session, OWNER, None, PROJECT_DIR, "")
    await db_session.commit()
    project_id = project.id

    registry.attach("ext_owner_vs", "extension", OWNER)
    registry.register_extension(
        "ext_owner_vs", OWNER, {"workspacePath": PROJECT_DIR, "clientKind": "vscode"}
    )
    registry.attach("ext_owner_cli", "extension", OWNER)
    registry.register_extension(
        "ext_owner_cli", OWNER, {"workspacePath": PROJECT_DIR, "clientKind": "cli"}
    )
    registry.attach("ext_other_vs", "extension", OTHER)
    registry.register_extension(
        "ext_other_vs",
        OTHER,
        {"workspacePath": "/home/other/proj", "clientKind": "vscode"},
    )
    registry.attach("br_owner", "browser", OWNER, session_id="sess_owner")
    registry.attach("br_other", "browser", OTHER, session_id="sess_other")
    registry.attach("br_revoked", "browser", OWNER, session_id="sess_revoked")

    return {"project_id": project_id, "session_factory": session_factory}


def _window_id_of(user_id: str, sid: str) -> str:
    return dict(registry.windows(user_id))[sid]["windowId"]


def _post_session(client, **data):
    return client.post("/app/sessions", data=data, follow_redirects=False)


# --- cross-user & revoked-session isolation ----------------------------------


async def test_cross_user_join_command_and_target_window_refused(rc_env, emit_spy):
    other_win = _window_id_of(OTHER, "ext_other_vs")

    assert await sio_module.on_task_join("br_owner", {"taskId": "t_other"}) == {
        "success": False,
        "error": "forbidden",
    }
    assert await sio_module.on_task_command(
        "br_owner", {"type": "stop_task", "taskId": "t_other"}
    ) == {"success": False, "error": "forbidden"}
    assert await sio_module.on_task_command(
        "br_owner",
        {
            "type": "start_task",
            "taskId": "t_new_attack",
            "payload": {"text": "pwn", "targetWindow": other_win},
        },
    ) == {"success": False, "error": "forbidden"}
    assert await sio_module.on_task_command(
        "br_owner",
        {
            "type": "start_task",
            "taskId": "t_other",
            "payload": {"text": "hijack existing"},
        },
    ) == {"success": False, "error": "forbidden"}
    # Same user must not reuse an existing task id on start_task either.
    assert await sio_module.on_task_command(
        "br_owner",
        {
            "type": "start_task",
            "taskId": "t_owner",
            "payload": {"text": "reuse existing own"},
        },
    ) == {"success": False, "error": "forbidden"}
    emit_spy.assert_not_awaited()


async def test_revoked_browser_session_rejected_on_join_command_and_start(
    rc_env, emit_spy
):
    assert await sio_module.on_task_join("br_revoked", {"taskId": "t_owner"}) == {
        "success": False,
        "error": "unauthenticated",
    }
    # Re-attach because dead session disconnects the socket.
    registry.attach("br_revoked", "browser", OWNER, session_id="sess_revoked")
    assert await sio_module.on_task_command(
        "br_revoked", {"type": "stop_task", "taskId": "t_owner"}
    ) == {"success": False, "error": "unauthenticated"}

    registry.attach("br_revoked", "browser", OWNER, session_id="sess_revoked")
    assert await sio_module.on_task_command(
        "br_revoked",
        {
            "type": "start_task",
            "taskId": "t_new_revoked",
            "payload": {"text": "should fail"},
        },
    ) == {"success": False, "error": "unauthenticated"}
    emit_spy.assert_not_awaited()


# --- start_task validation & targeting ---------------------------------------


async def test_start_task_via_socket_validates_and_targets_cli_window(rc_env, emit_spy):
    cmd = {
        "type": "start_task",
        "taskId": "t_new_cli",
        "payload": {
            "text": "run audit",
            "mode": "code",
            "profileName": "Work Profile",
            "images": [PNG_URL, JPEG_URL, GIF_URL, WEBP_URL],
            "targetClient": "cli",
        },
        "timestamp": 12345,
    }
    res = await sio_module.on_task_command("br_owner", cmd)
    assert res == {"success": True}
    emit_spy.assert_awaited_once_with(
        TASK_RELAYED_COMMAND,
        cmd,
        to="ext_owner_cli",
    )


@pytest.mark.parametrize(
    "payload, expected_error",
    [
        ({"text": "go", "mode": "Uppercase"}, "bad_mode"),
        ({"text": "go", "mode": "bad mode"}, "bad_mode"),
        ({"text": "go", "mode": "a" * 65}, "bad_mode"),
        ({"text": "go", "profileName": "bad\x00name"}, "bad_profile"),
        ({"text": "go", "profileName": "p" * 129}, "bad_profile"),
        ({"text": "go", "targetClient": "web"}, "bad_target"),
        (
            {"text": "go", "images": [_data_url("image/svg+xml", b"<svg></svg>")]},
            "bad_image",
        ),
        (
            {"text": "go", "images": [_data_url("text/html", b"<b>hi</b>")]},
            "bad_image",
        ),
        # Declared PNG MIME with HTML payload fails magic-byte check.
        (
            {"text": "go", "images": [_data_url("image/png", b"<html>nope</html>")]},
            "bad_image",
        ),
        (
            {"text": "go", "images": [PNG_URL] * 5},
            "too_many_images",
        ),
        (
            {
                "text": "go",
                "images": [f"data:image/png;base64,{'A' * (2 * 1024 * 1024 + 4)}"],
            },
            "image_too_large",
        ),
        (
            {
                "text": "go",
                "images": [
                    f"data:image/png;base64,{base64.b64encode(VALID_PNG_BYTES + b'0' * (1_500_000 - len(VALID_PNG_BYTES))).decode('ascii')}"
                ]
                * 4,
            },
            "image_too_large",
        ),
    ],
)
async def test_start_task_rejects_invalid_payloads(
    rc_env, emit_spy, payload, expected_error
):
    res = await sio_module.on_task_command(
        "br_owner",
        {"type": "start_task", "taskId": "t_bad", "payload": payload},
    )
    assert res == {"success": False, "error": expected_error}
    emit_spy.assert_not_awaited()


async def test_rate_limit_applies_to_start_task_and_commands(rc_env, emit_spy):
    for i in range(sio_module.USER_COMMANDS_PER_MINUTE):
        res = await sio_module.on_task_command(
            "br_owner",
            {
                "type": "start_task",
                "taskId": f"t_rl_{i}",
                "payload": {"text": "ping"},
            },
        )
        assert res == {"success": True}

    blocked = await sio_module.on_task_command(
        "br_owner",
        {"type": "start_task", "taskId": "t_rl_over", "payload": {"text": "ping"}},
    )
    assert blocked == {"success": False, "error": "rate limited"}


# --- POST /app/sessions ------------------------------------------------------


async def test_post_sessions_forwards_options_and_uploads_to_targeted_client(
    rc_env, client, monkeypatch
):
    sent = []

    async def answer(event, data=None, to=None, room=None, **kwargs):
        sent.append((event, data, to))
        if data.get("type") == "start_task":
            await sio_module.on_task_event(
                to,
                {
                    "type": EVT_MESSAGE,
                    "taskId": data["taskId"],
                    "message": {"ts": 1, "type": "say", "say": "text", "text": "ok"},
                    "workspacePath": PROJECT_DIR,
                },
            )

    monkeypatch.setattr(sio_module.sio, "emit", answer)
    _override_web_user(client.app, OWNER, email=f"{OWNER}@example.com")
    try:
        resp = client.post(
            "/app/sessions",
            data={
                "project": rc_env["project_id"],
                "text": "fix layout",
                "mode": "architect",
                "profile_name": "Default",
                "target_client": "cli",
            },
            files=[("image_files", ("shot.png", VALID_PNG_BYTES, "image/png"))],
            follow_redirects=False,
        )
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)

    starts = [(d, to) for _, d, to in sent if d.get("type") == "start_task"]
    assert len(starts) == 1
    cmd, target_sid = starts[0]
    assert target_sid == "ext_owner_cli"
    assert cmd["payload"]["mode"] == "architect"
    assert cmd["payload"]["profileName"] == "Default"
    assert cmd["payload"]["targetClient"] == "cli"
    assert cmd["payload"]["images"] == [PNG_URL]
    assert resp.status_code == 303
    assert resp.headers["location"] == f"/app/tasks/{cmd['taskId']}"


@pytest.mark.parametrize(
    "data, expected_code",
    [
        ({"text": "go", "mode": "BAD MODE"}, "bad_mode"),
        ({"text": "go", "profile_name": "ok\nctrl"}, "bad_profile"),
        ({"text": "go", "target_client": "invalid"}, "bad_target"),
        ({"text": "go", "target_window": "not-a-hex-id!"}, "bad_target"),
        (
            {"text": "go", "images": [_data_url("image/svg+xml", b"<svg/>")]},
            "bad_image",
        ),
    ],
)
async def test_post_sessions_rejects_bad_inputs(
    rc_env, client, emit_spy, data, expected_code
):
    _override_web_user(client.app, OWNER, email=f"{OWNER}@example.com")
    try:
        resp = _post_session(client, project=rc_env["project_id"], **data)
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)

    assert resp.status_code == 303
    assert resp.headers["location"] == (
        f"/app/projects/{rc_env['project_id']}?error={expected_code}"
    )
    emit_spy.assert_not_awaited()


async def test_post_sessions_refuses_foreign_target_window(rc_env, client, emit_spy):
    other_win = _window_id_of(OTHER, "ext_other_vs")
    _override_web_user(client.app, OWNER, email=f"{OWNER}@example.com")
    try:
        resp = _post_session(
            client,
            project=rc_env["project_id"],
            text="attempt",
            target_window=other_win,
        )
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)

    assert resp.status_code == 303
    assert resp.headers["location"] == (
        f"/app/projects/{rc_env['project_id']}?error=no_window"
    )
    emit_spy.assert_not_awaited()


async def test_post_sessions_rejects_oversized_content_length_before_parsing(
    rc_env, client, emit_spy, monkeypatch
):
    from starlette.requests import Request

    form_called = False
    original_form = Request.form

    async def fail_if_called(self, *args, **kwargs):
        nonlocal form_called
        form_called = True
        return await original_form(self, *args, **kwargs)

    monkeypatch.setattr(Request, "form", fail_if_called)
    _override_web_user(client.app, OWNER, email=f"{OWNER}@example.com")
    try:
        resp = client.post(
            "/app/sessions",
            content=b"x",
            headers={
                "content-type": "application/x-www-form-urlencoded",
                "content-length": str(10 * 1024 * 1024 + 1),
            },
            follow_redirects=False,
        )
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)

    assert resp.status_code == 413
    assert form_called is False
    emit_spy.assert_not_awaited()


# --- live subtask tree updates -----------------------------------------------


async def test_live_subtask_tree_emitted_only_to_owner_room(
    rc_env, db_session, emit_spy, monkeypatch
):
    monkeypatch.setattr(
        sio_module,
        "_room_has_subscribers",
        lambda room: room == "task:t_owner",
    )
    db_session.add(
        TaskRelation(child_task_id="t_child", parent_task_id="t_owner", user_id=OWNER)
    )
    # Cross-user relation must never leak into OTHER's room.
    db_session.add(
        TaskRelation(
            child_task_id="t_child_cross", parent_task_id="t_other", user_id=OWNER
        )
    )
    await db_session.commit()

    await sio_module.on_task_event(
        "ext_owner_vs",
        {
            "type": EVT_MESSAGE,
            "taskId": "t_child_cross",
            "message": {
                "ts": 99,
                "type": "say",
                "say": "text",
                "text": "Cross-user attempt",
            },
            "workspacePath": PROJECT_DIR,
        },
    )
    assert all(
        call.kwargs.get("room") != "task:t_other" for call in emit_spy.await_args_list
    )
    emit_spy.reset_mock()

    await sio_module.on_task_event(
        "ext_owner_vs",
        {
            "type": EVT_MESSAGE,
            "taskId": "t_child",
            "message": {
                "ts": 100,
                "type": "say",
                "say": "text",
                "text": "Subtask started",
            },
            "workspacePath": PROJECT_DIR,
        },
    )

    tree_emits = [
        call
        for call in emit_spy.await_args_list
        if call.args
        and call.args[0] == TASK_RELAYED_EVENT
        and isinstance(call.args[1], dict)
        and call.args[1].get("type") == EVT_SUBTASK_TREE
    ]
    assert len(tree_emits) >= 1
    assert all(call.kwargs.get("room") == "task:t_owner" for call in tree_emits)
    payload = tree_emits[-1].args[1]
    assert payload["taskId"] == "t_owner"
    assert payload["subtaskCount"] == 1
    assert payload["subtasks"][0]["id"] == "t_child"

    # When the child reports a running instanceState, the parent room gets updated.
    emit_spy.reset_mock()
    await sio_module.on_task_event(
        "ext_owner_vs",
        {
            "type": EVT_INSTANCE_STATE,
            "taskId": "t_child",
            "isRunning": True,
        },
    )
    state_tree_emits = [
        call
        for call in emit_spy.await_args_list
        if call.args
        and call.args[0] == TASK_RELAYED_EVENT
        and isinstance(call.args[1], dict)
        and call.args[1].get("type") == EVT_SUBTASK_TREE
    ]
    assert len(state_tree_emits) == 1
    assert state_tree_emits[0].kwargs.get("room") == "task:t_owner"
    assert state_tree_emits[0].args[1]["subtasks"][0]["liveState"] == "running"


# --- CSP & DOM safety --------------------------------------------------------


class _ScriptAndHandlerParser(HTMLParser):
    """Collect ``<script>`` tags/bodies and non-script inline event handlers."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self.scripts: list[tuple[dict[str, str | None], str]] = []
        self.inline_handlers: list[tuple[str, str]] = []
        self._current_attrs: dict[str, str | None] | None = None
        self._current_body: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() == "script":
            self._current_attrs = {k.lower(): v for k, v in attrs}
            self._current_body = []
            return
        for name, _value in attrs:
            if name.lower().startswith("on"):
                self.inline_handlers.append((tag, name))

    def handle_data(self, data: str) -> None:
        if self._current_attrs is not None:
            self._current_body.append(data)

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "script" and self._current_attrs is not None:
            self.scripts.append((self._current_attrs, "".join(self._current_body)))
            self._current_attrs = None
            self._current_body = []


async def test_remote_control_v2_pages_keep_strict_csp_and_safe_dom(
    rc_env, client, monkeypatch
):
    from config.settings import settings as app_settings

    monkeypatch.setattr(app_settings, "bridge_enabled", True)
    _override_web_user(client.app, OWNER, email=f"{OWNER}@example.com")
    try:
        for path in (
            "/app",
            "/app/tasks/t_owner",
            f"/app/projects/{rc_env['project_id']}",
        ):
            resp = client.get(path)
            assert resp.status_code == 200, path
            csp = resp.headers.get("content-security-policy", "")
            assert "script-src 'self'" in csp, path
            parser = _ScriptAndHandlerParser()
            parser.feed(resp.text)
            parser.close()
            for attrs, body in parser.scripts:
                if "src" in attrs:
                    assert not body.strip(), path
                else:
                    assert attrs.get("type") == "application/json", (path, attrs)
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)

    live_js = (
        Path(__file__).resolve().parent.parent / "src" / "web" / "static" / "live.js"
    ).read_text(encoding="utf-8")
    subtask_section = live_js[
        live_js.index("function makeSpendCell") : live_js.index(
            "// --- render instance state"
        )
    ]
    assert "innerHTML" not in subtask_section
    assert "outerHTML" not in subtask_section
    assert "insertAdjacentHTML" not in subtask_section
