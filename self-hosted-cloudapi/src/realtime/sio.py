"""socket.io server: the live remote-control relay.

Topology (the backend is always in the middle — no direct VS Code ↔ browser link):

    extension  --(extension:register / task:event)-->  server  --(task:relayed_event)-->  browser
    browser    --(task:command)-->                     server  --(task:relayed_command)-->  extension

Auth happens once, at the socket.io handshake (`connect`):
- extension: presents a session JWT in the handshake `auth.token` (fetched from
  /api/extension/bridge/config). Validated with `decode_token`.
- browser: presents the signed `tumble_session` cookie (sent automatically on a
  same-origin connection). Validated with `resolve_web_user`.

Both resolve to a `user_id`; a browser may only join/drive tasks it owns, a
command is relayed only to that same user's extension socket, and an
extension's task event is relayed and saved only for a task its user owns.
"""

import asyncio
import logging
import time
import uuid
from collections import Counter
from contextlib import asynccontextmanager
from typing import NamedTuple, Optional

import socketio
from limits import RateLimitItemPerMinute
from limits.strategies import MovingWindowRateLimiter
from sqlalchemy import select

from src.auth.jwt_issuer import decode_token
from src.auth.network_access import client_allowed, scope_client
from src.auth.origins import is_trusted_origin
from src.auth.web_session import COOKIE_NAME, live_session, resolve_web_user
from src.database import async_session_factory
from src.middleware.rate_limit import BoundedMemoryStorage
from src.models.task import Task
from src.routers.task_images import TS_MAX, TS_MIN
from src.services.client_kind import CLIENT_VSCODE
from src.services.projects import project_id_for_folder, resolve_project
from src.services.task_tree import (
    TASK_ID_MAX,
    ancestors,
    subtree_size,
    subtree_spend,
    subtrees,
)
from src.services.telemetry_service import message_ts, upsert_task_message
from src.services.user_service import effective_org_id
from src.realtime.hub import live_state, registry
from src.realtime.partial_buffer import PartialMessageBuffer
from src.realtime.validation import (
    ALLOWED_COMMAND_TYPES,
    validate_command_images,
    validate_start_task_payload,
)
from src.web.presenters.live_tasks import LIVE_LABELS
from src.web.presenters.task_detail import _load_task_messages, _tree_entries

logger = logging.getLogger(__name__)

# Event names — mirror the TS enums in packages/types/src/cloud.ts.
EXT_REGISTER = "extension:register"
EXT_UNREGISTER = "extension:unregister"
EXT_HEARTBEAT = "extension:heartbeat"

TASK_JOIN = "task:join"
TASK_LEAVE = "task:leave"
TASK_EVENT = "task:event"  # from extension
TASK_RELAYED_EVENT = "task:relayed_event"  # to browsers
TASK_COMMAND = "task:command"  # from browser
TASK_RELAYED_COMMAND = "task:relayed_command"  # to extension
# To every browser of a user: which of their tasks run or wait on them changed.
USER_TASKS_CHANGED = "user:tasks_changed"

# Bridge event `type` discriminators (TaskBridgeEventName).
EVT_MESSAGE = "message"
EVT_INSTANCE_STATE = "instanceState"
EVT_SUBTASK_TREE = "subtask_tree"
# The command that starts a task (TaskBridgeCommandName.StartTask).
CMD_START_TASK = "start_task"


def _origin_allowed(origin: Optional[str], environ: Optional[dict] = None) -> bool:
    """engine.io's Origin check: the trusted origins of src/auth/origins.py, or
    the page's own address.

    A browser sends the session cookie on a socket.io connection by itself, so
    without this check any page could drive the reader's editor (DEF-S8).
    engine.io only calls this when the handshake carries an ``Origin`` header;
    the extension's does not (it connects from Node, see
    tests/test_cors_origins.py), so it is never refused here.
    """
    host = (environ or {}).get("HTTP_HOST")
    return is_trusted_origin(origin, host)


def _create_server() -> socketio.AsyncServer:
    return socketio.AsyncServer(
        async_mode="asgi",
        cors_allowed_origins=_origin_allowed,
        logger=False,
        engineio_logger=False,
    )


sio = _create_server()


