"""Tests for Feature F6: Model Scorecard & Spend Budgets."""

from __future__ import annotations

import logging
import sqlite3
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest
from sqlalchemy import select

from src.auth.web_session import get_web_user_optional
from src.dependencies import get_current_user
from src.models.budget import SpendBudget
from src.models.event import TelemetryEvent
from src.models.organization import Membership, Organization
from src.models.project import SCOPE_MEMBERS, SCOPE_NONE, Project
from src.models.task import Task
from src.models.user import User
from src.services.budgets import (
    BudgetValidationError,
    parse_limit_microusd,
    parse_period,
    parse_warn_pct,
)
from src.services.model_scorecard import compute_model_scorecard
from src.services.organizations import ROLE_ADMIN, ROLE_MEMBER
from src.services.telemetry_service import add_to_rollup

PROJECT_DIR = Path(__file__).resolve().parent.parent


async def _seed_user(db, user_id: str, email: str | None = None) -> User:
    user = User(
        id=user_id,
        authentik_id=f"ak_{user_id}",
        email=email or f"{user_id}@example.com",
        first_name=user_id,
        last_name="Test",
    )
    db.add(user)
    await db.flush()
    return user


async def _seed_org(db, org_id: str, name: str) -> Organization:
    org = Organization(id=org_id, name=name, slug=org_id)
    db.add(org)
    await db.flush()
    return org


async def _add_member(db, org_id: str, user_id: str, role: str) -> Membership:
    mem = Membership(user_id=user_id, organization_id=org_id, role=role)
    db.add(mem)
    await db.flush()
    return mem


async def _seed_project(
    db,
    project_id: str,
    *,
    user_id: str,
    organization_id: str | None = None,
    name: str | None = None,
    recall_scope: str = SCOPE_NONE,
) -> Project:
    proj = Project(
        id=project_id,
        tenant_id=organization_id or user_id,
        organization_id=organization_id,
        user_id=user_id,
        key=f"github.com/test/{project_id}",
        name=name or project_id,
        recall_scope=recall_scope,
    )
    db.add(proj)
    await db.flush()
    return proj


async def _add_rollup_event(
    db,
    *,
    user_id: str,
    task_id: str,
    model_id: str,
    cost: float,
    organization_id: str | None = None,
    input_tokens: int = 1000,
    output_tokens: int = 200,
    cache_read_tokens: int = 500,
    cache_write_tokens: int = 100,
    duration_ms: int = 2000,
    at: datetime | None = None,
) -> None:
    when = at or datetime.now(timezone.utc)
    event = TelemetryEvent(
        user_id=user_id,
        organization_id=organization_id,
        event_type="LLM Completion",
        task_id=task_id,
        client_kind="vscode",
        model_id=model_id,
        provider="anthropic",
        mode="code",
        completion_kind="task",
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cache_read_tokens=cache_read_tokens,
        cache_write_tokens=cache_write_tokens,
        cost=cost,
        duration_ms=duration_ms,
        usage_reported=True,
        created_at=when,
    )
    await add_to_rollup(db, event)


def _as_web_user(app, user_id: str, email: str | None = None) -> None:
    app.dependency_overrides[get_web_user_optional] = lambda: {
        "user_id": user_id,
        "session_id": f"sess_{user_id}",
        "email": email or f"{user_id}@example.com",
        "name": user_id,
        "image_url": None,
    }


def _as_bearer_user(app, user_id: str, org_id: str | None = None) -> None:
    app.dependency_overrides[get_current_user] = lambda: {
        "user_id": user_id,
        "org_id": org_id,
        "token_type": "auth",
    }


def _assert_no_nulls(payload) -> None:
    if isinstance(payload, dict):
        for k, v in payload.items():
            assert v is not None, f"Unexpected JSON null at key {k!r}"
            _assert_no_nulls(v)
    elif isinstance(payload, list):
        for item in payload:
            _assert_no_nulls(item)


# --- Validation unit tests ----------------------------------------------------


@pytest.mark.parametrize(
    "bad_limit",
    [
        "0",
        "-1",
        "-0.01",
        "NaN",
        "nan",
        "sNaN",
        "Infinity",
        "-Infinity",
        "abc",
        "",
        "1000000.01",
        "999999999",
        "1.00000000000000000000000000001",
        "999999.99999999999999999999999",
        "1e10000000",
        "1_000",
        "+10",
        "1e2",
        "$ 10",
        True,
        None,
        "0.0000001",
    ],
)
def test_parse_limit_microusd_rejects_invalid_values(bad_limit):
    with pytest.raises(BudgetValidationError):
        parse_limit_microusd(bad_limit)


