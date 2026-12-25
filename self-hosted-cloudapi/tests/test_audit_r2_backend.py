"""Focused regression tests for Wave 5 Cloud API backend fixes."""

import asyncio
import gzip
import hashlib
import json
import threading
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import event, func, select

from config.settings import settings as app_settings
from src.auth.web_session import get_web_user_optional
from src.dependencies import get_current_user
from src.models.event import TelemetryEvent
from src.models.llm_exchange import DatasetSettings, LlmExchange
from src.models.oauth import AuthentikStateStore
from src.models.organization import Membership, Organization
from src.models.project import Project, ProjectBinding
from src.models.recall import RecallDirty
from src.models.settings import OrganizationSettings, UserSettings
from src.models.task import Task, TaskMessage, TaskShare
from src.models.user import User
from src.realtime import sio as sio_module
from src.realtime.hub import registry
from src.services import exchange_ingest, exchange_reconstruction, organizations
from src.services.auth_service import get_oauth_state
from src.services.problem_brief import _conversation_contexts, load_evidence
from src.services.projects import (
    _default_name,
    _free_name,
    bind_recorded_folder,
)
from src.services.recall_search import _author, _text
from src.services.retention_service import RetentionPolicy, apply_sweep, plan_sweep
from src.services.settings_service import get_extension_settings
from src.services.share_service import delete_tasks
from src.services.task_tree import TASK_ID_MAX, ancestors, lock_for_delete
from src.services.user_service import (
    get_or_create_org_settings,
    get_or_create_user_settings,
)

from tests.web_helpers import (
    _add_message,
    _backfill_files,
    _msgs,
    _override_current_user,
    _override_web_user,
    _seed_user,
    _summarize,
)


def _on_event_loop() -> bool:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return False
    return True


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


# --- Settings authz, policy drift & atomic upsert -----------------------------


async def test_extension_settings_denies_non_member_org_access(db_session):
    await _seed_user(db_session, user_id="u-outsider", email="out@example.com")
    db_session.add(Organization(id="org-secret", name="Secret Org"))
    db_session.add(
        OrganizationSettings(
            organization_id="org-secret",
            version=42,
            record_task_messages=False,
            allow_members_view_all_tasks=False,
            default_settings='{"secret": true}',
        )
    )
    await db_session.commit()

    resp = await get_extension_settings(db_session, "u-outsider", "org-secret")

    # Falls back to org-less settings: does NOT expose org-secret settings or version.
    assert resp.organization.version != 42
    assert resp.organization.default_settings in (None, {})
    assert resp.organization.cloud_settings.enable_task_sharing is (
        app_settings.enable_task_sharing
    )


async def test_extension_settings_intersects_org_flags_with_server_policy(
    db_session, monkeypatch
):
    await _seed_user(db_session, user_id="u-mem", email="mem@example.com")
    db_session.add(Organization(id="org-pol", name="Pol Org"))
    db_session.add(
        Membership(user_id="u-mem", organization_id="org-pol", role="org:member")
    )
    db_session.add(
        OrganizationSettings(
            organization_id="org-pol",
            enable_task_sharing=True,
            allow_public_task_sharing=True,
        )
    )
    await db_session.commit()

    monkeypatch.setattr(app_settings, "enable_task_sharing", True)
    monkeypatch.setattr(app_settings, "allow_public_task_sharing", False)
    resp = await get_extension_settings(db_session, "u-mem", "org-pol")
    assert resp.organization.cloud_settings.enable_task_sharing is True
    assert resp.organization.cloud_settings.allow_public_task_sharing is False

    monkeypatch.setattr(app_settings, "enable_task_sharing", False)
    monkeypatch.setattr(app_settings, "allow_public_task_sharing", True)
    resp2 = await get_extension_settings(db_session, "u-mem", "org-pol")
    assert resp2.organization.cloud_settings.enable_task_sharing is False
    assert resp2.organization.cloud_settings.allow_public_task_sharing is False


