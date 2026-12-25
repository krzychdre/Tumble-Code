"""Tests for per-request and per-task model attribution.

A stored ``api_req_started`` carries no model, so the console joins it against
``LLM Completion`` telemetry on the ``(inputTokens, outputTokens)`` pair. These
tests pin the two properties that make that join safe to show a reader:

- it survives gaps on either side (a cancelled request emits no event; an event
  can name a request whose message was never stored), and
- it never guesses: an unmatched request in a multi-model run stays blank.
"""

import json
from datetime import datetime, timezone

import pytest
from sqlalchemy import select

from src.auth.web_session import get_web_user_optional
from src.models.error_report import ErrorReport
from src.models.event import TelemetryEvent
from src.models.task import Task
from src.services.model_attribution import (
    Completion,
    attribute_requests,
    completions_for_task,
    LABEL_MAX_BYTES,
    models_badge,
    models_label,
    models_summary,
    refresh_task_models,
    side_calls_summary,
    split_models_label,
)

from tests.web_helpers import (
    _add_message,
    _event_row,
    _llm_event,
    _override_web_user,
    _seed_user,
    _summarize,
)


# --- helpers ---------------------------------------------------------------


def _req(ts: int, tin: int, tout: int, cost: float = 0.0) -> dict:
    """An ``api_req_started`` message as the extension stores it — no model."""
    return {
        "ts": ts,
        "type": "say",
        "say": "api_req_started",
        "text": json.dumps(
            {
                "apiProtocol": "openai",
                "tokensIn": tin,
                "tokensOut": tout,
                "cacheWrites": 0,
                "cacheReads": 0,
                "cost": cost,
            }
        ),
    }


def _c(model: str, tin: int, tout: int, mode: str = "code") -> Completion:
    return Completion(model=model, mode=mode, input_tokens=tin, output_tokens=tout)


# --- the join itself --------------------------------------------------------


def test_requests_match_their_completions_one_to_one():
    """The straight case: same count, same pairs, same order."""
    messages = [_req(1, 12019, 206), _req(2, 12389, 792), _req(3, 16591, 498)]
    completions = [
        _c("gpt-5.6-sol", 12019, 206),
        _c("gpt-5.6-sol", 12389, 792),
        _c("gpt-5.6-sol", 16591, 498),
    ]

    attributed = attribute_requests(messages, completions)

    assert attributed == {
        "1": {"model": "gpt-5.6-sol", "mode": "code"},
        "2": {"model": "gpt-5.6-sol", "mode": "code"},
        "3": {"model": "gpt-5.6-sol", "mode": "code"},
    }


def test_each_request_of_a_switched_run_gets_its_own_model():
    """The whole point: a run is not necessarily one model."""
    messages = [_req(1, 100, 10), _req(2, 200, 20), _req(3, 300, 30)]
    completions = [
        _c("GLM-5.2", 100, 10, mode="architect"),
        _c("gpt-5.6-sol", 200, 20, mode="code"),
        _c("GLM-5.2", 300, 30, mode="code"),
    ]

    attributed = attribute_requests(messages, completions)

    assert attributed["1"]["model"] == "GLM-5.2"
    assert attributed["1"]["mode"] == "architect"
    assert attributed["2"]["model"] == "gpt-5.6-sol"
    assert attributed["3"]["model"] == "GLM-5.2"


def test_an_event_with_no_stored_message_is_skipped_not_shifted():
    """Telemetry can name a request whose message was never stored.

    Positional matching would shift every attribution after the gap; the pair
    match walks past it.
    """
    messages = [_req(1, 100, 10), _req(2, 300, 30)]
    completions = [
        _c("GLM-5.2", 100, 10),
        _c("gpt-5.6-sol", 200, 20),  # no message for this one
        _c("GLM-5.2", 300, 30),
    ]

    attributed = attribute_requests(messages, completions)

    assert attributed["1"]["model"] == "GLM-5.2"
    assert attributed["2"]["model"] == "GLM-5.2", "must not inherit the skipped event"


