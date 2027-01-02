"""Regression tests for Round-5 Cloud API hardening (fix/audit-r5-cloudapi-hardening).

Always uses ``client.app.dependency_overrides`` (never module-level
``from src.main import app``) so tests survive app reloads in other modules.
"""

from __future__ import annotations

import json
import math
import threading
import time
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select

from src.dependencies import get_current_user
from src.middleware.rate_limit import BoundedMemoryStorage
from src.models.error_report import ErrorReport
from src.models.event import TelemetryEvent, UsageRollup
from src.models.llm_exchange import DatasetSettings, LlmBlob, LlmExchange
from src.models.organization import Membership, Organization
from src.models.project import SCOPE_MEMBERS, SCOPE_ORGANIZATION, Project
from src.models.recall import SessionCard
from src.models.retention import RetentionPolicy
from src.models.settings import OrganizationSettings
from src.models.task import Task
from src.models.user import User
from src.realtime import sio as sio_module
from src.realtime.hub import registry
from src.routers import web_page, web_projects
from src.services.anonymizer import PRIVATE_KEY, SECRET, redact_secrets
from src.services.dataset_export import (
    ExportOptions,
    _TaskRenderer,
    _dump_sample,
)
from src.services.exchange_ingest import _strip_nul, base_exists, sha256_hex
from src.services.exchange_quality import INVALID_TOOL_CALL, static_issues
from src.services.exchange_reconstruction import Exchange
from src.services.organizations import ROLE_ADMIN, ROLE_MEMBER
from src.services.recall_search import read as recall_read
from src.services.recall_search import visible as recall_visible
from src.services.retention_service import plan_sweep
from src.services.task_access import (
    VISIBILITY_ADMINS_AND_CREATOR,
    VISIBILITY_ALL,
    VISIBILITY_CREATOR,
    VISIBILITY_FULL_LOCKDOWN,
    VISIBILITY_LIST_ONLY,
    TeamTaskVerdict,
)
from src.web.presenters.task_rows import _list_row
from tests.web_helpers import _override_web_user


async def _seed_user(db, uid: str, email: str | None = None) -> User:
    u = User(
        id=uid,
        authentik_id=f"ak_{uid}",
        email=email or f"{uid}@example.com",
        first_name=uid,
        last_name="Test",
    )
    db.add(u)
    await db.flush()
    return u


def _as_bearer(user_id: str, org_id: str | None = None):
    def _dep():
        return {"user_id": user_id, "org_id": org_id, "email": f"{user_id}@example.com"}

    return _dep


# --- R5-A H2: Recall API enforces OrganizationSettings -----------------------


