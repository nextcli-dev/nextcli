import type { Session } from "./index.js";

/** A session both hosts can read and write without changing its durable fields. */
export const savedSession: Session = {
  sessionId: "4f9a2c1e-7b3d-4e8a-9c2f-1a5b6c7d8e01",
  title: "Saved in VS Code",
  workspaceDirectory: "/workspace",
  history: [
    {
      message: { role: "user", content: "Fix the bug" },
      contextItems: [],
      checkpoint: {
        v: 1,
        roots: [
          {
            root: "/workspace",
            start: "abc123",
            end: "def456",
            files: ["src/app.ts"],
            written: ["src/app.ts"],
          },
        ],
      },
    },
    {
      message: {
        role: "assistant",
        content: "Done",
        toolCalls: [
          {
            id: "call_abcdefghijklmnopqrstuvwx",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"src/app.ts"}' },
          },
        ],
      },
      contextItems: [],
      reasoning: {
        active: false,
        text: "Look at the file",
        startAt: 1,
        endAt: 2,
        textField: "reasoning",
        details: [
          {
            type: "reasoning.text",
            text: "Look at the file",
            signature: "signed-reasoning",
          },
        ],
      },
      promptLogs: [
        {
          modelTitle: "Model",
          modelProvider: "openai",
          completion: "Done",
          usage: {
            promptTokens: 100,
            completionTokens: 5,
            promptTokensDetails: { cachedTokens: 12 },
          },
          costUsd: 0.01,
          priced: "exact",
        },
      ],
      toolCallStates: [
        {
          toolCallId: "call_abcdefghijklmnopqrstuvwx",
          toolCall: {
            id: "call_abcdefghijklmnopqrstuvwx",
            type: "function",
            function: {
              name: "read_file",
              arguments: '{"path":"src/app.ts"}',
            },
          },
          status: "done",
          parsedArgs: { path: "src/app.ts" },
          output: [
            {
              name: "src/app.ts",
              description: "file",
              content: "export const answer = 1;\n",
            },
          ],
        },
      ],
    },
    {
      message: {
        role: "tool",
        content: "export const answer = 1;\n",
        toolCallId: "call_abcdefghijklmnopqrstuvwx",
      },
      contextItems: [],
    },
  ],
};
