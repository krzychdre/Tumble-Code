# OpenAI - ChatGPT Plus/Pro: OpenAI's documented sign-in for open-source clients

Status: implemented on `feat/openai-codex-official-signin`, unit-tested; not tried against a live ChatGPT account.

Related plans: `ai_plans/2026-12-21_14-13_provider-model-refresh.md`

## Touched files

- `src/integrations/openai-codex/oauth.ts`: the new sign-in (registration, ID token validation, refresh, revocation).
- `src/integrations/openai-codex/models.ts` (new): `GET /v1/models` for the settings picker.
- `src/integrations/openai-codex/rate-limits.ts`, `packages/types/src/providers/openai-codex-rate-limits.ts`,
  `webview-ui/src/components/settings/providers/OpenAICodexRateLimitDashboard.tsx` and their specs: deleted.
- `src/api/providers/openai-codex.ts`: public Responses API, no Codex headers, documented error codes, `maxRetries: 0`.
- `src/api/providers/responses-api/core.ts`: a `response.failed` event stops the stream with its error code.
- `src/core/webview/messageHandlers/cloudAuth.ts`, `packages/types/src/vscode-extension-host/cloudAuth.ts`:
  `requestOpenAiCodexModels` / `openAiCodexModels` replace the rate-limit message pair; sign-out reports revocation.
- `webview-ui/src/components/settings/providers/OpenAICodex.tsx`: "Continue with ChatGPT", "Using ChatGPT plan" with
  "Manage usage", picker narrowed to the account's models.
- `apps/cli/src/commands/auth/openai-codex.ts`, `apps/cli/src/main.ts`, `apps/cli/README.md`: CLI sign-in texts.
- `src/i18n/locales/*/common.json`, `webview-ui/src/i18n/locales/*/settings.json`: new strings in all 18 locales,
  rate-limit strings removed.
- `scripts/test-only-exports-allowlist.mjs`: the renamed message contracts.
- Specs: `src/integrations/openai-codex/__tests__/{oauth-fixtures.ts,oauth.signin.spec.ts,oauth.session.spec.ts}`,
  `src/api/providers/__tests__/openai-codex.spec.ts`, `src/core/webview/__tests__/webviewMessageHandler.spec.ts`,
  `webview-ui/src/components/settings/providers/__tests__/OpenAICodex.spec.tsx`,
  `apps/cli/src/commands/auth/__tests__/openai-codex.test.ts`, two snapshot files.

## Problem

The provider borrowed the Codex CLI's OAuth client id `app_EMoamEEZ73f0CkXaXp7hrann`, sent Codex-only parameters
(`codex_cli_simplified_flow`, `originator`) and called `https://chatgpt.com/backend-api/codex` and
`https://chatgpt.com/backend-api/wham/usage` with a `ChatGPT-Account-Id` header. OpenAI now documents ChatGPT plan
usage for open-source clients (preview), with its own registration and endpoint. Owner decision (2026-12-21): follow
the vendor's current API and keep no legacy mode.

## Vendor docs summary

Source: `https://developers.openai.com/siwc/token-sharing-open-source.md` and every page it links (sign-in,
profiles-and-sessions, models-and-inference, preview-limitations, errors-and-recovery, token-reference,
codex-app-server, self-hosted-vms, ui-ux-guidelines), plus `siwc/quickstart.md` and
`https://auth.openai.com/.well-known/openid-configuration`, fetched 2026-12-21.

- Eligibility, no approval: "This direct flow needs neither a client secret nor a partner API key." and "ChatGPT plan
  usage is available to all open-source partners and selected private clients." The repository is public under
  Apache-2.0.
- Registration: "Start first-time registration with `client_id=dynamic_agent_client`, include the host's
  `ext_agent_host_id`, and set `agent_name_hint` to your app's actual name". The callback returns the issued
  `client_id` (`oaiapp_...`), which is saved and used for the exchange, refresh, re-sign-in and revocation.
- Host id: "Choose and persist the host ID before its first sign-in." `urn:uuid:<UUIDv4>` is an accepted format.
- Redirect: "Use an HTTP loopback callback on `127.0.0.1` ... Do not substitute with `localhost`."
- Scopes `openid profile email` plus `offline_access resource.invoke chatgpt.tokens.use.direct`;
  `resource=https://api.openai.com/v1` on the authorization, the exchange and the refresh.
