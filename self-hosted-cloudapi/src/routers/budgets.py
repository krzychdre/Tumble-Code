"""Spend budgets JSON API (/api/budgets/summary) and web CRUD routes.

- ``GET /api/budgets/summary`` uses Bearer auth (``get_current_user``) and
  ``response_model_exclude_none=True`` so Zod ``.optional()`` clients never see
  JSON ``null``.
- Personal budget POST routes under ``/app/settings/budgets`` are strictly
  owner-only (uniform 404 for unknown or foreign budget IDs) and CSRF-protected
  by ``CsrfOriginMiddleware``.
- Organization budget POST routes under
  ``/app/organizations/{org_id}/settings/budgets`` require DB-verified
  ``ROLE_ADMIN`` (non-member 404, ``org:member`` 403), are CSRF-protected, and
  emit structured audit logs on create, update, and delete.
"""

from __future__ import annotations

from urllib.parse import quote

from fastapi import APIRouter, Depends, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession

from src.database import get_db
from src.dependencies import get_current_user
from src.routers.web_page import (
    WebPage,
    not_found_page,
    require_web_page,
    safe_local_redirect,
)
from src.schemas.budgets import BudgetSummaryItem, BudgetSummaryResponse
from src.services.budgets import (
    BudgetValidationError,
    create_budget,
    delete_budget,
    get_org_budget,
    get_personal_budget,
    list_user_budgets_with_status,
    update_budget,
)
from src.services.organizations import ROLE_ADMIN, membership_of
from src.services.task_access import org_settings_for
from src.utils.clientzone import UTC

router = APIRouter(tags=["budgets"])
web_router = APIRouter(tags=["web"])


def _budget_not_found(
    request: Request, web: WebPage, back_href: str, back_label: str
) -> HTMLResponse:
    return not_found_page(
        request,
        web["user"],
        heading="Budget not found",
        hint="It does not exist, or you do not have permission to access it.",
        back_href=back_href,
        back_label=back_label,
    )


