"""Storing LLM exchanges and their outcomes (POST /api/llm-exchanges[/outcome]).

An exchange is written once: the extension generates its id and retries an
upload that got no answer, so the insert is ``ON CONFLICT (id) DO NOTHING``
(the pattern of error_report_service). Blob texts are moved out of the payload
into ``llm_blobs`` (one row per user, task and hash, also ON CONFLICT DO
NOTHING) after their hash is checked; everything else of the payload is stored
exactly as the extension sent it, because the reconstruction must give the
request back unchanged.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Optional

import anyio
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from src.database import dialect_insert
from src.models.llm_exchange import DatasetSettings, LlmBlob, LlmExchange
from src.schemas.llm_exchange import LlmExchangeOutcomeRequest, LlmExchangeRequest
from src.services.client_kind import client_kind_from
from src.services.exchange_quality import (
    join_issues,
    outcome_issues,
    split_issues,
    static_issues,
)
from src.services.projects import bind_recorded_folder
from src.services.user_service import effective_org_id

COLUMN_MAX = 200


class BlobHashMismatch(ValueError):
    """A blob's text does not hash to the SHA-256 it was sent under."""


def _strip_nul(value: str) -> str:
    return value.replace("\x00", "") if "\x00" in value else value


def _short(value: Optional[str]) -> Optional[str]:
    if not isinstance(value, str):
        return None
    cleaned = _strip_nul(value).strip()
    if not cleaned:
        return None
    return cleaned[:COLUMN_MAX]


_LONE_SURROGATE = re.compile(r"[\ud800-\udfff]")


def without_lone_surrogates(value: Any) -> Any:
    """``value`` with every lone UTF-16 surrogate replaced by U+FFFD (iterative).

    JavaScript can cut a string between the two halves of an emoji, and
    JSON.stringify then writes the half as ``\\ud83d``; Python reads it into a
    string that cannot be encoded as UTF-8 (nor stored in Postgres). Node
    hashes such a string with the half as U+FFFD, so the same replacement keeps
    the blob hashes matching.
    """

    def _clean_str(s: str) -> str:
        return _LONE_SURROGATE.sub("\ufffd", s) if _LONE_SURROGATE.search(s) else s

    if isinstance(value, str):
        return _clean_str(value)
    if not isinstance(value, (list, dict)):
        return value

    # Iterative post-order traversal to avoid RecursionError on deeply nested payloads.
    root_holder: list[Any] = [None]

    def _assign(target: Any, key: Any, val: Any) -> None:
        if target is root_holder:
            root_holder[0] = val
        elif isinstance(target, list):
            target[key] = val
        else:
            target[key] = val

    stack: list[tuple[Any, Any, Any]] = [(value, root_holder, 0)]
    while stack:
        node, parent, key = stack.pop()
        if isinstance(node, str):
            _assign(parent, key, _clean_str(node))
        elif isinstance(node, list):
            new_list: list[Any] = [None] * len(node)
            _assign(parent, key, new_list)
            for idx in range(len(node) - 1, -1, -1):
                stack.append((node[idx], new_list, idx))
        elif isinstance(node, dict):
            new_dict: dict[Any, Any] = {}
            _assign(parent, key, new_dict)
            for k, v in reversed(list(node.items())):
                ck = _clean_str(k) if isinstance(k, str) else k
                stack.append((v, new_dict, ck))
        else:
            _assign(parent, key, node)
    return root_holder[0]


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


# --- the dataset switch ---------------------------------------------------------


async def read_dataset_settings(
    db: AsyncSession, user_id: str
) -> Optional[DatasetSettings]:
    """The user's dataset settings, or None when never saved (a GET must not write)."""
    return await db.get(DatasetSettings, user_id)


async def recording_enabled(db: AsyncSession, user_id: str) -> bool:
    settings_row = await read_dataset_settings(db, user_id)
    return bool(settings_row and settings_row.recording_enabled)