async def test_get_or_create_settings_are_idempotent(db_session):
    await _seed_user(db_session, user_id="u-set", email="set@example.com")
    db_session.add(Organization(id="org-set", name="Set Org"))
    await db_session.commit()

    us1 = await get_or_create_user_settings(db_session, "u-set")
    us2 = await get_or_create_user_settings(db_session, "u-set")
    assert us1.id == us2.id

    os1 = await get_or_create_org_settings(db_session, "org-set")
    os2 = await get_or_create_org_settings(db_session, "org-set")
    assert os1.id == os2.id

    assert (
        await db_session.scalar(select(func.count()).select_from(UserSettings)) == 1
    )
    assert (
        await db_session.scalar(select(func.count()).select_from(OrganizationSettings))
        == 1
    )


# --- Events backfill validation & large event JSON offload --------------------


@pytest.mark.parametrize(
    "data,files",
    [
        ({}, None),
        ({"taskId": ""}, None),
        ({"taskId": "x" * (TASK_ID_MAX + 1)}, None),
        ({"taskId": "t-ok", "file": "plain-string-not-upload"}, None),
        ({"taskId": "t-ok"}, {"file": ("task.json", b'{"not": "a list"}', "application/json")}),
        ({"taskId": "t-ok"}, {"file": ("task.json", b'"just a string"', "application/json")}),
        ({"taskId": "t-ok"}, {"file": ("task.json", b"123", "application/json")}),
    ],
)
async def test_backfill_rejects_invalid_inputs_with_400(client, db_session, data, files):
    await _seed_user(db_session)
    _override_current_user(client.app)
    try:
        resp = client.post("/api/events/backfill", data=data, files=files)
    finally:
        client.app.dependency_overrides.pop(get_current_user, None)
    assert resp.status_code == 400, resp.text


async def test_large_event_json_is_parsed_off_event_loop(
    client, db_session, monkeypatch
):
    from src.routers import events

    await _seed_user(db_session)
    _override_current_user(client.app)
    real_loads = json.loads
    on_loop_calls = []

    def spy_loads(s, *args, **kwargs):
        if isinstance(s, (bytes, bytearray)) and len(s) > events.LARGE_EVENT_JSON_BYTES:
            on_loop_calls.append(_on_event_loop())
        return real_loads(s, *args, **kwargs)

    monkeypatch.setattr(events.json, "loads", spy_loads)
    big_payload = json.dumps(
        {
            "type": "Custom",
            "properties": {"blob": "a" * (events.LARGE_EVENT_JSON_BYTES + 100)},
        }
    ).encode()
    try:
        resp = client.post(
            "/api/events",
            content=big_payload,
            headers={"Content-Type": "application/json"},
        )
    finally:
        client.app.dependency_overrides.pop(get_current_user, None)
    assert resp.status_code == 200
    assert on_loop_calls == [False]


# --- Transaction release & exchange offload -----------------------------------


async def test_llm_exchange_releases_db_txn_before_upload_slot(
    client, db_session, monkeypatch
):
    from contextlib import asynccontextmanager
    from src.routers import llm_exchanges

    await _seed_user(db_session)
    db_session.add(DatasetSettings(user_id="user_test", recording_enabled=True))
    await db_session.commit()
    _override_current_user(client.app)

    rollback_called = []
    from sqlalchemy.ext.asyncio import AsyncSession

    real_rollback = AsyncSession.rollback

    async def spy_rollback(self):
        rollback_called.append("rollback")
        return await real_rollback(self)

    @asynccontextmanager
    async def spy_slot(user_id):
        assert rollback_called, "DB transaction was not released before upload_slot"
        yield

    monkeypatch.setattr(AsyncSession, "rollback", spy_rollback)
    monkeypatch.setattr(llm_exchanges, "upload_slot", spy_slot)

    body = {
        "id": "ex-rel-1",
        "taskId": "task-rel",
        "sequence": 0,
        "occurredAt": 1790000000000,
        "retryAttempt": 0,
        "modelId": "m",
        "provider": "p",
        "mode": "code",
        "request": {
            "system": {"sha256": _sha("sys"), "text": "sys"},
            "tools": {"sha256": _sha("[]"), "text": "[]"},
            "messages": {"keep": 0, "append": [{"role": "user", "content": "hi"}]},
            "messageCount": 1,
            "params": {},
        },
        "response": {"text": "ok"},
        "status": "completed",
    }
    try:
        resp = client.post(
            "/api/llm-exchanges",
            content=gzip.compress(json.dumps(body).encode()),
            headers={"Content-Type": "application/json", "Content-Encoding": "gzip"},
        )
    finally:
        client.app.dependency_overrides.pop(get_current_user, None)
    assert resp.status_code == 200
    assert rollback_called