- "Check the token response's granted scopes for `chatgpt.tokens.use.direct` before proceeding to inference."
- ID token: "Verify its signature against OpenAI's published JWKS. Check the issuer, audience against the issued client
  ID, expiration, and the nonce". For a returning account, "confirm the new ID token's verified identity matches the
  selected account before replacing credentials."
- Inference: "Use the public Responses API endpoint above ...; do not point it at ChatGPT's `backend-api` endpoints."
  "Set `store` to `false` and `stream` to `true`". Unsupported fields include `max_output_tokens`, `metadata`,
  `prompt_cache_retention`, `temperature`, `top_p`, `user`; `previous_response_id` must be omitted; explicit
  `system` role items are rejected.
- Models: `GET https://api.openai.com/v1/models` returns `models[]` with `slug`, `display_name`, `visibility`; keep
  `visibility: "list"`.
- Refresh: access tokens last one hour, refresh tokens 30 days and rotate. Unusable refresh codes: `invalid_grant`,
  `invalid_refresh_token`, `token_expired`, `refresh_token_expired`, `refresh_token_invalidated`,
  `refresh_token_reused`: "Clear unusable tokens and repeat OAuth with the saved issued client ID."
- Sign-out: revoke at the `revocation_endpoint` with `token`, `token_type_hint=refresh_token` and the issued
  `client_id`; "If you finish signing out locally without confirming revocation, clear the local tokens and tell the
  user that remote revocation was not confirmed."
- Usage: the docs offer no usage-reading endpoint. "Link from your tool's usage-tracking pages to ChatGPT Settings ->
  Usage"; show "Using ChatGPT plan" with a "Manage usage" link; on a usage limit, "Make Manage usage the primary
  action."
- Errors with recovery: `subscription_sharing_user_not_eligible` (403), `..._usage_limit_exceeded` (429, can also
  arrive as `response.failed` after streaming began), `..._usage_unavailable` (503), `..._unsupported_capability`
  (400, "Inspect `error.param`"), `..._route_not_supported` (403), `..._invalid_user` (401),
  `chatpass_v2_scope_not_authorized` / `chatpass_v2_invalid_authorization_context` (403), `..._user_unavailable`
  (503).

## Design

- **One stored record per host** (secret key `openai-codex-oauth-credentials`, the key the old sign-in used):
  `hostId`, then `clientId`, `subject`, `email` from the first sign-in, `planUsageDeclined` when the plan scope was
  not granted, and `tokens` (access, refresh, expiry). Signing out removes only `tokens`, so the next sign-in reuses
  the issued client id and the host id, as the docs ask.
- **Authorization URL**: a new registration sends `dynamic_agent_client` and `agent_name_hint=Tumble Code`; a returning
  one sends the saved client id and `login_hint` (the saved email). `prompt=consent` only after a sign-in that did not
  grant plan usage. `id_token_hint` is not used: it is optional, and keeping the ID token only for it adds a stored
  secret and a sign-out rule for no extra function.
- **Callback**: state first, then `access_denied` (clear message), then the client id (the issued one on a new
  registration, the saved one on a returning sign-in; a different one is rejected; none on a new registration is
  "incomplete").
- **ID token** validated with Node's `crypto` against the JWKS (RS256), issuer, audience, expiry, nonce. No new
  dependency.
- **Requests**: the existing Responses API code (`responses-api/request.ts`, `responses-api/core.ts`) with base URL
  `https://api.openai.com/v1`; the body already met the preview limits (no `max_output_tokens`, `temperature`,
  `metadata`, `prompt_cache_retention`; system prompt as a `developer` message). The Codex headers (`originator`,
  `session_id`, `ChatGPT-Account-Id`) are gone. `maxRetries: 0` because the documented errors say when to retry.
- **Errors**: one table in the handler maps the documented codes to translated texts, followed by the code and the
  request id; the HTTP status stays on the error for the retry logic. `response.failed` used to be ignored on the SDK
  path; the shared event processor now throws it with its code (this also affects OpenAI Native: a failed response
  now shows its error instead of an empty answer).
- **Models**: `/v1/models` gives slugs and display names only, no context window or reasoning efforts, so the static
  table keeps the limits and the account's list only narrows the VS Code picker (intersection, table order). When the
  list cannot be read, the whole table shows. The CLI has no model picker (it picks profiles; the model comes from the
  profile or `--model`), so nothing changes there; an unavailable model is refused by the server with a mapped error.
