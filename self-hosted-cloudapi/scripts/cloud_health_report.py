#!/usr/bin/env python3
"""Read-only health report for a Tumble Code Cloud API database.

Generates a Markdown summary over a rolling UTC window (default: 30 days) with:
  1. Per-model task stats (tasks, completed, pct_done, errors, retries,
     interventions, condenses, total_cost).
  2. Top 20 error_reports (window count, last 7 days count, last_seen).
  3. llm_exchanges.issues breakdown (non-empty, non-"[]").
  4. Top "Code Index Error" and "Exception" telemetry events.
  5. Tasks with empty or NULL primary_model.

Usage:
    # Using DATABASE_URL from the environment (last 30 days)
    DATABASE_URL=postgresql://user:pass@host:5432/dbname \\
        uv run python scripts/cloud_health_report.py

    # Explicit window and database URL, saved to a file
    uv run python scripts/cloud_health_report.py \\
        --days 7 \\
        --database-url postgresql://user:pass@host:5432/dbname \\
        > health-report.md

    # SQLite database
    uv run python scripts/cloud_health_report.py \\
        --days 30 \\
        --database-url sqlite:///path/to/cloudapi.db

All queries are parameterized and read-only. On Postgres the session starts a
READ ONLY transaction. No application settings besides the database URL are
required.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone
from typing import Any, Sequence

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, create_async_engine

# Safety cap for telemetry event rows fetched for client-side JSON grouping.
_TELEMETRY_ROW_LIMIT = 50_000
_TOP_LIMIT = 20
_TEXT_MAX = 100


def normalize_async_url(url: str) -> str:
    """Ensure ``url`` uses an async SQLAlchemy driver supported by this project."""
    if url.startswith("postgres://"):
        return "postgresql+asyncpg://" + url[len("postgres://") :]
    if url.startswith("postgresql://"):
        return "postgresql+asyncpg://" + url[len("postgresql://") :]
    if url.startswith("sqlite://") and not url.startswith("sqlite+aiosqlite://"):
        return "sqlite+aiosqlite://" + url[len("sqlite://") :]
    return url


def _cell(value: Any, max_len: int = _TEXT_MAX) -> str:
    """Format a value safely for a Markdown table cell."""
    if value is None:
        return ""
    cleaned = " ".join(str(value).replace("\r", " ").replace("\n", " ").split())
    cleaned = cleaned.replace("|", "\\|")
    if len(cleaned) > max_len:
        cleaned = cleaned[: max_len - 1].rstrip() + "…"
    return cleaned


def _fmt_ts(value: Any) -> str:
    """Format a datetime or timestamp string in UTC."""
    if value is None:
        return "-"
    if isinstance(value, datetime):
        dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    text_val = str(value).strip()
    if not text_val:
        return "-"
    try:
        dt = datetime.fromisoformat(text_val.replace("Z", "+00:00"))
        dt = dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    except ValueError:
        return _cell(text_val, 32)


def _parse_ts(value: Any) -> datetime | None:
    """Parse a datetime or ISO string to tz-aware UTC datetime."""
    if isinstance(value, datetime):
        return (
            value.astimezone(timezone.utc)
            if value.tzinfo
            else value.replace(tzinfo=timezone.utc)
        )
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
        return (
            dt.astimezone(timezone.utc)
            if dt.tzinfo
            else dt.replace(tzinfo=timezone.utc)
        )
    except ValueError:
        return None


def _parse_issues(raw: str) -> list[str]:
    """Parse ``llm_exchanges.issues`` (comma-separated or JSON array string)."""
    stripped = raw.strip()
    if not stripped or stripped == "[]":
        return []
    if stripped.startswith("["):
        try:
            parsed = json.loads(stripped)
            if isinstance(parsed, list):
                return [
                    str(item).strip()
                    for item in parsed
                    if item is not None and str(item).strip()
                ]
        except (json.JSONDecodeError, TypeError):
            pass
    return [part.strip() for part in stripped.split(",") if part.strip()]


def _extract_event_headline(properties: Any) -> str:
    """Pull a concise error headline out of a telemetry event's JSON properties."""
    if not properties:
        return "(no properties)"
    try:
        props = (
            properties if isinstance(properties, dict) else json.loads(str(properties))
        )
    except (json.JSONDecodeError, TypeError):
        return _cell(properties, _TEXT_MAX)
    if not isinstance(props, dict):
        return "(invalid properties)"
    name = str(props.get("name") or props.get("errorName") or "").strip()
    message = str(
        props.get("message")
        or props.get("errorMessage")
        or props.get("error")
        or props.get("reason")
        or ""
    ).strip()
    first_line = message.splitlines()[0].strip() if message else ""
    if name and first_line:
        return f"{name}: {first_line}"
    if first_line:
        return first_line
    if name:
        return name
    context = str(props.get("context") or props.get("source") or "").strip()
    return context or "(no message)"


