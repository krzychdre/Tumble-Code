"""Regression tests for Round-7 Cloud API hardening (fix/audit-r7-cloudapi-hardening).

Always uses ``client.app.dependency_overrides`` (never module-level
``from src.main import app``) so tests survive app reloads in other modules.
"""

from __future__ import annotations

import json
import time
from datetime import datetime, timezone

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.llm_exchange import LlmBlob, LlmExchange
from src.models.user import User
from src.services.anonymizer import SECRET, Anonymizer, redact_secrets
from src.services.exchange_ingest import sha256_hex
from tests.web_helpers import _override_web_user


async def _seed_user(db, uid: str, email: str | None = None) -> User:
    u = User(
        id=uid,
        authentik_id=f"ak_{uid}",
        email=email or f"{uid}@example.com",
        first_name=uid,
        last_name="Test",
    )
    db.add(u)
    await db.flush()
    return u


def _dumps_n(value: object, depth: int) -> str:
    raw = json.dumps(value)
    for _ in range(depth):
        raw = json.dumps(raw)
    return raw


def _loads_n(raw: str, depth: int) -> object:
    value: object = raw
    for _ in range(depth + 1):
        assert isinstance(value, str)
        value = json.loads(value)
    return value


def _dumps_str_n(value: str, depth: int) -> str:
    """Wrap a plain string in ``depth + 1`` layers of ``json.dumps``."""
    raw = value
    for _ in range(depth + 1):
        raw = json.dumps(raw)
    return raw


def _loads_str_n(raw: str, depth: int) -> str:
    value: object = raw
    for _ in range(depth + 1):
        assert isinstance(value, str)
        value = json.loads(value)
    assert isinstance(value, str)
    return value


# --- R7-A-H3: JSON-quoted Cookie / Set-Cookie headers & value() dict keys -----


@pytest.mark.parametrize("depth", [0, 1, 2, 3, 4])
@pytest.mark.parametrize(
    ("header", "value", "leaked"),
    [
        ("Cookie", "sid=secret123; a=b", "secret123"),
        ("Set-Cookie", "sid=secret12345", "secret12345"),
        ("set-cookie", "session=xyz987; HttpOnly", "xyz987"),
        ("cookie", "auth=token123456", "token123456"),
    ],
)
def test_r7_a_h3_json_cookie_headers_nested(depth, header, value, leaked):
    payload = {header: value, "other": "visible"}
    encoded = _dumps_n(payload, depth)
    redacted = redact_secrets(encoded)
    assert leaked not in redacted
    assert _loads_n(redacted, depth) == {header: SECRET, "other": "visible"}


def test_r7_a_h3_value_redacts_cookie_and_set_cookie_keys():
    anon = Anonymizer()
    cleaned = anon.value(
        {
            "Cookie": "sid=secret123; a=b",
            "Set-Cookie": "sid=secret12345",
            "other": "visible",
            "schema": {"Cookie": "string", "Set-Cookie": "<cookie>"},
        }
    )
    assert cleaned == {
        "Cookie": SECRET,
        "Set-Cookie": SECRET,
        "other": "visible",
        "schema": {"Cookie": "string", "Set-Cookie": "<cookie>"},
    }


def test_r7_a_h3_plain_and_escaped_cookie_headers_and_linear_perf():
    assert (
        redact_secrets("Cookie: sid=secret123; a=b\nX-Keep: yes")
        == f"Cookie: {SECRET}\nX-Keep: yes"
    )
    assert redact_secrets(r'"Cookie: \"session=abc\""') == f'"Cookie: \\"{SECRET}\\""'
    for depth in (0, 1, 2):
        empty_nested = _dumps_n({"a": "Cookie: ", "b": "Cookie: s=1"}, depth)
        assert _loads_n(redact_secrets(empty_nested), depth) == {
            "a": "Cookie: ",
            "b": f"Cookie: {SECRET}",
        }
        empty_val = _dumps_n({"Cookie": "", "other": "visible"}, depth)
        assert _loads_n(redact_secrets(empty_val), depth) == {
            "Cookie": "",
            "other": "visible",
        }
    many = ",".join(
        _dumps_n({"Cookie": f"sid=sec{i}value", "other": "ok"}, 1) for i in range(300)
    )
    t0 = time.monotonic()
    out = redact_secrets(many)
    assert time.monotonic() - t0 < 1.0
    assert "sec299value" not in out


# --- R7-A-M1: Top-level JSON string starting directly with '"' ----------------


