# Tumble Code Marketplace

The Marketplace tab in Tumble Code reads a single compact index (`catalog.json`) straight from this folder on the `main` branch of this repository (falling back to the individual `modes/` and `mcps/` folders when `catalog.json` is unavailable). Anything merged here shows up for every user within a few minutes (the extension caches the list for 5 minutes).

**Reference-only architecture:** Tumble Code does **not** vendor, copy, or merge third-party Skill or MCP repositories into this repo. This folder stores only lightweight references and metadata:

```
marketplace/
  sources.yaml      declarative list of external Skill repos & MCP registries
  modes/<id>.yaml   one custom mode per file
  mcps/<id>.yaml    one MCP server reference/config per file
  skills/<id>.yaml  optional standalone skill references
  catalog.json      auto-generated metadata index (run `pnpm marketplace:sync`)
```

Only `.yaml` and `.yml` files are read from `modes/`, `mcps/`, and `skills/`. A file that does not parse or does not match its schema is skipped (the extension logs a warning naming the file), so one broken item never hides the others.

## Contributing a Skill Repository (Reference-Only)

1. Add an entry under `skillRepos:` in [`sources.yaml`](sources.yaml):

```yaml
- repo: owner/repo-name
  url: https://github.com/owner/repo-name
  branch: main # or pin to a release tag / commit for stability
  category: software-engineering
  tags:
      - testing
      - workflow
  description: One-sentence summary of what the skill collection provides.
  # Optional filters if a repo contains experimental or duplicate paths:
  # includePaths:
  #   - skills
  # excludePaths:
  #   - experimental
```

2. `scripts/sync-marketplace.mjs` automatically discovers every `SKILL.md` across all common layouts:
    - `SKILL.md` in repo root
    - `skills/<name>/SKILL.md`
    - `<name>/SKILL.md` at top level
    - `.claude/skills/<name>/SKILL.md` and `.agents/skills/<name>/SKILL.md`
    - `plugins/<plugin>/skills/<name>/SKILL.md`
    - `automations/*/skills/<name>/SKILL.md`

    It resolves symlinks, deduplicates repeated copies inside the same repository (keeping the richer directory), disambiguates cross-repo ID collisions, extracts tags/triggers/author/license/version metadata, and records only the external `repoUrl` + `ref` + `skillPath` (zero skill bodies are copied into `Tumble-Code`).

3. Regenerate the catalog index and verify:

```bash
pnpm marketplace:sync
# Or reuse already-cloned local repos to avoid re-downloading:
node scripts/sync-marketplace.mjs --sync --local-skills-dir ~/Projekty/skills

pnpm marketplace:verify
cd src && npx vitest run services/marketplace/__tests__/marketplace-files.spec.ts
```

4. Open a pull request against `main` with the updated `sources.yaml` and regenerated `catalog.json`.

Users can also import any public GitHub skill repository directly from Tumble Marketplace using **Import from URL** (`owner/repo`, repo URL, `/tree/...`, `/blob/.../SKILL.md`, or raw URL) without waiting for a PR.

## Contributing an MCP Server

Each file in `mcps/` describes one MCP server reference and install snippet. The fields are validated by `mcpMarketplaceItemSchema` in `packages/types/src/marketplace.ts`.

| Field                 | Required | Meaning                                                                          |
| --------------------- | -------- | -------------------------------------------------------------------------------- |
| `id`                  | yes      | Unique id, use the file name without `.yaml`                                     |
| `name`                | yes      | Name shown in the Marketplace (no emoji, the UI draws its own icons)             |
| `description`         | yes      | One or two sentences shown on the card                                           |
| `url`                 | yes      | Upstream repository or official documentation URL                                |
| `author`              | no       | Upstream maintainer or organization                                              |
| `authorUrl`           | no       | Valid URL to the author or organization                                          |
| `tags`                | no       | Short tags used by search and tag filters                                        |
| `prerequisites`       | no       | Prerequisites (e.g. API key, `uvx`, Docker)                                      |
| `parameters`          | no       | User-supplied values interpolated into `{{key}}` placeholders                    |
| `requiresPaidService` | no       | `true` if the server requires a paid/hosted cloud service and cannot run locally |
| `content`             | yes      | JSON MCP server config string (or array of installation methods)                 |