async def save_dataset_settings(
    db: AsyncSession, user_id: str, *, recording: bool, terms: Optional[str]
) -> DatasetSettings:
    row = await read_dataset_settings(db, user_id)
    if row is None:
        row = DatasetSettings(user_id=user_id)
        db.add(row)
    row.recording_enabled = recording
    row.anonymize_terms = terms
    await db.flush()
    return row


# --- exchanges ------------------------------------------------------------------


def _blob_refs(payload: dict) -> list[dict]:
    """Every blob reference of a payload (the dicts themselves, to edit in place)."""
    request = payload.get("request") or {}
    refs = [request.get("system"), request.get("tools")]
    wire = request.get("wire") or {}
    for field in wire.get("fields") or []:
        if isinstance(field, dict) and field.get("kind") == "blob":
            refs.append(field.get("blob"))
    return [ref for ref in refs if isinstance(ref, dict)]


def split_blobs(payload: dict) -> dict[str, str]:
    """Move the blob texts out of ``payload`` (in place); returns hash -> text.

    Raises BlobHashMismatch when a text does not hash to its name: storing it
    would make every later exchange of the chain reconstruct wrongly.
    """
    texts: dict[str, str] = {}
    for ref in _blob_refs(payload):
        text = ref.pop("text", None)
        if text is None:
            continue
        if sha256_hex(text) != ref.get("sha256"):
            raise BlobHashMismatch(f"blob {ref.get('sha256')} does not match its text")
        texts[ref["sha256"]] = text
    return texts


@dataclass(frozen=True)
class PreparedExchange:
    """CPU-bound result of stripping blobs and serializing an exchange payload."""

    texts: dict[str, str]
    payload_json: str
    tools_sha: Optional[str]
    response: dict


def _copy_blob_ref_wrappers(raw: dict) -> dict:
    """Copy only the small metadata dicts holding blob refs, avoiding a full copy of messages."""
    payload = dict(raw)
    request = raw.get("request")
    if isinstance(request, dict):
        request_copy = dict(request)
        for key in ("system", "tools"):
            if isinstance(request_copy.get(key), dict):
                request_copy[key] = dict(request_copy[key])
        wire = request_copy.get("wire")
        if isinstance(wire, dict):
            wire_copy = dict(wire)
            fields = wire_copy.get("fields")
            if isinstance(fields, list):
                fields_copy = []
                for field in fields:
                    if (
                        isinstance(field, dict)
                        and field.get("kind") == "blob"
                        and isinstance(field.get("blob"), dict)
                    ):
                        f_copy = dict(field)
                        f_copy["blob"] = dict(field["blob"])
                        fields_copy.append(f_copy)
                    else:
                        fields_copy.append(field)
                wire_copy["fields"] = fields_copy
            request_copy["wire"] = wire_copy
        payload["request"] = request_copy
    return payload


def prepare_exchange(raw: dict) -> PreparedExchange:
    """Strip blob texts (verifying SHA-256) and serialize the payload JSON.

    Pure and CPU-bound: run via ``anyio.to_thread.run_sync`` (inside
    ``upload_slot`` when called from the HTTP route).
    """
    payload = _copy_blob_ref_wrappers(raw)
    texts = split_blobs(payload)
    request = payload.get("request") or {}
    tools_ref = request.get("tools") if isinstance(request, dict) else None
    tools_sha = tools_ref.get("sha256") if isinstance(tools_ref, dict) else None
    response = payload.get("response") or {}
    return PreparedExchange(
        texts=texts,
        payload_json=json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
        tools_sha=tools_sha,
        response=response if isinstance(response, dict) else {},
    )


def _parse_tools_and_static_issues(
    status: str, response: dict, tools_text: Optional[str]
) -> str:
    try:
        tools = json.loads(tools_text) if tools_text else []
    except ValueError:
        tools = []
    return join_issues(static_issues(status, response, tools))


