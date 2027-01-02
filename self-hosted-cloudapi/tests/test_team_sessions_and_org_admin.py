"""Tenant-isolation matrix, team/project session feeds, org admin settings,
CSP, optimistic version locking, audit logging, and owner-only bridge checks
for Wave 3 Feature F3.
"""

from html.parser import HTMLParser
import logging
import re

import pytest
from sqlalchemy import func, select

from config.settings import settings
from src.auth.web_session import COOKIE_NAME, get_web_user_optional
from src.models.organization import Membership, Organization
from src.models.project import (
    SCOPE_MEMBERS,
    SCOPE_NONE,
    SCOPE_ORGANIZATION,
    SCOPE_OWNER,
    Project,
)
from src.models.settings import OrganizationSettings
from src.models.task import Task, TaskImage, TaskShare
from src.realtime import sio as sio_module
from src.services.organizations import ROLE_ADMIN, ROLE_MEMBER
from src.services.share_policy import sharing_policy
from src.services.task_access import (
    VISIBILITY_ADMINS_AND_CREATOR,
    VISIBILITY_ALL,
    VISIBILITY_CREATOR,
    VISIBILITY_FULL_LOCKDOWN,
    VISIBILITY_LIST_ONLY,
    WORKSPACE_VISIBILITY_MODES,
    TeamTaskVerdict,
    task_view_access_by_id,
)
from tests.web_helpers import (
    _add_message,
    _override_web_user,
    _seed_user,
    _summarize,
)

# Minimal valid 1x1 PNG bytes.
_PNG_BYTES = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0"
    b"\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82"
)

_SECRET_BODY = "TOP_SECRET_CONVERSATION_BODY_XYZ"
_SECRET_PROMPT = "UNIQUE_PROMPT_EXCERPT_TOKEN_987"
_TITLE = "Team Visibility Matrix Task"

OWNER = "u_owner"
MEMBER = "u_member"
ADMIN = "u_admin"
NON_MEMBER = "u_outsider"
ORG_A = "org_a"
ORG_B = "org_b"
TASK_A = "task_org_a"
TASK_B = "task_org_b"
PROJECT_A = "prj_org_a"
PROJECT_B = "prj_org_b"
SHARE_TOKEN_A = "tok_org_a"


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


