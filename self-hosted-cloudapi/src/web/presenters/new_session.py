"""The "New session" form: the projects a session can start in right now."""

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.project import Project
from src.realtime.sio import project_windows


async def startable_projects(db: AsyncSession, user_id: str) -> list[tuple[str, str]]:
    """``(id, name)`` of each project a VS Code window of the user has open, by name."""
    windows = await project_windows(db, user_id)
    if not windows:
        return []
    rows = await db.execute(
        select(Project.id, Project.name)
        .where(Project.id.in_(windows))
        .order_by(func.lower(Project.name))
    )
    return [(project_id, name) for project_id, name in rows]
