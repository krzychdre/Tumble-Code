"""Who may open a task page (``/app/tasks/{task_id}``), a team/project session
feed, an image, or a shared task's page (``/shared/{share_token}``).

One policy, decided in one place:

Team / organization task access (``task_view_access``):
* task missing -> ``NONE`` (uniform 404);
* task owner -> ``OWNER`` (always allowed);
* anonymous or personal task (``organization_id is None``) -> ``NONE``;
* viewer's membership in ``task.organization_id`` is ALWAYS re-verified in the
  DB (never trust a JWT ``org_id`` claim alone); non-members -> ``NONE``;
* ``OrganizationSettings.workspace_task_visibility`` and
  ``OrganizationSettings.allow_members_view_all_tasks``:
    - ``"full-lockdown"``: owner only (blocks even ``org:admin``);
    - ``"creator"``: owner only;
    - ``"admins-and-creator"``: owner or ``org:admin`` (``READ``);
    - ``"list-only"``: when ``allow_members_view_all_tasks`` is True, members
      get ``LIST_ONLY`` (summary rows only — MUST suppress message bodies,
      prompt excerpts, and images); when False, ``NONE``;
    - ``"all"``: when ``allow_members_view_all_tasks`` is True, members get
      ``READ`` (read-only detail); when False, ``NONE``;
    - any unknown value fails closed (``NONE``).

Project-scoped feeds additionally intersect ``Project.recall_scope``
(``none`` | ``owner`` | ``members`` | ``organization``) with the org policy.

Shared link access (``shared_view_access``):
* no share with the token, or a share past its ``expires_at`` (the
  organization's link lifetime, share_policy): not found, for everybody;
* sharing switched off for the task (server or organization policy,
  src/services/share_policy.py): not found for everybody but the owner;
* ``full-lockdown`` blocks non-owner viewing even on share links;
* a public share while public sharing is switched off: treated as an
  organization share;
* a public share: anybody, signed in or not;
* any other share viewed anonymously: sign in first;
* any other share viewed signed in: the task's owner, or a member of the
  organization the task belongs to permitted to read the full body by
  ``task_view_access`` (so ``list-only``, ``creator``, ``admins-and-creator``,
  and ``allow_members_view_all_tasks=False`` are never bypassed via a share).

The live bridge's ``task:join`` and ``task:command`` (src/realtime/sio.py) are
a different, narrower rule: only the task's owner may join or control,
whatever the org visibility or share says.
"""

from dataclasses import dataclass
from datetime import datetime, timezone
from enum import Enum
from typing import Optional

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.auth.web_session import WebUser
from src.models.organization import Membership, Organization
from src.models.project import (
    SCOPE_MEMBERS,
    SCOPE_NONE,
    SCOPE_ORGANIZATION,
    SCOPE_OWNER,
    Project,
)
from src.models.settings import OrganizationSettings
from src.models.task import Task, TaskShare
from src.services.organizations import ROLE_ADMIN, membership_of
from src.services.share_policy import sharing_policy
from src.services.user_service import effective_org_id

VISIBILITY_ALL = "all"
VISIBILITY_LIST_ONLY = "list-only"
VISIBILITY_ADMINS_AND_CREATOR = "admins-and-creator"
VISIBILITY_CREATOR = "creator"
VISIBILITY_FULL_LOCKDOWN = "full-lockdown"

WORKSPACE_VISIBILITY_MODES = (
    VISIBILITY_ALL,
    VISIBILITY_LIST_ONLY,
    VISIBILITY_ADMINS_AND_CREATOR,
    VISIBILITY_CREATOR,
    VISIBILITY_FULL_LOCKDOWN,
)

WORKSPACE_VISIBILITY_LABELS = {
    VISIBILITY_ALL: "All organization members (read-only detail)",
    VISIBILITY_LIST_ONLY: "List only (hide bodies, excerpts, and images)",
    VISIBILITY_ADMINS_AND_CREATOR: "Organization admins and creator only",
    VISIBILITY_CREATOR: "Creator only",
    VISIBILITY_FULL_LOCKDOWN: "Full lockdown (creator only, blocks admins)",
}


async def task_owner(db: AsyncSession, task_id: str) -> Optional[str]:
    """The id of the user who owns ``task_id``; None when there is no such task."""
    return await db.scalar(select(Task.user_id).where(Task.id == task_id))


class TeamTaskVerdict(Enum):
    NONE = "none"
    LIST_ONLY = "list_only"
    READ = "read"
    OWNER = "owner"


@dataclass(frozen=True)
class TeamTaskAccess:
    verdict: TeamTaskVerdict
    task: Optional[Task] = None
    is_owner: bool = False
    role: Optional[str] = None
    org_settings: Optional[OrganizationSettings] = None

    @property
    def allowed(self) -> bool:
        return self.verdict is not TeamTaskVerdict.NONE

    @property
    def can_read_body(self) -> bool:
        return self.verdict in (TeamTaskVerdict.READ, TeamTaskVerdict.OWNER)

    @property
    def is_list_only(self) -> bool:
        return self.verdict is TeamTaskVerdict.LIST_ONLY