def test_parse_limit_microusd_accepts_exact_usd():
    assert parse_limit_microusd("10") == 10_000_000
    assert parse_limit_microusd("25.50") == 25_500_000
    assert parse_limit_microusd("$0.01") == 10_000
    assert parse_limit_microusd("1000000") == 1_000_000_000_000


@pytest.mark.parametrize("bad_period", ["", "hourly", "yearly", "all", "day"])
def test_parse_period_rejects_invalid(bad_period):
    with pytest.raises(BudgetValidationError):
        parse_period(bad_period)


@pytest.mark.parametrize("bad_warn", ["0", "-5", "101", "abc", "80.5", True])
def test_parse_warn_pct_rejects_out_of_range(bad_warn):
    with pytest.raises(BudgetValidationError):
        parse_warn_pct(bad_warn)


def test_parse_warn_pct_defaults_and_bounds():
    assert parse_warn_pct("") == 80
    assert parse_warn_pct(None) == 80
    assert parse_warn_pct("1") == 1
    assert parse_warn_pct("100") == 100


# --- Personal budget isolation & validation over HTTP ------------------------


async def test_personal_budget_crud_and_cross_user_404(client, session_factory):
    async with session_factory() as db:
        await _seed_user(db, "alice")
        await _seed_user(db, "bob")
        await db.commit()

    # Alice creates a valid personal budget.
    _as_web_user(client.app, "alice")
    resp = client.post(
        "/app/settings/budgets",
        data={
            "period": "monthly",
            "limit_usd": "50.00",
            "warn_pct": "75",
            "enabled": "1",
        },
        follow_redirects=False,
    )
    assert resp.status_code == 303

    async with session_factory() as db:
        budget = await db.scalar(
            select(SpendBudget).where(SpendBudget.user_id == "alice")
        )
        assert budget is not None
        assert budget.limit_microusd == 50_000_000
        assert budget.warn_pct == 75
        budget_id = budget.id

    # Invalid inputs return 400 and leave budget unchanged.
    for data in [
        {"period": "monthly", "limit_usd": "0", "warn_pct": "80"},
        {"period": "monthly", "limit_usd": "-5", "warn_pct": "80"},
        {"period": "monthly", "limit_usd": "NaN", "warn_pct": "80"},
        {"period": "monthly", "limit_usd": "Infinity", "warn_pct": "80"},
        {"period": "monthly", "limit_usd": "abc", "warn_pct": "80"},
        {"period": "monthly", "limit_usd": "2000000", "warn_pct": "80"},
        {"period": "yearly", "limit_usd": "10", "warn_pct": "80"},
        {"period": "monthly", "limit_usd": "10", "warn_pct": "0"},
        {"period": "monthly", "limit_usd": "10", "warn_pct": "101"},
    ]:
        bad = client.post(f"/app/settings/budgets/{budget_id}", data=data)
        assert bad.status_code == 400, data

    # Bob cannot update or delete Alice's budget (uniform 404).
    _as_web_user(client.app, "bob")
    assert (
        client.post(
            f"/app/settings/budgets/{budget_id}",
            data={
                "period": "daily",
                "limit_usd": "1",
                "warn_pct": "50",
                "enabled": "1",
            },
        ).status_code
        == 404
    )
    assert client.post(f"/app/settings/budgets/{budget_id}/delete").status_code == 404
    assert (
        client.post("/app/settings/budgets/bgt_does_not_exist/delete").status_code
        == 404
    )

    # Bob's summary does not include Alice's budget.
    _as_bearer_user(client.app, "bob")
    bob_summary = client.get("/api/budgets/summary")
    assert bob_summary.status_code == 200
    assert bob_summary.json()["budgets"] == []

    # Foreign personal/org project_id rejected with uniform message.
    async with session_factory() as db:
        await _seed_project(db, "proj_bob", user_id="bob", name="Bob Personal")
        await db.commit()
    _as_web_user(client.app, "alice")
    bad_foreign_proj = client.post(
        "/app/settings/budgets",
        data={
            "period": "monthly",
            "project_id": "proj_bob",
            "limit_usd": "10",
            "warn_pct": "80",
        },
    )
    bad_missing_proj = client.post(
        "/app/settings/budgets",
        data={
            "period": "monthly",
            "project_id": "proj_nonexistent",
            "limit_usd": "10",
            "warn_pct": "80",
        },
    )
    assert bad_foreign_proj.status_code == 400
    assert bad_missing_proj.status_code == 400
    assert (
        "Selected project was not found or is not accessible in this scope."
        in bad_foreign_proj.text
    )
    assert (
        "Selected project was not found or is not accessible in this scope."
        in bad_missing_proj.text
    )

    # Alice can update and delete her own budget.
    _as_web_user(client.app, "alice")
    upd = client.post(
        f"/app/settings/budgets/{budget_id}",
        data={"period": "weekly", "limit_usd": "25", "warn_pct": "80", "enabled": "1"},
        follow_redirects=False,
    )
    assert upd.status_code == 303
    del_resp = client.post(
        f"/app/settings/budgets/{budget_id}/delete", follow_redirects=False
    )
    assert del_resp.status_code == 303

    async with session_factory() as db:
        assert await db.get(SpendBudget, budget_id) is None


