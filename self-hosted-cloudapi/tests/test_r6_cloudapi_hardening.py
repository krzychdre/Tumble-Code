"""Regression tests for Round-6 Cloud API hardening (fix/audit-r6-cloudapi-hardening).

Always uses ``client.app.dependency_overrides`` (never module-level
``from src.main import app``) so tests survive app reloads in other modules.
"""

from __future__ import annotations

import json
import time
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.dependencies import get_current_user
from src.middleware.rate_limit import BoundedMemoryStorage
from src.models.budget import SpendBudget
from src.models.error_report import ErrorReport
from src.models.event import TelemetryEvent, UsageRollup, quarter_of
from src.models.llm_exchange import LlmBlob, LlmExchange
from src.models.organization import Membership, Organization
from src.models.project import Project
from src.models.retention import RetentionPolicy
from src.models.settings import OrganizationSettings
from src.models.task import Task
from src.models.user import User
from src.services import dataset_overview as dataset_overview_mod
from src.services import retention_service
from src.services.anonymizer import SECRET, redact_secrets
from src.services.budgets import (
    alert_banners_for_user,
    list_user_budgets_with_status,
)
from src.services.exchange_ingest import sha256_hex
from src.services.organizations import ROLE_ADMIN, ROLE_MEMBER
from src.services.retention_service import apply_sweep, plan_sweep
from src.services.task_access import (
    VISIBILITY_ADMINS_AND_CREATOR,
    VISIBILITY_ALL,
    VISIBILITY_CREATOR,
    VISIBILITY_FULL_LOCKDOWN,
    VISIBILITY_LIST_ONLY,
)
from src.services.telemetry_vocab import LLM_COMPLETION_EVENT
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


def _dumps_n(value: object, depth: int) -> str:
    raw = json.dumps(value)
    for _ in range(depth):
        raw = json.dumps(raw)
    return raw


def _loads_n(raw: str, depth: int) -> object:
    value: object = raw
    for _ in range(depth + 1):
        assert isinstance(value, str)
        value = json.loads(value)
    return value


# --- R6-A-2: JSON-stringified Authorization headers & deep json.dumps --------


@pytest.mark.parametrize("depth", [0, 1, 2, 3])
@pytest.mark.parametrize(
    ("auth_value", "leaked", "expected_auth"),
    [
        (
            'Digest username="alice", response="deadbeef1234"',
            "deadbeef1234",
            f"Digest {SECRET}",
        ),
        ("Bearer sk-123456", "sk-123456", f"Bearer {SECRET}"),
        ("Basic dXNlcjpwYXNz", "dXNlcjpwYXNz", f"Basic {SECRET}"),
        ("Token mytok123456", "mytok123456", f"Token {SECRET}"),
        ("ApiKey mykey987654", "mykey987654", f"ApiKey {SECRET}"),
    ],
)
def test_anonymizer_json_authorization_headers_nested(
    depth, auth_value, leaked, expected_auth
):
    payload = {"Authorization": auth_value, "next": "keep"}
    encoded = _dumps_n(payload, depth)
    redacted = redact_secrets(encoded)
    assert leaked not in redacted
    decoded = _loads_n(redacted, depth)
    assert decoded == {"Authorization": expected_auth, "next": "keep"}


def test_anonymizer_single_quoted_and_mixed_json_headers():
    py_dict = (
        "{'Authorization': 'Digest username=\"alice\", response=\"deadbeef1234\"', "
        "'next': 'keep'}"
    )
    redacted = redact_secrets(py_dict)
    assert "deadbeef1234" not in redacted
    assert redacted == f"{{'Authorization': 'Digest {SECRET}', 'next': 'keep'}}"

    mixed = {
        "Authorization": 'Digest username="alice", response="deadbeef1234"',
        "log": 'Cookie: session="abc123def"',
        "next": "keep",
    }
    for depth in (0, 1):
        encoded = _dumps_n(mixed, depth)
        out = redact_secrets(encoded)
        assert "deadbeef1234" not in out
        assert "abc123def" not in out
        assert _loads_n(out, depth) == {
            "Authorization": f"Digest {SECRET}",
            "log": f"Cookie: {SECRET}",
            "next": "keep",
        }