def test_an_unmatched_request_in_a_multi_model_run_stays_blank():
    """A cancelled request emits no completion. Better blank than wrong."""
    messages = [_req(1, 100, 10), _req(2, 999, 99), _req(3, 300, 30)]
    completions = [_c("GLM-5.2", 100, 10), _c("gpt-5.6-sol", 300, 30)]

    attributed = attribute_requests(messages, completions)

    assert attributed["1"]["model"] == "GLM-5.2"
    assert "2" not in attributed
    assert attributed["3"]["model"] == "gpt-5.6-sol"


def test_a_single_model_run_attributes_even_the_unmatched_requests():
    """With one model there is nothing to get wrong — every request went to it."""
    messages = [_req(1, 100, 10), _req(2, 999, 99)]
    completions = [_c("GLM-5.2", 100, 10)]

    attributed = attribute_requests(messages, completions)

    assert attributed["1"]["model"] == "GLM-5.2"
    assert attributed["2"]["model"] == "GLM-5.2"


def test_an_in_flight_request_is_not_matched_by_its_empty_usage():
    """A (0, 0) key would latch onto the first event with an empty report."""
    messages = [_req(1, 0, 0)]
    completions = [_c("GLM-5.2", 0, 0)]

    assert attribute_requests(messages, completions) == {}


def test_non_request_messages_are_ignored():
    messages = [
        {"ts": 1, "type": "say", "say": "text", "text": "hello"},
        _req(2, 100, 10),
        {"ts": 3, "type": "say", "say": "completion_result", "text": "done"},
    ]

    attributed = attribute_requests(messages, [_c("GLM-5.2", 100, 10)])

    assert list(attributed) == ["2"]


def test_no_telemetry_means_no_attribution_at_all():
    assert attribute_requests([_req(1, 100, 10)], []) == {}


# --- rollups ----------------------------------------------------------------


def test_models_summary_counts_requests_and_collects_modes():
    completions = [
        _c("GLM-5.2", 1, 1, mode="code"),
        _c("gpt-5.6-sol", 2, 2, mode="orchestrator"),
        _c("GLM-5.2", 3, 3, mode="architect"),
        _c("GLM-5.2", 4, 4, mode="code"),
    ]

    summary = models_summary(completions)

    assert [s["name"] for s in summary] == ["GLM-5.2", "gpt-5.6-sol"], "most-used first"
    assert summary[0]["count"] == 3
    assert summary[0]["modes"] == ["code", "architect"]
    assert models_label(completions) == "GLM-5.2, gpt-5.6-sol"


def test_a_label_keeps_the_most_used_models_that_fit_its_bytes():
    """ix_tasks_user_models refuses an entry over 2704 bytes, and a task can
    run through hundreds of models of up to 256 bytes each: the label keeps
    the most-used names that fit LABEL_MAX_BYTES, whole and in order."""
    names = [f"{n:03}" + "\U0001f600" * 63 for n in range(200)]
    completions = [
        _c(name, n, n) for n, name in enumerate(names) for _ in range(200 - n)
    ]

    label = models_label(completions)

    assert len(label.encode()) <= LABEL_MAX_BYTES
    assert split_models_label(label) == names[:7]


def test_models_label_is_none_when_nothing_is_known():
    """So a refresh never overwrites a stored label with an empty one."""
    assert models_label([]) is None


def test_a_badge_names_the_main_model_and_counts_the_rest():
    """A list row has a fixed track for this; the full list is the tooltip."""
    badge = models_badge("a-model, b-model, c-model, d-model")

    assert badge["name"] == "a-model"
    assert badge["more"] == "+3", "kept apart from the name, which is what ellipsises"
    assert badge["title"] == "a-model, b-model, c-model, d-model"
    assert models_badge("only-one")["more"] == ""
    assert models_badge(None) is None
    assert models_badge("") is None


# --- storage: both arrival orders -------------------------------------------


