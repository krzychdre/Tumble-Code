"""Regression tests for Wave 1.5 Branch B (security, datasets, and performance)."""

from __future__ import annotations

import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import delete, func, select

from src.dependencies import get_current_user
from src.middleware.rate_limit import BoundedMemoryStorage
from src.middleware.request_logging import RequestLoggingMiddleware
from src.models.error_report import ErrorReport
from src.models.event import UsageRollup
from src.models.llm_exchange import LlmBlob, LlmExchange
from src.models.organization import Membership, Organization
from src.models.project import SCOPE_MEMBERS, Project
from src.models.recall import RecallDirty, RecallLog
from src.models.task import Task, TaskMessage
from src.models.user import User
from src.realtime.hub import ConnectionRegistry
from src.schemas.error_report import ErrorReportRequest
from src.schemas.llm_exchange import LlmExchangeOutcomeRequest, LlmExchangeRequest
from src.services.anonymizer import (
    SECRET,
    Anonymizer,
    _URL_CREDENTIALS_RE,
    redact_secrets,
)
from src.services.dataset_export import (
    ExportOptions,
    _TaskRenderer,
    _valid_tool_pairing,
)
from src.services.error_report_service import record_error_report
from src.services.exchange_ingest import (
    base_exists,
    record_exchange,
    record_outcome,
    without_lone_surrogates,
)
from src.services.exchange_quality import (
    INVALID_TOOL_CALL,
    MISSING_PARAMETER,
    TOOL_CALL_IN_TEXT,
    static_issues,
)
from src.services.exchange_reconstruction import Exchange
from src.services.metrics_service import compute_user_metrics
from src.services.openai_messages import convert_message, response_message
from src.services.problem_brief import _report_evidence
from src.services.problems.collect import first_report_at
from src.services.recall_cards import MAX_ATTEMPTS, card_sections, rebuild_due
from src.services.recall_search import _is_statement_timeout, _log
from src.services.task_images import store_task_image
from src.services.telemetry_service import record_event, upsert_task_message
from src.services.user_service import effective_org_id
from tests.web_helpers import _override_current_user


def _png_bytes(tag: bytes = b"1") -> bytes:
    return b"\x89PNG\r\n\x1a\n" + tag


def _make_exchange(
    ex_id: str,
    *,
    task_id: str = "t1",
    system: str = "sys",
    tools: list | None = None,
    mode: str = "code",
    messages: list | None = None,
    response: dict | None = None,
    issues: list[str] | None = None,
    status: str = "completed",
) -> Exchange:
    return Exchange(
        id=ex_id,
        task_id=task_id,
        base_id=None,
        sequence=0,
        occurred_at=datetime(2026, 12, 1, tzinfo=timezone.utc),
        model_id="m1",
        provider="p1",
        mode=mode,
        workspace_path=None,
        status=status,
        retry_attempt=0,
        system=system,
        tools=tools if tools is not None else [],
        messages=messages if messages is not None else [],
        params={},
        response=response if response is not None else {"text": "ok"},
        error=None,
        outcome=None,
        stored_issues=[],
        complete=True,
        issues=issues if issues is not None else [],
    )


# --- A. Anonymizer & redaction ------------------------------------------------


def test_url_credentials_regex_is_linear_on_20kb_adversarial_input():
    payload = "b-" * 10_000 + "@"
    start = time.perf_counter()
    assert _URL_CREDENTIALS_RE.search(payload) is None
    elapsed_ms = (time.perf_counter() - start) * 1000
    assert elapsed_ms < 10.0, f"took {elapsed_ms:.2f} ms"


