# Throttle partial message posts to the webview

Status: done, merged as #1458

Related plans: `archive/2026-09/2026-09-26_reasoning-partial-throttle.md` (the reasoning-only throttle this
replaces).

Touched:

- `src/core/task/TaskMessageLog.ts`: `PARTIAL_UPDATE_POST_INTERVAL_MS`, the held partial post, `postMessageUpdated`
- `src/core/task/TaskStreamProcessor.ts`: the reasoning-only throttle removed
- `src/core/task/Task.ts`: dispose drops the held post
- `src/core/task/__tests__/TaskMessageLog.partial-post-throttle.spec.ts` (was `TaskStreamProcessor.reasoning-throttle.spec.ts`)
- `src/core/task/__tests__/TaskMessageLog.turn-counts.spec.ts`: the pinned post count
- `docs/architecture.md`: the provider stream path

## Symptom

The answer appeared in the VS Code chat much slower than the model produced it: llama-swap reported 500 to 900
generated tokens per second while the text in the chat crawled. The reasoning, shown in the same chat, kept up.

## What was happening

Every streamed text chunk ran `presentAssistantMessage` -> `presentText` -> `TaskAskSay.say("text", ..., partial)`,
which updates the last message in place and calls `history.updateClineMessage(lastMessage)` without awaiting it
(`TaskAskSay.ts`, the partial branch of `say`). `updateClineMessage` posted a `messageUpdated` carrying the whole
message so far. Because `say` returned at once, the lock in `presentAssistantMessage` never coalesced anything: one post
per chunk, each the whole text, so the bytes grow quadratically with the answer.

The webview cannot keep up with that rate. Its store is read through `useSyncExternalStore`, so every post is its own
synchronous render; each render re-parses the whole Markdown of the streaming row and re-derives the whole message list
in `ChatView`.