async def test_ingest_stamps_the_task_id_and_records_the_model(db_session):
    """Telemetry arriving for an existing task fills tasks.models."""
    from src.services.telemetry_service import record_event

    await _seed_user(db_session)
    db_session.add(Task(id="task-m1", user_id="user_test", title="Run"))
    await db_session.commit()

    await record_event(
        db_session,
        user_id="user_test",
        org_id=None,
        event_type="LLM Completion",
        properties={
            "taskId": "task-m1",
            "modelId": "GLM-5.2",
            "mode": "code",
            "inputTokens": 100,
            "outputTokens": 10,
            "cost": 0.0,
        },
    )
    await db_session.commit()

    stored = (await db_session.execute(select(TelemetryEvent.task_id))).scalar_one()
    assert stored == "task-m1", "the join key must be lifted out of the blob"

    models = await db_session.scalar(select(Task.models).where(Task.id == "task-m1"))
    assert models == "GLM-5.2"


async def test_a_second_model_extends_the_stored_label(db_session):
    from src.services.telemetry_service import record_event

    await _seed_user(db_session)
    db_session.add(Task(id="task-m2", user_id="user_test", title="Run"))
    await db_session.commit()

    for model, tin in (("GLM-5.2", 1), ("GLM-5.2", 2), ("gpt-5.6-sol", 3)):
        await record_event(
            db_session,
            user_id="user_test",
            org_id=None,
            event_type="LLM Completion",
            properties={
                "taskId": "task-m2",
                "modelId": model,
                "mode": "code",
                "inputTokens": tin,
                "outputTokens": 1,
                "cost": 0.0,
            },
        )
    await db_session.commit()

    models, primary = (
        await db_session.execute(
            select(Task.models, Task.primary_model).where(Task.id == "task-m2")
        )
    ).one()
    assert models == "GLM-5.2, gpt-5.6-sol", "most-used first"
    # The task list's model group.
    assert primary == "GLM-5.2"


async def test_a_model_id_of_spaces_is_no_model(db_session):
    """A name of spaces is none (telemetry_vocab.clean_name): the task gets no
    label, and the task list's model group is "No model"."""
    from src.services.telemetry_service import record_event

    await _seed_user(db_session)
    db_session.add(Task(id="task-blank", user_id="user_test", title="Run"))
    await db_session.commit()

    await record_event(
        db_session,
        user_id="user_test",
        org_id=None,
        event_type="LLM Completion",
        properties={"taskId": "task-blank", "modelId": " ", "inputTokens": 1},
    )

    stored = await db_session.execute(
        select(Task.models, Task.primary_model).where(Task.id == "task-blank")
    )
    assert stored.one() == (None, None)


async def test_a_completion_naming_another_users_task_leaves_its_row(db_session):
    """Task ids are the client's, so an event can name a stranger's task. It
    must not rewrite that row: its updated_at orders the owner's list and
    decides which of their tasks a retention policy deletes."""
    from src.services.telemetry_service import record_event

    await _seed_user(db_session)
    await _seed_user(db_session, user_id="user_b", email="b@example.com")
    then = datetime(2026, 1, 1, 12, 0)
    db_session.add(Task(id="task-b", user_id="user_b", models="m-b", updated_at=then))
    db_session.add(_llm_event("user_b", model="m-b", task_id="task-b"))
    await db_session.commit()

    await record_event(
        db_session,
        user_id="user_test",
        org_id=None,
        event_type="LLM Completion",
        properties={"taskId": "task-b", "modelId": "evil-1", "inputTokens": 1},
    )

    stored = await db_session.execute(
        select(Task.models, Task.updated_at).where(Task.id == "task-b")
    )
    assert stored.one() == ("m-b", then)


async def test_telemetry_for_an_unknown_task_is_stored_but_stores_nothing_else(
    db_session,
):
    """A run that was never shared has no row to hang a label on."""
    from src.services.telemetry_service import record_event

    await _seed_user(db_session)
    await record_event(
        db_session,
        user_id="user_test",
        org_id=None,
        event_type="LLM Completion",
        properties={
            "taskId": "never-shared",
            "modelId": "GLM-5.2",
            "inputTokens": 1,
            "outputTokens": 1,
            "cost": 0.0,
        },
    )
    await db_session.commit()

    stored = (await db_session.execute(select(TelemetryEvent.task_id))).scalar_one()
    assert stored == "never-shared"