# --- Org budget RBAC, cross-org isolation & audit logging --------------------


async def test_org_budget_rbac_isolation_and_audit_logs(
    client, session_factory, caplog
):
    async with session_factory() as db:
        await _seed_user(db, "admin_a")
        await _seed_user(db, "member_a")
        await _seed_user(db, "outsider")
        await _seed_user(db, "admin_b")
        await _seed_org(db, "org_a", "Org A")
        await _seed_org(db, "org_b", "Org B")
        await _add_member(db, "org_a", "admin_a", ROLE_ADMIN)
        await _add_member(db, "org_a", "member_a", ROLE_MEMBER)
        await _add_member(db, "org_b", "admin_b", ROLE_ADMIN)
        await _seed_project(
            db, "proj_a", user_id="admin_a", organization_id="org_a", name="Alpha"
        )
        await _seed_project(
            db, "proj_b", user_id="admin_b", organization_id="org_b", name="Beta"
        )
        await db.commit()

    # Non-member gets 404.
    _as_web_user(client.app, "outsider")
    assert (
        client.post(
            "/app/organizations/org_a/settings/budgets",
            data={"period": "monthly", "limit_usd": "100", "warn_pct": "80"},
        ).status_code
        == 404
    )

    # Regular member gets 403.
    _as_web_user(client.app, "member_a")
    assert (
        client.post(
            "/app/organizations/org_a/settings/budgets",
            data={"period": "monthly", "limit_usd": "100", "warn_pct": "80"},
        ).status_code
        == 403
    )

    # Org A admin cannot attach Org B project.
    _as_web_user(client.app, "admin_a")
    cross_proj = client.post(
        "/app/organizations/org_a/settings/budgets",
        data={
            "period": "monthly",
            "project_id": "proj_b",
            "limit_usd": "100",
            "warn_pct": "80",
        },
    )
    assert cross_proj.status_code == 400

    # Org A admin creates a valid org budget -> audit log emitted.
    with caplog.at_level(logging.INFO, logger="src.services.budgets"):
        created = client.post(
            "/app/organizations/org_a/settings/budgets",
            data={
                "period": "monthly",
                "project_id": "proj_a",
                "limit_usd": "200.00",
                "warn_pct": "80",
                "enabled": "1",
            },
            follow_redirects=False,
        )
    assert created.status_code == 303

    async with session_factory() as db:
        budget = await db.scalar(
            select(SpendBudget).where(SpendBudget.organization_id == "org_a")
        )
        assert budget is not None
        budget_id = budget.id

    assert any(
        "event=org_budget_updated" in rec.message
        and "org_id=org_a" in rec.message
        and "actor_user_id=admin_a" in rec.message
        and f"budget_id={budget_id}" in rec.message
        and "period=monthly" in rec.message
        and "limit_microusd=200000000" in rec.message
        for rec in caplog.records
    )

    # Org B admin cannot update/delete Org A budget or see it via summary API.
    _as_web_user(client.app, "admin_b")
    assert (
        client.post(
            f"/app/organizations/org_a/settings/budgets/{budget_id}",
            data={"period": "monthly", "limit_usd": "5", "warn_pct": "50"},
        ).status_code
        == 404
    )
    assert (
        client.post(
            f"/app/organizations/org_b/settings/budgets/{budget_id}/delete"
        ).status_code
        == 404
    )
    _as_bearer_user(client.app, "admin_b", org_id="org_a")  # stale/spoofed JWT claim
    summary_b = client.get("/api/budgets/summary")
    assert summary_b.status_code == 200
    assert summary_b.json()["budgets"] == []

    # Org A admin deletes budget -> audit log emitted.
    caplog.clear()
    _as_web_user(client.app, "admin_a")
    with caplog.at_level(logging.INFO, logger="src.services.budgets"):
        deleted = client.post(
            f"/app/organizations/org_a/settings/budgets/{budget_id}/delete",
            follow_redirects=False,
        )
    assert deleted.status_code == 303
    assert any(
        "event=org_budget_deleted" in rec.message
        and "org_id=org_a" in rec.message
        and "actor_user_id=admin_a" in rec.message
        and f"budget_id={budget_id}" in rec.message
        for rec in caplog.records
    )