# The most database sessions one account's bridge events hold at once, each a
# pooled connection while it runs or waits for one. A client emits events far
# faster than they are written: unbounded, one account could hold the whole
# pool and every other request waited. An event past the bound waits for a
# session of its account, so a burst of parallel subtasks loses nothing; past
# USER_WAITING_MAX waiting events a flood is dropped instead of queued.
USER_SESSIONS_MAX = 8
USER_WAITING_MAX = 64
_user_slots: dict[str, asyncio.Semaphore] = {}
_waiting: Counter[str] = Counter()
_user_refs: Counter[str] = Counter()


class BridgeBusy(Exception):
    """The account already has ``USER_WAITING_MAX`` events waiting."""


# The bridge mount is outside the HTTP rate limit, and every task:command opens
# database sessions; this bounds one account's commands, all its tabs together.
USER_COMMANDS_PER_MINUTE = 60
_command_rate = RateLimitItemPerMinute(USER_COMMANDS_PER_MINUTE)
_command_limiter = MovingWindowRateLimiter(BoundedMemoryStorage())


@asynccontextmanager
async def _user_session(user_id: str):
    """A database session for one of ``user_id``'s bridge events."""
    slots = _user_slots.get(user_id)
    if slots is None:
        slots = asyncio.Semaphore(USER_SESSIONS_MAX)
        _user_slots[user_id] = slots
    if slots.locked() and _waiting[user_id] >= USER_WAITING_MAX:
        raise BridgeBusy(user_id)
    _user_refs[user_id] += 1
    _waiting[user_id] += 1
    acquired = False
    try:
        try:
            await slots.acquire()
            acquired = True
        finally:
            _waiting[user_id] -= 1
        async with async_session_factory() as db:
            yield db
    finally:
        if acquired:
            slots.release()
        _user_refs[user_id] -= 1
        if _user_refs[user_id] <= 0:
            _user_refs.pop(user_id, None)
            _waiting.pop(user_id, None)
            if _user_slots.get(user_id) is slots:
                _user_slots.pop(user_id, None)


def _room(task_id: str) -> str:
    return f"task:{task_id}"


def _user_room(user_id: str) -> str:
    return f"user:{user_id}"


async def _note(sid: str, task_id: str, user_id: str, data: dict) -> bool:
    """Record an event of an owned task; tell the user's browsers when what
    the live strip shows of it changed. Returns whether it changed."""
    changed = registry.note_task_event(sid, task_id, data)
    if changed:
        await sio.emit(USER_TASKS_CHANGED, {}, room=_user_room(user_id))
    return changed


def _serialize_subtask_nodes(
    entries: list[dict], live_map: dict[str, str]
) -> list[dict]:
    """Convert ``_tree_entries`` output to JSON-safe camelCase nodes without nulls."""
    out: list[dict] = []
    for entry in entries:
        node: dict = {
            "id": entry["id"],
            "title": entry["title"],
            "messageCount": entry["message_count"],
            "grade": entry["grade"],
            "gradeLabel": entry["grade_label"],
            "children": _serialize_subtask_nodes(entry.get("children") or [], live_map),
        }
        if entry.get("hover_title"):
            node["hoverTitle"] = entry["hover_title"]
        if entry.get("tokens") is not None:
            node["tokens"] = entry["tokens"]
        if entry.get("cost") is not None:
            node["cost"] = entry["cost"]
        if entry.get("duration") is not None:
            node["duration"] = entry["duration"]
        if entry.get("duration_title"):
            node["durationTitle"] = entry["duration_title"]
        if entry.get("tokens_title"):
            node["tokensTitle"] = entry["tokens_title"]
        if entry.get("cost_title"):
            node["costTitle"] = entry["cost_title"]
        if entry.get("rollup"):
            node["rollup"] = True
        if entry.get("grade_title"):
            node["gradeTitle"] = entry["grade_title"]
        state = live_map.get(entry["id"])
        if state:
            node["liveState"] = state
            node["liveLabel"] = LIVE_LABELS.get(state, state)
        out.append(node)
    return out


def _room_has_subscribers(room: str) -> bool:
    """True when at least one socket is currently joined to ``room``."""
    try:
        return any(sio.manager.get_participants("/", room))
    except Exception:
        return False