@pytest.mark.parametrize("depth", [0, 1, 2, 3, 4])
def test_anonymizer_deep_json_dumps_quoted_secret_pairs(depth):
    encoded = _dumps_n({"api_key": "secret123456789", "next": "keep"}, depth)
    redacted = redact_secrets(encoded)
    assert "secret123456789" not in redacted
    assert _loads_n(redacted, depth) == {"api_key": SECRET, "next": "keep"}


def test_anonymizer_preserves_placeholders_and_stays_linear():
    assert redact_secrets('{"api_key": "string"}') == '{"api_key": "string"}'
    assert (
        redact_secrets('{"password": "<your-password>"}')
        == '{"password": "<your-password>"}'
    )
    assert (
        redact_secrets('{"Authorization": "Basic dXNlcjpwYXNz\\nnext"}')
        != '{"Authorization": "Basic dXNlcjpwYXNz\\nnext"}'
    )

    evil_bs = ("\\" * 500) + '"api_key": ' + ("\\" * 500) + '"secret123456789"'
    unclosed = ('password: "' + ("a" * 200)) * 100
    many_json = ",".join(
        _dumps_n({"Authorization": f"Token tok{i}secret", "next": "keep"}, 1)
        for i in range(200)
    )
    t0 = time.monotonic()
    redact_secrets(evil_bs)
    redact_secrets(unclosed)
    res_many = redact_secrets(many_json)
    elapsed = time.monotonic() - t0
    assert elapsed < 1.0, f"anonymizer too slow: {elapsed:.2f}s"
    assert "tok199secret" not in res_many


def test_anonymizer_json_escaped_newlines_header_boundaries():
    # Repro 1: Token must stop before JSON-escaped \n and keep trailing headers.
    repro1 = '{"Authorization": "Token secretA123\\nX-Keep: yes"}'
    assert (
        redact_secrets(repro1) == f'{{"Authorization": "Token {SECRET}\\nX-Keep: yes"}}'
    )
    assert json.loads(redact_secrets(repro1)) == {
        "Authorization": f"Token {SECRET}\nX-Keep: yes"
    }

    # Repro 2a: Token followed by \r\n + Digest inside a JSON string.
    repro2a = (
        '{"headers": "Authorization: Token secretA123\\r\\n'
        'Authorization: Digest username=\\"u\\", response=\\"r12345\\""}'
    )
    out2a = redact_secrets(repro2a)
    assert "secretA123" not in out2a
    assert "r12345" not in out2a
    assert json.loads(out2a) == {
        "headers": f"Authorization: Token {SECRET}\r\nAuthorization: Digest {SECRET}"
    }

    # Repro 2b: Basic followed by \r\n + Digest inside a JSON string.
    repro2b = (
        '{"headers": "Authorization: Basic dXNlcjpwYXNz\\r\\n'
        'Authorization: Digest username=\\"u\\", response=\\"r12345\\""}'
    )
    out2b = redact_secrets(repro2b)
    assert "dXNlcjpwYXNz" not in out2b
    assert "r12345" not in out2b
    assert json.loads(out2b) == {
        "headers": f"Authorization: Basic {SECRET}\r\nAuthorization: Digest {SECRET}"
    }

    # 1x json.dumps (double-encoded) preserves exact JSON structure.
    for raw, expected in (
        (
            repro1,
            {"Authorization": f"Token {SECRET}\nX-Keep: yes"},
        ),
        (
            repro2a,
            {
                "headers": (
                    f"Authorization: Token {SECRET}\r\nAuthorization: Digest {SECRET}"
                )
            },
        ),
        (
            repro2b,
            {
                "headers": (
                    f"Authorization: Basic {SECRET}\r\nAuthorization: Digest {SECRET}"
                )
            },
        ),
    ):
        nested = json.dumps(raw)
        redacted = redact_secrets(nested)
        assert json.loads(json.loads(redacted)) == expected

    # Cookie and quoted secret pairs after JSON-escaped \r\n.
    cookie_nl = '{"h": "X-Foo: 1\\r\\nCookie: sid=abc123def\\r\\nX-Keep: yes"}'
    assert json.loads(redact_secrets(cookie_nl)) == {
        "h": f"X-Foo: 1\r\nCookie: {SECRET}\r\nX-Keep: yes"
    }
    pair_nl = '{"h": "foo\\r\\napi_key=\\"secretVal12345\\""}'
    assert json.loads(redact_secrets(pair_nl)) == {"h": f'foo\r\napi_key="{SECRET}"'}

    # Digest unquoted token followed by JSON-escaped \r\n keeps trailing header.
    digest_nl = '{"h": "Authorization: Digest tok12345\\r\\nX-Keep: yes"}'
    assert json.loads(redact_secrets(digest_nl)) == {
        "h": f"Authorization: Digest {SECRET}\r\nX-Keep: yes"
    }

    # Literal even backslashes before 'n' in plain text are NOT an escaped newline.
    literal_bs = r"foo\\nAuthorization: Basic dXNlcjpwYXNz"
    assert redact_secrets(literal_bs) == literal_bs