@pytest.mark.parametrize(
    ("visibility", "allow_members", "viewer_role", "expect_allowed"),
    [
        (VISIBILITY_FULL_LOCKDOWN, True, ROLE_ADMIN, False),
        (VISIBILITY_FULL_LOCKDOWN, True, ROLE_MEMBER, False),
        (VISIBILITY_CREATOR, True, ROLE_ADMIN, False),
        (VISIBILITY_CREATOR, True, ROLE_MEMBER, False),
        (VISIBILITY_ADMINS_AND_CREATOR, True, ROLE_ADMIN, True),
        (VISIBILITY_ADMINS_AND_CREATOR, True, ROLE_MEMBER, False),
        (VISIBILITY_LIST_ONLY, True, ROLE_ADMIN, False),
        (VISIBILITY_LIST_ONLY, True, ROLE_MEMBER, False),
        (VISIBILITY_ALL, False, ROLE_ADMIN, False),
        (VISIBILITY_ALL, False, ROLE_MEMBER, False),
        (VISIBILITY_ALL, True, ROLE_MEMBER, True),
    ],
)
async def test_recall_read_and_visible_enforce_org_settings(
    db_session, visibility, allow_members, viewer_role, expect_allowed
):
    await _seed_user(db_session, "r5_author")
    await _seed_user(db_session, "r5_viewer")
    org_id = "r5_org_policy"
    proj_id = "r5_proj_policy"
    db_session.add(Organization(id=org_id, name="Policy Org"))
    db_session.add(
        OrganizationSettings(
            organization_id=org_id,
            workspace_task_visibility=visibility,
            allow_members_view_all_tasks=allow_members,
        )
    )
    db_session.add(
        Membership(user_id="r5_author", organization_id=org_id, role=ROLE_MEMBER)
    )
    db_session.add(
        Membership(user_id="r5_viewer", organization_id=org_id, role=viewer_role)
    )
    proj = Project(
        id=proj_id,
        tenant_id=org_id,
        organization_id=org_id,
        user_id="r5_author",
        key="policy-repo",
        name="Policy Repo",
        recall_scope=SCOPE_ORGANIZATION,
    )
    db_session.add(proj)
    db_session.add(
        Task(
            id="r5_t_author",
            user_id="r5_author",
            organization_id=org_id,
            project_id=proj_id,
        )
    )
    db_session.add(
        Task(
            id="r5_t_viewer",
            user_id="r5_viewer",
            organization_id=org_id,
            project_id=proj_id,
        )
    )
    await db_session.flush()
    now_dt = datetime.now(timezone.utc)
    db_session.add_all(
        [
            SessionCard(
                task_id="r5_t_author",
                tenant_id=org_id,
                project_id=proj_id,
                author_id="r5_author",
                title="Author secret session",
                body="Sensitive teammate summary",
                search_vector="author secret session sensitive teammate summary",
                last_ts=1000,
                completed=True,
                is_subtask=False,
                built_at=now_dt,
            ),
            SessionCard(
                task_id="r5_t_viewer",
                tenant_id=org_id,
                project_id=proj_id,
                author_id="r5_viewer",
                title="Viewer own session",
                body="Viewer own summary",
                search_vector="viewer own session summary",
                last_ts=1001,
                completed=True,
                is_subtask=False,
                built_at=now_dt,
            ),
        ]
    )
    await db_session.commit()

    # Teammate card visibility honors OrganizationSettings.
    page = await recall_read(db_session, "r5_viewer", proj, "r5_t_author", "summary", 0)
    if expect_allowed:
        assert page is not None
        assert page.hit.session_id == "r5_t_author"
    else:
        assert page is None

    # Viewer can always recall their own card even under lockdown.
    own_page = await recall_read(
        db_session, "r5_viewer", proj, "r5_t_viewer", "summary", 0
    )
    assert own_page is not None
    assert own_page.hit.session_id == "r5_t_viewer"

    # visible(..., team_verdict=LIST_ONLY/NONE) restricts wide searches to own author.
    restricted_ids = set(
        (
            await db_session.scalars(
                select(SessionCard.task_id).where(
                    recall_visible(
                        "r5_viewer",
                        proj,
                        wide=True,
                        team_verdict=TeamTaskVerdict.LIST_ONLY,
                    )
                )
            )
        ).all()
    )
    assert restricted_ids == {"r5_t_viewer"}


# --- R5-D #1: emit_subtask_tree room occupancy & single CTE ------------------


async def test_emit_subtask_tree_skips_unsubscribed_and_fetches_once(
    db_session, session_factory, monkeypatch
):
    registry.reset()
    monkeypatch.setattr(sio_module, "async_session_factory", session_factory)
    emit_mock = AsyncMock()
    monkeypatch.setattr(sio_module.sio, "emit", emit_mock)

    await _seed_user(db_session, "sio_u")
    db_session.add_all(
        [
            Task(id="root", user_id="sio_u"),
            Task(id="mid", user_id="sio_u", parent_task_id="root"),
            Task(id="leaf", user_id="sio_u", parent_task_id="mid"),
            Task(id="solo", user_id="sio_u"),
        ]
    )
    await db_session.commit()
    registry.remember_task_parent("leaf", "mid")

    calls: list[list[str]] = []
    real_subtrees = sio_module.subtrees

    async def _counting_subtrees(db, tids, uid):
        tids_list = list(tids)
        calls.append(tids_list)
        return await real_subtrees(db, tids_list, uid)

    monkeypatch.setattr(sio_module, "subtrees", _counting_subtrees)

    # No subscribers anywhere -> zero subtree CTEs and zero emits.
    monkeypatch.setattr(sio_module, "_room_has_subscribers", lambda _room: False)
    await sio_module.emit_subtask_tree("sio_u", "leaf")
    assert calls == []
    emit_mock.assert_not_awaited()

    # Subscribed top-level task with no subtasks -> zero subtree CTEs.
    monkeypatch.setattr(sio_module, "_room_has_subscribers", lambda r: r == "task:solo")
    await sio_module.emit_subtask_tree("sio_u", "solo", include_self=True)
    assert calls == []
    emit_mock.assert_not_awaited()

    # Both mid & root subscribed -> ONE subtrees() query rooted at highest ancestor.
    monkeypatch.setattr(
        sio_module, "_room_has_subscribers", lambda r: r in ("task:mid", "task:root")
    )
    await sio_module.emit_subtask_tree("sio_u", "leaf")
    assert calls == [["root"]]
    emitted_rooms = {c.kwargs["room"] for c in emit_mock.await_args_list}
    assert emitted_rooms == {"task:mid", "task:root"}