async def test_prepare_exchange_does_not_mutate_raw():
    raw = {
        "request": {
            "system": {"sha256": _sha("sys"), "text": "sys"},
            "tools": {"sha256": _sha("[]"), "text": "[]"},
            "messages": {"keep": 0, "append": [{"role": "user", "content": "hi"}]},
            "messageCount": 1,
            "wire": {
                "url": "https://example.com",
                "format": "openai",
                "fields": [
                    {
                        "key": "system",
                        "kind": "blob",
                        "blob": {"sha256": _sha("w"), "text": "w"},
                    }
                ],
            },
        },
        "response": {"text": "ok"},
    }
    prepared = exchange_ingest.prepare_exchange(raw)
    assert raw["request"]["system"]["text"] == "sys"
    assert raw["request"]["tools"]["text"] == "[]"
    assert raw["request"]["wire"]["fields"][0]["blob"]["text"] == "w"
    assert _sha("sys") in prepared.texts
    assert _sha("w") in prepared.texts
    assert '"text":"sys"' not in prepared.payload_json


async def test_load_task_runs_reconstruct_off_event_loop(db_session, monkeypatch):
    await _seed_user(db_session)
    db_session.add(
        LlmExchange(
            id="ex-rec-1",
            user_id="user_test",
            task_id="task-rec",
            sequence=0,
            occurred_at=datetime(2026, 10, 1, tzinfo=timezone.utc),
            status="completed",
            payload=json.dumps(
                {
                    "request": {
                        "system": {"sha256": "s"},
                        "tools": {"sha256": "t"},
                        "messages": {"keep": 0, "append": []},
                        "messageCount": 0,
                    },
                    "response": {},
                }
            ),
        )
    )
    await db_session.commit()

    real = exchange_reconstruction.reconstruct
    calls = []

    def spy(*args, **kwargs):
        calls.append((_on_event_loop(), threading.get_ident()))
        return real(*args, **kwargs)

    monkeypatch.setattr(exchange_reconstruction, "reconstruct", spy)
    await exchange_reconstruction.load_task(db_session, "user_test", "task-rec")
    assert len(calls) == 1
    assert calls[0][0] is False


async def test_task_image_upload_closes_form_and_releases_txn(
    client, db_session, monkeypatch
):
    from starlette.datastructures import FormData
    from sqlalchemy.ext.asyncio import AsyncSession

    await _seed_user(db_session)
    db_session.add(Task(id="t-img-r2", user_id="user_test", title="Img"))
    await db_session.commit()
    _override_current_user(client.app)

    events_seen = []
    real_rollback = AsyncSession.rollback
    real_close = FormData.close

    async def spy_rollback(self):
        events_seen.append("rollback")
        return await real_rollback(self)

    async def spy_close(self):
        events_seen.append("close")
        return await real_close(self)

    monkeypatch.setattr(AsyncSession, "rollback", spy_rollback)
    monkeypatch.setattr(FormData, "close", spy_close)

    try:
        # Invalid messageTs still triggers form.close().
        resp = client.post(
            "/api/tasks/t-img-r2/images",
            data={"messageTs": "nope", "path": "a.png"},
            files={"file": ("a.png", b"\x89PNG\r\n\x1a\n" + b"\x00" * 16, "image/png")},
        )
    finally:
        client.app.dependency_overrides.pop(get_current_user, None)
    assert resp.status_code == 400
    assert "rollback" in events_seen
    assert "close" in events_seen


# --- Chunked delete, O(depth) locking & fast apply_sweep ----------------------


