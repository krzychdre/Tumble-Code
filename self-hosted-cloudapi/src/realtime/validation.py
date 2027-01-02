"""Strict payload validation for remote-control v2 (start_task & bridge commands).

Shared by ``src/realtime/sio.py`` and ``src/routers/web_projects.py`` so web
form submissions and Socket.IO commands enforce identical allow-lists, size
caps, MIME checks, and magic-byte verification.
"""

from __future__ import annotations

import base64
import binascii
import re
from typing import Any, Optional

from src.services.client_kind import CLIENT_CLI, CLIENT_VSCODE

MODE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
PROFILE_NAME_MAX_LEN = 128
TARGET_WINDOW_MAX_LEN = 64

MAX_SESSION_PROMPT_CHARS = 200_000

ALLOWED_TARGET_CLIENTS = frozenset({CLIENT_VSCODE, CLIENT_CLI})
ALLOWED_IMAGE_MIME_TYPES = frozenset(
    {"image/png", "image/jpeg", "image/webp", "image/gif"}
)
START_IMAGES_MAX = 4
START_IMAGE_MAX_B64_BYTES = 2 * 1024 * 1024
START_IMAGES_TOTAL_MAX_B64_BYTES = 6 * 1024 * 1024
# Raw decoded bytes that fit in 2 MB base64 (4 * ceil(n / 3) <= 2 MiB).
START_IMAGE_MAX_RAW_BYTES = (START_IMAGE_MAX_B64_BYTES // 4) * 3

_DATA_URL_RE = re.compile(
    r"^data:(image/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$"
)

ALLOWED_COMMAND_TYPES = frozenset(
    {
        "message",
        "approve_ask",
        "deny_ask",
        "stop_task",
        "set_auto_approval",
        "resume_task",
        "start_task",
    }
)


def _matches_magic_bytes(mime: str, raw: bytes) -> bool:
    if mime == "image/png":
        return raw.startswith(b"\x89PNG\r\n\x1a\n")
    if mime == "image/jpeg":
        return raw.startswith(b"\xff\xd8\xff")
    if mime == "image/gif":
        return raw.startswith(b"GIF87a") or raw.startswith(b"GIF89a")
    if mime == "image/webp":
        return len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP"
    return False


def validate_mode(value: Any) -> tuple[Optional[str], Optional[str]]:
    """Return ``(normalized_mode, error_code)``; blank/None yields ``(None, None)``."""
    if value is None:
        return None, None
    if not isinstance(value, str):
        return None, "bad_mode"
    if value == "":
        return None, None
    if not MODE_SLUG_RE.fullmatch(value):
        return None, "bad_mode"
    return value, None


def validate_profile_name(value: Any) -> tuple[Optional[str], Optional[str]]:
    """Return ``(profile_name, error_code)``; blank/None yields ``(None, None)``."""
    if value is None:
        return None, None
    if not isinstance(value, str):
        return None, "bad_profile"
    if value == "":
        return None, None
    if len(value) > PROFILE_NAME_MAX_LEN or CONTROL_CHARS_RE.search(value):
        return None, "bad_profile"
    stripped = value.strip()
    if not stripped:
        return None, None
    return stripped, None


def validate_target_client(value: Any) -> tuple[Optional[str], Optional[str]]:
    """Return ``(client_kind, error_code)``; blank/None yields ``(None, None)``."""
    if value is None:
        return None, None
    if not isinstance(value, str):
        return None, "bad_target"
    if value == "":
        return None, None
    if value not in ALLOWED_TARGET_CLIENTS:
        return None, "bad_target"
    return value, None


def validate_target_window(value: Any) -> tuple[Optional[str], Optional[str]]:
    """Return ``(window_id, error_code)``; blank/None yields ``(None, None)``."""
    if value is None:
        return None, None
    if not isinstance(value, str):
        return None, "bad_target"
    stripped = value.strip()
    if not stripped:
        return None, None
    if len(stripped) > TARGET_WINDOW_MAX_LEN or CONTROL_CHARS_RE.search(stripped):
        return None, "bad_target"
    return stripped, None


def validate_image_data_url(
    value: Any,
) -> tuple[Optional[str], Optional[int], Optional[str]]:
    """Validate one base64 image data URL.

    Returns ``(data_url, b64_length, error_code)``. Checks strict MIME
    allow-list, base64 syntax/padding, per-image 2 MB base64 cap, and magic
    bytes matching the declared MIME type.
    """
    if not isinstance(value, str) or not value:
        return None, None, "bad_image"
    match = _DATA_URL_RE.fullmatch(value)
    if match is None:
        return None, None, "bad_image"
    mime, b64 = match.group(1), match.group(2)
    if len(b64) > START_IMAGE_MAX_B64_BYTES:
        return None, None, "image_too_large"
    if len(b64) == 0 or len(b64) % 4 != 0:
        return None, None, "bad_image"
    try:
        raw = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError):
        return None, None, "bad_image"
    if not _matches_magic_bytes(mime, raw):
        return None, None, "bad_image"
    return value, len(b64), None


