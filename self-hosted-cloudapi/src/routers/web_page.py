"""The shared preamble of every web-panel page.

Every /app endpoint starts the same way: resolve the signed-in browser user
(redirect to /app/login when there is none) and open a database session, and
every HTML page ends the same way: a TemplateResponse whose context carries
the user and the highlighted nav tab. ``require_web_page`` and
``render_page`` write those once, so a new page states its template and its
nav tab instead of re-typing the rest. ``not_found_page`` is the one 404 an
/app page answers for an unknown or someone else's thing: unknown and
foreign were deliberately indistinguishable before, and must stay so.
"""

from typing import Optional, TypedDict
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from fastapi import Depends, Request
from fastapi.responses import HTMLResponse
from sqlalchemy.ext.asyncio import AsyncSession

from config.settings import settings
from src.auth.web_session import WebUser, require_web_user
from src.database import get_db
from src.realtime.hub import registry
from src.services.budgets import alert_banners_for_user
from src.services.client_kind import CLIENT_LABELS
from src.utils.clientzone import client_zone
from src.web.templating import templates


class WebPage(TypedDict):
    """What every /app page handler starts with: who is asking, the database
    session to answer with, and the reader's time zone (utils/clientzone)."""

    user: WebUser
    db: AsyncSession
    zone: ZoneInfo
    budget_alerts: list


_NO_ALERT_BANNER_SUFFIXES = (
    "/images",
    "/attention",
    ".md",
    ".jsonl",
)


def _wants_budget_alerts(request: Request) -> bool:
    """Budget alert banners only render inside full HTML pages (base.html)."""
    if request.method != "GET":
        return False
    return not request.url.path.endswith(_NO_ALERT_BANNER_SUFFIXES)


async def require_web_page(
    request: Request,
    user: WebUser = Depends(require_web_user),
    db: AsyncSession = Depends(get_db),
) -> WebPage:
    """The signed-in user plus the page's database session, in one dependency.

    Built on ``require_web_user``, which is built on ``get_web_user_optional``:
    overriding either of those in tests signs a reader in here too, exactly as
    before.
    """
    zone = client_zone(request)
    budget_alerts = (
        await alert_banners_for_user(db, user["user_id"], zone=zone)
        if _wants_budget_alerts(request)
        else []
    )
    return WebPage(user=user, db=db, zone=zone, budget_alerts=budget_alerts)


def is_phone(request: Request) -> bool:
    """A phone browser: "Mobi" is in the user agent of every phone browser and
    of no tablet or desktop one."""
    return "Mobi" in request.headers.get("user-agent", "")


def safe_local_redirect(path: str, fallback: str = "/app") -> str:
    """Ensure a redirect target stays strictly same-origin and relative."""
    if not path or not path.startswith("/") or path.startswith("//") or "\\" in path:
        return fallback
    if any(ord(c) < 0x20 or ord(c) == 0x7F for c in path):
        return fallback
    parts = urlsplit(path)
    if parts.scheme or parts.netloc:
        return fallback
    return path


def _bridge_summary(user_id: str) -> dict:
    """Compact online-bridge summary for the shell topbar."""
    if not settings.bridge_enabled:
        return {"bridge_enabled": False, "live_count": 0, "bridge_windows": []}
    windows = []
    for _sid, inst in registry.windows(user_id):
        path = inst.get("workspacePath") or ""
        label = (
            path.replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]
            or path
            or "No folder"
        )
        kind = inst.get("clientKind") or ""
        windows.append(
            {
                "label": label,
                "path": path,
                "client": CLIENT_LABELS.get(kind, kind or "VS Code"),
            }
        )
    return {
        "bridge_enabled": True,
        "live_count": len(registry.live_tasks(user_id)),
        "bridge_windows": windows,
    }


def render_page(
    request: Request,
    page: WebPage,
    template_name: str,
    nav_active: str,
    /,
    **context,
) -> HTMLResponse:
    """Render an /app page: the user, the highlighted nav tab, the zone the
    page was computed in (``app.js`` reloads once if the browser's differs)
    and whether a phone asked (base.html puts the sections at the bottom),
    plus whatever the page itself has to say."""
    return templates.TemplateResponse(
        request,
        template_name,
        {
            "user": page["user"],
            "nav_active": nav_active,
            "page_zone": page["zone"].key,
            "phone": is_phone(request),
            "budget_alerts": page.get("budget_alerts", ()),
            **_bridge_summary(page["user"]["user_id"]),
            **context,
        },
    )


def not_found_page(
    request: Request,
    user: Optional[WebUser],
    /,
    heading: str = "",
    hint: str = "",
    back_href: str = "/app",
    back_label: str = "Back to your tasks",
) -> HTMLResponse:
    """The 404 an /app page answers for a thing that is unknown or someone
    else's - the same response either way, so the page discloses nothing
    about what else exists.

    Every argument has the template's own default (``not_found.html``), so a
    plain unknown-task 404 needs none of them and a page with its own wording
    states it explicitly.
    """
    return templates.TemplateResponse(
        request,
        "not_found.html",
        {
            "user": user,
            "heading": heading,
            "hint": hint,
            "back_href": back_href,
            "back_label": back_label,
        },
        status_code=404,
    )