def test_r7_a_m1_top_level_json_string_depth_tracking():
    # Single-encoded top-level JSON string starting with '"' at index 0.
    # Note: double-encoded json.dumps(json.dumps("foo\n...")) is byte-identical
    # to json.dumps(r'"foo\n...') (single-encoded literal backslash-n inside a
    # quoted value), so _is_json_like_opener stays conservative and does not
    # treat a quote immediately following '"' as a new JSON layer.
    raw = "foo\nAuthorization: Token mysecret123456"
    encoded = _dumps_str_n(raw, 0)
    redacted = redact_secrets(encoded)
    assert "mysecret123456" not in redacted
    assert _loads_str_n(redacted, 0) == f"foo\nAuthorization: Token {SECRET}"

    raw_cookie = "intro\r\nCookie: sid=cookieSecret99\r\nX-Keep: yes"
    encoded_cookie = _dumps_str_n(raw_cookie, 0)
    redacted_cookie = redact_secrets(encoded_cookie)
    assert "cookieSecret99" not in redacted_cookie
    assert (
        _loads_str_n(redacted_cookie, 0) == f"intro\r\nCookie: {SECRET}\r\nX-Keep: yes"
    )


def test_r7_a_m1_single_encoded_value_starting_with_literal_quote():
    s = json.dumps('"foo\nAuthorization: Token mysecret123456"')
    out = redact_secrets(s)
    assert "mysecret123456" not in out
    assert json.loads(out) == f'"foo\nAuthorization: Token {SECRET}'

    obj = json.dumps({"msg": '"foo\nAuthorization: Token mysecret123456"'})
    out_obj = redact_secrets(obj)
    assert "mysecret123456" not in out_obj
    assert json.loads(out_obj) == {"msg": f'"foo\nAuthorization: Token {SECRET}'}

    # Literal backslash-n inside a single-encoded string starting with '"' stays intact.
    literal = json.dumps(r'"foo\nAuthorization: Token mysecret123456"')
    assert redact_secrets(literal) == literal


def test_r7_a_m1_cookie_unclosed_inner_quote_preserves_json():
    for raw, expected_cookie in (
        ('{"a": "Cookie: \'sid=123", "b": "visible"}', f"Cookie: '{SECRET}"),
        ('{"a": "Cookie: \\"sid=123", "b": "visible"}', f'Cookie: "{SECRET}'),
    ):
        out = redact_secrets(raw)
        assert "sid=123" not in out
        assert json.loads(out) == {"a": expected_cookie, "b": "visible"}


def test_r7_a_m1_plain_prose_quotes_pop_cleanly():
    assert redact_secrets('"hello" and Cookie: a=b') == f'"hello" and Cookie: {SECRET}'
    assert (
        redact_secrets('"hello" and Authorization: Token mysecret123456')
        == f'"hello" and Authorization: Token {SECRET}'
    )
    assert (
        redact_secrets('foo "bar" and Cookie: sid=abc123')
        == f'foo "bar" and Cookie: {SECRET}'
    )


# --- R7-A-M3: Leading boundary on standalone secrets & bare pairs -------------


@pytest.mark.parametrize("depth", [0, 1, 2, 3, 4])
@pytest.mark.parametrize(
    ("raw", "leaked", "expected"),
    [
        (
            "foo\nBearer eyJhbGciOiJIUzI1NiJ9",
            "eyJhbGciOiJIUzI1NiJ9",
            f"foo\nBearer {SECRET}",
        ),
        (
            "foo\nsk-ant-api03-abcdefghijklmnop1234",
            "sk-ant-api03-abcdefghijklmnop1234",
            f"foo\n{SECRET}",
        ),
        (
            "foo\nghp_abcdefghijklmnopqrstuvwxyz1234",
            "ghp_abcdefghijklmnopqrstuvwxyz1234",
            f"foo\n{SECRET}",
        ),
        (
            "x\neyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
            "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
            f"x\n{SECRET}",
        ),
        (
            "foo\napi_key=SuperSecretValue123\nnext=ok",
            "SuperSecretValue123",
            f"foo\napi_key={SECRET}\nnext=ok",
        ),
        (
            "foo\rapi_key=SuperSecretValue123\rnext=ok",
            "SuperSecretValue123",
            f"foo\rapi_key={SECRET}\rnext=ok",
        ),
    ],
)
def test_r7_a_m3_standalone_secrets_and_bare_pairs_json_newlines(
    depth, raw, leaked, expected
):
    encoded = _dumps_n({"h": raw}, depth)
    redacted = redact_secrets(encoded)
    assert leaked not in redacted
    assert _loads_n(redacted, depth) == {"h": expected}
    if depth == 0:
        top = _dumps_str_n(raw, 0)
        redacted_top = redact_secrets(top)
        assert leaked not in redacted_top
        assert _loads_str_n(redacted_top, 0) == expected