# --- R5-D #2: BoundedMemoryStorage concurrent pruning ------------------------


def test_bounded_memory_storage_concurrent_expiry_no_keyerror():
    store = BoundedMemoryStorage(max_keys=5)
    assert not store.timer.is_alive() or store.timer.__class__.__name__ == "_NoopTimer"
    errors: list[BaseException] = []

    def _worker(tid: int) -> None:
        try:
            for i in range(150):
                key = f"k:{tid}:{i}"
                store.incr(key, expiry=0.001)
                store.acquire_entry(f"e:{tid}:{i}", limit=5, expiry=0)
                if i % 10 == 0:
                    store._last_prune = time.monotonic() - 120
                    store._prune_if_needed()
        except BaseException as exc:  # pragma: no cover - asserted empty below
            errors.append(exc)

    threads = [threading.Thread(target=_worker, args=(t,)) for t in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=10)
    assert errors == []


# --- R5-A M1: _scorecard_org_scope & /app/metrics respect lockdown/creator ---


@pytest.mark.parametrize("visibility", [VISIBILITY_FULL_LOCKDOWN, VISIBILITY_CREATOR])
async def test_scorecard_org_scope_and_metrics_respect_lockdown(
    client, db_session, visibility
):
    await _seed_user(db_session, "m1_admin")
    await _seed_user(db_session, "m1_member")
    org_id = f"m1_org_{visibility}"
    proj_id = f"m1_proj_{visibility}"
    db_session.add(Organization(id=org_id, name="Locked Org"))
    db_session.add(
        OrganizationSettings(
            organization_id=org_id,
            workspace_task_visibility=visibility,
            allow_members_view_all_tasks=True,
        )
    )
    db_session.add(
        Membership(user_id="m1_admin", organization_id=org_id, role=ROLE_ADMIN)
    )
    db_session.add(
        Membership(user_id="m1_member", organization_id=org_id, role=ROLE_MEMBER)
    )
    proj = Project(
        id=proj_id,
        tenant_id=org_id,
        organization_id=org_id,
        user_id="m1_admin",
        key="locked-proj",
        name="Locked Proj",
        recall_scope=SCOPE_MEMBERS,
    )
    db_session.add(proj)
    db_session.add(
        Task(
            id=f"m1_t_{visibility}",
            user_id="m1_member",
            organization_id=org_id,
            project_id=proj_id,
            title="SECRET_TEAMMATE_ROUGH_TASK",
            q_errors=5,
            q_requests=10,
            q_completed=True,
        )
    )
    await db_session.commit()

    # _scorecard_org_scope must NOT bypass policy for org:admin.
    assert await web_projects._scorecard_org_scope(db_session, proj, "m1_admin") is None

    # /app/metrics?space=<org_id> must drop the restricted org space.
    _override_web_user(client.app, user_id="m1_admin")
    resp = client.get(f"/app/metrics?period=all&space={org_id}")
    assert resp.status_code == 200
    assert "SECRET_TEAMMATE_ROUGH_TASK" not in resp.text
    assert org_id not in resp.text


# --- R5-A M2: team list-only & non-owner row suppression ---------------------


def test_list_row_suppresses_private_fields_for_list_only_and_non_owner():
    task = Task(
        id="t_priv",
        user_id="owner",
        title="Team task",
        pinned_at=datetime.now(timezone.utc),
        tags=json.dumps(["secret-tag"]),
        git_branch="feat/private-branch",
        workspace_path="/home/owner/secret",
    )
    list_only_row = _list_row(task, {}, False, {}, list_only=True, is_owner=False)
    assert list_only_row["pinned"] is False
    assert list_only_row["tags"] == []
    assert list_only_row["git_branch"] is None
    assert list_only_row["workspace"] is None

    non_owner_row = _list_row(task, {}, False, {}, list_only=False, is_owner=False)
    assert non_owner_row["pinned"] is False
    assert non_owner_row["tags"] == []
    assert non_owner_row["git_branch"] == "feat/private-branch"

    owner_row = _list_row(task, {}, False, {}, list_only=False, is_owner=True)
    assert owner_row["pinned"] is True
    assert owner_row["tags"] == ["secret-tag"]


