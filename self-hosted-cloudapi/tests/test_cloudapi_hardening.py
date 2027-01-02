"""Focused regression tests for Wave 1 Cloud API hardening fixes."""

import json
import time
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select, text

from config.auth import public_base_url
from config.settings import settings
from src.database import make_engine
from src.models.error_report import ErrorReport
from src.models.event import TelemetryEvent
from src.models.llm_exchange import DatasetSettings, LlmBlob, LlmExchange
from src.models.organization import Membership, Organization
from src.models.recall import RecallDirty, SessionCard
from src.models.settings import UserSettings
from src.models.task import Task, TaskMessage
from src.models.user import Session
from src.realtime import sio as sio_module
from src.realtime.hub import EVT_INSTANCE_STATE, registry
from src.routers.task_images import TS_MAX, TS_MIN
from src.schemas.error_report import ErrorReportRequest
from src.schemas.llm_exchange import LlmExchangeRequest
from src.schemas.settings import UserSettingsConfig
from src.services import recall_cards, recall_search
from src.services.auth_service import (
    create_client_token,
    create_session,
    create_ticket,
    get_or_create_user,
    validate_client_token,
    validate_ticket,
)
from src.services.bridge_service import get_bridge_config
from src.services.exchange_ingest import record_exchange, sha256_hex
from src.services.organizations import ROLE_ADMIN
from src.services.projects import (
    NAME_MAX,
    name_candidates,
    resolve_project,
    update_project,
)
from src.services.settings_service import update_user_settings
from src.services.share_service import delete_tasks, share_task
from src.services.telemetry_service import (
    backfill_messages,
    record_event,
    upsert_task_message,
)
from tests.web_helpers import (
    _override_current_user,
    _override_web_user,
    _seed_user,
)


@pytest.fixture(autouse=True)
def _reset_registry():
    registry.reset()
    yield
    registry.reset()


# --- 1. recall_cards: dirty race, _text hardening, future last_ts clamp -------


async def test_rebuild_due_keeps_fresh_dirty_mark(
    db_session, session_factory, monkeypatch
):
    await _seed_user(db_session, user_id="u-dirty", email="dirty@example.com")
    db_session.add(Organization(id="org-dirty", name="DirtyOrg"))
    db_session.add(
        Membership(user_id="u-dirty", organization_id="org-dirty", role=ROLE_ADMIN)
    )
    await db_session.commit()

    async with session_factory() as s:
        project = await resolve_project(
            s, "u-dirty", "org-dirty", "/w/d", "https://github.com/a/d"
        )
        await update_project(s, project, project.name, "members")
        await upsert_task_message(
            s,
            "t-dirty",
            "u-dirty",
            "org-dirty",
            {"ts": 1000, "type": "say", "say": "text", "text": "hello"},
            workspace_path="/w/d",
        )
        dirty = await s.get(RecallDirty, "t-dirty")
        dirty.dirty_at = (
            datetime.now(timezone.utc) - recall_cards.IDLE - timedelta(seconds=5)
        )
        await s.commit()

    real_rebuild = recall_cards.rebuild_card

    async def rebuild_and_redirty(db, task_id):
        await real_rebuild(db, task_id)
        # Simulate a fresh dirty mark arriving while rebuild_card ran.
        await recall_cards.mark_dirty(db, task_id)

    monkeypatch.setattr(recall_cards, "rebuild_card", rebuild_and_redirty)

    async with session_factory() as s:
        assert await recall_cards.rebuild_due(s) == 1
        await s.commit()

    async with session_factory() as s:
        still_dirty = await s.get(RecallDirty, "t-dirty")
        assert still_dirty is not None


def test_recall_cards_text_handles_malformed_and_non_dict_payloads():
    assert recall_cards._text("not json") == ""
    assert recall_cards._text(None) == ""
    assert recall_cards._text("[1, 2, 3]") == ""
    assert recall_cards._text('"plain"') == ""
    assert recall_cards._text("123") == ""
    assert recall_cards._text('{"text": 42}') == ""
    assert recall_cards._text('{"text": "ok\\u0000\\ud800!"}') == "ok!"