async def emit_subtask_tree(
    user_id: str, task_id: str, *, include_self: bool = False
) -> None:
    """Emit live ``subtask_tree`` updates to the owner's ancestor task rooms.

    Strictly owner-only: every lookup is scoped to ``user_id``, and events are
    emitted only to rooms of tasks owned by ``user_id`` (``task:join`` enforces
    ownership before any browser may enter a task room).
    """
    if not include_self and not registry.task_parent(task_id):
        return
    try:
        async with _user_session(user_id) as db:
            task = (
                await db.execute(
                    select(Task).where(Task.id == task_id, Task.user_id == user_id)
                )
            ).scalar_one_or_none()
            if task is None:
                return
            ancestor_list = list(await ancestors(db, task))
            targets = list(ancestor_list)
            if include_self:
                targets.append(task)
            if not targets:
                return
            subscribed = [t for t in targets if _room_has_subscribers(_room(t.id))]
            if not subscribed:
                return
            if not ancestor_list:
                has_child = await db.scalar(
                    select(Task.id)
                    .where(Task.parent_task_id == task.id, Task.user_id == user_id)
                    .limit(1)
                )
                if has_child is None:
                    return
            # Fetch the subtree once from the highest ancestor and slice per target.
            root = ancestor_list[-1] if ancestor_list else task
            tree = await subtrees(db, [root.id], user_id)
            snapshots = registry.live_tasks(user_id)
            live_map = {
                tid: st for tid, snap in snapshots.items() if (st := live_state(snap))
            }
            payloads: list[tuple[str, dict]] = []
            for target in subscribed:
                count = subtree_size(tree, target.id)
                if include_self and target.id == task.id and count == 0:
                    continue
                entries = _tree_entries(tree, target.id)
                payload: dict = {
                    "type": EVT_SUBTASK_TREE,
                    "taskId": target.id,
                    "subtaskCount": count,
                    "subtasks": _serialize_subtask_nodes(entries, live_map),
                }
                if count > 0:
                    total = subtree_spend(tree, target)
                    payload["totals"] = {
                        "tokensIn": max(0, total.tokens_in - (target.tokens_in or 0)),
                        "tokensOut": max(
                            0, total.tokens_out - (target.tokens_out or 0)
                        ),
                        "cost": max(0.0, total.cost - (target.cost or 0.0)),
                    }
                payloads.append((target.id, payload))
        for target_id, payload in payloads:
            await sio.emit(TASK_RELAYED_EVENT, payload, room=_room(target_id))
    except Exception as exc:  # live tree updates must never break the relay
        logger.warning("[bridge] failed to emit subtask_tree for %s: %s", task_id, exc)


async def _detach(sid: str) -> None:
    """Forget a socket; a window going away ends its tasks' live state."""
    meta = registry.detach(sid)
    if meta and meta["role"] == "extension":
        await sio.emit(USER_TASKS_CHANGED, {}, room=_user_room(meta["user_id"]))


def _identity_from_token(token: Optional[str]) -> Optional[tuple[str, Optional[str]]]:
    """Resolve a handshake bearer/JWT/static token to ``(user_id, org_id)``, or None.

    ``org_id`` is the token's org claim: the organization active in the
    extension (None for the personal space). New task rows belong to it.
    """
    if not token:
        return None
    # One decode: decode_token requires our issuer and version, for session
    # and static tokens alike (both carry them).
    payload = decode_token(token)
    if payload is None:
        return None
    user_id = payload.get("r", {}).get("u") or payload.get("sub")
    if not user_id:
        return None
    return user_id, payload.get("r", {}).get("o")


def _cookie_from_environ(environ: dict) -> Optional[str]:
    """Extract the tumble_session cookie value from the ASGI handshake environ."""
    raw_cookie_header = environ.get("HTTP_COOKIE", "")
    if not raw_cookie_header:
        return None
    for part in raw_cookie_header.split(";"):
        name, _, value = part.strip().partition("=")
        if name == COOKIE_NAME:
            return value
    return None


