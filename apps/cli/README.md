# @tumble-code/cli

Command Line Interface for Tumble Code - Run the Tumble Code agent from the terminal without VSCode.

## Overview

This CLI uses the `@tumble-code/vscode-shim` package to provide a VSCode API compatibility layer, allowing the main Tumble Code extension to run in a Node.js environment.

## Installation

### Quick Install (Recommended)

Install the Tumble Code CLI with a single command:

```bash
curl -fsSL https://raw.githubusercontent.com/krzychdre/Tumble-Code/main/apps/cli/install.sh | sh
```

**Requirements:**

- Node.js 22 or higher
- macOS Apple Silicon (M1/M2/M3/M4) or Linux x64

**Custom installation directory:**

```bash
ROO_INSTALL_DIR=/opt/roo-code ROO_BIN_DIR=/usr/local/bin curl -fsSL ... | sh
```

The installer replaces that directory, so it must not exist yet, be empty, or hold a previous installation; any other
directory is refused before anything is downloaded.

**Install a specific version:**

```bash
ROO_VERSION=0.1.0 curl -fsSL https://raw.githubusercontent.com/krzychdre/Tumble-Code/main/apps/cli/install.sh | sh
```

**Checksum and build provenance:** the installer checks the downloaded tarball against the `.sha256` the release
publishes beside it and installs nothing when they differ. When the [GitHub CLI](https://cli.github.com/) (`gh` 2.49 or
newer, signed in) is installed, it also runs `gh attestation verify` on the tarball: the release workflow attests every
CLI tarball it builds, so a tarball that was not built by this repository's workflow is refused. Without `gh` the
installer checks the checksum only and says so. Releases up to 1.2.0 were published before the attestations and are
checked by their checksum only.

**Offline machines and flaky networks:**

The installer never stalls on a bad network. It checks the npm registry with a short timeout before installing, every
`npm install` runs under a wall-clock budget (default 180 seconds) with a progress heartbeat, npm's output is kept and
shown when something fails, and the new release is staged first - a failed install leaves an existing installation
untouched.

```bash
ROO_NPM_TIMEOUT=300 curl -fsSL ... | sh      # allow more time on a slow link
ROO_CONNECT_TIMEOUT=30 curl -fsSL ... | sh   # allow more time to connect
```

### Updating

Re-run the install script to update to the latest version:

```bash
curl -fsSL https://raw.githubusercontent.com/krzychdre/Tumble-Code/main/apps/cli/install.sh | sh
```

Or run:

```bash
tumble upgrade
```

### Checking the installation

```bash
tumble doctor
```

`doctor` prints one line per check, `[pass]`, `[warn]` or `[fail]`: the Node.js version (22 or newer), the extension
bundle (`--extension <dir>` checks another one), the ripgrep binary the file search uses, the global MCP servers file
and whether the cloud API (`TUMBLE_CODE_API_URL`, default `https://app.tumblecode.dev`) answers within 3 seconds. It exits
with 1 when a check fails. An unreachable cloud is only a warning: sessions run without it.

After a crash the CLI prints the error, the path of the debug log (`~/.roo/cli-debug.log`) and, when the run had no
`--debug`, a hint to run again with it so the log gets written. The log is readable by you only; a `--debug` run that finds it
larger than 10 MB moves it to `~/.roo/cli-debug.log.1` first.

### Uninstalling

```bash
rm -rf ~/.roo/cli ~/.local/bin/tumble
```

### Development Installation

For contributing or development:

```bash
# From the monorepo root.
pnpm install

# Build the main extension first.
pnpm --filter roo-cline bundle

# Build the CLI.
pnpm --filter @tumble-code/cli build
```

## Usage

### Interactive Mode (Default)

By default, the CLI auto-approves actions and runs in interactive TUI mode:

```bash
export OPENROUTER_API_KEY=sk-or-v1-...

tumble --provider openrouter -w ~/Documents/my-project "What is this project?"
```