async def test_rebuild_card_clamps_future_last_ts(db_session, session_factory):
    await _seed_user(db_session, user_id="u-fut", email="fut@example.com")
    db_session.add(Organization(id="org-fut", name="FutOrg"))
    db_session.add(
        Membership(user_id="u-fut", organization_id="org-fut", role=ROLE_ADMIN)
    )
    await db_session.commit()

    future_ts = int((time.time() + 365 * 86400) * 1000)
    async with session_factory() as s:
        project = await resolve_project(
            s, "u-fut", "org-fut", "/w/f", "https://github.com/a/f"
        )
        await update_project(s, project, project.name, "members")
        s.add(
            Task(
                id="t-fut",
                user_id="u-fut",
                organization_id="org-fut",
                project_id=project.id,
                workspace_path="/w/f",
                last_ts=future_ts,
            )
        )
        await s.flush()
        before = int(time.time() * 1000)
        await recall_cards.rebuild_card(s, "t-fut")
        card = await s.get(SessionCard, "t-fut")
        assert card.last_ts <= int(time.time() * 1000)
        assert card.last_ts >= before - 5000


# --- 2 & 3. telemetry_service, exchange_ingest, error_reports -----------------


async def test_backfilling_null_workspace_path_stamps_project(
    db_session, session_factory
):
    await _seed_user(db_session, user_id="u-ws", email="ws@example.com")
    db_session.add(Organization(id="org-ws", name="WsOrg"))
    db_session.add(
        Membership(user_id="u-ws", organization_id="org-ws", role=ROLE_ADMIN)
    )
    await db_session.commit()

    async with session_factory() as s:
        project = await resolve_project(
            s, "u-ws", "org-ws", "/w/bound", "https://github.com/a/b"
        )
        db_session.add(
            Task(id="t-legacy-live", user_id="u-ws", organization_id="org-ws")
        )
        db_session.add(Task(id="t-legacy-bf", user_id="u-ws", organization_id="org-ws"))
        await s.commit()

        await upsert_task_message(
            s,
            "t-legacy-live",
            "u-ws",
            "org-ws",
            {"ts": 100, "type": "say", "say": "text", "text": "hi"},
            workspace_path="/w/bound",
        )
        await backfill_messages(
            s,
            "t-legacy-bf",
            "u-ws",
            "org-ws",
            [{"ts": 100, "type": "say", "say": "text", "text": "hi"}],
            workspace_path="/w/bound",
        )
        await s.commit()

    async with session_factory() as s:
        t1 = await s.get(Task, "t-legacy-live")
        t2 = await s.get(Task, "t-legacy-bf")
        assert t1.project_id == project.id
        assert t2.project_id == project.id


async def test_revoked_org_membership_not_stamped_on_event_exchange_or_report(
    client, db_session, session_factory
):
    await _seed_user(db_session, user_id="u-rev", email="rev@example.com")
    db_session.add(Organization(id="org-rev", name="RevOrg"))
    # Deliberately NO Membership row (revoked).
    await db_session.commit()

    # Telemetry event
    async with session_factory() as s:
        await record_event(
            s,
            "u-rev",
            "org-rev",
            "Task Created",
            {"taskId": "t-rev"},
            client_event_id="ev-1",
        )
        await s.commit()

    async with session_factory() as s:
        ev = (await s.execute(select(TelemetryEvent))).scalar_one()
        assert ev.organization_id is None

    # LLM exchange
    sys_text = "system prompt"
    tools_text = "[]"
    raw_ex = {
        "id": "ex-rev-1",
        "taskId": "t-rev",
        "sequence": 0,
        "retryAttempt": 0,
        "modelId": "test-model",
        "occurredAt": int(time.time() * 1000),
        "status": "completed",
        "request": {
            "system": {"sha256": sha256_hex(sys_text), "text": sys_text},
            "tools": {"sha256": sha256_hex(tools_text), "text": tools_text},
            "messages": {"keep": 0, "append": []},
            "messageCount": 0,
            "params": {},
        },
        "response": {},
    }
    ex_model = LlmExchangeRequest.model_validate(raw_ex)
    async with session_factory() as s:
        inserted = await record_exchange(s, "u-rev", "org-rev", raw_ex, ex_model)
        assert inserted is True
        await s.commit()

    async with session_factory() as s:
        ex = await s.get(LlmExchange, ("u-rev", "ex-rev-1"))
        assert ex.organization_id is None

    # Error report endpoint
    _override_current_user(client.app, user_id="u-rev", org_id="org-rev")
    report_payload = ErrorReportRequest(
        id="rep-rev-1",
        category="api_error",
        summary="boom",
        occurredAt=int(time.time() * 1000),
    ).model_dump(by_alias=True, exclude_none=True)
    resp = client.post("/api/error-reports", json=report_payload)
    assert resp.status_code == 200
    async with session_factory() as s:
        rep = await s.get(ErrorReport, ("u-rev", "rep-rev-1"))
        assert rep.organization_id is None


