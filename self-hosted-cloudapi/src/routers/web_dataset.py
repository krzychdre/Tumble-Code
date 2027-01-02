"""The dataset pages (/app/dataset/...): what is recorded, the export, the tasks, the recording switch.

- GET  /app/dataset                         Overview: counts per model and why exchanges are left out
- GET  /app/dataset/export                  Export: the export form
- GET  /app/dataset/tasks                   Tasks: the recorded tasks, paged, each downloadable in full
- GET  /app/dataset/recording               Recording: the switch, the anonymization terms, deleting recordings
- POST /app/dataset/recording               save the switch and the terms
- GET  /app/dataset/export.jsonl            the training dataset (streamed)
- GET  /app/dataset/audit                   what the same export would anonymize, and how many samples
- GET  /app/dataset/tasks/{task_id}.jsonl   one task's exchanges fully reconstructed, NOT anonymized
- POST /app/dataset/delete                  delete every recording

Owner only, like every /app page. See ai_plans/2026-10-02_llm-exchange-dataset.md.
"""

import json

import anyio
from fastapi import APIRouter, Depends, Request
from fastapi.responses import HTMLResponse, RedirectResponse, StreamingResponse

from config.settings import settings
from src.routers.web_page import (
    WebPage,
    not_found_page,
    render_page,
    require_web_page,
)
from src.services.client_kind import CLIENT_LABELS, parse_client
from src.services.dataset_export import (
    ExportOptions,
    build_anonymizer,
    export_lines,
    task_ids,
    task_samples,
)
from src.services.dataset_overview import (
    dataset_overview,
    delete_recordings,
    recorded_tasks,
    recording_count,
)
from src.services.exchange_ingest import read_dataset_settings, save_dataset_settings
from src.services.exchange_quality import DROP_DEFAULT, DROP_STRICT, ISSUE_LABELS
from src.services.exchange_reconstruction import load_task, load_tasks
from src.services.metrics_service import PERIOD_LABELS, PERIODS, period_start
from src.services.problems.base import chunks
from src.utils.clientzone import as_utc, today
from src.utils.content_disposition import attachment

router = APIRouter(tags=["web"])

DEFAULT_DATASET_PERIOD = "all"
# The audit stops after this many samples or tasks, whichever comes first: it
# is a check, not the export, and a task that yields no clean sample still
# costs its whole reconstruction.
AUDIT_SAMPLE_LIMIT = 2000
AUDIT_TASK_LIMIT = 500
AUDIT_BATCH_SIZE = 50


def _view(period: str, client: str) -> dict:
    """The period and client a dataset tab shows, and its selectors."""
    period = period if period in PERIODS else DEFAULT_DATASET_PERIOD
    picked = parse_client(client)
    return {
        "period": period,
        "client": picked,
        "periods": [
            {"key": key, "label": label, "active": key == period}
            for key, label in PERIOD_LABELS.items()
        ],
        "clients": [
            {"key": key, "label": label, "active": key == picked}
            for key, label in [(None, "All clients"), *CLIENT_LABELS.items()]
        ],
    }


@router.get("/app/dataset", response_class=HTMLResponse)
async def dataset_page(
    request: Request,
    period: str = DEFAULT_DATASET_PERIOD,
    # "vscode" or "cli": what that client recorded; absent (or unknown) means both.
    client: str = "",
    web: WebPage = Depends(require_web_page),
):
    """Overview: how much is recorded, per model, and why exchanges are left out."""
    view = _view(period, client)
    settings_row = await read_dataset_settings(web["db"], web["user"]["user_id"])
    return render_page(
        request,
        web,
        "dataset.html",
        "dataset",
        view=view,
        overview=await dataset_overview(
            web["db"],
            web["user"]["user_id"],
            view["period"],
            view["client"],
            zone=web["zone"],
        ),
        recording=bool(settings_row and settings_row.recording_enabled),
        drop_default=sorted(ISSUE_LABELS[i] for i in DROP_DEFAULT),
        drop_strict_extra=sorted(ISSUE_LABELS[i] for i in DROP_STRICT - DROP_DEFAULT),
    )