# --- R5-B #2: base_exists checks organization_id -----------------------------


async def test_base_exists_respects_organization_id(db_session):
    await _seed_user(db_session, "b2_user")
    db_session.add(Organization(id="org_1", name="Org 1"))
    db_session.add(Organization(id="org_2", name="Org 2"))
    await db_session.flush()
    db_session.add(
        LlmExchange(
            id="ex_org1_base",
            user_id="b2_user",
            organization_id="org_1",
            task_id="t_switch",
            sequence=0,
            occurred_at=datetime.now(timezone.utc),
            status="completed",
            issues="",
            payload="{}",
        )
    )
    await db_session.commit()

    assert (
        await base_exists(
            db_session,
            "b2_user",
            "ex_org1_base",
            task_id="t_switch",
            organization_id="org_1",
        )
        is True
    )
    assert (
        await base_exists(
            db_session,
            "b2_user",
            "ex_org1_base",
            task_id="t_switch",
            organization_id="org_2",
        )
        is False
    )
    assert (
        await base_exists(
            db_session,
            "b2_user",
            "ex_org1_base",
            task_id="t_switch",
            organization_id=None,
        )
        is False
    )


# --- R5-B #3/#4: anonymizer hardening ----------------------------------------


@pytest.mark.parametrize(
    ("raw", "leaked"),
    [
        ("prefix\n-----BEGIN RSA PRIVATE KEY-----\nMIIsecretBody", "MIIsecretBody"),
        (r"{\"password\": \"doubleEscapedSecret99\"}", "doubleEscapedSecret99"),
        ("Authorization: Token mytok123456", "mytok123456"),
        ("Authorization: ApiKey mykey987654", "mykey987654"),
        ("Authorization: Digest digestSecret123", "digestSecret123"),
        (
            'Authorization: Digest username="Mufasa", realm="test@host", nonce="dcd98b", response="6629fa"',
            "dcd98b",
        ),
        (
            'Authorization: Digest username="Mufasa", realm="test@host", nonce="dcd98b", response="6629fa"',
            "6629fa",
        ),
        (
            r'"Authorization: Digest username=\"Mufasa\", realm=\"test@host\", nonce=\"dcd98b\", response=\"6629fa\""',
            "dcd98b",
        ),
        (
            r'"Authorization: Digest username=\"Mufasa\", realm=\"test@host\", nonce=\"dcd98b\", response=\"6629fa\""',
            "6629fa",
        ),
        (
            r'Authorization: Digest username="Mufasa\\", response="6629fa"',
            "6629fa",
        ),
        ("Authorization: Bot botSecret12345", "botSecret12345"),
        ("Authorization: Negotiate negSecret123", "negSecret123"),
        ("https://mysecretpass:@example.org/api", "mysecretpass"),
        ("https://:myemptyuserpass@example.org/api", "myemptyuserpass"),
        ("https://mySecretApiToken99@internal/org/repo.git", "mySecretApiToken99"),
        ("Cookie: session_id=abc123def456", "abc123def456"),
        (
            'Cookie: session="abc123def"; csrftoken="xyz789"',
            "abc123def",
        ),
        (
            'Cookie: session="abc123def"; csrftoken="xyz789"',
            "xyz789",
        ),
        (r'"Cookie: \"session=abc\""', "session=abc"),
        (r"\"Cookie: \\\"session=abc\\\"\"", "session=abc"),
        ("Set-Cookie: auth=xyz789secret", "xyz789secret"),
        (r'\\"password\\": \\"doubleDoubleEscaped99\\"', "doubleDoubleEscaped99"),
        ("token=ghr_0123456789abcdefghij12345", "ghr_0123456789abcdefghij12345"),
        ("stripe=rk_live_0123456789abcdef1234", "rk_live_0123456789abcdef1234"),
        ('id_token: "idTokenSecretValue99"', "idTokenSecretValue99"),
        ("DB_PWD=supersecretpwd", "supersecretpwd"),
    ],
)
def test_anonymizer_hardening_redacts_secrets(raw, leaked):
    redacted = redact_secrets(raw)
    assert leaked not in redacted
    assert (SECRET in redacted) or (PRIVATE_KEY in redacted)