def test_anonymizer_dict_keys_new_prefixes_and_tightened_rules():
    anon = Anonymizer()
    anon.learn("Current Workspace Directory: /portal", None)

    assert anon.value({"password": "myplainpassword"}) == {"password": SECRET}
    assert anon.value({"password": {"type": "string"}}) == {
        "password": {"type": "string"}
    }

    for token in (
        "sk_live_1234567890abcdef1234",
        "sk_test_1234567890abcdef1234",
        "npm_1234567890abcdefghij1234",
        "pypi-1234567890abcdefghij1234",
        "SG.abcdefghijklmnop.1234567890abcdef",
        "ASIAABCDEFGHIJKLMNOP",
    ):
        assert redact_secrets(f"tok={token}") == f"tok={SECRET}", token

    assert redact_secrets("Authorization: Basic dXNlcjpwYXNz") == (
        f"Authorization: Basic {SECRET}"
    )
    assert redact_secrets("DB_PASS=supersecret123") == f"DB_PASS={SECRET}"
    assert redact_secrets("MY_KEY=supersecret123") == f"MY_KEY={SECRET}"
    assert redact_secrets("SORT_KEY=created_at") == "SORT_KEY=created_at"
    assert redact_secrets("CACHE_KEY=users") == "CACHE_KEY=users"
    # Must NOT skip test_prod_secret_98765.
    assert redact_secrets('secret = "test_prod_secret_98765"') == f'secret = "{SECRET}"'
    # Non-secret >=16 alpha-only quoted value survives.
    plain = 'password = "notActuallyASecretWord"'
    assert anon.text(plain) == plain
    # Bare code literal +12345678 is not corrupted as a phone number.
    assert anon.text("const offset = +12345678") == "const offset = +12345678"
    # Workspace prefix /portal must NOT corrupt /portal-admin.
    assert anon.text("open /portal-admin and /portal/app") == (
        "open /portal-admin and /workspace/project1/app"
    )
    # _learn_user_late clears cache.
    first = anon.text("hello janedoe")
    assert first == "hello janedoe"
    anon.text("path /home/janedoe/src")
    assert anon.text("hello janedoe") == "hello user"


# --- B. Dataset export, messages, quality, ingest -----------------------------


def test_dataset_export_segments_splicing_pairing_and_targets():
    tools = [{"type": "function", "function": {"name": "read_file", "parameters": {}}}]
    u1 = {"role": "user", "content": [{"type": "text", "text": "hi"}]}
    a1 = {
        "role": "assistant",
        "content": [
            {"type": "text", "text": "reading"},
            {"type": "tool_use", "id": "c1", "name": "read_file", "input": {"p": "a"}},
        ],
    }
    u2 = {
        "role": "user",
        "content": [
            {"type": "tool_result", "tool_use_id": "c1", "content": "data"},
            {"type": "text", "text": "next"},
        ],
    }

    ex0 = _make_exchange("e0", system="s1", tools=tools, mode="code", messages=[u1])
    ex_sys = _make_exchange(
        "e1", system="s2", tools=tools, mode="code", messages=[u1, a1, u2]
    )
    ex_mode = _make_exchange(
        "e2", system="s2", tools=tools, mode="architect", messages=[u1, a1, u2]
    )
    renderer = _TaskRenderer(ExportOptions(format="trajectories"), None, None)
    segs = renderer._segments([ex0, ex_sys, ex_mode])
    assert [[e.id for e in seg] for seg in segs] == [["e0"], ["e1"], ["e2"]]

    # Mismatched producer.response must NOT be spliced in.
    ex_a = _make_exchange(
        "ea",
        system="s1",
        tools=tools,
        messages=[u1],
        response={"text": "DIFFERENT", "toolCalls": []},
    )
    ex_b = _make_exchange(
        "eb",
        system="s1",
        tools=tools,
        messages=[u1, a1, u2],
        response={"text": "done", "toolCalls": []},
    )
    traj_samples = renderer.trajectories([ex_a, ex_b])
    assert len(traj_samples) == 1
    assert traj_samples[0]["messages"][2]["weight"] == 0
    assert traj_samples[0]["messages"][2]["content"] == "reading"

    # Pairing validation rejects unmatched tool result.
    assert not _valid_tool_pairing(
        [
            {"role": "system", "content": "s"},
            {"role": "tool", "tool_call_id": "x", "content": "oops"},
        ]
    )

    # SFT target for turns emits prompt/completion without weight/reasoning_content.
    sft_turns = _TaskRenderer(
        ExportOptions(format="turns", target="sft", reasoning=True), None, None
    )
    ex_r = _make_exchange(
        "er",
        system="s1",
        messages=[u1],
        response={"text": "answer", "reasoning": "secret thought"},
    )
    [sft_sample] = sft_turns.turns([ex_r])
    assert "prompt" in sft_sample and "completion" in sft_sample
    assert "reasoning_content" not in sft_sample["completion"][0]
    assert "weight" not in sft_sample["completion"][0]

    # SFT target for trajectories drops samples containing weight: 0 assistant turns.
    sft_traj = _TaskRenderer(
        ExportOptions(format="trajectories", target="sft"), None, None
    )
    assert sft_traj.trajectories([ex_a, ex_b]) == []