async def test_a_conversation_shared_after_the_fact_picks_up_its_models(db_session):
    """The other arrival order: events first, messages later.

    A task is routinely shared long after it ran, so the summary refresh has to
    fill the label too — ingest alone would leave it NULL forever.
    """
    await _seed_user(db_session)
    db_session.add(_llm_event(task_id="task-m3", model="GLM-5.2", tin=100, tout=10))
    db_session.add(Task(id="task-m3", user_id="user_test", title="Run"))
    await db_session.flush()
    await _add_message(db_session, "task-m3", _req(1, 100, 10))
    await _summarize(db_session, "task-m3")
    await db_session.commit()

    models = await db_session.scalar(select(Task.models).where(Task.id == "task-m3"))
    assert models == "GLM-5.2"


async def test_completions_for_task_reads_only_that_task_and_only_completions(
    db_session,
):
    await _seed_user(db_session)
    db_session.add(_llm_event(task_id="task-m4", model="wanted", tin=1, tout=1))
    db_session.add(_llm_event(task_id="other", model="unwanted", tin=2, tout=2))
    # Names no model, so it attributes nothing.
    db_session.add(_llm_event(task_id="task-m4", model=None, tin=3, tout=3))
    db_session.add(
        _event_row("Task Message", {"taskId": "task-m4", "modelId": "not-a-completion"})
    )
    await db_session.commit()

    found = await completions_for_task(db_session, "task-m4", "user_test")

    assert [c.model for c in found] == ["wanted"]


# --- the views --------------------------------------------------------------


async def test_task_detail_ships_the_attribution_map(
    client, db_session, session_factory
):
    async with session_factory() as s:
        await _seed_user(s)
        s.add(Task(id="task-v1", user_id="user_test", title="Run"))
        await s.flush()
        await _add_message(s, "task-v1", _req(1, 12019, 206))
        await _add_message(s, "task-v1", _req(2, 12389, 792))
        s.add(_llm_event(task_id="task-v1", model="GLM-5.2", tin=12019, tout=206))
        s.add(_llm_event(task_id="task-v1", model="gpt-5.6-sol", tin=12389, tout=792))
        await _summarize(s, "task-v1")
        await s.commit()

    _override_web_user(client.app)
    try:
        resp = client.get("/app/tasks/task-v1")
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)

    assert resp.status_code == 200
    # The map the renderer reads, keyed by message ts.
    start = resp.text.index('id="request-models"')
    island = resp.text[start : resp.text.index("</script>", start)]
    payload = json.loads(island[island.index(">") + 1 :])
    assert payload["1"]["model"] == "GLM-5.2"
    assert payload["2"]["model"] == "gpt-5.6-sol"
    # …and the header rollup naming both.
    assert "badge-model" in resp.text
    assert "gpt-5.6-sol" in resp.text


async def test_task_list_badges_the_model_without_reading_any_event(
    client, db_session, session_factory
):
    """The list renders from the stored column — that is why the column exists."""
    async with session_factory() as s:
        await _seed_user(s)
        s.add(
            Task(
                id="task-v2",
                user_id="user_test",
                title="Run",
                models="GLM-5.2, gpt-5.6-sol",
            )
        )
        await s.commit()

    _override_web_user(client.app)
    try:
        resp = client.get("/app")
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)

    assert resp.status_code == 200
    assert "badge-model" in resp.text
    assert "GLM-5.2" in resp.text and "+1" in resp.text, (
        "the row names the main model and counts the rest"
    )
    assert "GLM-5.2, gpt-5.6-sol" in resp.text, "…with the full list on hover"


async def test_a_task_with_no_telemetry_renders_without_a_badge(
    client, db_session, session_factory
):
    async with session_factory() as s:
        await _seed_user(s)
        s.add(Task(id="task-v3", user_id="user_test", title="Run"))
        await s.flush()
        await _add_message(s, "task-v3", _req(1, 100, 10))
        await _summarize(s, "task-v3")
        await s.commit()

    _override_web_user(client.app)
    try:
        detail = client.get("/app/tasks/task-v3")
        listing = client.get("/app")
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)

    assert detail.status_code == 200
    assert listing.status_code == 200
    assert "badge-model" not in detail.text
    assert "badge-model" not in listing.text
    assert 'id="request-models"' in detail.text, (
        "the island is always present, just empty"
    )


# --- calls that are not turns of the conversation ---------------------------