# --- R6-A-5: org budget visibility respects OrganizationSettings -------------


@pytest.mark.parametrize(
    ("visibility", "allow_members", "viewer_role", "expect_visible"),
    [
        (VISIBILITY_FULL_LOCKDOWN, True, ROLE_ADMIN, False),
        (VISIBILITY_FULL_LOCKDOWN, True, ROLE_MEMBER, False),
        (VISIBILITY_CREATOR, True, ROLE_ADMIN, False),
        (VISIBILITY_CREATOR, True, ROLE_MEMBER, False),
        (VISIBILITY_ADMINS_AND_CREATOR, True, ROLE_ADMIN, True),
        (VISIBILITY_ADMINS_AND_CREATOR, True, ROLE_MEMBER, False),
        (VISIBILITY_LIST_ONLY, False, ROLE_ADMIN, False),
        (VISIBILITY_LIST_ONLY, False, ROLE_MEMBER, False),
        (VISIBILITY_LIST_ONLY, True, ROLE_MEMBER, True),
        (VISIBILITY_ALL, False, ROLE_ADMIN, False),
        (VISIBILITY_ALL, False, ROLE_MEMBER, False),
        (VISIBILITY_ALL, True, ROLE_MEMBER, True),
    ],
)
async def test_org_budgets_and_alerts_enforce_org_visibility_policy(
    client, db_session, visibility, allow_members, viewer_role, expect_visible
):
    await _seed_user(db_session, "b_owner")
    await _seed_user(db_session, "b_viewer")
    org_id = "r6_budget_org"
    proj_id = "r6_budget_proj"
    db_session.add(Organization(id=org_id, name="Restricted Budget Org"))
    db_session.add(
        OrganizationSettings(
            organization_id=org_id,
            workspace_task_visibility=visibility,
            allow_members_view_all_tasks=allow_members,
        )
    )
    db_session.add(
        Membership(user_id="b_owner", organization_id=org_id, role=ROLE_MEMBER)
    )
    db_session.add(
        Membership(user_id="b_viewer", organization_id=org_id, role=viewer_role)
    )
    db_session.add(
        Project(
            id=proj_id,
            tenant_id=org_id,
            organization_id=org_id,
            user_id="b_owner",
            key="secret-proj",
            name="SECRET_PROJECT_NAME",
        )
    )
    db_session.add(
        Task(
            id="b_task_owner",
            user_id="b_owner",
            organization_id=org_id,
            project_id=proj_id,
        )
    )
    await db_session.flush()
    now = datetime.now(timezone.utc)
    db_session.add(
        UsageRollup(
            user_id="b_owner",
            organization_id=org_id,
            task_id="b_task_owner",
            event_type=LLM_COMPLETION_EVENT,
            quarter=quarter_of(now),
            names_key="k_r6_org_budget",
            client_kind="vscode",
            input_tokens=100,
            output_tokens=50,
            cache_read_tokens=0,
            cache_write_tokens=0,
            cost=95.0,
            duration_ms=1000,
            events=1,
            unreported=0,
            first_at=now,
        )
    )
    await db_session.flush()
    db_session.add_all(
        [
            SpendBudget(
                id="org_bgt_1",
                user_id="b_owner",
                organization_id=org_id,
                project_id=proj_id,
                period="monthly",
                limit_microusd=100_000_000,
                warn_pct=80,
                enabled=True,
            ),
            SpendBudget(
                id="personal_bgt_1",
                user_id="b_viewer",
                period="monthly",
                limit_microusd=50_000_000,
                warn_pct=80,
                enabled=True,
            ),
        ]
    )
    await db_session.commit()

    evals = await list_user_budgets_with_status(
        db_session, "b_viewer", include_disabled=False
    )
    banners = await alert_banners_for_user(db_session, "b_viewer")
    eval_ids = {e.budget.id for e in evals}
    banner_ids = {e.budget.id for e in banners}

    assert "personal_bgt_1" in eval_ids
    if expect_visible:
        assert "org_bgt_1" in eval_ids
        assert "org_bgt_1" in banner_ids
    else:
        assert "org_bgt_1" not in eval_ids
        assert "org_bgt_1" not in banner_ids

    client.app.dependency_overrides[get_current_user] = _as_bearer("b_viewer", org_id)
    resp = client.get("/api/budgets/summary")
    assert resp.status_code == 200
    body = resp.json()
    ids = {b["id"] for b in body["budgets"]}
    assert "personal_bgt_1" in ids
    if expect_visible:
        assert "org_bgt_1" in ids
    else:
        assert "org_bgt_1" not in ids
        assert "SECRET_PROJECT_NAME" not in resp.text
        assert "95000000" not in resp.text
        assert body["hasWarning"] is False
        assert body["hasExceeded"] is False