async def _seed_world(
    db_session,
    session_factory,
    *,
    allow_members: bool = True,
    visibility: str = VISIBILITY_ALL,
    recall_scope: str = SCOPE_MEMBERS,
    with_org_settings: bool = True,
):
    for uid in (OWNER, MEMBER, ADMIN, NON_MEMBER):
        await _seed_user(db_session, user_id=uid, email=f"{uid}@example.com")
    async with session_factory() as s:
        s.add_all(
            [
                Organization(id=ORG_A, name="Alpha Org", slug="alpha"),
                Organization(id=ORG_B, name="Beta Org", slug="beta"),
            ]
        )
        await s.flush()
        s.add_all(
            [
                Membership(user_id=OWNER, organization_id=ORG_A, role=ROLE_MEMBER),
                Membership(user_id=MEMBER, organization_id=ORG_A, role=ROLE_MEMBER),
                Membership(user_id=ADMIN, organization_id=ORG_A, role=ROLE_ADMIN),
                Membership(user_id=NON_MEMBER, organization_id=ORG_B, role=ROLE_ADMIN),
            ]
        )
        if with_org_settings:
            s.add(
                OrganizationSettings(
                    organization_id=ORG_A,
                    allow_members_view_all_tasks=allow_members,
                    workspace_task_visibility=visibility,
                    enable_task_sharing=True,
                    allow_public_task_sharing=True,
                    task_share_expiration_days=30,
                )
            )
        s.add_all(
            [
                Project(
                    id=PROJECT_A,
                    tenant_id=ORG_A,
                    organization_id=ORG_A,
                    user_id=OWNER,
                    key="github.com/acme/alpha",
                    name="Alpha Repo",
                    recall_scope=recall_scope,
                ),
                Project(
                    id=PROJECT_B,
                    tenant_id=ORG_B,
                    organization_id=ORG_B,
                    user_id=NON_MEMBER,
                    key="github.com/acme/beta",
                    name="Beta Repo",
                    recall_scope=SCOPE_ORGANIZATION,
                ),
            ]
        )
        s.add_all(
            [
                Task(
                    id=TASK_A,
                    user_id=OWNER,
                    organization_id=ORG_A,
                    project_id=PROJECT_A,
                    title=_TITLE,
                    prompt_excerpt=_SECRET_PROMPT,
                    workspace_path="/work/alpha",
                ),
                Task(
                    id=TASK_B,
                    user_id=NON_MEMBER,
                    organization_id=ORG_B,
                    project_id=PROJECT_B,
                    title="Beta Secret Task",
                    prompt_excerpt="BETA_SECRET_PROMPT_123",
                    workspace_path="/work/beta",
                ),
            ]
        )
        await _add_message(
            s, TASK_A, {"ts": 100, "type": "say", "say": "text", "text": _SECRET_BODY}
        )
        await _add_message(
            s,
            TASK_B,
            {"ts": 200, "type": "say", "say": "text", "text": "BETA_SECRET_BODY_456"},
        )
        s.add(
            TaskImage(
                task_id=TASK_A,
                message_ts=100,
                path="shot.png",
                mime="image/png",
                sha256="a" * 64,
                size=len(_PNG_BYTES),
                data=_PNG_BYTES,
            )
        )
        s.add(
            TaskShare(
                task_id=TASK_A,
                share_token=SHARE_TOKEN_A,
                visibility="organization",
                share_url=f"http://testserver/shared/{SHARE_TOKEN_A}",
            )
        )
        await _summarize(s, TASK_A, TASK_B)
        # Ensure our explicit prompt_excerpt/title stay set after summarize.
        task_a = await s.get(Task, TASK_A)
        task_a.title = _TITLE
        task_a.prompt_excerpt = _SECRET_PROMPT
        await s.commit()


def _expected_verdict(
    actor: str | None, allow_members: bool, visibility: str
) -> TeamTaskVerdict:
    if actor is None or actor == NON_MEMBER:
        return TeamTaskVerdict.NONE
    if actor == OWNER:
        return TeamTaskVerdict.OWNER
    if visibility in (VISIBILITY_FULL_LOCKDOWN, VISIBILITY_CREATOR):
        return TeamTaskVerdict.NONE
    if visibility == VISIBILITY_ADMINS_AND_CREATOR:
        return TeamTaskVerdict.READ if actor == ADMIN else TeamTaskVerdict.NONE
    if visibility == VISIBILITY_LIST_ONLY:
        return TeamTaskVerdict.LIST_ONLY if allow_members else TeamTaskVerdict.NONE
    if visibility == VISIBILITY_ALL:
        return TeamTaskVerdict.READ if allow_members else TeamTaskVerdict.NONE
    return TeamTaskVerdict.NONE


# --- 1. Exhaustive Tenant-Isolation Matrix ----------------------------------