def validate_images(values: Any) -> tuple[Optional[list[str]], Optional[str]]:
    """Validate a list of base64 image data URLs (count + per-image + total caps)."""
    if values is None:
        return None, None
    if not isinstance(values, list):
        return None, "bad_image"
    if len(values) == 0:
        return None, None
    if len(values) > START_IMAGES_MAX:
        return None, "too_many_images"
    validated: list[str] = []
    total_b64 = 0
    for item in values:
        url, b64_len, err = validate_image_data_url(item)
        if err is not None or url is None or b64_len is None:
            return None, err or "bad_image"
        total_b64 += b64_len
        if total_b64 > START_IMAGES_TOTAL_MAX_B64_BYTES:
            return None, "image_too_large"
        validated.append(url)
    return validated, None


def encode_image_bytes(
    raw: bytes, content_type: str
) -> tuple[Optional[str], Optional[int], Optional[str]]:
    """Validate raw uploaded image bytes and return ``(data_url, b64_len, error_code)``."""
    mime = (content_type or "").split(";", 1)[0].strip().lower()
    if mime not in ALLOWED_IMAGE_MIME_TYPES:
        return None, None, "bad_image"
    if len(raw) == 0:
        return None, None, "bad_image"
    if len(raw) > START_IMAGE_MAX_RAW_BYTES:
        return None, None, "image_too_large"
    if not _matches_magic_bytes(mime, raw):
        return None, None, "bad_image"
    b64 = base64.b64encode(raw).decode("ascii")
    if len(b64) > START_IMAGE_MAX_B64_BYTES:
        return None, None, "image_too_large"
    return f"data:{mime};base64,{b64}", len(b64), None


def validate_start_task_payload(
    payload: Any,
) -> tuple[Optional[dict[str, Any]], Optional[str], Optional[str]]:
    """Validate and normalize a ``start_task`` command payload.

    Returns ``(sanitized_payload, target_window, error_code)``. Unknown keys are
    stripped and unset optional fields are omitted so minimal ``{"text": ...}``
    payloads remain unchanged.
    """
    if not isinstance(payload, dict):
        return None, None, "bad payload"
    text = payload.get("text")
    if not isinstance(text, str):
        return None, None, "no_prompt"
    text = text.strip()
    if not text:
        return None, None, "no_prompt"
    if len(text) > MAX_SESSION_PROMPT_CHARS:
        return None, None, "prompt_too_long"

    mode, err = validate_mode(payload.get("mode"))
    if err:
        return None, None, err
    profile_name, err = validate_profile_name(payload.get("profileName"))
    if err:
        return None, None, err
    images, err = validate_images(payload.get("images"))
    if err:
        return None, None, err
    target_client, err = validate_target_client(payload.get("targetClient"))
    if err:
        return None, None, err
    target_window, err = validate_target_window(payload.get("targetWindow"))
    if err:
        return None, None, err

    clean: dict[str, Any] = {"text": text}
    if mode is not None:
        clean["mode"] = mode
    if profile_name is not None:
        clean["profileName"] = profile_name
    if images is not None:
        clean["images"] = images
    if target_client is not None:
        clean["targetClient"] = target_client
    return clean, target_window, None


def validate_command_images(payload: Any) -> Optional[str]:
    """Validate ``images`` when present on a ``message`` / ``*_ask`` command."""
    if not isinstance(payload, dict) or "images" not in payload:
        return None
    images = payload.get("images")
    if images is None:
        return None
    _, err = validate_images(images)
    return err