async def _owned_task(user_id: str, task_id) -> tuple[Optional[dict], Optional[str]]:
    """``(refusal, folder)``: the reply refusing a browser ``task_id``, None
    when ``user_id`` owns it, and the folder the task ran in."""
    if not isinstance(task_id, str) or not task_id:
        return {"success": False, "error": "forbidden"}, None
    try:
        async with _user_session(user_id) as db:
            row = (
                await db.execute(
                    select(Task.user_id, Task.workspace_path).where(Task.id == task_id)
                )
            ).one_or_none()
    except BridgeBusy:
        return {"success": False, "error": "busy"}, None
    if row is None or row.user_id != user_id:
        return {"success": False, "error": "forbidden"}, None
    return None, row.workspace_path


async def _task_access(user_id: str, task_id: str) -> Optional[bool]:
    """True if ``user_id`` owns the task, False if another user does, None if
    there is no such task (yet)."""
    owned, _ = await _task_access_and_parent(user_id, task_id)
    return owned


async def _task_access_and_parent(
    user_id: str, task_id: str
) -> tuple[Optional[bool], Optional[str]]:
    """``(owned, parent_task_id)`` in a single query."""
    async with _user_session(user_id) as db:
        row = (
            await db.execute(
                select(Task.user_id, Task.parent_task_id).where(Task.id == task_id)
            )
        ).one_or_none()
    if row is None:
        return None, None
    owned = row.user_id == user_id
    return owned, (row.parent_task_id if owned else None)


# --- lifecycle ------------------------------------------------------------


@sio.event
async def connect(sid, environ, auth):
    """Authenticate the handshake and tag the socket with its role + user_id.

    Returning False rejects the connection.
    """
    auth = auth or {}
    token = auth.get("token")

    if token:
        identity = _identity_from_token(token)
        if identity is None:
            logger.info("[bridge] extension handshake rejected: invalid token")
            return False
        user_id, org_id = identity
        if org_id is not None:
            try:
                async with _user_session(user_id) as db:
                    org_id = await effective_org_id(db, user_id, org_id)
            except BridgeBusy:
                logger.warning("[bridge] extension handshake busy checking org claim")
                return False
        registry.attach(sid, "extension", user_id, org_id)
        return True

    # No token → browser; authenticate via the session cookie. The client is
    # read off the ASGI scope: engine.io fills REMOTE_ADDR with a constant
    # "127.0.0.1", which would make every browser look local.
    client = scope_client(environ.get("asgi.scope") or {})
    if not client_allowed(client):
        logger.info(
            "[bridge] browser handshake rejected: %s is outside WEB_ALLOWED_NETWORKS",
            client,
        )
        return False
    async with async_session_factory() as db:
        web_user = await resolve_web_user(_cookie_from_environ(environ), db)
    if web_user is None:
        logger.info("[bridge] browser handshake rejected: no valid session")
        return False
    registry.attach(
        sid, "browser", web_user["user_id"], session_id=web_user["session_id"]
    )
    await sio.enter_room(sid, _user_room(web_user["user_id"]))
    return True


async def end_web_session(session_id: str) -> None:
    """Close the browser sockets opened with ``session_id`` (sign-out).

    A browser socket is authenticated once, at its handshake; without this a
    tab left open went on receiving its tasks' live events after the session
    was signed out or deactivated. The page's reconnect then fails the
    handshake, as the session is gone. Call it after the deactivation is
    committed, so that reconnect cannot still find the session active.
    """
    for sid in registry.sids_of_session(session_id):
        logger.info("[bridge] closing a browser socket of a signed-out session")
        await sio.disconnect(sid)
        registry.detach(sid)


async def _browser_session_live(sid: str) -> bool:
    """Whether a browser socket's web session is still active (re-checked on
    every join and command, which also catches a session that expired or was
    ended by another worker since the handshake). A dead one is closed."""
    session_id = registry.session_id(sid)
    if session_id is None:
        return True
    async with async_session_factory() as db:
        alive = await live_session(db, session_id) is not None
    if not alive:
        await sio.disconnect(sid)
        registry.detach(sid)
    return alive


@sio.event
async def disconnect(sid):
    # A stream cut off mid-way still leaves its last revision behind.
    await partial_messages.flush_sid(sid)
    await _detach(sid)


# --- extension → server ---------------------------------------------------


@sio.on(EXT_REGISTER)
async def on_extension_register(sid, data):
    meta = registry.meta(sid)
    if not meta or meta["role"] != "extension":
        return {"success": False, "error": "not an extension socket"}
    instance = data if isinstance(data, dict) else {}
    registry.register_extension(sid, meta["user_id"], instance)
    if instance.get("workspacePath"):
        await _bind_folder(meta, instance)
    return {"success": True}


