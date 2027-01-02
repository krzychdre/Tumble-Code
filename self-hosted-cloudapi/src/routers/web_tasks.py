"""The task list, the task page and deleting tasks (the web panel's /app pages).

Server-rendered (Jinja2); the conversation itself is rendered client-side by
static/render.js from the embedded ClineMessage[] JSON.
"""

import logging
from urllib.parse import quote

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import HTMLResponse, RedirectResponse, Response
from sqlalchemy import select
from starlette.datastructures import QueryParams

from config.settings import settings
from src.auth.web_session import cookie_should_be_secure
from src.middleware.rate_limit import not_rate_limited
from src.models.organization import Organization
from src.models.task import Task, TaskShare
from src.models.user import User
from src.realtime.hub import registry
from src.routers.web_page import (
    WebPage,
    not_found_page,
    render_page,
    require_web_page,
    is_phone,
    safe_local_redirect,
)
from src.routers.task_images import TS_MAX, TS_MIN, image_response, serve_task_image
from src.services.client_kind import CLIENT_LABELS
from src.services.problems.base import chunks
from src.services.recall_cards import rebuild_card
from src.services.session_knowledge import parse_tags
from src.services.share_policy import sharing_policy
from src.services.share_service import delete_tasks, share_task, unshare_task
from src.services.task_access import (
    share_expired,
    task_view_access,
    task_view_access_by_id,
)
from src.services.task_summary import derive_title
from src.services.task_tree import ancestors, descendant_ids, subtree_size, subtrees
from src.utils.json_script import json_for_script
from src.web.presenters.task_detail import (
    _load_task_messages,
    _model_context,
    _quality_panel,
    _spend_summary,
    _tree_entries,
    _tree_entry,
    conversation_json,
)
from src.web.presenters.live_tasks import attention_items, live_states
from src.web.presenters.new_session import startable_projects
from src.web.presenters.task_list import (
    ListView,
    author_label,
    list_page,
    team_list_page,
)
from src.web.presenters.task_rows import _workspace_label

logger = logging.getLogger(__name__)

router = APIRouter(tags=["web"])

_SHARE_ERROR_MESSAGES = {
    "disabled": "Task sharing is disabled by policy.",
    "public_disabled": "Public task sharing is disabled by policy.",
    "failed": "Could not create a share link.",
}

_SESSION_ERROR_CODES = {
    "no_project": "Choose a project before starting a session.",
    "no_prompt": "Write what the new session should do.",
    "prompt_too_long": "The prompt is too long.",
    "bad_mode": "Mode must be a lowercase slug (letters, digits, hyphens, underscores, max 64 chars).",
    "bad_profile": "Profile name must be at most 128 characters with no control characters.",
    "bad_target": "Choose a valid target client or window.",
    "bad_image": "Attachments must be valid PNG, JPEG, WebP, or GIF images.",
    "too_many_images": "Attach at most 4 images.",
    "image_too_large": "Each image must be at most 2 MB base64 (6 MB total).",
    "no_window": "No VS Code window has that project open right now. Open one of its folders in VS Code and try again.",
    "not_started": "The VS Code window did not start the session in time. It may still start: refresh Tasks to check.",
}


@router.get("/", include_in_schema=False)
async def root_redirect():
    """The bare origin sends the reader to the task list.

    The extension opens the configured cloudApiUrl as-is (the Cloud view's
    URL link and "visit website" button), so without this the self-hosted
    origin answered 404 instead of showing the web panel.
    """
    return RedirectResponse(url="/app", status_code=307)


# The list view the reader last looked at (the query string of ListView.url()).
# A bare /app (the nav link, the redirect after a delete) opens on it; any URL
# with parameters is a whole view of its own, because every link the list
# writes carries the full state, and it becomes the remembered one.
VIEW_COOKIE = "tumble_task_list_view"
VIEW_COOKIE_MAX_AGE = 365 * 24 * 3600