def test_openai_messages_reasoning_details_empty_and_falsy_input():
    msg = response_message(
        {"text": "ok", "reasoning_details": [{"text": "step 1"}, {"summary": "s2"}]},
        reasoning=True,
    )
    assert msg["reasoning_content"] == "step 1\ns2"

    # redacted_thinking-only assistant message returns [].
    assert (
        convert_message(
            {
                "role": "assistant",
                "content": [{"type": "redacted_thinking", "data": "opaque"}],
            },
            reasoning=True,
        )
        == []
    )

    # Falsy non-dict input (e.g. 0) is not coerced to {}.
    [tool_msg] = convert_message(
        {
            "role": "assistant",
            "content": [{"type": "tool_use", "id": "c1", "name": "fn", "input": 0}],
        },
        reasoning=False,
    )
    assert tool_msg["tool_calls"][0]["function"]["arguments"] == "0"


def test_exchange_quality_checks():
    tools = [
        {
            "type": "function",
            "function": {
                "name": "search",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "limit": {"type": "integer"},
                        "mode": {"type": "string", "enum": ["fast", "deep"]},
                    },
                    "required": ["query"],
                },
            },
        }
    ]
    assert MISSING_PARAMETER in static_issues(
        "completed",
        {"toolCalls": [{"id": "c1", "name": "search", "arguments": '{"query": ""}'}]},
        tools,
    )
    assert MISSING_PARAMETER in static_issues(
        "completed",
        {
            "toolCalls": [
                {
                    "id": "c1",
                    "name": "search",
                    "arguments": '{"query": "ok", "limit": "nope"}',
                }
            ]
        },
        tools,
    )
    assert MISSING_PARAMETER in static_issues(
        "completed",
        {
            "toolCalls": [
                {
                    "id": "c1",
                    "name": "search",
                    "arguments": '{"query": "ok", "mode": "bad"}',
                }
            ]
        },
        tools,
    )
    assert INVALID_TOOL_CALL in static_issues(
        "completed",
        {
            "toolCalls": [
                {"id": "dup", "name": "search", "arguments": '{"query": "a"}'},
                {"id": "dup", "name": "search", "arguments": '{"query": "b"}'},
            ]
        },
        tools,
    )
    assert TOOL_CALL_IN_TEXT in static_issues(
        "completed",
        {"text": "hi", "reasoning": "<tool_call>{}</tool_call>"},
        tools,
    )
    # Prose mentioning <search> is NOT flagged without tool-call markup shape.
    assert static_issues("completed", {"text": "Use <search> to find it."}, tools) == []
    # Optional properties without a `required` list still get type/enum checked.
    opt_tools = [
        {
            "type": "function",
            "function": {
                "name": "opt_fn",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "count": {"type": "integer"},
                        "mode": {"type": "string", "enum": ["a", "b"]},
                    },
                },
            },
        }
    ]
    assert MISSING_PARAMETER in static_issues(
        "completed",
        {"toolCalls": [{"id": "c1", "name": "opt_fn", "arguments": '{"count": "x"}'}]},
        opt_tools,
    )
    assert MISSING_PARAMETER in static_issues(
        "completed",
        {"toolCalls": [{"id": "c1", "name": "opt_fn", "arguments": '{"mode": "z"}'}]},
        opt_tools,
    )