async def org_settings_for(
    db: AsyncSession, org_id: Optional[str]
) -> Optional[OrganizationSettings]:
    """Read-only lookup of ``OrganizationSettings`` for ``org_id`` (never writes)."""
    if not org_id:
        return None
    return await db.scalar(
        select(OrganizationSettings).where(
            OrganizationSettings.organization_id == org_id
        )
    )


def effective_org_policy(
    org_settings: Optional[OrganizationSettings],
) -> tuple[bool, str]:
    """Return ``(allow_members_view_all_tasks, workspace_task_visibility)``.

    Without an ``OrganizationSettings`` row, model defaults apply
    (``allow_members_view_all_tasks=True``, ``workspace_task_visibility="all"``).
    """
    if org_settings is None:
        return True, VISIBILITY_ALL
    allow_members = org_settings.allow_members_view_all_tasks is not False
    visibility = org_settings.workspace_task_visibility or VISIBILITY_ALL
    return allow_members, visibility


def org_feed_verdict(
    role: str, org_settings: Optional[OrganizationSettings]
) -> TeamTaskVerdict:
    """The access verdict a non-owner member with ``role`` gets on org tasks."""
    allow_members, visibility = effective_org_policy(org_settings)
    if visibility in (VISIBILITY_FULL_LOCKDOWN, VISIBILITY_CREATOR):
        return TeamTaskVerdict.NONE
    if visibility == VISIBILITY_ADMINS_AND_CREATOR:
        return TeamTaskVerdict.READ if role == ROLE_ADMIN else TeamTaskVerdict.NONE
    if visibility == VISIBILITY_LIST_ONLY:
        return TeamTaskVerdict.LIST_ONLY if allow_members else TeamTaskVerdict.NONE
    if visibility == VISIBILITY_ALL:
        return TeamTaskVerdict.READ if allow_members else TeamTaskVerdict.NONE
    # Unknown visibility values fail closed.
    return TeamTaskVerdict.NONE


async def task_view_access(
    db: AsyncSession,
    task: Optional[Task],
    user_id: Optional[str],
    *,
    claimed_org_id: Optional[str] = None,
) -> TeamTaskAccess:
    """Decide what ``user_id`` may view of ``task``.

    Always re-verifies active organization membership in the database and never
    trusts ``claimed_org_id`` on its own.
    """
    if task is None:
        return TeamTaskAccess(TeamTaskVerdict.NONE)
    if user_id and task.user_id == user_id:
        return TeamTaskAccess(TeamTaskVerdict.OWNER, task=task, is_owner=True)
    if not user_id or not task.organization_id:
        return TeamTaskAccess(TeamTaskVerdict.NONE, task=task)

    # If a caller supplied a JWT org claim, re-verify it against the DB; it can
    # never grant access to an organization the user is not currently a member of.
    if claimed_org_id is not None:
        verified_org = await effective_org_id(db, user_id, claimed_org_id)
        if verified_org != task.organization_id:
            return TeamTaskAccess(TeamTaskVerdict.NONE, task=task)

    membership = await membership_of(db, task.organization_id, user_id)
    if membership is None:
        return TeamTaskAccess(TeamTaskVerdict.NONE, task=task)

    org_settings = await org_settings_for(db, task.organization_id)
    verdict = org_feed_verdict(membership.role, org_settings)
    return TeamTaskAccess(
        verdict=verdict,
        task=task,
        is_owner=False,
        role=membership.role,
        org_settings=org_settings,
    )


async def task_view_access_by_id(
    db: AsyncSession,
    task_id: str,
    user_id: Optional[str],
    *,
    claimed_org_id: Optional[str] = None,
) -> TeamTaskAccess:
    """Load ``task_id`` and evaluate ``task_view_access``."""
    task = await db.scalar(select(Task).where(Task.id == task_id))
    return await task_view_access(db, task, user_id, claimed_org_id=claimed_org_id)


def project_task_verdict(
    project: Project,
    task: Task,
    user_id: str,
    role: Optional[str],
    org_settings: Optional[OrganizationSettings],
) -> TeamTaskVerdict:
    """Verdict for ``task`` inside a project-scoped feed.

    Intersects ``Project.recall_scope`` with ``OrganizationSettings`` policy.
    """
    if task.user_id == user_id:
        return TeamTaskVerdict.OWNER
    if not project.organization_id or task.organization_id != project.organization_id:
        return TeamTaskVerdict.NONE
    if not role:
        return TeamTaskVerdict.NONE
    if project.recall_scope in (SCOPE_NONE, SCOPE_OWNER):
        return TeamTaskVerdict.NONE
    if project.recall_scope not in (SCOPE_MEMBERS, SCOPE_ORGANIZATION):
        return TeamTaskVerdict.NONE
    return org_feed_verdict(role, org_settings)