@pytest.mark.parametrize("visibility", WORKSPACE_VISIBILITY_MODES)
@pytest.mark.parametrize("allow_members", [True, False])
@pytest.mark.parametrize("actor", [None, NON_MEMBER, MEMBER, ADMIN, OWNER])
async def test_team_access_matrix(
    client, db_session, session_factory, visibility, allow_members, actor
):
    await _seed_world(
        db_session,
        session_factory,
        allow_members=allow_members,
        visibility=visibility,
    )
    expected = _expected_verdict(actor, allow_members, visibility)

    # Service-layer verdict.
    access = await task_view_access_by_id(db_session, TASK_A, actor)
    assert access.verdict is expected

    from src.main import app

    if actor is None:
        app.dependency_overrides.pop(get_web_user_optional, None)
    else:
        _override_web_user(app, user_id=actor, email=f"{actor}@example.com")

    try:
        detail = client.get(f"/app/tasks/{TASK_A}", follow_redirects=False)
        image = client.get(
            f"/app/tasks/{TASK_A}/images",
            params={"ts": 100, "path": "shot.png"},
            follow_redirects=False,
        )
        team = client.get("/app?scope=team", follow_redirects=False)
        share = client.get(f"/shared/{SHARE_TOKEN_A}", follow_redirects=False)
        share_img = client.get(
            f"/shared/{SHARE_TOKEN_A}/images",
            params={"ts": 100, "path": "shot.png"},
            follow_redirects=False,
        )
    finally:
        app.dependency_overrides.pop(get_web_user_optional, None)

    if actor is None:
        assert detail.status_code == 303 and detail.headers["location"] == "/app/login"
        assert image.status_code == 303
        assert team.status_code == 303
        assert share.status_code == 303 or (
            visibility == VISIBILITY_FULL_LOCKDOWN and share.status_code == 404
        )
        return

    if expected is TeamTaskVerdict.NONE:
        assert detail.status_code == 404
        assert _SECRET_BODY not in detail.text
        assert _SECRET_PROMPT not in detail.text
        assert image.status_code == 404
        assert _TITLE not in team.text
        assert _SECRET_PROMPT not in team.text
        assert share.status_code == 404
        assert share_img.status_code == 404
        return

    # Allowed (LIST_ONLY, READ, or OWNER):
    assert detail.status_code == 200
    assert _TITLE in detail.text
    assert _TITLE in team.text

    if expected is TeamTaskVerdict.LIST_ONLY:
        assert _SECRET_BODY not in detail.text
        assert _SECRET_PROMPT not in detail.text
        assert "data-image-base" not in detail.text
        assert "Team summary · list-only" in detail.text
        assert image.status_code == 404
        assert _SECRET_PROMPT not in team.text
        assert "Summary only" in team.text
        # Share link must never bypass list-only!
        assert share.status_code == 404
        assert share_img.status_code == 404
    else:
        assert _SECRET_BODY in detail.text
        assert image.status_code == 200
        assert share.status_code == 200
        assert share_img.status_code == 200

    if expected is not TeamTaskVerdict.OWNER:
        # Strict read-only: NO delete, share, recall, or live-control UI!
        assert f"/app/tasks/{TASK_A}/delete" not in detail.text
        assert f"/app/tasks/{TASK_A}/share" not in detail.text
        assert f"/app/tasks/{TASK_A}/unshare" not in detail.text
        assert f"/app/tasks/{TASK_A}/recall" not in detail.text
        assert "live.js" not in detail.text
        assert 'id="live-controls"' not in detail.text
        assert 'action="/app/tasks/bulk-delete"' not in team.text
        assert f"/app/tasks/{TASK_A}/delete" not in team.text


async def test_unknown_visibility_fails_closed(db_session, session_factory):
    await _seed_world(db_session, session_factory, visibility="bogus-unknown-mode")
    assert (
        await task_view_access_by_id(db_session, TASK_A, MEMBER)
    ).verdict is TeamTaskVerdict.NONE
    assert (
        await task_view_access_by_id(db_session, TASK_A, ADMIN)
    ).verdict is TeamTaskVerdict.NONE
    assert (
        await task_view_access_by_id(db_session, TASK_A, OWNER)
    ).verdict is TeamTaskVerdict.OWNER


# --- 2. Cross-org Isolation & Never Trust JWT org_id ------------------------