async def test_org_budgets_missing_settings_unknown_mode_and_multi_org(db_session):
    await _seed_user(db_session, "mo_owner")
    await _seed_user(db_session, "mo_viewer")
    db_session.add_all(
        [
            Organization(id="org_default", name="Default Org"),
            Organization(id="org_unknown", name="Unknown Org"),
            Organization(id="org_a_admin", name="Admin Org"),
            Organization(id="org_b_member", name="Member Org"),
        ]
    )
    await db_session.flush()
    db_session.add_all(
        [
            # org_default intentionally has NO OrganizationSettings row (defaults visible).
            OrganizationSettings(
                organization_id="org_unknown",
                workspace_task_visibility="future-unknown-mode",
                allow_members_view_all_tasks=True,
            ),
            OrganizationSettings(
                organization_id="org_a_admin",
                workspace_task_visibility=VISIBILITY_ADMINS_AND_CREATOR,
                allow_members_view_all_tasks=True,
            ),
            OrganizationSettings(
                organization_id="org_b_member",
                workspace_task_visibility=VISIBILITY_ADMINS_AND_CREATOR,
                allow_members_view_all_tasks=True,
            ),
            Membership(
                user_id="mo_viewer", organization_id="org_default", role=ROLE_MEMBER
            ),
            Membership(
                user_id="mo_viewer", organization_id="org_unknown", role=ROLE_ADMIN
            ),
            Membership(
                user_id="mo_viewer", organization_id="org_a_admin", role=ROLE_ADMIN
            ),
            Membership(
                user_id="mo_viewer", organization_id="org_b_member", role=ROLE_MEMBER
            ),
        ]
    )
    await db_session.flush()
    for oid in ("org_default", "org_unknown", "org_a_admin", "org_b_member"):
        db_session.add(
            SpendBudget(
                id=f"bgt_{oid}",
                user_id="mo_owner",
                organization_id=oid,
                period="monthly",
                limit_microusd=100_000_000,
                warn_pct=80,
                enabled=True,
            )
        )
    await db_session.commit()

    evals = await list_user_budgets_with_status(
        db_session, "mo_viewer", include_disabled=False
    )
    visible_ids = {e.budget.id for e in evals}
    assert visible_ids == {"bgt_org_default", "bgt_org_a_admin"}


# --- R6-B-1: BoundedMemoryStorage separates expiry sweep & headroom eviction -


