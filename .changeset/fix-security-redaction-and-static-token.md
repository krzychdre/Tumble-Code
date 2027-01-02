---
"tumble-code": patch
---

Fixed: **Hardened secret redaction, static token expiry, export privacy, and web fetch SSRF guards.** Expanded outbound secret scrubbing (PEM keys in linear time, JWTs, GitLab/HuggingFace/AWS/GitHub/npm/PyPI/Stripe tokens, Cookie headers, single-credential URLs, and generic secret env lines) while skipping base64 image blobs, preserving object keys and TypeScript prose like `password: string`, and recomputing LLM exchange blob SHA-256 digests after redaction. Also chunked `StaticTokenAuthService` expiry timers past 24.85 days, bounded `RetryQueue` memory and persistence writes, added backoff retries for `backfillMessages`, isolated throwing telemetry clients, added TOCTOU org-switch protection to `ErrorReporter`, stripped `openAiHeaders` on settings export with `0o600` file permissions and default filename `tumble-code-settings.json`, blocked additional reserved IP ranges, and failed closed on DNS resolution failures in `WebFetchService`.