async def _bind_folder(meta, instance: dict) -> None:
    """Resolve the window's folder to its project, binding it on first sight
    (services/projects), so the tasks it streams get their project."""
    try:
        async with _user_session(meta["user_id"]) as db:
            org_id = await effective_org_id(db, meta["user_id"], meta["org_id"])
            await resolve_project(
                db,
                meta["user_id"],
                org_id,
                instance["workspacePath"],
                instance.get("repositoryUrl") or "",
            )
            await db.commit()
    except Exception as exc:  # a binding must never break the registration
        logger.warning("[bridge] failed to bind the window's folder: %s", exc)


@sio.on(EXT_HEARTBEAT)
async def on_extension_heartbeat(sid, data=None):
    meta = registry.meta(sid)
    if meta and meta["role"] == "extension":
        registry.heartbeat(sid)
    return {"success": True}


@sio.on(EXT_UNREGISTER)
async def on_extension_unregister(sid, data=None):
    await _detach(sid)
    return {"success": True}


@sio.on(TASK_EVENT)
async def on_task_event(sid, data):
    """An event from the extension's task: persist messages + relay to browsers.

    An event is relayed only into the room of a task the sending socket's user
    owns; before, it was broadcast first and checked (by the save) afterwards,
    so any extension could inject events into another user's live view.

    Ownership comes from the per-socket cache in the registry, so the hot path
    (every streamed chunk) costs no extra query once it is known:
    - known owner: relay at once, then save, exactly as before;
    - known foreign: drop the event (neither relayed nor saved);
    - not known yet, message event: save first. The save get-or-creates the
      task for the sender (a new task has no row until its first message) and
      reports whether the task is theirs; relay only then;
    - not known yet, other events: look the owner up. With no row yet the
      event is dropped and nothing is cached: nobody can be watching the room
      (task:join requires an owned row), and the row may be created by the
      next message or a backfill, after which the event type flows normally.
    """
    meta = registry.meta(sid)
    if not meta or meta["role"] != "extension":
        return
    if not isinstance(data, dict):
        return
    task_id = data.get("taskId")
    if not task_id:
        return

    user_id = meta["user_id"]
    evt_type = data.get("type")

    owned = registry.task_access(sid, task_id)
    if owned is False:
        return

    is_message = evt_type == EVT_MESSAGE and isinstance(data.get("message"), dict)

    if owned:
        changed = await _note(sid, task_id, user_id, data)
        await sio.emit(TASK_RELAYED_EVENT, data, room=_room(task_id))
        if is_message:
            saved = await _persist(sid, task_id, user_id, meta["org_id"], data)
            if saved is False:
                # Only if the row was deleted and recreated by another user while
                # this socket was open (task ids are client-chosen UUIDs, so in
                # practice never); stop relaying from here on.
                registry.remember_task_access(sid, task_id, False)
            elif saved and not data["message"].get("partial"):
                if registry.task_parent(task_id):
                    await emit_subtask_tree(user_id, task_id)
        elif (
            changed and evt_type == EVT_INSTANCE_STATE and registry.task_parent(task_id)
        ):
            await emit_subtask_tree(user_id, task_id)
        return

    parent_id: Optional[str] = None
    if is_message:
        # Written at once even when partial: this write creates the task row
        # for a new task and is what answers whose task it is.
        owned = await _save_messages(task_id, user_id, meta["org_id"], [data])
    else:
        try:
            owned, parent_id = await _task_access_and_parent(user_id, task_id)
        except Exception as exc:
            logger.warning("[bridge] failed to look up task ownership: %s", exc)
            owned = None
    if owned is None:
        return
    registry.remember_task_access(sid, task_id, owned)
    if owned:
        if not is_message:
            registry.remember_task_parent(task_id, parent_id)
        _first_save(task_id)
        changed = await _note(sid, task_id, user_id, data)
        await sio.emit(TASK_RELAYED_EVENT, data, room=_room(task_id))
        if is_message or (
            changed and evt_type == EVT_INSTANCE_STATE and registry.task_parent(task_id)
        ):
            await emit_subtask_tree(user_id, task_id, include_self=is_message)