See [`mcps/github.yaml`](mcps/github.yaml) or [`mcps/blender.yaml`](mcps/blender.yaml) for complete examples. After adding or editing a file, run `pnpm marketplace:sync` and `pnpm marketplace:verify`.

### Syncing Official MCP Registry Servers

To add a server already published to the official [MCP Registry](https://registry.modelcontextprotocol.io) without hand-writing a JSON config, add an entry under `mcpRegistryServers:` in [`sources.yaml`](sources.yaml):

```yaml
- id: posthog
  registryName: com.posthog/mcp
  name: PostHog
  tags:
      - analytics
      - posthog
  requiresPaidService: true
```

`pnpm marketplace:sync` fetches the latest active metadata (`npm`, `pypi`, `remote`, or `oci`) automatically. Manual YAML files in `marketplace/mcps/` always take precedence if an `id` exists in both places.

## Mode File Format

Each file in `modes/` describes one marketplace item. The fields are validated by `modeMarketplaceItemSchema` in `packages/types/src/marketplace.ts`.

| Field           | Required | Meaning                                                              |
| --------------- | -------- | -------------------------------------------------------------------- |
| `id`            | yes      | Unique id, use the file name without `.yaml`                         |
| `name`          | yes      | Name shown in the Marketplace (no emoji, the UI draws its own icons) |
| `description`   | yes      | One or two sentences shown on the card                               |
| `author`        | no       | Your name or handle                                                  |
| `authorUrl`     | no       | A valid URL, for example your GitHub profile                         |
| `tags`          | no       | List of short tags used by the tag filter                            |
| `prerequisites` | no       | List of things the user needs before installing                      |
| `content`       | yes      | The mode itself, as a YAML string (see below)                        |

`content` is a single custom mode entry, the same shape as one item under `customModes:` in `.roomodes` or `custom_modes.yaml`. It is validated by `modeConfigSchema` in `packages/types/src/mode.ts` when the user installs it:

- `slug`: letters, numbers and dashes only; keep it equal to `id`
- `name`, `roleDefinition`: required
- `whenToUse`, `description`, `customInstructions`: optional
- `groups`: tool groups the mode may use (`read`, `edit`, `command`, `mcp`, `modes`, `web`). A group can be restricted with a tuple, for example `["edit", { fileRegex: "\\.md$", description: "Markdown files only" }]`.

See [`modes/docs-writer.yaml`](modes/docs-writer.yaml) for a complete example.

### A set of modes

When modes only work together (a mode that hands work to helper modes of its own), make `content` a YAML list of modes instead of a single mode. They are installed and removed as one item. The first mode's `slug` equals `id`: the Marketplace shows the item as installed when that mode is present. See [`modes/council.yaml`](modes/council.yaml).

## Refreshing & Verification Checklist

Run these checks periodically or when reviewing marketplace PRs:

1. **Refresh metadata from upstream repos:**
    ```bash
    pnpm marketplace:sync
    ```
2. **Validate schemas, uniqueness, and URL reachability:**
    ```bash
    node scripts/sync-marketplace.mjs --verify --check-urls
    cd src && npx vitest run services/marketplace/__tests__/marketplace-files.spec.ts
    ```
3. **Security & quality review for new sources:**
    - Confirm the repository is public and has a clear open-source license.
    - Review entries marked `hasScripts: true` in `catalog.json` before featuring them — scripts are never auto-executed, only read/run with user approval.
    - Prefer pinning `branch` to a release tag or stable default branch.
    - Remove or update entries that are archived, renamed, or return HTTP 404 during `--check-urls`.
