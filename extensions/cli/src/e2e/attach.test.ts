import { execFileSync } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as path from "path";

import { createServeClient } from "../attach/serveClient.js";
import {
  cleanupTestContext,
  createTestContext,
  runCLI,
  type CLITestContext,
} from "../test-helpers/cli-helpers.js";
import { startServe, type CnServe } from "../test-helpers/cn-serve.js";
import {
  cleanupMockLLMServer,
  setupMockLLMTest,
  type MockLLMServer,
} from "../test-helpers/mock-llm-server.js";

const sse = (delta: object, finishReason: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason, index: 0 }] })}\n\n`;

async function unusedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as net.AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

describe("E2E: cn attach", () => {
  let context: CLITestContext;
  let mockServer: MockLLMServer | undefined;
  let server: CnServe | undefined;

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
  });

  afterEach(async () => {
    await server?.stop();
    if (mockServer) {
      await cleanupMockLLMServer(mockServer);
    }
    await cleanupTestContext(context);
  });

  it("documents --url in cn attach --help and rejects invalid or unreachable URLs", async () => {
    const help = await runCLI(context, { args: ["attach", "--help"] });
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("--url");
    expect(help.stdout).toContain("http://127.0.0.1:8000");

    const invalid = await runCLI(context, {
      args: ["attach", "--url", "not-a-url"],
    });
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain("Invalid serve URL");

    const port = await unusedPort();
    const unreachable = await runCLI(context, {
      args: ["attach", "--url", `http://127.0.0.1:${port}`],
    });
    expect(unreachable.exitCode).toBe(1);
    expect(unreachable.stderr).toContain("Could not reach cn serve");
  });

  it("refuses a server that isn't cn serve", async () => {
    const other = http.createServer((_req, res) => res.end('{"status":"ok"}'));
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const { port } = other.address() as net.AddressInfo;
    try {
      const result = await runCLI(context, {
        args: ["attach", "--url", `http://127.0.0.1:${port}`],
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        `Could not reach cn serve at http://127.0.0.1:${port}: The response is not a cn serve session`,
      );
    } finally {
      other.close();
    }
  });

  it.each(["--no-snapshots", "--readonly"])(
    "takes no snapshots with %s, and refuses a restore",
    async (flag) => {
      mockServer = await setupMockLLMTest(context, { response: "DONE" });
      execFileSync("git", ["init", "-q"], { cwd: context.testDir });
      server = await startServe(context, [flag]);
      const client = createServeClient(server.base);
      await client.sendMessage("Hello");
      await server.waitForState(
        "the answer",
        ({ isProcessing, session }) =>
          !isProcessing && session.history.at(-1)?.message.content === "DONE",
      );

      expect((await client.getState()).undo).toMatchObject({
        choices: [],
        message: expect.stringContaining("Undo is off: snapshots are turned"),
      });
      await expect(client.previewUndo("any")).rejects.toThrow("Undo is off");
      expect(
        fs.existsSync(path.join(context.testDir, ".continue", "snapshots")),
      ).toBe(false);
      if (flag === "--readonly") {
        await expect(
          client.sendMessage("!echo nope", undefined, undefined, true),
        ).rejects.toMatchObject({ status: 400 });
        expect(
          JSON.stringify((await client.getState()).session.history),
        ).not.toContain("nope");
      }
    },
  );

  it("runs commands on serve, switches the next turn's model and resumes saved history", async () => {
    mockServer = await setupMockLLMTest(context, { response: "COMMAND-DONE" });
    fs.appendFileSync(
      context.configPath!,
      `
  - name: Other model
    model: gpt-4o
    provider: openai
    apiKey: test-key
    apiBase: ${mockServer.url}
    roles: [chat]
`,
    );
    server = await startServe(context, ["--no-snapshots"]);
    const client = createServeClient(server.base);
    const before = await client.getState();
    expect(before.undo?.choices).toEqual([]);
    expect(await client.command("help")).toMatchObject({
      report: expect.stringContaining("/resume"),
    });
    expect(await client.command("context")).toMatchObject({
      report: expect.stringContaining("Largest tool results"),
    });
    expect(await client.command("info")).toMatchObject({
      report: expect.stringContaining(before.session.sessionId),
    });
    expect(await client.command("fork")).toMatchObject({
      report: expect.stringContaining(`cn --fork ${before.session.sessionId}`),
    });
    expect(await client.command("mcp")).toHaveProperty("choices");
    expect(await client.command("config")).toHaveProperty("choices");
    const models = await client.command("model");
    if (!("choices" in models)) throw new Error("Expected model choices");
    expect(JSON.stringify(models)).not.toContain("test-key");
    await client.command(
      "model",
      models.choices.find((m) => m.label === "Other model")!.value,
    );
    await client.command("mode", "cycle");
    expect(await client.getState()).toMatchObject({
      mode: "plan",
      modelTitle: "Other model",
    });
    await client.command("auto");
    expect((await client.getState()).mode).toBe("auto");
    await client.command("normal");
    await expect(client.command("resume", "../bad")).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.command("import", "bad")).rejects.toMatchObject({
      status: 400,
    });
    expect(mockServer.requests).toHaveLength(0);
    await client.sendMessage("Original question");
    await server.waitForState(
      "first answer",
      (s) => !s.isProcessing && s.session.history.length >= 2,
    );
    expect(mockServer.requests[0].body.model).toBe("gpt-4o");
    await client.command("title", "New title");
    expect((await client.getState()).session.title).toBe("New title");
    await client.command("rename", "Saved title");
    await client.command("clear");
    const cleared = await client.getState();
    expect(cleared.session.history).toEqual([]);
    expect(cleared.session.sessionId).not.toBe(before.session.sessionId);
    expect(cleared.session.usage?.promptTokens).toBe(0);
    expect(await client.command("resume")).toMatchObject({
      choices: expect.arrayContaining([
        expect.objectContaining({
          label: "Saved title",
          value: before.session.sessionId,
        }),
      ]),
    });
    await client.command("resume", before.session.sessionId);
    const resumed = await client.getState();
    expect(resumed.session.title).toBe("Saved title");
    expect(resumed.session.history[0].message.content).toBe(
      "Original question",
    );
    expect(mockServer.requests).toHaveLength(1);
    await client.command("init");
    await server.waitForState(
      "init answer",
      (s) => !s.isProcessing && s.session.history.length >= 4,
    );
    expect(
      JSON.stringify(mockServer.requests.at(-1)!.body.messages.at(-1)),
    ).toContain("AGENTS.md");
    expect(await client.command("compact")).toMatchObject({
      message: expect.stringMatching(/compacted|summarized/i),
    });
    expect(
      (await client.getState()).session.history[0].conversationSummary,
    ).toBeTruthy();
  });

  it("offers AskQuestion only to a polling UI and delivers its answer to the next step", async () => {
    const offered: boolean[] = [];
    let followUp = "";
    mockServer = await setupMockLLMTest(context, {
      customHandler(req, res) {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          const { tools, messages } = JSON.parse(body);
          offered.push(
            tools.some(
              (tool: { function: { name: string } }) =>
                tool.function.name === "AskQuestion",
            ),
          );
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          if (offered.length === 2 || offered.length === 4) {
            res.write(
              sse({
                tool_calls: [
                  {
                    index: 0,
                    id: `ask-${offered.length}`,
                    type: "function",
                    function: {
                      name: "AskQuestion",
                      arguments: JSON.stringify({
                        questions: [
                          {
                            question: "Which color?",
                            options: ["Blue", "Red"],
                          },
                        ],
                      }),
                    },
                  },
                ],
              }),
            );
          } else {
            followUp = JSON.stringify(messages.at(-1));
            res.write(sse({ content: "DONE" }, "stop"));
          }
          res.end("data: [DONE]\n\n");
        });
      },
    });
    server = await startServe(context);
    const client = createServeClient(server.base);
    await client.sendMessage("Unattended");
    await server.waitForState(
      "unattended turn",
      (s) => !s.isProcessing && s.session.history.length > 1,
    );
    await client.getState(undefined, true);
    await client.sendMessage("Ask me");
    const waiting = await server.waitForState(
      "question",
      (s) => !!s.pendingQuestion,
    );
    expect(offered).toEqual([false, true]);
    expect(waiting.pendingQuestion!.set.questions[0].question).toBe(
      "Which color?",
    );
    await expect(client.command("clear")).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      client.answerQuestion("stale", { dismissed: true }),
    ).rejects.toMatchObject({ status: 400 });
    await client.answerQuestion(waiting.pendingQuestion!.requestId, {
      dismissed: false,
      answers: [{ status: "answered", selected: ["Blue"] }],
    });
    await server.waitForState(
      "answer used",
      (s) => !s.isProcessing && !s.pendingQuestion,
    );
    expect(followUp).toContain("Blue");

    await client.getState(undefined, true);
    await client.sendMessage("Ask again");
    const again = await server.waitForState(
      "second question",
      (s) => !!s.pendingQuestion,
    );
    await client.answerQuestion(again.pendingQuestion!.requestId, {
      dismissed: true,
    });
    // A new message must be the next provider request. Dismissing the
    // previous question must not prompt another step of the old turn.
    await client.sendMessage("Fresh turn");
    await server.waitForState(
      "fresh turn",
      (s) =>
        !s.isProcessing &&
        !s.messageQueueLength &&
        followUp.includes("Fresh turn"),
    );
    expect(offered).toHaveLength(5);
  });

  it("drives a real cn serve session through the attach HTTP client and guards TTY-less attach", async () => {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: context.testDir });
    fs.writeFileSync(path.join(context.testDir, ".gitignore"), ".continue/\n");
    let requestCount = 0;
    mockServer = await setupMockLLMTest(context, {
      customHandler: (req: http.IncomingMessage, res: http.ServerResponse) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          requestCount += 1;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          if (requestCount === 1) {
            res.write(
              sse({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_write_1",
                    type: "function",
                    function: {
                      name: "Write",
                      arguments: JSON.stringify({
                        filepath: "attached.txt",
                        content: "written via attach",
                      }),
                    },
                  },
                ],
              }),
            );
          } else {
            res.write(sse({ content: "ATTACHED-DONE" }, "stop"));
          }
          res.write(
            `data: {"usage":{"prompt_tokens":12,"completion_tokens":18}}\n\n`,
          );
          res.write(`data: [DONE]\n\n`);
          res.end();
        });
      },
    });

    server = await startServe(context);
    const url = server.base;

    // Built cn attach reaches the live server, then refuses to start TUI without a TTY
    const noTty = await runCLI(context, {
      args: ["attach", "--url", url],
    });
    expect(noTty.exitCode).toBe(1);
    expect(noTty.stderr).toContain("No TTY available");

    // Drive the full interactive flow via the exact ServeClient AttachChat uses
    const client = createServeClient(url);
    const initial = await client.getState();
    expect(initial.mode).toBe("normal");
    expect(initial.modelTitle).toBeTruthy();
    expect(fs.realpathSync(initial.session.workspaceDirectory)).toBe(
      fs.realpathSync(context.testDir),
    );

    expect(await client.sendMessage("Write a file")).toEqual({
      queued: true,
      position: 1,
    });

    const waiting = await server.waitForState(
      "Write permission request",
      (s) => !!s.pendingPermission && !!s.context,
    );
    expect(waiting.pendingPermission?.toolName).toBe("Write");

    const answered = await client.answerPermission({
      requestId: waiting.pendingPermission!.requestId,
      approved: true,
    });
    expect(answered).toEqual({ success: true, approved: true });

    const completed = await server.waitForState(
      "assistant completion",
      (s) =>
        !s.isProcessing &&
        s.session.history.at(-1)?.message.content === "ATTACHED-DONE",
    );
    expect(
      fs.readFileSync(path.join(context.testDir, "attached.txt"), "utf8"),
    ).toBe("written via attach");
    expect(completed.session.usage.promptTokens).toBeGreaterThan(0);

    // Pause when idle returns success: false cleanly
    expect(await client.pause()).toMatchObject({ success: false });

    // No initial commit for /diff to compare with.
    await expect(client.getDiff()).rejects.toMatchObject({
      name: "ServeHttpError",
      status: 404,
    });

    const choice = completed.undo!.choices.at(-1)!;
    expect(completed.session.history[choice.fromIndex].message.content).toBe(
      "Write a file",
    );
    expect(completed.session.history[choice.fromIndex]).not.toHaveProperty(
      "checkpoint",
    );
    const preview = await client.previewUndo(choice.id);
    expect(preview.plan.delete).toContain("attached.txt");
    expect(preview.plan).not.toHaveProperty("targets");
    await client.undo(preview.id, "code-and-conversation");
    expect(fs.existsSync(path.join(context.testDir, "attached.txt"))).toBe(
      false,
    );
    const undone = await client.getState();
    expect(undone.session.history).toEqual([]);
    await client.redo(undone.undo!.redoId!);
    expect(
      fs.readFileSync(path.join(context.testDir, "attached.txt"), "utf8"),
    ).toBe("written via attach");
    expect((await client.getState()).session.history).toEqual(
      completed.session.history,
    );

    // /exit shuts down the serve process cleanly
    expect(await client.exitServer()).toMatchObject({ success: true });
    expect(await server.exited()).toBe(0);
  });

  it("resolves @ files, runs ! on the host, and edits an earlier message", async () => {
    mockServer = await setupMockLLMTest(context, {
      customHandler: (_req, res) => {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });
        res.write(sse({ content: "HOST-INPUT" }, "stop"));
        res.write(
          `data: {"usage":{"prompt_tokens":8,"completion_tokens":4}}\n\n`,
        );
        res.write(`data: [DONE]\n\n`);
        res.end();
      },
    });
    fs.writeFileSync(path.join(context.testDir, "notes.txt"), "from serve");
    execFileSync("git", ["init", "-q"], { cwd: context.testDir });
    server = await startServe(context);
    const client = createServeClient(server.base);

    await expect
      .poll(async () => (await client.searchFiles("notes")).files)
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "notes.txt" }),
        ]),
      );

    await client.sendMessage("Read @notes.txt");
    const mentioned = await server.waitForState(
      "mention answer",
      (s) => !s.isProcessing && s.session.history.length >= 2,
    );
    expect(mentioned.session.history[0]).toMatchObject({
      contextItems: [expect.objectContaining({ content: "from serve" })],
    });

    const requestsAfterMention = mockServer.requests.length;
    await client.sendMessage("!echo host-shell", undefined, undefined, true);
    const shelled = await server.waitForState(
      "shell output",
      (s) =>
        !s.isProcessing &&
        s.session.history.some((item) =>
          item.toolCallStates?.some(
            (call) =>
              call.status === "done" &&
              JSON.stringify(call.output).includes("host-shell"),
          ),
        ),
    );
    expect(shelled.session.history.at(-1)?.message.role).toBe("assistant");
    expect(mockServer.requests).toHaveLength(requestsAfterMention);

    await client.editMessage(0, "Read the notes again");
    const edited = await server.waitForState(
      "edit answer",
      (s) =>
        !s.isProcessing &&
        s.session.history[0]?.message.content === "Read the notes again",
    );
    expect(edited.session.history[0].message.content).toBe(
      "Read the notes again",
    );

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64");
    await client.sendMessage("see [Image #1]", [
      { placeholder: "[Image #1]", data: png },
    ]);
    const pictured = await server.waitForState(
      "image message",
      (s) =>
        !s.isProcessing &&
        s.session.history.some(
          (item) =>
            Array.isArray(item.message.content) &&
            item.message.content.some(
              (part: { type?: string }) => part.type === "imageUrl",
            ),
        ),
    );
    expect(pictured.session.history.some((item) => "editorState" in item)).toBe(
      false,
    );
  });

  it("refuses ! in plan mode and when Bash is excluded", async () => {
    mockServer = await setupMockLLMTest(context, { response: "DONE" });
    execFileSync("git", ["init", "-q"], { cwd: context.testDir });
    server = await startServe(context);
    const client = createServeClient(server.base);
    await client.command("mode", "plan");
    await expect(
      client.sendMessage("!echo nope", undefined, undefined, true),
    ).rejects.toMatchObject({ status: 400 });

    await server.stop();
    server = await startServe(context, ["--exclude", "Bash"]);
    const excluded = createServeClient(server.base);
    await expect(
      excluded.sendMessage("!echo nope", undefined, undefined, true),
    ).rejects.toMatchObject({ status: 400 });
  });
});