# --- Retention/delete invariance, alert states, banners & summary API --------


async def test_delete_invariance_alerts_banners_and_summary_no_nulls(
    client, session_factory
):
    async with session_factory() as db:
        await _seed_user(db, "alice")
        await _seed_org(db, "org_a", "Org A")
        await _add_member(db, "org_a", "alice", ROLE_ADMIN)

        task = Task(
            id="task_del_1",
            user_id="alice",
            organization_id="org_a",
            primary_model="claude-3.5-sonnet",
            cost=8.0,
            q_requests=10,
            q_errors=1,
            q_retries=2,
            q_interventions=1,
            q_condense=1,
            q_completed=True,
        )
        db.add(task)
        await db.flush()
        await _add_rollup_event(
            db,
            user_id="alice",
            task_id="task_del_1",
            organization_id="org_a",
            model_id="claude-3.5-sonnet",
            cost=8.0,
        )
        # Personal budget: $10 limit, 80% warn -> spend $8 = warning!
        b_personal = SpendBudget(
            id="bgt_personal",
            user_id="alice",
            period="monthly",
            limit_microusd=10_000_000,
            warn_pct=80,
            enabled=True,
        )
        # Org budget: $5 limit, 80% warn -> spend $8 = exceeded!
        b_org = SpendBudget(
            id="bgt_org",
            user_id="alice",
            organization_id="org_a",
            period="monthly",
            limit_microusd=5_000_000,
            warn_pct=80,
            enabled=True,
        )
        db.add_all([b_personal, b_org])
        await db.commit()

        # Simulate retention/task deletion!
        await db.delete(task)
        await db.commit()

    # Scorecard still retains the UsageRollup spend for the deleted task.
    async with session_factory() as db:
        sc_personal = await compute_model_scorecard(db, "alice", period="all")
        assert sc_personal["has_data"] is True
        assert sc_personal["rows"][0]["cost"] == pytest.approx(8.0)

        sc_org = await compute_model_scorecard(
            db, "alice", period="all", organization_id="org_a"
        )
        assert sc_org["has_data"] is True
        assert sc_org["rows"][0]["cost"] == pytest.approx(8.0)

    # JSON summary API: zero nulls, warning + exceeded preserved after task delete.
    _as_bearer_user(client.app, "alice")
    resp = client.get("/api/budgets/summary")
    assert resp.status_code == 200
    body = resp.json()
    _assert_no_nulls(body)
    assert body["hasWarning"] is True
    assert body["hasExceeded"] is True
    by_id = {b["id"]: b for b in body["budgets"]}
    assert by_id["bgt_personal"]["status"] == "warning"
    assert by_id["bgt_personal"]["spendMicrousd"] == 8_000_000
    assert by_id["bgt_personal"]["limitMicrousd"] == 10_000_000
    assert by_id["bgt_personal"]["pct"] == 80.0
    assert by_id["bgt_personal"]["period"] == "monthly"
    assert by_id["bgt_org"]["status"] == "exceeded"
    assert by_id["bgt_org"]["spendMicrousd"] == 8_000_000

    # Banner rendered on /app when warned/exceeded.
    _as_web_user(client.app, "alice")
    page = client.get("/app")
    assert page.status_code == 200
    assert "Budget exceeded:" in page.text
    assert "Budget warning:" in page.text

    # Raise both limits well above spend -> status becomes "ok" and banner disappears.
    async with session_factory() as db:
        for bid in ("bgt_personal", "bgt_org"):
            row = await db.get(SpendBudget, bid)
            row.limit_microusd = 100_000_000
        await db.commit()

    page_ok = client.get("/app")
    assert page_ok.status_code == 200
    assert "Budget exceeded:" not in page_ok.text
    assert "Budget warning:" not in page_ok.text
    summary_ok = client.get("/api/budgets/summary").json()
    _assert_no_nulls(summary_ok)
    assert summary_ok["hasWarning"] is False
    assert summary_ok["hasExceeded"] is False
    assert all(b["status"] == "ok" for b in summary_ok["budgets"])


