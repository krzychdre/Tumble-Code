"""Organizations and their members, copied from Authentik groups.

Authentik is where organizations are managed; the cloud keeps a copy so that
tasks, projects and the session token can refer to an organization by id.

* A group with the attribute ``tumble_organization: "<slug>"`` is an
  organization: ``Organization.slug`` is that value, ``Organization.name`` the
  group's name. Its direct members are ``org:member``.
* A group with ``tumble_organization_admins: "<slug>"`` lists the
  organization's admins (``org:admin``), who are members even when they are
  not in the first group.
* People are matched by Authentik's user ``uid``, which is the OIDC ``sub``
  the cloud stores as ``users.authentik_id``. Someone who never signed in to
  the cloud has no user row and is skipped until their first sign-in.

The sync runs at startup, every ``SYNC_SECONDS`` and after every sign-in. An
organization that no longer has a group keeps its row (tasks and projects
point at it) and loses its members.

The role strings are the ones the Clerk-compatible membership endpoint answers
with.
"""

import asyncio
import logging
from collections import defaultdict
from dataclasses import dataclass
from typing import Any

import httpx
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src.auth.authentik import fetch_groups
from src.models.organization import Membership, Organization
from src.models.user import User
from src.services.periodic import run_periodic
from src.services.problems.base import chunks
from src.utils.pagination import paginate

logger = logging.getLogger(__name__)

ROLE_ADMIN = "org:admin"
ROLE_MEMBER = "org:member"

ORGANIZATION_ATTRIBUTE = "tumble_organization"
ADMINS_ATTRIBUTE = "tumble_organization_admins"

SYNC_SECONDS = 300
PAGE_SIZE = 25

# The background loop and a sign-in both sync; one at a time, so two of them
# never insert the same organization or membership.
_sync_lock = asyncio.Lock()


async def membership_of(
    db: AsyncSession, org_id: str, user_id: str
) -> Membership | None:
    """The user's membership in the organization, with the organization loaded."""
    return await db.scalar(
        select(Membership)
        .where(Membership.organization_id == org_id, Membership.user_id == user_id)
        .options(selectinload(Membership.organization))
    )


async def administered_organizations(
    db: AsyncSession, user_id: str
) -> list[Organization]:
    """The organizations the user is an admin of, by name."""
    result = await db.scalars(
        select(Organization)
        .join(Membership)
        .where(Membership.user_id == user_id, Membership.role == ROLE_ADMIN)
        .order_by(func.lower(Organization.name), Organization.id)
    )
    return list(result.all())


@dataclass(frozen=True)
class OrganizationRow:
    organization: Organization
    role: str
    member_count: int


async def organization_list_page(
    db: AsyncSession, user_id: str, query: str, page: int
) -> tuple[list[OrganizationRow], dict]:
    """One page of the user's organizations whose name contains ``query``, by
    name, and the pager's fields (utils/pagination.paginate)."""
    conditions = [Membership.user_id == user_id]
    if query:
        conditions.append(Organization.name.icontains(query, autoescape=True))
    mine = select(Organization, Membership.role).join(Membership).where(*conditions)
    total = await db.scalar(select(func.count()).select_from(mine.subquery()))
    pager = paginate(total, page, PAGE_SIZE)
    rows = (
        await db.execute(
            mine.order_by(func.lower(Organization.name), Organization.id)
            .limit(PAGE_SIZE)
            .offset(pager["offset"])
        )
    ).all()
    if rows:
        counts = dict(
            (
                await db.execute(
                    select(Membership.organization_id, func.count())
                    .where(Membership.organization_id.in_([o.id for o, _ in rows]))
                    .group_by(Membership.organization_id)
                )
            ).all()
        )
    else:
        counts = {}
    return [OrganizationRow(o, role, counts.get(o.id, 0)) for o, role in rows], pager


async def member_page(
    db: AsyncSession, org_id: str, page: int
) -> tuple[list[Membership], dict]:
    """One page of the organization's memberships with their users, admins
    first, then by e-mail, and the pager's fields."""
    total = await db.scalar(
        select(func.count()).where(Membership.organization_id == org_id)
    )
    pager = paginate(total, page, PAGE_SIZE)
    result = await db.scalars(
        select(Membership)
        .join(User)
        .where(Membership.organization_id == org_id)
        .options(selectinload(Membership.user))
        .order_by(Membership.role != ROLE_ADMIN, func.lower(User.email), Membership.id)
        .limit(PAGE_SIZE)
        .offset(pager["offset"])
    )
    return list(result.all()), pager


