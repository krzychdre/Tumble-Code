"""Anonymization of an exported dataset.

Raw exchanges are stored as received (a full reconstruction needs them); a
dataset leaves anonymized. One ``Anonymizer`` serves one export, so a value
gets the same pseudonym in every sample: a path in a tool call and in the
result that answers it stay consistent, and so does a project name across a
whole trajectory. Pseudonyms are numbered in order of first appearance, so two
exports cannot be joined on them.

The rules, applied to every string in this order:

1. secrets: private key blocks, JWTs, bearer tokens, provider key shapes,
   ``key=value`` pairs whose key names a secret (the value must look like one,
   so ``password: string`` in code survives), ``.env`` lines, URL credentials
   and key parameters -> ``[REDACTED_SECRET]``;
2. the workspace: every known workspace root (from the exchange and the system
   prompt's "Current Workspace Directory:") -> ``/workspace/projectN``, in its
   POSIX, Windows and JSON-escaped spellings; its folder name -> ``projectN``;
3. home folders: ``/home/<name>``, ``/Users/<name>``, ``C:\\Users\\<name>`` ->
   the name ``user``, and every learned user name elsewhere -> ``user``;
4. identity and terms: the account's e-mail, its local part, first and last
   name, and the user's own terms -> case-preserving pseudonyms (``Person1``,
   ``acme1``);
5. e-mail addresses -> ``userN@example.com`` (example.* kept, ``git@`` kept);
6. IP addresses (IPv4 except loopback and 0.0.0.0, IPv6 with a hex letter or
   ``::``) -> ``192.0.2.N`` / ``2001:db8::N``;
7. numbers with a checksum: PESEL, IBAN, payment cards (with a card prefix) ->
   ``[PESEL]``, ``[IBAN]``, ``[CARD]``;
8. international phone numbers -> ``+00 000 000 000``.

Not covered, and said so on the page: source code is not anonymized, and a
name that is neither in the account, the term list nor a home path is not
found. Excluding a workspace is the tool for a client's code.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from typing import Any, Callable, Iterable, Optional

SECRET = "[REDACTED_SECRET]"
PRIVATE_KEY = "[REDACTED_PRIVATE_KEY]"

# Names that are not anybody's: never learned as a user name.
_GENERIC_USERS = {
    "user",
    "users",
    "root",
    "runner",
    "ubuntu",
    "admin",
    "administrator",
    "public",
    "shared",
    "default",
    "node",
    "vscode",
    "app",
    "guest",
    "workspace",
    "home",
    "linuxbrew",
}
# Words too common to replace everywhere even when they are someone's user
# name or a project folder (they are still replaced inside paths).
_COMMON_WORDS = {
    "dev",
    "test",
    "tests",
    "src",
    "lib",
    "data",
    "work",
    "code",
    "main",
    "master",
    "app",
    "api",
    "web",
    "docs",
    "project",
    "projects",
    "repo",
    "temp",
    "tmp",
    "build",
    "dist",
    "server",
    "client",
    "backend",
    "frontend",
    "core",
    "utils",
    "config",
    "common",
    "shared",
    "types",
    "store",
    "hooks",
    "views",
    "pages",
    "index",
    "base",
    "auth",
    "models",
    "services",
    "service",
    "router",
    "routers",
    "scripts",
    "assets",
    "static",
    "public",
    "private",
    "packages",
    "modules",
    "plugins",
    "workers",
    "agents",
    "skills",
    "prompts",
    "memory",
    "search",
    "cloud",
    "desktop",
    "mobile",
    "portal",
    "admin",
    "panel",
    "studio",
    "cli",
    "sdk",
    "bot",
    "job",
    "jobs",
    "worker",
    "cache",
    "queue",
    "events",
    "metrics",
    "logs",
    "audit",
    "report",
    "reports",
    "export",
    "import",
    "sync",
    "proxy",
    "gateway",
}

# Account names that are placeholders, not a person (a "Test User" account).
# A user name or an e-mail local part shorter than this is too likely to be an
# ordinary identifier (max, dev, sam) to replace outside a path.
_MIN_WORD_TOKEN = 5

# The most text the per-export cache keeps (characters of input).
_CACHE_CHARS = 20_000_000

_NOT_NAMES = _GENERIC_USERS | {
    "test",
    "tester",
    "owner",
    "dev",
    "developer",
    "unknown",
    "none",
    "null",
}

# A PEM private key: its BEGIN line, then everything up to the first END line
# after it. Found with two searches (see _replace_private_keys) instead of one
# pattern with a lazy body: that pattern scanned to the end of the text from
# every BEGIN line without an END, which made many such lines quadratic.
_PRIVATE_KEY_BEGIN_RE = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")
_PRIVATE_KEY_END_RE = re.compile(r"-----END [A-Z0-9 ]*PRIVATE KEY-----")
_MAX_JSON_ESCAPE_DEPTH = 8
_MAX_ESCAPE_BS = (1 << _MAX_JSON_ESCAPE_DEPTH) - 1
_OPT_CLOSE_Q = rf"""(?:\\{{0,{_MAX_ESCAPE_BS}}}+["'])?"""
_OPT_OPEN_Q = rf"""(?:\\{{0,{_MAX_ESCAPE_BS}}}+["'][^\S\r\n]*)?"""
_OPT_VAL_OPEN_Q = (
    rf"""(?:(?P<val_bs>\\{{0,{_MAX_ESCAPE_BS}}}+)(?P<val_q>["'])[^\S\r\n]*)?"""
)
_HDR_BOUNDARY = r"(?:(?<!\w)|(?<=\\[rn]))"
_JWT_RE = re.compile(
    rf"{_HDR_BOUNDARY}eyJ[A-Za-z0-9_-]{{8,}}\.eyJ[A-Za-z0-9_-]{{8,}}\.[A-Za-z0-9_-]{{8,}}"
)
_BEARER_RE = re.compile(rf"{_HDR_BOUNDARY}Bearer\s+[A-Za-z0-9._~+/=-]{{8,}}")
_KEY_SHAPES = [
    re.compile(rf"{_HDR_BOUNDARY}sk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{{16,}}"),
    re.compile(rf"{_HDR_BOUNDARY}(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{{16,}}"),
    re.compile(rf"{_HDR_BOUNDARY}AIza[0-9A-Za-z_-]{{30,}}"),
    re.compile(
        rf"{_HDR_BOUNDARY}(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{{20,}}"
    ),
    re.compile(rf"{_HDR_BOUNDARY}glpat-[A-Za-z0-9_-]{{20,}}"),
    re.compile(rf"{_HDR_BOUNDARY}xox[abposr]-[A-Za-z0-9-]{{10,}}"),
    re.compile(rf"{_HDR_BOUNDARY}(?:AKIA|ASIA)[0-9A-Z]{{16}}\b"),
    re.compile(rf"{_HDR_BOUNDARY}hf_[A-Za-z0-9]{{30,}}"),
    re.compile(rf"{_HDR_BOUNDARY}npm_[A-Za-z0-9]{{20,}}"),
    re.compile(rf"{_HDR_BOUNDARY}pypi-[A-Za-z0-9_-]{{20,}}"),
    re.compile(rf"{_HDR_BOUNDARY}SG\.[A-Za-z0-9_-]{{16,}}\.[A-Za-z0-9_-]{{16,}}"),
]
_BASIC_AUTH_RE = re.compile(
    rf"{_HDR_BOUNDARY}(Authorization{_OPT_CLOSE_Q}[^\S\r\n]*:[^\S\r\n]*{_OPT_OPEN_Q}Basic[^\S\r\n]+)[A-Za-z0-9+/=]{{8,}}",
    re.I,
)
_AUTH_SCHEME_PREFIX_RE = re.compile(
    rf"{_HDR_BOUNDARY}(Authorization{_OPT_CLOSE_Q}[^\S\r\n]*:[^\S\r\n]*{_OPT_VAL_OPEN_Q}(?:Token|ApiKey|Bot|Negotiate)[^\S\r\n]+)",
    re.I,
)
_DIGEST_AUTH_PREFIX_RE = re.compile(
    rf"{_HDR_BOUNDARY}(Authorization{_OPT_CLOSE_Q}[^\S\r\n]*:[^\S\r\n]*{_OPT_VAL_OPEN_Q}Digest[^\S\r\n]+)",
    re.I,
)
_DIGEST_PARAM_NAME_RE = re.compile(r"[A-Za-z0-9_-]+")
_COOKIE_HEADER_PREFIX_RE = re.compile(
    rf"""(?i){_HDR_BOUNDARY}((?:Set-)?Cookie(?P<close_q>\\{{0,{_MAX_ESCAPE_BS}}}+["'])?[^\S\r\n]*:[^\S\r\n]*{_OPT_VAL_OPEN_Q})"""
)
_SECRET_KEY_NAME = (
    r"(?:authorization|x-api-key|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|"
    r"secret[-_]?key|client[-_]?secret|secret|password|passwd|pwd|token|private[-_]?key|access[-_]?key|"
    r"set-cookie|cookie|credentials?)"
)
_SECRET_FIELD_RE = re.compile(rf"^{_SECRET_KEY_NAME}$", re.IGNORECASE)
_SCHEMA_TYPE_WORDS = frozenset(
    {
        "string",
        "number",
        "integer",
        "boolean",
        "object",
        "array",
        "null",
        "any",
        "undefined",
    }
)
# key: "value" / key = 'value' / "key": "value" / \"key\": \"value\" / 3x json.dumps ...
_QUOTED_PAIR_PREFIX_RE = re.compile(
    rf"""(?P<prefix>(?:\\{{0,{_MAX_ESCAPE_BS}}}+["'])?{_HDR_BOUNDARY}(?P<key>{_SECRET_KEY_NAME})(?:\\{{0,{_MAX_ESCAPE_BS}}}+["'])?[^\S\r\n]*[:=][^\S\r\n]*)(?P<open_q>(?:\\{{0,{_MAX_ESCAPE_BS}}}+["']))""",
    re.IGNORECASE,
)
# key: value / key=value without quotes: only a value that looks like a secret.
_BARE_PAIR_RE = re.compile(
    rf"""({_HDR_BOUNDARY}{_SECRET_KEY_NAME}\s*[:=]\s*)([A-Za-z0-9_\-+/=.~]{{8,}})""",
    re.IGNORECASE,
)
# .env and shell lines: FOO_TOKEN=..., export DB_PASSWORD="..."
# Upper-case names only (the .env convention), and a literal value: an
# expression such as $(cat f), os.environ[...] or ${X} is code, not a secret.
# Linear: the indentation stays on its line (``\s*`` from every line start
# ran over all the blank lines below it), and the name is taken whole by a
# possessive run once a lookahead has seen the keyword in it (two greedy runs
# around the keyword backtracked quadratically over a long name).
_STRONG_ENV_NAME_RE = re.compile(
    r"(?:SECRET|TOKEN|PASSWORD|PASSWD|_PWD\b|DB_PASS|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)"
)
_ENV_LINE_RE = re.compile(
    r"""(?m)^([^\S\n]*(?:export\s+)?"""
    r"""(?=[A-Z0-9_]*?(?:SECRET|TOKEN|PASSWORD|PASSWD|_PWD\b|DB_PASS|API_?KEY|PRIVATE_KEY|ACCESS_KEY|_KEY\b|CREDENTIALS?))"""
    r"""[A-Z0-9_]++\s*=\s*)(["']?)([^\s"'#()\[\]{}$]+)(\2)(?=\s|$)"""
)
_URL_CREDENTIALS_RE = re.compile(
    r"(?<![a-zA-Z0-9+.-])([a-z][a-z0-9+.-]{0,31}://)"
    r"(?:([^/\s:@\"']*):([^/\s@\"']*)|([^/\s:@\"']+))@",
    re.IGNORECASE,
)
_URL_KEY_PARAM_RE = re.compile(
    r"([?&](?:key|api[-_]?key|token|access_token|auth|sig|signature|password|passwd)=)[^&\s\"'#]+",
    re.IGNORECASE,
)
_PLACEHOLDER_RE = re.compile(
    r"^(?:<.*>|\$\{.*\}|\{\{.*\}\}|x+|\*+|your[-_ ].*|changeme|"
    r"(?:must|should|needs?\s+to|cannot|can't)\s+be\b.*|"
    r"at\s+least\s+\d+\s+(?:char|character|byte|digit|letter|symbol|word)s?\b.*|"
    r"(?:enter|provide|specify|type|set)\s+(?:a|an|the|your)\b.*|"
    r"example(?:[-_](?:key|token|secret|pass(?:word)?|value))?|"
    r"test(?:[-_](?:key|token|secret|pass(?:word)?|value|cred(?:ential)?s?))?|"
    r"\[.*\])$",
    re.I,
)
_SIBLING_KEY_RE = re.compile(
    rf'[A-Za-z_][\w-]*\\{{0,{_MAX_ESCAPE_BS}}}+["\'][^\S\r\n]*:'
)

_HOME_RE = re.compile(
    r"(?<![\w.-])(/home/|/Users/|[A-Za-z]:(?:\\\\|\\|/)Users(?:\\\\|\\|/))([A-Za-z0-9._-]+)"
)
_EMAIL_RE = re.compile(
    r"(?<![\w.+-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b"
)
_IPV4_RE = re.compile(r"(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\w.])")
_IPV6_RE = re.compile(
    r"(?<![\w:])((?:[0-9A-Fa-f]{1,4}:){1,7}:?(?:[0-9A-Fa-f]{1,4})?(?::[0-9A-Fa-f]{1,4}){0,6})(?![\w:])"
)
_PESEL_RE = re.compile(r"(?<!\d)(\d{11})(?!\d)")
_IBAN_RE = re.compile(r"\b([A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?)\b")
_CARD_RE = re.compile(
    r"(?<![\d-])((?:4\d{3}|5[1-5]\d{2}|2[2-7]\d{2}|6011|65\d{2}|3[47]\d{2})(?:[ -]?\d{2,4}){3,4})(?![\d-])"
)
_PHONE_RE = re.compile(
    r"(?<![\w+])\+\d{1,3}(?:[ -]\(?\d{1,4}\)?|\(\d{1,4}\))(?:[ -]?\d{2,4}){2,4}(?!\d)"
)


def _looks_secret(value: str) -> bool:
    if _PLACEHOLDER_RE.match(value):
        return False
    return (
        bool(re.search(r"\d", value))
        and bool(re.search(r"[A-Za-z]", value))
        and len(value) >= 8
    )


def _pesel_valid(digits: str) -> bool:
    month = int(digits[2:4])
    if month % 20 == 0 or month % 20 > 12:
        return False
    day = int(digits[4:6])
    if not 1 <= day <= 31:
        return False
    weights = (1, 3, 7, 9, 1, 3, 7, 9, 1, 3)
    check = (10 - sum(int(d) * w for d, w in zip(digits, weights)) % 10) % 10
    return check == int(digits[10])


def _iban_valid(text: str) -> bool:
    compact = text.replace(" ", "")
    if not 15 <= len(compact) <= 34:
        return False
    rearranged = compact[4:] + compact[:4]
    try:
        number = int("".join(str(int(ch, 36)) for ch in rearranged))
    except ValueError:
        return False
    return number % 97 == 1


def _luhn_valid(digits: str) -> bool:
    total = 0
    for index, ch in enumerate(reversed(digits)):
        d = int(ch)
        if index % 2 == 1:
            d *= 2
            if d > 9:
                d -= 9
        total += d
    return total % 10 == 0


def _bounded(term: str, proper_noun: bool = False, word: bool = False) -> re.Pattern:
    """``term`` as a whole token: not inside a longer word (letters or digits), any case.

    Underscores, dots and dashes are boundaries, so ``acme`` is found in
    ``acme_client`` and ``@acme/pkg``. A term made of several parts matches
    with any of those separators or none between them: ``QUB-IT`` also finds
    ``QUB_IT``, ``qub it`` and ``qubit``.
    """
    if proper_noun:
        # A person's name: only as a name is written (Alice), as a whole word,
        # so "Will" or "Max" in an account rewrites neither "will", "Math.max"
        # nor MAX_RETRIES.
        forms = sorted({term, term.title()}, key=len, reverse=True)
        return re.compile(rf"(?<!\w)(?:{'|'.join(re.escape(f) for f in forms)})(?!\w)")
    if word:
        # A user name or an e-mail's local part: a whole word in any case,
        # underscores included in the word, so "max" leaves max_tokens alone.
        return re.compile(rf"(?<!\w){re.escape(term)}(?!\w)", re.IGNORECASE)
    parts = [re.escape(part) for part in re.split(r"[-_. ]+", term) if part]
    body = r"[-_. ]?".join(parts) if parts else re.escape(term)
    return re.compile(rf"(?<![^\W_]){body}(?![^\W_])", re.IGNORECASE)


def _like_case(original: str, pseudonym: str) -> str:
    if original.isupper():
        return pseudonym.upper()
    if original[:1].isupper():
        return pseudonym[:1].upper() + pseudonym[1:]
    return pseudonym.lower()


def _path_spellings(path: str) -> list[str]:
    """A path as it can appear in text: as given, POSIX, Windows and JSON-escaped."""
    path = path.rstrip("/\\")
    variants = {path, path.replace("\\", "/"), path.replace("/", "\\")}
    variants |= {v.replace("\\", "\\\\") for v in list(variants) if "\\" in v}
    if re.match(r"^[A-Za-z]:", path):
        variants |= {v[0].swapcase() + v[1:] for v in list(variants)}
    return sorted((v for v in variants if len(v) > 3), key=len, reverse=True)


class Anonymizer:
    """Consistent pseudonyms for one export; see the module docstring."""

    def __init__(
        self, identity: Iterable[tuple[str, str]] = (), terms: Iterable[str] = ()
    ):
        """``identity``: (kind, value) pairs, kind "email" or "name". ``terms``: the user's own list."""
        self._maps: dict[str, dict[str, str]] = {}
        self.audit: Counter = Counter()
        self._workspaces: dict[str, str] = {}
        self._workspace_spellings: list[tuple[str, str]] = []
        self._users: set[str] = set()
        self._token_rules: list[
            tuple[re.Pattern, str, str]
        ] = []  # (pattern, category, pseudonym base)
        self._cache: dict[str, str] = {}
        self._cache_chars = 0
        # Every identity value is the same person: one pseudonym for all of them.
        for kind, value in identity:
            value = (value or "").strip()
            if kind == "email" and "@" in value:
                self._remember(
                    "email", value.lower(), self._email_pseudonym(value.lower())
                )
                local = value.split("@", 1)[0]
                if len(local) >= _MIN_WORD_TOKEN and local.lower() not in _COMMON_WORDS:
                    self._add_token(
                        local, "identity", "person", fixed="person1", word=True
                    )
            elif kind == "name" and len(value) >= 3 and value.lower() not in _NOT_NAMES:
                self._add_token(
                    value, "identity", "person", fixed="person1", proper_noun=True
                )
        for term in terms:
            term = term.strip()
            if len(term) >= 3:
                self._add_token(term, "term", "acme")

    # --- bookkeeping -------------------------------------------------------------

    def _remember(self, category: str, original: str, pseudonym: str) -> str:
        self._maps.setdefault(category, {})[original] = pseudonym
        return pseudonym

    def _pseudonym(self, category: str, key: str, make: Callable[[int], str]) -> str:
        table = self._maps.setdefault(category, {})
        if key not in table:
            table[key] = make(len(table) + 1)
        return table[key]

    def _count(self, category: str, original: str, replacement: str) -> None:
        self.audit[(category, original, replacement)] += 1

    def _add_token(
        self,
        value: str,
        category: str,
        base: str,
        fixed: Optional[str] = None,
        proper_noun: bool = False,
        word: bool = False,
    ) -> None:
        key = value.lower()
        pattern = _bounded(value, proper_noun, word)
        if any(
            existing.pattern == pattern.pattern for existing, _, _ in self._token_rules
        ):
            return
        if fixed:
            pseudonym = self._remember(category, key, fixed)
        else:
            pseudonym = self._pseudonym(category, key, lambda n: f"{base}{n}")
        self._token_rules.append((pattern, category, pseudonym))
        # Longest first, so "Acme Corp" goes before "Acme".
        self._token_rules.sort(key=lambda rule: len(rule[0].pattern), reverse=True)
        self.forget_texts()

    def _email_pseudonym(self, email: str) -> str:
        return self._pseudonym("email", email, lambda n: f"user{n}@example.com")

    # --- learning from the data ------------------------------------------------------

    def learn(
        self, system: Optional[str] = None, workspace_path: Optional[str] = None
    ) -> None:
        """Pick up the workspace and home folder of an exchange before its text is processed."""
        paths = [workspace_path] if workspace_path else []
        if system:
            for line in system.splitlines():
                if line.startswith("Current Workspace Directory:"):
                    paths.append(line.split(":", 1)[1].strip())
                elif line.startswith("Home Directory:"):
                    home = line.split(":", 1)[1].strip()
                    match = _HOME_RE.match(
                        home if home.endswith(("/", "\\")) else home + "/"
                    )
                    if match:
                        self._learn_user(match.group(2))
        for path in paths:
            self._learn_workspace(path)
            match = _HOME_RE.search(path)
            if match:
                self._learn_user(match.group(2))

    def _learn_workspace(self, path: str) -> None:
        path = (path or "").strip().rstrip("/\\")
        if len(path) < 4 or path.replace("\\", "/") in self._workspaces:
            return
        alias = f"/workspace/project{len(self._workspaces) + 1}"
        self._workspaces[path.replace("\\", "/")] = alias
        for spelling in _path_spellings(path):
            self._workspace_spellings.append((spelling, alias))
        self._workspace_spellings.sort(key=lambda item: len(item[0]), reverse=True)
        name = re.split(r"[\\/]", path)[-1]
        if len(name) >= 4 and name.lower() not in _COMMON_WORDS:
            self._add_token(name, "project", "project")
        self.forget_texts()

    def _learn_user(self, name: str) -> None:
        if (
            len(name) >= 3
            and name.lower() not in _GENERIC_USERS
            and name not in self._users
        ):
            self._users.add(name)
            if len(name) >= _MIN_WORD_TOKEN and name.lower() not in _COMMON_WORDS:
                self._token_rules.append(
                    (_bounded(name, word=True), "username", "user")
                )
                self._remember("username", name.lower(), "user")
            self.forget_texts()

    # --- the rules -------------------------------------------------------------------

    def _secrets(self, text: str) -> str:
        def counted(category: str, replacement: str):
            def apply(match: re.Match) -> str:
                self._count(category, match.group(0), replacement)
                return replacement

            return apply

        text = _replace_private_keys(
            text,
            lambda key: (self._count("private_key", key, PRIVATE_KEY), PRIVATE_KEY)[1],
        )
        text = _replace_with_boundary(text, _JWT_RE, counted("secret", SECRET))
        text = _replace_with_boundary(
            text,
            _BEARER_RE,
            lambda m: (
                self._count("secret", m.group(0), f"Bearer {SECRET}"),
                f"Bearer {SECRET}",
            )[1],
        )
        text = _replace_basic_auth(
            text,
            lambda full, prefix: (
                self._count("secret", full, f"{prefix}{SECRET}"),
                f"{prefix}{SECRET}",
            )[1],
        )
        text = _replace_auth_scheme(
            text,
            lambda full, prefix: (
                self._count("secret", full, f"{prefix}{SECRET}"),
                f"{prefix}{SECRET}",
            )[1],
        )
        text = _replace_digest_auth(
            text,
            lambda full, prefix: (
                self._count("secret", full, f"{prefix}{SECRET}"),
                f"{prefix}{SECRET}",
            )[1],
        )
        text = _replace_cookie_headers(
            text,
            lambda full, prefix: (
                self._count("secret", full, f"{prefix}{SECRET}"),
                f"{prefix}{SECRET}",
            )[1],
        )
        for pattern in _KEY_SHAPES:
            text = _replace_with_boundary(text, pattern, counted("secret", SECRET))

        def env_line(m: re.Match) -> str:
            prefix, val = m.group(1), m.group(3)
            if _PLACEHOLDER_RE.match(val):
                return m.group(0)
            # Generic *_KEY env names (e.g. SORT_KEY=created_at) only redact
            # when the value actually looks like a secret.
            if not _STRONG_ENV_NAME_RE.search(prefix) and not _looks_secret(val):
                return m.group(0)
            self._count("secret", val, SECRET)
            return f"{prefix}{m.group(2)}{SECRET}{m.group(4)}"

        def quoted(prefix: str, open_q: str, val: str, close_q: str) -> Optional[str]:
            if _PLACEHOLDER_RE.match(val) or not _looks_secret(val):
                return None
            self._count("secret", val, SECRET)
            return f"{prefix}{open_q}{SECRET}{close_q}"

        def bare(m: re.Match) -> str:
            if not _looks_secret(m.group(2)):
                return m.group(0)
            self._count("secret", m.group(2), SECRET)
            return f"{m.group(1)}{SECRET}"

        def url_credentials(m: re.Match) -> str:
            scheme, user, password, single = m.groups()
            if single is not None:
                # Preserve conventional ssh/git clone user ``git@host``.
                if single.lower() == "git":
                    return m.group(0)
                if not _looks_secret(single):
                    return m.group(0)
                replacement = f"{scheme}{SECRET}@"
            else:
                if user == "" and password == "":
                    return m.group(0)
                if password == "" and user.lower() == "git":
                    return m.group(0)
                if user == "":
                    replacement = f"{scheme}:{SECRET}@"
                else:
                    replacement = (
                        f"{scheme}user:{SECRET}@" if password else f"{scheme}{SECRET}:@"
                    )
            self._count("secret", m.group(0), replacement)
            return replacement

        def url_param(m: re.Match) -> str:
            self._count("secret", m.group(0), f"{m.group(1)}{SECRET}")
            return f"{m.group(1)}{SECRET}"

        text = _ENV_LINE_RE.sub(env_line, text)
        text = _replace_quoted_pairs(text, quoted)
        text = _replace_with_boundary(text, _BARE_PAIR_RE, bare)
        text = _URL_CREDENTIALS_RE.sub(url_credentials, text)
        text = _URL_KEY_PARAM_RE.sub(url_param, text)
        return text

    def _paths(self, text: str) -> str:
        for spelling, alias in self._workspace_spellings:
            if spelling in text:
                # Keep the spelling's separator style for what follows the root.
                replacement = (
                    alias.replace("/", "\\\\")
                    if "\\\\" in spelling
                    else (alias.replace("/", "\\") if "\\" in spelling else alias)
                )
                pattern = re.compile(
                    rf"{re.escape(spelling)}(?=$|[\\/:\s\"',);\]}}?#])"
                )

                def _replace_ws(
                    m: re.Match, spelling=spelling, replacement=replacement
                ) -> str:
                    self._count("workspace", spelling, replacement)
                    return replacement

                text = pattern.sub(_replace_ws, text)

        def home(m: re.Match) -> str:
            name = m.group(2)
            if name.lower() in _GENERIC_USERS:
                return m.group(0)
            self._learn_user_late(name)
            self._count("home", m.group(0), f"{m.group(1)}user")
            return f"{m.group(1)}user"

        return _HOME_RE.sub(home, text)

    def _learn_user_late(self, name: str) -> None:
        # A home path met in the text (not in the system prompt): learn the name
        # and drop cached texts so subsequent occurrences are anonymized too.
        if (
            len(name) >= 3
            and name.lower() not in _GENERIC_USERS
            and name not in self._users
        ):
            self._users.add(name)
            if len(name) >= _MIN_WORD_TOKEN and name.lower() not in _COMMON_WORDS:
                self._token_rules.append(
                    (_bounded(name, word=True), "username", "user")
                )
                self._remember("username", name.lower(), "user")
            self.forget_texts()

    def _tokens(self, text: str) -> str:
        # E-mail addresses first, so an identity token inside one is not split.
        def email(m: re.Match) -> str:
            local, domain = m.group(1), m.group(2).lower()
            if (
                local.lower() == "git"
                or re.match(r"^example\.(?:com|org|net)$", domain)
                or domain.endswith(".example")
            ):
                return m.group(0)
            pseudonym = self._email_pseudonym(m.group(0).lower())
            self._count("email", m.group(0), pseudonym)
            return pseudonym

        text = _EMAIL_RE.sub(email, text)
        for pattern, category, pseudonym in self._token_rules:

            def token(m: re.Match, category=category, pseudonym=pseudonym) -> str:
                replacement = _like_case(m.group(0), pseudonym)
                self._count(category, m.group(0), replacement)
                return replacement

            text = pattern.sub(token, text)
        return text

    def _numbers(self, text: str) -> str:
        def ipv4(m: re.Match) -> str:
            octets = [int(g) for g in m.groups()]
            original = m.group(0)
            if (
                any(o > 255 for o in octets)
                or octets[0] in (0, 127)
                or octets == [255, 255, 255, 255]
            ):
                return original
            before = text[max(0, m.start() - 8) : m.start()].lower()
            if re.search(r"(?:\bv|version\s?)$", before):
                return original
            pseudonym = self._pseudonym(
                "ip",
                original,
                lambda n: f"192.0.2.{n}" if n < 255 else f"198.51.100.{n % 254 + 1}",
            )
            self._count("ip", original, pseudonym)
            return pseudonym

        def ipv6(m: re.Match) -> str:
            original = m.group(1)
            groups = [g for g in original.split(":") if g]
            if (
                original in ("::1", "::")
                or ("::" not in original and len(groups) < 8)
                or ("::" in original and len(groups) < 2)
                or not re.search(r"[A-Fa-f]|::", original)
            ):
                return original
            pseudonym = self._pseudonym(
                "ip", original.lower(), lambda n: f"2001:db8::{n:x}"
            )
            self._count("ip", original, pseudonym)
            return pseudonym

        def pesel(m: re.Match) -> str:
            if not _pesel_valid(m.group(1)):
                return m.group(0)
            self._count("pesel", m.group(1), "[PESEL]")
            return "[PESEL]"

        def iban(m: re.Match) -> str:
            if not _iban_valid(m.group(1)):
                return m.group(0)
            self._count("iban", m.group(1), "[IBAN]")
            return "[IBAN]"

        def card(m: re.Match) -> str:
            digits = re.sub(r"\D", "", m.group(1))
            if len(digits) not in (15, 16) or not _luhn_valid(digits):
                return m.group(0)
            self._count("card", m.group(1), "[CARD]")
            return "[CARD]"

        def phone(m: re.Match) -> str:
            self._count("phone", m.group(0), "+00 000 000 000")
            return "+00 000 000 000"

        text = _IPV4_RE.sub(ipv4, text)
        text = _IPV6_RE.sub(ipv6, text)
        text = _IBAN_RE.sub(iban, text)
        text = _CARD_RE.sub(card, text)
        text = _PESEL_RE.sub(pesel, text)
        text = _PHONE_RE.sub(phone, text)
        return text

    # --- the public surface ----------------------------------------------------------

    def text(self, value: str) -> str:
        """One string, anonymized. Repeated strings (a long history) are cached."""
        if not value:
            return value
        cached = self._cache.get(value)
        if cached is not None:
            return cached
        result = self._numbers(self._tokens(self._paths(self._secrets(value))))
        # Bounded by text held, not by entries: tool results are whole files.
        if self._cache_chars + len(value) > _CACHE_CHARS:
            self._cache.clear()
            self._cache_chars = 0
        self._cache[value] = result
        self._cache_chars += len(value)
        return result

    def forget_texts(self) -> None:
        """Drop the cached texts (the export calls it between tasks; pseudonyms stay)."""
        self._cache.clear()
        self._cache_chars = 0

    def value(self, value: Any, key: Optional[str] = None) -> Any:
        """Every string value in a JSON-like value anonymized; a new value.

        Keys are structure (schema property names, argument names), not
        content, and stay as they are: a tool's parameter and the argument a
        call passes for it must keep matching. When a string value sits under a
        secret-named key (e.g. ``{"password": "..."}``), it is redacted.
        """
        if isinstance(value, str):
            if (
                key is not None
                and _SECRET_FIELD_RE.match(key)
                and value
                and value.lower() not in _SCHEMA_TYPE_WORDS
                and not _PLACEHOLDER_RE.match(value)
                and value != SECRET
            ):
                self._count("secret", value, SECRET)
                return SECRET
            return self.text(value)
        if isinstance(value, list):
            return [self.value(item) for item in value]
        if isinstance(value, dict):
            return {k: self.value(v, key=k) for k, v in value.items()}
        return value

    def tools(self, tools: Any) -> Any:
        """Tool definitions anonymized, every tool name kept.

        The calls in the samples name the tools as the model called them; a
        renamed definition would teach the student to call a tool that is not
        offered. A term inside an MCP tool name therefore stays visible.
        """
        cleaned = self.value(tools)
        if isinstance(tools, list) and isinstance(cleaned, list):
            for original, copy in zip(tools, cleaned):
                if not isinstance(original, dict):
                    continue
                if (
                    isinstance(original.get("function"), dict)
                    and "name" in original["function"]
                ):
                    copy["function"]["name"] = original["function"]["name"]
                if "name" in original:
                    copy["name"] = original["name"]
        return cleaned

    def arguments(self, raw: str) -> str:
        """Tool call arguments: parsed and re-serialized only when something changed.

        A JSON escape in the raw text (a Windows path as ``C:\\\\Users``) is matched
        on the decoded value, so it is found whatever the escaping.
        """
        try:
            parsed = json.loads(raw)
        except (ValueError, TypeError, RecursionError):
            return self.text(raw)
        cleaned = self.value(parsed)
        if cleaned == parsed:
            return raw
        return json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"))

    def report(self) -> list[dict]:
        """Every replacement made: category, original, replacement, count (most frequent first)."""
        rows = [
            {
                "category": category,
                "original": original,
                "replacement": replacement,
                "count": count,
            }
            for (category, original, replacement), count in self.audit.items()
        ]
        rows.sort(key=lambda row: (row["category"], -row["count"], row["original"]))
        return rows


def _replace_private_keys(text: str, replace: Callable[[str], str]) -> str:
    """``text`` with every PEM private key block replaced by ``replace(block)``.

    The same blocks as the pattern ``BEGIN ... PRIVATE KEY-----`` + lazy body
    + ``-----END ... PRIVATE KEY-----`` found, in linear time: from the first
    BEGIN line, the block runs to the first END line after it; with no END
    line after a BEGIN line there is none after a later one either, so the
    search stops there.
    """
    out: list[str] = []
    pos = 0
    while (begin := _PRIVATE_KEY_BEGIN_RE.search(text, pos)) is not None:
        end = _PRIVATE_KEY_END_RE.search(text, begin.end())
        if end is None:
            # Unclosed private key block: redact from BEGIN through EOF so key
            # material never leaks when output was truncated mid-key.
            out.append(text[pos : begin.start()])
            out.append(replace(text[begin.start() :]))
            pos = len(text)
            break
        out.append(text[pos : begin.start()])
        out.append(replace(text[begin.start() : end.end()]))
        pos = end.end()
    if not out:
        return text
    out.append(text[pos:])
    return "".join(out)


def _trailing_ones(n: int) -> int:
    """Number of trailing 1-bits in ``n`` (capped to avoid huge bitshifts)."""
    d = 0
    while (n & 1) and d < _MAX_JSON_ESCAPE_DEPTH:
        d += 1
        n >>= 1
    return d


def _close_params(depth: int) -> tuple[int, int]:
    """Return ``(modulus, remainder)`` matching an unescaped quote at ``depth``."""
    return 1 << (depth + 1), (1 << depth) - 1


def _count_backslashes_before(text: str, index: int) -> int:
    count = 0
    pos = index - 1
    while pos >= 0 and text[pos] == "\\":
        count += 1
        pos -= 1
    return count


def _is_json_like_opener(text: str, before_pos: int) -> bool:
    """True when the quote opening at ``before_pos`` looks like a JSON string value."""
    pos = before_pos - 1
    while pos >= 0 and text[pos] in (" ", "\t"):
        pos -= 1
    if pos < 0:
        return True
    return text[pos] in (":", ",", "[", "{", "=")


class _QuoteTracker:
    """Monotonic O(n) tracker of enclosing ``"`` JSON-string nesting depth."""

    def __init__(self, text: str) -> None:
        self._text = text
        self._pos = 0
        self._bs = 0
        # Entries are (depth_d, is_json_like).
        self._stack: list[tuple[int, bool]] = []

    def advance_to(self, target: int) -> None:
        text = self._text
        i = self._pos
        bs = self._bs
        stack = self._stack
        while i < target:
            ch = text[i]
            if ch in ("\r", "\n"):
                stack.clear()
                bs = 0
            elif ch == "\\":
                bs += 1
            elif ch == '"':
                if stack:
                    top_d, _ = stack[-1]
                    mod, rem = _close_params(top_d)
                    if bs % mod == rem:
                        stack.pop()
                    elif top_d + 1 < _MAX_JSON_ESCAPE_DEPTH:
                        in_mod, in_rem = _close_params(top_d + 1)
                        if bs % in_mod == in_rem:
                            stack.append(
                                (top_d + 1, _is_json_like_opener(text, i - bs))
                            )
                else:
                    stack.append(
                        (_trailing_ones(bs), _is_json_like_opener(text, i - bs))
                    )
                bs = 0
            else:
                bs = 0
            i += 1
        self._pos = i
        self._bs = bs

    def skip_to(self, target: int) -> None:
        """Advance cursor past a redacted slice without re-parsing inner quotes."""
        self._pos = target
        self._bs = 0

    def context_at(self, start: int) -> tuple[str | None, int]:
        """Return ``(outer_quote_char, outer_depth)`` for a header starting at ``start``."""
        self.advance_to(start)
        if start > 0 and self._text[start - 1] == "'":
            return "'", 0
        if start > 0 and self._text[start - 1] == '"':
            return '"', _trailing_ones(_count_backslashes_before(self._text, start - 1))
        for depth, is_json_like in reversed(self._stack):
            if is_json_like:
                return '"', depth
        return None, -1

    def enclosing_json_depth_for_key(
        self, key_quote: str | None, key_depth: int
    ) -> int:
        """Top enclosing JSON-like ``"`` depth for a keyed header, excluding the key frame when nested."""
        stack = self._stack
        top_idx = len(stack) - 1
        if key_quote == '"' and top_idx >= 1 and stack[top_idx][0] == key_depth:
            top_idx -= 1
        for i in range(top_idx, -1, -1):
            depth, is_json_like = stack[i]
            if is_json_like:
                return depth
        return -1


def _is_outer_close(
    ch: str, bs: int, outer_quote: str | None, outer_depth: int
) -> tuple[bool, int]:
    """Return ``(is_close, backup_backslashes)`` for ``ch`` preceded by ``bs`` backslashes."""
    if outer_quote is None or ch != outer_quote:
        return False, 0
    if outer_quote == "'":
        return (bs % 2 == 0), 0
    mod, rem = _close_params(outer_depth)
    if bs % mod == rem:
        return True, rem
    return False, 0


def _is_inner_quote_delimiter(
    bs: int, quote_char: str, outer_quote: str | None, outer_depth: int
) -> bool:
    if quote_char == "'":
        return bs % 2 == 0
    if outer_quote == '"':
        inner_depth = outer_depth + 1
        mod, rem = _close_params(inner_depth)
        return bs % mod == rem
    return bs % 2 == 0


def _scan_quoted_digest_value(
    text: str,
    start: int,
    quote_char: str,
    outer_quote: str | None,
    outer_depth: int,
) -> int:
    """Return index just past the closing quote of a Digest quoted-string value."""
    n = len(text)
    i = start
    bs = 0
    while i < n:
        ch = text[i]
        if ch in ("\r", "\n"):
            return i
        if ch == "\\":
            bs += 1
            i += 1
            continue
        if ch == quote_char or (outer_quote is not None and ch == outer_quote):
            is_close, backup = _is_outer_close(ch, bs, outer_quote, outer_depth)
            if is_close:
                return i - backup
            if ch == quote_char and _is_inner_quote_delimiter(
                bs, quote_char, outer_quote, outer_depth
            ):
                return i + 1
        bs = 0
        i += 1
    return n


def _scan_digest_params_end(
    text: str, start: int, outer_quote: str | None, outer_depth: int
) -> int:
    """Scan a Digest Authorization parameter list linearly and return its end index."""
    n = len(text)
    i = start
    parsed_any = False
    while i < n:
        while i < n and text[i] in (" ", "\t"):
            i += 1
        if i >= n or text[i] in ("\r", "\n"):
            break
        if outer_quote is not None and text[i] == outer_quote:
            is_close, backup = _is_outer_close(text[i], 0, outer_quote, outer_depth)
            if is_close:
                i -= backup
                break
        name_match = _DIGEST_PARAM_NAME_RE.match(text, i)
        if name_match is None:
            if not parsed_any:
                # Fallback single non-whitespace token (e.g. Authorization: Digest <tok>).
                bs = 0
                while i < n and text[i] not in (" ", "\t", "\r", "\n"):
                    if text[i] == "\\":
                        bs += 1
                        i += 1
                        continue
                    is_nl, nl_backup = _is_escaped_newline(text[i], bs, outer_depth)
                    if is_nl:
                        i -= nl_backup
                        break
                    if outer_quote is not None and text[i] == outer_quote:
                        is_close, backup = _is_outer_close(
                            text[i], bs, outer_quote, outer_depth
                        )
                        if is_close:
                            i -= backup
                            break
                    bs = 0
                    i += 1
                parsed_any = i > start
            break
        i = name_match.end()
        parsed_any = True
        while i < n and text[i] in (" ", "\t"):
            i += 1
        if i < n and text[i] == "=":
            i += 1
            while i < n and text[i] in (" ", "\t"):
                i += 1
            if i < n:
                # Check for optional JSON-escaped quote prefix before value quote.
                bs_start = i
                while i < n and text[i] == "\\":
                    i += 1
                if i < n and text[i] in ('"', "'"):
                    q = text[i]
                    is_close, backup = _is_outer_close(
                        q, i - bs_start, outer_quote, outer_depth
                    )
                    if is_close:
                        i -= backup
                        break
                    i = _scan_quoted_digest_value(
                        text, i + 1, q, outer_quote, outer_depth
                    )
                else:
                    i = bs_start
                    bs = 0
                    while i < n and text[i] not in (",", " ", "\t", "\r", "\n", ";"):
                        if text[i] == "\\":
                            bs += 1
                            i += 1
                            continue
                        is_nl, nl_backup = _is_escaped_newline(text[i], bs, outer_depth)
                        if is_nl:
                            i -= nl_backup
                            break
                        if outer_quote is not None and text[i] == outer_quote:
                            is_close, backup = _is_outer_close(
                                text[i], bs, outer_quote, outer_depth
                            )
                            if is_close:
                                i -= backup
                                break
                        bs = 0
                        i += 1
        ws_pos = i
        while ws_pos < n and text[ws_pos] in (" ", "\t"):
            ws_pos += 1
        if ws_pos < n and text[ws_pos] == ",":
            i = ws_pos + 1
            continue
        break
    return i


def _is_escaped_newline(ch: str, bs: int, outer_depth: int) -> tuple[bool, int]:
    """Return ``(is_newline, backup_bs)`` for JSON-escaped ``\\r``/``\\n``."""
    if ch not in ("r", "n") or bs <= 0:
        return False, 0
    if outer_depth <= 0:
        return (bs % 2 == 1), 1
    step = 1 << outer_depth
    if bs % (step << 1) == step:
        return True, step
    return False, 0


def _is_header_boundary(text: str, pos: int, outer_depth: int) -> bool:
    """True at start-of-string, after non-word char, or after JSON-escaped \\r/\\n."""
    if pos == 0:
        return True
    prev = text[pos - 1]
    if not (prev.isalnum() or prev == "_"):
        return True
    if prev in ("r", "n"):
        bs = _count_backslashes_before(text, pos - 1)
        is_nl, _ = _is_escaped_newline(prev, bs, outer_depth)
        return is_nl
    return False


def _header_value_context(
    tracker: _QuoteTracker, match: re.Match
) -> tuple[str | None, int]:
    """Return ``(outer_quote, outer_depth)`` for an Authorization header value."""
    val_q = match.group("val_q")
    if val_q is not None:
        tracker.advance_to(match.end())
        val_bs = match.group("val_bs") or ""
        return val_q, _trailing_ones(len(val_bs)) if val_q == '"' else 0
    return tracker.context_at(match.start())


def _replace_with_boundary(
    text: str,
    pattern: re.Pattern,
    replace: Callable[[re.Match], str],
) -> str:
    """Apply ``pattern`` only where ``_is_header_boundary`` holds at match start."""
    out: list[str] = []
    emit_pos = 0
    search_pos = 0
    tracker: Optional[_QuoteTracker] = None
    while (match := pattern.search(text, search_pos)) is not None:
        if tracker is None:
            tracker = _QuoteTracker(text)
        _, outer_depth = tracker.context_at(match.start())
        if not _is_header_boundary(text, match.start(), outer_depth):
            search_pos = match.end()
            tracker.advance_to(search_pos)
            continue
        out.append(text[emit_pos : match.start()])
        out.append(replace(match))
        emit_pos = search_pos = match.end()
        tracker.advance_to(search_pos)
    if not out:
        return text
    out.append(text[emit_pos:])
    return "".join(out)


def _replace_basic_auth(text: str, replace: Callable[[str, str], str]) -> str:
    out: list[str] = []
    emit_pos = 0
    search_pos = 0
    tracker = _QuoteTracker(text)
    while (match := _BASIC_AUTH_RE.search(text, search_pos)) is not None:
        _, outer_depth = tracker.context_at(match.start())
        if not _is_header_boundary(text, match.start(), outer_depth):
            search_pos = match.end()
            tracker.advance_to(search_pos)
            continue
        out.append(text[emit_pos : match.start()])
        out.append(replace(match.group(0), match.group(1)))
        emit_pos = search_pos = match.end()
        tracker.skip_to(search_pos)
    if not out:
        return text
    out.append(text[emit_pos:])
    return "".join(out)


def _replace_auth_scheme(text: str, replace: Callable[[str, str], str]) -> str:
    out: list[str] = []
    emit_pos = 0
    search_pos = 0
    n = len(text)
    tracker = _QuoteTracker(text)
    while (match := _AUTH_SCHEME_PREFIX_RE.search(text, search_pos)) is not None:
        _, boundary_depth = tracker.context_at(match.start())
        if not _is_header_boundary(text, match.start(), boundary_depth):
            search_pos = match.end()
            tracker.advance_to(search_pos)
            continue
        outer_quote, outer_depth = _header_value_context(tracker, match)
        i = match.end()
        bs = 0
        while i < n:
            ch = text[i]
            if ch in (" ", "\t", "\r", "\n"):
                break
            if ch == "\\":
                bs += 1
                i += 1
                continue
            is_nl, nl_backup = _is_escaped_newline(ch, bs, outer_depth)
            if is_nl:
                i -= nl_backup
                break
            if outer_quote is not None and ch == outer_quote:
                is_close, backup = _is_outer_close(ch, bs, outer_quote, outer_depth)
                if is_close:
                    i -= backup
                    break
            bs = 0
            i += 1
        if i <= match.end():
            search_pos = match.end()
            tracker.skip_to(search_pos)
            continue
        out.append(text[emit_pos : match.start()])
        out.append(replace(text[match.start() : i], match.group(1)))
        emit_pos = search_pos = i
        tracker.skip_to(search_pos)
    if not out:
        return text
    out.append(text[emit_pos:])
    return "".join(out)


def _replace_quoted_pairs(
    text: str, replace: Callable[[str, str, str, str], Optional[str]]
) -> str:
    """Replace quoted secret key/value pairs up to ``_MAX_JSON_ESCAPE_DEPTH``."""
    out: list[str] = []
    emit_pos = 0
    search_pos = 0
    n = len(text)
    tracker = _QuoteTracker(text)
    while (match := _QUOTED_PAIR_PREFIX_RE.search(text, search_pos)) is not None:
        outer_quote, outer_depth = tracker.context_at(match.start("key"))
        if not _is_header_boundary(text, match.start("key"), outer_depth):
            search_pos = match.end()
            tracker.advance_to(search_pos)
            continue
        prefix, open_q = match.group("prefix"), match.group("open_q")
        quote_char = open_q[-1]
        open_bs = len(open_q) - 1
        val_depth = _trailing_ones(open_bs) if quote_char == '"' else 0
        single_parity = open_bs % 2
        alt_quote = "'" if quote_char == '"' else '"'
        start = match.end()
        i = start
        bs = 0
        has_sep = False
        saw_alt_quote = False
        val_end = -1
        close_end = -1
        hit_outer_close = False
        while i < n:
            ch = text[i]
            if ch in ("\r", "\n"):
                break
            if ch == "\\":
                bs += 1
                i += 1
                continue
            if ch in (":", "="):
                has_sep = True
            if ch == alt_quote:
                saw_alt_quote = True
            if quote_char == '"' and ch == '"':
                is_close, backup = _is_outer_close(ch, bs, '"', val_depth)
                if is_close:
                    val_end = i - backup
                    close_end = i + 1
                    break
                if outer_quote == '"' and outer_depth < val_depth:
                    is_outer, _ = _is_outer_close(ch, bs, outer_quote, outer_depth)
                    if is_outer:
                        hit_outer_close = True
                        break
            elif quote_char == "'":
                if outer_quote == '"' and ch == '"':
                    is_outer, _ = _is_outer_close(ch, bs, outer_quote, outer_depth)
                    if is_outer:
                        hit_outer_close = True
                        break
                if ch == "'" and bs % 2 == single_parity:
                    backup = min(bs, open_bs) if single_parity == 1 else 0
                    val_end = i - backup
                    close_end = i + 1
                    break
            bs = 0
            i += 1
        if close_end != -1 and close_end < n and _SIBLING_KEY_RE.match(text, close_end):
            val = text[start:val_end]
            trimmed = val.rstrip(" \t")
            if trimmed.endswith(","):
                # Unclosed quote before a sibling key, e.g. password: "abc12345, "other": "keep".
                val_only = trimmed[:-1].rstrip(" \t")
                tail = val[len(val_only) :]
                if len(val_only) >= 6:
                    replacement = replace(prefix, open_q, val_only, tail)
                    if replacement is not None:
                        out.append(text[emit_pos : match.start()])
                        out.append(replacement)
                        emit_pos = search_pos = val_end
                        tracker.skip_to(search_pos)
                        continue
                search_pos = val_end
                tracker.advance_to(search_pos)
                continue
        if close_end != -1:
            val = text[start:val_end]
            close_q = text[val_end:close_end]
            if len(val) >= 6:
                replacement = replace(prefix, open_q, val, close_q)
                if replacement is not None:
                    out.append(text[emit_pos : match.start()])
                    out.append(replacement)
                    emit_pos = search_pos = close_end
                    tracker.skip_to(search_pos)
                    continue
            search_pos = close_end if not has_sep else match.end()
        elif hit_outer_close:
            search_pos = match.end() if has_sep else i
        elif i >= n and not saw_alt_quote:
            search_pos = n
        else:
            search_pos = i if not has_sep else match.end()
        tracker.advance_to(search_pos)
    if not out:
        return text
    out.append(text[emit_pos:])
    return "".join(out)


def _replace_digest_auth(text: str, replace: Callable[[str, str], str]) -> str:
    out: list[str] = []
    emit_pos = 0
    search_pos = 0
    tracker = _QuoteTracker(text)
    while (match := _DIGEST_AUTH_PREFIX_RE.search(text, search_pos)) is not None:
        _, boundary_depth = tracker.context_at(match.start())
        if not _is_header_boundary(text, match.start(), boundary_depth):
            search_pos = match.end()
            tracker.advance_to(search_pos)
            continue
        outer_quote, outer_depth = _header_value_context(tracker, match)
        end = _scan_digest_params_end(text, match.end(), outer_quote, outer_depth)
        if end <= match.end():
            search_pos = match.end()
            tracker.skip_to(search_pos)
            continue
        out.append(text[emit_pos : match.start()])
        out.append(replace(text[match.start() : end], match.group(1)))
        emit_pos = search_pos = end
        tracker.skip_to(search_pos)
    if not out:
        return text
    out.append(text[emit_pos:])
    return "".join(out)


def _replace_cookie_headers(text: str, replace: Callable[[str, str], str]) -> str:
    out: list[str] = []
    emit_pos = 0
    search_pos = 0
    n = len(text)
    tracker = _QuoteTracker(text)
    while (match := _COOKIE_HEADER_PREFIX_RE.search(text, search_pos)) is not None:
        outer_quote, outer_depth = tracker.context_at(match.start())
        if not _is_header_boundary(text, match.start(), outer_depth):
            search_pos = match.end()
            tracker.advance_to(search_pos)
            continue
        enclosing_json_depth = tracker.enclosing_json_depth_for_key(
            outer_quote, outer_depth
        )
        val_quote = outer_quote
        val_depth = outer_depth
        val_q = match.group("val_q")
        if val_q is not None:
            val_bs_len = len(match.group("val_bs") or "")
            has_close_q = match.group("close_q") is not None
            if not has_close_q:
                is_outer, _ = _is_outer_close(
                    val_q, val_bs_len, outer_quote, outer_depth
                )
                if is_outer:
                    # Empty header inside a quoted string, e.g. {"a": "Cookie: "}.
                    search_pos = match.start("val_q") - val_bs_len
                    tracker.advance_to(search_pos)
                    continue
            tracker.advance_to(match.end())
            val_quote = val_q
            val_depth = _trailing_ones(val_bs_len) if val_q == '"' else 0
            if has_close_q:
                if val_quote == '"':
                    outer_quote = val_quote
                    outer_depth = val_depth
                else:
                    # Keep only the enclosing JSON string depth (strictly below the
                    # key's quote frame when nested) so inner `\"` in a single-quoted
                    # value does not stop redaction while unclosed values still stop at `"`.
                    outer_quote = '"' if enclosing_json_depth >= 0 else None
                    outer_depth = enclosing_json_depth
        i = match.end()
        bs = 0
        while i < n:
            ch = text[i]
            if ch in ("\r", "\n"):
                break
            if ch == "\\":
                bs += 1
                i += 1
                continue
            is_nl, nl_backup = _is_escaped_newline(ch, bs, outer_depth)
            if is_nl:
                i -= nl_backup
                break
            if val_quote is not None and ch == val_quote:
                is_close, backup = _is_outer_close(ch, bs, val_quote, val_depth)
                if is_close:
                    i -= backup
                    break
            if (
                outer_quote is not None
                and ch == outer_quote
                and (outer_quote != val_quote or outer_depth < val_depth)
            ):
                is_outer, backup = _is_outer_close(ch, bs, outer_quote, outer_depth)
                if is_outer:
                    i -= backup
                    break
            bs = 0
            i += 1
        if i <= match.end():
            search_pos = match.end()
            tracker.skip_to(search_pos)
            continue
        out.append(text[emit_pos : match.start()])
        out.append(replace(text[match.start() : i], match.group(1)))
        emit_pos = search_pos = i
        tracker.skip_to(search_pos)
    if not out:
        return text
    out.append(text[emit_pos:])
    return "".join(out)


def redact_secrets(text: str) -> str:
    """Rule 1 alone: the secrets of ``text`` replaced, nothing else touched."""
    return Anonymizer()._secrets(text)