@router.get("/app", response_class=HTMLResponse)
async def task_list(
    request: Request,
    # Clamped below rather than validated: the pager lets a reader type a page
    # number, and an out-of-range one should land on the nearest real page
    # instead of replacing the list with a 422.
    page: int = Query(1),
    web: WebPage = Depends(require_web_page),
):
    """List the logged-in user's shared tasks, one page at a time.

    Every column shown comes from the task row itself (see
    services/task_summary), so this is a single indexed query regardless of how
    many messages the conversations hold. It used to load and JSON-parse the
    entire corpus - 387 queries and 205 MB per request on the live deployment.

    ``scope=roots`` (the default) lists runs only and nests each run's subtasks
    under it as a collapsible tree. On the live deployment 150 of 387 tasks are
    subtasks, so listing them flat buried the actual runs among their own
    fragments, and hiding them outright left no way to see a run's shape
    without opening it. ``scope=all`` restores the flat list.

    ``group`` (project by default, model, user or none) folds the list into
    one header per group; ``only`` narrows it to one group's tasks.

    Sorting (updated, cost, tokens, messages) and the filters are allow-listed
    GET parameters (``ListView``, the names in ``_VIEW_FIELDS``), read as plain
    strings and normalized there, so a bad value is dropped, never a 422. The
    default is newest first.
    """
    explicit = bool(request.query_params)
    source = (
        request.query_params
        if explicit
        else QueryParams(request.cookies.get(VIEW_COOKIE, ""))
    )
    view = ListView.parse(**{name: source.get(name) for name in _VIEW_FIELDS})
    user_id = web["user"]["user_id"]
    session_error = _SESSION_ERROR_CODES.get(
        request.query_params.get("session_error", "")
    )
    if view.scope == "team":
        team_ctx = await team_list_page(web["db"], view, user_id, web["zone"], page)
        if team_ctx is None:
            return not_found_page(
                request,
                web["user"],
                heading="Organization not found",
                hint="It does not exist, or you are not one of its members.",
                back_href="/app?scope=team",
                back_label="Back to team sessions",
            )
        response = render_page(
            request,
            web,
            "tasks_list_phone.html" if is_phone(request) else "tasks_list.html",
            "tasks",
            view=view,
            query=view.q,
            scope=view.scope,
            session_error=session_error,
            api_url=settings.api_base_url,
            attention=[],
            startable=[],
            live_config_json=None,
            **team_ctx,
        )
    else:
        snapshots = registry.live_tasks(user_id)
        response = render_page(
            request,
            web,
            "tasks_list_phone.html" if is_phone(request) else "tasks_list.html",
            "tasks",
            view=view,
            query=view.q,
            scope=view.scope,
            session_error=session_error,
            # What the empty state tells the reader to point the extension at.
            api_url=settings.api_base_url,
            attention=await attention_items(web["db"], user_id, snapshots),
            startable=await startable_projects(web["db"], user_id),
            live_config_json=json_for_script({"bridgePath": settings.bridge_path})
            if settings.bridge_enabled
            else None,
            team_mode=False,
            org_options=[],
            has_orgs=False,
            **await list_page(
                web["db"],
                view,
                user_id,
                web["user"]["email"],
                web["zone"],
                page,
                live_states(snapshots),
            ),
        )
    if explicit:
        response.set_cookie(
            key=VIEW_COOKIE,
            value=view.query(),
            max_age=VIEW_COOKIE_MAX_AGE,
            httponly=True,
            samesite="lax",
            secure=cookie_should_be_secure(request),
            path="/app",
        )
    return response


