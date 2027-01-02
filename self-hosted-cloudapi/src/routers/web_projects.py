"""Projects (/app/projects): a filtered, paged list of the reader's projects,
and each project's own page with its recall scope and merging; starting a
session in a project (/app/sessions).

Reached from the Settings page and highlighted under its tab, like the
organizations pages. The rules live in services/projects. A project the reader
may not see answers the same 404 as an unknown one, and so do the forms of a
project the reader may not manage; a refused change redirects back to the
project's page with an error code, never with free text.
"""

from functools import partial
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import HTMLResponse, PlainTextResponse, RedirectResponse

from sqlalchemy import select

from starlette.datastructures import UploadFile

from src.models.project import SCOPE_MEMBERS, SCOPE_NONE, SCOPE_ORGANIZATION, Project
from src.models.task import Task
from src.models.user import User
from src.realtime.sio import (
    START_TIMEOUT_S,
    project_window_choices,
    project_windows,
    resolve_start_window,
    start_task,
)
from src.realtime.validation import (
    MAX_SESSION_PROMPT_CHARS,
    START_IMAGES_MAX,
    START_IMAGES_TOTAL_MAX_B64_BYTES,
    START_IMAGE_MAX_B64_BYTES,
    START_IMAGE_MAX_RAW_BYTES,
    encode_image_bytes,
    validate_images,
    validate_mode,
    validate_profile_name,
    validate_target_client,
    validate_target_window,
)
from src.routers.events import capped_request
from src.routers.web_page import WebPage, not_found_page, render_page, require_web_page
from src.services.model_scorecard import compute_model_scorecard
from src.services.organizations import membership_of
from src.services.projects import (
    NAME_MAX,
    ProjectError,
    manageable_project,
    merge_names,
    merge_project,
    merge_target,
    project_access,
    project_facts,
    project_list_page,
    renamed_count,
    scopes_for,
    spaces_for,
    update_project,
)
from src.services.task_access import (
    TeamTaskVerdict,
    org_feed_verdict,
    org_settings_for,
    project_task_verdict,
)
from src.web.presenters.task_list import author_label
from src.web.presenters.task_rows import _list_row

router = APIRouter(tags=["web"])

ERROR_MESSAGES = {
    "bad_name": f"A project needs a name of at most {NAME_MAX} characters.",
    "bad_scope": "That recall choice is not available for this project.",
    "bad_merge": "A project can only be merged into another project of the same space.",
    "name_taken": "Another project of this space already has that name. Choose another one.",
    "no_prompt": "Write what the new session should do.",
    "prompt_too_long": f"Write a prompt of at most {MAX_SESSION_PROMPT_CHARS:,} characters.",
    "bad_mode": "Mode must be a lowercase slug (letters, digits, hyphens, underscores, max 64 chars).",
    "bad_profile": "Profile name must be at most 128 characters with no control characters.",
    "bad_target": "Choose a valid target client or window.",
    "bad_image": "Attachments must be valid PNG, JPEG, WebP, or GIF images.",
    "too_many_images": f"Attach at most {START_IMAGES_MAX} images.",
    "image_too_large": "Each image must be at most 2 MB base64 (6 MB total).",
    "no_window": "No VS Code window has this project open now. Open one of its folders in VS Code and try again.",
    "not_started": f"The VS Code window did not start the session within {START_TIMEOUT_S} seconds. It may still start: look for it in Tasks.",
}


@router.get("/app/projects", response_class=HTMLResponse)
async def projects_page(
    request: Request,
    q: str = Query(""),
    space: str = Query(""),
    recall: str = Query(""),
    renamed: str = Query(""),
    page: int = Query(1),
    web: WebPage = Depends(require_web_page),
):
    q = q.strip()
    spaces = await spaces_for(web["db"], web["user"]["user_id"])
    rows, pager = await project_list_page(
        web["db"], spaces, q, space, recall, renamed, page
    )
    filters = {"q": q, "space": space, "recall": recall, "renamed": renamed}
    return render_page(
        request,
        web,
        "projects.html",
        "settings",
        rows=rows,
        spaces=spaces,
        filters=filters,
        filtered=any(filters.values()),
        renamed_count=await renamed_count(web["db"], spaces),
        page_url=partial(_list_url, filters),
        scopes_for=scopes_for,
        **pager,
    )