async def test_chunked_delete_and_retention_over_500_tasks(db_session, test_engine):
    await _seed_user(db_session)
    now = datetime.now(timezone.utc)
    old = now - timedelta(days=60)
    count = 620
    for i in range(count):
        db_session.add(
            Task(id=f"bulk-{i:04d}", user_id="user_test", updated_at=old, title="Old")
        )
    await db_session.commit()

    policy = RetentionPolicy(
        user_id="user_test", enabled=True, max_age_days=30, keep_shared=False
    )
    planned = await plan_sweep(db_session, "user_test", policy, now=now)
    assert planned.task_count == count
    assert planned.size_measured is True

    applied = await apply_sweep(db_session, "user_test", policy, now=now)
    assert applied.task_count == count
    assert applied.size_measured is False
    assert applied.message_bytes == 0

    remaining = await db_session.scalar(select(func.count()).select_from(Task))
    assert remaining == 0


async def test_lock_for_delete_locks_per_depth_level(db_session, test_engine):
    await _seed_user(db_session)
    for i in range(20):
        db_session.add(Task(id=f"root-{i:02d}", user_id="user_test"))
    await db_session.flush()
    for i in range(20):
        db_session.add(
            Task(
                id=f"child-{i:02d}",
                user_id="user_test",
                parent_task_id=f"root-{i:02d}",
            )
        )
    await db_session.commit()

    stmts = []

    def before_execute(_conn, _cursor, statement, _params, _ctx, _many):
        stmts.append(statement)

    event.listen(test_engine.sync_engine, "before_cursor_execute", before_execute)
    try:
        ids = [f"root-{i:02d}" for i in range(20)] + [
            f"child-{i:02d}" for i in range(20)
        ]
        await lock_for_delete(db_session, ids)
    finally:
        event.remove(test_engine.sync_engine, "before_cursor_execute", before_execute)

    # 2 depth levels => 2 batched lock SELECTs (not 40 individual queries).
    lock_selects = [s for s in stmts if "ORDER BY tasks.id" in s]
    assert len(lock_selects) == 2


async def test_ancestors_stops_at_other_users_task(db_session):
    await _seed_user(db_session, user_id="owner", email="o@example.com")
    await _seed_user(db_session, user_id="other", email="x@example.com")
    db_session.add(Task(id="foreign-root", user_id="other", title="Secret"))
    await db_session.flush()
    child = Task(id="owned-child", user_id="owner", parent_task_id="foreign-root")
    db_session.add(child)
    await db_session.commit()

    assert await ancestors(db_session, child) == []


# --- Projects edge cases ------------------------------------------------------


def test_default_name_falls_back_to_project():
    assert _default_name("", "/") == "project"
    assert _default_name("", "") == "project"
    assert _default_name("https://github.com/org/.git", "/x") == "project"


async def test_free_name_handles_none_email(db_session):
    name = await _free_name(db_session, "u-missing", "folder:abc", "notes", "u-missing")
    assert name == "notes"


async def test_bind_recorded_folder_handles_substring_and_non_string_repo(
    db_session,
):
    await _seed_user(db_session, user_id="u-proj", email="p@example.com")
    path = "/home/p/work"
    # Contains `"repositoryUrl"` substring inside message text, not as a dict key.
    db_session.add(
        TelemetryEvent(
            user_id="u-proj",
            task_id="t-sub",
            event_type="Task Message",
            properties=json.dumps({"note": 'saw "repositoryUrl" in logs'}),
            created_at=datetime(2026, 10, 1, tzinfo=timezone.utc),
        )
    )
    # Non-string repositoryUrl value.
    db_session.add(
        TelemetryEvent(
            user_id="u-proj",
            task_id="t-int",
            event_type="Task Message",
            properties=json.dumps({"repositoryUrl": 12345}),
            created_at=datetime(2026, 10, 2, tzinfo=timezone.utc),
        )
    )
    await db_session.commit()

    await bind_recorded_folder(db_session, "u-proj", None, path, "t-sub", None)
    await bind_recorded_folder(
        db_session, "u-proj", None, "/home/p/work2", "t-int", None
    )
    projects = (await db_session.scalars(select(Project))).all()
    assert len(projects) == 2
    assert all(p.key.startswith("folder:") for p in projects)