@pytest.mark.parametrize(
    "raw_literal",
    [
        r"foo\\nBearer eyJhbGciOiJIUzI1NiJ9",
        r"foo\\nsk-ant-api03-abcdefghijklmnop1234",
        r"foo\\nghp_abcdefghijklmnopqrstuvwxyz1234",
        r"foo\\neyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
        r"foo\\napi_key=SuperSecretValue123",
        "fooAKIAABCDEFGHIJKLMNOP",
        "myBearer eyJhbGciOiJIUzI1NiJ9",
    ],
)
def test_r7_a_m3_literal_backslash_n_and_word_prefixes_not_redacted(raw_literal):
    assert redact_secrets(raw_literal) == raw_literal


def test_r7_a_m3_json_string_containing_literal_backslash_n_not_redacted():
    # Decoded value literally contains backslash + 'n' (NOT a newline character).
    for value in (
        r"foo\nBearer eyJhbGciOiJIUzI1NiJ9",
        r"foo\nsk-ant-api03-abcdefghijklmnop1234",
        r"foo\napi_key=SuperSecretValue123",
    ):
        for depth in (0, 1, 2):
            encoded = _dumps_str_n(value, depth)
            assert _loads_str_n(redact_secrets(encoded), depth) == value


# --- R7-A-M4: _replace_quoted_pairs handles spaces, backslashes, inner quotes -


@pytest.mark.parametrize("depth", [0, 1, 2, 3, 4])
@pytest.mark.parametrize(
    ("payload", "leaked", "key"),
    [
        (
            {"password": "my secret password 123", "other": "visible"},
            "my secret password 123",
            "password",
        ),
        (
            {"password": "abc\\def12345", "other": "visible"},
            "def12345",
            "password",
        ),
        (
            {"api_key": 'abc"def12345', "other": "visible"},
            "def12345",
            "api_key",
        ),
        (
            {"password": "abc12345\\", "other": "visible"},
            "abc12345",
            "password",
        ),
    ],
)
def test_r7_a_m4_quoted_pairs_spaces_backslashes_inner_quotes(
    depth, payload, leaked, key
):
    encoded = _dumps_n(payload, depth)
    redacted = redact_secrets(encoded)
    assert leaked not in redacted
    assert _loads_n(redacted, depth) == {key: SECRET, "other": "visible"}