def test_bounded_memory_storage_evicts_with_headroom_without_resetting_prune():
    store = BoundedMemoryStorage(max_keys=100)
    assert store.timer.__class__.__name__ == "_NoopTimer"
    initial_last_prune = store._last_prune

    # Fill events to capacity: no eviction yet.
    for i in range(100):
        store.acquire_entry(f"ev:{i}", limit=10, expiry=60)
    assert len(store.events) == 100
    assert store._last_prune == initial_last_prune

    # 101st key inserts (prune runs before insert), bringing len to 101.
    store.acquire_entry("ev:100", limit=10, expiry=60)
    assert len(store.events) == 101
    # Next call evicts down to 90% headroom (target=90) then inserts -> 91.
    store.acquire_entry("ev:101", limit=10, expiry=60)
    assert len(store.events) == 91
    # Capacity eviction must NOT advance _last_prune.
    assert store._last_prune == initial_last_prune

    # Next 9 unique keys stay within capacity without triggering eviction.
    for i in range(102, 111):
        store.acquire_entry(f"ev:{i}", limit=10, expiry=60)
    assert len(store.events) == 100
    assert store._last_prune == initial_last_prune

    # Same headroom behavior for storage.
    for i in range(100):
        store.incr(f"st:{i}", expiry=60)
    assert len(store.storage) == 100
    store.incr("st:100", expiry=60)
    assert len(store.storage) == 101
    store.incr("st:101", expiry=60)
    assert len(store.storage) == 91
    assert store._last_prune == initial_last_prune

    # Periodic expiry sweep runs independently when >=60s elapsed.
    store.incr("expired_key", expiry=0.001)
    time.sleep(0.01)
    store._last_prune = time.monotonic() - 61
    store._prune_if_needed()
    assert "expired_key" not in store.storage
    assert store._last_prune > initial_last_prune


# --- R6-B-2: dataset_overview.recorded_tasks fetches only 1 row per task -----


async def test_recorded_tasks_returns_at_most_one_model_row_per_task(
    db_session, monkeypatch
):
    await _seed_user(db_session, "ov_u")
    base = datetime(2026, 1, 10, 12, 0, tzinfo=timezone.utc)
    # Two tasks, 5 exchanges each; tie on occurred_at resolved by sequence desc.
    for tid, latest_model in (("t1", "model-t1-latest"), ("t2", "model-t2-latest")):
        for seq in range(5):
            db_session.add(
                LlmExchange(
                    id=f"{tid}_ex_{seq}",
                    user_id="ov_u",
                    task_id=tid,
                    sequence=seq,
                    occurred_at=base if seq >= 3 else base - timedelta(minutes=10),
                    model_id=latest_model if seq == 4 else f"old-model-{seq}",
                    status="completed",
                    issues="",
                    payload="{}",
                )
            )
    await db_session.commit()

    # Deterministic tie-breaker on id.desc() when occurred_at and sequence match.
    db_session.add_all(
        [
            LlmExchange(
                id="t1_ex_4_a",
                user_id="ov_u",
                task_id="t1",
                sequence=4,
                occurred_at=base,
                model_id="model-tie-a",
                status="completed",
                issues="",
                payload="{}",
            ),
            LlmExchange(
                id="t1_ex_4_z",
                user_id="ov_u",
                task_id="t1",
                sequence=4,
                occurred_at=base,
                model_id="model-tie-z",
                status="completed",
                issues="",
                payload="{}",
            ),
        ]
    )
    await db_session.commit()

    window_row_counts: list[int] = []
    real_execute = db_session.execute

    async def _spy_execute(stmt, *args, **kwargs):
        res = await real_execute(stmt, *args, **kwargs)
        sql = str(stmt).lower()
        if "row_number()" in sql:
            rows = res.all()
            window_row_counts.append(len(rows))

            class _FakeResult:
                def all(self):
                    return rows

            return _FakeResult()
        return res

    monkeypatch.setattr(db_session, "execute", _spy_execute)
    result = await dataset_overview_mod.recorded_tasks(
        db_session, "ov_u", "all", None, 1
    )
    assert window_row_counts == [2]  # Exactly 1 row per task, NOT 12.
    by_task = {row["task_id"]: row["model"] for row in result["rows"]}
    assert by_task == {"t1": "model-tie-z", "t2": "model-t2-latest"}


# --- R6-B-3: retention plan_sweep excludes task-linked aged error reports ----


