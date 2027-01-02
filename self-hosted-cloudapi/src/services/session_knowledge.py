"""Validation and serialization helpers for session knowledge metadata.

Owns the single source of truth for tag/note/git-context limits and safe
parsing so the routers, recall card builder, task list filter, and exporters
all agree.
"""

from __future__ import annotations

import json
import re
from typing import Iterable, Optional

MAX_TAGS = 20
MAX_TAG_LEN = 40
MAX_NOTE_LEN = 4000
MAX_GIT_BRANCH_LEN = 255
MAX_GIT_COMMIT_LEN = 64

# Lowercase alphanumeric start, then lowercase letters, digits, dots,
# underscores, slashes, or hyphens. Rejects quotes, angle brackets, commas,
# whitespace, backslashes, and control chars (safe in HTML, JSON LIKE, and YAML).
_TAG_RE = re.compile(r"^[a-z0-9][a-z0-9._/-]*$")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_GIT_COMMIT_RE = re.compile(r"^[0-9a-f]{7,64}$")


def normalize_tag(raw: str) -> str:
    """Normalize a single tag string or raise ``ValueError`` if invalid."""
    if not isinstance(raw, str):
        raise ValueError("Tag must be a string")
    tag = raw.strip().lower()
    if not tag:
        raise ValueError("Tag must not be empty")
    if len(tag) > MAX_TAG_LEN:
        raise ValueError(f"Tag exceeds maximum length of {MAX_TAG_LEN} characters")
    if not _TAG_RE.match(tag):
        raise ValueError(
            "Tag may only contain lowercase letters, digits, '.', '_', '/', and '-'"
        )
    return tag


def normalize_tags(raw_tags: Iterable[str]) -> list[str]:
    """Normalize, deduplicate, and bound a list of tags."""
    if isinstance(raw_tags, (str, bytes)):
        raise ValueError("Tags must be a list of strings")
    result: list[str] = []
    seen: set[str] = set()
    for item in raw_tags:
        tag = normalize_tag(item)
        if tag in seen:
            continue
        seen.add(tag)
        result.append(tag)
        if len(result) > MAX_TAGS:
            raise ValueError(f"At most {MAX_TAGS} tags are allowed")
    return result


def parse_tags_input(raw: str) -> list[str]:
    """Parse a comma- or newline-separated tag input string from an HTML form."""
    if not raw:
        return []
    parts = [part for part in re.split(r"[,\n]+", raw) if part.strip()]
    return normalize_tags(parts)


def parse_tags(raw: Optional[str]) -> list[str]:
    """Safely decode the JSON array stored in ``Task.tags``."""
    if not raw or not isinstance(raw, str):
        return []
    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return []
    if not isinstance(parsed, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in parsed:
        if not isinstance(item, str):
            continue
        cleaned = item.strip().lower()
        if not cleaned or cleaned in seen:
            continue
        seen.add(cleaned)
        out.append(cleaned[:MAX_TAG_LEN])
        if len(out) >= MAX_TAGS:
            break
    return out


def dump_tags(tags: list[str]) -> str:
    """Serialize normalized tags as compact JSON for ``Task.tags``."""
    return json.dumps(tags, ensure_ascii=False, separators=(",", ":"))


def normalize_note(raw: Optional[str]) -> Optional[str]:
    """Validate and normalize a session note; empty returns ``None``."""
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ValueError("Note must be a string")
    cleaned = raw.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    if len(cleaned) > MAX_NOTE_LEN:
        raise ValueError(f"Note exceeds maximum length of {MAX_NOTE_LEN} characters")
    stripped = cleaned.strip()
    return stripped if stripped else None


def sanitize_git_branch(raw: object) -> Optional[str]:
    """Return a clean git branch name (<= 255 chars), or ``None`` if invalid/empty."""
    if not isinstance(raw, str):
        return None
    cleaned = _CONTROL_RE.sub("", raw).strip()
    if not cleaned or len(cleaned) > MAX_GIT_BRANCH_LEN:
        return None
    return cleaned


def sanitize_git_commit(raw: object) -> Optional[str]:
    """Return a lowercase hex git commit SHA (7..64 chars), or ``None`` if invalid."""
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip().lower()
    if not cleaned or len(cleaned) > MAX_GIT_COMMIT_LEN:
        return None
    if not _GIT_COMMIT_RE.match(cleaned):
        return None
    return cleaned


def sanitize_tag_filter(raw: Optional[str]) -> str:
    """Normalize a ``?tag=`` query parameter; invalid values become ``""``."""
    if not raw or not isinstance(raw, str):
        return ""
    try:
        return normalize_tag(raw)
    except ValueError:
        return ""
