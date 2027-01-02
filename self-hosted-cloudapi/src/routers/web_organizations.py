"""Organizations (/app/organizations): a filtered, paged list of the reader's
organizations, each one's page with its members, and organization admin
settings (/app/organizations/{org_id}/settings).

Organizations and memberships come from Authentik groups
(services/organizations) and stay read-only here; the pages link to Authentik's
admin panel where they are managed. An organization the reader is not a member
of answers the same 404 as an unknown one. Non-admin members get 403 on the
settings page.
"""

from functools import partial
from typing import Optional
from urllib.parse import quote, urlencode

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import HTMLResponse, RedirectResponse

from config.auth import front_channel
from config.settings import settings
from src.models.settings import OrganizationSettings
from src.routers.web_page import (
    WebPage,
    not_found_page,
    render_page,
    require_web_page,
    safe_local_redirect,
)
from src.services.budgets import (
    PERIOD_LABELS as BUDGET_PERIOD_LABELS,
    list_org_budgets,
    org_projects_for,
)
from src.services.organizations import (
    ROLE_ADMIN,
    ROLE_MEMBER,
    member_page,
    membership_of,
    organization_list_page,
)
from src.services.settings_service import (
    MAX_SHARE_EXPIRATION_DAYS,
    MIN_SHARE_EXPIRATION_DAYS,
    OrgSettingsVersionConflict,
    update_organization_settings,
)
from src.services.task_access import (
    VISIBILITY_ALL,
    WORKSPACE_VISIBILITY_LABELS,
    WORKSPACE_VISIBILITY_MODES,
    org_settings_for,
)

router = APIRouter(tags=["web"])

ROLE_LABELS = {ROLE_ADMIN: "Admin", ROLE_MEMBER: "Member"}


def _authentik_groups_url(request: Request) -> str:
    """Authentik's admin page for groups, on the host this browser can reach."""
    base = front_channel(request.headers.get("host")).authentik_base
    return f"{base}/if/admin/#/identity/groups"


def _org_not_found(request: Request, web: WebPage) -> HTMLResponse:
    return not_found_page(
        request,
        web["user"],
        heading="Organization not found",
        hint="It does not exist, or you are not one of its members.",
        back_href="/app/organizations",
        back_label="Back to your organizations",
    )


def _org_forbidden(request: Request, web: WebPage, org_id: str, org_name: str):
    response = render_page(
        request,
        web,
        "org_forbidden.html",
        "settings",
        org_id=org_id,
        org_name=org_name,
    )
    response.status_code = 403
    return response


def _settings_view(row: Optional[OrganizationSettings]) -> dict:
    """Normalized settings dict for rendering (read-only; never writes defaults)."""
    if row is None:
        return {
            "version": 0,
            "allow_members_view_all_tasks": True,
            "workspace_task_visibility": VISIBILITY_ALL,
            "record_task_messages": True,
            "enable_task_sharing": True,
            "allow_public_task_sharing": True,
            "task_share_expiration_days": 30,
        }
    return {
        "version": int(row.version or 0),
        "allow_members_view_all_tasks": row.allow_members_view_all_tasks is not False,
        "workspace_task_visibility": row.workspace_task_visibility or VISIBILITY_ALL,
        "record_task_messages": row.record_task_messages is not False,
        "enable_task_sharing": row.enable_task_sharing is not False,
        "allow_public_task_sharing": row.allow_public_task_sharing is not False,
        "task_share_expiration_days": row.task_share_expiration_days
        if row.task_share_expiration_days and row.task_share_expiration_days > 0
        else 30,
    }


async def _render_org_settings(
    request: Request,
    web: WebPage,
    organization,
    row: Optional[OrganizationSettings],
    *,
    saved: bool = False,
    error: Optional[str] = None,
    budget_saved: bool = False,
    budget_error: Optional[str] = None,
    status_code: int = 200,
) -> HTMLResponse:
    org_id = organization["id"] if isinstance(organization, dict) else organization.id
    budgets = await list_org_budgets(
        web["db"],
        org_id,
        actor_user_id=web["user"]["user_id"],
        zone=web["zone"],
        include_disabled=True,
    )
    budget_projects = await org_projects_for(web["db"], org_id)
    response = render_page(
        request,
        web,
        "org_settings.html",
        "settings",
        organization=organization,
        org_settings=_settings_view(row),
        visibility_modes=WORKSPACE_VISIBILITY_LABELS,
        server_sharing_enabled=settings.enable_task_sharing,
        server_public_sharing_enabled=settings.allow_public_task_sharing,
        min_expiration_days=MIN_SHARE_EXPIRATION_DAYS,
        max_expiration_days=MAX_SHARE_EXPIRATION_DAYS,
        authentik_groups_url=_authentik_groups_url(request),
        saved=saved,
        error=error,
        budgets=budgets,
        budget_projects=budget_projects,
        budget_period_labels=BUDGET_PERIOD_LABELS,
        budget_base_url=f"/app/organizations/{org_id}/settings/budgets",
        budget_heading="Organization spend budgets",
        budget_lead="Admin-only spend budgets tracked from snapshotted organization usage rollups. Changes are audit-logged.",
        budget_saved=budget_saved,
        budget_error=budget_error,
    )
    response.status_code = status_code
    return response


