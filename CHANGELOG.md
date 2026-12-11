# Tumble Code Changelog

## 1.5.0

Released 2026-12-11

### New

- **Self-hosted cloud: a task on a phone reads as a chat.** On a phone the task page shows the task's state with one Stop, what the agent is doing right now, and the conversation as a chat in which everything between two messages is one ribbon of steps, each as wide as it took; a tap lists the steps. Questions and approvals sit at the bottom with thumb-sized buttons, and the rest (model, cost, auto-approve, the full view) is behind "⋯".
- **Self-hosted cloud: start a session in a project from the web page.** The task list has a "New session" button and every project's page a "New session" form: pick a project that a VS Code window has open, write the prompt, and the session starts in that window's Tumble Code panel, as if typed there, while the page opens its live view. The CLI does not take sessions started from the web.

### Improved

- **A sentence after hidden thinking.** While thinking blocks are collapsed, the model follows its thinking with one plain sentence saying what it found out or what it is doing now, so you can follow the task without expanding the block.
- **Self-hosted cloud: more room for the chat on a phone, also held sideways.** The task's title and what the agent is doing now are two thin lines beside a large back button, and a tap on the "now" line lists its steps. The message box folds into a ✎ button until you write, and on a phone held sideways the whole header is one line and a question sits beside its answers.
- **Self-hosted cloud: on a phone, the task's state and its Stop or Resume sit in a capsule at your thumb.** The ✎ in it turns it into the message box, a question's answers appear right above it, and a tap lists the agent's steps with what each one did: the model's reasoning, a command and how it ended, the change made, what a search found. Each ribbon now shows what a stretch was made of, one colour per kind of step, readable however many steps it holds.
- **Self-hosted cloud: the task list on a phone shows what runs or waits on you first, then your projects, two lines a task.** Each task shows its state, title, cost, when it last changed and what ran it, grouping, sorting and filters are behind one View button, and deleting happens in a select mode instead of a button on every row. On every phone page the sections are at the bottom of the screen (at the left edge when the phone is held sideways), and New session waits at your thumb.

### Fixed

- **CLI: context window with --model.** Starting the CLI with `--model` on an OpenAI-compatible server now uses the context window, image support and prices of the profile that runs that model on the same server, instead of the 128K default, so the context gauge and condensing use the real size.
- **Self-hosted cloud: a task's web page catches up by itself after the phone was locked or the connection dropped.** Coming back to the page reconnects at once and fills in the messages it missed, without reloading. A streaming answer now reaches the cloud and the page a few times a second instead of on every token, so VS Code and the CLI do no cloud work per token and the page stays smooth on long answers.
- **CLI: a message sent while the task works keeps `-p` running until the task has answered it.** When the task finished its turn and at once took a message queued meanwhile (typed in the CLI or sent from the cloud web page), print mode exited as if the task were done and the message was lost; the interactive CLI showed the task as finished while it went on.
- **Fast models stream smoothly.** The answer appears in the chat as fast as the model writes it, even at hundreds of tokens per second; before, the chat redrew itself for every token and fell far behind.
- **Self-hosted cloud: what you type on a task's web page always reaches the task and shows in VS Code and the CLI.** A message sent while the task was working used to vanish; it now waits in the task's queue and is taken at the task's next question, as in the VS Code chat. A message to a task no window has open reopens it in a VS Code window of its folder and continues it, and the CLI now shows replies that were typed elsewhere (also in a resumed task's history and as `[user]` in `-p` output).
- **Self-hosted cloud: a session started from the web page opens in the Tumble Code panel you used last.** It used to start in the sidebar every time, so clicking it in an editor tab still showed it in the sidebar. Now, if you were last in an editor tab, the session starts in that tab and stays there.

## 1.4.0

Released 2026-12-06

### New

- **Reasoning effort for more Bedrock models.** Amazon Nova 2 Lite, GPT-OSS 20B and 120B and GLM 5.4 on Bedrock now offer the reasoning effort setting and send the level you pick. Leaving it untouched keeps each model's own default.
- **CLI: Runs on your provider profiles.** The CLI and VS Code share one settings file, `~/.roo/settings.json`: each mode runs its provider profile, `/model` picks the profile of the current mode, and a profile without a key uses the provider's key variable, except an OpenAI-compatible one, which needs its own key because its server can be anyone's. The CLI's own `models` and `modes` settings are gone; `~/.roo/cli-settings.json` moves into the shared file on the first start.
- **Self-hosted cloud: answer a question from the web.** When a task asks you something, the task page shows the question above the message box with each suggested answer as a button, and anything you type there answers it too; approvals show the same buttons as VS Code (Run, Save, Retry) and take your typed comment along.
- **Self-hosted cloud: a clearer task list with live tasks on top.** Every run is a card whose edge shows its state, the newest-first list is split by day, and a "Needs your attention" strip lists the tasks that are working or waiting for your answer, updated live. A task can be deleted from the list with its whole conversation, optionally together with its subtasks.
- **Gemini Embedding 2 and EmbeddingGemma for the code index.** Gemini Embedding 2 is available with a Gemini key or through OpenRouter, and EmbeddingGemma through Ollama, each with the query and document instructions the model expects. Switching to one of them rebuilds the index once, because its vectors cannot be compared with those of the previous model.
- **OpenAI pro reasoning mode.** For GPT-5.6 and GPT-6 models on the OpenAI provider, a "Pro reasoning mode" checkbox in the profile runs the model in OpenAI's pro mode for difficult tasks. Answers take longer and use more tokens, billed at the model's normal rates; it is off by default.
- **Provider profiles in one settings file.** Your provider profiles, their API keys and the profile of each mode now live in `~/.roo/settings.json`, readable only by you, where you can also edit them by hand; they move there on the first start. A profile with a mistake is skipped with a warning instead of breaking all of them.
- **CLI: Code index.** The CLI indexes the workspace for `codebase_search` as VS Code does: with your VS Code code index settings, or with a `codeIndex` entry in `~/.roo/settings.json` (Qdrant, embedder, model, key), which also works without VS Code. Only the embedder's and Qdrant's keys are copied from VS Code.
- **CLI: Code index status in the footer.** While the code index is on, the footer shows `◐ index 42%` as it indexes, `● index` once the workspace is indexed and `✗ index` after an error, whose reason appears once as a message.
- **CLI: Runs with your VS Code settings.** The VS Code extension now keeps a `vscode` section of `~/.roo/settings.json` up to date, so the CLI uses the same context, subagent, memory, prompt and experiment settings as the editor. Your own keys in the file still win, and the CLI keeps its own approval settings.
- **Reasoning for Ollama and LiteLLM models.** Ollama shows a thinking model's reasoning and offers the levels or the on/off switch the model reports, and LiteLLM offers a reasoning effort for the models your proxy marks as reasoning models (with the levels it declares).
- **Page reader for web_fetch.** In Settings, Web, you can let a crawl4ai server read pages for `web_fetch`: it renders each page in a headless browser first, so pages that load their content with JavaScript work too. The CLI uses the same setting, also on a server without VS Code.

### Improved