async def _persist(
    sid: str, task_id: str, user_id: str, org_id: Optional[str], data: dict
) -> Optional[bool]:
    """Persist a message event of a task the socket is known to own.

    A partial revision with a ``ts`` is held and coalesced with the next ones
    (see realtime/partial_buffer); anything else is written at once, together
    with the task's held partials, in one transaction. Returns what
    ``_save_messages`` does, or True for a held partial (its write reports an
    ownership change itself, see ``_write_held``).
    """
    message = data["message"]
    ts = message_ts(message)
    # A full buffer (hold answers False) writes the partial through at once.
    if (
        message.get("partial")
        and ts is not None
        and partial_messages.hold(sid, task_id, user_id, data)
    ):
        return True
    earlier = await partial_messages.settle(task_id, ts)
    return await _save_messages(task_id, user_id, org_id, [*earlier, data])


async def _save_messages(
    task_id: str, user_id: str, org_id: Optional[str], events: list[dict]
) -> Optional[bool]:
    """Persist message events of one task in one transaction; return whether
    the task is the user's, or None when the save failed (ownership then stays
    unknown). A task row created here belongs to ``org_id``."""
    try:
        async with _user_session(user_id) as db:
            owned = None
            for data in events:
                # Worktree root: prefer the value the originating window
                # stamped on the event. Fall back, for older clients that
                # don't send it, to the instance of the window that streams
                # the task.
                workspace_path = data.get("workspacePath") or (
                    registry.instance(user_id, task_id) or {}
                ).get("workspacePath")
                owned = await upsert_task_message(
                    db,
                    task_id,
                    user_id,
                    org_id,
                    data["message"],
                    workspace_path=workspace_path,
                )
                if owned is False:
                    # Nothing was written for a foreign task, and nothing else
                    # of it may be.
                    break
            await db.commit()
            if owned is True:
                parent_id = await db.scalar(
                    select(Task.parent_task_id).where(
                        Task.id == task_id, Task.user_id == user_id
                    )
                )
                registry.remember_task_parent(task_id, parent_id)
        return owned
    except Exception as exc:  # persistence must never break the live relay
        logger.warning("[bridge] failed to persist task message: %s", exc)
        return None


async def _write_held(sid: str, task_id: str, user_id: str, events: list[dict]) -> None:
    """Write partial rows the buffer held back (window over, disconnect, shutdown).

    Partials are held only for a task whose row exists (its ownership is
    known), so no row is created here and the organization plays no part.
    """
    if await _save_messages(task_id, user_id, None, events) is False:
        registry.remember_task_access(sid, task_id, False)


# Streamed partial rows, coalesced per (task, ts) before they are written.
partial_messages = PartialMessageBuffer(_write_held)


async def flush_pending_messages() -> None:
    """Write every held partial row now (app shutdown)."""
    await partial_messages.flush_all()


# --- a session started from the web ---------------------------------------

# How long starting a session waits for the new task's first stored message.
START_TIMEOUT_S = 15
# task id -> resolved once the started task's first message is stored
_first_saves: dict[str, asyncio.Future] = {}


class OpenWindow(NamedTuple):
    sid: str
    folder: str
    client_kind: str = CLIENT_VSCODE
    window_id: str = ""


async def project_windows(
    db,
    user_id: str,
    *,
    target_client: Optional[str] = None,
) -> dict[str, OpenWindow]:
    """The user's editor windows by the project of their folder, the newest
    matching window of each project. Defaults to VS Code windows only so
    existing callers stay unchanged; pass ``target_client="cli"`` to target CLI
    sessions explicitly."""
    wanted_client = target_client or CLIENT_VSCODE
    # Snapshot metadata before awaiting so a concurrent disconnect cannot drop
    # registry.meta(sid) between registry.windows() and the lookup.
    snapshot = [
        (sid, inst, registry.meta(sid)) for sid, inst in registry.windows(user_id)
    ]
    found = {}
    for sid, inst, meta in snapshot:
        if meta is None:
            continue
        folder = inst.get("workspacePath")
        client_kind = inst.get("clientKind")
        if client_kind != wanted_client or not folder:
            continue
        org_id = meta["org_id"]
        project_id = await project_id_for_folder(db, user_id, org_id, folder)
        if project_id:
            found[project_id] = OpenWindow(
                sid, folder, client_kind, str(inst.get("windowId") or "")
            )
    return found


