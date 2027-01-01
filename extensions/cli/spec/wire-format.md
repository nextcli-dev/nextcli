# HTTP wire protocol: `cn serve`

## Overview

`cn serve` runs one agent session. It listens on `http://127.0.0.1:8000` by default (`--host`, `--port`). There is **no authentication**. Anyone who can connect can read the conversation and diff, give the agent tasks, approve calls and save permission rules on this machine. Keep the server on a trusted, private interface.

Send JSON with `Content-Type: application/json`. Poll `GET /state` for changes. See [Protocol Flow](#protocol-flow) for a typical client session.

## Endpoints

### `GET /state`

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

### `POST /message`

Send a nonempty string as `{"message":"Review this change"}`. Replies with `{"queued":true,"position":1}` (position is one-based). The server processes messages in order. Empty messages return HTTP 400. Slash commands here are literal prompt text, including `/exit`.

### `POST /permission`

Answer a pending call with `{"requestId":"tool-request-1","approved":true}`. The response is `{"success":true,"approved":true}` for approval, or `approved: false` for rejection. Unknown or expired requests, non-boolean decisions and conflicting flags return HTTP 400.

- `remember: true` with approval asks the server to save a rule for the pending call in its `permissions.yaml`, reload the rules and reconsider other pending calls. The response includes `remembered`. If false, this call was still approved; the rule could not be saved or activated.
- `stopStream: true` with rejection also pauses the main turn. Rejecting a background subagent's call never pauses an unrelated main turn.

### `POST /pause`

Stop the current main turn and withdraw its pending calls. Background subagents and their pending calls remain. Returns `success: true` when a turn was paused or `success: false` if the main agent was idle. Both responses include `message`.

### `POST /subagents/:id/stop`

Stop one background subagent. Returns `{"success":true}` or HTTP 404 with `error` if it isn't running. The main agent receives its report with the next message.

### `GET /diff`

Returns `{"diff":"..."}` against the main branch, or an empty diff and `error` if the repository or base isn't available (404) or the command fails (500).

### `POST /exit`

Replies with `{"success":true,"message":"Server shutting down"}` and stops the server, including its background subagents. Simply disconnecting a client does not shut it down.

## Message Types

Read `message.role` on each entry in `session.history`. The server does not send a separate `messageType` event for each tool update.

- **User and assistant messages:** Render `message.content`. An assistant entry can also contain one or more `toolCallStates`, even when its text is empty.
- **Tool calls:** Match each call across snapshots by `toolCallId`. Its `status` can be `generating`, `generated`, `calling`, `done`, `errored` or `canceled`. When present, `output` contains progress or results. Use `pendingPermissions`, not the tool status, to decide when to ask for approval.
- **System messages:** The server keeps these out of the history returned by `GET /state`.

For example, a running call can appear on an assistant entry like this (abridged):

```json
{
  "message": { "role": "assistant", "content": "" },
  "contextItems": [],
  "toolCallStates": [
    {
      "toolCallId": "call_1",
      "toolCall": { "function": { "name": "Bash" } },
      "parsedArgs": { "command": "npm test" },
      "status": "calling"
    }
  ]
}
```

## Protocol Flow

1. Fetch `GET /state` to display the current session. Keep polling while connected. The legacy client polls every 500 ms, but the protocol does not require that interval.
2. Send `POST /message` with `{"message":"Run the tests"}`. The response confirms the queue position, not completion.
3. Refresh the display from each snapshot. A tool can change status or produce output without adding a history entry.
4. If a call needs approval, show the pending request and send its `requestId` to `POST /permission` with the user's decision. For example, `{"requestId":"tool-request-1","approved":true}` approves it once.
5. To interrupt the main turn, send `POST /pause`. Continue polling for background work and pending approvals.
6. To disconnect, stop polling. To shut down the server for all clients, send `POST /exit`.

## Implementation Files

### Server Implementation

- [serve.ts](../src/commands/serve.ts): HTTP routes, session state, startup and shutdown.
- [serve.turns.ts](../src/commands/serve.turns.ts): queued messages and background reports.
- [serve.helpers.ts](../src/commands/serve.helpers.ts): stream callbacks, compaction state and permission requests.
- [serve.permission.ts](../src/commands/serve.permission.ts): decisions, saved rules and rejection with pause.
- [serve.context.ts](../src/commands/serve.context.ts): cached context estimates for polling.
- [ChatHistoryService.ts](../src/services/ChatHistoryService.ts): history entries, tool status and output.

### Client Implementation

The [legacy remote chat helpers](../src/ui/hooks/useChat.remote.helpers.ts) show how a client polls and refreshes history. Use the endpoint descriptions above for the current protocol.

### Type Definitions

- [session.ts](../src/session.ts): `ServeSnapshot`, the response to `GET /state`.
- [serve.helpers.ts](../src/commands/serve.helpers.ts): `ServerState` (internal) and `PendingPermission`.
- [Chat contracts](../../../packages/chat-contracts/src/index.ts): `ChatHistoryItem`, `ToolCallState` and `ToolStatus`.

### Testing

The [test client](../src/test-helpers/cn-serve.ts) polls a running server. See the [pause test](../src/e2e/serve-pause.test.ts), [permission tests](../src/commands/serve.permissions.test.ts) and [background subagent tests](../src/commands/serve.subagents.test.ts) for complete exchanges. The [mock remote server](../src/ui/__tests__/mockRemoteServer.ts) is a fixture for the legacy UI.

## Features

### Message Queueing

Sending another message queues it without interrupting the current turn. `position` is the message's place when accepted; `messageQueueLength` is the number still waiting at the time of a poll.

### Streaming Support

`GET /state` returns snapshots, not a stream of tokens. A client may see intermediate tool output or miss a short-lived status between polls. `isProcessing` indicates an active main turn, including time spent waiting for approval.

### Auto-shutdown

The server exits after `--timeout` seconds of inactivity (default 300) unless the main agent or a background subagent is running. Each `GET /state` resets the inactivity timer.

### Error Handling

Check the HTTP status before using a response. For example, an expired permission request returns HTTP 400. Refresh `GET /state` before prompting again; another client may have answered the request or the turn may have stopped.

## Security Considerations

The default `127.0.0.1` binding limits connections to this machine. `--host 0.0.0.0` listens on all IPv4 interfaces. The server warns when it binds to a non-loopback address, but it does not authenticate clients.

Anyone who can connect can approve tools that read or change files on the server. With `remember: true`, a client can also save allow rules in `~/.continue/permissions.yaml` on the server (`CONTINUE_GLOBAL_DIR` moves this directory). Those rules can affect future sessions even after the server shuts down.
