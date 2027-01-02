# HTTP Wire Protocol: `cn serve`

This document describes the HTTP protocol used by `cn serve` and its clients.

## Overview

The protocol uses a polling-based REST API where:

- The server (`cn serve`) runs an Express HTTP server on `127.0.0.1:8000` by default (`--host`, `--port`)
- `cn attach` polls `GET /state` every 250 ms. One server hosts one active chat for one intended interactive client. Multiple clients can race to answer requests or change the session.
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
  "pendingQuestion": null,
  "undo": {
    "choices": [{ "id": "choice-id", "fromIndex": 0 }],
    "redoMessage": "Nothing to redo."
  },
  "subagents": []
}
```

- `session.history` is the full display history without system messages; render the latest snapshot instead of appending.
- `session.usage.totalCost` is in US dollars.
- `context` is the same token estimate as the terminal status bar, or `null` until computed.
- `isCompacting` is `true` during foreground compaction.
- Send `X-NextCLI-Questions: 1` on each interactive poll only if the client can display and answer questions. Ordinary status reads don't enable `AskQuestion`. After 15 seconds without a capable poll, serve skips any open questions and stops offering the tool.
- `pendingQuestion` is `null` or `{ requestId, set }`, where `set` is the normalized `QuestionSet` from `@nextcli/ask-question`.
- `undo.choices` lists restorable turns oldest first. `fromIndex` indexes the displayed `session.history`, not the internal history with system messages. `undo.message` explains why undo is unavailable. `undo.redoId` identifies a redo, or `undo.redoMessage` explains why none is available.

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
  "message": "string",
  "images": [{ "placeholder": "[Image #1]", "data": "<base64>" }],
  "shell": true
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
- This endpoint takes prompt text. `cn attach` routes recognized slash commands separately; neither command lines nor selector responses become model turns.
- `@path` mentions are resolved on the serve host, in its working directory. Paths outside that directory are left as text. Quote a path that contains spaces: `@"my notes.txt"` or `@'my notes.txt'`.
- Optional `images` is `[{ "placeholder": "[Image #1]", "data": "<base64>" }]`. The same size limits as the local TUI apply.
- Optional `shell: true` runs a `!` command on the serve host, not as a model turn. Without that field, `!…` is prompt text. A read-only or plan-mode server refuses it, and so does an exclude rule that covers the command, such as `--exclude Bash` or `--exclude "Bash(git push*)"`.

### `GET /files`

Search files in the serve workspace. `q` is the text after `@`.

```json
{
  "files": [{ "path": "src/app.ts", "displayName": "src/app.ts" }],
  "error": "directory-too-large"
}
```

`error` is present when the file index failed or the workspace was too large to index in time.

`POST /files/refresh` rebuilds that index.

### `POST /edit`

Rewind to an earlier person message and send a replacement. `fromIndex` is an index into the displayed `session.history`.

```json
{
  "fromIndex": 0,
  "message": "Try the other approach",
  "shell": true
}
```

Returns `{ "queued": true, "position": 1 }`. During a turn this returns `409`. A replacement that starts with `/` is refused. `shell: true` uses the same rules as `POST /message`, and a refusal leaves history unchanged.

### `POST /command`

Send a command name without the slash and an optional string argument, for example `{"command":"title","arg":"Release notes"}`. Responses are `{ "message": "..." }` for status, `{ "report": "..." }` for longer output, or a menu:

```json
{
  "title": "Select model",
  "choices": [
    {
      "value": "0",
      "label": "First",
      "description": "openai",
      "selected": true
    },
    { "value": "1", "label": "Second", "description": "openai" }
  ]
}
```

To select an option, send its `value` as `arg` with the same command, for example `{"command":"model","arg":"1"}`. Don't send a model definition, config path or MCP command line.

- `help`, `info`, `context` and `fork` return reports. `info` names no path on the host except the working directory. `fork` shows the `cn --fork` command to run on the host.
- `model`, `config`, `mcp` and `mode` list or apply server choices. `plan`, `auto` and `normal` select modes directly. Shift+Tab sends `mode` with `arg: "cycle"`. `--readonly` locks plan mode.
- `title` and `rename` take a new title. `clear` starts a fresh chat; `resume` lists recent chats in the serve workspace or loads one by ID. Both discard prepared checkpoint summaries and prior redo state.
- `compact` summarizes the chat and can be interrupted with `POST /pause`. `init` queues the project initialization prompt built in the serve workspace.
- `jobs` returns `{ "jobs": true }`; attach can open the panel directly from `subagents` even during a turn. `diff` and `exit` have dedicated endpoints.

Session changes and restores return `409` during a turn or another command. Queued messages and subagent reports wait for the command to finish.

### `POST /question`

Answer the current `requestId` using an `AnswerSet`, in question order:

```json
{
  "requestId": "quiz-1",
  "answers": {
    "dismissed": false,
    "answers": [
      { "status": "answered", "selected": ["Blue"] },
      { "status": "answered", "selected": [], "other": "Custom text" },
      { "status": "skipped" }
    ]
  }
}
```

To dismiss the whole prompt and end the main turn (Ctrl+C), send `{"requestId":"quiz-1","answers":{"dismissed":true}}`. Skipping a question (Esc) lets the turn continue. Success returns `{"success":true}`. A stale ID or invalid answer returns `400` without answering another question or stopping the turn.

### `POST /undo/preview`, `POST /undo`, `POST /redo`

1. Send `{"id":"choice-id"}` from `undo.choices` to `/undo/preview`. The response contains a fresh confirmation `id`, `fromIndex`, `turns` and a `plan` with `restore`, `delete`, `conflicts` and `skipped` file lists.
2. Show that preview before sending `{"id":"confirmation-id","mode":"code-and-conversation"}` to `/undo`. Mode `code` keeps the conversation. Cancel by sending nothing.
3. Refresh state and send `{"id":"redo-id"}` from `undo.redoId` to `/redo`. Both operations return `{ "message": "..." }`.

IDs are opaque. Never send file paths or restore targets. Reopen the selector after a stale choice or changed preview. Stop running subagents or wait for them to finish before restoring. `--no-snapshots`, `NEXTCLI_SNAPSHOTS=0` and `--readonly` disable restore on serve.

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
- **Host input**: [`src/commands/serve.input.ts`](../src/commands/serve.input.ts) — `@` mentions, images, shell mode and message edit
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

- Endpoints return standard HTTP status codes (`400`, `404`, `409`, `500`) with an `error` message
- Refresh `GET /state` after a `400` on `POST /permission` in case another client answered or the turn stopped

## Security Considerations

- Server binds to `127.0.0.1` by default; `--host <address>` binds elsewhere and prints a warning when other machines may reach it
- No authentication: anyone who can connect can read history and diffs, send tasks, approve tool calls and save allow rules in `~/.continue/permissions.yaml` (`CONTINUE_GLOBAL_DIR` overrides the directory) for future sessions
- Clients can also change permission modes and configurations, manage MCP servers, resume workspace sessions, restore files, read workspace files named in `@` mentions, and run `!` shell commands on the host. Keep the server on a trusted interface.
