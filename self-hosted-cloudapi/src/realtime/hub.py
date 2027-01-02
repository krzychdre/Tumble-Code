"""In-memory connection registry for the remote-control bridge.

Pure bookkeeping with no socket.io / I/O dependency so it can be unit-tested
directly. The socket.io handlers in `sio.py` are thin glue over this.

Two kinds of sockets connect, both authenticated to a `user_id`:
- **extension** sockets: one per VS Code window (or CLI) of the user. Every
  one is tracked, in registration order. A command for a task goes to the
  socket that streams that task, so Stop reaches the window that runs it even
  when several windows are open; a task no window has streamed yet (resuming
  one from the web) goes to the newest window.
- **browser** sockets: subscribe to task rooms; events are relayed to them by
  socket.io room, so the registry only needs their per-sid metadata.

Pairing a browser to an extension is by shared `user_id` (the same identity on
both auth paths), which is what makes the relay safe and simple.
"""

from __future__ import annotations

import secrets
import time
from typing import Optional, TypedDict

from src.services.client_kind import CLIENT_VSCODE


# The bridge event `type` of a task's live header/control snapshot
# (TaskBridgeEventName.InstanceState).
EVT_INSTANCE_STATE = "instanceState"

# Asks the task stops on until the user acts: the interactive ones
# (interactiveAsks, packages/types/src/message.ts) and the idle ones the task
# page offers a button for (Retry, Proceed, Reset).
WAITING_ASKS = (
    "followup",
    "command",
    "tool",
    "use_mcp_server",
    "api_req_failed",
    "mistake_limit_reached",
    "auto_approval_max_req_reached",
)

LIVE_RUNNING = "running"
LIVE_WAITING = "waiting"


def live_state(snapshot: dict) -> Optional[str]:
    """What a task's snapshot says it is doing: waiting on the user, running,
    or nothing live (idle, finished, resumable)."""
    # Sent by the client, so its shape is not ours to trust.
    ask = snapshot.get("currentAsk")
    if isinstance(ask, dict) and ask.get("ask") in WAITING_ASKS:
        return LIVE_WAITING
    if snapshot.get("isRunning") is True:
        return LIVE_RUNNING
    return None


def _live_key(snapshot: Optional[dict]) -> tuple:
    """What the list's live strip shows of a snapshot; a change of it is what
    the browsers are told about (token counts change far more often)."""
    if snapshot is None:
        return (None,)
    ask = snapshot.get("currentAsk")
    return (
        live_state(snapshot),
        ask.get("ts") if isinstance(ask, dict) else None,
        snapshot.get("mode"),
    )


class SocketMeta(TypedDict):
    role: str  # "extension" | "browser"
    user_id: str
    # The organization active in the extension when it minted the handshake
    # token (its org claim); None for the personal space and for browsers.
    org_id: Optional[str]