def test_r7_a_m4_single_quoted_placeholders_schema_and_unclosed():
    assert (
        redact_secrets("{'password': 'my secret password 123', 'other': 'visible'}")
        == f"{{'password': '{SECRET}', 'other': 'visible'}}"
    )
    assert (
        redact_secrets('{"msg": "password = \'my secret 123\', ok"}')
        == f'{{"msg": "password = \'{SECRET}\', ok"}}'
    )
    # Placeholders, prose validation hints, schema words, short values, and digitless phrases survive.
    for untouched in (
        '{"password": "string"}',
        '{"api_key": "number"}',
        '{"password": "<your-password>"}',
        '{"password": "your-password-123"}',
        '{"password": "your password 123"}',
        '{"password": "must be at least 8 characters"}',
        '{"password": "short"}',
        '{"password": "only words here"}',
    ):
        assert redact_secrets(untouched) == untouched, untouched

    # Escaped single-quoted secret inside JSON string redacts cleanly.
    esc_sq = r'{"a": "password: \'secret123\'", "b": "keep"}'
    out_sq = redact_secrets(esc_sq)
    assert "secret123" not in out_sq
    assert out_sq == rf'{{"a": "password: \'{SECRET}\'", "b": "keep"}}'

    # Unclosed quote before a sibling key redacts the secret without swallowing the sibling key.
    unclosed_sibling = 'password: "abc12345, "other": "keep"'
    out_sib = redact_secrets(unclosed_sibling)
    assert out_sib == f'password: "{SECRET}, "other": "keep"'

    unclosed_two_secrets = 'password: "abc12345, "password": "realpassword123"'
    out_two = redact_secrets(unclosed_two_secrets)
    assert "abc12345" not in out_two
    assert "realpassword123" not in out_two
    assert out_two == f'password: "{SECRET}, "password": "{SECRET}"'

    # Normal closing quote followed directly by identifier + colon (no comma) still redacts.
    no_comma_sibling = r'{"msg": "password: \"abc12345\"foo\": bar"}'
    out_nc = redact_secrets(no_comma_sibling)
    assert "abc12345" not in out_nc
    assert out_nc == rf'{{"msg": "password: \"{SECRET}\"foo\": bar"}}'

    # Unclosed inner quote with mismatched backslash depth must not hide following secrets.
    for raw_inner in (
        r'{"msg": "password = \\\"abc=1 api_key = \"realSecret123\""}',
        r'{"msg": "password = \\\"abc api_key = \"realSecret123\""}',
        r'{"msg": "password = \\\"abc\" api_key = \"realSecret123\""}',
    ):
        out_inner = redact_secrets(raw_inner)
        assert "realSecret123" not in out_inner, raw_inner

    # Unclosed inner quote inside a JSON string must not consume the outer quote.
    unclosed_inner = '{"msg": "password = \\"unclosed123", "next": "keep"}'
    out = redact_secrets(unclosed_inner)
    assert json.loads(out)["next"] == "keep"

    # Linear time on adversarial unclosed quoted pairs and repeated \'.
    evil = ('password: "' + ("a" * 200) + " ") * 200
    t0 = time.monotonic()
    redact_secrets(evil)
    assert time.monotonic() - t0 < 1.0

    for n in (600, 2000):
        for payload in (
            '{"a": "' + ("password: \\' " * n) + '"}',
            ("password: \\'a=1 " * n) + '"',
        ):
            t0 = time.monotonic()
            redact_secrets(payload)
            elapsed = time.monotonic() - t0
            assert elapsed < 0.05, f"quadratic regression for n={n}: {elapsed:.3f}s"


# --- R7-A-M5: credentials? in _SECRET_KEY_NAME, passwd in _URL_KEY_PARAM_RE ---


def test_r7_a_m5_credentials_key_and_url_passwd_param():
    anon = Anonymizer()
    assert anon.value(
        {
            "credential": "mycredvalue",
            "credentials": "user:secret",
            "other": "keep",
            "schema": {"credentials": "string"},
        }
    ) == {
        "credential": SECRET,
        "credentials": SECRET,
        "other": "keep",
        "schema": {"credentials": "string"},
    }
    assert (
        redact_secrets('{"credentials": "mysecret123456", "other": "keep"}')
        == f'{{"credentials": "{SECRET}", "other": "keep"}}'
    )
    assert (
        redact_secrets("https://api.example/v1?passwd=mysecret123&keep=1")
        == f"https://api.example/v1?passwd={SECRET}&keep=1"
    )
    assert (
        redact_secrets("https://api.example/v1?PASSWD=topsecret&ok=true")
        == f"https://api.example/v1?PASSWD={SECRET}&ok=true"
    )


# --- R7-B-M1: dataset_task_report() releases DB connection before streaming ---


async def test_r7_b_m1_dataset_task_report_rolls_back_before_streaming(
    client, db_session, monkeypatch
):
    await _seed_user(db_session, "r7_report_u")
    now = datetime.now(timezone.utc)
    sys_text = "system prompt"
    tools_text = "[]"
    db_session.add_all(
        [
            LlmBlob(
                user_id="r7_report_u",
                task_id="task_r7_report",
                sha256=sha256_hex(sys_text),
                content=sys_text,
            ),
            LlmBlob(
                user_id="r7_report_u",
                task_id="task_r7_report",
                sha256=sha256_hex(tools_text),
                content=tools_text,
            ),
            LlmExchange(
                id="ex_r7_report_1",
                user_id="r7_report_u",
                task_id="task_r7_report",
                sequence=0,
                occurred_at=now,
                status="completed",
                issues="",
                payload=json.dumps(
                    {
                        "request": {
                            "system": {"sha256": sha256_hex(sys_text)},
                            "tools": {"sha256": sha256_hex(tools_text)},
                            "messages": {
                                "keep": 0,
                                "append": [{"role": "user", "content": "hello"}],
                            },
                            "messageCount": 1,
                            "params": {},
                        },
                        "response": {"text": "world"},
                    }
                ),
            ),
        ]
    )
    await db_session.commit()

    from src.routers import web_dataset

    events: list[str] = []
    real_load_task = web_dataset.load_task
    real_report_line = web_dataset._report_line
    real_rollback = AsyncSession.rollback

    async def _spy_load_task(*args, **kwargs):
        events.append("load_task")
        return await real_load_task(*args, **kwargs)

    async def _spy_rollback(self, *args, **kwargs):
        events.append("rollback")
        return await real_rollback(self, *args, **kwargs)

    def _spy_report_line(exchange):
        events.append("report_line")
        return real_report_line(exchange)

    monkeypatch.setattr(web_dataset, "load_task", _spy_load_task)
    monkeypatch.setattr(web_dataset, "_report_line", _spy_report_line)
    monkeypatch.setattr(AsyncSession, "rollback", _spy_rollback)
    _override_web_user(client.app, user_id="r7_report_u")

    resp = client.get("/app/dataset/tasks/task_r7_report.jsonl")
    assert resp.status_code == 200
    line = json.loads(resp.text.strip())
    assert line["id"] == "ex_r7_report_1"
    assert line["request"]["system"] == sys_text
    assert events[:3] == ["load_task", "rollback", "report_line"]

    # Missing task also rolls back cleanly before rendering not_found_page.
    events.clear()
    resp_missing = client.get("/app/dataset/tasks/does-not-exist.jsonl")
    assert resp_missing.status_code == 404
    assert "No recording" in resp_missing.text
    assert events[:2] == ["load_task", "rollback"]