@router.get(
    "/api/budgets/summary",
    response_model=BudgetSummaryResponse,
    response_model_exclude_none=True,
)
async def get_budgets_summary(
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Return active personal and organization spend budgets for the caller."""
    user_id = current_user["user_id"]
    evaluations = await list_user_budgets_with_status(
        db, user_id, zone=UTC, include_disabled=False
    )
    items = [
        BudgetSummaryItem(
            id=ev.budget.id,
            scope=ev.scope,  # type: ignore[arg-type]
            organization_id=ev.budget.organization_id,
            organization_name=ev.organization_name,
            project_id=ev.budget.project_id,
            project_name=ev.project_name,
            period=ev.budget.period,  # type: ignore[arg-type]
            spend_microusd=ev.spend_microusd,
            limit_microusd=ev.limit_microusd,
            warn_pct=ev.warn_pct,
            pct=ev.pct,
            status=ev.status,  # type: ignore[arg-type]
            enabled=bool(ev.budget.enabled),
            period_start=ev.period_start_iso,
        )
        for ev in evaluations
    ]
    return BudgetSummaryResponse(
        budgets=items,
        has_warning=any(item.status == "warning" for item in items),
        has_exceeded=any(item.status == "exceeded" for item in items),
    )


async def _render_personal_error(
    request: Request, web: WebPage, error: str
) -> HTMLResponse:
    from src.routers.web_settings import _settings_response

    return await _settings_response(request, web, budget_error=error, status_code=400)


async def _render_org_error(
    request: Request, web: WebPage, organization, error: str
) -> HTMLResponse:
    from src.routers.web_organizations import _render_org_settings

    org_id = organization["id"] if isinstance(organization, dict) else organization.id
    row = await org_settings_for(web["db"], org_id)
    return await _render_org_settings(
        request, web, organization, row, budget_error=error, status_code=400
    )


# --- Personal budget CRUD (/app/settings/budgets) ---------------------------


@web_router.post("/app/settings/budgets")
async def create_personal_budget(
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    form = await request.form()
    try:
        await create_budget(
            web["db"],
            user_id=web["user"]["user_id"],
            organization_id=None,
            project_id=str(form.get("project_id", "")),
            period_raw=form.get("period"),
            limit_raw=form.get("limit_usd"),
            warn_pct_raw=form.get("warn_pct"),
            enabled=form.get("enabled", "1") == "1",
        )
    except BudgetValidationError as exc:
        await web["db"].rollback()
        return await _render_personal_error(request, web, str(exc))
    await web["db"].commit()
    return RedirectResponse(url="/app/settings?budget_saved=1#budgets", status_code=303)


@web_router.post("/app/settings/budgets/{budget_id}")
async def update_personal_budget(
    request: Request,
    budget_id: str,
    web: WebPage = Depends(require_web_page),
):
    budget = await get_personal_budget(web["db"], web["user"]["user_id"], budget_id)
    if budget is None:
        return _budget_not_found(request, web, "/app/settings", "Back to settings")
    form = await request.form()
    try:
        await update_budget(
            web["db"],
            budget,
            actor_user_id=web["user"]["user_id"],
            project_id=str(form.get("project_id", "")),
            period_raw=form.get("period"),
            limit_raw=form.get("limit_usd"),
            warn_pct_raw=form.get("warn_pct"),
            enabled=form.get("enabled") == "1",
        )
    except BudgetValidationError as exc:
        await web["db"].rollback()
        return await _render_personal_error(request, web, str(exc))
    await web["db"].commit()
    return RedirectResponse(url="/app/settings?budget_saved=1#budgets", status_code=303)


@web_router.post("/app/settings/budgets/{budget_id}/delete")
async def delete_personal_budget(
    request: Request,
    budget_id: str,
    web: WebPage = Depends(require_web_page),
):
    budget = await get_personal_budget(web["db"], web["user"]["user_id"], budget_id)
    if budget is None:
        return _budget_not_found(request, web, "/app/settings", "Back to settings")
    await delete_budget(web["db"], budget, actor_user_id=web["user"]["user_id"])
    await web["db"].commit()
    return RedirectResponse(url="/app/settings?budget_saved=1#budgets", status_code=303)


# --- Organization budget CRUD (/app/organizations/{org_id}/settings/budgets) -


async def _require_org_admin(request: Request, web: WebPage, org_id: str):
    from src.routers.web_organizations import _org_forbidden, _org_not_found

    mine = await membership_of(web["db"], org_id, web["user"]["user_id"])
    if mine is None:
        return None, _org_not_found(request, web)
    if mine.role != ROLE_ADMIN:
        return None, _org_forbidden(request, web, org_id, mine.organization.name)
    # Snapshot before any rollback can expire the ORM instance.
    return {"id": mine.organization.id, "name": mine.organization.name}, None


@web_router.post("/app/organizations/{org_id}/settings/budgets")
async def create_org_budget(
    request: Request,
    org_id: str,
    web: WebPage = Depends(require_web_page),
):
    organization, error_resp = await _require_org_admin(request, web, org_id)
    if error_resp is not None:
        return error_resp
    form = await request.form()
    try:
        await create_budget(
            web["db"],
            user_id=web["user"]["user_id"],
            organization_id=organization["id"],
            project_id=str(form.get("project_id", "")),
            period_raw=form.get("period"),
            limit_raw=form.get("limit_usd"),
            warn_pct_raw=form.get("warn_pct"),
            enabled=form.get("enabled", "1") == "1",
        )
    except BudgetValidationError as exc:
        await web["db"].rollback()
        return await _render_org_error(request, web, organization, str(exc))
    await web["db"].commit()
    return RedirectResponse(
        url=safe_local_redirect(
            f"/app/organizations/{quote(organization['id'], safe='')}/settings?budget_saved=1#budgets",
            "/app/organizations",
        ),
        status_code=303,
    )


@web_router.post("/app/organizations/{org_id}/settings/budgets/{budget_id}")
async def update_org_budget(
    request: Request,
    org_id: str,
    budget_id: str,
    web: WebPage = Depends(require_web_page),
):
    organization, error_resp = await _require_org_admin(request, web, org_id)
    if error_resp is not None:
        return error_resp
    budget = await get_org_budget(web["db"], organization["id"], budget_id)
    if budget is None:
        return _budget_not_found(
            request,
            web,
            f"/app/organizations/{quote(organization['id'], safe='')}/settings",
            "Back to organization settings",
        )
    form = await request.form()
    try:
        await update_budget(
            web["db"],
            budget,
            actor_user_id=web["user"]["user_id"],
            project_id=str(form.get("project_id", "")),
            period_raw=form.get("period"),
            limit_raw=form.get("limit_usd"),
            warn_pct_raw=form.get("warn_pct"),
            enabled=form.get("enabled") == "1",
        )
    except BudgetValidationError as exc:
        await web["db"].rollback()
        return await _render_org_error(request, web, organization, str(exc))
    await web["db"].commit()
    return RedirectResponse(
        url=safe_local_redirect(
            f"/app/organizations/{quote(organization['id'], safe='')}/settings?budget_saved=1#budgets",
            "/app/organizations",
        ),
        status_code=303,
    )


@web_router.post("/app/organizations/{org_id}/settings/budgets/{budget_id}/delete")
async def delete_org_budget(
    request: Request,
    org_id: str,
    budget_id: str,
    web: WebPage = Depends(require_web_page),
):
    organization, error_resp = await _require_org_admin(request, web, org_id)
    if error_resp is not None:
        return error_resp
    budget = await get_org_budget(web["db"], organization["id"], budget_id)
    if budget is None:
        return _budget_not_found(
            request,
            web,
            f"/app/organizations/{quote(organization['id'], safe='')}/settings",
            "Back to organization settings",
        )
    await delete_budget(web["db"], budget, actor_user_id=web["user"]["user_id"])
    await web["db"].commit()
    return RedirectResponse(
        url=safe_local_redirect(
            f"/app/organizations/{quote(organization['id'], safe='')}/settings?budget_saved=1#budgets",
            "/app/organizations",
        ),
        status_code=303,
    )