def test_without_lone_surrogates_handles_deep_nesting():
    node: object = "ok\ud800"
    for _ in range(1500):
        node = [node]
    cleaned = without_lone_surrogates(node)
    cur = cleaned
    for _ in range(1500):
        cur = cur[0]
    assert cur == "ok\ufffd"


# --- C. Database-backed security & performance fixes --------------------------


async def test_effective_org_id_and_recall_403(client, db_session):
    db_session.add(
        User(
            id="u1",
            authentik_id="ak1",
            email="u1@example.com",
            first_name="U",
            last_name="One",
        )
    )
    db_session.add(Organization(id="org1", name="Org One", slug="org1"))
    db_session.add(Membership(user_id="u1", organization_id="org1", role="org:member"))
    await db_session.commit()

    assert await effective_org_id(db_session, "u1", "org1") == "org1"
    await db_session.execute(delete(Membership).where(Membership.user_id == "u1"))
    await db_session.commit()
    assert await effective_org_id(db_session, "u1", "org1") is None

    _override_current_user(client.app, user_id="u1", org_id="org1")
    try:
        resp = client.get("/api/recall/context", params={"workspacePath": "/work/repo"})
        assert resp.status_code == 403
    finally:
        client.app.dependency_overrides.pop(get_current_user, None)


async def test_composite_pk_prevents_cross_user_collision(db_session):
    for uid in ("ua", "ub"):
        db_session.add(
            User(
                id=uid,
                authentik_id=f"ak_{uid}",
                email=f"{uid}@example.com",
                first_name=uid,
                last_name="T",
            )
        )
    await db_session.commit()

    # ErrorReport with same id from two different users both store.
    report = ErrorReportRequest.model_validate(
        {
            "id": "same-report-id",
            "category": "tool_error",
            "summary": "boom",
            "occurredAt": 1_700_000_000_000,
        }
    )
    assert await record_error_report(db_session, "ua", None, report) is True
    assert await record_error_report(db_session, "ub", None, report) is True
    assert await record_error_report(db_session, "ua", None, report) is False
    count = await db_session.scalar(select(func.count()).select_from(ErrorReport))
    assert count == 2

    # LlmExchange with same id from two users both store; duplicate leaves no orphan blob.
    import hashlib

    sys_text = "system prompt text"
    sys_sha = hashlib.sha256(sys_text.encode()).hexdigest()
    tools_text = "[]"
    tools_sha = hashlib.sha256(tools_text.encode()).hexdigest()
    raw = {
        "id": "same-ex-id",
        "taskId": "task-a",
        "sequence": 0,
        "occurredAt": 1_700_000_000_000,
        "retryAttempt": 0,
        "modelId": "m1",
        "status": "completed",
        "request": {
            "system": {"sha256": sys_sha, "text": sys_text},
            "tools": {"sha256": tools_sha, "text": tools_text},
            "messages": {"keep": 0, "append": []},
            "messageCount": 0,
            "params": {},
        },
        "response": {"text": "ok", "usage": {"inputTokens": 42, "outputTokens": 5}},
    }
    ex_req = LlmExchangeRequest.model_validate(raw)
    assert await record_exchange(db_session, "ua", None, raw, ex_req) is True
    assert await record_exchange(db_session, "ub", None, raw, ex_req) is True
    assert await base_exists(db_session, "ua", "same-ex-id", task_id="task-a") is True
    assert await base_exists(db_session, "ua", "same-ex-id", task_id="other") is False
    # Duplicate exchange with a brand-new blob must NOT insert orphan blob.
    orphan_text = "orphan blob"
    orphan_sha = hashlib.sha256(orphan_text.encode()).hexdigest()
    dup_raw = {
        **raw,
        "request": {
            **raw["request"],
            "system": {"sha256": orphan_sha, "text": orphan_text},
        },
    }
    assert await record_exchange(db_session, "ua", None, dup_raw, ex_req) is False
    assert (
        await db_session.scalar(select(LlmBlob).where(LlmBlob.sha256 == orphan_sha))
        is None
    )
    # Wrong task_id rejected by record_outcome; output_tokens==0 preserves input_tokens.
    wrong_outcome = LlmExchangeOutcomeRequest.model_validate(
        {"exchangeId": "same-ex-id", "taskId": "wrong-task", "toolResults": []}
    )
    assert await record_outcome(db_session, "ua", wrong_outcome) is False
    good_outcome = LlmExchangeOutcomeRequest.model_validate(
        {
            "exchangeId": "same-ex-id",
            "taskId": "task-a",
            "toolResults": [],
            "usage": {"inputTokens": 99, "outputTokens": 0},
        }
    )
    assert await record_outcome(db_session, "ua", good_outcome) is True
    row = await db_session.scalar(
        select(LlmExchange).where(
            LlmExchange.user_id == "ua", LlmExchange.id == "same-ex-id"
        )
    )
    assert row.input_tokens == 99
    assert row.output_tokens == 5
    # A partial/failed outcome carrying inputTokens=0 must NOT clobber positive stored value.
    zero_in_outcome = LlmExchangeOutcomeRequest.model_validate(
        {
            "exchangeId": "same-ex-id",
            "taskId": "task-a",
            "toolResults": [],
            "usage": {"inputTokens": 0, "outputTokens": 0},
        }
    )
    assert await record_outcome(db_session, "ua", zero_in_outcome) is True
    await db_session.refresh(row)
    assert row.input_tokens == 99