def _parse_outcome_payload(payload_text: str) -> tuple[dict, Optional[str]]:
    payload = json.loads(payload_text)
    tools_ref = (payload.get("request") or {}).get("tools") or {}
    tools_sha = tools_ref.get("sha256") if isinstance(tools_ref, dict) else None
    return payload, tools_sha


def _build_outcome_values(
    status: str,
    response: dict,
    tools_text: Optional[str],
    results: list[dict],
    body: dict[str, Any],
) -> tuple[str, str]:
    try:
        tools = json.loads(tools_text) if tools_text else []
    except ValueError:
        tools = []
    static = static_issues(status, response, tools)
    return (
        json.dumps(body, ensure_ascii=False, separators=(",", ":")),
        join_issues(static, outcome_issues(results)),
    )


async def _tools_text_of(
    db: AsyncSession,
    user_id: str,
    task_id: str,
    sha: Optional[str],
    sent: dict[str, str],
) -> Optional[str]:
    """The tools JSON text the request offered: from this upload's blobs or an earlier one's."""
    text = sent.get(sha) if sha is not None else None
    if text is None and sha is not None:
        text = await db.scalar(
            select(LlmBlob.content).where(
                LlmBlob.user_id == user_id,
                LlmBlob.task_id == task_id,
                LlmBlob.sha256 == sha,
            )
        )
    return text


async def _insert_ignoring_duplicates(
    db: AsyncSession, model, values: dict, index_elements: list[str]
) -> bool:
    upsert_insert = dialect_insert(db)
    if upsert_insert is None:
        key = {name: values[name] for name in index_elements}
        exists = await db.scalar(
            select(getattr(model, index_elements[0])).filter_by(**key)
        )
        if exists is not None:
            return False
        db.add(model(**values))
        await db.flush()
        return True
    result = await db.execute(
        upsert_insert(model)
        .values(**values)
        .on_conflict_do_nothing(index_elements=index_elements)
    )
    return result.rowcount == 1


async def record_exchange(
    db: AsyncSession,
    user_id: str,
    org_id: Optional[str],
    raw: dict,
    exchange: LlmExchangeRequest,
    *,
    prepared: Optional[PreparedExchange] = None,
) -> bool:
    """Store one validated exchange (``raw`` is the parsed body). True when this call inserted it."""
    if prepared is None:
        prepared = await anyio.to_thread.run_sync(prepare_exchange, raw)
    # Check duplicate BEFORE inserting blobs so retries/duplicates leave no orphan blobs.
    clean_id = _strip_nul(exchange.id)
    exists = await db.scalar(
        select(LlmExchange.id).where(
            LlmExchange.user_id == user_id, LlmExchange.id == clean_id
        )
    )
    if exists is not None:
        return False
    org_id = await effective_org_id(db, user_id, org_id)
    texts = prepared.texts
    task_id = _strip_nul(exchange.task_id)[:COLUMN_MAX]
    now = datetime.now(timezone.utc)
    tools_text = await _tools_text_of(db, user_id, task_id, prepared.tools_sha, texts)
    issues = await anyio.to_thread.run_sync(
        _parse_tools_and_static_issues,
        exchange.status,
        prepared.response,
        tools_text,
    )
    usage = exchange.response.usage
    raw_workspace = (
        _strip_nul(exchange.workspace_path)[:1000] if exchange.workspace_path else None
    )
    values = {
        "id": clean_id,
        "user_id": user_id,
        "organization_id": org_id,
        "task_id": task_id,
        "base_id": (_strip_nul(exchange.base_id) or None) if exchange.base_id else None,
        "sequence": exchange.sequence,
        "occurred_at": datetime.fromtimestamp(
            exchange.occurred_at / 1000.0, tz=timezone.utc
        ),
        "created_at": now,
        "provider": _short(exchange.provider),
        "model_id": _short(exchange.model_id),
        "mode": _short(exchange.mode),
        "workspace_path": raw_workspace or None,
        "client_kind": client_kind_from(
            {"clientKind": exchange.client_kind, "editorName": exchange.editor_name}
        ),
        "status": _strip_nul(exchange.status)[:40],
        "finish_reason": _short(exchange.response.finish_reason),
        "input_tokens": int((usage and usage.input_tokens) or 0),
        "output_tokens": int((usage and usage.output_tokens) or 0),
        "tool_call_count": len(exchange.response.tool_calls or []),
        "has_wire": exchange.request.wire is not None,
        "issues": issues,
        "payload": _strip_nul(prepared.payload_json),
    }
    inserted = await _insert_ignoring_duplicates(
        db, LlmExchange, values, ["user_id", "id"]
    )
    if not inserted:
        return False
    for sha, text in texts.items():
        await _insert_ignoring_duplicates(
            db,
            LlmBlob,
            {
                "user_id": user_id,
                "task_id": task_id,
                "sha256": sha,
                "content": _strip_nul(text),
                "created_at": now,
            },
            ["user_id", "task_id", "sha256"],
        )
    # A delta's folder was bound with its chain's snapshot (a lost base makes
    # the extension send a snapshot next).
    if values["workspace_path"] and values["base_id"] is None:
        await bind_recorded_folder(
            db,
            user_id,
            org_id,
            values["workspace_path"],
            task_id,
            (_strip_nul(exchange.parent_task_id) or None)
            if exchange.parent_task_id
            else None,
        )
    return True