def _c_kind(
    model: str, tin: int, tout: int, kind: str, cost: float = 0.0
) -> Completion:
    return Completion(
        model=model,
        mode="code",
        input_tokens=tin,
        output_tokens=tout,
        kind=kind,
        cost=cost,
    )


def test_a_condense_event_is_never_matched_to_a_conversation_row():
    """The join matches on a token pair, so a side call sitting between two
    turns would otherwise be attributed to one of them — and labelled with the
    background model that condensed, which never answered anything."""
    messages = [_req(1, 100, 10), _req(2, 300, 30)]
    completions = [
        _c_kind("GLM-5.2", 100, 10, "task"),
        _c_kind("a-cheap-background-model", 300, 30, "condense"),
        _c_kind("GLM-5.2", 300, 30, "task"),
    ]

    attributed = attribute_requests(messages, completions)

    assert attributed["1"]["model"] == "GLM-5.2"
    assert attributed["2"]["model"] == "GLM-5.2", (
        "the condense event must not win the match"
    )


def test_side_calls_do_not_count_as_a_second_model_for_the_run():
    """A run condensed by a background model is still a one-model run.

    This is also what keeps the single-model fallback honest: counting the
    condensing model would make the task look ambiguous and blank out badges.
    """
    completions = [
        _c_kind("GLM-5.2", 100, 10, "task"),
        _c_kind("a-cheap-background-model", 900, 90, "condense"),
    ]

    assert [row["name"] for row in models_summary(completions)] == ["GLM-5.2"]
    assert models_label(completions) == "GLM-5.2"


def test_a_row_with_no_kind_is_a_conversation_turn():
    """Every completion recorded before the field existed is a task turn."""
    legacy = Completion(
        model="GLM-5.2", mode="code", input_tokens=100, output_tokens=10
    )

    assert legacy.kind == "task"
    assert attribute_requests([_req(1, 100, 10)], [legacy])["1"]["model"] == "GLM-5.2"


def test_side_calls_summary_groups_by_kind_and_names_it_readably():
    completions = [
        _c_kind("GLM-5.2", 100, 10, "task"),
        _c_kind("background", 40_000, 800, "condense", cost=0.2),
        _c_kind("background", 20_000, 400, "condense", cost=0.1),
        _c_kind("GLM-5.2", 3_000, 20, "memory"),
    ]

    rows = side_calls_summary(completions)

    assert [r["kind"] for r in rows] == ["condense", "memory"], "largest first"
    assert rows[0]["label"] == "Condensing"
    assert rows[0]["count"] == 2
    assert rows[0]["tokens"] == 61_200
    assert rows[0]["cost"] == pytest.approx(0.3)
    assert rows[0]["models"] == ["background"]
    assert not any(r["kind"] == "task" for r in rows), "a turn is not a side call"


def test_a_kind_nobody_taught_the_console_still_shows_up():
    """A kind added on the extension side must not vanish from the totals."""
    rows = side_calls_summary([_c_kind("m", 5, 1, "some-new-kind")])

    assert rows[0]["label"] == "some-new-kind"


async def test_task_detail_names_side_calls_apart_from_the_conversation(
    client, db_session, session_factory
):
    async with session_factory() as s:
        await _seed_user(s)
        s.add(Task(id="task-v4", user_id="user_test", title="Run"))
        await s.flush()
        await _add_message(s, "task-v4", _req(1, 100, 10))
        s.add(_llm_event(task_id="task-v4", model="GLM-5.2", tin=100, tout=10))
        s.add(
            _llm_event(
                task_id="task-v4",
                model="a-background-model",
                tin=40_000,
                tout=800,
                kind="condense",
            )
        )
        await _summarize(s, "task-v4")
        await s.commit()

    _override_web_user(client.app)
    try:
        resp = client.get("/app/tasks/task-v4")
    finally:
        client.app.dependency_overrides.pop(get_web_user_optional, None)

    assert resp.status_code == 200
    assert "Condensing" in resp.text
    assert "a-background-model" in resp.text
    # …but the conversation's own model list stays the conversation's.
    models_block = resp.text[
        resp.text.index('class="detail-models"') : resp.text.index(
            'class="detail-side-calls"'
        )
    ]
    assert "a-background-model" not in models_block