# --- R8-M2: keyed Cookie with mismatched quote keeps enclosing JSON stop ---


def test_r8_m2_keyed_cookie_mismatched_quote_keeps_enclosing_json_stop():
    assert (
        redact_secrets('{"Cookie": \'sid=abc123456", "other": "keep"}')
        == f'{{"Cookie": \'{SECRET}", "other": "keep"}}'
    )
    assert (
        redact_secrets('{"msg": "\\"Cookie\\": \'sid=abc123456", "other": "keep"}')
        == f'{{"msg": "\\"Cookie\\": \'{SECRET}", "other": "keep"}}'
    )
    nested = json.dumps(json.dumps({"msg": '"Cookie": \'sid=abc123456'}))
    nested_out = redact_secrets(nested)
    assert "abc123456" not in nested_out
    assert json.loads(json.loads(nested_out)) == {"msg": f'"Cookie": \'{SECRET}'}

    # Escaped quotes inside a single-quoted keyed Cookie/Set-Cookie must not stop at the key frame's depth.
    for raw, expected, leaked in (
        (
            r"""{"msg": "\"Cookie\": 'sid=\"abc123456\"; csrf=xyz987654'", "other": "keep"}""",
            rf"""{{"msg": "\"Cookie\": '{SECRET}'", "other": "keep"}}""",
            "xyz987654",
        ),
        (
            r"""{"msg": "x: \"Cookie\": 'sid=\"abc123456\"; csrf=xyz987654'", "other": "keep"}""",
            rf"""{{"msg": "x: \"Cookie\": '{SECRET}'", "other": "keep"}}""",
            "xyz987654",
        ),
        (
            r"""{"msg":"\"Set-Cookie\": 'prefs={\"a\":1}; sid=abc123456'"}""",
            rf"""{{"msg":"\"Set-Cookie\": '{SECRET}'"}}""",
            "abc123456",
        ),
        (
            r"""{"msg":"x: \"Set-Cookie\": 'prefs={\"a\":1}; sid=abc123456'"}""",
            rf"""{{"msg":"x: \"Set-Cookie\": '{SECRET}'"}}""",
            "abc123456",
        ),
        (
            r"""{"header": "x: \"Cookie\": 'sid=abc123456", "other": "keep"}""",
            rf"""{{"header": "x: \"Cookie\": '{SECRET}", "other": "keep"}}""",
            "abc123456",
        ),
        (
            """{"msg": "'Cookie': 'sid=abc123456", "other": "keep"}""",
            f"""{{"msg": "'Cookie': '{SECRET}", "other": "keep"}}""",
            "abc123456",
        ),
    ):
        out = redact_secrets(raw)
        assert leaked not in out, raw
        assert out == expected, raw

    # Valid keyed Cookie headers still redact cleanly.
    assert (
        redact_secrets('{"Cookie": "sid=abc123456", "other": "keep"}')
        == f'{{"Cookie": "{SECRET}", "other": "keep"}}'
    )
    assert (
        redact_secrets("{'Cookie': 'sid=abc123456', 'other': 'keep'}")
        == f"{{'Cookie': '{SECRET}', 'other': 'keep'}}"
    )