async def test_bind_folder_bulk_inserts_recall_dirty(db_session):
    await _seed_user(db_session, user_id="u-dirty", email="d@example.com")
    path = "/home/d/repo"
    project = Project(
        tenant_id="u-dirty",
        organization_id=None,
        user_id="u-dirty",
        key="folder:dirty",
        name="dirty",
        recall_scope="owner",
    )
    db_session.add(project)
    await db_session.flush()
    for i in range(5):
        db_session.add(
            Task(id=f"td-{i}", user_id="u-dirty", workspace_path=path)
        )
    await db_session.commit()

    from src.services.projects import _bind_folder

    await _bind_folder(db_session, "u-dirty", None, path, project.id)
    dirty_count = await db_session.scalar(
        select(func.count()).select_from(RecallDirty)
    )
    assert dirty_count == 5


# --- recall_search, auth_service, organizations -------------------------------


def test_recall_text_and_author_edge_cases():
    assert _text("not json") == ""
    assert _text("[1, 2, 3]") == ""
    assert _text('"string"') == ""
    assert _text('{"text": 42}') == ""
    assert _text('{"text": "hello"}') == "hello"

    u_none = User(id="1", first_name=None, last_name=None, email="a@example.com")
    assert _author(u_none) == "a@example.com"
    u_first = User(id="2", first_name="Alice", last_name=None, email="a@example.com")
    assert _author(u_first) == "Alice"
    u_last = User(id="3", first_name=None, last_name="Smith", email="a@example.com")
    assert _author(u_last) == "Smith"
    assert _author(None) == "unknown"


async def test_get_oauth_state_consumes_atomically(db_session):
    now = datetime.now(timezone.utc)
    db_session.add(
        AuthentikStateStore(
            state="st-live",
            auth_redirect="vscode://x",
            code_verifier="ver",
            expires_at=now + timedelta(minutes=5),
        )
    )
    db_session.add(
        AuthentikStateStore(
            state="st-expired",
            auth_redirect="vscode://x",
            code_verifier="ver",
            expires_at=now - timedelta(minutes=5),
        )
    )
    await db_session.commit()

    first = await get_oauth_state(db_session, "st-live")
    assert first is not None and first.state == "st-live"
    assert await get_oauth_state(db_session, "st-live") is None
    assert await get_oauth_state(db_session, "st-expired") is None


async def test_organization_list_page_empty(db_session):
    await _seed_user(db_session, user_id="u-noorg", email="no@example.com")
    rows, pager = await organizations.organization_list_page(
        db_session, "u-noorg", "", 1
    )
    assert rows == []
    assert pager["page_count"] == 1
    assert pager["page"] == 1


# --- shared.py owner delete props ---------------------------------------------


async def test_shared_page_owner_delete_modal_and_live_block(
    client, db_session, session_factory
):
    await _seed_user(db_session, user_id="owner", email="owner@example.com")
    async with session_factory() as s:
        s.add(Task(id="t-share-own", user_id="owner", title="Root"))
        await s.flush()
        s.add(
            Task(
                id="t-share-sub",
                user_id="owner",
                parent_task_id="t-share-own",
                title="Sub",
            )
        )
        await _add_message(s, "t-share-own", _msgs()[0])
        s.add(
            TaskShare(
                task_id="t-share-own",
                share_token="tok-own-del",
                visibility="public",
                share_url="http://testserver/shared/tok-own-del",
            )
        )
        await _summarize(s, "t-share-own")
        await s.commit()

    # Non-owner sees no delete button and no subtask count leak.
    anon = client.get("/shared/tok-own-del")
    assert anon.status_code == 200
    assert 'id="task-delete"' not in anon.text

    # Owner gets accurate message_count and subtask_count.
    _override_web_user(client.app, user_id="owner", email="owner@example.com")
    try:
        resp = client.get("/shared/tok-own-del")
        assert resp.status_code == 200
        assert 'data-messages="1"' in resp.text
        assert 'data-subtasks="1"' in resp.text
        assert " disabled" not in resp.text.split('id="task-delete"')[1].split(">")[0]

        # When live in registry, delete button is disabled.
        registry.attach("ext-live-share", "extension", "owner")
        registry.note_task_event(
            "ext-live-share",
            "t-share-own",
            {"type": "instanceState", "isRunning": True},
        )
        try:
            resp_live = client.get("/shared/tok-own-del")
            assert resp_live.status_code == 200
            btn_tag = resp_live.text.split('id="task-delete"')[1].split(">")[0]
            assert "disabled" in btn_tag
        finally:
            registry.detach("ext-live-share")
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)


