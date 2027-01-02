# HTTP Wire Protocol: `cn serve`

This document describes the HTTP protocol used by `cn serve` and its clients.

## Overview

The protocol uses a polling-based REST API where:

- The server (`cn serve`) runs an Express HTTP server on `127.0.0.1:8000` by default (`--host`, `--port`)
- Clients poll `GET /state` for state snapshots (the legacy client polls every 500 ms)
- All communication uses JSON payloads (`Content-Type: application/json`)

## Endpoints

### `GET /state`

Returns a snapshot of the current session, status, pending approvals and background subagents.

**Response:**

```json
{
  "session": {
    "sessionId": "string",
    "title": "string",
    "workspaceDirectory": "string",
    "history": [
      {
        "message": { "role": "user | assistant", "content": "string" },
        "contextItems": [],
        "toolCallStates": [
          {
            "toolCallId": "string",
            "toolCall": {
              "id": "string",
              "type": "function",
              "function": { "name": "string", "arguments": "string" }
            },
            "status": "generating | generated | calling | errored | done | canceled",
            "parsedArgs": {},
            "output": [{ "content": "string" }]
          }
        ]
      }
    ],
    "usage": {
      "totalCost": 0,
      "promptTokens": 0,
      "completionTokens": 0
    }
  },
  "mode": "normal | plan | auto",
  "modelTitle": "string",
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

- `session.history` is the full display history without system messages; render the latest snapshot instead of appending.
- `session.usage.totalCost` is in US dollars.
- `context` is the same token estimate as the terminal status bar, or `null` until computed.
- `isCompacting` is `true` during foreground compaction.

`pendingPermissions` lists tool calls waiting for approval, oldest first (`pendingPermission` is the first entry or `null`):

```json
{
  "pendingPermissions": [
    {
      "requestId": "tool-request-1",
      "toolName": "Bash",
      "toolArgs": { "command": "npm test" },
      "timestamp": 1700000000000,
      "hasDynamicEvaluation": true,
      "toolCallPreview": [],
      "subagent": {
        "name": "string",
        "toolCallId": "string",
        "task": "string",
        "background": true
      }
    }
  ]
}
```

- `timestamp` is in milliseconds since the epoch.
- `hasDynamicEvaluation` is `true` when the tool evaluates policy per call.
- `toolCallPreview` and `subagent` are optional. Always answer with `requestId`, not a queue index.

`subagents` lists background subagents that are running, or whose report the main agent hasn't read:

```json
{
  "subagents": [
    {
      "id": "subagent_1",
      "name": "string",
      "task": "string",
      "state": "running | reported | stopped",
      "toolCallId": "string",
      "startedAt": 1700000000000,
      "progress": "string",
      "cost": 0
    }
  ]
}
```

- `toolCallId` matches the `Subagent` tool call and `subagent.toolCallId` in `pendingPermissions`.
- `startedAt` is in milliseconds since the epoch, `cost` in US dollars.
- `isProcessing` refers only to the main agent. It turns `true` again when a background report starts a turn without a `POST /message`.
- The answer is final once `isProcessing` is `false`, `messageQueueLength` is `0` and `subagents` is empty. When only `reported` or `stopped` entries remain while idle, their reports wait for the next `POST /message` (after a pause, a stop or a run limit).

### `POST /message`

Queues a user message for sequential processing without interrupting the current turn.

**Request Body:**

```json
{
  "message": "string"
}
```

**Response:**

```json
{
  "queued": true,
  "position": 1
}
```

**Notes:**

- Empty or non-string `message` returns `400` with `error`.
- Slash commands (including `/exit`) are sent as literal prompt text.

### `POST /permission`

Approves or rejects a pending tool call.

**Request Body:**

```json
{
  "requestId": "tool-request-1",
  "approved": true,
  "remember": false,
  "stopStream": false
}
```

**Response:**

```json
{
  "success": true,
  "approved": true,
  "remembered": true
}
```

**Options & Errors:**

- `remember` (optional, approval only): asks the server to save an allow rule for the pending call in `~/.continue/permissions.yaml`, reload rules and reconsider other pending calls. `remembered` is only included when `remember` is `true`; if `false`, the call is still approved once.
- `stopStream` (optional, rejection only): also pauses the main turn. Rejecting a background subagent's call never pauses the main turn.
- Unknown or expired `requestId`, non-boolean flags, or conflicting flags (`remember: true` with `approved: false`, or `stopStream: true` with `approved: true`) return `400` with `error`.

### `POST /pause`

Stops the current main turn and withdraws its pending permission requests. Background subagents and their pending requests keep running.

**Response:**

```json
{
  "success": true,
  "message": "Agent run paused"
}
```

Returns `success: false` with `"No active processing to pause"` if the main agent is idle.

### `POST /subagents/:id/stop`

Stops a running background subagent. The main agent receives its report with the next message.

**Response:** `{ "success": true }`, or `404` with `error` if no running subagent has that ID.

### `GET /diff`

Returns the git diff between the current branch and the main branch.

**Response (Success):**

```json
{
  "diff": "string"
}
```

**Response (Error):**

- `404`: `{ "error": "...", "diff": "" }` — not in a git repository or main branch doesn't exist
- `500`: `{ "error": "...", "diff": "" }` — git command failed

### `POST /exit`

Gracefully shuts down the server and stops any background subagents.

**Response:**

```json
{
  "success": true,
  "message": "Server shutting down"
}
```

## Message Types

Entries in `session.history` are `ChatHistoryItem` objects identified by `message.role`:

- **User messages** (`role: "user"`): user prompt text in `message.content`
- **Assistant messages** (`role: "assistant"`): model response text in `message.content` and optional `toolCallStates`
- **Tool calls** (`toolCallStates[]`): tracked on the assistant entry by `toolCallId`, with `status` set to:
  - `generating`: tool arguments are streaming
  - `generated`: tool call is ready (waiting for approval or execution)
  - `calling`: tool is running
  - `done`: tool completed
  - `errored`: tool failed
  - `canceled`: tool was canceled
- **System messages** (`role: "system"`): omitted from `GET /state`

## Protocol Flow

1. **Client starts**: Polls `GET /state` to render the current session
2. **User sends message**: Client posts to `POST /message`
3. **Server queues message**: Returns the queue position and starts processing if idle
4. **Server updates state**: Progress, tool states and approvals appear in `GET /state`
5. **Tool approval**: Client shows `pendingPermissions` and posts decisions to `POST /permission`
6. **Interruption**: Client sends `POST /pause` to stop the main turn
7. **Exit**: Client disconnects by stopping polling, or sends `POST /exit` to shut down the server

## Implementation Files

### Server Implementation

- **Main server**: [`src/commands/serve.ts`](../src/commands/serve.ts) — Express routes, startup and shutdown
- **Turn loop**: [`src/commands/serve.turns.ts`](../src/commands/serve.turns.ts) — queued messages and background reports
- **Stream helpers**: [`src/commands/serve.helpers.ts`](../src/commands/serve.helpers.ts) — callbacks, compaction state and permission requests
- **Permissions**: [`src/commands/serve.permission.ts`](../src/commands/serve.permission.ts) — `POST /permission` validation and rule saving
- **Context cache**: [`src/commands/serve.context.ts`](../src/commands/serve.context.ts) — cached context estimate for polling
- **History state**: [`src/services/ChatHistoryService.ts`](../src/services/ChatHistoryService.ts) — history entries and tool call states

### Client Implementation

- **Attach HTTP client**: [`src/attach/serveClient.ts`](../src/attach/serveClient.ts) — URL validation and typed wrappers for all serve endpoints
- **Attach TUI**: [`src/ui/attach/AttachChat.tsx`](../src/ui/attach/AttachChat.tsx), [`src/ui/attach/useAttachChat.ts`](../src/ui/attach/useAttachChat.ts) — polling interactive client for `cn attach`
- **Legacy remote chat helpers**: [`src/ui/hooks/useChat.remote.helpers.ts`](../src/ui/hooks/useChat.remote.helpers.ts) — state polling and history refresh

### Type Definitions

- **State snapshot**: [`src/session.ts`](../src/session.ts) — `StateSnapshot` and `ServeSnapshot`
- **Server state**: [`src/commands/serve.helpers.ts`](../src/commands/serve.helpers.ts) — `ServerState` and `PendingPermission`
- **History types**: [`packages/chat-contracts/src/index.ts`](../../../packages/chat-contracts/src/index.ts) — `ChatHistoryItem`, `ToolCallState` and `ToolStatus`

### Testing

- **Test client**: [`src/test-helpers/cn-serve.ts`](../src/test-helpers/cn-serve.ts) — polling helper used by e2e tests
- **Serve tests**: [`src/commands/serve.permissions.test.ts`](../src/commands/serve.permissions.test.ts), [`src/commands/serve.subagents.test.ts`](../src/commands/serve.subagents.test.ts), [`src/e2e/serve-pause.test.ts`](../src/e2e/serve-pause.test.ts)
- **Legacy mock server**: [`src/ui/__tests__/mockRemoteServer.ts`](../src/ui/__tests__/mockRemoteServer.ts) — fixture for legacy remote UI tests

## Features

### Message Queueing

- Messages are queued and processed one at a time
- `POST /message` returns the queue `position` (1-based) without interrupting the active turn
- Use `POST /pause` to interrupt the current turn

### Streaming Support

- `GET /state` returns full snapshots rather than a token stream
- `isProcessing` is `true` while the main turn is active (including while waiting for approval)
- Tool calls update their `status` and `output` in place on the assistant entry

### Auto-shutdown

- Server shuts down after inactivity timeout (default: 300 seconds, configurable via `--timeout`)
- Every request, including `GET /state`, resets the inactivity timer
- Does not shut down while the main agent or a background subagent is running

### Error Handling

- Endpoints return standard HTTP status codes (`400`, `404`, `500`) with an `error` message
- Refresh `GET /state` after a `400` on `POST /permission` in case another client answered or the turn stopped

## Security Considerations

- Server binds to `127.0.0.1` by default; `--host <address>` binds elsewhere and prints a warning when other machines may reach it
- No authentication: anyone who can connect can read history and diffs, send tasks, approve tool calls and save allow rules in `~/.continue/permissions.yaml` (`CONTINUE_GLOBAL_DIR` overrides the directory) for future sessions
- File system and shell access through tool execution