def test_anonymizer_preserves_ssh_git_clone_url():
    url = "ssh://git@github.com/org/repo.git"
    assert redact_secrets(url) == url


def test_anonymizer_exact_digest_cookie_nesting_and_midstring_json():
    # 2x json.dumps Digest with escaped inner quote (bs=7 inside value).
    d2 = json.dumps(
        json.dumps(r'Authorization: Digest username="a\"b", response="6629fa"')
    )
    assert redact_secrets(d2) == json.dumps(
        json.dumps("Authorization: Digest [REDACTED_SECRET]")
    )

    # 3x json.dumps Digest and Cookie (outer_bs == 3, d_outer == 2).
    d3 = json.dumps(
        json.dumps(
            json.dumps(r'Authorization: Digest username="a\"b", response="6629fa"')
        )
    )
    assert redact_secrets(d3) == json.dumps(
        json.dumps(json.dumps("Authorization: Digest [REDACTED_SECRET]"))
    )
    c3 = json.dumps(json.dumps(json.dumps('Cookie: session="abc"')))
    assert redact_secrets(c3) == json.dumps(
        json.dumps(json.dumps("Cookie: [REDACTED_SECRET]"))
    )

    # outer_bs == 2 (literal \\ before raw opening quote) -> d_outer == 0.
    c_bs2 = r'\\"Cookie: session=abc"'
    assert redact_secrets(c_bs2) == r'\\"Cookie: [REDACTED_SECRET]"'
    d_bs2 = r'\\"Authorization: Digest username=\"Mufasa\", response=\"6629fa\""'
    assert redact_secrets(d_bs2) == r'\\"Authorization: Digest [REDACTED_SECRET]"'

    # 2x json.dumps Cookie ending in literal backslash (bs == 5 -> backup 1).
    c2_bs = json.dumps(json.dumps("Cookie: session=abc\\"))
    assert redact_secrets(c2_bs) == json.dumps(json.dumps("Cookie: [REDACTED_SECRET]"))

    # Mid-string Cookie and Digest inside JSON objects preserve sibling keys & valid JSON.
    m_cookie = r'{"log": "sent Cookie: session=\"abc123def\"", "next": "keep_me"}'
    r_cookie = redact_secrets(m_cookie)
    assert r_cookie == '{"log": "sent Cookie: [REDACTED_SECRET]", "next": "keep_me"}'
    assert json.loads(r_cookie)["next"] == "keep_me"

    m_digest = r'{"cmd": "Header: Authorization: Digest username=\"Mufasa\", response=\"6629fa\"", "next": "keep_me"}'
    r_digest = redact_secrets(m_digest)
    assert (
        r_digest
        == '{"cmd": "Header: Authorization: Digest [REDACTED_SECRET]", "next": "keep_me"}'
    )
    assert json.loads(r_digest)["next"] == "keep_me"

    # Nested JSON string with mid-string Cookie stays valid double-encoded JSON.
    m_nested = json.dumps(m_cookie)
    r_nested = redact_secrets(m_nested)
    assert json.loads(json.loads(r_nested))["next"] == "keep_me"

    # Empty headers followed by CRLF/LF must NOT cross into the next header line.
    for empty in (
        "Cookie: \r\nX-Other: keep_me",
        "Set-Cookie: \nX-Other: keep_me",
        "Authorization: Digest\r\nHost: example.com",
    ):
        assert redact_secrets(empty) == empty

    # Empty header followed by a later non-empty header must preserve all earlier text.
    assert (
        redact_secrets("Cookie: \nCookie: session=abc")
        == "Cookie: \nCookie: [REDACTED_SECRET]"
    )
    assert (
        redact_secrets(
            'Authorization: Digest \nAuthorization: Digest username="a", response="b"'
        )
        == "Authorization: Digest \nAuthorization: Digest [REDACTED_SECRET]"
    )
    empty_json_cookie = '{"a": "Cookie: ", "b": "Cookie: s=1"}'
    r_empty_json_cookie = redact_secrets(empty_json_cookie)
    assert r_empty_json_cookie == '{"a": "Cookie: ", "b": "Cookie: [REDACTED_SECRET]"}'
    assert json.loads(r_empty_json_cookie) == {
        "a": "Cookie: ",
        "b": "Cookie: [REDACTED_SECRET]",
    }