@router.get("/app/organizations", response_class=HTMLResponse)
async def organizations_page(
    request: Request,
    q: str = Query(""),
    page: int = Query(1),
    web: WebPage = Depends(require_web_page),
):
    q = q.strip()
    rows, pager = await organization_list_page(
        web["db"], web["user"]["user_id"], q, page
    )
    return render_page(
        request,
        web,
        "organizations.html",
        "settings",
        rows=rows,
        q=q,
        page_url=partial(_page_url, "/app/organizations", q),
        role_labels=ROLE_LABELS,
        authentik_groups_url=_authentik_groups_url(request),
        **pager,
    )


@router.get("/app/organizations/{org_id}", response_class=HTMLResponse)
async def organization_page(
    request: Request,
    org_id: str,
    page: int = Query(1),
    web: WebPage = Depends(require_web_page),
):
    mine = await membership_of(web["db"], org_id, web["user"]["user_id"])
    if mine is None:
        return _org_not_found(request, web)
    members, pager = await member_page(web["db"], org_id, page)
    return render_page(
        request,
        web,
        "organization_detail.html",
        "settings",
        organization=mine.organization,
        is_admin=mine.role == ROLE_ADMIN,
        members=members,
        page_url=partial(_page_url, f"/app/organizations/{org_id}", ""),
        role_labels=ROLE_LABELS,
        authentik_groups_url=_authentik_groups_url(request),
        **pager,
    )


@router.get("/app/organizations/{org_id}/settings", response_class=HTMLResponse)
async def organization_settings_page(
    request: Request,
    org_id: str,
    saved: str = Query(""),
    budget_saved: str = Query(""),
    web: WebPage = Depends(require_web_page),
):
    """Organization admin settings form (read-only on GET)."""
    mine = await membership_of(web["db"], org_id, web["user"]["user_id"])
    if mine is None:
        return _org_not_found(request, web)
    if mine.role != ROLE_ADMIN:
        return _org_forbidden(request, web, org_id, mine.organization.name)
    row = await org_settings_for(web["db"], org_id)
    return await _render_org_settings(
        request,
        web,
        mine.organization,
        row,
        saved=saved == "1",
        budget_saved=budget_saved == "1",
    )


@router.post("/app/organizations/{org_id}/settings", response_class=HTMLResponse)
async def save_organization_settings(
    request: Request,
    org_id: str,
    web: WebPage = Depends(require_web_page),
):
    """Validate and save allow-listed organization settings with CAS version check."""
    mine = await membership_of(web["db"], org_id, web["user"]["user_id"])
    if mine is None:
        return _org_not_found(request, web)
    if mine.role != ROLE_ADMIN:
        return _org_forbidden(request, web, org_id, mine.organization.name)

    db = web["db"]
    form = await request.form()

    visibility = str(form.get("workspace_task_visibility", "")).strip()
    if visibility not in WORKSPACE_VISIBILITY_MODES:
        row = await org_settings_for(db, org_id)
        return await _render_org_settings(
            request,
            web,
            mine.organization,
            row,
            error="Invalid task visibility mode selected; nothing was saved.",
            status_code=400,
        )

    raw_days = str(form.get("task_share_expiration_days", "")).strip()
    if raw_days == "":
        current = await org_settings_for(db, org_id)
        days = (
            current.task_share_expiration_days
            if current is not None
            and current.task_share_expiration_days
            and current.task_share_expiration_days > 0
            else 30
        )
    else:
        try:
            days = int(raw_days)
        except ValueError:
            row = await org_settings_for(db, org_id)
            return await _render_org_settings(
                request,
                web,
                mine.organization,
                row,
                error="Share expiration days must be a whole number; nothing was saved.",
                status_code=400,
            )

    raw_version = str(form.get("expected_version", "")).strip()
    if raw_version == "":
        row = await org_settings_for(db, org_id)
        return await _render_org_settings(
            request,
            web,
            mine.organization,
            row,
            error="Missing settings version; please reload and try again.",
            status_code=400,
        )
    try:
        expected_version = int(raw_version)
    except ValueError:
        row = await org_settings_for(db, org_id)
        return await _render_org_settings(
            request,
            web,
            mine.organization,
            row,
            error="Invalid settings version; please reload and try again.",
            status_code=400,
        )

    org_snapshot = {"id": mine.organization.id, "name": mine.organization.name}
    try:
        await update_organization_settings(
            db,
            org_id,
            web["user"]["user_id"],
            allow_members_view_all_tasks=form.get("allow_members_view_all_tasks")
            == "1",
            workspace_task_visibility=visibility,
            record_task_messages=form.get("record_task_messages") == "1",
            enable_task_sharing=form.get("enable_task_sharing") == "1",
            allow_public_task_sharing=form.get("allow_public_task_sharing") == "1",
            task_share_expiration_days=days,
            expected_version=expected_version,
        )
    except OrgSettingsVersionConflict:
        await db.rollback()
        fresh = await org_settings_for(db, org_id)
        return await _render_org_settings(
            request,
            web,
            org_snapshot,
            fresh,
            error=(
                "Settings were updated by another admin. "
                "The latest values have been loaded — please review and save again."
            ),
            status_code=409,
        )

    await db.commit()
    return RedirectResponse(
        url=safe_local_redirect(
            f"/app/organizations/{quote(org_snapshot['id'], safe='')}/settings?saved=1",
            "/app/organizations",
        ),
        status_code=303,
    )


def _page_url(path: str, q: str, page: int) -> str:
    """``path`` at ``page``, keeping the name filter."""
    query = urlencode({k: v for k, v in {"q": q, "page": page}.items() if v})
    return f"{path}?{query}"