Only the reasoning had a throttle (`REASONING_PARTIAL_POST_INTERVAL_MS` in `TaskStreamProcessor`, #467), and the
streamed tool arguments are re-parsed at most every 100 ms (API P2), so their partial asks are rate-limited by
construction. The answer text had nothing.

Measured on real tasks from `globalStorage/qub-it.tumble-code/tasks` (a throwaway jsdom benchmark replaying the stream
4 characters per update through the `ChatView` derivations and `MarkdownBlock`):

| Task                          | Streamed answer | Webview cost per update                | Sustainable rate |
| ----------------------------- | --------------- | -------------------------------------- | ---------------- |
| 1047 messages, 188 API cycles | 8044 chars      | 9.7 ms (Markdown 8.5, derivations 1.1) | ~100 tokens/s    |
| 4006 messages, 903 API cycles | 2436 chars      | 8.7 ms (Markdown 3.6, derivations 5.1) | ~115 tokens/s    |
| 1047 messages                 | 280 chars       | 2.8 ms                                 | ~360 tokens/s    |

The 8 KB answer is about 2000 updates: about 19.5 s of webview work for text the model wrote in about 3 s. The
un-awaited call is inherited (May 2026); the symptom appeared as the local model got faster.

Upstream Zoo-Code fixed the same issue in PR #2120 (their #2062) with a 120 ms throttle of partial say/ask posts.

## Failure surface (before/after)

| Scenario                                       | Before                                     | After                                        |
| ---------------------------------------------- | ------------------------------------------ | -------------------------------------------- |
| Answer text at 500 tokens/s                    | one post per token, whole text each        | at most one post per 100 ms                  |
| Reasoning                                      | throttled in `TaskStreamProcessor`         | same rate, through the one shared throttle   |
| Partial tool ask                               | posted per parse (at most every 100 ms)    | unchanged rate                               |
| First chunk of a message                       | shown at once                              | shown at once (`messageAdded` or state push) |
| Stream stalls mid-message                      | last chunk shown                           | held text shown when the interval ends       |
| Another message is added or edited             | n/a                                        | held text of the previous one goes out first |
| Message finishes                               | final post                                 | one final post; the held update is not sent  |
| Abort or stream error closes a partial message | reasoning: held text flushed; text: posted | held text posted, then the edited message    |
| Task disposed / message list replaced          | reasoning: dropped                         | held post dropped                            |
| `Message` event (bridge, API) per chunk        | every chunk                                | every chunk (unchanged; the bridge batches)  |

## Fix

One throttle for every partial update, where all `messageUpdated` posts of a task are made (`TaskMessageLog`):

- `updateClineMessage` with `partial === true` goes through `postPartialUpdate`: posted at once when it is the first
  post of that message or `PARTIAL_UPDATE_POST_INTERVAL_MS` passed since the last one; otherwise held, with a timer for
  the rest of the interval. The held message is the live object, so the timer posts the latest text.
- Every other post settles the held one first (`releaseHeldPartialPost`): `addToClineMessages` and
  `postEditedClineMessage` post it; a final update of the same message drops it, since the final post carries it.
  `postEditedClineMessage` posts it even for the same message, because a view that does not take edited messages (the
  CLI) would otherwise keep the shorter text.
- A new partial message starts the interval (`addToClineMessages` records it as the message's first post).
- `overwriteClineMessages` and `Task.dispose` drop the held post (`dropHeldPartialPost`).
- The interval is `PARTIAL_ARGS_PARSE_INTERVAL_MS` (100 ms), the rate the tool-argument previews and the reasoning
  already used.

The reasoning-only throttle in `TaskStreamProcessor` (`deferReasoningPost`, `flushReasoningPost`,
`dropPendingReasoningPost`, `dispose`, `REASONING_PARTIAL_POST_INTERVAL_MS`) is gone; the reasoning case is again one
`say` call per chunk, as before #467.

## Tests

`TaskMessageLog.partial-post-throttle.spec.ts` streams through the real `TaskStreamProcessor`, `TaskAskSay` and
`TaskMessageLog`; only the provider (it records what each post carried at the time) and the task files are replaced.

- 44 KB of answer text and of reasoning at 500 tokens/s: the first chunk at once, at most one post per interval, the
  complete text in exactly one final post, every post a longer prefix, nothing posted after the stream.
- A stall posts the held text within one interval.
- Held reasoning goes out before the text message is created; interleaved reasoning still works.
- Same messages and same last post per message as a stream slower than the interval (never held).
- User cancel and stream error: the held text is posted, then the edited message.
- Dispose and a replaced message list drop the held post.

`TaskMessageLog.turn-counts.spec.ts` pins one request cycle: `messageUpdatedPosts` is now 3 (the three finishes;
was 19 + 29 + 9 + 3, one per chunk); the `Message` events stay 60.

Mutations, each reverted after: no throttle (7 tests fail), no release before an added message (1), no release before
an edited message (2), no drop on overwrite (1), an added message not starting the interval (4), the superseded held
update still posted (2), a final update not settling the held one (3).

## Notes

- The CLI receives the same throttled posts (it ran the reasoning at this rate already).
- The webview still re-renders the whole Markdown of the streaming row on each post; at 10 posts per second that is
  about 10% of a core for an 8 KB answer. Rendering only the last Markdown block anew would cut that to about 1 ms
  per post, at the cost of splitting the answer into blocks safely (code fences, lists).
- The `ChatView` list derivations stay as they are. Profiled per update: 1.2 ms in a 1328-message task, 3.8 ms in a
  4006-message task, spread evenly over eight linear passes (`computeRowMeta` 1.2 ms, `consolidateTokenUsage` and
  `consolidateCommands` 0.8 ms each, the rest less). At 10 posts per second that is 1 to 4% of a core, so neither a
  parse cache in `consolidateTokenUsage` nor reusing the derived rows while only the streaming tail changes is worth
  its code (owner decision, 2026-12-11).
- The `Message` event per chunk is unchanged: the cloud bridge batches partials itself (`PARTIAL_SEND_INTERVAL_MS`).