def test_anonymizer_url_edge_cases_and_linearity():
    assert redact_secrets("https://:@example.org/api") == "https://:@example.org/api"
    assert redact_secrets("http://[::1]:8080/api") == "http://[::1]:8080/api"
    assert (
        redact_secrets("https://example.org/@user/profile")
        == "https://example.org/@user/profile"
    )
    assert (
        redact_secrets("https://:myemptyuserpass@example.org/api")
        == f"https://:{SECRET}@example.org/api"
    )

    # Linearity sanity check: many mid-string headers and long backslash runs.
    many_headers = ",".join(f'{{"k": "Cookie: s=\\"abc{i}\\""}}' for i in range(500))
    long_bs = 'Authorization: Digest username="' + ("\\" * 20_000) + '", response="zz"'
    t0 = time.monotonic()
    res_many = redact_secrets(many_headers)
    res_bs = redact_secrets(long_bs)
    elapsed = time.monotonic() - t0
    assert elapsed < 1.0, f"header redaction too slow: {elapsed:.2f}s"
    assert "abc499" not in res_many
    assert SECRET in res_bs


def test_bounded_memory_storage_noop_timer_start():
    store = BoundedMemoryStorage(max_keys=5)
    store.timer.start()
    store.timer.cancel()
    assert store.timer.is_alive() is True
    store.incr("a", expiry=60)
    assert store.get("a") == 1
    store.decr("a", amount=1)
    assert store.get("a") == 0
    store.clear("a")
    assert store.get_moving_window("a", limit=5, expiry=60)[1] == 0


# --- R5-B #6/#11: NaN/Infinity/RecursionError, NUL strip, empty call.id ------


async def test_llm_exchanges_rejects_nan_infinity_and_deep_nesting(client, db_session):
    await _seed_user(db_session, "nan_u")
    db_session.add(DatasetSettings(user_id="nan_u", recording_enabled=True))
    await db_session.commit()
    client.app.dependency_overrides[get_current_user] = _as_bearer("nan_u")

    for bad_body in (
        '{"id":"e1","x":NaN}',
        '{"id":"e2","x":Infinity}',
        "[" * 2000 + "0" + "]" * 2000,
    ):
        resp = client.post(
            "/api/llm-exchanges",
            content=bad_body,
            headers={"Content-Type": "application/json"},
        )
        assert resp.status_code == 400


def test_dump_sample_sanitizes_non_finite_floats():
    raw = {
        "messages": [{"role": "user", "content": "hi"}],
        "score": math.nan,
        "inf": math.inf,
    }
    dumped = _dump_sample(raw)
    parsed = json.loads(dumped)
    assert parsed["score"] is None
    assert parsed["inf"] is None


def test_strip_nul_and_empty_call_id_issue():
    assert _strip_nul("abc\x00def\x00") == "abcdef"
    issues = static_issues(
        "completed",
        {
            "text": "",
            "toolCalls": [{"id": "   ", "name": "read_file", "arguments": "{}"}],
        },
        [],
    )
    assert INVALID_TOOL_CALL in issues