async def test_cross_org_isolation_and_stale_claimed_org(
    client, db_session, session_factory
):
    await _seed_world(db_session, session_factory)

    # Admin of Org A cannot read Org B task even claiming org_a or org_b.
    assert (
        await task_view_access_by_id(db_session, TASK_B, ADMIN, claimed_org_id=ORG_B)
    ).verdict is TeamTaskVerdict.NONE
    assert (
        await task_view_access_by_id(db_session, TASK_B, ADMIN, claimed_org_id=ORG_A)
    ).verdict is TeamTaskVerdict.NONE

    # Removed member with stale claimed_org_id=ORG_A gets NONE.
    async with session_factory() as s:
        m = await s.scalar(
            select(Membership).where(
                Membership.user_id == MEMBER, Membership.organization_id == ORG_A
            )
        )
        await s.delete(m)
        await s.commit()
    assert (
        await task_view_access_by_id(db_session, TASK_A, MEMBER, claimed_org_id=ORG_A)
    ).verdict is TeamTaskVerdict.NONE

    # HTTP cross-org checks for Org A admin against Org B resources.
    from src.main import app

    _override_web_user(app, user_id=ADMIN, email=f"{ADMIN}@example.com")
    try:
        assert client.get(f"/app?scope=team&org={ORG_B}").status_code == 404
        assert client.get(f"/app/tasks/{TASK_B}").status_code == 404
        assert client.get(f"/app/projects/{PROJECT_B}").status_code == 404
        assert client.get(f"/app/organizations/{ORG_B}/settings").status_code == 404
        assert (
            client.post(
                f"/app/organizations/{ORG_B}/settings",
                data={"workspace_task_visibility": VISIBILITY_ALL},
            ).status_code
            == 404
        )
        team_a = client.get(f"/app?scope=team&org={ORG_A}")
        assert team_a.status_code == 200
        assert "Beta Secret Task" not in team_a.text
        assert _TITLE in team_a.text
    finally:
        app.dependency_overrides.pop(get_web_user_optional, None)


# --- 3. Project recall_scope Intersected with Org Policy --------------------


@pytest.mark.parametrize(
    "recall_scope,visibility,actor,sees_task_a",
    [
        (SCOPE_NONE, VISIBILITY_ALL, MEMBER, False),
        (SCOPE_OWNER, VISIBILITY_ALL, MEMBER, False),
        (SCOPE_MEMBERS, VISIBILITY_ALL, MEMBER, True),
        (SCOPE_ORGANIZATION, VISIBILITY_ALL, MEMBER, True),
        (SCOPE_MEMBERS, VISIBILITY_CREATOR, MEMBER, False),
        (SCOPE_MEMBERS, VISIBILITY_ADMINS_AND_CREATOR, MEMBER, False),
        (SCOPE_MEMBERS, VISIBILITY_ADMINS_AND_CREATOR, ADMIN, True),
        (SCOPE_MEMBERS, VISIBILITY_FULL_LOCKDOWN, ADMIN, False),
        (SCOPE_ORGANIZATION, VISIBILITY_LIST_ONLY, MEMBER, True),
        (SCOPE_NONE, VISIBILITY_FULL_LOCKDOWN, OWNER, True),
    ],
)
async def test_project_page_intersects_recall_scope_and_org_policy(
    client, db_session, session_factory, recall_scope, visibility, actor, sees_task_a
):
    await _seed_world(
        db_session,
        session_factory,
        recall_scope=recall_scope,
        visibility=visibility,
    )
    from src.main import app

    _override_web_user(app, user_id=actor, email=f"{actor}@example.com")
    try:
        resp = client.get(f"/app/projects/{PROJECT_A}")
    finally:
        app.dependency_overrides.pop(get_web_user_optional, None)

    assert resp.status_code == 200
    assert (_TITLE in resp.text) is sees_task_a
    if sees_task_a and visibility == VISIBILITY_LIST_ONLY and actor != OWNER:
        assert _SECRET_PROMPT not in resp.text
        assert "Summary only" in resp.text


# --- 4. Server Sharing Flag Cannot Be Overridden by Org Settings ------------


async def test_server_disable_sharing_cannot_be_overridden(
    client, db_session, session_factory, monkeypatch
):
    await _seed_world(db_session, session_factory)
    monkeypatch.setattr(settings, "enable_task_sharing", False)
    task = await db_session.get(Task, TASK_A)
    policy = await sharing_policy(db_session, task)
    assert policy.enabled is False
    assert policy.public_allowed is False

    from src.main import app

    _override_web_user(app, user_id=ADMIN, email=f"{ADMIN}@example.com")
    try:
        page = client.get(f"/app/organizations/{ORG_A}/settings")
    finally:
        app.dependency_overrides.pop(get_web_user_optional, None)
    assert page.status_code == 200
    assert "ENABLE_TASK_SHARING=false" in page.text