@router.get("/app/dataset/export", response_class=HTMLResponse)
async def dataset_export_page(
    request: Request,
    period: str = DEFAULT_DATASET_PERIOD,
    client: str = "",
    web: WebPage = Depends(require_web_page),
):
    """Export: the form behind export.jsonl and the audit, with the models and
    projects of the period to pick from."""
    view = _view(period, client)
    return render_page(
        request,
        web,
        "dataset_export.html",
        "dataset",
        view=view,
        overview=await dataset_overview(
            web["db"],
            web["user"]["user_id"],
            view["period"],
            view["client"],
            zone=web["zone"],
        ),
    )


@router.get("/app/dataset/tasks", response_class=HTMLResponse)
async def dataset_tasks_page(
    request: Request,
    period: str = DEFAULT_DATASET_PERIOD,
    client: str = "",
    page: int = 1,
    web: WebPage = Depends(require_web_page),
):
    """Tasks: every recorded task, latest first, each downloadable in full."""
    view = _view(period, client)
    return render_page(
        request,
        web,
        "dataset_tasks.html",
        "dataset",
        view=view,
        tasks=await recorded_tasks(
            web["db"],
            web["user"]["user_id"],
            view["period"],
            view["client"],
            page,
            zone=web["zone"],
        ),
    )


@router.get("/app/dataset/recording", response_class=HTMLResponse)
async def dataset_recording_page(
    request: Request,
    deleted: str = "",
    web: WebPage = Depends(require_web_page),
):
    """Recording: the switch, the anonymization terms and deleting recordings."""
    settings_row = await read_dataset_settings(web["db"], web["user"]["user_id"])
    return render_page(
        request,
        web,
        "dataset_recording.html",
        "dataset",
        recording=bool(settings_row and settings_row.recording_enabled),
        terms=(settings_row.anonymize_terms or "") if settings_row else "",
        telemetry_enabled=settings.telemetry_enabled,
        recorded=await recording_count(web["db"], web["user"]["user_id"]),
        deleted=deleted,
    )