async def project_window_choices(db, user_id: str, project_id: str) -> list[OpenWindow]:
    """All open windows (VS Code and CLI) owned by ``user_id`` for ``project_id``."""
    snapshot = [
        (sid, inst, registry.meta(sid)) for sid, inst in registry.windows(user_id)
    ]
    choices: list[OpenWindow] = []
    for sid, inst, meta in snapshot:
        if meta is None:
            continue
        folder = inst.get("workspacePath")
        client_kind = inst.get("clientKind")
        if not folder or client_kind not in ("vscode", "cli"):
            continue
        resolved = await project_id_for_folder(db, user_id, meta["org_id"], folder)
        if resolved == project_id:
            choices.append(
                OpenWindow(sid, folder, client_kind, str(inst.get("windowId") or ""))
            )
    return choices


async def resolve_start_window(
    db,
    user_id: str,
    project_id: str,
    *,
    target_client: Optional[str] = None,
    target_window: Optional[str] = None,
) -> Optional[OpenWindow]:
    """Resolve a target window strictly within ``user_id``'s open sockets."""
    if target_window:
        choices = await project_window_choices(db, user_id, project_id)
        for win in choices:
            if win.window_id == target_window and (
                target_client is None or win.client_kind == target_client
            ):
                return win
        return None
    return (await project_windows(db, user_id, target_client=target_client)).get(
        project_id
    )


async def start_task(
    window: OpenWindow,
    text: str,
    *,
    mode: Optional[str] = None,
    profile_name: Optional[str] = None,
    images: Optional[list[str]] = None,
    target_client: Optional[str] = None,
) -> Optional[str]:
    """Start a task with ``text`` in ``window``; its id once its first message
    is stored (so its page exists), None when that did not happen in time."""
    raw_payload: dict = {"text": text}
    if mode is not None:
        raw_payload["mode"] = mode
    if profile_name is not None:
        raw_payload["profileName"] = profile_name
    if images is not None:
        raw_payload["images"] = images
    if target_client is not None:
        raw_payload["targetClient"] = target_client
    clean_payload, _, err = validate_start_task_payload(raw_payload)
    if err is not None or clean_payload is None:
        raise ValueError(err or "bad payload")

    task_id = str(uuid.uuid4())
    stored = asyncio.get_running_loop().create_future()
    _first_saves[task_id] = stored
    command = {
        "type": CMD_START_TASK,
        "taskId": task_id,
        "payload": clean_payload,
        "timestamp": int(time.time() * 1000),
    }
    try:
        await sio.emit(TASK_RELAYED_COMMAND, command, to=window.sid)
        await asyncio.wait_for(stored, START_TIMEOUT_S)
    except TimeoutError:
        return None
    finally:
        _first_saves.pop(task_id, None)
    return task_id


def _first_save(task_id: str) -> None:
    """Tell a waiting ``start_task`` that its task's first message is stored."""
    stored = _first_saves.get(task_id)
    if stored is not None and not stored.done():
        stored.set_result(None)


# --- browser → server -----------------------------------------------------


@sio.on(TASK_JOIN)
async def on_task_join(sid, data):
    meta = registry.meta(sid)
    if not meta:
        return {"success": False, "error": "unauthenticated"}
    if meta["role"] == "browser" and not await _browser_session_live(sid):
        return {"success": False, "error": "unauthenticated"}
    if not isinstance(data, dict):
        return {"success": False, "error": "bad payload"}
    task_id = data.get("taskId")
    refusal, _ = await _owned_task(meta["user_id"], task_id)
    if refusal:
        return refusal
    await sio.enter_room(sid, _room(task_id))
    instance = registry.instance(meta["user_id"], task_id)
    reply = {
        "success": True,
        "taskId": task_id,
        "instanceOnline": registry.has_extension(meta["user_id"]),
        "instance": instance,
    }
    # What the page missed while it was away (static/live.js sends the ts of
    # the newest request it shows). Read after entering the room, so a message
    # saved meanwhile is either in this read or relayed.
    since = data.get("since")
    if type(since) is int and TS_MIN <= since <= TS_MAX:
        try:
            async with _user_session(meta["user_id"]) as db:
                reply["messages"] = await _load_task_messages(db, task_id, since)
        except BridgeBusy:
            return {"success": False, "error": "busy"}
    return reply