# --- 5. Org Admin Settings UI, RBAC, CSRF, CAS Version & Audit Log ----------


async def test_org_settings_rbac_and_read_only_get(client, db_session, session_factory):
    await _seed_world(db_session, session_factory, with_org_settings=False)
    from src.main import app

    # Anonymous -> 303 login.
    assert (
        client.get(
            f"/app/organizations/{ORG_A}/settings", follow_redirects=False
        ).status_code
        == 303
    )

    # Non-member -> uniform 404 on GET & POST.
    _override_web_user(app, user_id=NON_MEMBER, email=f"{NON_MEMBER}@example.com")
    try:
        assert client.get(f"/app/organizations/{ORG_A}/settings").status_code == 404
        assert (
            client.post(
                f"/app/organizations/{ORG_A}/settings",
                data={"workspace_task_visibility": VISIBILITY_ALL},
            ).status_code
            == 404
        )
        assert client.get("/app/organizations/org_missing/settings").status_code == 404
    finally:
        app.dependency_overrides.pop(get_web_user_optional, None)

    # Member (non-admin) -> 403 on GET & POST, no settings link on detail page.
    _override_web_user(app, user_id=MEMBER, email=f"{MEMBER}@example.com")
    try:
        assert client.get(f"/app/organizations/{ORG_A}/settings").status_code == 403
        assert (
            client.post(
                f"/app/organizations/{ORG_A}/settings",
                data={"workspace_task_visibility": VISIBILITY_ALL},
            ).status_code
            == 403
        )
        org_detail = client.get(f"/app/organizations/{ORG_A}")
        assert org_detail.status_code == 200
        assert f"/app/organizations/{ORG_A}/settings" not in org_detail.text
    finally:
        app.dependency_overrides.pop(get_web_user_optional, None)

    # Admin GET -> 200, read-only (no row written), CSP-clean, Authentik note.
    _override_web_user(app, user_id=ADMIN, email=f"{ADMIN}@example.com")
    try:
        org_detail = client.get(f"/app/organizations/{ORG_A}")
        assert f"/app/organizations/{ORG_A}/settings" in org_detail.text

        resp = client.get(f"/app/organizations/{ORG_A}/settings")
        assert resp.status_code == 200
        assert "Authentik-synced (read-only)" in resp.text
        assert "script-src 'self'" in resp.headers.get("content-security-policy", "")
        parser = _ScriptAndHandlerParser()
        parser.feed(resp.text)
        parser.close()
        for attrs, body in parser.scripts:
            if "src" in attrs:
                assert not body.strip()
            else:
                assert attrs.get("type") == "application/json"
        assert not parser.inline_handlers
    finally:
        app.dependency_overrides.pop(get_web_user_optional, None)

    # GET must not have written an OrganizationSettings row.
    async with session_factory() as s:
        count = await s.scalar(select(func.count()).select_from(OrganizationSettings))
    assert count == 0