@dataclass(frozen=True)
class OrgAccessSummary:
    organization: Organization
    role: str
    org_settings: Optional[OrganizationSettings]
    team_verdict: TeamTaskVerdict


async def team_memberships_with_settings(
    db: AsyncSession, user_id: str
) -> list[OrgAccessSummary]:
    """All organizations ``user_id`` actively belongs to (from DB) with their
    settings and the resulting team read verdict for non-owner tasks."""
    rows = (
        await db.execute(
            select(Membership, Organization)
            .join(Organization, Organization.id == Membership.organization_id)
            .where(Membership.user_id == user_id)
            .order_by(Organization.name, Organization.id)
        )
    ).all()
    if not rows:
        return []
    org_ids = [org.id for _m, org in rows]
    settings_rows = (
        await db.scalars(
            select(OrganizationSettings).where(
                OrganizationSettings.organization_id.in_(org_ids)
            )
        )
    ).all()
    by_org = {s.organization_id: s for s in settings_rows}
    return [
        OrgAccessSummary(
            organization=org,
            role=membership.role,
            org_settings=by_org.get(org.id),
            team_verdict=org_feed_verdict(membership.role, by_org.get(org.id)),
        )
        for membership, org in rows
    ]


class ShareVerdict(Enum):
    ALLOWED = "allowed"
    NOT_FOUND = "not_found"
    LOGIN_REQUIRED = "login_required"


@dataclass(frozen=True)
class ShareAccess:
    verdict: ShareVerdict
    share: Optional[TaskShare] = None
    task: Optional[Task] = None
    is_owner: bool = False


def share_expired(share: TaskShare, now: Optional[datetime] = None) -> bool:
    """Whether the link has passed its ``expires_at`` (never, without one)."""
    expires_at = share.expires_at
    if expires_at is None:
        return False
    # SQLite gives the stored UTC time back without its zone.
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    return expires_at <= (now or datetime.now(timezone.utc))


async def shared_view_access(
    db: AsyncSession, share_token: str, user: Optional[WebUser]
) -> ShareAccess:
    """Decide whether ``user`` (None when anonymous) may view the task shared
    under ``share_token``."""
    share = await db.scalar(
        select(TaskShare).where(TaskShare.share_token == share_token)
    )

    if share is None or share_expired(share):
        return ShareAccess(ShareVerdict.NOT_FOUND)

    # The share link is live (remote-controllable) only for the task's owner, so a
    # freshly-shared task is drivable straight from its share URL. Anonymous and
    # non-owner viewers stay strictly read-only. The backend independently enforces
    # the same owner-only rule (task:join DB ownership check + per-user command relay).
    task = await db.scalar(select(Task).where(Task.id == share.task_id))
    is_owner = user is not None and task is not None and task.user_id == user["user_id"]

    policy = await sharing_policy(db, task) if task is not None else None
    if policy is not None and not policy.enabled and not is_owner:
        return ShareAccess(ShareVerdict.NOT_FOUND, share=share, task=task)

    # Organization visibility policy also closes pre-existing share links:
    # * ``full-lockdown`` blocks all non-owner share views (including admins);
    # * any restricted mode (``list-only``, ``admins-and-creator``, ``creator``,
    #   or ``allow_members_view_all_tasks=False``) blocks non-owner public share
    #   links so full conversation bodies and images cannot leak publicly.
    org_allow_members = True
    org_visibility = VISIBILITY_ALL
    if task is not None and task.organization_id is not None and not is_owner:
        org_settings = await org_settings_for(db, task.organization_id)
        org_allow_members, org_visibility = effective_org_policy(org_settings)
        if org_visibility == VISIBILITY_FULL_LOCKDOWN:
            return ShareAccess(ShareVerdict.NOT_FOUND, share=share, task=task)

    public = share.visibility == "public" and (policy is None or policy.public_allowed)
    if (
        public
        and task is not None
        and task.organization_id is not None
        and not is_owner
        and (org_visibility != VISIBILITY_ALL or not org_allow_members)
    ):
        return ShareAccess(ShareVerdict.NOT_FOUND, share=share, task=task)

    if not public and user is None:
        # Organization/private share viewed anonymously: require login.
        return ShareAccess(ShareVerdict.LOGIN_REQUIRED, share=share)

    # For non-public shares, enforce DB org membership AND org visibility policy
    # through the centralized ``task_view_access`` rule so restricted modes
    # (list-only, creator, admins-and-creator, allow_members_view_all_tasks=False)
    # cannot be bypassed via a share link.
    if not public and not is_owner:
        viewer_id = user["user_id"] if user is not None else None
        team_access = await task_view_access(db, task, viewer_id)
        if not team_access.can_read_body:
            return ShareAccess(ShareVerdict.NOT_FOUND, share=share, task=task)

    return ShareAccess(ShareVerdict.ALLOWED, share=share, task=task, is_owner=is_owner)