@router.get("/app/projects/{project_id}", response_class=HTMLResponse)
async def project_page(
    request: Request,
    project_id: str,
    error: str = Query(""),
    web: WebPage = Depends(require_web_page),
):
    access = await project_access(web["db"], web["user"]["user_id"], project_id)
    if access is None:
        return not_found_page(
            request,
            web["user"],
            heading="Project not found",
            hint="It does not exist, or it belongs to a space you are not part of.",
            back_href="/app/projects",
            back_label="Back to your projects",
        )
    task_count, folders = await project_facts(web["db"], access.project)
    windows = await project_windows(web["db"], web["user"]["user_id"])
    window_choices = await project_window_choices(
        web["db"], web["user"]["user_id"], access.project.id
    )
    project_sessions, sessions_note = await _project_sessions(
        web["db"], access.project, web["user"]["user_id"]
    )
    scorecard_org_id = await _scorecard_org_scope(
        web["db"], access.project, web["user"]["user_id"]
    )
    scorecard = await compute_model_scorecard(
        web["db"],
        web["user"]["user_id"],
        period="all",
        zone=web["zone"],
        organization_id=scorecard_org_id,
        project_id=access.project.id,
    )
    return render_page(
        request,
        web,
        "project_detail.html",
        "settings",
        access=access,
        project=access.project,
        task_count=task_count,
        folders=folders,
        scopes=scopes_for(access.project),
        merge_names=await merge_names(web["db"], access.project)
        if access.can_manage
        else [],
        error=ERROR_MESSAGES.get(error),
        name_max=NAME_MAX,
        window=windows.get(access.project.id),
        window_choices=window_choices,
        project_sessions=project_sessions,
        sessions_note=sessions_note,
        scorecard=scorecard,
    )


@router.post("/app/projects/{project_id}")
async def update_project_action(
    request: Request,
    project_id: str,
    web: WebPage = Depends(require_web_page),
):
    project = await _manageable(web, project_id)
    form = await request.form()
    try:
        await update_project(
            web["db"], project, str(form.get("name", "")), str(form.get("scope", ""))
        )
    except ProjectError as error:
        return _back(project, error.code)
    await web["db"].commit()
    return RedirectResponse(f"/app/projects/{project.id}", status_code=303)


@router.post("/app/projects/{project_id}/merge")
async def merge_project_action(
    request: Request,
    project_id: str,
    web: WebPage = Depends(require_web_page),
):
    source = await _manageable(web, project_id)
    form = await request.form()
    try:
        target = await merge_target(web["db"], source, str(form.get("into", "")))
        await merge_project(web["db"], source, target)
    except ProjectError as error:
        return _back(source, error.code)
    await web["db"].commit()
    return RedirectResponse(f"/app/projects/{target.id}", status_code=303)


# Hard cap for POST /app/sessions body: 4 x 2 MB base64 images + prompt + multipart overhead.
MAX_SESSION_REQUEST_BYTES = 10 * 1024 * 1024


@router.post("/app/sessions")
async def start_session_action(
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """Start a session in a project from the web: a new task in the newest
    VS Code window that has the project's folder open, then its live page."""
    raw_content_length = request.headers.get("content-length")
    if raw_content_length is not None:
        try:
            content_length = int(raw_content_length)
        except ValueError:
            return PlainTextResponse(
                "Invalid Content-Length", status_code=status.HTTP_400_BAD_REQUEST
            )
        if content_length < 0 or content_length > MAX_SESSION_REQUEST_BYTES:
            return PlainTextResponse(
                "Request body too large",
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            )

    form = await capped_request(request, MAX_SESSION_REQUEST_BYTES).form(
        max_files=8,
        max_fields=32,
        max_part_size=START_IMAGE_MAX_B64_BYTES + 64,
    )
    try:
        user_id = web["user"]["user_id"]
        from_tasks = str(form.get("from", "")) == "tasks"
        project_id = str(form.get("project", "")).strip()
        if not project_id:
            if from_tasks:
                return RedirectResponse(
                    "/app?session_error=no_project", status_code=303
                )
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND)
        access = await project_access(web["db"], user_id, project_id)
        if access is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND)
        target_id = access.project.id

        def _fail(code: str) -> RedirectResponse:
            if from_tasks:
                return RedirectResponse(f"/app?session_error={code}", status_code=303)
            return RedirectResponse(
                f"/app/projects/{target_id}?error={code}", status_code=303
            )

        text = str(form.get("text", "")).strip()
        if not text:
            return _fail("no_prompt")
        if len(text) > MAX_SESSION_PROMPT_CHARS:
            return _fail("prompt_too_long")

        mode, err = validate_mode(form.get("mode"))
        if err:
            return _fail(err)
        raw_profile = form.get("profile_name")
        if raw_profile is None:
            raw_profile = form.get("profileName")
        profile_name, err = validate_profile_name(raw_profile)
        if err:
            return _fail(err)
        raw_client = form.get("target_client")
        if raw_client is None:
            raw_client = form.get("targetClient")
        target_client, err = validate_target_client(raw_client)
        if err:
            return _fail(err)
        raw_window = form.get("target_window")
        if raw_window is None:
            raw_window = form.get("targetWindow")
        target_window, err = validate_target_window(raw_window)
        if err:
            return _fail(err)

        images, err = await _read_session_images(form)
        if err:
            return _fail(err)
    finally:
        await form.close()

    window = await resolve_start_window(
        web["db"],
        user_id,
        target_id,
        target_client=target_client,
        target_window=target_window,
    )
    if window is None:
        return _fail("no_window")
    # Release any open DB transaction before waiting on the extension bridge.
    await web["db"].rollback()
    task_id = await start_task(
        window,
        text,
        mode=mode,
        profile_name=profile_name,
        images=images,
        target_client=target_client,
    )
    if task_id is None:
        return _fail("not_started")
    return RedirectResponse(f"/app/tasks/{task_id}", status_code=303)