async def test_org_settings_post_validation_clamping_cas_csrf_and_audit(
    client, db_session, session_factory, caplog
):
    await _seed_world(db_session, session_factory)
    from src.main import app

    _override_web_user(app, user_id=ADMIN, email=f"{ADMIN}@example.com")
    try:
        # CSRF: cookie-authenticated cross-origin POST rejected with 403.
        csrf_resp = client.post(
            f"/app/organizations/{ORG_A}/settings",
            headers={
                "Origin": "https://evil.example",
                "Cookie": f"{COOKIE_NAME}=dummy",
            },
            data={
                "expected_version": "0",
                "workspace_task_visibility": VISIBILITY_FULL_LOCKDOWN,
                "task_share_expiration_days": "7",
            },
            follow_redirects=False,
        )
        assert csrf_resp.status_code == 403

        # Invalid visibility -> 400.
        bad_vis = client.post(
            f"/app/organizations/{ORG_A}/settings",
            data={
                "expected_version": "0",
                "workspace_task_visibility": "invalid-mode",
                "task_share_expiration_days": "7",
            },
        )
        assert bad_vis.status_code == 400

        # Invalid expiration days -> 400.
        bad_days = client.post(
            f"/app/organizations/{ORG_A}/settings",
            data={
                "expected_version": "0",
                "workspace_task_visibility": VISIBILITY_LIST_ONLY,
                "task_share_expiration_days": "not-a-number",
            },
        )
        assert bad_days.status_code == 400

        # Valid update with out-of-range days clamped + audit log asserted.
        with caplog.at_level(logging.INFO, logger="src.services.settings_service"):
            ok = client.post(
                f"/app/organizations/{ORG_A}/settings",
                data={
                    "expected_version": "0",
                    "allow_members_view_all_tasks": "1",
                    "workspace_task_visibility": VISIBILITY_LIST_ONLY,
                    "record_task_messages": "1",
                    "enable_task_sharing": "1",
                    "task_share_expiration_days": "99999",
                },
                follow_redirects=False,
            )
        assert ok.status_code == 303
        assert ok.headers["location"] == f"/app/organizations/{ORG_A}/settings?saved=1"

        audit_records = [
            r
            for r in caplog.records
            if getattr(r, "event", None) == "org_settings_updated"
        ]
        assert len(audit_records) == 1
        rec = audit_records[0]
        assert rec.org_id == ORG_A
        assert rec.actor_user_id == ADMIN
        assert rec.new_version == 1
        assert "workspace_task_visibility" in rec.changed_fields
        assert "allow_public_task_sharing" in rec.changed_fields
        assert "task_share_expiration_days" in rec.changed_fields

        async with session_factory() as s:
            saved = await s.scalar(
                select(OrganizationSettings).where(
                    OrganizationSettings.organization_id == ORG_A
                )
            )
        assert saved.version == 1
        assert saved.workspace_task_visibility == VISIBILITY_LIST_ONLY
        assert saved.allow_public_task_sharing is False
        assert saved.task_share_expiration_days == 3650

        # Negative/zero days clamp to 1.
        clamp_low = client.post(
            f"/app/organizations/{ORG_A}/settings",
            data={
                "expected_version": "1",
                "workspace_task_visibility": VISIBILITY_ALL,
                "task_share_expiration_days": "-5",
            },
            follow_redirects=False,
        )
        assert clamp_low.status_code == 303
        async with session_factory() as s:
            saved = await s.scalar(
                select(OrganizationSettings).where(
                    OrganizationSettings.organization_id == ORG_A
                )
            )
        assert saved.version == 2
        assert saved.task_share_expiration_days == 1

        # Stale expected_version -> 409 conflict without overwriting.
        conflict = client.post(
            f"/app/organizations/{ORG_A}/settings",
            data={
                "expected_version": "1",
                "workspace_task_visibility": VISIBILITY_FULL_LOCKDOWN,
                "task_share_expiration_days": "42",
            },
            follow_redirects=False,
        )
        assert conflict.status_code == 409
        async with session_factory() as s:
            after = await s.scalar(
                select(OrganizationSettings).where(
                    OrganizationSettings.organization_id == ORG_A
                )
            )
        assert after.version == 2
        assert after.workspace_task_visibility == VISIBILITY_ALL
        assert after.task_share_expiration_days == 1
    finally:
        app.dependency_overrides.pop(get_web_user_optional, None)


# --- 6. Live Bridge Remains Strictly Owner-Only -----------------------------


async def test_sio_remains_strictly_owner_only(
    db_session, session_factory, monkeypatch
):
    await _seed_world(
        db_session,
        session_factory,
        allow_members=True,
        visibility=VISIBILITY_ALL,
    )
    monkeypatch.setattr(sio_module, "async_session_factory", session_factory)
    # Owner allowed.
    refusal, _folder = await sio_module._owned_task(OWNER, TASK_A)
    assert refusal is None
    assert await sio_module._task_access(OWNER, TASK_A) is True

    # Org admin and org member MUST remain forbidden even in visibility="all".
    for other in (ADMIN, MEMBER, NON_MEMBER):
        refusal, folder = await sio_module._owned_task(other, TASK_A)
        assert refusal == {"success": False, "error": "forbidden"}
        assert folder is None
        assert await sio_module._task_access(other, TASK_A) is False