# --- 4. web_tasks: live descendant blocks delete_task & bulk_delete_tasks ----


async def test_delete_task_and_bulk_delete_block_live_descendants(
    client, db_session, session_factory
):
    await _seed_user(db_session, user_id="u-del", email="del@example.com")
    async with session_factory() as s:
        s.add(Task(id="root-live", user_id="u-del"))
        s.add(Task(id="root-safe", user_id="u-del"))
        await s.flush()
        s.add(Task(id="child-mid", user_id="u-del", parent_task_id="root-live"))
        await s.flush()
        s.add(Task(id="grandchild-live", user_id="u-del", parent_task_id="child-mid"))
        await s.commit()

    registry.attach("ext-del", "extension", "u-del")
    registry.note_task_event(
        "ext-del", "grandchild-live", {"type": EVT_INSTANCE_STATE, "isRunning": True}
    )
    _override_web_user(client.app, user_id="u-del")

    # Single delete with include_subtasks=1 is blocked.
    resp = client.post(
        "/app/tasks/root-live/delete",
        data={"include_subtasks": "1"},
        follow_redirects=False,
    )
    assert resp.status_code == 303
    assert resp.headers["location"] == "/app/tasks/root-live"

    # Bulk delete with include_subtasks=1 skips root-live, deletes root-safe.
    resp = client.post(
        "/app/tasks/bulk-delete",
        data={"task_ids": ["root-live", "root-safe"], "include_subtasks": "1"},
        follow_redirects=False,
    )
    assert resp.status_code == 303

    async with session_factory() as s:
        assert await s.get(Task, "root-live") is not None
        assert await s.get(Task, "child-mid") is not None
        assert await s.get(Task, "grandchild-live") is not None
        assert await s.get(Task, "root-safe") is None


# --- 5. events: corrupt backfill returns 400 and preserves messages ----------


async def test_corrupt_backfill_returns_400_without_wiping_messages(
    client, db_session, session_factory
):
    await _seed_user(db_session, user_id="u-bf", email="bf@example.com")
    async with session_factory() as s:
        s.add(Task(id="t-bf", user_id="u-bf"))
        await s.flush()
        s.add(
            TaskMessage(
                task_id="t-bf",
                message_ts=1,
                message_data=json.dumps(
                    {"ts": 1, "type": "say", "say": "text", "text": "keep"}
                ),
            )
        )
        await s.commit()

    _override_current_user(client.app, user_id="u-bf")
    for bad in (b"{broken", b"\xff\xfe", b'{"a": 1}'):
        resp = client.post(
            "/api/events/backfill",
            data={"taskId": "t-bf"},
            files={"file": ("task.json", bad, "application/json")},
        )
        assert resp.status_code == 400

    async with session_factory() as s:
        rows = (
            await s.scalars(select(TaskMessage).where(TaskMessage.task_id == "t-bf"))
        ).all()
        assert len(rows) == 1
        assert "keep" in rows[0].message_data


# --- 6. bridge_service & share_service: public URL + RecallDirty cleanup -----