async def test_retention_plan_and_apply_never_double_count_task_reports(db_session):
    await _seed_user(db_session, "r6_ret_u")
    now = datetime(2026, 6, 1, 12, 0, tzinfo=timezone.utc)
    old = now - timedelta(days=90)
    db_session.add_all(
        [
            Task(id="t_old", user_id="r6_ret_u", updated_at=old),
            Task(id="t_new", user_id="r6_ret_u", updated_at=now),
            ErrorReport(
                id="er_task_old",
                user_id="r6_ret_u",
                task_id="t_old",
                category="api_error",
                summary="s1",
                signature="sig1",
                occurred_at=old,
                created_at=old,
                payload="1234",  # 4 bytes
            ),
            ErrorReport(
                id="er_task_new",
                user_id="r6_ret_u",
                task_id="t_old",
                category="api_error",
                summary="s2",
                signature="sig2",
                occurred_at=now,
                created_at=now,
                payload="12345",  # 5 bytes
            ),
            ErrorReport(
                id="er_standalone",
                user_id="r6_ret_u",
                task_id=None,
                category="api_error",
                summary="s3",
                signature="sig3",
                occurred_at=old,
                created_at=old,
                payload="123456",  # 6 bytes
            ),
            ErrorReport(
                id="er_kept_old",
                user_id="r6_ret_u",
                task_id="t_new",
                category="api_error",
                summary="s4",
                signature="sig4",
                occurred_at=old,
                created_at=old,
                payload="1234567",  # 7 bytes
            ),
            TelemetryEvent(
                id="evt_old",
                user_id="r6_ret_u",
                event_type="Task Message",
                created_at=old,
                properties="12",  # 2 bytes
            ),
        ]
    )
    policy = RetentionPolicy(
        user_id="r6_ret_u",
        enabled=True,
        max_age_days=30,
        purge_telemetry=True,
        telemetry_max_age_days=30,
        keep_shared=False,
    )
    db_session.add(policy)
    await db_session.commit()

    plan = await plan_sweep(db_session, "r6_ret_u", policy, now=now, measure_size=True)
    assert plan.task_ids == ["t_old"]
    assert plan.report_count == 4  # er_task_old counted ONCE
    assert plan.event_count == 3  # evt_old + er_standalone + er_kept_old
    assert plan.event_bytes == 4 + 5 + 6 + 7 + 2

    applied = await apply_sweep(db_session, "r6_ret_u", policy, now=now)
    assert applied.event_count == 3
    assert policy.last_deleted_tasks == 1
    assert policy.last_deleted_events == 3
    remaining_reports = list((await db_session.scalars(select(ErrorReport.id))).all())
    assert remaining_reports == []


async def test_retention_plan_sweep_chunked_exclusion(db_session, monkeypatch):
    monkeypatch.setattr(retention_service, "IN_CHUNK", 2)
    await _seed_user(db_session, "r6_chunk_u")
    now = datetime(2026, 6, 1, 12, 0, tzinfo=timezone.utc)
    old = now - timedelta(days=90)
    for i in range(5):
        tid = f"tc_{i}"
        db_session.add(Task(id=tid, user_id="r6_chunk_u", updated_at=old))
        db_session.add(
            ErrorReport(
                id=f"erc_{i}",
                user_id="r6_chunk_u",
                task_id=tid,
                category="api_error",
                summary="s",
                signature=f"sig_{i}",
                occurred_at=old,
                created_at=old,
                payload="abcd",  # 4 bytes each
            )
        )
    db_session.add(
        ErrorReport(
            id="erc_null",
            user_id="r6_chunk_u",
            task_id=None,
            category="api_error",
            summary="null",
            signature="sig_null",
            occurred_at=old,
            created_at=old,
            payload="xyz",  # 3 bytes
        )
    )
    policy = RetentionPolicy(
        user_id="r6_chunk_u",
        enabled=True,
        max_age_days=30,
        purge_telemetry=True,
        telemetry_max_age_days=30,
        keep_shared=False,
    )
    await db_session.commit()

    overlap_queries = 0
    real_execute = db_session.execute

    async def _spy_execute(stmt, *args, **kwargs):
        nonlocal overlap_queries
        sql = str(stmt).lower()
        if (
            "from error_reports" in sql
            and "error_reports.created_at <" in sql
            and "error_reports.task_id in" in sql
        ):
            overlap_queries += 1
        return await real_execute(stmt, *args, **kwargs)

    monkeypatch.setattr(db_session, "execute", _spy_execute)
    plan = await plan_sweep(
        db_session, "r6_chunk_u", policy, now=now, measure_size=True
    )
    assert len(plan.task_ids) == 5
    assert overlap_queries == 3  # ceil(5 / IN_CHUNK=2) == 3
    assert plan.report_count == 6  # 5 task-linked + 1 null
    assert plan.event_count == 1  # only erc_null
    assert plan.event_bytes == 5 * 4 + 3


# --- R6-B-4: dataset_audit releases DB transaction between tasks -------------