# --- Model scorecard rendered on /app/metrics & /app/projects/{id} -----------


async def test_scorecard_rendered_on_metrics_and_project_detail(
    client, session_factory
):
    async with session_factory() as db:
        await _seed_user(db, "alice")
        await _seed_user(db, "bob")
        await _seed_org(db, "org_a", "Org A")
        await _add_member(db, "org_a", "alice", ROLE_ADMIN)
        await _seed_project(
            db,
            "proj_team",
            user_id="alice",
            organization_id="org_a",
            name="Team Project",
            recall_scope=SCOPE_MEMBERS,
        )
        task = Task(
            id="task_sc_1",
            user_id="alice",
            organization_id="org_a",
            project_id="proj_team",
            primary_model="gpt-4.1-mini",
            title="Scorecard task",
            cost=1.25,
            q_requests=4,
            q_errors=1,
            q_retries=1,
            q_interventions=1,
            q_condense=1,
            q_completed=True,
        )
        db.add(task)
        await db.flush()
        await _add_rollup_event(
            db,
            user_id="alice",
            task_id="task_sc_1",
            organization_id="org_a",
            model_id="gpt-4.1-mini",
            cost=1.25,
            input_tokens=1000,
            output_tokens=250,
            cache_read_tokens=1000,
            duration_ms=2400,
        )
        await db.commit()

    _as_web_user(client.app, "alice")
    metrics_resp = client.get("/app/metrics?period=all")
    assert metrics_resp.status_code == 200
    assert "Model scorecard" in metrics_resp.text
    assert "gpt-4.1-mini" in metrics_resp.text
    assert "50.0%" in metrics_resp.text  # cache hit ratio: 1000 / (1000 + 1000)
    assert "100.0%" in metrics_resp.text  # completion rate
    assert "25.0%" in metrics_resp.text  # error/retry/intervention/condense rate

    proj_resp = client.get("/app/projects/proj_team")
    assert proj_resp.status_code == 200
    assert "Model scorecard" in proj_resp.text
    assert "gpt-4.1-mini" in proj_resp.text

    # Non-member gets 404 on org project detail.
    _as_web_user(client.app, "bob")
    assert client.get("/app/projects/proj_team").status_code == 404


# --- Alembic upgrade / downgrade round-trip ----------------------------------