@router.post("/app/dataset/recording")
async def save_dataset_settings_endpoint(
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """Save the recording switch and the term list. Recording starts within 5 minutes."""
    form = await request.form()
    lines = [line.strip() for line in str(form.get("terms") or "").splitlines()]
    terms = "\n".join(line for line in lines if line)[:20_000] or None
    await save_dataset_settings(
        web["db"],
        web["user"]["user_id"],
        recording=form.get("recording") == "1",
        terms=terms,
    )
    await web["db"].commit()
    return RedirectResponse(url="/app/dataset/recording", status_code=303)


@router.get("/app/dataset/export.jsonl")
async def dataset_export(
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """The dataset as JSONL, streamed task by task."""
    options = ExportOptions.from_query(request.query_params)
    options.zone = web["zone"]
    stamp = today(web["zone"]).isoformat()
    name = f"tumble-dataset-{options.format}-{options.period}-{stamp}.jsonl"
    return StreamingResponse(
        export_lines(web["db"], web["user"]["user_id"], options),
        media_type="application/x-ndjson; charset=utf-8",
        headers={"Content-Disposition": attachment(name)},
    )


@router.get("/app/dataset/audit", response_class=HTMLResponse)
async def dataset_audit(
    request: Request,
    web: WebPage = Depends(require_web_page),
):
    """Runs the export with the same options without writing it, and lists every replacement."""
    db = web["db"]
    user_id = web["user"]["user_id"]
    options = ExportOptions.from_query(request.query_params)
    options.zone = web["zone"]
    anonymizer = await build_anonymizer(db, user_id)
    since = period_start(options.period, zone=options.zone)
    samples = 0
    tasks = 0
    ids = await task_ids(db, user_id, options)
    truncated = len(ids) > AUDIT_TASK_LIMIT
    selected_ids = ids[:AUDIT_TASK_LIMIT]
    for batch in chunks(selected_ids, AUDIT_BATCH_SIZE):
        loaded = await load_tasks(db, user_id, batch)
        for task_id in batch:
            exchanges = loaded.get(task_id, [])
            found = await anyio.to_thread.run_sync(
                task_samples, exchanges, options, anonymizer, since
            )
            tasks += 1
            samples += len(found)
            if samples >= AUDIT_SAMPLE_LIMIT:
                truncated = True
                break
        if samples >= AUDIT_SAMPLE_LIMIT:
            break
    rows = anonymizer.report()
    by_category: dict[str, int] = {}
    for row in rows:
        by_category[row["category"]] = (
            by_category.get(row["category"], 0) + row["count"]
        )
    return render_page(
        request,
        web,
        "dataset_audit.html",
        "dataset",
        view=_view(options.period, options.client or ""),
        audit_period=options.period,
        audit_client=options.client or "",
        rows=rows,
        by_category=sorted(by_category.items(), key=lambda item: -item[1]),
        samples=samples,
        tasks=tasks,
        truncated=truncated,
        limit=AUDIT_SAMPLE_LIMIT,
        task_limit=AUDIT_TASK_LIMIT,
        export_query=request.url.query,
    )


def _report_line(exchange) -> str:
    """One exchange of the reconstruction report: everything, as recorded."""
    return json.dumps(
        {
            "id": exchange.id,
            "baseId": exchange.base_id,
            "sequence": exchange.sequence,
            # Machine data: UTC, always with its offset (SQLite hands it back naive).
            "occurredAt": as_utc(exchange.occurred_at).isoformat()
            if exchange.occurred_at
            else None,
            "modelId": exchange.model_id,
            "provider": exchange.provider,
            "mode": exchange.mode,
            "workspacePath": exchange.workspace_path,
            "retryAttempt": exchange.retry_attempt,
            "status": exchange.status,
            "complete": exchange.complete,
            "issues": exchange.issues,
            "request": {
                "system": exchange.system,
                "tools": exchange.tools,
                "messages": exchange.messages,
                "params": exchange.params,
            },
            "wire": (
                {
                    **exchange.wire,
                    "verified": exchange.wire_verified,
                    "body": exchange.wire_body,
                }
                if exchange.wire
                else None
            ),
            "response": exchange.response,
            "error": exchange.error,
            "outcome": exchange.outcome,
        },
        ensure_ascii=False,
        default=str,
    )


@router.get("/app/dataset/tasks/{task_id}.jsonl")
async def dataset_task_report(
    request: Request,
    task_id: str,
    web: WebPage = Depends(require_web_page),
):
    """Every exchange of one task, rebuilt in full (the exact requests). Owner only."""
    exchanges = await load_task(
        web["db"], web["user"]["user_id"], task_id, verify_wire=True
    )
    if not exchanges:
        return not_found_page(
            request,
            web["user"],
            "No recording",
            "No recorded exchanges for this task, or it is not yours.",
            back_href="/app/dataset/tasks",
            back_label="Back to the recorded tasks",
        )

    async def _stream_report():
        for exchange in exchanges:
            yield await anyio.to_thread.run_sync(_report_line, exchange) + "\n"

    return StreamingResponse(
        _stream_report(),
        media_type="application/x-ndjson; charset=utf-8",
        headers={
            "Content-Disposition": attachment(f"tumble-exchanges-{task_id[:40]}.jsonl")
        },
    )


@router.post("/app/dataset/delete")
async def dataset_delete_all(
    web: WebPage = Depends(require_web_page),
):
    """Delete every recorded exchange and blob of the user. The switch stays as it is."""
    removed = await delete_recordings(web["db"], web["user"]["user_id"])
    await web["db"].commit()
    return RedirectResponse(
        url=f"/app/dataset/recording?deleted={removed}", status_code=303
    )