def _extract_event_model(model_col: Any, properties: Any) -> str:
    """Read model id from column or fallback to JSON properties."""
    if isinstance(model_col, str) and model_col.strip():
        return model_col.strip()
    if not properties:
        return "(none)"
    try:
        props = (
            properties if isinstance(properties, dict) else json.loads(str(properties))
        )
    except (json.JSONDecodeError, TypeError):
        return "(none)"
    if isinstance(props, dict):
        for key in ("modelId", "apiModelId", "model"):
            val = props.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return "(none)"


def _md_table(headers: Sequence[str], rows: Sequence[Sequence[Any]]) -> str:
    """Render a compact GitHub-flavored Markdown table."""
    lines = [
        "| " + " | ".join(headers) + " |",
        "| " + " | ".join("---" for _ in headers) + " |",
    ]
    for row in rows:
        lines.append("| " + " | ".join(str(cell) for cell in row) + " |")
    return "\n".join(lines)


def _param_ts(conn: AsyncConnection, dt: datetime) -> Any:
    """Adapt timestamp parameter for the active dialect."""
    # SQLite stores SQLAlchemy DateTime columns as naive ISO strings; Postgres
    # accepts tz-aware datetime objects directly via asyncpg.
    if conn.dialect.name == "sqlite":
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")
    return dt.astimezone(timezone.utc)


async def fetch_per_model_stats(conn: AsyncConnection, since: datetime) -> list[dict]:
    query = text(
        """
        SELECT
            COALESCE(NULLIF(TRIM(primary_model), ''), '(none)') AS model,
            COUNT(*) AS tasks,
            SUM(CASE WHEN q_completed THEN 1 ELSE 0 END) AS completed,
            SUM(COALESCE(q_errors, 0)) AS errors,
            SUM(COALESCE(q_retries, 0)) AS retries,
            SUM(COALESCE(q_interventions, 0)) AS interventions,
            SUM(COALESCE(q_condense, 0)) AS condenses,
            SUM(COALESCE(cost, 0.0)) AS total_cost
        FROM tasks
        WHERE updated_at >= :since
        GROUP BY COALESCE(NULLIF(TRIM(primary_model), ''), '(none)')
        ORDER BY tasks DESC, model ASC
        """
    )
    rows = (await conn.execute(query, {"since": _param_ts(conn, since)})).mappings()
    result = []
    for row in rows:
        tasks = int(row["tasks"] or 0)
        completed = int(row["completed"] or 0)
        pct_done = (100.0 * completed / tasks) if tasks else 0.0
        result.append(
            {
                "model": row["model"],
                "tasks": tasks,
                "completed": completed,
                "pct_done": pct_done,
                "errors": int(row["errors"] or 0),
                "retries": int(row["retries"] or 0),
                "interventions": int(row["interventions"] or 0),
                "condenses": int(row["condenses"] or 0),
                "total_cost": float(row["total_cost"] or 0.0),
            }
        )
    return result