async def test_exchange_ingest_strips_nul_across_lookups(db_session, monkeypatch):
    from src.schemas.llm_exchange import LlmExchangeOutcomeRequest, LlmExchangeRequest
    from src.services import exchange_ingest
    from src.services.exchange_ingest import record_exchange, record_outcome

    bound_calls: list[tuple] = []
    real_bind = exchange_ingest.bind_recorded_folder

    async def _spy_bind(db, uid, oid, ws_path, tid, parent_tid):
        bound_calls.append((ws_path, tid, parent_tid))
        return await real_bind(db, uid, oid, ws_path, tid, parent_tid)

    monkeypatch.setattr(exchange_ingest, "bind_recorded_folder", _spy_bind)

    await _seed_user(db_session, "nul_u")
    await db_session.commit()

    raw_snap = {
        "id": "ex\x00base",
        "taskId": "task\x00nul",
        "baseId": "\x00",
        "workspacePath": "/tmp/ws\x00dir",
        "parentTaskId": "parent\x00id",
        "sequence": 0,
        "retryAttempt": 0,
        "modelId": "m1",
        "occurredAt": 1_700_000_000_000,
        "status": "completed",
        "request": {
            "system": {"sha256": sha256_hex("sys"), "text": "sys"},
            "tools": {"sha256": sha256_hex("[]"), "text": "[]"},
            "messages": {"keep": 0, "append": [{"role": "user", "content": "hi"}]},
            "messageCount": 1,
            "params": {},
        },
        "response": {"text": "ok"},
    }
    req = LlmExchangeRequest.model_validate(raw_snap)
    assert await record_exchange(db_session, "nul_u", None, raw_snap, req) is True
    # Duplicate check with NUL returns False cleanly.
    assert await record_exchange(db_session, "nul_u", None, raw_snap, req) is False
    # base_id="\x00" becomes None (snapshot), not "", and workspacePath is stripped.
    stored = await db_session.scalar(
        select(LlmExchange).where(
            LlmExchange.user_id == "nul_u", LlmExchange.id == "exbase"
        )
    )
    assert stored is not None
    assert stored.base_id is None
    assert stored.task_id == "tasknul"
    assert stored.workspace_path == "/tmp/wsdir"
    assert bound_calls == [("/tmp/wsdir", "tasknul", "parentid")]
    # base_exists matches stripped id and task_id.
    assert (
        await base_exists(
            db_session,
            "nul_u",
            "ex\x00base",
            task_id="task\x00nul",
            organization_id=None,
        )
        is True
    )
    # record_outcome matches stripped exchange_id and task_id.
    outcome = LlmExchangeOutcomeRequest.model_validate(
        {
            "exchangeId": "ex\x00base",
            "taskId": "task\x00nul",
            "toolResults": [],
        }
    )
    assert await record_outcome(db_session, "nul_u", outcome) is True


# --- R5-B #7: _trajectory merges consecutive user & guards assistant ---------


def test_trajectory_merges_consecutive_user_and_guards_assistant():
    renderer = _TaskRenderer(
        ExportOptions(format="trajectories", anonymize=False),
        anonymizer=None,
        since=None,
    )
    now_dt = datetime.now(timezone.utc)
    ex1 = Exchange(
        id="e1",
        task_id="t1",
        base_id=None,
        sequence=0,
        occurred_at=now_dt,
        model_id="m1",
        provider="p1",
        mode="code",
        workspace_path=None,
        status="completed",
        issues=[],
        retry_attempt=0,
        stored_issues=[],
        system="sys",
        tools=[],
        messages=[
            {"role": "user", "content": "first"},
            {"role": "user", "content": "second"},
        ],
        params={},
        response={"text": "answer 1", "toolCalls": []},
        error=None,
        outcome=None,
        complete=True,
    )
    sample = renderer._trajectory([ex1])
    assert sample is not None
    roles = [m["role"] for m in sample["messages"]]
    assert roles == ["system", "user", "assistant"]
    assert "first\n\nsecond" == sample["messages"][1]["content"]


# --- R5-B #9: nosniff header on dataset downloads ----------------------------


async def test_dataset_downloads_send_nosniff(client, db_session):
    await _seed_user(db_session, "ds_u")
    now = datetime.now(timezone.utc)
    sys_text = "sys"
    tools_text = "[]"
    db_session.add_all(
        [
            LlmBlob(
                user_id="ds_u",
                task_id="t_ds",
                sha256=sha256_hex(sys_text),
                content=sys_text,
            ),
            LlmBlob(
                user_id="ds_u",
                task_id="t_ds",
                sha256=sha256_hex(tools_text),
                content=tools_text,
            ),
            LlmExchange(
                id="ex_ds",
                user_id="ds_u",
                task_id="t_ds",
                sequence=0,
                occurred_at=now,
                status="completed",
                issues="",
                payload=json.dumps(
                    {
                        "request": {
                            "system": {"sha256": sha256_hex(sys_text)},
                            "tools": {"sha256": sha256_hex(tools_text)},
                            "messages": {
                                "keep": 0,
                                "append": [{"role": "user", "content": "hi"}],
                            },
                            "messageCount": 1,
                            "params": {},
                        },
                        "response": {"text": "ok"},
                    }
                ),
            ),
        ]
    )
    await db_session.commit()
    _override_web_user(client.app, user_id="ds_u")

    r_exp = client.get("/app/dataset/export.jsonl")
    assert r_exp.status_code == 200
    assert r_exp.headers.get("x-content-type-options") == "nosniff"

    r_task = client.get("/app/dataset/tasks/t_ds.jsonl")
    assert r_task.status_code == 200
    assert r_task.headers.get("x-content-type-options") == "nosniff"