@router.get("/app/attention", response_class=HTMLResponse)
async def attention_strip(
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """The list's "Needs your attention" strip alone: what the list page
    fetches again when the bridge says the reader's live tasks changed."""
    user_id = web["user"]["user_id"]
    return render_page(
        request,
        web,
        "_attention_phone.html" if is_phone(request) else "_attention.html",
        "tasks",
        attention=await attention_items(
            web["db"], user_id, registry.live_tasks(user_id)
        ),
    )


@router.get("/app/tasks/{task_id}", response_class=HTMLResponse)
async def task_detail(
    task_id: str,
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """Conversation view for a task the user owns, or read-only/list-only team
    view permitted by centralized ``services/task_access.py`` policy."""
    user = web["user"]
    db = web["db"]
    result = await db.execute(select(Task).where(Task.id == task_id))
    task = result.scalar_one_or_none()
    access = await task_view_access(db, task, user["user_id"])
    if not access.allowed or task is None:
        return not_found_page(request, web["user"])

    if not access.is_owner:
        author = await db.get(User, task.user_id)
        org = (
            await db.get(Organization, task.organization_id)
            if task.organization_id
            else None
        )
        team_back_href = (
            f"/app?scope=team&org={task.organization_id}"
            if task.organization_id
            else "/app?scope=team"
        )
        spend = _spend_summary(task, {})
        if access.is_list_only:
            # Strict list-only: NO messages, NO prompt_excerpt, NO images, NO controls.
            return render_page(
                request,
                web,
                "task_team_detail.html",
                "",
                task=task,
                title=task.title or "Untitled task",
                list_only=True,
                org_name=org.name if org else "",
                author_label=author_label(author, user["user_id"]),
                workspace=None,
                client_label=CLIENT_LABELS.get(task.client_kind),
                models=[],
                spend_table=spend,
                quality=_quality_panel(task),
                live=False,
                can_delete=False,
                read_measure=True,
                back_href=team_back_href,
                back_label="Team sessions",
            )
        messages = await _load_task_messages(db, task_id)
        model_ctx = await _model_context(db, task_id, task.user_id, messages)
        await db.commit()
        return render_page(
            request,
            web,
            "task_team_detail.html",
            "",
            task=task,
            title=task.title or derive_title(messages),
            list_only=False,
            org_name=org.name if org else "",
            author_label=author_label(author, user["user_id"]),
            workspace=task.workspace_path,
            client_label=CLIENT_LABELS.get(task.client_kind),
            spend_table=spend,
            quality=_quality_panel(task),
            messages_json=await conversation_json(messages),
            **model_ctx,
            live=False,
            can_delete=False,
            read_measure=True,
            back_href=team_back_href,
            back_label="Team sessions",
            image_base=f"/app/tasks/{task_id}/images",
        )

    messages = await _load_task_messages(db, task_id)
    # The owner view is live: it can drive the task through the socket.io bridge
    # (extension ↔ backend ↔ browser). Disabled when the bridge is off.
    live = settings.bridge_enabled
    # Nearest-first from ancestors(); the trail reads root → … → here.
    trail = list(reversed(await ancestors(db, task)))
    # The whole tree beneath this task, not only its direct children: a
    # subtask that delegated further is otherwise a dead end until opened.
    tree = await subtrees(db, [task_id], user["user_id"])
    spend = _spend_summary(task, tree)
    share = await db.scalar(select(TaskShare).where(TaskShare.task_id == task_id))
    policy = await sharing_policy(db, task)
    share_error = _SHARE_ERROR_MESSAGES.get(request.query_params.get("share_error", ""))
    knowledge_error = (
        "Could not save knowledge changes. Check tag format (max 20 tags, 40 chars each) and note length (max 4,000 chars)."
        if request.query_params.get("knowledge_error") == "invalid"
        else None
    )
    task_tags = parse_tags(task.tags)
    live_config = {"taskId": task_id, "bridgePath": settings.bridge_path}
    if spend["subtasks"]:
        rest = spend["subtasks"]
        live_config["subtasks"] = {
            "tokensIn": rest.tokens_in,
            "tokensOut": rest.tokens_out,
            "cost": rest.cost,
        }
    model_ctx = await _model_context(db, task_id, task.user_id, messages)
    # Release the read-only DB transaction before worker-thread JSON serialization.
    await db.commit()
    return render_page(
        request,
        web,
        "task_session.html" if live and _phone_view(request) else "task_detail.html",
        # No nav tab: the task page is reached from the list, not from the nav.
        "",
        task=task,
        ancestors=[_tree_entry(t) for t in trail],
        subtasks=_tree_entries(tree, task_id),
        subtask_count=subtree_size(tree, task_id),
        spend_table=spend,
        quality=_quality_panel(task),
        # The stored title is authoritative; deriving it again is only a
        # fallback for a row written before the summary columns existed and
        # somehow missed the migration's backfill.
        title=task.title or derive_title(messages),
        workspace=task.workspace_path,
        workspace_label=_workspace_label(task.workspace_path),
        client_label=CLIENT_LABELS.get(task.client_kind),
        messages_json=await conversation_json(messages),
        **model_ctx,
        share_url=None,
        # The owner's view of the task's link: what it is, until when, and
        # the button that revokes it.
        owner_share=_owner_share(share),
        share_policy=policy,
        share_error=share_error,
        knowledge_error=knowledge_error,
        task_pinned=task.pinned_at is not None,
        task_tags=task_tags,
        task_note=task.note or "",
        git_branch=task.git_branch,
        git_commit=task.git_commit,
        knowledge_json=json_for_script(
            {
                "taskId": task_id,
                "pinned": task.pinned_at is not None,
                "tags": task_tags,
                "note": task.note or "",
                "endpoint": f"/app/tasks/{task_id}/knowledge",
            }
        ),
        live=live,
        can_delete=True,
        delete_blocked=_delete_blocked(user["user_id"], task_id),
        # A conversation is prose, so the page switches to the reading
        # measure instead of the wider scanning column the list uses.
        read_measure=True,
        live_config_json=json_for_script(live_config),
        # Where render.js asks for the images the messages point to by path.
        image_base=f"/app/tasks/{task_id}/images",
    )


def _phone_view(request: Request) -> bool:
    """A phone gets the session view (task_session.html) unless the reader asked
    for the full page."""
    return request.query_params.get("view") != "full" and is_phone(request)


def _delete_blocked(user_id: str, task_id: str) -> bool:
    """A live task is not deleted: its next message would create the row again
    with only what follows (realtime/sio.py, on_task_event)."""
    return task_id in registry.live_tasks(user_id)


async def _subtree_delete_blocked(
    db, user_id: str, task_id: str, *, include_subtasks: bool
) -> bool:
    """True when ``task_id`` is live, or (with ``include_subtasks``) any of its
    descendants is live."""
    live = registry.live_tasks(user_id)
    if not live:
        return False
    if task_id in live:
        return True
    if not include_subtasks:
        return False
    result = await db.execute(descendant_ids([task_id], user_id))
    return any(desc_id in live for (desc_id,) in result.all())


async def _filter_unblocked_tasks(
    db, user_id: str, task_ids: list[str], *, include_subtasks: bool
) -> list[str]:
    """Return the task ids that are not live (and, with ``include_subtasks``,
    have no live descendant)."""
    live = registry.live_tasks(user_id)
    if not live:
        return task_ids
    candidates = [tid for tid in task_ids if tid not in live]
    if not include_subtasks or not candidates:
        return candidates
    any_live_below = False
    for chunk in chunks(candidates):
        result = await db.execute(descendant_ids(chunk, user_id))
        if any(desc_id in live for (desc_id,) in result.all()):
            any_live_below = True
            break
    if not any_live_below:
        return candidates
    return [
        tid
        for tid in candidates
        if not await _subtree_delete_blocked(db, user_id, tid, include_subtasks=True)
    ]


def _owner_share(share: TaskShare | None) -> dict | None:
    if share is None:
        return None
    expires_at = share.expires_at
    return {
        "url": share.share_url,
        "public": share.visibility == "public",
        "expired": share_expired(share),
        "expires_at": expires_at.strftime("%Y-%m-%d %H:%M UTC")
        if expires_at is not None
        else None,
    }


# Exempt from the per-IP limit: a single task page can reference dozens or
# hundreds of screenshots at once. The route requires a valid web session and
# checks task ownership before returning any image bytes.
@router.get("/app/tasks/{task_id}/images", response_class=Response)
@not_rate_limited
async def task_image(
    task_id: str,
    request: Request,
    ts: int = Query(..., ge=TS_MIN, le=TS_MAX),
    path: str = Query(...),
    web: WebPage = Depends(require_web_page),
):
    """An image a message of the task points to (uploaded by the client).

    Enforces ``services/task_access.py``: only the owner or a team member with
    full read access (``READ``/``OWNER``) may fetch images. ``LIST_ONLY`` and
    unauthorized callers receive the same bare 404 as a missing image.
    """
    db = web["db"]
    access = await task_view_access_by_id(db, task_id, web["user"]["user_id"])
    if not access.can_read_body:
        return image_response(None)
    return await serve_task_image(
        db,
        task_id,
        ts,
        path,
        if_none_match=request.headers.get("if-none-match"),
    )


@router.post("/app/tasks/{task_id}/delete")
async def delete_task(
    task_id: str,
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """Permanently delete a task the user owns (row + messages + share), with
    ``include_subtasks=1`` its whole subtree too.

    Owner-only; a non-owner / unknown id is a silent no-op (see
    ``delete_tasks``). Always redirects back to the task list, which opens on
    the view last looked at, so the POST is idempotent and refresh-safe. A
    live task is kept and the task page shown again, which says to stop it.
    """
    db = web["db"]
    user_id = web["user"]["user_id"]
    task = await db.get(Task, task_id)
    if task is None or task.user_id != user_id:
        return RedirectResponse(url="/app", status_code=303)
    form = await request.form()
    include_subtasks = form.get("include_subtasks") == "1"
    if await _subtree_delete_blocked(
        db, user_id, task.id, include_subtasks=include_subtasks
    ):
        return RedirectResponse(
            url=safe_local_redirect(f"/app/tasks/{quote(task.id, safe='')}"),
            status_code=303,
        )
    await delete_tasks(
        db,
        [task.id],
        user_id,
        include_subtasks=include_subtasks,
    )
    return RedirectResponse(url="/app", status_code=303)


@router.post("/app/tasks/{task_id}/share")
async def share_task_page(
    task_id: str,
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """Create or re-issue a share link for a task the user owns.

    Respects server and organization sharing policy via ``share_task`` /
    ``share_policy``. Redirects back to the task page.
    """
    db = web["db"]
    user_id = web["user"]["user_id"]
    task = await db.get(Task, task_id)
    if task is None or task.user_id != user_id:
        return not_found_page(request, web["user"])
    form = await request.form()
    requested = str(form.get("visibility") or "organization")
    visibility = "public" if requested == "public" else "organization"
    result = await share_task(db, task.id, user_id, visibility=visibility)
    if not result.success:
        err = (result.error or "").lower()
        if "public" in err:
            code = "public_disabled"
        elif "disabled" in err:
            code = "disabled"
        else:
            code = "failed"
        return RedirectResponse(
            url=safe_local_redirect(
                f"/app/tasks/{quote(task.id, safe='')}?share_error={code}"
            ),
            status_code=303,
        )
    await db.commit()
    return RedirectResponse(
        url=safe_local_redirect(f"/app/tasks/{quote(task.id, safe='')}"),
        status_code=303,
    )


@router.post("/app/tasks/{task_id}/unshare")
async def unshare_task_page(
    task_id: str,
    web: WebPage = Depends(require_web_page),
):
    """Revoke the share link of a task the user owns (the "Stop sharing" button).

    Owner-only; anything else is a silent no-op (see ``unshare_task``). Like
    the panel's other forms it is covered by the cross-site check
    (middleware/csrf.py). Redirects back to the task page.
    """
    db = web["db"]
    user_id = web["user"]["user_id"]
    task = await db.get(Task, task_id)
    if task is None or task.user_id != user_id:
        return RedirectResponse(url="/app", status_code=303)
    await unshare_task(db, task.id, user_id)
    return RedirectResponse(
        url=safe_local_redirect(f"/app/tasks/{quote(task.id, safe='')}"),
        status_code=303,
    )


@router.post("/app/tasks/{task_id}/recall")
async def toggle_task_recall(
    task_id: str,
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """Keep the user's task out of recall, or let it back in. The card goes (or
    comes) at once rather than on the next rebuild tick."""
    db = web["db"]
    task = await db.get(Task, task_id)
    if task is None or task.user_id != web["user"]["user_id"]:
        return not_found_page(request, web["user"])
    task.recall_excluded = not task.recall_excluded
    await db.flush()
    await rebuild_card(db, task.id)
    await db.commit()
    return RedirectResponse(
        url=safe_local_redirect(f"/app/tasks/{quote(task.id, safe='')}"),
        status_code=303,
    )


@router.post("/app/tasks/bulk-delete")
async def bulk_delete_tasks(
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """Permanently delete every selected task the user owns.

    Ownership is enforced per id inside ``delete_tasks``, not here: the form
    posts a list, and a caller is free to put anything in it. Ids the user does
    not own are dropped silently rather than rejected, so a tampered list
    deletes exactly what the caller was entitled to delete and discloses nothing
    about the rest.

    Always redirects back to the list, so the POST is refresh-safe.
    """
    form = await request.form()
    user_id = web["user"]["user_id"]
    raw_task_ids = [t for t in form.getlist("task_ids") if isinstance(t, str) and t]
    include_subtasks = form.get("include_subtasks") == "1"
    task_ids = await _filter_unblocked_tasks(
        web["db"], user_id, raw_task_ids, include_subtasks=include_subtasks
    )

    deleted = 0
    if task_ids:
        deleted = await delete_tasks(
            web["db"],
            task_ids,
            user_id,
            include_subtasks=include_subtasks,
        )
        logger.info(
            "[web] bulk delete: %s task(s) removed for %s",
            deleted,
            user_id,
        )

    # Back to the same view (scope, search, filters, sort), which the form
    # carries as hidden fields, but to its first page: selecting on page 3 and
    # deleting everything on it would otherwise leave the reader on a page
    # that no longer exists. ListView re-validates every value and encodes
    # them: a raw "&" would start a new parameter, "#" would cut the rest off
    # into a fragment and "+" would read back as a space.
    def field(name: str) -> str:
        value = form.get(name)
        return value if isinstance(value, str) else ""

    view = ListView.parse(**{name: field(name) for name in _VIEW_FIELDS})
    return RedirectResponse(url=view.url(), status_code=303)


_VIEW_FIELDS = (
    "scope",
    "org",
    "group",
    "only",
    "q",
    "project",
    "model",
    "client",
    "grade",
    "since",
    "until",
    "subtasks",
    "live",
    "shared",
    "pinned",
    "tag",
    "sort",
    "dir",
)