async def fetch_top_error_reports(
    conn: AsyncConnection, since: datetime, since_7d: datetime
) -> list[dict]:
    outer_since = min(since, since_7d)
    query = text(
        """
        SELECT
            signature,
            category,
            COALESCE(NULLIF(TRIM(model_id), ''), '(none)') AS model,
            SUM(CASE WHEN created_at >= :since THEN 1 ELSE 0 END) AS count_window,
            SUM(CASE WHEN created_at >= :since_7d THEN 1 ELSE 0 END) AS count_7d,
            MAX(created_at) AS last_seen,
            MIN(summary) AS sample_summary
        FROM error_reports
        WHERE created_at >= :outer_since
        GROUP BY signature, category, COALESCE(NULLIF(TRIM(model_id), ''), '(none)')
        HAVING SUM(CASE WHEN created_at >= :since THEN 1 ELSE 0 END) > 0
        ORDER BY count_window DESC, last_seen DESC
        LIMIT :top_limit
        """
    )
    rows = (
        await conn.execute(
            query,
            {
                "since": _param_ts(conn, since),
                "since_7d": _param_ts(conn, since_7d),
                "outer_since": _param_ts(conn, outer_since),
                "top_limit": _TOP_LIMIT,
            },
        )
    ).mappings()
    return [dict(row) for row in rows]


async def fetch_exchange_issues(
    conn: AsyncConnection, since: datetime
) -> tuple[list[tuple[str, int]], list[tuple[str, int]], int]:
    query = text(
        """
        SELECT issues, COUNT(*) AS cnt
        FROM llm_exchanges
        WHERE created_at >= :since
          AND issues IS NOT NULL
          AND TRIM(issues) != ''
          AND TRIM(issues) != '[]'
        GROUP BY issues
        ORDER BY cnt DESC, issues ASC
        """
    )
    rows = (await conn.execute(query, {"since": _param_ts(conn, since)})).mappings()
    by_tag: Counter[str] = Counter()
    combos: list[tuple[str, int]] = []
    affected_exchanges = 0
    for row in rows:
        raw = str(row["issues"])
        cnt = int(row["cnt"] or 0)
        tags = _parse_issues(raw)
        if not tags:
            continue
        affected_exchanges += cnt
        combos.append((", ".join(tags), cnt))
        for tag in set(tags):
            by_tag[tag] += cnt
    return by_tag.most_common(), combos[:_TOP_LIMIT], affected_exchanges


async def fetch_telemetry_errors(
    conn: AsyncConnection, since: datetime
) -> tuple[list[dict], bool]:
    query = text(
        """
        SELECT event_type, model_id, properties, created_at
        FROM telemetry_events
        WHERE created_at >= :since
          AND event_type IN ('Code Index Error', 'Exception')
        ORDER BY created_at DESC
        LIMIT :row_limit
        """
    )
    rows = (
        (
            await conn.execute(
                query,
                {
                    "since": _param_ts(conn, since),
                    "row_limit": _TELEMETRY_ROW_LIMIT + 1,
                },
            )
        )
        .mappings()
        .all()
    )
    truncated = len(rows) > _TELEMETRY_ROW_LIMIT
    if truncated:
        rows = rows[:_TELEMETRY_ROW_LIMIT]

    grouped: dict[tuple[str, str, str], dict[str, Any]] = {}
    for row in rows:
        event_type = str(row["event_type"])
        model = _extract_event_model(row["model_id"], row["properties"])
        headline = _extract_event_headline(row["properties"])
        key = (event_type, model, headline)
        seen = _parse_ts(row["created_at"])
        entry = grouped.get(key)
        if entry is None:
            grouped[key] = {
                "event_type": event_type,
                "model": model,
                "headline": headline,
                "count": 1,
                "last_seen": seen or row["created_at"],
            }
        else:
            entry["count"] += 1
            existing_seen = _parse_ts(entry["last_seen"])
            if seen and (existing_seen is None or seen > existing_seen):
                entry["last_seen"] = seen

    ranked = sorted(
        grouped.values(),
        key=lambda item: (
            -item["count"],
            -(
                _parse_ts(item["last_seen"]).timestamp()
                if _parse_ts(item["last_seen"])
                else 0.0
            ),
        ),
    )
    return ranked[:_TOP_LIMIT], truncated