- **Usage**: the rate-limit dashboard and the `wham/usage` call are deleted (owner decision). The settings show
  "Using ChatGPT plan" with "Manage usage" (`https://chatgpt.com/settings/usage`), the usage-limit error carries the
  same link, and the sign-in confirmation (VS Code notification, CLI line, browser page) says "You're using your
  ChatGPT plan".
- **VS Code and CLI**: the CLI's `tumble auth codex login|logout|status` drives the same manager through the headless
  extension, so both sign in, refresh and sign out the same way. Their stores differ (VS Code secret storage vs the
  CLI shim's `~/.vscode-mock`), so each is its own host with its own host id and registration.
- **Tools**: plain top-level function tools stay (owner decision (a)); see Caveats.

## Migration for existing users

A record from the old sign-in has no `hostId`, so it fails the schema on first read and is deleted. The provider then
answers every request with "Not signed in with ChatGPT ... If you used this provider before, sign in once more: it now
uses OpenAI's sign-in for open-source apps." The settings show "Continue with ChatGPT". The first sign-in registers
Tumble Code with the user's ChatGPT account and asks for consent once. The changeset tells users about the one-time
re-sign-in. Old tokens cannot be reused because they belong to another client id.

## Tests

Only the outermost boundaries are replaced: `fetch` (token, JWKS, revocation, `/v1/models`, Responses API), VS Code
secret storage (an in-memory map), the stored sign-in for handler tests, the clock in one status test and
`vscode.postMessage` in the webview. The ID token is signed with a real RSA key pair whose public half the stubbed JWKS
serves, so Node's real signature check runs. The provider tests run the real openai SDK against stubbed `fetch` and
assert the URL, `Authorization`, absent `ChatGPT-Account-Id`, and body fields. One test drives the real loopback
listener on `127.0.0.1:1455`.

Mutation check (each line broken on purpose, a spec went red, file restored from a saved copy; 23/23 red after one test
was strengthened):

- redirect `localhost` instead of `127.0.0.1`; listener on `::1`; `resource` dropped from the refresh form;
  nonce, audience and signature checks disabled; `refresh_token_reused` dropped from the unusable codes;
  `agent_name_hint` sent on a returning sign-in; `prompt=consent` never sent; scope check disabled; account-subject
  check disabled; mismatching client id accepted; legacy record not deleted (green at first, test strengthened, then
  red); revocation result ignored; concurrent refreshes not shared.
- `/v1/models` visibility filter dropped; `maxRetries: 0` dropped; error mapping not applied; `error.param` not passed;
  base URL back to `chatgpt.com/backend-api/codex`; `response.failed` not handled.
- Webview: picker not narrowed. CLI: revocation warning inverted.

Package runs: `vitest run --changed origin/main` in `packages/types` (690 passed), `apps/cli` (969 passed),
`webview-ui` (2171 passed), `src` (7836 passed; 14 failures all in `extensionMap.realWasm.spec.ts`, which needs
`src/dist/*.wasm` that this worktree has not built; unrelated). `pnpm check-types`, `knip`,
`find-test-only-exports --check`, `find-missing-translations`, `find-unused-i18n-keys` clean.

## Caveats

- **Preview, untested live.** No credentials were available. The flow follows the docs as of 2026-12-21; the first
  real sign-in should confirm the callback's `client_id`, the token response's `scope` and the `/v1/models` shape.
- **Tools at top level.** preview-limitations.md says "Supported tools: Group function/custom tools in namespaces or
  supply them through `additional_tools` input items." It does not say that top-level function tools are rejected.
  If they are, the server answers `subscription_sharing_unsupported_capability` and the error names `error.param`; the
  fix would then be a namespace wrapper in `responses-api/request.ts` for this provider.
- **One account per host.** There is no account picker: a re-sign-in reuses the saved registration, and a different
  ChatGPT account is rejected with a message naming the registered one. Switching accounts would need an account
  picker or a "forget registration" action.
- **The active account's email** is not shown in the settings (the webview state only carries a signed-in flag); the
  CLI prints it on login and in `status`.
- **Admission errors** without a code (`{"detail": ...}` with 401/403/503) are shown as the SDK reports them, with the
  status and the body text.
- **Fixed port 1455.** The docs allow another port on later sign-ins; we keep 1455 as before.
- **`response.incomplete`** is still not treated as an error (unchanged behaviour).
- **Usage numbers** are no longer shown in Tumble Code; they are only in ChatGPT settings.