# --- R5-B #10: retention plan_sweep accumulates (+=) -------------------------


async def test_retention_plan_sweep_accumulates_without_overwriting(db_session):
    await _seed_user(db_session, "ret_u")
    old = datetime.now(timezone.utc) - timedelta(days=90)
    db_session.add(Task(id="t_old", user_id="ret_u", updated_at=old))
    db_session.add(
        ErrorReport(
            id="er_task",
            user_id="ret_u",
            task_id="t_old",
            category="api_error",
            summary="s",
            signature="sig1",
            occurred_at=old,
            created_at=datetime.now(timezone.utc),
            payload="aaaa",
        )
    )
    db_session.add(
        ErrorReport(
            id="er_age",
            user_id="ret_u",
            task_id=None,
            category="api_error",
            summary="s2",
            signature="sig2",
            occurred_at=old,
            created_at=old,
            payload="bbbbbb",
        )
    )
    db_session.add(
        TelemetryEvent(
            id="evt_age",
            user_id="ret_u",
            event_type="Task Message",
            created_at=old,
            properties="cc",
        )
    )
    await db_session.commit()

    policy = RetentionPolicy(
        user_id="ret_u",
        enabled=True,
        max_age_days=30,
        purge_telemetry=True,
        telemetry_max_age_days=30,
        keep_shared=False,
    )
    plan = await plan_sweep(db_session, "ret_u", policy, measure_size=True)
    assert plan.report_count == 2
    assert plan.event_count == 2  # 1 telemetry event + 1 aged error report
    assert plan.event_bytes == 4 + 2 + 6  # er_task + evt_age + er_age


# --- R5-D M1: alert_banners_for_user skipped on non-HTML/polled routes -------


@pytest.mark.parametrize(
    "path",
    [
        "/app/attention",
        "/app/tasks/t_b1/images?ts=1&path=a.png",
        "/app/tasks/t_b1/export/handoff.md",
        "/app/tasks/t_b1/export/skill-draft.md",
        "/app/diagnostics/report.md",
        "/app/diagnostics/problems/deadbeef/brief.md",
        "/app/dataset/export.jsonl",
        "/app/dataset/tasks/t_b1.jsonl",
    ],
)
async def test_alert_banners_skipped_on_non_html_routes(
    client, db_session, monkeypatch, path
):
    await _seed_user(db_session, "b1_u")
    db_session.add(Task(id="t_b1", user_id="b1_u"))
    await db_session.commit()
    called = False

    async def _spy(*_args, **_kwargs):
        nonlocal called
        called = True
        return []

    monkeypatch.setattr(web_page, "alert_banners_for_user", _spy)
    _override_web_user(client.app, user_id="b1_u")
    client.get(path)
    assert called is False


# --- R5-D M2/M3/L7: indexes declared on models -------------------------------


def test_r5_perf_indexes_present_on_models():
    assert "ix_usage_rollup_org_event_quarter" in {
        idx.name for idx in UsageRollup.__table__.indexes
    }
    assert "ix_session_cards_author_id" in {
        idx.name for idx in SessionCard.__table__.indexes
    }
    assert "ix_tasks_project_updated" in {idx.name for idx in Task.__table__.indexes}


# --- R5-A L1: POST /app/sessions enforces capped_request ---------------------


async def test_start_session_uses_capped_request(client, db_session, monkeypatch):
    await _seed_user(db_session, "cap_u")
    await db_session.commit()
    _override_web_user(client.app, user_id="cap_u")

    seen_limits: list[int] = []
    real_capped = web_projects.capped_request

    def _spy(request, limit):
        seen_limits.append(limit)
        return real_capped(request, limit)

    monkeypatch.setattr(web_projects, "capped_request", _spy)
    client.post("/app/sessions", data={"project": "missing", "text": "hello"})
    assert seen_limits == [web_projects.MAX_SESSION_REQUEST_BYTES]