async def fetch_missing_primary_model_tasks(
    conn: AsyncConnection, since: datetime
) -> tuple[dict[str, int], list[dict]]:
    totals_query = text(
        """
        SELECT
            COUNT(*) AS missing_count,
            SUM(CASE WHEN COALESCE(q_requests, 0) = 0 THEN 1 ELSE 0 END) AS zero_requests,
            SUM(CASE WHEN COALESCE(q_errors, 0) > 0 THEN 1 ELSE 0 END) AS with_errors
        FROM tasks
        WHERE updated_at >= :since
          AND (primary_model IS NULL OR TRIM(primary_model) = '')
        """
    )
    totals_row = (
        (await conn.execute(totals_query, {"since": _param_ts(conn, since)}))
        .mappings()
        .one()
    )
    totals = {
        "missing_count": int(totals_row["missing_count"] or 0),
        "zero_requests": int(totals_row["zero_requests"] or 0),
        "with_errors": int(totals_row["with_errors"] or 0),
    }

    sample_query = text(
        """
        SELECT id, title, client_kind, q_requests, q_errors, q_completed, cost, updated_at
        FROM tasks
        WHERE updated_at >= :since
          AND (primary_model IS NULL OR TRIM(primary_model) = '')
        ORDER BY updated_at DESC
        LIMIT :top_limit
        """
    )
    sample_rows = (
        await conn.execute(
            sample_query,
            {"since": _param_ts(conn, since), "top_limit": _TOP_LIMIT},
        )
    ).mappings()
    return totals, [dict(row) for row in sample_rows]


def render_report(
    *,
    days: int,
    generated_at: datetime,
    since: datetime,
    model_stats: list[dict],
    error_reports: list[dict],
    issue_tags: list[tuple[str, int]],
    issue_combos: list[tuple[str, int]],
    affected_exchanges: int,
    telemetry_errors: list[dict],
    telemetry_truncated: bool,
    missing_totals: dict[str, int],
    missing_samples: list[dict],
) -> str:
    sections: list[str] = [
        "# Tumble Code Cloud Health Report",
        "",
        f"- **Generated:** {_fmt_ts(generated_at)}",
        f"- **Window:** last {days} days (since {_fmt_ts(since)})",
        "",
        "## 1. Per-Model Task Stats",
        "",
    ]

    if model_stats:
        rows = [
            [
                f"`{_cell(r['model'])}`",
                r["tasks"],
                r["completed"],
                f"{r['pct_done']:.1f}%",
                r["errors"],
                r["retries"],
                r["interventions"],
                r["condenses"],
                f"${r['total_cost']:.4f}",
            ]
            for r in model_stats
        ]
        sections.append(
            _md_table(
                [
                    "model",
                    "tasks",
                    "completed",
                    "pct_done",
                    "errors",
                    "retries",
                    "interventions",
                    "condenses",
                    "total_cost",
                ],
                rows,
            )
        )
    else:
        sections.append("_No tasks found in this window._")

    sections.extend(["", "## 2. Top 20 Error Reports", ""])
    if error_reports:
        rows = [
            [
                r["count_window"],
                r["count_7d"],
                _fmt_ts(r["last_seen"]),
                _cell(r["category"], 40),
                f"`{_cell(r['model'], 50)}`",
                _cell(r["signature"], 80),
                _cell(r["sample_summary"], 80),
            ]
            for r in error_reports
        ]
        sections.append(
            _md_table(
                [
                    f"count_{days}d",
                    "count_7d",
                    "last_seen",
                    "category",
                    "model",
                    "signature",
                    "sample_summary",
                ],
                rows,
            )
        )
    else:
        sections.append("_No error reports found in this window._")

    sections.extend(["", "## 3. LLM Exchange Issues Breakdown", ""])
    if issue_tags:
        sections.append(f"Exchanges with non-empty `issues`: **{affected_exchanges}**")
        sections.append("")
        sections.append("### By Issue")
        sections.append("")
        sections.append(
            _md_table(
                ["issue", "exchanges"], [[f"`{_cell(k)}`", v] for k, v in issue_tags]
            )
        )
        if issue_combos:
            sections.extend(["", "### Top Issue Combinations", ""])
            sections.append(
                _md_table(
                    ["issues", "exchanges"],
                    [[f"`{_cell(k)}`", v] for k, v in issue_combos],
                )
            )
    else:
        sections.append("_No LLM exchanges with issues found in this window._")

    sections.extend(["", "## 4. Top Code Index Error & Exception Telemetry Events", ""])
    if telemetry_errors:
        rows = [
            [
                r["count"],
                _fmt_ts(r["last_seen"]),
                _cell(r["event_type"], 30),
                f"`{_cell(r['model'], 50)}`",
                _cell(r["headline"], 90),
            ]
            for r in telemetry_errors
        ]
        sections.append(
            _md_table(["count", "last_seen", "event_type", "model", "message"], rows)
        )
        if telemetry_truncated:
            sections.append("")
            sections.append(
                f"_Note: grouped from the most recent {_TELEMETRY_ROW_LIMIT:,} matching events._"
            )
    else:
        sections.append(
            "_No Code Index Error or Exception events found in this window._"
        )

    sections.extend(["", "## 5. Tasks With Empty / NULL `primary_model`", ""])
    sections.append(
        f"- **Total missing:** {missing_totals['missing_count']} "
        f"(zero requests: {missing_totals['zero_requests']}, "
        f"with errors: {missing_totals['with_errors']})"
    )
    if missing_samples:
        sections.append("")
        rows = [
            [
                f"`{_cell(r['id'], 40)}`",
                _fmt_ts(r["updated_at"]),
                _cell(r["client_kind"], 16),
                int(r["q_requests"] or 0),
                int(r["q_errors"] or 0),
                "yes" if r["q_completed"] else "no",
                f"${float(r['cost'] or 0.0):.4f}",
                _cell(r["title"] or "(untitled)", 60),
            ]
            for r in missing_samples
        ]
        sections.append(
            _md_table(
                [
                    "task_id",
                    "updated_at",
                    "client",
                    "requests",
                    "errors",
                    "completed",
                    "cost",
                    "title",
                ],
                rows,
            )
        )
    else:
        sections.append("")
        sections.append("_All tasks in this window have `primary_model` populated._")

    return "\n".join(sections) + "\n"