async def _read_session_images(form) -> tuple[list[str] | None, str | None]:
    """Read and validate attached images from form data URLs or file uploads."""
    collected: list[str] = []
    total_b64 = 0

    for item in form.getlist("images"):
        if isinstance(item, str) and item.strip():
            collected.append(item.strip())

    if collected:
        validated, err = validate_images(collected)
        if err:
            return None, err
        collected = list(validated or [])
        total_b64 = sum(len(url.split(",", 1)[1]) for url in collected)

    for item in form.getlist("image_files"):
        if not isinstance(item, UploadFile):
            continue
        if not item.filename and not item.size:
            continue
        if len(collected) >= START_IMAGES_MAX:
            return None, "too_many_images"
        raw = await item.read(START_IMAGE_MAX_RAW_BYTES + 1)
        if not raw:
            continue
        data_url, b64_len, err = encode_image_bytes(raw, item.content_type or "")
        if err or data_url is None or b64_len is None:
            return None, err or "bad_image"
        total_b64 += b64_len
        if total_b64 > START_IMAGES_TOTAL_MAX_B64_BYTES:
            return None, "image_too_large"
        collected.append(data_url)

    return (collected or None), None


async def _manageable(web: WebPage, project_id: str) -> Project:
    project = await manageable_project(web["db"], web["user"]["user_id"], project_id)
    if project is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND)
    return project


def _back(project: Project, error: str) -> RedirectResponse:
    return RedirectResponse(
        f"/app/projects/{project.id}?error={error}", status_code=303
    )


async def _project_sessions(
    db, project: Project, user_id: str, limit: int = 50
) -> tuple[list[dict], str]:
    """Visible sessions for ``project``, intersecting ``Project.recall_scope``
    and ``OrganizationSettings`` policy."""
    role = None
    org_settings = None
    note = ""
    if project.organization_id is not None:
        membership = await membership_of(db, project.organization_id, user_id)
        if membership is None:
            return [], ""
        role = membership.role
        org_settings = await org_settings_for(db, project.organization_id)
        team_verdict = org_feed_verdict(role, org_settings)
        if project.recall_scope == SCOPE_NONE:
            note = "Team session sharing is off for this project's recall scope. Showing your own sessions only."
        elif project.recall_scope not in (SCOPE_MEMBERS, SCOPE_ORGANIZATION):
            note = "Recall scope is owner-only. Showing your own sessions only."
        elif team_verdict is TeamTaskVerdict.NONE:
            note = "Organization visibility settings restrict viewing teammates' sessions. Showing your own sessions only."
        elif team_verdict is TeamTaskVerdict.LIST_ONLY:
            note = "Summary only: teammates' conversation bodies, prompt excerpts, and images are hidden by organization policy."

    stmt = (
        select(Task, User)
        .join(User, User.id == Task.user_id, isouter=True)
        .where(Task.project_id == project.id)
    )
    if project.organization_id is None:
        stmt = stmt.where(Task.user_id == user_id)
    else:
        stmt = stmt.where(Task.organization_id == project.organization_id)
        if project.recall_scope not in (SCOPE_MEMBERS, SCOPE_ORGANIZATION):
            stmt = stmt.where(Task.user_id == user_id)
        elif org_feed_verdict(role, org_settings) is TeamTaskVerdict.NONE:
            stmt = stmt.where(Task.user_id == user_id)

    rows_db = (
        await db.execute(stmt.order_by(Task.updated_at.desc(), Task.id).limit(limit))
    ).all()
    out = []
    for task, author in rows_db:
        verdict = project_task_verdict(project, task, user_id, role, org_settings)
        if verdict is TeamTaskVerdict.NONE:
            continue
        list_only = verdict is TeamTaskVerdict.LIST_ONLY
        is_owner = task.user_id == user_id
        row = _list_row(task, {}, False, {}, list_only=list_only, is_owner=is_owner)
        row["author"] = author_label(author, user_id)
        out.append(row)
    return out, note


async def _scorecard_org_scope(db, project: Project, user_id: str) -> str | None:
    """Return ``project.organization_id`` only when the viewer may see team
    metrics for this org project; otherwise ``None`` (viewer's own tasks)."""
    if project.organization_id is None:
        return None
    membership = await membership_of(db, project.organization_id, user_id)
    if membership is None:
        return None
    if project.recall_scope not in (SCOPE_MEMBERS, SCOPE_ORGANIZATION):
        return None
    org_settings = await org_settings_for(db, project.organization_id)
    if org_feed_verdict(membership.role, org_settings) is TeamTaskVerdict.NONE:
        return None
    return project.organization_id


def _list_url(filters: dict, page: int) -> str:
    """The list's URL for ``page`` with the active filters."""
    query = urlencode({k: v for k, v in {**filters, "page": page}.items() if v})
    return f"/app/projects?{query}"