async def test_public_base_url_and_share_delete_cleans_recall_dirty(
    db_session, session_factory, monkeypatch
):
    monkeypatch.setattr(settings, "api_base_url", "http://localhost:8085")
    monkeypatch.setattr(settings, "web_public_url", "https://cloud.example.com")

    assert public_base_url() == "https://cloud.example.com"
    assert public_base_url("cloud.example.com") == "https://cloud.example.com"
    assert public_base_url("localhost:8085") == "http://localhost:8085"
    # Malformed Host headers must fall back cleanly instead of raising ValueError.
    assert public_base_url("[invalid") == "http://localhost:8085"

    cfg = await get_bridge_config("u-url")
    assert cfg["socketBridgeUrl"] == "https://cloud.example.com"
    cfg_local = await get_bridge_config("u-url", request_host="localhost:8085")
    assert cfg_local["socketBridgeUrl"] == "http://localhost:8085"

    await _seed_user(db_session, user_id="u-url", email="url@example.com")
    db_session.add(Task(id="t-url", user_id="u-url"))
    db_session.add(RecallDirty(task_id="t-url", dirty_at=datetime.now(timezone.utc)))
    await db_session.commit()

    async with session_factory() as s:
        share = await share_task(s, "t-url", "u-url")
        assert share.success is True
        assert share.share_url.startswith("https://cloud.example.com/shared/")
        assert share.manage_url == "https://cloud.example.com/app/tasks/t-url"
        await s.commit()

    async with session_factory() as s:
        assert await delete_tasks(s, ["t-url"], "u-url") == 1
        await s.commit()

    async with session_factory() as s:
        assert await s.get(RecallDirty, "t-url") is None


# --- 7. auth_service: session active/expiry & empty sub rejection ------------


async def test_auth_service_enforces_session_expiry_and_active_flag(
    db_session, session_factory
):
    await _seed_user(db_session, user_id="u-auth", email="auth@example.com")
    await db_session.commit()

    now = datetime.now(timezone.utc)
    async with session_factory() as s:
        s_active = await create_session(s, "u-auth")
        s_future = Session(
            user_id="u-auth", is_active=True, expires_at=now + timedelta(hours=1)
        )
        s_expired = Session(
            user_id="u-auth", is_active=True, expires_at=now - timedelta(minutes=1)
        )
        s_inactive = Session(
            user_id="u-auth", is_active=False, expires_at=now + timedelta(hours=1)
        )
        s.add_all([s_future, s_expired, s_inactive])
        await s.flush()

        _, tok_active = await create_client_token(s, s_active.id)
        _, tok_future = await create_client_token(s, s_future.id)
        _, tok_expired = await create_client_token(s, s_expired.id)
        ct_inactive, tok_inactive = await create_client_token(s, s_inactive.id)
        ct_inactive.expires_at = None

        t_active = await create_ticket(s, s_active.id)
        t_future = await create_ticket(s, s_future.id)
        t_expired = await create_ticket(s, s_expired.id)
        t_inactive = await create_ticket(s, s_inactive.id)
        await s.commit()
        inactive_ct_id = ct_inactive.id

    async with session_factory() as s:
        assert (await validate_client_token(s, tok_active)).id == s_active.id
        assert (await validate_client_token(s, tok_future)).id == s_future.id
        assert await validate_client_token(s, tok_expired) is None
        assert await validate_client_token(s, tok_inactive) is None
        await s.commit()

    async with session_factory() as s:
        from src.models.user import ClientToken

        # Rejected token must NOT have had its expiry refreshed/stamped.
        assert (await s.get(ClientToken, inactive_ct_id)).expires_at is None
        assert (await validate_ticket(s, t_active)).id == s_active.id
        assert (await validate_ticket(s, t_future)).id == s_future.id
        assert await validate_ticket(s, t_expired) is None
        assert await validate_ticket(s, t_inactive) is None


@pytest.mark.parametrize("bad_sub", [None, "", "   "])
async def test_get_or_create_user_rejects_empty_sub(db_session, bad_sub):
    with pytest.raises(ValueError):
        await get_or_create_user(db_session, {"sub": bad_sub, "email": "x@example.com"})


# --- 8. recall, web_projects, sio bounds & slot eviction ---------------------