async def base_exists(
    db: AsyncSession,
    user_id: str,
    base_id: str,
    task_id: Optional[str] = None,
    organization_id: Optional[str] = None,
) -> bool:
    """Whether the exchange a delta builds on is stored for this user, task, and org."""
    filters = [
        LlmExchange.id == _strip_nul(base_id),
        LlmExchange.user_id == user_id,
        LlmExchange.organization_id == organization_id,
    ]
    if task_id is not None:
        filters.append(LlmExchange.task_id == _strip_nul(task_id)[:COLUMN_MAX])
    found = await db.scalar(select(LlmExchange.id).where(*filters))
    return found is not None


async def record_outcome(
    db: AsyncSession, user_id: str, outcome: LlmExchangeOutcomeRequest
) -> bool:
    """Attach the tool outcomes to the user's exchange. False when it is not stored (yet)."""
    row = await db.scalar(
        select(LlmExchange).where(
            LlmExchange.id == _strip_nul(outcome.exchange_id),
            LlmExchange.user_id == user_id,
        )
    )
    if row is None or row.task_id != _strip_nul(outcome.task_id)[:COLUMN_MAX]:
        return False
    results = [
        r.model_dump(by_alias=True, exclude_none=True) for r in outcome.tool_results
    ]
    body: dict[str, Any] = {"toolResults": results}
    if outcome.usage is not None:
        body["usage"] = outcome.usage.model_dump(by_alias=True, exclude_none=True)
    payload, tools_sha = await anyio.to_thread.run_sync(
        _parse_outcome_payload, row.payload
    )
    tools_text = await _tools_text_of(db, user_id, row.task_id, tools_sha, {})
    outcome_json, issues = await anyio.to_thread.run_sync(
        _build_outcome_values,
        row.status,
        payload.get("response") or {},
        tools_text,
        results,
        body,
    )
    values: dict[str, Any] = {
        "outcome": _strip_nul(outcome_json),
        "issues": issues,
    }
    if outcome.usage is not None:
        if outcome.usage.input_tokens is not None and (
            outcome.usage.input_tokens > 0 or not row.input_tokens
        ):
            values["input_tokens"] = int(outcome.usage.input_tokens)
        if outcome.usage.output_tokens is not None and outcome.usage.output_tokens > 0:
            values["output_tokens"] = int(outcome.usage.output_tokens)
    await db.execute(
        update(LlmExchange)
        .where(LlmExchange.user_id == user_id, LlmExchange.id == row.id)
        .values(**values)
    )
    return True


def stored_issues(row: LlmExchange) -> list[str]:
    return split_issues(row.issues)