def test_spend_budgets_migration_round_trip(tmp_path):
    db_file = tmp_path / "roundtrip.db"
    env_file = tmp_path / "roundtrip.env"
    env_file.write_text(
        "\n".join(
            [
                f"DATABASE_URL=sqlite+aiosqlite:///{db_file}",
                "SECRET_KEY=test-secret-key-for-the-test-suite-only",
                "API_BASE_URL=http://testserver",
                "AUTHENTIK_BASE_URL=http://authentik-test.local",
                "AUTHENTIK_CLIENT_ID=test-client-id",
                "AUTHENTIK_REDIRECT_URI=http://testserver/auth/clerk/callback",
                "AUTHENTIK_API_TOKEN=test-authentik-api-token-0123456789",
                "JWT_SECRET=test-jwt-secret-please-ignore-0123456789",
            ]
        )
        + "\n"
    )
    import os

    env = {
        k: v
        for k, v in os.environ.items()
        if k
        not in {
            "DATABASE_URL",
            "SECRET_KEY",
            "API_BASE_URL",
            "AUTHENTIK_BASE_URL",
            "AUTHENTIK_CLIENT_ID",
            "AUTHENTIK_REDIRECT_URI",
            "AUTHENTIK_API_TOKEN",
            "JWT_SECRET",
        }
    }
    env["CLOUDAPI_ENV_FILE"] = str(env_file)

    baseline = (
        PROJECT_DIR / "tests" / "fixtures" / "baseline_schema_sqlite.sql"
    ).read_text()
    with sqlite3.connect(db_file) as conn:
        conn.executescript(baseline)

    def run_alembic(*args: str):
        res = subprocess.run(
            [sys.executable, "-m", "alembic", *args],
            cwd=PROJECT_DIR,
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )
        assert res.returncode == 0, res.stderr

    run_alembic("stamp", "b2c3d4e5f6a7")
    run_alembic("upgrade", "b3c4d5e6f7a8")
    with sqlite3.connect(db_file) as conn:
        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        ver = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
    assert "spend_budgets" in tables
    assert ver == "b3c4d5e6f7a8"

    run_alembic("upgrade", "head")
    with sqlite3.connect(db_file) as conn:
        ver = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
        indexes = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='index'")
        }
    assert ver == "c4d5e6f7a8b9"
    assert {
        "ix_usage_rollup_org_event_quarter",
        "ix_session_cards_author_id",
        "ix_tasks_project_updated",
    } <= indexes

    run_alembic("downgrade", "a2b3c4d5e6f7")
    with sqlite3.connect(db_file) as conn:
        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        ver = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
    assert "spend_budgets" not in tables
    assert ver == "a2b3c4d5e6f7"

    run_alembic("upgrade", "head")
    with sqlite3.connect(db_file) as conn:
        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
    assert "spend_budgets" in tables


async def test_deleting_admin_creator_preserves_org_budget(session_factory):
    from sqlalchemy.exc import IntegrityError

    async with session_factory() as db:
        admin = await _seed_user(db, "creator_admin")
        await _seed_org(db, "org_keep", "Keep Org")
        budget = SpendBudget(
            id="bgt_org_keep",
            user_id=admin.id,
            organization_id="org_keep",
            period="monthly",
            limit_microusd=50_000_000,
            warn_pct=80,
            enabled=True,
        )
        db.add(budget)
        await db.commit()

        await db.delete(admin)
        await db.commit()

    async with session_factory() as db:
        kept = await db.get(SpendBudget, "bgt_org_keep")
        assert kept is not None
        assert kept.organization_id == "org_keep"
        assert kept.user_id is None

        # CHECK constraint rejects rows with neither user_id nor organization_id.
        db.add(
            SpendBudget(
                id="bgt_orphan",
                user_id=None,
                organization_id=None,
                period="monthly",
                limit_microusd=1_000_000,
                warn_pct=80,
                enabled=True,
            )
        )
        with pytest.raises(IntegrityError):
            await db.flush()
        await db.rollback()


async def test_org_member_alert_banner_omits_admin_settings_link(
    client, session_factory
):
    async with session_factory() as db:
        await _seed_user(db, "org_admin")
        await _seed_user(db, "org_member")
        await _seed_org(db, "org_banner", "Banner Org")
        await _add_member(db, "org_banner", "org_admin", ROLE_ADMIN)
        await _add_member(db, "org_banner", "org_member", ROLE_MEMBER)
        await _add_rollup_event(
            db,
            user_id="org_admin",
            task_id="task_banner_1",
            organization_id="org_banner",
            model_id="claude-3.5-sonnet",
            cost=9.0,
        )
        db.add(
            SpendBudget(
                id="bgt_org_banner",
                user_id="org_admin",
                organization_id="org_banner",
                period="monthly",
                limit_microusd=10_000_000,
                warn_pct=80,
                enabled=True,
            )
        )
        await db.commit()

    # Admin sees the Manage link to org settings.
    _as_web_user(client.app, "org_admin")
    admin_page = client.get("/app")
    assert admin_page.status_code == 200
    assert "Budget warning:" in admin_page.text
    assert "/app/organizations/org_banner/settings#budgets" in admin_page.text

    # Member sees the alert banner WITHOUT a link to admin-only /settings.
    _as_web_user(client.app, "org_member")
    member_page = client.get("/app")
    assert member_page.status_code == 200
    assert "Budget warning:" in member_page.text
    assert "/app/organizations/org_banner/settings" not in member_page.text