class ConnectionRegistry:
    # Most tasks a single extension socket streams in its lifetime; beyond this
    # the oldest answers are forgotten (and simply looked up again if needed),
    # so a client naming endless task ids cannot grow the cache without bound.
    TASK_ACCESS_CACHE_SIZE = 256
    # Cap tracked instanceState snapshots to prevent unbounded memory growth.
    TASK_STATE_MAX = 4096

    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        """Forget every socket (tests: the registry is a process singleton)."""
        # sid -> {role, user_id, org_id}
        self._meta: dict[str, SocketMeta] = {}
        # user_id -> registered extension sids, oldest first
        self._ext_sids_by_user: dict[str, list[str]] = {}
        # extension sid -> what it registered with (workspacePath, ...)
        self._instance_by_sid: dict[str, dict] = {}
        # sid -> {task_id: owned?}; see task_access().
        self._task_access_by_sid: dict[str, dict[str, bool]] = {}
        # task_id -> the extension sid that streams it; see note_task_event().
        self._task_sid: dict[str, str] = {}
        # Reverse index: extension sid -> set of task_ids it streams.
        self._tasks_by_sid: dict[str, set[str]] = {}
        # task_id -> its last instanceState snapshot (insertion order = recency)
        self._task_state: dict[str, dict] = {}
        # task_id -> its parent_task_id when known (used to skip subtask_tree
        # DB work on root tasks' instanceState updates).
        self._task_parent: dict[str, Optional[str]] = {}
        # browser sid -> the web session (Session.id) its handshake cookie
        # named, so signing that session out can close the socket.
        self._session_by_sid: dict[str, str] = {}
        # Reverse index: session_id -> set of browser sids.
        self._sids_by_session: dict[str, set[str]] = {}

    # --- generic socket metadata ------------------------------------------

    def attach(
        self,
        sid: str,
        role: str,
        user_id: str,
        org_id: Optional[str] = None,
        session_id: Optional[str] = None,
    ) -> None:
        self._meta[sid] = SocketMeta(role=role, user_id=user_id, org_id=org_id)
        if session_id is not None:
            prev = self._session_by_sid.get(sid)
            if prev is not None and prev != session_id:
                sids = self._sids_by_session.get(prev)
                if sids:
                    sids.discard(sid)
                    if not sids:
                        self._sids_by_session.pop(prev, None)
            self._session_by_sid[sid] = session_id
            self._sids_by_session.setdefault(session_id, set()).add(sid)

    def session_id(self, sid: str) -> Optional[str]:
        """The web session a browser socket was opened with, if known."""
        return self._session_by_sid.get(sid)

    def sids_of_session(self, session_id: str) -> list[str]:
        """The sockets opened with ``session_id``'s cookie."""
        return list(self._sids_by_session.get(session_id, ()))

    def meta(self, sid: str) -> Optional[SocketMeta]:
        return self._meta.get(sid)

    def detach(self, sid: str) -> Optional[SocketMeta]:
        """Remove a socket, and with an extension socket the tasks it streamed."""
        meta = self._meta.pop(sid, None)
        session_id = self._session_by_sid.pop(sid, None)
        if session_id is not None:
            sids = self._sids_by_session.get(session_id)
            if sids:
                sids.discard(sid)
                if not sids:
                    self._sids_by_session.pop(session_id, None)
        self._task_access_by_sid.pop(sid, None)
        self._instance_by_sid.pop(sid, None)
        if meta and meta["role"] == "extension":
            uid = meta["user_id"]
            sids = self._ext_sids_by_user.get(uid, [])
            if sid in sids:
                sids.remove(sid)
            if not sids:
                self._ext_sids_by_user.pop(uid, None)
        # The window is gone, so its tasks' snapshots (isRunning, the pending
        # ask) no longer describe anything live.
        owned_tasks = list(self._tasks_by_sid.pop(sid, ()))
        if owned_tasks:
            self.forget_tasks(owned_tasks)
        return meta

    def forget_tasks(self, task_ids: list[str]) -> None:
        """Drop the snapshots and windows of tasks that are gone (their window
        detached, or they were deleted)."""
        for task_id in task_ids:
            sid = self._task_sid.pop(task_id, None)
            if sid is not None:
                tasks = self._tasks_by_sid.get(sid)
                if tasks:
                    tasks.discard(task_id)
                    if not tasks:
                        self._tasks_by_sid.pop(sid, None)
            self._task_state.pop(task_id, None)
            self._task_parent.pop(task_id, None)

    def task_parent(self, task_id: str) -> Optional[str]:
        return self._task_parent.get(task_id)

    def remember_task_parent(self, task_id: str, parent_id: Optional[str]) -> None:
        if (
            task_id not in self._task_parent
            and len(self._task_parent) >= self.TASK_STATE_MAX
        ):
            self._task_parent.pop(next(iter(self._task_parent)))
        self._task_parent[task_id] = parent_id

    # --- task ownership cache ---------------------------------------------

    def task_access(self, sid: str, task_id: str) -> Optional[bool]:
        """Whether this socket's user owns ``task_id``: True, False, or None if
        not known yet.

        The relay asks this for every streamed chunk, so the answer is kept for
        the lifetime of the socket instead of costing a query per chunk. That is
        sound because a task's owner never changes once its row exists, and the
        socket's user is fixed at the handshake. Only definite answers are
        stored (the caller never stores "no such task", which can change), and
        the whole map goes away with the socket in detach().
        """
        return self._task_access_by_sid.get(sid, {}).get(task_id)

    def remember_task_access(self, sid: str, task_id: str, owned: bool) -> None:
        if sid not in self._meta:
            # The socket disconnected while the lookup ran; nothing would ever
            # clear an entry recreated now.
            return
        cache = self._task_access_by_sid.setdefault(sid, {})
        if task_id not in cache and len(cache) >= self.TASK_ACCESS_CACHE_SIZE:
            cache.pop(next(iter(cache)))
        cache[task_id] = owned

    # --- extension instances ----------------------------------------------

    def register_extension(
        self, sid: str, user_id: str, instance: Optional[dict] = None
    ) -> None:
        sids = self._ext_sids_by_user.setdefault(user_id, [])
        if sid in sids:
            sids.remove(sid)
        sids.append(sid)
        prev = self._instance_by_sid.get(sid)
        inst = dict(instance or {})
        # Always use a server-assigned opaque windowId (never client-chosen)
        # so one user cannot collide with or spoof another user's instance id.
        inst["windowId"] = (
            prev["windowId"]
            if prev and isinstance(prev.get("windowId"), str)
            else secrets.token_hex(8)
        )
        inst["lastHeartbeat"] = time.time()
        self._instance_by_sid[sid] = inst

    def extension_sid_for_window(self, user_id: str, window_id: str) -> Optional[str]:
        """Look up an extension socket strictly within ``user_id``'s own windows."""
        if not window_id:
            return None
        for sid in self._ext_sids_by_user.get(user_id, ()):
            inst = self._instance_by_sid.get(sid)
            if inst and inst.get("windowId") == window_id:
                return sid
        return None

    def heartbeat(self, sid: str) -> None:
        inst = self._instance_by_sid.get(sid)
        if inst is not None:
            inst["lastHeartbeat"] = time.time()

    def note_task_event(self, sid: str, task_id: str, data: dict) -> bool:
        """Record that this extension socket streams ``task_id`` (its user owns
        it: call only after the ownership check), and keep the task's latest
        instanceState snapshot. Returns whether what the live strip shows of
        the task changed.

        The last socket to report a task is the one that runs it now: a task
        moves windows only by being reopened there, and then that window
        streams it.
        """
        if sid not in self._meta:
            return False
        prev_sid = self._task_sid.get(task_id)
        if prev_sid is not None and prev_sid != sid:
            prev_tasks = self._tasks_by_sid.get(prev_sid)
            if prev_tasks:
                prev_tasks.discard(task_id)
                if not prev_tasks:
                    self._tasks_by_sid.pop(prev_sid, None)
        self._task_sid[task_id] = sid
        self._tasks_by_sid.setdefault(sid, set()).add(task_id)
        if data.get("type") != EVT_INSTANCE_STATE:
            return False
        before = _live_key(self._task_state.pop(task_id, None))
        if len(self._task_state) >= self.TASK_STATE_MAX:
            # Prefer evicting idle (non-live) snapshots first.
            evicted = next(
                (tid for tid, snap in self._task_state.items() if not live_state(snap)),
                next(iter(self._task_state)),
            )
            self._task_state.pop(evicted, None)
        self._task_state[task_id] = dict(data)
        inst = self._instance_by_sid.get(sid)
        if inst is not None:
            inst["lastHeartbeat"] = time.time()
        return _live_key(data) != before

    def live_tasks(self, user_id: str) -> dict[str, dict]:
        """The snapshots of ``user_id``'s tasks that are running or waiting
        on the user, by task id."""
        out = {}
        for task_id, snapshot in self._task_state.items():
            owner = self._meta[self._task_sid[task_id]]["user_id"]
            if owner == user_id and live_state(snapshot):
                out[task_id] = snapshot
        return out

    def extension_sid(
        self,
        user_id: str,
        task_id: Optional[str] = None,
        folder: Optional[str] = None,
    ) -> Optional[str]:
        """The extension socket a command for ``task_id`` goes to: the one that
        streams the task; else, for a task of a known ``folder``, the newest
        VS Code window on that folder (the window reopens the task, and the
        CLI shows only the task it started itself); else the user's newest."""
        sids = self._ext_sids_by_user.get(user_id)
        if not sids:
            return None
        streaming = self._task_sid.get(task_id) if task_id else None
        if streaming in sids:
            return streaming
        if folder is None:
            return sids[-1]
        for sid in reversed(sids):
            inst = self._instance_by_sid[sid]
            if (
                inst.get("clientKind") == CLIENT_VSCODE
                and inst.get("workspacePath") == folder
            ):
                return sid
        return None

    def instance(self, user_id: str, task_id: Optional[str] = None) -> Optional[dict]:
        """What the extension that runs ``task_id`` registered with, merged
        with the task's last snapshot; without a task (or a snapshot), the
        user's newest extension."""
        sid = self.extension_sid(user_id, task_id)
        if sid is None:
            return None
        inst = dict(self._instance_by_sid.get(sid) or {})
        state = self._task_state.get(task_id) if task_id else None
        if state is not None and self._task_sid.get(task_id) == sid:
            inst.update(state)
        return inst

    def windows(self, user_id: str) -> list[tuple[str, dict]]:
        """The user's extension sockets with what each registered, oldest first."""
        return [
            (sid, self._instance_by_sid[sid])
            for sid in self._ext_sids_by_user.get(user_id, [])
        ]

    def has_extension(self, user_id: str) -> bool:
        return bool(self._ext_sids_by_user.get(user_id))


# Process-wide singleton (the API runs as a single instance for self-hosted).
registry = ConnectionRegistry()