async def test_recall_folder_length_bounds(client, db_session):
    await _seed_user(db_session, user_id="u-len", email="len@example.com")
    _override_current_user(client.app, user_id="u-len")

    assert (
        client.get(
            "/api/recall/context", params={"workspacePath": "/" + "a" * 1024}
        ).status_code
        == 422
    )
    assert (
        client.get(
            "/api/recall/context",
            params={"workspacePath": "/ok", "repositoryUrl": "https://x/" + "a" * 1024},
        ).status_code
        == 422
    )


async def test_start_session_rejects_oversized_prompt(
    client, db_session, session_factory
):
    await _seed_user(db_session, user_id="u-sp", email="sp@example.com")
    async with session_factory() as s:
        project = await resolve_project(
            s, "u-sp", None, "/w/sp", "https://github.com/a/sp"
        )
        await s.commit()

    _override_web_user(client.app, user_id="u-sp")
    resp = client.post(
        "/app/sessions",
        data={"project": project.id, "text": "a" * 200_001},
        follow_redirects=False,
    )
    assert resp.status_code == 303
    assert "error=prompt_too_long" in resp.headers["location"]


async def test_sio_join_since_bounds_command_validation_and_slot_eviction(
    db_session, session_factory, monkeypatch
):
    await _seed_user(db_session, user_id="u-sio", email="sio@example.com")
    db_session.add(Task(id="t-sio", user_id="u-sio"))
    await db_session.commit()

    monkeypatch.setattr(sio_module, "async_session_factory", session_factory)
    monkeypatch.setattr(sio_module.sio, "enter_room", AsyncMock())
    monkeypatch.setattr(sio_module.sio, "emit", AsyncMock())

    registry.attach("br-sio", "browser", "u-sio")
    registry.attach("ext-sio", "extension", "u-sio")
    registry.register_extension("ext-sio", "u-sio")

    # Out-of-range since values do not trigger message queries.
    for bad_since in (TS_MAX + 1, TS_MIN - 1):
        res = await sio_module.on_task_join(
            "br-sio", {"taskId": "t-sio", "since": bad_since}
        )
        assert res["success"] is True
        assert "messages" not in res

    # Invalid command shapes are rejected before relay.
    for bad_cmd in (
        {"taskId": "t-sio"},
        {"taskId": "t-sio", "type": ""},
        {"taskId": "t-sio", "type": "   "},
        {"taskId": "t-sio", "type": 123},
        {"taskId": "t-sio", "type": "x" * 65},
        {"taskId": "t-sio", "type": "message", "payload": "not-a-dict"},
    ):
        assert await sio_module.on_task_command("br-sio", bad_cmd) == {
            "success": False,
            "error": "bad payload",
        }

    # Idle slot entries are evicted cleanly.
    assert "u-sio" not in sio_module._user_slots
    assert "u-sio" not in sio_module._waiting
    assert "u-sio" not in sio_module._user_refs


# --- 9. recall_search: wrapper stripping, no duplicate first turn, clamping --


async def test_recall_conversation_strips_wrappers_and_does_not_duplicate_first_turn(
    db_session, session_factory
):
    await _seed_user(db_session, user_id="u-rs", email="rs@example.com")
    db_session.add(Task(id="t-rs", user_id="u-rs"))
    await db_session.flush()
    db_session.add(
        TaskMessage(
            task_id="t-rs",
            message_ts=1,
            q_kind="intervention",
            message_data=json.dumps(
                {
                    "text": "<task>Fix bug</task><environment_details>secret tree</environment_details>"
                }
            ),
        )
    )
    db_session.add(
        TaskMessage(
            task_id="t-rs",
            message_ts=2,
            q_kind="completion",
            message_data=json.dumps({"text": "Done fixing bug."}),
        )
    )
    await db_session.commit()

    async with session_factory() as s:
        conv = await recall_search._conversation(s, "t-rs")
    assert conv == "User: Fix bug\n\nResult: Done fixing bug."


# --- 10. projects: name_candidates with oversized qualifier ------------------


