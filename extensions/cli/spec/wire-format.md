# HTTP wire protocol: `cn serve`

`cn serve` runs one agent session. It listens on `http://127.0.0.1:8000` by default (`--host`, `--port`). There is **no authentication**. Anyone who can connect can read the conversation and diff, give the agent tasks, approve calls and save permission rules on this machine. Keep the server on a trusted, private interface.

Send JSON with `Content-Type: application/json`. Poll `GET /state` for changes. A poll counts as activity. The server exits after `--timeout` seconds of inactivity (default 300) unless the main agent or a background subagent is running.

## `GET /state`

Returns a snapshot, not a token stream. Render the latest `session.history` rather than appending each response. Entries contain `message`, `contextItems` and, when present, `toolCallStates`. System messages are omitted. See [`ServeSnapshot`](../src/session.ts) and [`PendingPermission`](../src/commands/serve.helpers.ts).

Example (abridged):

```json
{
  "session": {
    "sessionId": "example",
    "title": "Example",
    "workspaceDirectory": "/work/project",
    "history": [],
    "usage": { "totalCost": 0, "promptTokens": 0, "completionTokens": 0 }
  },
  "mode": "normal",
  "modelTitle": "My model",
  "isProcessing": false,
  "isCompacting": false,
  "context": {
    "used": 2000,
    "window": 100000,
    "percentage": 2,
    "nearThreshold": false
  },
  "messageQueueLength": 0,
  "pendingPermission": null,
  "pendingPermissions": [],
  "subagents": []
}
```

`mode` is the server's permission mode (`normal`, `plan`, `auto`). `isCompacting` tracks foreground compaction. `context` is the same token estimate as the terminal status bar, or `null` while unavailable. `session.usage` gives cumulative session counts and cost in USD.

`pendingPermissions` lists the calls waiting for approval, oldest first. `pendingPermission` is the first one or `null`. Each has `requestId`, `toolName`, `toolArgs`, `timestamp` (epoch milliseconds), `hasDynamicEvaluation` (the tool evaluates policy per call), and optionally `toolCallPreview` and `subagent`. Use the request ID shown to the person, never an index in the queue.

`subagents` lists background subagents that are running or whose reports the main agent hasn't read. Each has `id`, `name`, `task`, `state` (`running`, `reported` or `stopped`), `toolCallId`, `startedAt` (epoch milliseconds), `progress` and `cost` (USD). Match an approval to the subagent by `subagent.toolCallId`.

`isProcessing` refers only to the main agent. A background report can start a turn without a message. Wait for the main agent to be idle, the queue empty and `subagents` empty for a final answer. If only `reported` or `stopped` entries remain while idle, their reports can be waiting for the next message after a pause, a stop or a run limit.

## `POST /message`

Send a nonempty string as `{"message":"Review this change"}`. Replies with `{"queued":true,"position":1}` (position is one-based). The server processes messages in order. Empty messages return HTTP 400. Slash commands here are literal prompt text, including `/exit`.

## `POST /permission`

Answer a pending call with `{"requestId":"tool-request-1","approved":true}`. The response is `{"success":true,"approved":true}` for approval, or `approved: false` for rejection. Unknown or expired requests, non-boolean decisions and conflicting flags return HTTP 400.

- `remember: true` with approval asks the server to save a rule for the pending call in its `permissions.yaml`, reload the rules and reconsider other pending calls. The response includes `remembered`. If false, this call was still approved; the rule could not be saved or activated.
- `stopStream: true` with rejection also pauses the main turn. Rejecting a background subagent's call never pauses an unrelated main turn.

## `POST /pause`

Stop the current main turn and withdraw its pending calls. Background subagents and their pending calls remain. Returns `success: true` when a turn was paused or `success: false` if the main agent was idle. Both responses include `message`.

## `POST /subagents/:id/stop`

Stop one background subagent. Returns `{"success":true}` or HTTP 404 with `error` if it isn't running. The main agent receives its report with the next message.

## `GET /diff`

Returns `{"diff":"..."}` against the main branch, or an empty diff and `error` if the repository or base isn't available (404) or the command fails (500).

## `POST /exit`

Replies with `{"success":true,"message":"Server shutting down"}` and stops the server, including its background subagents. Simply disconnecting a client does not shut it down.

See the [routes](../src/commands/serve.ts), [turn queue](../src/commands/serve.turns.ts) and [test client](../src/test-helpers/cn-serve.ts).