# --- fallback attribution (tasks that fail before first usage chunk) --------


def _error_report(
    report_id: str,
    task_id: str,
    model_id: str | None,
    *,
    user_id: str = "user_test",
    occurred_at: datetime,
    created_at: datetime | None = None,
) -> ErrorReport:
    return ErrorReport(
        id=report_id,
        user_id=user_id,
        task_id=task_id,
        category="api_error",
        model_id=model_id,
        summary="boom",
        signature="api_error:boom",
        occurred_at=occurred_at,
        created_at=created_at or occurred_at,
        payload="{}",
    )


async def test_refresh_falls_back_to_most_recent_non_empty_error_report(db_session):
    await _seed_user(db_session)
    db_session.add(Task(id="task-fb-err", user_id="user_test", title="Failed run"))
    db_session.add_all(
        [
            _error_report(
                "er-1",
                "task-fb-err",
                "older-model",
                occurred_at=datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc),
            ),
            _error_report(
                "er-2",
                "task-fb-err",
                "newest-model",
                occurred_at=datetime(2026, 12, 1, 11, 0, tzinfo=timezone.utc),
            ),
            # Blank/whitespace and control-only models must not shadow er-2.
            _error_report(
                "er-3",
                "task-fb-err",
                "   ",
                occurred_at=datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc),
            ),
            _error_report(
                "er-4",
                "task-fb-err",
                "\x00\x07",
                occurred_at=datetime(2026, 12, 1, 12, 5, tzinfo=timezone.utc),
            ),
        ]
    )
    await db_session.commit()

    await refresh_task_models(db_session, "task-fb-err")
    await db_session.commit()

    models, primary = (
        await db_session.execute(
            select(Task.models, Task.primary_model).where(Task.id == "task-fb-err")
        )
    ).one()
    assert models == "newest-model"
    assert primary == "newest-model"


async def test_refresh_falls_back_to_task_created_column_then_properties(db_session):
    await _seed_user(db_session)
    db_session.add_all(
        [
            Task(id="task-fb-col", user_id="user_test", title="Run col"),
            Task(id="task-fb-mid", user_id="user_test", title="Run modelId"),
            Task(id="task-fb-api", user_id="user_test", title="Run apiModelId"),
            Task(id="task-fb-bad", user_id="user_test", title="Run bad json"),
        ]
    )
    t1 = datetime(2026, 12, 2, 10, 0, tzinfo=timezone.utc)
    t2 = datetime(2026, 12, 2, 11, 0, tzinfo=timezone.utc)

    # 1) model_id column wins on Task Created.
    ev_col = _event_row(
        "Task Created",
        {"taskId": "task-fb-col", "modelId": "from-props"},
        created_at=t1,
    )
    ev_col.model_id = "from-column"
    db_session.add(ev_col)

    # 2) properties.modelId when column is NULL.
    db_session.add(
        _event_row(
            "Task Created",
            {"taskId": "task-fb-mid", "modelId": "claude-sonnet-4"},
            created_at=t1,
        )
    )

    # 3) properties.apiModelId when modelId is absent/blank.
    db_session.add(
        _event_row(
            "Task Created",
            {"taskId": "task-fb-api", "modelId": "  ", "apiModelId": "gemini-2.5-pro"},
            created_at=t1,
        )
    )

    # 4) malformed newer JSON is skipped in favor of older valid event.
    db_session.add(
        _event_row(
            "Task Created",
            {"taskId": "task-fb-bad", "apiModelId": "fallback-good"},
            created_at=t1,
        )
    )
    bad_ev = _event_row("Task Created", {"taskId": "task-fb-bad"}, created_at=t2)
    bad_ev.properties = "{not-json"
    db_session.add(bad_ev)

    await db_session.commit()

    for tid in ("task-fb-col", "task-fb-mid", "task-fb-api", "task-fb-bad"):
        await refresh_task_models(db_session, tid)
    await db_session.commit()

    rows = dict(
        (
            await db_session.execute(
                select(Task.id, Task.primary_model).where(
                    Task.id.in_(
                        ["task-fb-col", "task-fb-mid", "task-fb-api", "task-fb-bad"]
                    )
                )
            )
        ).all()
    )
    assert rows == {
        "task-fb-col": "from-column",
        "task-fb-mid": "claude-sonnet-4",
        "task-fb-api": "gemini-2.5-pro",
        "task-fb-bad": "fallback-good",
    }