With a provider profile in `~/.roo/settings.json` (see [Provider profiles](#provider-profiles)), a bare `tumble`
needs no provider flag.

Options go before the prompt. Anything after the prompt is treated as an
extra argument, and the CLI stops with `error: too many arguments` instead of
silently ignoring it.

You can also run without a prompt and enter it interactively in TUI mode:

```bash
tumble -w ~/Documents/my-project
```

In interactive mode (see [Terminal UI](#terminal-ui) for the full visual grammar and keyboard reference):

- Tool executions are auto-approved
- Commands are auto-approved
- Followup questions show suggestions with a 60-second timeout, then auto-select the first suggestion
- Browser and MCP actions are auto-approved, every MCP tool included, whether or not its server's config lists it under `alwaysAllow`

### Resuming a task

`tumble --resume` starts with a picker of this workspace's earlier tasks; inside a session `/resume` (or typing `#`)
opens the same picker. `-c` resumes the most recent task directly, `--session-id <id>` a given one.

### Copying and exporting

`/copy` puts the last answer on the clipboard and `/copy code` only its last fenced code block. The CLI sends the text
with the OSC 52 terminal escape, which most modern terminals accept (under tmux set `set -g set-clipboard on`); it
cannot tell whether the terminal took it, so if the clipboard stays empty use `/export`. `/export` saves the
conversation as Markdown, by default to `tumble-export-YYYY-MM-DD-HHMMSS.md` in the workspace, or to the file you name
(relative to the workspace); it never overwrites a file and prints the path it wrote.

### Approval-Required Mode (`--require-approval`)

If you want manual approval prompts, enable approval-required mode:

```bash
tumble --require-approval -w ~/Documents/my-project "Refactor the utils.ts file"
```

During an interactive session, use `/permissions` to see the current approval
mode and the available options. Select automatic approval with `/permissions
allow` or manual approval with `/permissions ask` without restarting the CLI.
The command changes only the active session; startup flags and saved CLI
settings still determine the initial mode of the next session.

The footer below the input shows the approval mode (`permissions: allow` or
`permissions: ask`) and follows `/permissions` at once. A `--print` run writes
one line naming it on stderr before it starts, for example
`[permissions] allow: actions run without approval`, so the `json` and
`stream-json` output on stdout stays valid JSON.

To change the provider profile of the current mode while the session runs,
type `/model`: it opens a list of the profiles in `~/.roo/settings.json` (see
[Provider profiles](#provider-profiles)), titled with the mode it changes, each
with its provider and model, the profile in use marked.

```
╭──────────────────────────────────────────────╮
│ Provider profile for code mode               │
│ ❯ ● glm (openai GLM-5.3-NVFP4)               │
│     glm-flash (openai GLM-5.3-Flash-NVFP4)   │
│     claude (anthropic claude-sonnet-5-5)     │
│                                              │
│ ↑↓ select · enter switch · esc close         │
╰──────────────────────────────────────────────╯
```

It opens on the profile in use. `↑`/`↓` move, `Enter` switches to the
highlighted profile (on the one in use it only closes the list), `Esc` closes
it without a change; Shift+Tab does not change the mode while the list is
open. With no other profile to choose from, `/model` prints the one in use and
where to add more instead.

`/model <name>` does the same switch without the list. Either way the profile
runs in the current mode once the confirmation is shown: the next request goes
to it, while a reply already streaming finishes on the old one. A profile the
CLI cannot run (a provider it does not support, no key, no model where the
provider has no default) is refused with the reason, and the current one stays. Like the profile menu of VS Code,
the choice binds the profile to the mode in `profiles.modes` of the settings
file, so later sessions and VS Code run it in that mode too, and the
confirmation names the file:
`code mode now runs profile claude (claude-sonnet-5-5), saved in /home/you/.roo/settings.json.`
In a session started with `--provider`, `--model`, `--base-url`,
`--reasoning-effort` or `--ephemeral`, the chosen profile replaces the
session's override instead: every mode runs it for the rest of the session,
nothing is saved, and the confirmation says so.

In approval-required mode:

- Tool, command, browser, and MCP actions prompt for yes/no approval
- Followup questions wait for manual input (no auto-timeout)

### Print Mode (`--print`)

Use `--print` for non-interactive execution and machine-readable output:

```bash
# Prompt is required
tumble --print "Summarize this repository"

# Create a new task with a specific session ID (UUID)
tumble --print --create-with-session-id 018f7fc8-7c96-7f7c-98aa-2ec4ff7f6d87 "Summarize this repository"
```

## Terminal UI

The interactive TUI uses a **print-and-forget transcript** model inspired by Claude Code. Finalized messages are written once into your terminal's native scrollback via ink's `<Static>`; only the dynamic tail (in-flight message, spinner, dialogs, input) re-renders. There is no in-app scroll viewport — use your terminal's native scrollback (mouse wheel, Shift+PgUp, tmux copy-mode) to review history.

### Visual grammar

```
✻ Welcome to Tumble Code v0.1.17                ← welcome banner (brand orange ✻)

  cwd: ~/Projekty/QUB-IT/Roo-Code                 dim, indent 2
  openai · gpt-6.2-sol [medium] · mode: code      dim, indent 2

❯ fix the failing test in foo.ts                ← user turn: subtle bg band + pointer

● I'll look at the test file first.             ← assistant: bullet + markdown

● Read(src/foo.test.ts)                         ← tool call: status bullet + bold name(args)
  ⎿  Read 42 lines                              ← tool result: ⎿ connector, dim

∴ Thinking…                                     ← collapsed thinking, dim italic

✳ Rummaging… (esc to interrupt · total 2m 05s · step 12s · ↓ 1.2k tokens)   ← spinner while loading

────────────────────────────────────────────────  ← input frame top border
 ❯ type your message…                             ← prompt char + input
────────────────────────────────────────────────  ← input frame bottom border
  ? for shortcuts   code · permissions: allow · gpt-6.2-sol · 38%   ← footer: hints left, status right
```

| Glyph | Meaning                                                                                                |
| ----- | ------------------------------------------------------------------------------------------------------ |
| `✻`   | Welcome banner (brand orange)                                                                          |
| `❯`   | User-prompt rows and the input prompt char (subtle/prompt-border color)                                |
| `●`   | Assistant messages and tool-call status bullets (color: running = blink, success = green, error = red) |
| `⎿`   | Tool-result connector (dim)                                                                            |
| `∴`   | Collapsed thinking (dim italic)                                                                        |
| `✳`   | Spinner frame (brand orange, ping-pong animation) with a word + turn and step time + tokens out        |

User-prompt rows render on a subtle background band. Assistant text is rendered as markdown (bold, italic, inline code, fenced code blocks, lists, blockquotes, links). Tool results are dim and truncated to 5 lines with a `… +N lines` tail. The spinner cycles through a whimsical verb (`Pondering`, `Rummaging`, `Brewing`, `Tumbling`, …) chosen deterministically per turn.

### Images

In a terminal that can draw images, an image the answer puts on a line of its own (`![chart](out/chart.png)`, a
path relative to the workspace) is drawn in the transcript. The CLI asks the terminal at startup which image
protocol it speaks:

| Terminal                         | Protocol | Notes                                                                                         |
| -------------------------------- | -------- | --------------------------------------------------------------------------------------------- |
| kitty, Ghostty, WezTerm, Konsole | kitty    |                                                                                               |
| iTerm2                           | iTerm2   |                                                                                               |
| VS Code terminal                 | sixel    | Needs `"terminal.integrated.enableImages": true`.                                             |
| GNOME Terminal, Ptyxis           | none     | VTE 0.84 has no image support: its sixel code is stubbed out and `enable-sixel` does nothing. |
| xterm                            | sixel    | Start it with `-ti vt340`; `-xrm 'XTerm*numColorRegisters: 256'` gives full colour.           |
| foot                             | sixel    |                                                                                               |

Elsewhere, and in the live area at the bottom while an answer streams, the image reads `[image: chart] out/chart.png`.

A ` ```mermaid ` block in an answer is drawn as a diagram: as an image in those terminals, and in box-drawing
characters everywhere else (plain terminals, and the live area while the answer streams). Flowcharts, state,
sequence, class and ER diagrams and XY charts are supported; other kinds, a diagram wider than the terminal in text
form, and a block that is still streaming show the code.
`TUMBLE_IMAGES=off` turns images off; `TUMBLE_IMAGES=kitty|iterm|sixel` forces a protocol, for example inside tmux
with passthrough enabled.

The theme is the Tumble "Hardcore" palette mapped to Claude Code's semantic key system: brand orange for the `✻` welcome glyph and spinner, permission purple for dialog borders and focused select rows, subtle gray for `❯` prompt chars and `⎿` connectors, and a dark background band for user turns.

### Keyboard shortcuts

| Key            | Action                                                                |
| -------------- | --------------------------------------------------------------------- |
| `Ctrl+C` twice | Exit the CLI                                                          |
| `Shift+Tab`    | Cycle modes (code → architect → ask → debug → …)                      |
| `Ctrl+T`       | Toggle the TODO viewer                                                |
| `Ctrl+R`       | Search previous prompts (again for older; `Enter` fills the prompt)   |
| `Esc`          | Cancel a running task, or close the TODO viewer, a panel, or a dialog |
| `y` / `n`      | Approve / reject in approval dialogs (accelerators)                   |
| `↑` / `↓`      | Navigate autocomplete picker and dialog lists                         |
| `1`-`9`        | Jump-select a numbered option in dialogs                              |
| `Enter`        | Confirm the focused option                                            |

### Approval dialogs

When `--require-approval` is active, actions prompt for yes/no approval in a permission-bordered box (purple round border) with a bold title (`Bash command`, `Write file`, `MCP tool`, …), the relevant details (command, path, server+tool), and a numbered `1. Yes` / `2. No` list. Press `y` or `n` for the legacy accelerators, or use `↑`/`↓` + `Enter`, or `1`/`2` to jump-select.

### Followup questions

When the agent asks a followup question, a permission-bordered dialog renders the question as a bold title, numbered suggestions, and a final `Type my own answer…` option. An auto-accept countdown (`Auto-selecting "{label}" in {n}s — press any arrow key to cancel`) runs at the bottom; press any arrow key to cancel and choose manually. Selecting `Type my own answer…` reveals the input area for a free-form reply.

## Options

| Option                                  | Description                                                                                                          | Default                     |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `[prompt]`                              | Your prompt (positional argument, optional)                                                                          | None                        |
| `--prompt-file <path>`                  | Read prompt from a file instead of command line argument                                                             | None                        |
| `--create-with-session-id <session-id>` | Create a new task using the provided session ID (UUID)                                                               | None                        |
| `-w, --workspace <path>`                | Workspace path to operate in                                                                                         | Current directory           |
| `-p, --print`                           | Print response and exit (non-interactive mode)                                                                       | `false`                     |
| `-e, --extension <path>`                | Path to the extension bundle directory                                                                               | Auto-detected               |
| `-d, --debug`                           | Enable debug output (includes detailed debug information, prompts, paths, etc)                                       | `false`                     |
| `-a, --require-approval`                | Require manual approval before actions execute                                                                       | `false`                     |
| `--provider <provider>`                 | API provider for every mode of the session (anthropic, openrouter, ollama, gemini, etc.)                             | The mode's provider profile |
| `-m, --model <model>`                   | Model for every mode of the session (openai, ollama, lmstudio: required without a profile)                           | The profile's model         |
| `--base-url <url>`                      | Base URL of the provider for every mode of the session (when supported)                                              | The profile's               |
| `--mode <mode>`                         | Mode to start in (code, architect, ask, debug, etc.)                                                                 | Settings, else `code`       |
| `--terminal-shell <path>`               | Absolute shell path for inline terminal command execution                                                            | Auto-detected shell         |
| `-r, --reasoning-effort <effort>`       | Reasoning effort for every mode of the session (unspecified, disabled, none, minimal, low, medium, high, xhigh, max) | The profile's               |
| `--consecutive-mistake-limit <n>`       | Consecutive error/repetition limit before guidance prompt (`0` disables the limit)                                   | `10`                        |
| `--command-execution-timeout <seconds>` | Seconds a shell command may run before it is stopped (`0` means no limit)                                            | Settings, else `300`        |
| `--ephemeral`                           | Run without persisting state (uses temporary storage)                                                                | `false`                     |
| `--oneshot`                             | Exit upon task completion                                                                                            | `false`                     |
| `--output-format <format>`              | Output format with `--print`: `text`, `json`, or `stream-json`                                                       | `text`                      |

## Auth Commands

### ChatGPT Plus/Pro (Sign in with ChatGPT)

Requests on your ChatGPT plan are separate from usage billed through an
`OPENAI_API_KEY`. Sign in once, then select the `openai-codex` provider:

```bash
tumble auth codex login
tumble --provider openai-codex --model gpt-6.2-sol
```

The sign-in is OpenAI's Sign in with ChatGPT for open-source apps: the first
sign-in registers Tumble Code with your ChatGPT account and asks you to allow it
to use your ChatGPT plan. Review usage and limits in
[ChatGPT settings](https://chatgpt.com/settings/usage). The authorization URL is
always printed for remote/headless shells. The callback listener uses
`127.0.0.1:1455`, so when the CLI runs over SSH that port must reach the machine
running the CLI. `--ephemeral` is intentionally not supported because it
discards the credential store.

| Command                    | Description                                                 |
| -------------------------- | ----------------------------------------------------------- |
| `tumble auth codex login`  | Sign in with ChatGPT and allow Tumble Code to use your plan |
| `tumble auth codex logout` | Revoke the session at OpenAI and remove the stored tokens   |
| `tumble auth codex status` | Show whether Tumble Code is signed in with ChatGPT          |

### Tumble Code Cloud

Signing in to a Tumble Code Cloud is optional. While signed in, every run sends
the same data the VS Code extension sends (`LLM Completion` events with tokens,
cost, model and mode, exceptions, error reports and, when switched on in the
cloud, LLM exchanges); signed out, it sends nothing. Name the cloud first, in
`~/.roo/settings.json` (or with the `TUMBLE_CODE_API_URL` environment
variable):

```json
{ "cloudApiUrl": "https://cloud.example.com" }
```

```bash
tumble auth cloud login
tumble auth cloud status
```

`login` prints the sign-in URL and opens it in the browser. After you sign in,
the browser comes back to a one-shot listener on `127.0.0.1` (a random port,
open for at most 5 minutes; Ctrl+C cancels) and the CLI stores the session.
When the browser runs on another machine (an SSH session), it cannot reach that
listener: copy the address it ends on (it contains `/auth/clerk/callback?code=`)
from its address bar and paste it into the terminal. The session lives in the
CLI's extension storage (`~/.vscode-mock/global-storage/secrets.json`, readable
only by you), so a `--ephemeral` run is always signed out.

| Command                    | Description                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------ |
| `tumble auth cloud login`  | Sign in to the configured Tumble Code Cloud in the browser                           |
| `tumble auth cloud logout` | Sign out and remove the stored session                                               |
| `tumble auth cloud status` | Show whether you are signed in, as whom, and to which cloud (exit 1 when signed out) |

In an interactive session, `/login` does the same without leaving the CLI: the
sign-in URL and the result appear in the transcript, and the footer shows the
cloud status. From an SSH session, copy the address the browser ends on and
type `/login <callback-url>` (not the cloud server address, which goes in `cloudApiUrl`). `/logout` signs out. The cloud URL is read when the
CLI starts, so restart it after changing `cloudApiUrl`.

## Settings File

`~/.roo/settings.json` holds your defaults, so a bare `tumble` needs no
flags. The VS Code extension uses the same file: both read and write its
provider profiles (`profiles`, see [Provider profiles](#provider-profiles)),
and the extension writes its settings into one more key, `vscode`, described
below. The other keys are the CLI's own. Flags apply to the session they are
given on and are never saved.

```json
{
	"mode": "code",
	"commandExecutionTimeout": 600,
	"profiles": {
		"current": "glm",
		"list": {
			"glm": {
				"apiProvider": "openai",
				"openAiBaseUrl": "http://192.168.50.194:11111/v1",
				"openAiApiKey": "1111",
				"openAiModelId": "GLM-5.3-NVFP4"
			}
		}
	}
}
```

| Key                       | Meaning                                                                   |
| ------------------------- | ------------------------------------------------------------------------- |
| `mode`                    | Mode a new session starts in                                              |
| `requireApproval`         | `true` asks before actions, as `--require-approval`                       |
| `consecutiveMistakeLimit` | As for `--consecutive-mistake-limit`                                      |
| `commandExecutionTimeout` | Seconds, as for `--command-execution-timeout`; see the note below         |
| `maxParallelSubagents`    | Subagents at once in a run (default 3, at most 20, -1 no limit; 0/1: off) |
| `oneshot`                 | `true` exits when the task completes, as `--oneshot`                      |
| `mcpSettingsPath`         | File with the global MCP servers, see [MCP Servers](#mcp-servers)         |
| `cloudApiUrl`             | Cloud API URL, see [Tumble Code Cloud](#tumble-code-cloud)                |
| `timeZone`                | IANA zone such as `Europe/Warsaw`, see the note below                     |
| `codeIndex`               | The code index, see [Code Index](#code-index)                             |
| `profiles`                | The provider profiles, see [Provider profiles](#provider-profiles)        |

[`examples/settings.example.json`](examples/settings.example.json) sets every
one of these keys, with each explained in [`examples/README.md`](examples/README.md).

Times the CLI shows (`tumble list`, `/export`) and the current time the model
is told are local. The zone comes from `TZ`, else the system (`/etc/localtime`);
a container without either runs in UTC. Set `timeZone` there; it overrides `TZ`.

The profiles hold API keys, so keep the file readable only by you (`chmod 600
~/.roo/settings.json`; the CLI and the extension write it that way); the CLI
warns when other users can read a file with keys. To keep a key out of the
file, leave it out of the profile and set the provider's environment variable
(see [Environment Variables](#environment-variables)). An `openai`
(OpenAI-compatible) profile always needs its own key in the profile.

Precedence: flag > settings file > the `vscode` section > built-in default.

The VS Code extension keeps the `vscode` section up to date: on every change in
its Settings it writes the settings there (`vscode.settings`), so the CLI runs
the engine the way the editor does: context management, subagents and their
handoff limits, memory, custom instructions, prompts and the rest.
It also writes the code index settings with the two keys they need, the
active embedder's and Qdrant's (`vscode.codeIndexSecrets`, the only keys in the
section). Leave the section to the extension; the next change replaces it. It
leaves out the editor's approvals (the CLI has its own, see `requireApproval`),
its terminal integration, custom modes, view settings and the profile choices
(both read `profiles` themselves). A top-level key you set yourself, such as
`commandExecutionTimeout`, wins over the section.

A `~/.roo/cli-settings.json` from an earlier CLI is moved into this file once,
when the CLI starts: its keys join the top level (a key the file has already
stays), its `provider`, `model`, `baseUrl` and `apiKey` become the profile
`cli` when the file has no profiles yet and `provider` is set, and
the old file is kept, readable only by you, as
`~/.roo/cli-settings.json.bak`. Its `models`, `modes`, `apiKeyEnv` and
`reasoningEffort` have no place next to the profiles; the CLI names what it
dropped.

Note on `commandExecutionTimeout`: a shell command the agent runs is stopped
once it has run this many seconds (default 300), and the model is told not to
run it again. Raise it for long jobs such as builds or scrapers, or set `0` for
no limit (you can still stop a command yourself). The value is whole seconds,
at most 2147483; anything else stops the run at startup, because the extension
would read `"10m"` as no limit and a larger number as an instant timeout. The
model's own `timeout` parameter does not extend it.

### Provider profiles

The CLI runs on the provider profiles of the settings file, the same profiles
the VS Code extension shows in its profile menu: a profile created, changed or
bound to a mode in VS Code is the one the CLI runs, and the other way round.

```json
{
	"profiles": {
		"current": "glm",
		"modes": { "ask": "claude" },
		"list": {
			"glm": {
				"apiProvider": "openai",
				"openAiBaseUrl": "http://192.168.50.194:11111/v1",
				"openAiApiKey": "1111",
				"openAiModelId": "GLM-5.3-NVFP4",
				"openAiCustomModelInfo": {
					"contextWindow": 262144,
					"supportsPromptCache": true,
					"supportsImages": false
				}
			},
			"claude": { "apiProvider": "anthropic", "apiModelId": "claude-sonnet-5-5" }
		}
	}
}
```

- `list` maps a profile name to its settings, written flat with the field
  names of the extension's provider settings: `apiProvider`, the provider's
  model, base URL and key fields, and the model's facts (`openAiCustomModelInfo`
  holds the context window, prices and image support of an OpenAI-compatible
  model; `enableReasoningEffort` and `reasoningEffort`, `modelTemperature`,
  `maxConcurrentRequests`, `slimToolset` and `compactProfile` work with every
  provider). [`examples/README.md`](examples/README.md) explains every field of
  the example. A profile set up in VS Code shows what it writes.
- `modes` binds a mode (its slug, as `tumble list modes` prints it) to a
  profile by name; a mode without a binding runs `current`. The session starts
  on the profile of the mode it starts in, and a mode switch (by you, by the
  model or into a subtask) moves to the profile of the new mode, as in VS
  Code. The notice of a switch names the model of the new mode:
  `Switched to Ask (claude-sonnet-5-5)`. `/model` binds a profile to the
  current mode (see [Usage](#usage)).
- A profile without a key runs with the key in the provider's environment
  variable (see [Environment Variables](#environment-variables)): `claude`
  above reads `ANTHROPIC_API_KEY`. A profile that sets a base URL (its own
  server, or `--base-url`) and an `openai` (OpenAI-compatible) profile read no
  variable: the server can be anyone's, so they need their own key.
- An entry the extension cannot read (an unknown or misspelled field, a mode
  bound to a profile that is not in `list`) is skipped with a warning that
  names it, by the CLI and by VS Code alike.
- The profile the session starts on is checked at startup: a provider the CLI
  cannot run (`vscode-lm`), a missing key, or no model for a provider without
  a default model (openai, ollama, lmstudio) stops the run with an error that
  names the profile. `/model` checks the profile it switches to the same way
  and keeps the one in use when it cannot run. A mode switch into a mode bound
  to such a profile fails at that mode's first request.
- Without any profile the run stops and shows a short example: create a
  profile in VS Code, write one by hand, or pass `--provider` with the
  provider's key variable set.
- The built-in `vision` mode describes images for modes whose model cannot see
  them (`supportsImages: false` in the model info), so bind it to a profile
  whose model can. When `read_file` meets an image the current model cannot
  see, the note it returns names the modes whose model can.

`--provider`, `--model`, `--base-url` and `--reasoning-effort` turn the start
profile into an override for every mode of the session: `--model` changes the
model on the profile's connection, a `--provider` that names another provider
starts from that provider's defaults. The override lives in memory only; the
file and VS Code never see it. An `--ephemeral` session runs its start profile
the same way, so it writes nothing.

### Code Index

The code index lets the model search the workspace by meaning
(`codebase_search`), as in VS Code: an embedding model turns the code into
vectors and a Qdrant server stores them. The CLI indexes the workspace at
startup and keeps the index current as files change. With the VS Code
extension installed it runs with the editor's code index settings (the `vscode`
section); `codeIndex` sets them without VS Code, or changes some of them:

```json
{
	"codeIndex": {
		"qdrantUrl": "http://192.168.50.194:6333",
		"embedder": "openai-compatible",
		"baseUrl": "http://192.168.50.194:11111/v1",
		"model": "granite-embedding-311m-multilingual-r2",
		"dimension": 768,
		"apiKeyEnv": "EMBEDDINGS_API_KEY"
	}
}
```

- `embedder`: `openai`, `ollama`, `openai-compatible`, `gemini`, `mistral`,
  `bedrock` or `openrouter`; `baseUrl` is the server of `openai-compatible`
  and `ollama`.
- `model` and `dimension`: the embedding model and its vector size (needed
  for a model the extension does not know).
- `apiKey` or `apiKeyEnv`: the embedder's key; `qdrantApiKey` or
  `qdrantApiKeyEnv`: Qdrant's, if it has one. An unset variable is reported at
  startup.
- `searchMinScore` (0 to 1) and `searchMaxResults` (10 to 200) tune
  `codebase_search`.
- `enabled`: `false` turns the index off; the entry turns it on otherwise.
  Without the entry and without VS Code the index is off.

The footer shows the index on the right while it is on: `◐ index 42%` while it
indexes, `● index` once the workspace is indexed, `✗ index` after an error,
whose reason appears once as a message on the left.

Each key set here wins over the `vscode` section; the rest comes from there. A
key that is malformed stops the run at startup and names the key. The index
lives in Qdrant under the workspace path, so the CLI and VS Code share one
index of a workspace.

### Web Tools

`web_search` and `web_fetch` run with the editor's web tools settings, which
the VS Code extension writes to `vscode.settings`. On a machine without VS
Code, write those keys there yourself:

```json
{
	"vscode": {
		"settings": {
			"webToolsEnabled": true,
			"searxngBaseUrl": "https://searx.example.org",
			"webFetchBackend": "crawl4ai",
			"crawl4aiBaseUrl": "http://localhost:11235",
			"crawl4aiApiToken": "my-token"
		}
	}
}
```

`webFetchBackend` is `direct` (Tumble downloads the page itself, without
JavaScript) or `crawl4ai` (a crawl4ai server renders the page in a headless
browser first). Both read PDF, Word (`.docx`) and Excel (`.xlsx`) files; a
document the crawl4ai server cannot open is downloaded by Tumble itself. Leave `crawl4aiApiToken` empty when the server runs without
authentication. When the server fails, `web_fetch` reports the error. With
VS Code installed, its next settings change replaces the section.

## MCP Servers

The CLI connects the same MCP servers as the VS Code extension, from two files
in the same format:

| Scope   | File                      | Applies to                       |
| ------- | ------------------------- | -------------------------------- |
| Global  | `~/.roo/mcp.json`         | every workspace                  |
| Project | `<project>/.roo/mcp.json` | sessions started in that project |

```json
{
	"mcpServers": {
		"searxNcrawl": { "type": "streamable-http", "url": "http://localhost:9555/mcp" },
		"agent-interchange": { "command": "node", "args": ["/path/to/mcp-server.mjs"] }
	}
}
```

A project server wins over a global server with the same name. The global file
is created empty on the first run when it does not exist, and it is used by
`--ephemeral` runs as well.

The VS Code extension keeps its own global list in its storage
(`~/.config/Code/User/globalStorage/qub-it.tumble-code/settings/mcp_settings.json`
on Linux). To give the CLI the same list, point `mcpSettingsPath` in
`settings.json` at that file; a leading `~` is the home directory and a
relative path is taken from `~/.roo`. Both then read and write the same file,
so a server disabled in the VS Code MCP view is disabled in the CLI too. The
per-tool "always allow" lists in that file do not matter to the CLI: `allow`
mode approves every MCP tool and `--require-approval` asks for each one.

### Managing servers: `/mcp`

`/mcp` opens a panel with every MCP server of the session, project servers
first:

```
╭──────────────────────────────────────────────────────────────╮
│ MCP servers                                                  │
│   ● projsrv project connected · 9 tools                      │
│ ❯ ● broken  project failed                                   │
│   ● globsrv global  connected · 9 tools                      │
│   ● offsrv  global  disabled                                 │
│                                                              │
│ broken · project · /work/app/.roo/mcp.json                   │
│ Error: spawn /nonexistent/bin/xyz ENOENT                     │
│                                                              │
│ ↑↓ select · r restart · space enable/disable · R reload …    │
╰──────────────────────────────────────────────────────────────╯
```

| Key       | Action                                                             |
| --------- | ------------------------------------------------------------------ |
| `↑` / `↓` | Select a server; its config file and its tools or error show below |
| `r`       | Restart the selected server                                        |
| `space`   | Enable or disable it (written to its config file)                  |
| `R`       | Reload both config files, after you edit them                      |
| `Esc`     | Close the panel (a running task keeps running)                     |

The CLI does not watch the config files, so an edit made during a session
takes effect after `R` in the panel or a restart of the CLI. A server that
fails to start is reported once: a notice in the terminal interface, and a
`[mcp] server "…" failed to start: …` line on stderr in print mode.

## Environment Variables

The CLI supports the same inference providers as the VS Code extension. A
profile without an API key runs with the key in the provider's environment
variable below, so a server or CI can keep keys out of the settings file; a
key in the profile wins. A profile that sets its provider's base URL (in the
profile or with `--base-url`) and an `openai` (OpenAI-compatible) profile are
the exception: a base URL can point at any server, so they read no variable and
need their own key in the profile. There is no command-line option for the key, because
every user of the machine can read a process's arguments. Keyless providers
(lmstudio, bedrock, vertex, openai-codex) run without any API key;
OAuth-backed providers still require their corresponding login. Ollama runs
without a key too, but passes one on (for a remote or cloud Ollama) when you
give it. The providers that need a key are the ones the extension's settings
require one for. openai, ollama and lmstudio have no default model, so name one
in the profile or with `--model`.

| Provider      | API Key Environment Variable |
| ------------- | ---------------------------- |
| anthropic     | `ANTHROPIC_API_KEY`          |
| openai-native | `OPENAI_API_KEY`             |
| openai        | - (key in the profile)       |
| openai-codex  | - (`auth codex login`)       |
| gemini        | `GOOGLE_API_KEY`             |
| openrouter    | `OPENROUTER_API_KEY`         |
| litellm       | `LITELLM_API_KEY`            |
| deepseek      | `DEEPSEEK_API_KEY`           |
| ollama        | `OLLAMA_API_KEY` (optional)  |
| lmstudio      | - (keyless)                  |
| bedrock       | - (AWS credential chain)     |
| mistral       | `MISTRAL_API_KEY`            |
| moonshot      | `MOONSHOT_API_KEY`           |
| minimax       | `MINIMAX_API_KEY`            |
| qwen-code     | `BAILIAN_TOKEN_PLAN_API_KEY` |
| vertex        | - (gcloud credential chain)  |
| xai           | `XAI_API_KEY`                |
| zai           | `ZAI_API_KEY`                |

Alias: `--provider tumble` behaves like `--provider openrouter`.

Excluded providers: `vscode-lm` (needs the real VS Code LM API) and `fake-ai`
(hidden internal test provider). Retired providers (groq, huggingface, deepinfra,
cerebras, chutes, doubao, featherless, io-intelligence, gemini-cli and others) are
rejected with a clear error.

**Display Environment Variables:**

| Variable        | Description                                                                              |
| --------------- | ---------------------------------------------------------------------------------------- |
| `NO_COLOR`      | Any non-empty value turns colour off ([no-color.org](https://no-color.org))              |
| `FORCE_COLOR`   | Forces colour on (`1`, `2`, `3`: 16, 256 or 16 million colours) and wins over `NO_COLOR` |
| `TUMBLE_IMAGES` | `off`, or `kitty`/`iterm`/`sixel` to force an image protocol (see [Images](#images))     |

## Architecture

```
┌─────────────────┐
│   CLI Entry     │
│   (index.ts)    │
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│  ExtensionHost  │
│  (extension-    │
│   host.ts)      │
└────────┬────────┘
         │
    ┌────┴────┐
    │         │
    ▼         ▼
┌───────┐  ┌──────────┐
│vscode │  │Extension │
│-shim  │  │ Bundle   │
└───────┘  └──────────┘
```

## How It Works

1. **CLI Entry Point** (`index.ts`): Parses command line arguments and initializes the ExtensionHost

2. **ExtensionHost** (`extension-host.ts`):

    - Creates a VSCode API mock using `@tumble-code/vscode-shim`
    - Intercepts `require('vscode')` to return the mock
    - Loads and activates the extension bundle
    - Manages bidirectional message flow

3. **Message Flow**:
    - CLI → Extension: `emit("webviewMessage", {...})`
    - Extension → CLI: `emit("extensionWebviewMessage", {...})`

## Development

```bash
# Run directly from source (no build required)
OPENROUTER_API_KEY=sk-or-v1-... pnpm dev --provider openrouter --print "Hello"

# Run tests
pnpm test

# Type checking
pnpm check-types

# Linting
pnpm lint
```

## Releasing

The CLI ships in the extension's release, under the same version number and with the same changelog: describe a CLI
change in a changeset as [.changeset/README.md](../../.changeset/README.md) says. Merging the "Changeset version bump"
PR builds the tarballs for macOS arm64, Linux x64 and Linux arm64 with `scripts/build.sh --release` and attaches them
to the GitHub release `v<version>`, next to the VSIX.

### Local Builds

For local development and testing, use the build script. It writes the tarball to the git-ignored `bin/` directory at the repository root (for example `bin/tumble-cli-linux-x64.tar.gz`):

```bash
# Build tarball for your current platform
./apps/cli/scripts/build.sh

# Build and install locally
./apps/cli/scripts/build.sh --install

# Fast build (skip verification)
./apps/cli/scripts/build.sh --skip-verify
```
