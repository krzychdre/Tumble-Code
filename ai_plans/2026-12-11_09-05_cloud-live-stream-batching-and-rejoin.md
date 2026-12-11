# Live cloud stream in batches; the task page catches up after a dropped connection

Status: done on branch `fix/bridge-stream-batching`.

Touched:

- `packages/cloud/src/bridge/BridgeOrchestrator.ts` (+ `__tests__/BridgeOrchestrator.test.ts`)
- `self-hosted-cloudapi/src/realtime/sio.py` (`on_task_join`), `src/web/presenters/task_detail.py` (`_load_task_messages`)
- `self-hosted-cloudapi/src/web/static/live.js`
- `self-hosted-cloudapi/tests/test_bridge.py`, `tests/browser/live_checks.html`, `tests/test_browser_js.py`

## Symptom

The owner asked for three things:

1. Copying data to the cloud must be asynchronous; the extension must never wait for the cloud.
2. With a lot of streamed data (reasoning, answers, command output) the web page may draw less often, in batches,
   instead of re-rendering every few milliseconds.
3. When the phone's page loses its connection (locked screen, another app), opening the page again must reconnect and
   fill in what was missed. Today that takes a page reload.

## What was happening

**HTTP uploads** were already fire-and-forget: `CloudService.captureEvent` does not await `TelemetryClient.capture`,
`ExchangeRecorder.send` queues its delivery, `ErrorReporter` sends from a detached `void (async () => ...)()`.

**The bridge** was the problem. `TaskMessageLog.updateClineMessage` emits `TumbleCodeEventName.Message` for every
streamed chunk, with the whole text so far, and `BridgeOrchestrator`'s bus listener ran, synchronously in the
emitter's stack: `redactSecrets` over the whole message (every stored secret `replaceAll` plus nine regex passes), the
socket.io JSON encode, and the send. The work grows with the message, so a long answer cost O(n^2) on the extension
host's thread per answer. Only reasoning was already throttled (`REASONING_PARTIAL_POST_INTERVAL_MS`); text and tool
partials went per chunk. The server buffers partial rows before the database (`partial_buffer.py`) but relays every
chunk to the browser, where `live.js` ran `upsert` (Markdown render and row patch), `refreshActivity` and
`applyMetrics` (a pass over the whole conversation) for each one.

**Reconnect.** socket.io reconnects by itself (backoff capped at 5 s). But `on_task_join` answered with no
messages and the page's only source of rows after load is the relay, so everything relayed while the page was away
was lost until a reload. A second gap: after a short lock (under the ping interval plus timeout, 25 s + 20 s) the
server has closed the socket while the page still thinks it is connected, until its own ping deadline passes.

## Fix

- `BridgeOrchestrator.onTaskMessage`: an `updated` event of a `partial` message is held per `taskId:ts`, newest
  revision only, and sent by one timer every `PARTIAL_SEND_INTERVAL_MS` (250 ms). Redaction and encoding happen at
  send time, so the per-chunk cost on the extension host is a `Map.set`. Any other message first sends what is held
  (order kept) and drops a held revision of itself. `stop()` sends what is held before unregistering.
- `live.js`: relayed messages wait up to `DRAW_MS` (100 ms) and are drawn together, newest revision per `ts`, with one
  `refreshActivity`/`applyMetrics`. A relayed `instanceState` draws the held messages first (it may name one as the
  current ask).
- `task:join` carries `since`: the `ts` of the newest `api_req_started` the page shows (rows of the current request
  may still change: its cost, a streaming answer, a command's output; earlier rows are final). The server reads the
  stored messages from that `ts` after entering the room, so a message saved meanwhile is in the read or relayed, and
  returns them. While a join waits, relayed messages are held; `drawJoined` draws the stored rows oldest first (as
  history, like page load, so a row the extension never finished does not spin), a relayed revision replacing its
  stored one, then the rest.
- On `visibilitychange` to visible the page joins again (which also fetches the gap); a join unanswered within 5 s
  means the connection is dead, so the page opens a new one. Offline, it connects at once instead of waiting for the
  backoff.

## Tests

- Vitest (`BridgeOrchestrator.test.ts`, "a streaming message"): newest revision once per interval and redacted at
  send; a final sends the held ones first and replaces its own; `stop()` sends what is held. Mutations (no hold, no
  drop of the superseded revision, no send at stop, no clear after send) each turn a test red.
- `test_bridge.py::test_task_join_answers_with_the_messages_from_since`: rows from `since` in order, a NULL-ts legacy
  row excluded, no `messages` without `since`.
- `live_checks.html` (headless Chrome): batching, state snapshot draws held rows first, `since`, held relays during a
  join, order and history flag of the drawn rows, unanswered join reconnects, offline page connects. Eight mutations of
  `live.js` each turn a check red.

## Caveats

- `_load_task_messages` filters only when `since` is given: `message_ts` is NULL for legacy rows, and the page load
  must keep them.
- A row whose stored revision lags its last relayed one (the server's partial buffer) is drawn from the database on a
  rejoin and grows again with the next relayed chunk.
- Not measured on a real phone; the reasoning above rests on socket.io-client 4.8.3's ping timer and the code paths.