def test_name_candidates_handles_oversized_qualifier():
    gen = name_candidates("notes", "q" * (NAME_MAX + 50))
    seen = [next(gen) for _ in range(4)]
    assert seen[0] == "notes"
    assert all(len(c) <= NAME_MAX for c in seen)
    assert len(set(seen)) == 4


# --- 11. settings_service: atomic version increment --------------------------


async def test_update_user_settings_increments_version_atomically(
    db_session, session_factory
):
    await _seed_user(db_session, user_id="u-set-atom", email="atom@example.com")
    db_session.add(UserSettings(user_id="u-set-atom", settings="{}", version=5))
    await db_session.commit()

    async with session_factory() as s:
        res = await update_user_settings(
            s, "u-set-atom", UserSettingsConfig(), version=None
        )
        assert res.version == 6
        await s.commit()


# --- 12. llm_exchange index --------------------------------------------------


def test_llm_exchange_declares_user_occurred_index():
    names = {idx.name for idx in LlmExchange.__table__.indexes}
    assert "ix_llm_exchanges_user_occurred" in names


# --- 13. web_dataset: dataset_audit uses batched load_tasks ------------------


async def test_dataset_audit_batches_exchange_loading(
    client, db_session, session_factory, monkeypatch
):
    from src.routers import web_dataset

    await _seed_user(db_session, user_id="u-aud", email="aud@example.com")
    now = datetime.now(timezone.utc)
    sys_text = "You are a helpful assistant."
    tools_text = "[]"
    sys_sha = sha256_hex(sys_text)
    tools_sha = sha256_hex(tools_text)

    async with session_factory() as s:
        s.add(DatasetSettings(user_id="u-aud", recording_enabled=True))
        for i in range(3):
            tid = f"t-aud-{i}"
            s.add_all(
                [
                    LlmBlob(
                        user_id="u-aud", task_id=tid, sha256=sys_sha, content=sys_text
                    ),
                    LlmBlob(
                        user_id="u-aud",
                        task_id=tid,
                        sha256=tools_sha,
                        content=tools_text,
                    ),
                    LlmExchange(
                        id=f"ex-aud-{i}",
                        user_id="u-aud",
                        task_id=tid,
                        sequence=0,
                        occurred_at=now + timedelta(seconds=i),
                        status="completed",
                        issues="",
                        payload=json.dumps(
                            {
                                "request": {
                                    "system": {"sha256": sys_sha},
                                    "tools": {"sha256": tools_sha},
                                    "messages": {
                                        "keep": 0,
                                        "append": [
                                            {"role": "user", "content": f"msg {i}"}
                                        ],
                                    },
                                    "messageCount": 1,
                                    "params": {},
                                },
                                "response": {"content": f"answer {i}"},
                            }
                        ),
                    ),
                ]
            )
        await s.commit()

    def _forbid_n_plus_1(*_args, **_kwargs):
        raise AssertionError(
            "dataset_audit must batch-load instead of calling load_task"
        )

    monkeypatch.setattr(web_dataset, "load_task", _forbid_n_plus_1)
    real_load_tasks = web_dataset.load_tasks
    batches: list[list[str]] = []

    async def _recording_load_tasks(db, uid, tids, verify_wire=False):
        batches.append(list(tids))
        return await real_load_tasks(db, uid, tids, verify_wire=verify_wire)

    monkeypatch.setattr(web_dataset, "load_tasks", _recording_load_tasks)
    monkeypatch.setattr(web_dataset, "AUDIT_BATCH_SIZE", 2)
    monkeypatch.setattr(web_dataset, "AUDIT_SAMPLE_LIMIT", 1)
    _override_web_user(client.app, user_id="u-aud")

    resp = client.get("/app/dataset/audit")
    assert resp.status_code == 200
    assert batches == [["t-aud-0", "t-aud-1"]]


# --- 14. database.py: SQLite PRAGMA foreign_keys=ON in make_engine -----------


async def test_make_engine_enables_sqlite_foreign_keys():
    engine = make_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.connect() as conn:
            val = (await conn.execute(text("PRAGMA foreign_keys"))).scalar()
        assert val == 1
    finally:
        await engine.dispose()