async def fetch_organization_groups() -> list[dict[str, Any]] | None:
    """Fetch Authentik groups without holding a database transaction."""
    try:
        return await fetch_groups()
    except (httpx.HTTPError, ValueError) as error:
        logger.warning(
            "[organizations] could not read Authentik's groups, memberships unchanged "
            "(check AUTHENTIK_API_TOKEN): %r",
            error,
        )
        return None


async def sync_organizations_from_groups(
    db: AsyncSession, groups: list[dict[str, Any]]
) -> None:
    """Reconcile organizations and memberships from already-fetched groups."""
    async with _sync_lock:
        await reconcile_organizations(db, groups)
        await db.commit()


async def sync_organizations(db: AsyncSession) -> None:
    """Fetch Authentik's groups and reconcile, committing ``db``.

    Commits/releases any open read transaction before the HTTP call so no DB
    connection is held while waiting on Authentik.
    """
    await db.rollback()
    groups = await fetch_organization_groups()
    if groups is None:
        return
    await sync_organizations_from_groups(db, groups)


async def reconcile_organizations(
    db: AsyncSession, groups: list[dict[str, Any]]
) -> None:
    """Make organizations and memberships match Authentik's ``groups``."""
    names: dict[str, str] = {}
    members: dict[str, set[str]] = defaultdict(set)
    admins: dict[str, set[str]] = defaultdict(set)
    uids: set[str] = set()
    for group in groups:
        active = {user["uid"] for user in group["users_obj"] if user["is_active"]}
        uids |= active
        slug = group["attributes"].get(ORGANIZATION_ATTRIBUTE)
        if slug:
            names[slug] = group["name"]
            members[slug] |= active
        admin_slug = group["attributes"].get(ADMINS_ATTRIBUTE)
        if admin_slug:
            admins[admin_slug] |= active

    user_ids: dict[str, str] = {}
    if uids:
        for batch in chunks(sorted(uids)):
            rows = await db.execute(
                select(User.authentik_id, User.id).where(User.authentik_id.in_(batch))
            )
            user_ids.update(rows.all())

    unmatched_admin_slugs = sorted(slug for slug in admins if slug not in names)
    for slug in unmatched_admin_slugs:
        logger.warning(
            "[organizations] %s=%r matches no %s group; ignoring admin group",
            ADMINS_ATTRIBUTE,
            slug,
            ORGANIZATION_ATTRIBUTE,
        )

    organizations = list((await db.scalars(select(Organization))).all())
    by_slug = {o.slug: o for o in organizations if o.slug}
    for slug, name in names.items():
        if slug in by_slug:
            by_slug[slug].name = name
        else:
            organization = Organization(slug=slug, name=name)
            db.add(organization)
            organizations.append(organization)
    await db.flush()

    current: dict[str, dict[str, Membership]] = defaultdict(dict)
    for membership in (await db.scalars(select(Membership))).all():
        current[membership.organization_id][membership.user_id] = membership

    for organization in organizations:
        wanted: dict[str, str] = {}
        if organization.slug in names:
            for uid in members[organization.slug]:
                wanted[uid] = ROLE_MEMBER
            for uid in admins[organization.slug]:
                wanted[uid] = ROLE_ADMIN
        roles = {user_ids[uid]: role for uid, role in wanted.items() if uid in user_ids}

        existing = current[organization.id]
        for user_id, membership in existing.items():
            if user_id not in roles:
                await db.delete(membership)
            else:
                membership.role = roles[user_id]
        for user_id, role in roles.items():
            if user_id not in existing:
                db.add(
                    Membership(
                        user_id=user_id, organization_id=organization.id, role=role
                    )
                )
    await db.flush()


async def run_organization_sync_loop() -> None:
    """Sync now and then every ``SYNC_SECONDS``, forever."""
    await run_periodic(
        "organizations", SYNC_SECONDS, sync_organizations, sleep_first=False
    )