async def test_error_report_fallback_takes_precedence_over_task_created(db_session):
    await _seed_user(db_session)
    db_session.add(Task(id="task-fb-prio", user_id="user_test", title="Run"))
    db_session.add(
        _event_row(
            "Task Created",
            {"taskId": "task-fb-prio", "modelId": "created-model"},
            created_at=datetime(2026, 12, 3, 12, 0, tzinfo=timezone.utc),
        )
    )
    db_session.add(
        _error_report(
            "er-prio",
            "task-fb-prio",
            "error-model",
            occurred_at=datetime(2026, 12, 3, 10, 0, tzinfo=timezone.utc),
        )
    )
    await db_session.commit()

    await refresh_task_models(db_session, "task-fb-prio")
    await db_session.commit()

    primary = await db_session.scalar(
        select(Task.primary_model).where(Task.id == "task-fb-prio")
    )
    assert primary == "error-model"


async def test_fallback_ignores_other_users_records(db_session):
    await _seed_user(db_session)
    await _seed_user(db_session, user_id="other_user", email="other@example.com")
    db_session.add(Task(id="task-fb-iso", user_id="user_test", title="Run"))
    db_session.add(
        _error_report(
            "er-other",
            "task-fb-iso",
            "evil-error-model",
            user_id="other_user",
            occurred_at=datetime(2026, 12, 4, 10, 0, tzinfo=timezone.utc),
        )
    )
    db_session.add(
        _event_row(
            "Task Created",
            {"taskId": "task-fb-iso", "modelId": "evil-created-model"},
            user_id="other_user",
            created_at=datetime(2026, 12, 4, 10, 0, tzinfo=timezone.utc),
        )
    )
    await db_session.commit()

    await refresh_task_models(db_session, "task-fb-iso")
    await db_session.commit()

    stored = (
        await db_session.execute(
            select(Task.models, Task.primary_model).where(Task.id == "task-fb-iso")
        )
    ).one()
    assert stored == (None, None)


async def test_completion_overwrites_fallback_and_refresh_preserves_existing_primary(
    db_session,
):
    from src.services.telemetry_service import record_event

    await _seed_user(db_session)
    db_session.add(Task(id="task-fb-then-ok", user_id="user_test", title="Run"))
    db_session.add(
        _error_report(
            "er-first",
            "task-fb-then-ok",
            "fallback-model",
            occurred_at=datetime(2026, 12, 5, 10, 0, tzinfo=timezone.utc),
        )
    )
    await db_session.commit()

    await refresh_task_models(db_session, "task-fb-then-ok")
    await db_session.commit()
    assert (
        await db_session.scalar(
            select(Task.primary_model).where(Task.id == "task-fb-then-ok")
        )
        == "fallback-model"
    )

    # A later Task Created or newer error report must not overwrite stored primary_model.
    db_session.add(
        _error_report(
            "er-second",
            "task-fb-then-ok",
            "later-error-model",
            occurred_at=datetime(2026, 12, 5, 11, 0, tzinfo=timezone.utc),
        )
    )
    await db_session.commit()
    await refresh_task_models(db_session, "task-fb-then-ok")
    assert (
        await db_session.scalar(
            select(Task.primary_model).where(Task.id == "task-fb-then-ok")
        )
        == "fallback-model"
    )

    # Once a real LLM Completion arrives, it replaces the fallback.
    await record_event(
        db_session,
        user_id="user_test",
        org_id=None,
        event_type="LLM Completion",
        properties={
            "taskId": "task-fb-then-ok",
            "modelId": "actual-model",
            "inputTokens": 50,
            "outputTokens": 10,
            "cost": 0.01,
        },
    )
    await db_session.commit()

    models, primary = (
        await db_session.execute(
            select(Task.models, Task.primary_model).where(Task.id == "task-fb-then-ok")
        )
    ).one()
    assert models == "actual-model"
    assert primary == "actual-model"