# --- bridge races & payload guards --------------------------------------------


async def test_project_windows_skips_disconnected_socket(db_session, monkeypatch):
    await _seed_user(db_session, user_id="u-win", email="w@example.com")
    registry.attach("sid-gone", "extension", "u-win")
    registry.register_extension(
        "sid-gone",
        "u-win",
        {"workspacePath": "/home/w/proj", "clientKind": "vscode"},
    )
    # Simulate race where windows() returns sid-gone but meta(sid-gone) is None.
    monkeypatch.setattr(registry, "meta", lambda sid: None)
    try:
        found = await sio_module.project_windows(db_session, "u-win")
        assert found == {}
    finally:
        registry.detach("sid-gone")


async def test_bridge_rejects_non_dict_join_and_leave():
    registry.attach("sid-b", "extension", "u-b")
    try:
        assert await sio_module.on_task_join("sid-b", "not-a-dict") == {
            "success": False,
            "error": "bad payload",
        }
        assert await sio_module.on_task_leave("sid-b", ["not-a-dict"]) == {
            "success": False,
            "error": "bad payload",
        }
    finally:
        registry.detach("sid-b")


async def test_persist_handles_invalid_message_ts(monkeypatch):
    captured = []

    async def fake_save(task_id, user_id, org_id, events):
        captured.append(events)
        return True

    monkeypatch.setattr(sio_module, "_save_messages", fake_save)
    # Unhashable dict ts must not crash partial_messages.hold or settle.
    res = await sio_module._persist(
        "sid-p",
        "t-p",
        "u-p",
        None,
        {"message": {"partial": True, "ts": {"bad": 1}}},
    )
    assert res is True
    assert len(captured) == 1


# --- problem_brief batched context loading ------------------------------------


async def test_problem_brief_batches_conversation_contexts(db_session, test_engine):
    await _seed_user(db_session, user_id="u-pb", email="pb@example.com")
    await _seed_user(db_session, user_id="u-pb-other", email="other@example.com")
    for tid in ("pb-1", "pb-2", "pb-3"):
        db_session.add(Task(id=tid, user_id="u-pb"))
    db_session.add(Task(id="pb-foreign", user_id="u-pb-other"))
    await db_session.flush()
    for tid in ("pb-1", "pb-2", "pb-3", "pb-foreign"):
        db_session.add(
            TaskMessage(
                task_id=tid,
                message_ts=10,
                message_data=json.dumps({"type": "say", "say": "text", "text": f"msg-{tid}"}),
            )
        )
    await db_session.commit()

    stmts = []

    def before_execute(_conn, _cursor, statement, _params, _ctx, _many):
        stmts.append(statement)

    event.listen(test_engine.sync_engine, "before_cursor_execute", before_execute)
    try:
        ctx = await _conversation_contexts(
            db_session,
            "u-pb",
            [("pb-1", 20), ("pb-2", 20), ("pb-3", 20), ("pb-foreign", 20)],
        )
    finally:
        event.remove(test_engine.sync_engine, "before_cursor_execute", before_execute)

    # 1 ownership query + 1 batched UNION ALL query.
    assert len(stmts) == 2
    assert ctx[("pb-1", 20)]["messages"] == [("say: text", "msg-pb-1")]
    assert ctx[("pb-2", 20)]["messages"] == [("say: text", "msg-pb-2")]
    assert ctx[("pb-3", 20)]["messages"] == [("say: text", "msg-pb-3")]
    assert ctx[("pb-foreign", 20)]["messages"] == []