@sio.on(TASK_LEAVE)
async def on_task_leave(sid, data):
    if not isinstance(data, dict):
        return {"success": False, "error": "bad payload"}
    task_id = data.get("taskId")
    if isinstance(task_id, str) and task_id:
        await sio.leave_room(sid, _room(task_id))
    return {"success": True}


@sio.on(TASK_COMMAND)
async def on_task_command(sid, data):
    """A command from the browser: relay only to that user's extension socket."""
    meta = registry.meta(sid)
    if not meta or meta["role"] != "browser":
        return {"success": False, "error": "not a browser socket"}
    if not isinstance(data, dict):
        return {"success": False, "error": "bad payload"}
    cmd_type = data.get("type")
    task_id = data.get("taskId")
    if (
        not isinstance(cmd_type, str)
        or not cmd_type.strip()
        or len(cmd_type) > 64
        or not isinstance(task_id, str)
        or not task_id
        or len(task_id) > TASK_ID_MAX
        or (
            "payload" in data
            and data["payload"] is not None
            and not isinstance(data["payload"], dict)
        )
    ):
        return {"success": False, "error": "bad payload"}
    if not _command_limiter.hit(_command_rate, meta["user_id"]):
        return {"success": False, "error": "rate limited"}
    if not await _browser_session_live(sid):
        return {"success": False, "error": "unauthenticated"}
    if cmd_type not in ALLOWED_COMMAND_TYPES:
        return {"success": False, "error": "bad payload"}

    if cmd_type == CMD_START_TASK:
        clean_payload, target_window, err = validate_start_task_payload(
            data.get("payload")
        )
        if err is not None or clean_payload is None:
            return {"success": False, "error": err or "bad payload"}
        try:
            existing_access = await _task_access(meta["user_id"], task_id)
        except BridgeBusy:
            return {"success": False, "error": "busy"}
        if existing_access is not None:
            return {"success": False, "error": "forbidden"}
        if target_window is not None:
            ext_sid = registry.extension_sid_for_window(meta["user_id"], target_window)
            if not ext_sid:
                return {"success": False, "error": "forbidden"}
            wanted_client = clean_payload.get("targetClient")
            if wanted_client:
                win_inst = dict(registry.windows(meta["user_id"])).get(ext_sid) or {}
                if win_inst.get("clientKind") != wanted_client:
                    return {"success": False, "error": "bad_target"}
        else:
            wanted_client = clean_payload.get("targetClient")
            ext_sid = None
            for cand_sid, inst in reversed(registry.windows(meta["user_id"])):
                if wanted_client is None or inst.get("clientKind") == wanted_client:
                    ext_sid = cand_sid
                    break
            if not ext_sid:
                return {
                    "success": False,
                    "error": "extension offline"
                    if not registry.has_extension(meta["user_id"])
                    else "no_window",
                }
        outbound = {
            "type": CMD_START_TASK,
            "taskId": task_id,
            "payload": clean_payload,
            "timestamp": data.get("timestamp")
            if isinstance(data.get("timestamp"), (int, float))
            and not isinstance(data.get("timestamp"), bool)
            else int(time.time() * 1000),
        }
        await sio.emit(TASK_RELAYED_COMMAND, outbound, to=ext_sid)
        return {"success": True}

    img_err = validate_command_images(data.get("payload"))
    if img_err is not None:
        return {"success": False, "error": img_err}

    refusal, folder = await _owned_task(meta["user_id"], task_id)
    if refusal:
        return refusal
    # The window that runs the task: with several windows open, the newest
    # one used to get every command, so Stop missed a task run elsewhere. A
    # task no window runs is reopened in a window of its folder.
    ext_sid = registry.extension_sid(meta["user_id"], task_id, folder)
    if not ext_sid:
        offline = not registry.has_extension(meta["user_id"])
        return {
            "success": False,
            "error": "extension offline" if offline else "folder closed",
        }
    await sio.emit(TASK_RELAYED_COMMAND, data, to=ext_sid)
    return {"success": True}