async def test_is_partial_prevents_longer_partial_overwriting_final(db_session):
    db_session.add(
        User(
            id="up",
            authentik_id="akp",
            email="p@example.com",
            first_name="P",
            last_name="T",
        )
    )
    await db_session.commit()

    await upsert_task_message(
        db_session,
        "task-p",
        "up",
        None,
        {
            "type": "say",
            "say": "reasoning",
            "ts": 1000,
            "text": "short",
            "partial": True,
        },
    )
    await upsert_task_message(
        db_session,
        "task-p",
        "up",
        None,
        {"type": "say", "say": "reasoning", "ts": 1000, "text": "final text"},
    )
    # Late partial with a MUCH longer payload must NOT overwrite finalized row.
    await upsert_task_message(
        db_session,
        "task-p",
        "up",
        None,
        {
            "type": "say",
            "say": "reasoning",
            "ts": 1000,
            "text": "X" * 500,
            "partial": True,
        },
    )
    row = await db_session.scalar(
        select(TaskMessage).where(
            TaskMessage.task_id == "task-p", TaskMessage.message_ts == 1000
        )
    )
    assert row.is_partial is False
    assert "final text" in row.message_data
    assert "XXXXX" not in row.message_data


async def test_org_metrics_survive_task_deletion_and_durable_first_report(db_session):
    db_session.add(
        User(
            id="um",
            authentik_id="akm",
            email="m@example.com",
            first_name="M",
            last_name="T",
        )
    )
    db_session.add(Organization(id="orgm", name="Org M", slug="orgm"))
    await db_session.flush()
    db_session.add(Membership(user_id="um", organization_id="orgm", role="org:admin"))
    db_session.add(Task(id="tm1", user_id="um", organization_id="orgm"))
    await db_session.commit()

    await record_event(
        db_session,
        "um",
        "orgm",
        "LLM Completion",
        {
            "taskId": "tm1",
            "modelId": "claude",
            "apiProvider": "anthropic",
            "mode": "code",
            "inputTokens": 100,
            "outputTokens": 50,
            "cost": 0.25,
        },
    )
    await db_session.execute(delete(Task).where(Task.id == "tm1"))
    await db_session.commit()

    rollup = await db_session.scalar(
        select(UsageRollup).where(UsageRollup.user_id == "um")
    )
    assert rollup.organization_id == "orgm"
    metrics = await compute_user_metrics(
        db_session, "um", period="all", organization_id="orgm"
    )
    assert metrics["totals"]["completions"] == 1
    assert metrics["totals"]["cost"] == pytest.approx(0.25)

    # Durable first_error_report_at survives deletion of error_reports.
    report = ErrorReportRequest.model_validate(
        {
            "id": "rep-durable",
            "category": "api_error",
            "summary": "err",
            "occurredAt": 1_700_000_000_000,
        }
    )
    await record_error_report(db_session, "um", "orgm", report)
    await db_session.commit()
    cutoff_before = await first_report_at(db_session, "um")
    assert cutoff_before is not None
    await db_session.execute(delete(ErrorReport).where(ErrorReport.user_id == "um"))
    await db_session.commit()
    assert await first_report_at(db_session, "um") == cutoff_before