async def test_dataset_audit_rolls_back_after_task_ids_and_each_load(
    client, db_session, monkeypatch
):
    await _seed_user(db_session, "r6_audit_u")
    now = datetime.now(timezone.utc)
    sys_text = "sys"
    tools_text = "[]"
    for tid in ("ta_1", "ta_2"):
        db_session.add_all(
            [
                LlmBlob(
                    user_id="r6_audit_u",
                    task_id=tid,
                    sha256=sha256_hex(sys_text),
                    content=sys_text,
                ),
                LlmBlob(
                    user_id="r6_audit_u",
                    task_id=tid,
                    sha256=sha256_hex(tools_text),
                    content=tools_text,
                ),
                LlmExchange(
                    id=f"ex_{tid}",
                    user_id="r6_audit_u",
                    task_id=tid,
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
                                    "append": [
                                        {
                                            "role": "user",
                                            "content": "email me at alice@corp.io",
                                        }
                                    ],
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

    events: list[str] = []
    from src.routers import web_dataset

    real_task_ids = web_dataset.task_ids
    real_load_task = web_dataset.load_task
    real_rollback = AsyncSession.rollback

    async def _spy_task_ids(*args, **kwargs):
        events.append("task_ids")
        return await real_task_ids(*args, **kwargs)

    async def _spy_load_task(*args, **kwargs):
        events.append("load_task")
        return await real_load_task(*args, **kwargs)

    async def _spy_rollback(self, *args, **kwargs):
        events.append("rollback")
        return await real_rollback(self, *args, **kwargs)

    monkeypatch.setattr(web_dataset, "task_ids", _spy_task_ids)
    monkeypatch.setattr(web_dataset, "load_task", _spy_load_task)
    monkeypatch.setattr(AsyncSession, "rollback", _spy_rollback)
    _override_web_user(client.app, user_id="r6_audit_u")

    resp = client.get("/app/dataset/audit")
    assert resp.status_code == 200
    assert events[:6] == [
        "task_ids",
        "rollback",
        "load_task",
        "rollback",
        "load_task",
        "rollback",
    ]


async def test_dataset_audit_renders_active_budget_alerts_after_rollback(
    client, db_session
):
    await _seed_user(db_session, "r6_alert_u")
    org_id = "r6_alert_org"
    db_session.add(Organization(id=org_id, name="Alert Org"))
    await db_session.flush()
    db_session.add(
        Membership(user_id="r6_alert_u", organization_id=org_id, role=ROLE_ADMIN)
    )
    now = datetime.now(timezone.utc)
    sys_text = "sys"
    tools_text = "[]"
    db_session.add_all(
        [
            UsageRollup(
                user_id="r6_alert_u",
                organization_id=org_id,
                task_id="ta_alert",
                event_type=LLM_COMPLETION_EVENT,
                quarter=quarter_of(now),
                names_key="k_r6_audit_alert",
                client_kind="vscode",
                input_tokens=100,
                output_tokens=50,
                cache_read_tokens=0,
                cache_write_tokens=0,
                cost=90.0,
                duration_ms=1000,
                events=1,
                unreported=0,
                first_at=now,
            ),
            SpendBudget(
                id="bgt_alert_personal",
                user_id="r6_alert_u",
                period="monthly",
                limit_microusd=50_000_000,
                warn_pct=80,
                enabled=True,
            ),
            SpendBudget(
                id="bgt_alert_org",
                user_id="r6_alert_u",
                organization_id=org_id,
                period="monthly",
                limit_microusd=100_000_000,
                warn_pct=80,
                enabled=True,
            ),
            LlmBlob(
                user_id="r6_alert_u",
                task_id="ta_alert",
                sha256=sha256_hex(sys_text),
                content=sys_text,
            ),
            LlmBlob(
                user_id="r6_alert_u",
                task_id="ta_alert",
                sha256=sha256_hex(tools_text),
                content=tools_text,
            ),
            LlmExchange(
                id="ex_ta_alert",
                user_id="r6_alert_u",
                task_id="ta_alert",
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

    _override_web_user(client.app, user_id="r6_alert_u")
    resp = client.get("/app/dataset/audit")
    assert resp.status_code == 200
    assert "Personal (Monthly)" in resp.text
    assert "Alert Org (Monthly)" in resp.text
    assert "/app/settings#budgets" in resp.text
    assert f"/app/organizations/{org_id}/settings#budgets" in resp.text
