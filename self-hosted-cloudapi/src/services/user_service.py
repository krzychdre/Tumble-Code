"""User and organization service."""

from typing import Optional, List

from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from sqlalchemy.orm import selectinload

from src.database import dialect_insert
from src.models.user import User
from src.models.organization import Membership
from src.models.settings import OrganizationSettings, UserSettings


async def get_user_by_id(db: AsyncSession, user_id: str) -> Optional[User]:
    """Get a user by their ID."""
    result = await db.execute(select(User).where(User.id == user_id))
    return result.scalar_one_or_none()


async def get_user_memberships(db: AsyncSession, user_id: str) -> List[Membership]:
    """Get all organization memberships for a user."""
    result = await db.execute(
        select(Membership)
        .where(Membership.user_id == user_id)
        .options(selectinload(Membership.organization))
    )
    return list(result.scalars().all())


async def is_member_of(db: AsyncSession, user_id: str, org_id: str) -> bool:
    """True when the user has a Membership in the organization."""
    result = await db.execute(
        select(Membership.id)
        .where(Membership.user_id == user_id, Membership.organization_id == org_id)
        .limit(1)
    )
    return result.scalar_one_or_none() is not None


async def effective_org_id(
    db: AsyncSession, user_id: str, claimed_org_id: Optional[str]
) -> Optional[str]:
    """Return ``claimed_org_id`` only while ``user_id`` is still a member of it."""
    if not claimed_org_id:
        return None
    return claimed_org_id if await is_member_of(db, user_id, claimed_org_id) else None


async def get_or_create_org_settings(
    db: AsyncSession, org_id: str
) -> OrganizationSettings:
    """Get or create organization settings atomically."""
    result = await db.execute(
        select(OrganizationSettings).where(
            OrganizationSettings.organization_id == org_id
        )
    )
    settings = result.scalar_one_or_none()
    if settings is not None:
        return settings
    upsert_insert = dialect_insert(db)
    if upsert_insert is None:
        settings = OrganizationSettings(organization_id=org_id)
        db.add(settings)
        await db.flush()
        return settings
    await db.execute(
        upsert_insert(OrganizationSettings)
        .values(organization_id=org_id)
        .on_conflict_do_nothing(index_elements=["organization_id"])
    )
    result = await db.execute(
        select(OrganizationSettings).where(
            OrganizationSettings.organization_id == org_id
        )
    )
    return result.scalar_one()


async def get_or_create_user_settings(db: AsyncSession, user_id: str) -> UserSettings:
    """Get or create user settings atomically."""
    result = await db.execute(
        select(UserSettings).where(UserSettings.user_id == user_id)
    )
    settings = result.scalar_one_or_none()
    if settings is not None:
        return settings
    upsert_insert = dialect_insert(db)
    if upsert_insert is None:
        settings = UserSettings(user_id=user_id)
        db.add(settings)
        await db.flush()
        return settings
    await db.execute(
        upsert_insert(UserSettings)
        .values(user_id=user_id)
        .on_conflict_do_nothing(index_elements=["user_id"])
    )
    result = await db.execute(
        select(UserSettings).where(UserSettings.user_id == user_id)
    )
    return result.scalar_one()