# --- 7. Review Regressions --------------------------------------------------


async def test_team_org_filter_form_has_no_duplicate_hidden_org_input(
    client, db_session, session_factory
):
    """When a user belongs to multiple orgs, #filter-form must emit only the
    <select name='org'> and NOT a hidden <input name='org'> that traps the user."""
    await _seed_world(db_session, session_factory)
    async with session_factory() as s:
        s.add(Membership(user_id=OWNER, organization_id=ORG_B, role=ROLE_MEMBER))
        await s.commit()

    from src.main import app

    _override_web_user(app, user_id=OWNER, email=f"{OWNER}@example.com")
    try:
        resp = client.get(f"/app?scope=team&org={ORG_A}")
    finally:
        app.dependency_overrides.pop(get_web_user_optional, None)

    assert resp.status_code == 200
    form_match = re.search(
        r'<form id="filter-form".*?</form>', resp.text, flags=re.DOTALL
    )
    assert form_match is not None
    form_html = form_match.group(0)
    assert '<select name="org"' in form_html
    assert 'type="hidden" name="org"' not in form_html
    assert 'name="subtasks"' not in form_html
    assert 'name="live"' not in form_html
    assert 'name="shared"' not in form_html
    assert 'id="delete-dialog"' not in resp.text


@pytest.mark.parametrize(
    "allow_members,visibility",
    [
        (True, VISIBILITY_CREATOR),
        (True, VISIBILITY_ADMINS_AND_CREATOR),
        (True, VISIBILITY_LIST_ONLY),
        (True, VISIBILITY_FULL_LOCKDOWN),
        (False, VISIBILITY_ALL),
        (False, VISIBILITY_LIST_ONLY),
    ],
)
@pytest.mark.parametrize("actor", [None, NON_MEMBER, MEMBER, ADMIN, OWNER])
async def test_public_share_blocked_under_restricted_org_policy(
    client, db_session, session_factory, allow_members, visibility, actor
):
    await _seed_world(
        db_session,
        session_factory,
        allow_members=allow_members,
        visibility=visibility,
    )
    async with session_factory() as s:
        share = await s.scalar(
            select(TaskShare).where(TaskShare.share_token == SHARE_TOKEN_A)
        )
        share.visibility = "public"
        await s.commit()

    from src.main import app

    if actor is None:
        app.dependency_overrides.pop(get_web_user_optional, None)
    else:
        _override_web_user(app, user_id=actor, email=f"{actor}@example.com")

    try:
        resp = client.get(f"/shared/{SHARE_TOKEN_A}", follow_redirects=False)
        img = client.get(
            f"/shared/{SHARE_TOKEN_A}/images",
            params={"ts": 100, "path": "shot.png"},
            follow_redirects=False,
        )
    finally:
        app.dependency_overrides.pop(get_web_user_optional, None)

    if actor == OWNER:
        assert resp.status_code == 200
        assert _SECRET_BODY in resp.text
        assert img.status_code == 200
    else:
        assert resp.status_code == 404
        assert _SECRET_BODY not in resp.text
        assert _SECRET_PROMPT not in resp.text
        assert img.status_code == 404


async def test_org_settings_post_requires_expected_version(
    client, db_session, session_factory
):
    await _seed_world(db_session, session_factory)
    from src.main import app

    _override_web_user(app, user_id=ADMIN, email=f"{ADMIN}@example.com")
    try:
        missing = client.post(
            f"/app/organizations/{ORG_A}/settings",
            data={
                "workspace_task_visibility": VISIBILITY_FULL_LOCKDOWN,
                "task_share_expiration_days": "7",
            },
        )
    finally:
        app.dependency_overrides.pop(get_web_user_optional, None)

    assert missing.status_code == 400
    async with session_factory() as s:
        row = await s.scalar(
            select(OrganizationSettings).where(
                OrganizationSettings.organization_id == ORG_A
            )
        )
    assert row.version == 0
    assert row.workspace_task_visibility == VISIBILITY_ALL
