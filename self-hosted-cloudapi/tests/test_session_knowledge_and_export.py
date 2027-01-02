"""Tests for Feature F4: session knowledge, git context, recall cards, and Markdown exports."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import subprocess
import sys
from pathlib import Path

from sqlalchemy import select

from src.auth.web_session import get_web_user_optional
from src.dependencies import get_current_user
from src.models.project import SCOPE_MEMBERS, Project
from src.models.recall import RecallDirty, SessionCard
from src.models.task import Task, TaskMessage, TaskShare
from src.models.user import User
from src.services.session_export import (
    FRONTMATTER_KEYS,
    _quote_frontmatter,
    build_handoff_markdown,
    build_skill_draft_markdown,
    escape_markdown_table_cell,
    export_filename,
)
from src.services.recall_cards import rebuild_card
from src.services.session_knowledge import MAX_NOTE_LEN, MAX_TAGS, MAX_TAG_LEN
from src.web.presenters.task_list import ListView

PROJECT_DIR = Path(__file__).resolve().parent.parent


def _parse_frontmatter(md: str) -> tuple[list[tuple[str, str]], dict[str, str], str]:
    """Mirror packages/agent-interchange/src/handoffs.ts parseFrontmatter."""
    assert md.startswith("---\n"), md[:80]
    end = md.find("\n---", 3)
    assert end != -1, "closing --- missing"
    header = md[4:end]
    body = md[end + 4 :].lstrip("\n")
    ordered: list[tuple[str, str]] = []
    fields: dict[str, str] = {}
    for line in header.split("\n"):
        if not line.strip():
            continue
        m = re.match(r"^\s*([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*)$", line)
        assert m, f"invalid frontmatter line: {line!r}"
        key, raw = m.group(1), m.group(2).strip()
        val = json.loads(raw) if raw.startswith('"') else raw
        ordered.append((key, val))
        fields[key] = val
    return ordered, fields, body


async def _seed_users_and_tasks(db_session):
    alice = User(id="u_alice", authentik_id="ak_alice", email="alice@example.com")
    bob = User(id="u_bob", authentik_id="ak_bob", email="bob@example.com")
    proj = Project(
        id="prj_f4",
        tenant_id="u_alice",
        user_id="u_alice",
        key="repo:acme/tool",
        name="acme-tool",
        recall_scope=SCOPE_MEMBERS,
    )
    db_session.add_all([alice, bob])
    await db_session.flush()
    db_session.add(proj)
    await db_session.flush()

    t_alice = Task(
        id="task_alice_1",
        user_id="u_alice",
        project_id="prj_f4",
        title="Refactor auth sk-ant-api03-SECRETVALUE1234567890",
        prompt_excerpt="Fix OAuth refresh bug with Bearer supersecretjwtvalue12345",
        workspace_path="/workspace/acme-tool",
        git_branch="feat/oauth-refresh",
        git_commit="0123456789abcdef0123456789abcdef01234567",
        message_count=3,
        q_completed=True,
        q_errors=1,
        q_retries=2,
        models="claude-sonnet-4",
        tokens_in=1200,
        tokens_out=300,
        cost=0.1234,
    )
    t_bob = Task(
        id="task_bob_1",
        user_id="u_bob",
        title="Bob private task",
        note="Bob secret note",
        tags='["secret-tag"]',
    )
    db_session.add_all([t_alice, t_bob])
    await db_session.flush()

    msgs = [
        TaskMessage(
            task_id="task_alice_1",
            message_ts=1000,
            message_data=json.dumps(
                {
                    "ts": 1000,
                    "type": "say",
                    "say": "text",
                    "text": "Please fix OAuth refresh. Key: sk-proj-ABCDEFGH12345678901234",
                }
            ),
        ),
        TaskMessage(
            task_id="task_alice_1",
            message_ts=2000,
            message_data=json.dumps(
                {
                    "ts": 2000,
                    "type": "say",
                    "say": "tool",
                    "text": json.dumps(
                        {"tool": "write_to_file", "path": "src/auth/oauth.ts"}
                    ),
                }
            ),
        ),
        TaskMessage(
            task_id="task_alice_1",
            message_ts=3000,
            message_data=json.dumps(
                {
                    "ts": 3000,
                    "type": "ask",
                    "ask": "command",
                    "text": "GH_TOKEN=ghp_1234567890abcdefghijklmnopqrstuv pnpm test",
                }
            ),
        ),
        TaskMessage(
            task_id="task_alice_1",
            message_ts=4000,
            message_data=json.dumps(
                {
                    "ts": 4000,
                    "type": "say",
                    "say": "completion_result",
                    "text": "OAuth refresh fixed and tested.",
                }
            ),
        ),
    ]
    db_session.add_all(msgs)
    await db_session.commit()
    return alice, bob, t_alice, t_bob


def _as_bearer(user_id: str, email: str = "x@example.com"):
    async def _dep():
        return {"user_id": user_id, "email": email, "org_id": None}

    return _dep


def _as_web(user_id: str, email: str = "x@example.com", name: str = "User"):
    async def _dep():
        return {"user_id": user_id, "email": email, "name": name, "org_id": None}

    return _dep


# --- Bearer API & Web knowledge endpoints -------------------------------------


async def test_bearer_api_update_validation_and_exclude_none(client, db_session):
    await _seed_users_and_tasks(db_session)
    client.app.dependency_overrides[get_current_user] = _as_bearer("u_alice")

    # Initial update: tags normalized lowercase + deduplicated, pinned set.
    resp = client.patch(
        "/api/tasks/task_alice_1/knowledge",
        json={"pinned": True, "tags": [" Auth/OAuth ", "bug-fix", "AUTH/OAUTH"]},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["taskId"] == "task_alice_1"
    assert body["pinned"] is True
    assert "pinnedAt" in body
    assert body["tags"] == ["auth/oauth", "bug-fix"]
    # response_model_exclude_none=True: note was never set, so absent (no JSON null).
    assert "note" not in body
    assert all(v is not None for v in body.values())

    # recall_dirty was queued because tags changed.
    dirty = await db_session.get(RecallDirty, "task_alice_1")
    assert dirty is not None

    # Update note and verify clearing note omits it from JSON response.
    resp = client.patch(
        "/api/tasks/task_alice_1/knowledge",
        json={"note": "Remember token clock skew <script>alert(1)</script>"},
    )
    assert resp.status_code == 200
    assert resp.json()["note"].startswith("Remember token clock skew")

    resp = client.patch("/api/tasks/task_alice_1/knowledge", json={"note": ""})
    assert resp.status_code == 200
    assert "note" not in resp.json()

    # Unpin omits pinnedAt.
    resp = client.patch("/api/tasks/task_alice_1/knowledge", json={"pinned": False})
    assert resp.status_code == 200
    assert resp.json()["pinned"] is False
    assert "pinnedAt" not in resp.json()

    # Validation limits.
    assert (
        client.patch(
            "/api/tasks/task_alice_1/knowledge",
            json={"tags": [f"t{i}" for i in range(MAX_TAGS + 1)]},
        ).status_code
        == 422
    )
    assert (
        client.patch(
            "/api/tasks/task_alice_1/knowledge",
            json={"tags": ["a" * (MAX_TAG_LEN + 1)]},
        ).status_code
        == 422
    )
    assert (
        client.patch(
            "/api/tasks/task_alice_1/knowledge",
            json={"tags": ["<script>alert(1)</script>"]},
        ).status_code
        == 422
    )
    assert (
        client.patch(
            "/api/tasks/task_alice_1/knowledge",
            json={"note": "x" * (MAX_NOTE_LEN + 1)},
        ).status_code
        == 422
    )


async def test_cross_user_update_and_export_return_uniform_404(client, db_session):
    await _seed_users_and_tasks(db_session)
    client.app.dependency_overrides[get_current_user] = _as_bearer("u_bob")
    client.app.dependency_overrides[get_web_user_optional] = _as_web(
        "u_bob", name="Bob"
    )

    for target_id in ("task_alice_1", "does_not_exist"):
        assert (
            client.patch(
                f"/api/tasks/{target_id}/knowledge", json={"pinned": True}
            ).status_code
            == 404
        )
        assert (
            client.post(
                f"/app/tasks/{target_id}/knowledge", json={"pinned": True}
            ).status_code
            == 404
        )
        assert (
            client.post(
                f"/app/tasks/{target_id}/knowledge", data={"action": "toggle_pin"}
            ).status_code
            == 404
        )
        assert (
            client.get(f"/app/tasks/{target_id}/export/handoff.md").status_code == 404
        )
        assert (
            client.get(f"/app/tasks/{target_id}/export/skill-draft.md").status_code
            == 404
        )


async def test_web_knowledge_csrf_and_xss_escaping_and_csp(client, db_session):
    _, _, t_alice, _ = await _seed_users_and_tasks(db_session)
    t_alice.note = '<script>alert("xss")</script>'
    # Simulate legacy/dirty DB row with unsafe tag string to verify defense-in-depth escaping.
    t_alice.tags = json.dumps(["safe-tag", "<img src=x onerror=alert(1)>"])
    await db_session.commit()

    client.app.dependency_overrides[get_web_user_optional] = _as_web(
        "u_alice", name="Alice"
    )

    # Cross-origin cookie-authenticated POST is rejected by CsrfOriginMiddleware.
    csrf_resp = client.post(
        "/app/tasks/task_alice_1/knowledge",
        json={"pinned": True},
        headers={
            "Origin": "https://evil.example",
            "Cookie": "tumble_session=test-session-cookie",
        },
    )
    assert csrf_resp.status_code == 403

    # Detail page escapes note & tags and stays strict-CSP clean.
    page = client.get("/app/tasks/task_alice_1")
    assert page.status_code == 200
    html = page.text
    assert '<script>alert("xss")</script>' not in html
    assert "&lt;script&gt;alert(&#34;xss&#34;)&lt;/script&gt;" in html
    assert "<img src=x onerror=alert(1)>" not in html
    assert "&lt;img src=x onerror=alert(1)&gt;" in html
    assert "/static/knowledge.js" in html
    assert "/app/tasks/task_alice_1/export/handoff.md" in html
    assert "/app/tasks/task_alice_1/export/skill-draft.md" in html

    # Zero inline executable <script> tags and zero on*= attributes.
    inline_scripts = [
        tag
        for tag in re.findall(r"<script\b[^>]*>", html, re.IGNORECASE)
        if "src=" not in tag.lower() and 'type="application/json"' not in tag.lower()
    ]
    assert inline_scripts == []
    assert not any(
        re.search(r"\son[a-z]+\s*=", tag, re.IGNORECASE)
        for tag in re.findall(r"<[a-zA-Z][^>]*>", html)
    )

    # Shared view for another user does NOT leak private notes or tags.
    db_session.add(
        TaskShare(
            task_id="task_alice_1",
            visibility="public",
            share_token="tok_public_f4",
            share_url="/shared/tok_public_f4",
        )
    )
    await db_session.commit()
    client.app.dependency_overrides[get_web_user_optional] = _as_web(
        "u_bob", name="Bob"
    )
    shared_page = client.get("/shared/tok_public_f4")
    assert shared_page.status_code == 200
    assert "knowledge-config" not in shared_page.text
    assert "Private note" not in shared_page.text
    assert "safe-tag" not in shared_page.text
    assert "alert(&#34;xss&#34;)" not in shared_page.text


async def test_web_knowledge_form_and_json_roundtrip(client, db_session):
    await _seed_users_and_tasks(db_session)
    client.app.dependency_overrides[get_web_user_optional] = _as_web(
        "u_alice", name="Alice"
    )

    # Form toggle pin
    r1 = client.post(
        "/app/tasks/task_alice_1/knowledge",
        data={"action": "toggle_pin"},
        follow_redirects=False,
    )
    assert r1.status_code == 303
    assert r1.headers["location"] == "/app/tasks/task_alice_1"

    # Form invalid tag redirects with error flag
    r_bad = client.post(
        "/app/tasks/task_alice_1/knowledge",
        data={"tags": "<script>"},
        follow_redirects=False,
    )
    assert r_bad.status_code == 303
    assert "knowledge_error=invalid" in r_bad.headers["location"]

    # JSON update works
    r_json = client.post(
        "/app/tasks/task_alice_1/knowledge",
        json={"tags": ["feature", "auth"], "note": "Keep this insight"},
    )
    assert r_json.status_code == 200
    assert r_json.json()["pinned"] is True
    assert r_json.json()["tags"] == ["feature", "auth"]
    assert r_json.json()["note"] == "Keep this insight"


# --- Exports & secret redaction & frontmatter compatibility -------------------


async def test_export_endpoints_headers_and_redaction(client, db_session):
    await _seed_users_and_tasks(db_session)
    client.app.dependency_overrides[get_web_user_optional] = _as_web(
        "u_alice", name="Alice"
    )

    r_handoff = client.get("/app/tasks/task_alice_1/export/handoff.md")
    assert r_handoff.status_code == 200
    assert r_handoff.headers["x-content-type-options"] == "nosniff"
    assert r_handoff.headers["cache-control"] == "no-store"
    assert r_handoff.headers["content-disposition"].startswith("attachment; ")
    assert "handoff-task_alice_1.md" in r_handoff.headers["content-disposition"]
    assert r_handoff.headers["content-type"].startswith("text/markdown")

    handoff_md = r_handoff.text
    assert "sk-ant-api03-SECRETVALUE1234567890" not in handoff_md
    assert "supersecretjwtvalue12345" not in handoff_md
    assert "sk-proj-ABCDEFGH12345678901234" not in handoff_md
    assert "ghp_1234567890abcdefghijklmnopqrstuv" not in handoff_md
    assert "[REDACTED_SECRET]" in handoff_md

    ordered, fields, body = _parse_frontmatter(handoff_md)
    keys = [k for k, _ in ordered]
    # Keys appear in the exact order defined by agent-interchange/src/handoffs.ts.
    expected_positions = [FRONTMATTER_KEYS.index(k) for k in keys]
    assert expected_positions == sorted(expected_positions)
    assert fields["from"] == "tumble-code"
    assert fields["to"] == "tumble-code"
    assert fields["sourceSessionId"] == "task_alice_1"
    assert fields["cwd"] == "/workspace/acme-tool"
    assert fields["gitBranch"] == "feat/oauth-refresh"
    assert fields["status"] == "done"
    assert "### Log" in body
    assert "## Files changed (1)" in body
    assert "`src/auth/oauth.ts`" in body

    r_skill = client.get("/app/tasks/task_alice_1/export/skill-draft.md")
    assert r_skill.status_code == 200
    assert r_skill.headers["x-content-type-options"] == "nosniff"
    assert r_skill.headers["cache-control"] == "no-store"
    assert "skill-draft-task_alice_1.md" in r_skill.headers["content-disposition"]
    skill_md = r_skill.text
    assert "sk-ant-api03-SECRETVALUE1234567890" not in skill_md
    assert "ghp_1234567890abcdefghijklmnopqrstuv" not in skill_md
    assert "[REDACTED_SECRET]" in skill_md
    _, skill_fields, skill_body = _parse_frontmatter(skill_md)
    assert skill_fields["name"]
    assert skill_fields["description"]
    assert "## Workflow" in skill_body


def test_export_filename_and_frontmatter_injection_and_table_escaping():
    hostile_task = Task(
        id="../../evil\r\nInjected: header/name",
        user_id="u_alice",
        title="Line1\n---\nfrom: claude-code\nevil: true",
        git_branch="feat/a\r\n---\nadmin: yes",
        workspace_path="/tmp/ws",
        note="Keep | pipe \\ backslash\nand newline",
        q_completed=False,
    )
    fname = export_filename(hostile_task, "handoff")
    assert "\r" not in fname and "\n" not in fname
    assert "/" not in fname and "\\" not in fname and ".." not in fname
    assert fname.endswith(".md")

    md = build_handoff_markdown(hostile_task, [])
    ordered, fields, _ = _parse_frontmatter(md)
    assert "evil" not in fields
    assert "admin" not in fields
    assert fields["from"] == "tumble-code"
    assert fields["status"] == "open"
    assert all(k in FRONTMATTER_KEYS for k, _ in ordered)

    skill_md = build_skill_draft_markdown(hostile_task, [])
    _, skill_fields, _ = _parse_frontmatter(skill_md)
    assert "evil" not in skill_fields

    assert escape_markdown_table_cell("a\\b|c\r\nd\ne") == "a\\\\b\\|c d e"


def test_export_redacts_before_truncation_redacts_tags_and_quotes_trailing_newline():
    # Secret spanning the 120-char title truncation boundary must be redacted before slicing.
    boundary_secret = "sk-ant-api03-BOUNDARYSECRET1234567890ABCD"
    padded_title = ("a" * 105) + boundary_secret
    # Trailing newline must be JSON-quoted in frontmatter (\A...\Z, not ^...$).
    trailing_nl_task = Task(
        id="task_boundary",
        user_id="u_alice",
        title=padded_title,
        git_branch="main\n",
        tags=json.dumps(["ghp_1234567890abcdefghijklmnopqrstuv"]),
        prompt_excerpt=("x" * 1985) + "sk-proj-EDGE9876543210ZYXWVUTSRQ",
        q_completed=False,
    )
    md = build_handoff_markdown(trailing_nl_task, [])
    assert boundary_secret not in md
    assert "BOUNDARYSECRET" not in md
    assert "sk-proj-EDGE9876543210ZYXWVUTSRQ" not in md
    assert "ghp_1234567890abcdefghijklmnopqrstuv" not in md
    assert "[REDACTED_SECRET]" in md
    _, fields, _ = _parse_frontmatter(md)
    # _quote_frontmatter uses \A...\Z so a trailing newline is JSON-quoted, never emitted raw.
    assert _quote_frontmatter("main\n") == '"main\\n"'
    assert fields["gitBranch"] == "main"

    skill_md = build_skill_draft_markdown(trailing_nl_task, [])
    assert "ghp_1234567890abcdefghijklmnopqrstuv" not in skill_md
    assert "BOUNDARYSECRET" not in skill_md


async def test_export_caps_messages_and_emits_truncation_notice(client, db_session):
    await _seed_users_and_tasks(db_session)
    db_session.add_all(
        [
            TaskMessage(
                task_id="task_alice_1",
                message_ts=10_000 + i,
                message_data=json.dumps(
                    {"ts": 10_000 + i, "type": "say", "say": "text", "text": f"msg {i}"}
                ),
            )
            for i in range(510)
        ]
    )
    await db_session.commit()
    client.app.dependency_overrides[get_web_user_optional] = _as_web(
        "u_alice", name="Alice"
    )

    resp = client.get("/app/tasks/task_alice_1/export/handoff.md")
    assert resp.status_code == 200
    assert "Export truncated after 500 messages" in resp.text

    skill_resp = client.get("/app/tasks/task_alice_1/export/skill-draft.md")
    assert skill_resp.status_code == 200
    assert "Export truncated after 500 messages" in skill_resp.text


# --- Recall cards integration -------------------------------------------------


async def test_recall_card_excludes_private_tags_and_note(db_session):
    from src.web.presenters.task_list import task_search_clause

    _, _, t_alice, _ = await _seed_users_and_tasks(db_session)
    t_alice.tags = json.dumps(["private-tag-alpha", "auth-flow"])
    t_alice.note = (
        "Watch out for clock skew; never paste sk-ant-api03-SECRET99999999999999"
    )
    await db_session.commit()

    await rebuild_card(db_session, "task_alice_1")
    await db_session.commit()

    card = await db_session.scalar(
        select(SessionCard).where(SessionCard.task_id == "task_alice_1")
    )
    assert card is not None
    assert "private-tag-alpha" not in card.body
    assert "auth-flow" not in card.body
    assert "clock skew" not in card.body
    assert "sk-ant-api03-SECRET99999999999999" not in card.body

    # Still searchable strictly by the owner via task_search_clause.
    found_tag = (
        await db_session.scalars(
            select(Task.id).where(
                Task.user_id == "u_alice",
                task_search_clause("u_alice", "private-tag-alpha", "sqlite"),
            )
        )
    ).all()
    found_note = (
        await db_session.scalars(
            select(Task.id).where(
                Task.user_id == "u_alice",
                task_search_clause("u_alice", "clock skew", "sqlite"),
            )
        )
    ).all()
    assert found_tag == ["task_alice_1"]
    assert found_note == ["task_alice_1"]


# --- Git context backfill -----------------------------------------------------


async def test_backfill_stores_sanitized_git_branch_and_commit(client, db_session):
    await _seed_users_and_tasks(db_session)
    client.app.dependency_overrides[get_current_user] = _as_bearer("u_alice")

    resp = client.post(
        "/api/events/backfill",
        data={
            "taskId": "task_git_ctx",
            "properties": json.dumps({"clientKind": "vscode"}),
            "gitBranch": "feat/knowledge\r\n",
            "gitCommit": "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
        },
        files={
            "file": (
                "task.json",
                json.dumps([{"ts": 1, "type": "say", "say": "text", "text": "hello"}]),
                "application/json",
            )
        },
    )
    assert resp.status_code == 200
    task = await db_session.get(Task, "task_git_ctx")
    assert task is not None
    assert task.git_branch == "feat/knowledge"
    assert task.git_commit == "abcdef0123456789abcdef0123456789abcdef01"

    # Malformed commit SHA is ignored without overwriting valid stored commit.
    resp2 = client.post(
        "/api/events/backfill",
        data={
            "taskId": "task_git_ctx",
            "properties": json.dumps({"clientKind": "vscode"}),
            "gitCommit": "not-a-sha; rm -rf /",
        },
        files={"file": ("task.json", "[]", "application/json")},
    )
    assert resp2.status_code == 200
    await db_session.refresh(task)
    assert task.git_commit == "abcdef0123456789abcdef0123456789abcdef01"


# --- Task list pin/tag filtering ----------------------------------------------


async def test_task_list_pinned_and_tag_filters(db_session):
    _, _, t_alice, _ = await _seed_users_and_tasks(db_session)
    t_alice.tags = json.dumps(["oauth"])
    t_other = Task(
        id="task_alice_2",
        user_id="u_alice",
        title="Other task",
        tags=json.dumps(["auth", "foo_bar"]),
    )
    t_wild = Task(
        id="task_alice_3",
        user_id="u_alice",
        title="Wildcard control task",
        tags=json.dumps(["fooxbar"]),
    )
    db_session.add_all([t_other, t_wild])
    await db_session.commit()

    # Exact tag match: "auth" must match task_alice_2 only, not "oauth" on task_alice_1.
    view_tag = ListView.parse(tag="AUTH")
    assert view_tag.tag == "auth"
    found = (
        await db_session.scalars(select(Task.id).where(*view_tag.conditions("u_alice")))
    ).all()
    assert found == ["task_alice_2"]

    # Underscore wildcard escaping: "foo_bar" must not match "fooxbar".
    found_under = (
        await db_session.scalars(
            select(Task.id).where(*ListView.parse(tag="foo_bar").conditions("u_alice"))
        )
    ).all()
    assert found_under == ["task_alice_2"]

    # Invalid tag filter is silently dropped, never an error.
    assert ListView.parse(tag="bad tag!").tag == ""

    # Pinned filter matches only pinned tasks.
    assert (
        await db_session.scalars(
            select(Task.id).where(*ListView.parse(pinned="1").conditions("u_alice"))
        )
    ).all() == []

    from datetime import datetime, timezone

    t_alice.pinned_at = datetime.now(timezone.utc)
    await db_session.commit()
    assert (
        await db_session.scalars(
            select(Task.id).where(*ListView.parse(pinned="1").conditions("u_alice"))
        )
    ).all() == ["task_alice_1"]


# --- Migration upgrade/downgrade round-trip -----------------------------------


def test_migration_a2b3c4d5e6f7_upgrade_downgrade_roundtrip(tmp_path):
    db_file = tmp_path / "f4_mig.db"
    baseline = PROJECT_DIR / "tests" / "fixtures" / "baseline_schema_sqlite.sql"
    with sqlite3.connect(db_file) as conn:
        conn.executescript(baseline.read_text())

    env = {
        "PATH": os.path.dirname(sys.executable),
        "DATABASE_URL": f"sqlite+aiosqlite:///{db_file}",
        "CLOUDAPI_ENV_FILE": "",
        "SECRET_KEY": "test-secret-key-for-the-test-suite-only",
        "API_BASE_URL": "http://testserver",
        "AUTHENTIK_BASE_URL": "http://authentik-test.local",
        "AUTHENTIK_CLIENT_ID": "test-client-id",
        "AUTHENTIK_REDIRECT_URI": "http://testserver/auth/clerk/callback",
        "AUTHENTIK_API_TOKEN": "test-authentik-api-token-0123456789",
        "JWT_SECRET": "test-jwt-secret-please-ignore-0123456789",
    }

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
    run_alembic("upgrade", "head")

    with sqlite3.connect(db_file) as conn:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(tasks)").fetchall()}
        idxs = {row[1] for row in conn.execute("PRAGMA index_list(tasks)").fetchall()}
    assert {"pinned_at", "tags", "note", "git_branch", "git_commit"} <= cols
    assert "ix_tasks_user_pinned" in idxs

    run_alembic("downgrade", "f9a0b1c2d3e4")
    with sqlite3.connect(db_file) as conn:
        cols_after = {
            row[1] for row in conn.execute("PRAGMA table_info(tasks)").fetchall()
        }
        idxs_after = {
            row[1] for row in conn.execute("PRAGMA index_list(tasks)").fetchall()
        }
    assert {"pinned_at", "tags", "note", "git_branch", "git_commit"}.isdisjoint(
        cols_after
    )
    assert "ix_tasks_user_pinned" not in idxs_after

    run_alembic("upgrade", "a2b3c4d5e6f7")
