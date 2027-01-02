"""Authentik OAuth2 client for PKCE authorization code flow."""

import hashlib
import base64
import secrets
from contextlib import asynccontextmanager
from typing import Optional, Dict, Any
from urllib.parse import urlencode

import httpx

from config.settings import settings
from config.auth import (
    FrontChannel,
    front_channel,
    get_authentik_groups_url,
    get_authentik_token_url,
    get_authentik_userinfo_url,
    get_back_channel_host_header,
)


# Explicit timeouts for the Authentik back channel (token / userinfo). httpx's
# default (5 s everywhere) would leave a hung Authentik blocking the sign-in
# request for the client's whole patience; instead: fail fast on connect, and
# give the actual token/userinfo call reasonable room. No automatic retry:
# both calls are one side of a user-facing redirect flow (the code exchange
# consumes a single-use authorization code — replaying it fails with
# `invalid_grant`), so a retry would not help; the browser flow surfaces the
# error and the user can sign in again.
AUTHENTIK_TIMEOUT = httpx.Timeout(connect=5.0, read=15.0, write=5.0, pool=5.0)

_shared_client: Optional[httpx.AsyncClient] = None


def init_http_client() -> None:
    """Create the lifespan-managed shared Authentik ``httpx.AsyncClient``."""
    global _shared_client
    if _shared_client is None or _shared_client.is_closed:
        _shared_client = httpx.AsyncClient(timeout=AUTHENTIK_TIMEOUT)


async def close_http_client() -> None:
    """Close the shared Authentik client at shutdown."""
    global _shared_client
    if _shared_client is not None:
        await _shared_client.aclose()
        _shared_client = None


@asynccontextmanager
async def _http_client():
    if _shared_client is not None and not _shared_client.is_closed:
        yield _shared_client
        return
    async with httpx.AsyncClient(timeout=AUTHENTIK_TIMEOUT) as client:
        yield client


def _back_channel_headers(extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    """Headers for server-to-server Authentik calls, including the brand ``Host``.

    Authentik routes to its OAuth/OIDC endpoints by Host header, so back-channel
    requests (which connect to the internal service name) must present the public
    front-channel host or Authentik 404s. See ``config.auth`` for the full why.
    """
    headers: Dict[str, str] = dict(extra or {})
    host = get_back_channel_host_header()
    if host:
        headers["Host"] = host
    return headers


def generate_pkce_pair() -> tuple[str, str]:
    """Generate a PKCE code verifier and code challenge."""
    code_verifier = (
        base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")
    )
    code_challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(code_verifier.encode()).digest())
        .decode()
        .rstrip("=")
    )
    return code_verifier, code_challenge


def get_authorize_url(
    state: str,
    code_challenge: str,
    auth_redirect: str,
    front: Optional[FrontChannel] = None,
) -> str:
    """Build the Authentik authorization URL for the OAuth2 flow.

    ``front`` is the round trip for the browser being sent (see
    ``config.auth.front_channel``); the configured one when omitted.
    """
    front = front or front_channel()
    params = {
        "client_id": settings.authentik_client_id,
        "response_type": "code",
        "redirect_uri": front.redirect_uri,
        "scope": "openid profile email",
        "state": state,
        "code_challenge": code_challenge,
        "code_challenge_method": "S256",
    }
    return f"{front.authorize_url}?{urlencode(params)}"


async def exchange_code_for_tokens(
    code: str,
    code_verifier: str,
    redirect_uri: Optional[str] = None,
) -> Dict[str, Any]:
    """Exchange an authorization code for tokens using PKCE.

    ``redirect_uri`` is the one the authorization request carried, as OAuth
    requires (RFC 6749, 4.1.3); the configured one when omitted.
    """
    async with _http_client() as client:
        token_data = {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": redirect_uri or settings.authentik_redirect_uri,
            "client_id": settings.authentik_client_id,
            "code_verifier": code_verifier,
        }
        # Include client_secret for confidential OAuth clients
        if settings.authentik_client_secret:
            token_data["client_secret"] = settings.authentik_client_secret

        response = await client.post(
            get_authentik_token_url(),
            data=token_data,
            headers=_back_channel_headers(
                {"Content-Type": "application/x-www-form-urlencoded"}
            ),
        )
        response.raise_for_status()
        return response.json()


async def get_userinfo(access_token: str) -> Dict[str, Any]:
    """Fetch user info from Authentik using the access token."""
    async with _http_client() as client:
        response = await client.get(
            get_authentik_userinfo_url(),
            headers=_back_channel_headers({"Authorization": f"Bearer {access_token}"}),
        )
        response.raise_for_status()
        return response.json()


# Authentik's largest page (the tenant's pagination_max_page_size default).
GROUPS_PAGE_SIZE = 100


async def fetch_groups() -> list[Dict[str, Any]]:
    """Every Authentik group with its direct members (``users_obj``).

    Reads ``/api/v3/core/groups/`` page by page; Authentik answers
    ``pagination.next == 0`` on the last page.
    """
    groups: list[Dict[str, Any]] = []
    page = 1
    async with _http_client() as client:
        while page:
            response = await client.get(
                get_authentik_groups_url(),
                params={"page": page, "page_size": GROUPS_PAGE_SIZE},
                headers=_back_channel_headers(
                    {"Authorization": f"Bearer {settings.authentik_api_token}"}
                ),
            )
            response.raise_for_status()
            body = response.json()
            groups.extend(body["results"])
            page = body["pagination"]["next"]
    return groups