async def test_recall_dirty_keeps_failed_and_caps_attempts(db_session, monkeypatch):
    from src.services import recall_cards

    old = datetime.now(timezone.utc) - timedelta(hours=1)
    db_session.add(RecallDirty(task_id="bad-task", dirty_at=old, attempts=0))
    await db_session.commit()

    async def boom(db, task_id):
        raise RuntimeError("card boom")

    monkeypatch.setattr(recall_cards, "rebuild_card", boom)
    for _ in range(MAX_ATTEMPTS):
        assert await rebuild_due(db_session) == 0
        await db_session.commit()

    row = await db_session.get(RecallDirty, "bad-task")
    assert row is not None
    assert row.attempts == MAX_ATTEMPTS
    # Now capped: no longer picked up.
    calls = 0

    async def count_calls(db, task_id):
        nonlocal calls
        calls += 1

    monkeypatch.setattr(recall_cards, "rebuild_card", count_calls)
    await rebuild_due(db_session)
    assert calls == 0

    # New activity via mark_dirty resets attempts back to 0 so the card retries.
    await recall_cards.mark_dirty(db_session, "bad-task")
    await db_session.commit()
    await db_session.refresh(row)
    assert row.attempts == 0

    sections = card_sections(
        "t", "p", [], [], ["src/sk-proj-abcdefghijklmnop1234567890.py"]
    )
    assert "sk-proj-" not in sections.paths
    assert "[REDACTED_SECRET]" in sections.paths


async def test_task_images_etag_and_304(client, db_session):
    db_session.add(
        User(
            id="ui",
            authentik_id="aki",
            email="i@example.com",
            first_name="I",
            last_name="T",
        )
    )
    await db_session.flush()
    db_session.add(Task(id="ti1", user_id="ui"))
    await db_session.commit()
    await store_task_image(db_session, "ti1", 100, "a.png", "image/png", _png_bytes())
    await db_session.commit()

    from src.auth.web_session import get_web_user_optional

    client.app.dependency_overrides[get_web_user_optional] = lambda: {
        "user_id": "ui",
        "session_id": "s1",
        "email": "i@example.com",
        "name": "I T",
        "image_url": None,
    }
    try:
        r1 = client.get("/app/tasks/ti1/images", params={"ts": 100, "path": "a.png"})
        assert r1.status_code == 200
        etag = r1.headers["etag"]
        r2 = client.get(
            "/app/tasks/ti1/images",
            params={"ts": 100, "path": "a.png"},
            headers={"If-None-Match": etag},
        )
        assert r2.status_code == 304
        assert r2.headers["etag"] == etag
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)


def test_request_logging_correlation_id():
    app = FastAPI()
    app.add_middleware(RequestLoggingMiddleware)

    @app.get("/ping")
    async def ping():
        return {"ok": True}

    tc = TestClient(app)
    r1 = tc.get("/ping")
    assert r1.status_code == 200
    assert r1.headers.get("x-request-id")
    r2 = tc.get("/ping", headers={"X-Request-ID": "trace-abc-123"})
    assert r2.headers["x-request-id"] == "trace-abc-123"