async def generate_report(database_url: str, days: int) -> str:
    now = datetime.now(timezone.utc)
    since = now - timedelta(days=days)
    since_7d = now - timedelta(days=7)

    engine = create_async_engine(normalize_async_url(database_url), echo=False)
    try:
        async with engine.connect() as conn:
            if conn.dialect.name == "postgresql":
                await conn.execute(text("SET TRANSACTION READ ONLY"))
            model_stats = await fetch_per_model_stats(conn, since)
            error_reports = await fetch_top_error_reports(conn, since, since_7d)
            issue_tags, issue_combos, affected_exchanges = await fetch_exchange_issues(
                conn, since
            )
            telemetry_errors, telemetry_truncated = await fetch_telemetry_errors(
                conn, since
            )
            missing_totals, missing_samples = await fetch_missing_primary_model_tasks(
                conn, since
            )
    finally:
        await engine.dispose()

    return render_report(
        days=days,
        generated_at=now,
        since=since,
        model_stats=model_stats,
        error_reports=error_reports,
        issue_tags=issue_tags,
        issue_combos=issue_combos,
        affected_exchanges=affected_exchanges,
        telemetry_errors=telemetry_errors,
        telemetry_truncated=telemetry_truncated,
        missing_totals=missing_totals,
        missing_samples=missing_samples,
    )


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Output a read-only Markdown health report for Tumble Code Cloud API."
    )
    parser.add_argument(
        "--days",
        type=int,
        default=30,
        help="Rolling lookback window in days (default: 30).",
    )
    parser.add_argument(
        "--database-url",
        default=os.environ.get("DATABASE_URL"),
        help="Database connection URL (defaults to DATABASE_URL env var).",
    )
    args = parser.parse_args(argv)
    if args.days < 1:
        parser.error("--days must be at least 1")
    if not args.database_url:
        parser.error("--database-url is required when DATABASE_URL is not set")
    return args


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        report = asyncio.run(generate_report(args.database_url, args.days))
    except Exception as exc:  # pragma: no cover - CLI error boundary
        print(f"error: failed to generate health report: {exc}", file=sys.stderr)
        return 1
    sys.stdout.write(report)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
