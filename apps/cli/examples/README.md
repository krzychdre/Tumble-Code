# Example settings

[`settings.example.json`](settings.example.json) sets every option the CLI
reads from `~/.roo/settings.json`, the file it shares with the VS Code
extension. The file is plain JSON (no comments), so the explanations are here.
Copy it, keep what you need and change the values:

```sh
cp apps/cli/examples/settings.example.json ~/.roo/settings.json
chmod 600 ~/.roo/settings.json
```

Copy it only where no `~/.roo/settings.json` exists yet: the file also holds
the provider profiles VS Code uses. Otherwise take the keys you need into the
existing file.

The example describes an OpenAI-compatible server on the local network with
three models of different sizes, plus Anthropic for the `ask` mode. The
[Settings File](../README.md#settings-file) section of the CLI README has the
full rules.

## Top level

| Key                       | In the example                | What it does                                                                                                                                         |
| ------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                    | `"code"`                      | Mode a new session starts in (`tumble list modes`).                                                                                                  |
| `requireApproval`         | `false`                       | `true` asks before every action, as `--require-approval`.                                                                                            |
| `consecutiveMistakeLimit` | `10`                          | Mistakes in a row before the CLI asks for guidance.                                                                                                  |
| `commandExecutionTimeout` | `300`                         | Seconds a shell command may run; `0` means no limit, at most 2147483.                                                                                |
| `maxParallelSubagents`    | `6`                           | Subagents at once in the whole run (default 3, at most 20, `-1`: no limit; `0` or `1` = off). A profile's `maxConcurrentRequests` caps them further. |
| `oneshot`                 | `false`                       | `true` exits when the task completes, as `--oneshot`.                                                                                                |
| `mcpSettingsPath`         | `"~/.roo/mcp.json"`           | File with the global MCP servers (the default shown); `~` is the home directory.                                                                     |
| `cloudApiUrl`             | `"https://cloud.example.com"` | Tumble Code Cloud API for `tumble auth cloud login` and telemetry; leave it out without a cloud.                                                     |
| `timeZone`                | `"Europe/Warsaw"`             | IANA zone for the times shown and told to the model; only needed where the system zone is missing.                                                   |
| `codeIndex`               | a local embedder and Qdrant   | The code index (semantic code search), see [Code Index](../README.md#code-index).                                                                    |
| `profiles`                | four provider profiles        | The provider profiles, shared with VS Code, see below and [Provider profiles](../README.md#provider-profiles).                                       |

Not in the example on purpose: `dangerouslySkipPermissions` is a legacy inverse
of `requireApproval`, and `vscode` is written by the VS Code extension.

## `profiles`

`list` names four profiles; `current` (`glm-flash`) runs in every mode that
`modes` does not bind to another one: `architect` runs `glm`, `ask` runs
`claude` and `debug` runs `qwen-small`. A profile holds the fields the
extension's settings view edits, flat:

| Field                     | In the example                                   | What it does                                                                                                                                                                                                                                  |
| ------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiProvider`             | `"openai"`, `"anthropic"`                        | Provider id, as for `--provider` (`openai` is any OpenAI-compatible server).                                                                                                                                                                  |
| `openAiBaseUrl`           | `"http://192.168.50.194:11111/v1"`               | The OpenAI-compatible server; each provider with a server setting has its own field (`anthropicBaseUrl`, `ollamaBaseUrl`, ...).                                                                                                               |
| `openAiApiKey`            | `"1111"`                                         | The key of this profile's server. An `openai` profile must carry its own (the CLI never takes `OPENAI_API_KEY` for it) and holds only its own provider's key field (`apiKey` for anthropic). `claude` has none and reads `ANTHROPIC_API_KEY`. |
| `openAiModelId`           | `"GLM-5.3-Flash-NVFP4"`                          | Model id exactly as the server names it; each provider has its own model field.                                                                                                                                                               |
| `apiModelId`              | `"claude-sonnet-5-5"`                            | The model field of anthropic and several other providers.                                                                                                                                                                                     |
| `openAiCustomModelInfo`   | context window, prices, images, reasoning effort | What the server does not say about an OpenAI-compatible model: `contextWindow`, the prices per million tokens, `supportsImages`, ...                                                                                                          |
| `enableReasoningEffort`   | `true`, `false`                                  | Sends a reasoning effort; `false` turns reasoning off.                                                                                                                                                                                        |
| `reasoningEffort`         | `"high"`, `"max"`, `"medium"`                    | The level, one the model accepts (GLM-5.3 takes `max`).                                                                                                                                                                                       |
| `openAiPreserveReasoning` | `true`                                           | Sends the model's earlier reasoning back with every request.                                                                                                                                                                                  |
| `openAiTrimOldReasoning`  | `true`                                           | With returned reasoning, shortens old reasoning once the context fills up.                                                                                                                                                                    |
| `openAiHeaders`           | `{ "X-Team": "qub-it" }`                         | HTTP headers sent with every request to the server, e.g. a gateway's routing header.                                                                                                                                                          |
| `modelTemperature`        | `0.6`                                            | Sampling temperature, 0 to 2.                                                                                                                                                                                                                 |
| `maxConcurrentRequests`   | `4`, `2`, `1`, `8`                               | Requests the server takes for this model at once; caps the subagents on it.                                                                                                                                                                   |
| `slimToolset`             | `true`                                           | Model size "slim": the full prompt and one obvious tool per job.                                                                                                                                                                              |
| `slimHidesMcp`            | `false`                                          | With `slimToolset`, keeps the MCP tools (hidden by default).                                                                                                                                                                                  |
| `compactProfile`          | `true`                                           | Model size "compact", for very small models: a short prompt, a minimal tool set and no subtasks.                                                                                                                                              |

The example gives each size one model: `glm-flash` is a large model with the
full prompt, prices and returned reasoning; `glm` uses the slim toolset and
keeps MCP; both GLM models are text-only and say so with
`"supportsImages": false`, since every `openai` model is otherwise taken to see
images; `qwen-small` is a small 32k model in compact mode without reasoning,
served by a second server with its own key; `claude` runs on Anthropic with the
key from `ANTHROPIC_API_KEY`.

`maxConcurrentRequests` gives each model what its server takes at once: the
Flash server serves 4 requests in parallel, the larger GLM server 2, the small
Qwen server 1 and the Anthropic plan 8, so a fan-out of subagents never sends a
server more requests than it serves.