- **Self-hosted cloud: a running task follows its newest messages.** A live task opens at its latest message and the page keeps up while you stay at the bottom; scroll up to read and it stays put, with a "Latest" button that counts what arrived and takes you back.
- **Self-hosted cloud: steer a task from your phone.** On a phone the task page keeps a compact header at the top with what the task is doing (Working, Waiting for you, Done, Offline) and a Stop button, folds the rest behind Details, and docks the message box with thumb-sized buttons to the bottom edge.
- **Code index embedding models.** Ollama models are recognized under community names and size or quantization tags (such as `manutic/nomic-embed-code` or `qwen3-embedding:4b-q8_0`), Ollama Qwen3 Embedding and OpenRouter Voyage Code 4 are added, and Bedrock Nova and Cohere models now embed search queries as queries, which improves search without a re-index. The retired Gemini text-embedding-004, the unserved OpenRouter Qwen3 Embedding 0.6B and Bedrock Titan Multimodal Embeddings are no longer offered; if you used one of the last two, pick another model, which rebuilds the index.
- **GPT-6.2 and a provider model sweep.** OpenAI's GPT-6.2 Sol and Astra are available on the OpenAI and Codex providers, and GPT-6.2 Sol is the new default there. Retired models are removed or flagged across OpenAI, xAI, MiniMax, Gemini, Bedrock and Copilot, Gemini 4 Hydrogen gains the extra-high thinking level, and cost estimates now follow the vendors' standard (post-promotion) prices, including corrected Bedrock prices for gpt-oss and other non-Claude models.
- **Provider model sweep, Gemini 4 Neon and Bedrock newcomers.** Gemini 4 Neon is available on Gemini and Vertex, Bedrock gains GPT-6.2 Sol and Astra, Grok 4.7, Mistral Large 3, Nemotron Super 3 and Qwen3 235B, and Claude Sonnet 4.5 plus the retired Claude 4 and 4.1 models are removed everywhere. The "1M context" checkboxes for Anthropic, Vertex and Bedrock are gone because no listed model uses that beta any more; prices, context windows and reasoning levels are corrected across OpenAI, Codex, OpenRouter, Bedrock, Gemini, xAI, Mistral and Z.ai.
- **New default models and a provider model sweep.** MiniMax-M4 and GLM-5.4 are added and become the defaults on MiniMax and Z.ai, GLM-5.4 also arrives on Mistral, Bedrock and Qwen Code, Mistral's default moves to Mistral Small because Codestral retires on 2026-12-31, and Bedrock gains Amazon Ergo 1.0. Retired and soon-retiring models are removed or flagged across OpenAI, Codex, Gemini, Vertex and Bedrock, OpenAI's Fast and Flex prices are counted for GPT-6 and GPT-5.6, and the OpenRouter model list no longer offers batch-only variants.
- **Strict tools per profile.** A new "Strict tools" checkbox in the profile's advanced settings (and `strictTools` in a CLI model entry) sends tools in strict mode. Strict is now off by default, because some weaker or local models fail with it; turn it on for a model that needs it.
- **Claude thinking and answer length.** On Anthropic, Vertex and Bedrock, Claude Opus 4.6 and Sonnet 4.6 use adaptive thinking with an on/off switch instead of the thinking budget sliders, switching thinking off now really turns it off on Opus 5, Sonnet 5, Sonnet 5.5 and Haiku 5.5, and Opus 5.5, Fable and Mythos, which always think, show only the effort setting. Claude answers may run to 32,000 tokens by default (at most a tenth of the context window, so 20,000 on 200K models) instead of 8,192 or 16,384, so long answers and large file edits are no longer cut short.
- **Claude keeps its reasoning between tool calls.** On Claude models that accept it (Opus 5, Sonnet 5, Fable 5 and the 4.x family) on Anthropic, Vertex AI and Bedrock, each tool step now sends Claude's own earlier reasoning back, so it continues where it left off instead of re-planning.
- **CLI: Notices file changes during a session.** Like VS Code, the CLI now sees files change while it runs: edited rules, `.rooignore`, custom modes, skills and MCP settings take effect, and files in the task's context are known to be changed.
- **Self-hosted cloud: deleting from the task page asks the same way as the list.** The task page's Delete opens the list's confirmation, which names the task, counts its messages, offers to delete its subtasks too, and waits until a running task is stopped.
- **Memory consolidation compares whole notes.** The daily tidy-up looked for duplicate memories by their names and summaries only and almost never found any; it now compares the full text, asks about up to 5 pairs a day, and remembers its answers so it does not ask about the same pair again until one of the notes changes.
- **Memory consolidation keeps the history of a changed decision.** When a newer memory contradicts an older one, the tidy-up no longer merges the old statement away: the older memory says what held until which date and points to the newer one (or moves to the archive when nothing in it still holds), and the newer memory records what it replaced. Memories that complete each other are merged, and a merge that would lose facts of either note is refused.
- **Memory consolidation also runs when a project opens.** Tumble now tidies a project's memory when it starts with that project, not only when a Tumble task ends there, so projects you work on only in Claude Code get consolidated too. At the end of a task it runs after the newly saved memories are written, so it sees them.
- **Saving a memory note no longer slows down running tasks.** Each task reads the memory index once, when it starts, so a note saved by one task (or by a subtask) no longer makes the other running tasks re-read their whole conversation.
- **Long tasks stay cached.** When a long task fills the context, old tool output is now cleared in one larger step instead of a little more on every turn, so the following requests reuse the model's prompt cache instead of re-reading most of the conversation.
- **OpenAI verbosity and prompt caching.** GPT-6 models on the OpenAI API offer the Verbosity setting, and OpenAI Codex now answers at Codex's own default verbosity, low, unless you pick another level. GPT-5.5, GPT-5.4, GPT-5 and GPT-4.1 keep their prompt cache for up to 24 hours, at no extra charge.
- **Subagent context size.** The header of an open subagent shows how full its context window is, with the same gauge as the main task header.
- **Full subagent prompt on click.** Clicking the title of an open subagent unfolds the whole subtask it was given, like the task card in the main chat; clicking again folds it.
- **Subagent transcript opens at the latest message.** Opening a subagent shows the bottom of its transcript and keeps following new messages, like the main chat, until you scroll up or open a row.
- **Subtasks hand their work over instead of running out of context.** A subtask or subagent whose context reaches 65% of the model's window is told to finish its step and report, and at 85% it returns to its parent with its open TODO items, so a fresh subtask continues the work. Tasks you start yourself still use the whole window.
- **Choose when subtasks hand their work over.** Settings, Subagents now has two sliders: the share of the context window at which a subtask is reminded to hand over (65% by default) and the share at which it stops and returns to its parent (85% by default).
- **Subtasks get a prompt written for subtasks.** A task started by another task (an orchestrator's subtask or a parallel subagent) now gets a shorter system prompt that states the delegation rules once, without the memory-writing instructions and without mode switching, so the orchestrator no longer has to repeat those rules in every assignment.
- **Large web pages are read in full.** `web_fetch` no longer cuts a page at 50 KB: a large page is saved as an artifact that the model reads piece by piece, and models with a large context window get bigger pieces at once. This applies to the CLI too.
- **web_fetch waits for slow pages.** A page now gets up to 90 seconds to load instead of 10, through the direct reader and through a crawl4ai server alike. Web searches keep their 10 second limit. This applies to the CLI too.

### Fixed

- **Qwen Code runs on the Alibaba Token Plan.** Qwen's free OAuth sign-in has been discontinued, so instead of signing in you now paste a Token Plan API key (`sk-sp-...`) into the Qwen Code (Token Plan) settings and pick the Singapore or the Beijing endpoint. The model list is the plan's current set of text models, from Qwen4 Max and Qwen3.7 Plus to DeepSeek V4 and GLM-5.3, with each model's reasoning effort.
- **Azure OpenAI works through its v1 endpoint.** The OpenAI Compatible provider talks to Azure like to any other OpenAI-compatible server, so a base URL such as `https://<resource>.openai.azure.com/openai/v1` now works. The "Use Azure" and "Set Azure API version" options are gone: if your profile, or the OpenAI Compatible embedder of the code index, points at an older Azure address without `/openai/v1`, use the v1 base URL instead.
- **Bedrock models your Region does not serve directly.** Requests to such a model, including the default Claude Opus 5.5 outside London, now go through the cross-Region profile of your Region's geography instead of failing. With cross-Region inference on, each model gets the profile AWS actually offers for your Region, such as the Canada or India profile.
- **Tasks started before the cloud connection keep their opening messages.** When the connection to Tumble Code Cloud comes up, or comes back, every open task sends what it has so far, so a task started right away (as `tumble -p` does) shows its request and title on the web and can be followed from the first message.
- **Chat previews and diagrams follow the task.** Clicking a file in a chat message shows its contents for a task running in a worktree or a subagent, which used to answer "Path is outside workspace". An edited Mermaid diagram no longer reverts to the previous one when two renders overlap, and an enhanced prompt lands in the composer that asked for it instead of the message being edited.
- **CLI: A key variable never goes to your own base URL.** A profile that sets a base URL, in the profile or with `--base-url`, no longer takes its key from the provider's environment variable such as `OPENAI_API_KEY`, because that key was issued for the provider's own server. Put the key in the profile instead.
- **Self-hosted cloud: steering from the web under load.** A busy server answers the web's commands with "Server busy" instead of failing them as if the task were someone else's, one account's commands are limited to 60 a minute, a running task cannot be deleted by a page that was left open, and one task that does not answer in time no longer stops the others from reaching the web after a reconnect.
- **Self-hosted cloud: task titles read as plain text.** A title shows the first line of your request without its Markdown, and a task whose request never reached the cloud is no longer named after an error such as "423".
- **Codebase indexing starts over after you switch the embedding model.** Before, switching to a model with the same vector size kept the old vectors and indexed only changed files, so search mixed the results of two models. The index now records which model built it and is rebuilt when another model takes over.
- **DeepSeek output limit.** DeepSeek requests send the output limit in the field DeepSeek documents, so DeepSeek applies the limit Tumble reserves for the answer instead of its own shorter default.
- **Memory consolidation keeps both originals of a merged note.** When the daily tidy-up merged two memories, the original text of the note it kept was overwritten without a copy; now both originals go to the `.archive` folder, and the memory index shows the merged note's new summary.
- **Memory consolidation no longer drops index lines of older notes.** In a project with more than 200 memories, the daily tidy-up looked only at the 200 newest and removed the other notes' lines from MEMORY.md, although their files were still there. It now reads every note, so older notes keep their index lines and take part in finding duplicates.
- **Memory consolidation waits for activity in its own project.** The daily tidy-up of a project's memory counted tasks from every project, so a project could be tidied right after one task. It now counts only that project's tasks, plus its Claude Code sessions when the memory folder is shared with Claude Code.
- **Memory consolidation reads long notes whole.** Notes longer than 3000 characters were cut short before the model saw them, so they could never be merged. The model now sees every note in full.
- **Gemini keeps each tool call's reasoning signature.** On Gemini and Vertex, every tool call in the conversation goes back to the model with exactly the thought signature it came with, and the signature of the answer text is kept too, so a reply that called several tools at once no longer risks a rejected request or lost reasoning on the next step.
- **GPT-6.2 system prompt is cached.** With the OpenAI provider, GPT-6.2 Astra and Sol now read the system prompt from a cacheable place, so it is no longer billed at the full input price on every request. The OpenAI Codex provider sends it the same way the Codex CLI does.
- **Memory tidy-up never loses notes or index lines.** A memory folder that cannot be read stops the daily tidy-up instead of emptying `MEMORY.md`, index lines that link files outside the memory folder stay, a note saved while the tidy-up runs (in any window or the CLI) is no longer overwritten, a note is only dropped when the note it keeps holds the same facts, and two workspaces whose paths differ only in punctuation get separate memories.
- **MiniMax M3 can think, and M3.1 Flash follows the chosen reasoning effort.** MiniMax M3 now has an "Enable reasoning" switch that turns its thinking on, and the effort level picked for M3.1 Flash reaches the model instead of always running at the maximum. Both models also get room for long answers (128K output tokens) and no longer show a temperature setting, which MiniMax ignores.
- **Mistral: longer answers, reasoning levels and cache pricing.** Mistral Large 4 and the other Mistral models are no longer cut off after 8,192 output tokens, Mistral Small 4, Medium 3.5 and GLM 5.3 offer their reasoning levels, and earlier reasoning is sent back to the model. Cached prompt tokens are now counted at Mistral's cached price, so task costs are no longer overstated.
- **Background requests follow the profile's reasoning setting.** Memory writes, memory consolidation and prompt enhancement ignored the reasoning effort and thinking settings of the profile with most providers, so a thinking model always thought at its default length. They now use the same settings as the chat.
- **OpenAI settings that were dropped.** The verbosity setting now reaches OpenAI Codex on every model, an OpenAI Compatible profile with streaming off now sends its reasoning effort and temperature, and OpenAI GPT-4.1 and GPT-4o mini no longer get a reasoning effort left over from another model.
- **Claude effort on OpenRouter with thinking off.** For Claude models on OpenRouter the effort level is now hidden while thinking is off, because OpenRouter only applies it together with thinking.
- **Claude effort on OpenRouter.** Claude Opus 4.7, Opus 4.8 and the Claude 5 models on OpenRouter now offer the effort level next to the thinking switch and send it; the thinking budget, which OpenRouter ignores for these models, is no longer sent.
- **OpenRouter "None" reasoning effort now turns reasoning off.** Picking "None" sends OpenRouter's `effort: "none"`; before, it sent nothing and most models kept reasoning. Until you pick a level, the settings show the model's real default: "None" where OpenRouter keeps reasoning off, otherwise its default level.
- **OpenRouter reasoning effort follows what OpenRouter reports for each model.** The effort levels, whether reasoning can be turned off and the default effort now come from OpenRouter's model list, so models such as GPT-5.5 Pro and the `~openai/...-latest` aliases offer exactly the levels they accept, and models that always reason no longer offer "None".
- **A provider profile keeps only its own API key.** Saving a profile used to store every key the editor held with it, including other providers' keys and the code index keys, so `~/.roo/settings.json` could carry, for example, your Anthropic key inside an OpenAI-compatible profile. A profile now keeps only its own provider's key, copies already in the file go at the next save, and switching profiles no longer changes the code index keys.
- **Provider profile keys stay with their profile and server.** Renaming a profile no longer deletes its API key. An imported or organization profile keeps the local key only while it uses the same provider and base URL, a value of 0 or off no longer carries over to the next profile, keys typed into the settings file by hand are hidden from telemetry and reports too, two profiles with the same id are reported instead of sharing a key, and a broken settings file is reported by line and column without quoting it.
- **A profile without an API key no longer uses another profile's key.** Switching to a provider profile without its own key used to keep the key of the profile used before, which could send it to a different server.
- **The modes list in the prompt no longer flips while another VS Code window is open.** A second window, for example a Remote-SSH one with different custom modes, could swap the list in this window's prompt every few seconds, so the model had to re-read the whole conversation instead of using its cache.
- **Bedrock service tier, reasoning text and Gemini 4 settings.** The Flex and Priority service tiers on Amazon Bedrock now reach the request, so they are served and billed as chosen; Kimi K2 Thinking and MiniMax on Bedrock get their earlier reasoning back instead of a placeholder. Claude's thinking on Anthropic and Vertex is shown again on models that hide it by default, and Gemini 4 models no longer offer a temperature they ignore.
- **Reasoning and sampling settings match the provider documentation.** Gemini models start at Google's default thinking level, Gemini 3.5 Flash-Lite, 3.6 Flash and 3.8 Flash no longer get a temperature they ignore, and `gemini-flash-latest` follows Gemini 3 Flash Preview; GLM models before GLM-5.2 get a reasoning on/off switch instead of an effort they ignore; xAI uses the model's own temperature unless you set one, and Moonshot gets its current output limit field.
- **Claude thinking and output limits.** With thinking turned off, Claude requests no longer resend earlier thinking, and a max output value carried over from another model is capped at the current model's limit instead of failing the request. On OpenAI and ChatGPT subscription profiles with strict tools off, tool schemas are now sent unchanged, as on the other OpenAI-compatible providers.
- **The panel receives its state again, and a file preview cannot leave the task's folder.** A message-list guard added in the previous release matched the webview against the wrong window, so VS Code's own updates were discarded and the panel stayed empty. A file preview opened from a chat message now resolves symlinks, so a link inside the workspace that points outside it no longer reads the target; a worktree task still previews its own files.
- **A parent task now knows what you told its subtask.** When you write to a subtask or a subagent, for example to stop for today, the parent gets your words with the result and follows them instead of starting the work again.
- **Reading several images at once no longer breaks Anthropic requests.** When the model read more than one image in a single turn, the request failed with "tool_use ids were found without tool_result blocks immediately after"; the tool results now always come before the images.
- **A suggestion can no longer switch to a mode that does not exist.** When a suggested answer names a mode you do not have, in the panel, the CLI or the web, the answer is sent in the current mode. Such a name could make Tumble read rule files from outside the project into the prompt.
- **Reading a big web page no longer freezes Tumble Code.** `web_fetch` converts a 10 MB page in seconds instead of blocking the editor for minutes. With the crawl4ai page reader, a name that resolves to your own network is refused before the request leaves your machine, as with the built-in reader. When a large tool result cannot be saved for later reading, the model gets its beginning and end with a note instead of the whole text.
- **Settings and task history are no longer lost on Windows when another program reads the file.** Windows refuses to replace a file that is open elsewhere, such as the CLI reading its settings, so the save failed. Tumble Code now waits a moment and tries again.
- **Reasoning effort reaches xAI and Mistral Large 4.** The reasoning level chosen for a Grok model is now sent in the shape xAI expects, and Mistral Large 4 receives its reasoning level instead of always running at the server default.
- **Grok keeps its reasoning between steps.** On xAI reasoning models each request now sends Grok's own earlier reasoning back, so it continues its plan across tool calls and turns, and a task's requests go to the same xAI server, which makes prompt cache hits more likely.
- **Z.ai keeps earlier reasoning on the API lines.** On the International API and China API lines, GLM models now keep the reasoning of earlier turns, as they already did on the Coding Plan lines.

## 1.3.0

Released 2026-11-14

### New

- **Council in the Marketplace.** A Marketplace item can now hold a set of modes that install and uninstall together. The first one is Council: a chair mode that has an explorer and a verifier, each on its own model, check each other before it answers.
- **Lock a mode to its API configuration.** The padlock next to the mode in the API configuration picker keeps that mode on its configuration: you cannot switch it until you unlock it, and "Apply this configuration to other modes" leaves locked modes unchecked and unchanged.
- **Request budget for a custom mode.** Set `maxRequests` on a mode in `.roomodes` or the global modes file and a task in that mode is told to finish once it has made that many model requests for one assignment, then stopped two requests later. The count starts again when the task switches mode and with every message you send, so the same mode can be used again in one conversation. A parallel subagent stopped this way hands its last message back as a partial report.

### Improved

- **CLI: breaking, the `-k, --api-key` option is gone.** A key on the command line was visible to every user of the machine in the process list; set the provider's environment variable (for example `OPENROUTER_API_KEY`) or `apiKey` / `apiKeyEnv` in `~/.roo/cli-settings.json` instead.
- **"Max concurrent requests" counts every request to the model.** The profile limit (in the CLI `models.<id>.maxConcurrentRequests`) now bounds all requests the model gets at once, from every task, editor tab and subagent in the VS Code window or CLI run, including condensing and memory requests. A request over the limit waits for a free slot instead of overloading a local server.
- **November 2026 provider model and cost refresh.** Adds the newly released models across Anthropic (Fable 5.2 and the Mythos family), OpenAI (GPT-6.1 Sol/Terra, Codex GPT-6 line), Gemini 4 Carbon/Hydrogen, Grok 4.7, GLM-5.3 Flash variants, Mistral Large 4, MiniMax M3, Kimi K3.1 Pro and the current Qwen Coding Plan set, and moves every affected default model to the new flagship. Retired and deprecated models are removed or flagged, and the stale per-token prices (DeepSeek fallback, Z.ai mainland overrides, OpenRouter default) now match the vendors' current lists.
- **Legacy ROO_CODE\_\* environment variables removed.** `ROO_CODE_API_URL`, `ROO_CODE_CLOUD_TOKEN`, `ROO_CODE_CLOUD_ORG_SETTINGS` and `ROO_CODE_DISABLE_TELEMETRY` are no longer read; set the `TUMBLE_CODE_*` names instead.
- **Up to 20 parallel subagents, or no limit.** "Max parallel subagents" now goes up to 20, and its last step is No limit, where only each profile's "Max concurrent requests" and the number of subtasks bound how many run at once. In the CLI, `maxParallelSubagents` accepts 0 to 20, or -1 for no limit.
- **CLI: installer warns when the installed binary fails to start** The post-install verification previously ignored the binary's exit status; a failed start is now reported instead of silently printing success.
- **CLI: faster `tumble doctor` when something is down.** Its checks run at the same time, so a hanging ripgrep and an unreachable cloud cost at most 5 seconds together instead of 8; the report keeps its order.
- **CLI: quicker small commands.** `tumble --version`, `--help`, `doctor`, `upgrade`, `list` and `auth` no longer load the interactive interface first, which takes about 90 ms off each.
- **CLI: the installer verifies where the download was built.** Every CLI release now carries a GitHub build attestation, and when the GitHub CLI (`gh`) is installed and signed in, the installer refuses a tarball that this project's release workflow did not build. The `ROO_SKIP_CHECKSUM` setting is gone: every CLI release publishes a checksum.
- **CLI: less CPU and memory on long tasks.** Each update of a long transcript no longer re-searches the whole conversation for every message, and `--output-format stream-json` no longer keeps every event it has already printed.
- **CLI: the approval mode is always visible.** The footer shows `permissions: allow` or `permissions: ask` and follows `/permissions` at once, and a `--print` run starts with one line on stderr saying whether actions run without approval.
- **Cloud sign-in from before organization support ends once.** Credentials stored by versions older than the organizations feature are no longer readable; after updating, such users appear signed out and sign in to Tumble Code Cloud once to continue.
- **Self-hosted cloud: the usage metrics page refreshes itself.** While the page is open in a visible tab, its figures, charts and tables update every 30 seconds without a reload; an opened daily table and a hidden chart series stay as you left them.
- **Smoother streaming of code.** A code block in an answer that is still arriving is colored a few times per second instead of on every word, so long code answers stream with less lag.

### Fixed

- **File restrictions of a mode cover renames.** A mode that may edit only some files (for example only Markdown) can no longer rename an allowed file into one it may not edit.
- **Removed a leftover "Roo" label from tool-use prompts** One prompt string still called the assistant "Roo"; it now uses the current product name.
- **Home screen briefly showed worktree tasks for users who disabled them** The worktree toggle was missing from the initial webview state, so the home screen could show worktree tasks for a moment before the saved setting arrived.
- **CLI: a failed ask handler fails the run instead of hanging it.** When handling a prompt or approval failed, the CLI sat silent forever; the run now ends with the handler's error and exit code 1.
- **CLI: safer installer.** The installer refuses to replace a directory that is not a previous CLI installation (a mistyped `ROO_INSTALL_DIR` can no longer wipe it), and an upgrade that fails while moving the new release into place leaves the previous installation working.
- **CLI: private debug log and exports.** `~/.roo/cli-debug.log` and the files `/export` writes are now readable by you only, and a debug log over 10 MB is moved to `cli-debug.log.1` when the next `--debug` run starts.
- **CLI: terminal control codes from the agent.** Text from the model, a command or an MCP server can no longer write to your clipboard, hide a link target, clear the screen or move the cursor; colours in command output still show. This covers print mode and the interactive view.
- **CLI: upgrade and installer no longer hang on a dead connection.** `tumble upgrade` gives up on the version check after 15 seconds, and the installer bounds its release lookup and checksum download, so a blackholed network ends with an error instead of waiting forever.
- **CLI: web_fetch connects to the address it checked.** In the CLI, `web_fetch` now connects to the public address it verified instead of looking the name up a second time, so a hostile DNS server can no longer switch the request to your own machine or local network between the check and the request.
- **Cloud client: an ISO-8601 Retry-After no longer pauses the queue for the year as seconds.** A 429 with a date like "2026-11-12T22:32:11Z" was parsed as 2026 seconds (~34 minutes) because parseInt stopped at the first dash; both ISO-8601 and HTTP-date values now compute the actual wait-until date.
- **Cloud requests send the real extension version in the User-Agent header.** Share, bridge and recall requests sent "Tumble-Code unknown" because CloudAPI built its User-Agent without the extension context; it now receives the context at construction and every request carries the actual version.
- **Code index batch size now follows settings changes.** The embedding batch size (`tumble-code.codeIndex.embeddingBatchSize`) was captured once when the indexing services were created, so changing it mid-session left the scanner and the file watcher batching at the old size until restart. Both now read the setting on every scan and batch pass.
- **Code blocks now recolor after a theme switch.** Syntax colors are baked into each code block when it is highlighted, so switching between light and dark mid-session left finished blocks in the old palette; they now re-highlight with the new theme immediately.
- **Doubled error prefix when fetching LiteLLM models.** An unexpected LiteLLM response shape no longer reports "Failed to fetch LiteLLM models:" twice in the error message.
- **MCP server toggle failures are reported.** Enabling or disabling an MCP server whose connection could not be re-established no longer fails silently; the error is logged and the server's error state is pushed to the server list instead of being swallowed as a capabilities refresh.
- **MCP servers on Windows.** Arguments of a local MCP server are passed exactly as written, so values containing `&`, `|` or `%` no longer break or change the command. When the server's command cannot be found, the server list now says which command is missing and that it must be installed and reachable through PATH, or given as a full path.
- **Request time reaches the cloud metrics page.** The extension and the CLI measured how long each model request took but dropped that figure before sending it, so the Duration card on the metrics page always read 0s. Requests made after updating are counted; earlier ones cannot be recovered.
- **"current" label in "Apply this configuration to other modes".** The list now marks the modes that already use the shown API configuration; the label never appeared before.
- **Watching a long job is no longer stopped as a loop.** A command repeated to check on a running job (for example `sleep 300; tail -1 build.log`) used to be stopped at the fourth call as a suspected loop. It now runs as long as each call returns something new; a call that keeps returning the same result is still stopped.
- **Stricter script protection in the Tumble panels.** The panels' content security policy now uses an unguessable value per page, and an unusual OpenRouter base URL can no longer alter that policy.
- **Mail links in answers.** Clicking a mail link or an in-page link in a chat answer no longer tries to open a file with that name; mail links open your mail program again.

## 1.2.0

Released 2026-10-29

### New

- **Organizations in the self-hosted cloud.** An Authentik group with the attribute `tumble_organization` is an organization (a second group with `tumble_organization_admins` names its admins), and a task belongs to the organization selected in Tumble Code when it starts. Settings list your organizations and their members with a link to Authentik, where they are managed; the cloud now needs `AUTHENTIK_API_TOKEN` in `.env` (see its README).
- **Projects in the self-hosted cloud.** Settings now lead to a Projects page: every clone and worktree of a repository is one project, a folder without git is a project too, and folders that belong together can be merged. Each project has a recall setting, off by default, that will decide which earlier sessions Tumble Code may look up.
- **Searchable past sessions in the self-hosted cloud.** For a project whose recall is switched on, the cloud keeps a short summary of every session (what was asked, what was concluded, which files were touched) and searches it in milliseconds; a task page can keep its session out of recall.
- **Recall of past sessions.** When you are signed in to Tumble Code Cloud and recall is turned on for the project, the agent can search earlier sessions and read what was asked and concluded there. Every worktree of a repository counts as the same project.

### Improved

- **CLI: the input bar stays at the bottom of the terminal.** The prompt bar now docks to the bottom terminal row like Claude Code instead of floating under the transcript. Scrolling, `/clear` and resize keep it in place.
- **Self-hosted cloud metrics by project and by model.** The usage metrics page opens with a table of your projects (or models) with their tokens, cost, share of the cost, calls and tasks. A click on a name shows the whole page, charts and session quality included, for that project or model alone; the page remembers the grouping you picked.
- **Self-hosted cloud metrics for an organization's admin.** An admin of an organization picks it in a new Space selector on the usage metrics page and sees the organization's usage from every member, with a table per user next to the project and model ones; a click on a member shows the whole page for that member alone. Members who are not admins see only their own usage, as before.
- **Self-hosted cloud project names are unique in their space.** When two people's folders without git share a name, the second project is named after its owner, such as `notes (alice)`, and its page and the Projects list say it was renamed automatically until someone saves a name. Renaming a project to a name its space already uses is refused.
- **Self-hosted cloud dataset page in tabs.** The Dataset page is split into Overview, Export, Tasks and Recording, so the recording switch and your anonymization terms no longer sit in the middle of the figures, and every recorded task is listed page by page.
- **Self-hosted cloud projects as a list.** Settings / Projects is a paged table, one row per project, filtered by name or repository, by space and by whether recall is on. A project opens on its own page, where you rename it, choose its recall setting and merge it into another project by typing that project's name.
- **Self-hosted cloud stays fast with a long history.** The usage metrics, diagnostics and task list pages now read running totals the cloud keeps as requests arrive instead of every model request and task on each view, so with 200,000 tasks and 4.4 million requests an organization's all-time metrics open in about two seconds instead of over a minute and the task list in about a tenth of a second. The upgrade prepares the history stored before it once, which takes a few minutes on a history that large.
- **Self-hosted cloud settings in tabs.** The web panel's Settings has tabs for Retention, Projects and Organizations, and a page inside Settings shows where you are with a path back (Settings / Organizations / name).

### Fixed

- **A repository can no longer pre-approve commands on a fresh install.** The commands that run without asking come only from your own settings: the first folder opened after installing no longer copies its workspace setting into them, and the setting can no longer be set per workspace.
- **CLI: an answer full of escaped dollar signs no longer freezes the terminal.** A line with thousands of `\$` renders at once, and an escaped dollar such as the one in `echo \$HOME` no longer starts a formula.
- **CLI: the cloud sign-in ignores a callback that arrives before the sign-in started.** The terminal's sign-in listener now accepts only the callback carrying the state of the sign-in it opened, so a request sent to its port earlier can no longer end the sign-in.
- **CLI: an answer full of unclosed brackets no longer freezes the terminal.** Lines with thousands of `\[`, `\(`, `[` or `[a](` render at once, and a link whose address holds parentheses keeps its whole address.
- **CLI: settings, history and secrets files are readable by you only.** The CLI now creates `~/.roo` for its owner only and writes `cli-settings.json`, `cli-history.json` and its secrets file with owner-only permissions from the moment they are written, also when an older version left them readable by other users.
- **CLI: upgrades and installs are verified.** `tumble upgrade` runs the installer of the exact release it installs instead of the latest development version, and the installer checks the download against the release's published checksum before unpacking it.
- **Self-hosted cloud: a date at the end of the calendar no longer breaks the task list.** A filter date such as 9999-12-31 is now ignored instead of making the list fail on every visit, and malformed image uploads get a clear error instead of a server error.
- **Self-hosted cloud metrics stay readable whatever a client reports.** A model request reporting impossible usage (billions of tokens, a negative or astronomical cost, a model name with control characters or kilobytes long) no longer breaks an organization admin's metrics page or the upgrade: such a figure counts as zero and a name is cleaned and cut to 256 bytes.
- **Self-hosted cloud: an error report full of dashed words no longer stalls the server.** Grouping a report whose message was one long run of words joined by dashes took up to a second and held every other request; it now takes a moment and runs beside other requests instead of in front of them.
- **Self-hosted cloud: one long error report can no longer stall the server.** Grouping an error report with a long run of letters and digits in its message took seconds to minutes and held every other request; it now takes a moment, and reports are grouped as before.
- **Self-hosted cloud: parallel dataset uploads can no longer exhaust the server's memory.** The server now parses only a few recorded LLM exchanges at a time and asks the extension to retry the rest a few seconds later.
- **Self-hosted cloud: one account can no longer disturb another's data or pages.** A client can only link its own tasks and update its own task rows, one task's odd text or time no longer stops recall for everyone, single events and live updates are bounded in size and in database use, and long breakdown tables on the metrics page fold their smallest rows.
- **Self-hosted cloud: one odd message can no longer freeze a task or share page.** Messages full of unclosed formula openers, thousands of formulas, emphasis marks or unclosed HTML tags now render in a moment; a message too costly to format is shown as plain text.
- **Self-hosted cloud: signing out stops the live task view in open tabs.** A web panel tab left open no longer keeps receiving a task's live updates after its session was signed out or has expired.
- **Self-hosted cloud: a message with a malformed time no longer breaks its task page for good.** The task page and its share link open even when one stored message has no valid time.
- **Provider API keys never reach the cloud.** Everything sent to the cloud (diagnostics, synced and live task messages, recorded exchanges, error reports) now has every stored provider key, custom header value and code-index key removed, also when an error message quotes it, along with passwords written into a web address and short `sk-` keys.
- **Self-hosted cloud: the request rate limit now applies.** `RATE_LIMIT_REQUESTS_PER_MINUTE` limits every page and API route per client address and route, as documented; before, it only applied to the health check. The extension's own event, image and LLM-exchange uploads stay outside it.
- **Self-hosted cloud: a huge retention limit no longer breaks the settings page.** The retention form now refuses numbers above its maximum with a message instead of saving them, and a too large age saved earlier no longer makes the settings page and the scheduled cleanup fail.
- **Self-hosted cloud: hiding secrets in long texts no longer stalls the server.** Some texts, such as many blank lines or a broken private key, made secret redaction for recall and dataset exports take seconds; it now takes the same time as any other text, and recall cards are built without holding up other requests.
- **Self-hosted cloud: share links can be revoked and follow the organization's expiry.** The task page shows a task's share link with a "Stop sharing" button that turns it off at once. A link shared within an organization now stops working after the organization's share expiration period.
- **Self-hosted cloud: switching task sharing off now works.** `ENABLE_TASK_SHARING=false` and `ALLOW_PUBLIC_TASK_SHARING=false` now hold for tasks without an organization too, and they also close the links shared before the switch: a public link then needs a sign-in, and with sharing off only the task's owner can open it.
- **Self-hosted cloud: shared pages no longer reveal their address to other sites.** Images and links on a web panel page, a shared task above all, no longer tell other sites the page's address, and downloads keep their names whatever characters a task id holds.
- **Self-hosted cloud: a sign-in finishes only in the browser that started it.** A sign-in link opened by somebody else, or a sign-in page handed to another browser, can no longer complete there, and reusing an old sign-in link shows an error page instead of a server error.
- **Self-hosted cloud: long streamed answers no longer slow the server down.** Saving a message while it streams now costs the same for every chunk however long the message gets, and the server keeps only a bounded number of unsaved chunks in memory.
- **Self-hosted cloud task duration counts only the model's time.** A task's duration on the task list and the usage metrics page is now the sum of its model requests, each from sending it to the end of the answer, so waiting for you, approvals, running commands and continuing a task days later no longer count. A task with subtasks shows the duration of the whole run, where time in which several subtasks worked at once counts once. Tasks recorded before this version show no duration.
- **Self-hosted cloud: a message full of `<task>` tags can no longer stall the server.** Working out a task's title from such a message took seconds to minutes and held every page and live connection; it now takes a moment, with the same titles as before.
- **Self-hosted cloud task list groups by project.** The task list now groups and filters by the same projects as the metrics and projects pages: every clone and worktree of a repository is one group, named after the project, and the search finds a project's name. Each task still shows the folder it ran in.
- **Self-hosted cloud task list remembers your view.** The task list now reopens with the filters, grouping and sort you last used and with the groups and subtask trees you left open; everything else starts closed. The project and model filters always offer every project and model, also after you picked one.
- **Commands run only in a directory of the workspace.** A working directory the model picks for a command must now lie in the workspace, and the `.rooignore` and protected-file checks look at the files the command would really touch from there, so a command that runs elsewhere has to say so in its own text, where you see it.
- **Searching commits after `@` can no longer run a command.** Text typed in the commit search, including quotes, `$(...)` or backticks, is searched for as text, and the search waits until you stop typing instead of running git on every keystroke.
- **Dataset page lists projects to leave out, not every folder.** The self-hosted cloud's dataset page now offers each project once, with every clone and agent worktree of it included, and leaving a project out keeps all of its tasks out of the export.
- **More wrappers can no longer carry a denied command past the deny list.** Commands run through `su -c`, `script -c`, `busybox`, `strace`, `chrt`, `cpulimit`, `fakeroot`, `firejail`, `systemd-run`, `parallel`, `ssh` and `gdb --args` are checked like the command itself, `find -delete` counts as `rm`, and inline code (`python3 -c`, `node -e`, `gdb -ex`, `vim -c`, an awk program calling `system()`) asks for approval while your deny list has entries.
- **A denied command can no longer slip past the deny list inside another command.** Commands run through `env`, `nice`, `sudo`, `timeout`, `xargs`, `find -exec`, `sh -c`, `eval`, `npx`, `git -C` and similar wrappers are checked like the command itself, and a wrapper in your allowed list no longer approves whatever it runs: that has to be allowed too.
- **Searching a saved tool output or the task history can no longer freeze the extension with a choice inside a repeat.** Patterns such as `(a|a)*b` or `(a{1,5})+b`, which could take seconds to minutes on one line, are searched for as plain text, like the nested repeats before them.
- **Signing out of the cloud always signs you out.** A session token that was being renewed at the moment you signed out no longer keeps you signed in, and the CLI's `tumble auth cloud status` shows signed out right away.
- **Deleting a project MCP server no longer starts the ones you declined.** Removing one server from a project's `.roo/mcp.json` restarts only the servers you agreed to; the others still wait for your consent.
- **An MCP tool's "always allow" now comes from the server that runs it.** When a project and your global settings have an MCP server of the same name, the project's server no longer borrows the global server's "always allow" for a tool of the same name.
- **Mermaid diagrams in chat no longer keep links or click actions.** Diagrams written by the model render in Mermaid's strict mode, so a `javascript:` link or a click callback in the diagram text is dropped instead of becoming part of the chat view.
- **Links in the chat only open web pages and mail.** A link that would run a VS Code command, open a local file or start another program is no longer opened, in the extension and in the CLI, and on Windows the CLI no longer passes a link through the command prompt.
- **A link can no longer swap your OpenRouter key.** "Get OpenRouter API Key" now starts a sign-in that only this window can finish, protected by PKCE; an OpenRouter sign-in link you did not start is ignored instead of replacing the key in your profile.
- **Temporary copies of your conversations are no longer readable by other users of the machine.** Markdown previews, task history and diagnostics files, images opened from the chat, the zsh startup folder, custom tool builds and the CLI's run folder now go into folders only you can open, so another account can no longer read them or redirect the writes.
- **A repository's own custom tools no longer run without asking.** With custom tools turned on, the tools in a project's `.roo/tools` folder load only after you agree to them, and you are asked again when they change; your own tools in `~/.roo/tools` load as before, and nothing loads while the experiment is off.
- **Opening a repository no longer starts its MCP servers without asking.** The servers in a project's `.roo/mcp.json` start only after you agree to the commands or addresses they use, and you are asked again when those change. The CLI asks in the terminal; a run without a terminal starts only the servers you already agreed to.
- **Protected settings stay protected on Windows when code writes the path with `/`.** An auto-approved `node -e` or `python -c` command that names VS Code's settings folder with forward slashes now asks first, as it already did with backslashes.
- **Protected configuration files stay protected from shell commands and from subfolders.** A command that would write a protected file such as `.roo/mcp.json` or `.vscode/settings.json` now asks first, even when the command itself is auto-approved, and protection also covers the workspace root when a task runs in a subfolder, your own `~/.roo` and VS Code's user settings, and links that lead to those files.
- **Shell commands can no longer rewrite your global MCP settings without asking.** A command that writes a protected file through `~`, `$HOME`, a path only known when it runs, or inline code such as `python3 -c` that names a protected location now asks first, even when the command itself is auto-approved.
- **Searching a saved tool output can no longer freeze the extension.** A search pattern that would take forever to match is searched for as plain text, as task history search already does.
- **A slow search pattern can no longer freeze the extension.** Searching a saved tool output or the task history now stops after 2 seconds, however the pattern is written, and tells the model to search for something simpler.
- **Your cloud sign-in token is no longer saved with requests waiting to be retried.** Requests that failed and wait for another try are stored without the token, a retry signs them with the current one, a token saved by an earlier version is removed, signing out always empties the waiting list, and the CLI keeps its state files readable by you only.
- **`.rooignore` holds up better against shell commands.** Reads through `dd if=`, `git show REV:path`, `git cat-file` and globs such as `cat sec*/key.txt` are blocked like other reads, and commands whose reads cannot be checked (a recursive `grep -r`, `tar`, `cp -r` or `find -exec cat` over a folder holding ignored files, inline `python3 -c` code, a path from a variable) now ask for your approval instead of running automatically.
- **Files in `.rooignore` can no longer be read through a slightly different command.** Commands that read or copy files are checked however the path is written: quoted, absolute, built from `$(pwd)`, after `cd`, inside `sh -c`, `sudo` or `$(...)`, and with more readers such as `cp` and `base64`.
- **A task id can no longer point task files outside the task storage.** A new task started with an id that is no plain name is refused instead of writing its conversation and checkpoint repository wherever the id pointed.
- **Task sync uploads only images inside the workspace.** An image a chat message points to is sent to Tumble Code Cloud only when the file really lies in the task's workspace, so a path outside it, or a link in the repository leading out of it, no longer uploads your other files.
- **Self-hosted cloud: usage from before the upgrade lands in the right quarter of an hour on SQLite.** When the usage summary was first built on a SQLite install, an event in the last microseconds of a quarter (for example 10:14:59.999999) was counted in the next quarter; it is now counted where ingest counts it.
- **`web_fetch` can no longer reach this machine or the local network through another spelling of a name.** A trailing dot (`localhost.`) no longer gets past the check, and a public-looking name whose address is local or private (such as `127.0.0.1.nip.io`) is refused too, also after a redirect.
- **Self-hosted cloud: a long space name no longer runs off a project's page on a phone.** The hints on a project's page now wrap a space name written as one long word instead of letting it spill past the screen edge.
- **A symlink in the workspace that points elsewhere now counts as outside the workspace.** Reading or editing through such a link asks like any other file outside the workspace, and the changed-files panel no longer shows the contents of a file a link points to outside the workspace.

## 1.1.2

Released 2026-10-25

### Fixed

- **The extension page no longer freezes VS Code.** Checkpoints now live in `~/.roo/checkpoints` instead of the extension's data folder, which VS Code walks whenever you open the Tumble Code page or switch its tabs. Checkpoints taken by earlier versions stay where they were; move `<data folder>/tasks/<task id>/checkpoints` to `~/.roo/checkpoints/<task id>` if you want to keep using them.

## 1.1.1

Released 2026-10-25

The CLI now ships in the same release as the extension, under the same version number, and it draws images, diagrams and math formulas in terminals that can show them.

### New

- **CLI: `/copy`, `/export`, `/resume` and Ctrl+R.** Copy the last answer or code block, save the conversation as Markdown, reopen an earlier task of the workspace, and search your previous prompts as in bash.
- **CLI: `tumble doctor`.** Checks Node.js, the extension bundle, ripgrep, the global MCP servers file and the cloud API, one line per check.
- **CLI: images and diagrams.** In terminals that draw images (kitty, Ghostty, WezTerm, iTerm2, foot, xterm, the VS Code terminal) the CLI shows the images an answer points to, and it draws mermaid diagrams everywhere, with box-drawing characters where images are not available. `TUMBLE_IMAGES=off` turns images off.
- **CLI: math formulas.** A formula on a line of its own is drawn as an image where the terminal can show one; everywhere else formulas read as Unicode text, for example `∫_(-∞)⁰ (3x³ + 6x + ½) dx`.
- **CLI: per-model settings.** A `models` entry in `~/.roo/cli-settings.json` can set its own provider, base URL and API key, a model size (standard, slim or compact), a limit of concurrent requests and shortening of old reasoning; `maxParallelSubagents` caps all subagents at once.

### Improved

- **CLI: clean exits.** Ctrl+C, a kill signal or a crash restore the terminal and print the error with the path of the debug log, and `NO_COLOR` turns colour off.
- **CLI: diffs show the change in long lines.** When the change sits beyond the visible width, the diff starts just before it, and the changed columns are highlighted.
- **CLI: local time.** `tumble list` and `/export` show local time with its offset, and a new `timeZone` setting covers systems without a time zone.
- **CLI: messages typed while the task works are queued**, as in VS Code, and a task waiting for its subagents answers them right away.
- **CLI: commands that could not work are gone.** `tumble auth login`, `logout` and `status` and `tumble list models` are removed; `tumble auth codex` stays.
- **CLI: the same defaults as the extension.** Claude models run at their own default reasoning effort, and OpenRouter defaults to Claude Opus 5.
- **One release for the extension and the CLI.** Both ship together under one version number, with one changelog. The installer and `tumble upgrade` take the CLI from the latest Tumble Code release.

### Fixed

- **CLI: settings that were silently ignored.** The base-URL environment variables (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL` and the others) are read, a reasoning effort for the `openai` provider reaches the model, and `--base-url` with `mistral` stops with an error instead of being dropped.
- **CLI: print and JSON output.** No message is skipped or printed twice, and a resumed task no longer emits stray events from its history.
- **CLI: typing and layout.** The first characters typed right after start are no longer scrambled, no blank row stays under the footer, and an oversized image no longer freezes or crashes the CLI.
- **CLI: no exit when the cloud profile cannot be read.** A signed-in CLI no longer stops in the middle of a task when the cloud answers the session refresh but fails to return the user profile; the failure is logged instead.
- **Commit search without a match.** Searching commits in the chat input for text that matches nothing no longer shows one empty commit.
- **Clear errors from Z.ai and Moonshot.** A refused or failed request now names the provider and the cause, for example `Connection error. (connect ECONNREFUSED 127.0.0.1:8080)`, instead of a bare "Connection error.".
- **Reading an empty file.** The agent is told that an empty file is empty instead of being shown a single blank line.

## 1.1.0

Released 2026-10-24

The first Tumble Code release on the Visual Studio Marketplace. Tasks keep running in the background, parallel subagents report into the task history, and the chat has a calmer look, full keyboard access and much faster streaming in long tasks. The CLI is rebuilt around the terminal's own scrollback and supports every provider of the extension. Tumble Code now needs VS Code 1.102 or newer.

### New

- **Tasks keep running in the background.** Opening another task or the home screen no longer stops a working task. The task history marks working tasks with a spinner and tasks that wait for you with an attention icon, and lists them first.
- **Parallel subagents in the background.** `run_parallel_tasks` returns as soon as the first subagent finishes and `wait_for_subagents` collects the rest, so you can keep talking to the task meanwhile. Subagents are no longer cut off after 50 turns; they stop only when they are stuck, and say why.
- **Subagent transcripts.** Open the whole conversation of a subagent from the subagents panel or the task history, and stop, answer or guide it from there. Subagents appear in the history as subtasks, with their own cost and tokens.
- **Several editor tabs.** Work in several Tumble Code tabs at once. Open one with the Tumble button in the editor title bar, the "Open In New Tab" button or the new Tumble Code entry in the status bar.
- **Pinned tasks.** Pin a task to keep it at the top of the task history and the recent tasks.
- **Skills in the `/` menu.** Skills replace custom slash commands: the menu lists every skill of the current mode, and `/skill-name` runs it.
- **Vision is a built-in mode.** It turns images into text descriptions for modes whose model cannot see images.
- **Model size for small models.** A provider profile can run in standard, slim or compact mode. Compact uses a short system prompt and a minimal toolset for models with a small context.
- **Reasoning effort for Claude.** Anthropic, Vertex and Bedrock profiles choose the reasoning effort (low to max, as each model offers), also with thinking off.
- **Return reasoning to the model.** OpenAI-compatible profiles can send the model's reasoning back to it (GLM, DeepSeek R1, local vLLM) and shorten old reasoning when the context fills up. This replaces the "Enable R1 model parameters" toggle.
- **Max concurrent requests per profile.** Limits how many requests one provider takes at once, for example the parallel slots of a local server.
- **New models.** Claude Opus 5, Opus 5.5, Sonnet 5, Sonnet 5.5, Haiku 5.5 and Fable 5.1; GPT-6 Astra, Sol and Luna; Gemini 4 Argon and 3.8 Flash; Grok 4.6; Kimi K3; DeepSeek V4.1 Flash; GLM-5.3, now the Z.ai default.
- **Readable diffs in a narrow sidebar.** Unchanged lines fold away, the file header keeps its +N -M counts in view, and "Open diff" shows the patch in an editor tab.
- **CLI: rebuilt around the terminal scrollback.** Finished messages go into the terminal's own scrollback, so the history scrolls, survives a resize and can be copied. Tool calls get compact previews, file edits show a coloured diff, and ctrl+o shows everything, live while a block still runs.
- **CLI: every provider of the extension.** The CLI offers the same providers as the extension, starts with the provider settings the extension mirrors to `~/.roo/cli-settings.json`, and signs in to ChatGPT with `auth codex login`.
- **CLI: MCP servers.** Global servers live in `~/.roo/mcp.json`, the `/mcp` panel shows, restarts and toggles them, and an MCP approval names the server, the tool and its arguments.
- **CLI: new commands and settings.** `/clear`, `/model`, `/login` and `/logout`; `tumble auth cloud login`; per-model context window and prices, and a configurable command timeout, in `~/.roo/cli-settings.json`.
- **CLI: password prompts.** A command that asks for a password (a private git clone, an ssh key passphrase) asks in a prompt inside the CLI; the answer never reaches the transcript or the model.
- **CLI: clearer status.** A context bar in the footer, a step timer next to the total time, and the cloud connection in the status line.

### Improved

- **Much faster in long tasks.** The chat view receives each new message on its own instead of the whole conversation again (73 GB down to 1.2 GB over 1,054 real tasks), streaming no longer re-reads the tool history on every token, and large tool calls and long reasoning refresh ten times a second.
- **The chat panel opens faster.** It loads only English plus your language, and loads the math renderer, the diagram engine and the plan review screen the first time they are needed.
- **One calm look.** The chat, settings, MCP, marketplace and history share one frame style, and buttons that used to appear only under the mouse are always visible.
- **Keyboard and screen readers.** Tool rows, menus, dialogs, the mode picker, the to-do list and the task history work with the keyboard, and about fifty icon buttons have names that screen readers announce.
- **Task history.** Every task shows its mode, start time, result, cost and tokens, and the cost includes all its subtasks and subagents.
- **Stop stops the server.** Stop now closes the model request on every provider, so the server stops generating and billing at once.
- **Cheaper memory.** The memory writers ask one short question (about 2,000-3,000 tokens instead of 40,000-60,000), work with small local models, write notes in English and also run after a normally finished chat.
- **Smarter retries.** An invalid key, a forbidden request or an unknown model (401, 403, 404) stops instead of retrying forever, a silent connection times out after the API request timeout, and a "context window exceeded" retry really sends a smaller request.
- **System prompt.** Each mode is told which tools it lacks and how to delegate, the model gets the local time, and a DOING TASKS section gives it engineering defaults.
- **Diagrams and code.** Mermaid diagrams follow the colour theme, and code blocks highlight 41 more languages.
- **Diagnostics in the output panel.** Warnings and errors go to View > Output > Tumble Code with their time and level; detailed debug lines appear while the debug setting is on.
- **Smaller extension.** About 20 MB less to download: unused parsing grammars, libraries and Microsoft's deprecated webview UI toolkit are gone.
- **Provider cleanup.** Seven redundant providers are retired (Poe, Unbound, Requesty, Vercel AI Gateway, Baseten, SambaNova, Fireworks), models their providers shut down are gone, and OpenRouter, Vertex and Bedrock default to Claude Opus 5. Saved profiles keep loading.
- **Removed: AI image generation.** The experimental `generate_image` tool and its settings are gone; attaching and reading images work as before.

### Fixed

- **Costs that were too low.** Anthropic and MiniMax now count the real output tokens, cache writes are counted on OpenAI and OpenAI-compatible servers, Claude Opus 5 and Sonnet 5 get prompt caching on Anthropic, and stale prices (Sonnet 5, GPT-5.6, DeepSeek, Z.ai) are corrected.
- **Polish and other non-English letters** no longer show up as `\u0142`-style codes in results, questions, to-do lists and subtask messages, also in older tasks.
- **Answers shown twice or late.** A plain-text final answer is shown once, and streamed text no longer lags one chunk behind.
- **Settings stay in step.** Switches and MCP controls agree between the sidebar and editor tabs, Save no longer flips MCP or `.rooignore` settings, and a settings import no longer breaks provider profiles.
- **MCP servers.** A failed server stays listed with its error and can be restarted, editing the settings file restarts only the changed server, and no server process is left behind when VS Code closes.
- **Codebase indexing.** A file saved without changes no longer drops out of the index, stale entries are removed reliably, a wrong vector dimension is explained at once, and added workspace folders are indexed.
- **File edits.** `apply_diff` tolerates more formatting slips and reports every failed block, HTML entities are written as the model sent them, and `write_to_file` always writes to the requested path.
- **Storage.** A damaged task file is kept as `.corrupt-<time>` instead of being overwritten, writes survive a power loss, and storage errors show in a banner with the cause.
- **Security.** Command auto-approval follows bash quoting rules, so a denied command can no longer slip through next to an allowed one; commands denied in VS Code settings are honoured; shipped libraries are updated to patched releases.
- **Self-hosted cloud.** Editor-tab tasks appear in the cloud, the web Resume button resumes the task, web commands reach the task and window they are meant for, and the bridge reconnects after a server restart.
- **Subtask loops.** A subtask can no longer delegate to its own mode, and subtasks nest at most five levels deep.
- **Chat rendering.** Formulas render again, prices such as "$5 and $10" stay plain text, and file links (including Windows paths) open the file.
- **LM Studio and Windows freezes.** An unresponsive LM Studio no longer blocks a task, and Windows no longer looks up the OS name before every request.
- **Terminal and search.** Commands keep your system locale, file search finds ripgrep on VS Code 1.130 and later, and an invalid search pattern is reported to the model.
- **Background tasks use their own mode.** A background task, subagent or subtask gets the tools, rules and MCP servers of its own mode.
- **CLI.** MCP tools no longer hang in the default `allow` mode, a password-asking command can no longer freeze the interface, options after the prompt are reported instead of ignored, and fast arrow keys select the right item.

## 1.0.0

Released 2026-08-26

Tumble Code is a new tool: the community fork of Roo Code, refocused on local inference engines (Ollama, LM Studio, llama.cpp and other locally hosted models) so you can run AI coding assistance on your own hardware without paying per token. The display name, publisher, URLs and output channel read "Tumble Code"; command and view IDs (`roo-cline.*`) are kept, so your keybindings keep working. Settings moved from `roo-cline.*` to `tumble-code.*`, and the first launch offers to migrate them from Roo Code.

### New

- **Vision mode.** Gives text-only models eyes: any mode can hand an image to Vision mid-task and get back a text description.
- **Reviewer mode.** Reviews a change against the task's intent, reads the code around it, consults recorded decisions and ends with a clear verdict.
- **Self-hosted cloud.** A backend you run yourself (a Dockerized Python API with Authentik sign-in) for task sharing and remote control, with a web dashboard of tasks, costs and usage metrics.
- **Agent interchange with Claude Code.** Tumble Code and Claude Code on the same machine hand tasks to each other and read each other's plans and sessions.
- **Background model.** A separate, cheaper model for context compaction and memory, with a fallback to the task's model.
- **Parallel subagents with worktrees.** Subagents run side by side in separate git worktrees.
- **Semi and fully autonomous auto-approve.** The auto-approve control shows the active level through its icon, border and label.
- **Per-mode MCP allowlist.** Choose which MCP tools each mode may use.
- **Architect plan approval.** Architect mode produces a plan you approve before work starts.
- **More.** Eager web search in Ask mode, a context usage bar, a terminal shell choice, custom notification sounds, GitHub-style alerts in the chat, and one API profile for several modes at once.
- **New models.** Claude Opus 4.7 and 4.8, Fable 5, GLM-5.1 and 5.2, DeepSeek V4, Gemini 3.5 Flash, GPT-5.5 and 5.6.

### Improved

- **Fewer wasted tokens.** Compaction no longer re-bills the whole context every other turn, models call more tools per turn and re-read files less, and a lighter, non-destructive compaction keeps long tasks coherent.

### Fixed

- **Diff view.** No more crashes, silent save failures or stale dirty tabs.
- **Terminal.** Running processes stop when a task is cancelled.
- **Providers.** Custom Gemini model ids are honoured, truncated Grok diffs are repaired, temperature is left out for models that reject it, and LM Studio loads models before the base URL is saved.
- **Code indexing.** Retries connection failures and explains a vector dimension mismatch.
- **Chat.** No crash on very large transcripts, no repeated celebration sound, and Shift+Enter keeps inserting newlines.
- **Translations.** Missing texts filled in across 17 languages.

## Before 1.0.0

Tumble Code continues [Roo Code](https://github.com/RooCodeInc/Roo-Code). Its releases up to 3.53.1 are in the [Roo Code changelog](https://github.com/RooCodeInc/Roo-Code/blob/main/CHANGELOG.md).
