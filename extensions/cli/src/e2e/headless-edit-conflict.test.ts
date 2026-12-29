import * as fs from "fs/promises";
import * as http from "http";
import * as path from "path";

import {
  cleanupTestContext,
  createTestContext,
  runCLI,
  type CLITestContext,
} from "../test-helpers/cli-helpers.js";
import {
  cleanupMockLLMServer,
  setupMockLLMTest,
  type MockLLMServer,
} from "../test-helpers/mock-llm-server.js";

interface RequestBody {
  messages: { role: string; content?: unknown; tool_call_id?: string }[];
  tools?: { function: { name: string } }[];
}

const chunk = (delta: object) =>
  `data: ${JSON.stringify({ choices: [{ delta, index: 0 }] })}\n\n`;

const toolCallChunk = (index: number, id: string, name: string, args: object) =>
  chunk({
    tool_calls: [
      {
        index,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });

describe("E2E: edits of one file in one response", () => {
  let context: CLITestContext;
  let mockServer: MockLLMServer;

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
  });

  afterEach(async () => {
    if (mockServer) {
      await cleanupMockLLMServer(mockServer);
    }
    await cleanupTestContext(context);
  });

  it("refuses one of the two, and the model redoes it", async () => {
    const notes = path.join(context.testDir, "notes.txt");
    await fs.writeFile(notes, "LINE-1\nLINE-2\n");
    const requests: RequestBody[] = [];

    const edits = {
      first: { old_string: "LINE-1", new_string: "EDITED-1" },
      second: { old_string: "LINE-2", new_string: "EDITED-2" },
    };
    // An edit of one line, with whichever edit tool the model is offered
    const edit = (index: number, id: string, line: keyof typeof edits) => {
      const replacement = edits[line];
      const hasMultiEdit = requests[0].tools?.some(
        (t) => t.function.name === "MultiEdit",
      );
      return hasMultiEdit
        ? toolCallChunk(index, id, "MultiEdit", {
            file_path: notes,
            edits: [replacement],
          })
        : toolCallChunk(index, id, "Edit", {
            file_path: notes,
            ...replacement,
          });
    };
    // The calls run in parallel, so either can be the one that writes
    const answersWith = (part: string) =>
      requests[2].messages
        .filter((m) => m.role === "tool" && String(m.content).includes(part))
        .map((m) => m.tool_call_id);
    const responses = [
      () => toolCallChunk(0, "read", "Read", { filepath: "notes.txt" }),
      () => edit(0, "first", "first") + edit(1, "second", "second"),
      () => {
        const refused = answersWith("Nothing was written");
        return edit(0, "again", refused.includes("first") ? "first" : "second");
      },
      () => chunk({ content: "DONE" }),
    ];

    mockServer = await setupMockLLMTest(context, {
      customHandler: (req: http.IncomingMessage, res: http.ServerResponse) => {
        let body = "";
        req.on("data", (data) => {
          body += data;
        });
        req.on("end", () => {
          requests.push(JSON.parse(body));
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(responses[requests.length - 1]());
          res.write("data: [DONE]\n\n");
          res.end();
        });
      },
    });

    const result = await runCLI(context, {
      args: [
        "-p",
        "--allow",
        "Edit",
        "--allow",
        "MultiEdit",
        "--config",
        context.configPath!,
        "Edit the notes",
      ],
      timeout: 30000,
    });

    expect(answersWith("Successfully edited")).toHaveLength(1);
    expect(answersWith("Nothing was written")).toHaveLength(1);
    expect(await fs.readFile(notes, "utf-8")).toBe("EDITED-1\nEDITED-2\n");
    expect(result.stdout).toContain("DONE");
    expect(result.exitCode).toBe(0);
  }, 40000);
});