def test_bounded_memory_storage_and_hub_reverse_indexes():
    from limits import RateLimitItemPerMinute
    from limits.strategies import MovingWindowRateLimiter
    from src.middleware.rate_limit import _route_cache, route_endpoint

    store = BoundedMemoryStorage(max_keys=5)
    try:
        for i in range(20):
            store.incr(f"ip:{i}", expiry=60)
        assert len(store.storage) <= 6

        mw_limiter = MovingWindowRateLimiter(store)
        rate = RateLimitItemPerMinute(10)
        for i in range(20):
            assert mw_limiter.hit(rate, f"mw:{i}") is True
        assert len(store.events) <= 6
    finally:
        store.timer.cancel()

    # Dynamic route templates (e.g. /shared/{share_token}) must NOT populate _route_cache.
    app = FastAPI()

    @app.get("/health")
    async def health():
        return {"ok": True}

    @app.get("/shared/{share_token}")
    async def shared(share_token: str):
        return {"t": share_token}

    _route_cache.clear()
    for i in range(10):
        assert (
            route_endpoint(
                app, {"type": "http", "method": "GET", "path": f"/shared/tok-{i}"}
            )
            is not None
        )
    assert _route_cache == {}
    assert (
        route_endpoint(app, {"type": "http", "method": "GET", "path": "/health"})
        is not None
    )
    assert len(_route_cache) == 1
    _route_cache.clear()

    reg = ConnectionRegistry()
    reg.attach("ext1", "extension", "u1")
    reg.register_extension("ext1", "u1", {"workspacePath": "/w"})
    reg.attach("br1", "browser", "u1", session_id="sess1")
    reg.note_task_event("ext1", "t1", {"type": "instanceState", "isRunning": True})
    assert reg.sids_of_session("sess1") == ["br1"]
    assert reg._tasks_by_sid["ext1"] == {"t1"}
    reg.detach("ext1")
    assert "ext1" not in reg._tasks_by_sid
    assert "t1" not in reg._task_sid
    reg.detach("br1")
    assert reg.sids_of_session("sess1") == []


async def test_problem_brief_and_recall_log_redact_secrets(db_session):
    secret = "sk-proj-abcdefghijklmnop1234567890"
    report = {
        "id": "r1",
        "summary": f"key {secret}",
        "facts": [("Header", f"Bearer {secret}")],
        "error_message": f"failed with {secret}",
        "response": {
            "tool_calls": [{"name": "cmd", "arguments": f'{{"k": "{secret}"}}'}],
            "stop_reason": "end",
            "text": f"text {secret}",
            "reasoning": f"reason {secret}",
            "error_body": f"body {secret}",
            "usage": "",
        },
        "tool_result": f"res {secret}",
        "request": {
            "tool_names": [],
            "system_prompt_chars": 10,
            "messages": [{"role": "user", "content": f"msg {secret}"}],
        },
        "has_request": True,
        "has_response": True,
    }
    md = "\n".join(_report_evidence({}, report, "cmd"))
    assert secret not in md
    assert "[REDACTED_SECRET]" in md

    db_session.add(
        User(
            id="ur",
            authentik_id="akr",
            email="r@example.com",
            first_name="R",
            last_name="T",
        )
    )
    await db_session.flush()
    project = Project(
        id="pr",
        tenant_id="ur",
        user_id="ur",
        key="folder:abc",
        name="p",
        recall_scope=SCOPE_MEMBERS,
    )
    db_session.add(project)
    await db_session.commit()
    await _log(
        db_session, "ur", project, "search", f"find {secret}", 0, time.monotonic()
    )
    log = await db_session.scalar(select(RecallLog).where(RecallLog.user_id == "ur"))
    assert secret not in log.query
    assert "[REDACTED_SECRET]" in log.query

    # SQLSTATE 57014 detection (locale-independent).
    err_57014 = SimpleNamespace(orig=SimpleNamespace(sqlstate="57014"))
    assert _is_statement_timeout(err_57014) is True
    err_other = SimpleNamespace(orig=SimpleNamespace(sqlstate="22P02"))
    assert _is_statement_timeout(err_other) is False
