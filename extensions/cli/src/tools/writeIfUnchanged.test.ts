import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toolPermissionManager } from "../permissions/permissionManager.js";
import type { ToolPermissions } from "../permissions/types.js";
import { executeStreamedToolCalls } from "../stream/streamChatResponse.helpers.js";
import { setBeforeFileWriteHook } from "../undo/beforeFileWrite.js";

import { editTool } from "./edit.js";
import { multiEditTool } from "./multiEdit.js";
import { markFileAsRead, readFilesSet } from "./readFile.js";
import type { PreprocessedToolCall, Tool } from "./types.js";
import { writeFileTool } from "./writeFile.js";

vi.mock("../util/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const BEFORE = "one\ntwo\n";
const REFUSED = "Nothing was written";

let dir: string;
let file: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "cn-write-")));
  file = path.join(dir, "notes.txt");
  writeFileSync(file, BEFORE);
  markFileAsRead(file);
});

afterEach(() => {
  setBeforeFileWriteHook(undefined);
  readFilesSet.clear();
  rmSync(dir, { recursive: true, force: true });
});

const edit = (from: string, to: string) => ({
  old_string: from,
  new_string: to,
});

// Each turns "one" into "ONE"
const EDITS: { name: string; tool: Tool; args: () => object }[] = [
  {
    name: "Edit",
    tool: editTool,
    args: () => ({ file_path: file, ...edit("one", "ONE") }),
  },
  {
    name: "MultiEdit",
    tool: multiEditTool,
    args: () => ({ file_path: file, edits: [edit("one", "ONE")] }),
  },
  {
    name: "Write",
    tool: writeFileTool,
    args: () => ({ filepath: file, content: "ONE\ntwo\n" }),
  },
];

async function prepare(
  tool: Tool,
  args: object,
  id = tool.name,
): Promise<PreprocessedToolCall> {
  return {
    id,
    name: tool.name,
    arguments: args,
    argumentsStr: JSON.stringify(args),
    startNotified: false,
    tool,
    preprocessResult: await tool.preprocess!(args),
  };
}

// Runs the calls as a response's calls run; each is approved in its prompt,
// after whilePrompted
async function run(calls: PreprocessedToolCall[], whilePrompted = () => {}) {
  const permissions: ToolPermissions = {
    policies: [{ tool: "*", permission: "ask" }],
  };
  const { chatHistoryEntries } = await executeStreamedToolCalls(
    calls,
    {
      onToolPermissionRequest: (_name, _args, requestId) => {
        whilePrompted();
        toolPermissionManager.approveRequest(requestId);
      },
    },
    false,
    undefined,
    async () => permissions,
    () => {},
  );
  return chatHistoryEntries.map(({ status, content }) => ({
    status,
    content: String(content),
  }));
}

describe.each(EDITS)("$name", ({ tool, args }) => {
  it("writes a file nobody changed", async () => {
    const [result] = await run([await prepare(tool, args())]);
    expect(result.status).toBe("done");
    expect(readFileSync(file, "utf-8")).toBe("ONE\ntwo\n");
  });

  it("keeps what the user saved while the prompt was open", async () => {
    const [result] = await run([await prepare(tool, args())], () =>
      writeFileSync(file, "one\ntwo\nthree\n"),
    );
    expect(result.status).toBe("errored");
    expect(result.content).toContain(REFUSED);
    expect(result.content).toContain(file);
    expect(readFileSync(file, "utf-8")).toBe("one\ntwo\nthree\n");
  });

  it("doesn't bring back a file deleted while the prompt was open", async () => {
    const [result] = await run([await prepare(tool, args())], () =>
      rmSync(file),
    );
    expect(result.content).toContain(REFUSED);
    expect(existsSync(file)).toBe(false);
  });

  it("keeps a change made while undo saves the file", async () => {
    setBeforeFileWriteHook(async () => {
      // As the real hook does: it only gets to finish if the write waits
      await Promise.resolve();
      writeFileSync(file, "saved\n");
    });
    const [result] = await run([await prepare(tool, args())]);
    expect(result.content).toContain(REFUSED);
    expect(readFileSync(file, "utf-8")).toBe("saved\n");
  });

  it("writes only one of two changes prepared together", async () => {
    const results = await run([
      await prepare(
        multiEditTool,
        { file_path: file, edits: [edit("two", "TWO")] },
        "first",
      ),
      await prepare(tool, args(), "second"),
    ]);
    // They run in parallel, so either can be the one that writes
    const written = results.findIndex(({ status }) => status === "done");
    const refused = results.filter(({ content }) => content.includes(REFUSED));
    expect(refused).toEqual([results[1 - written]]);
    expect(readFileSync(file, "utf-8")).toBe(
      ["one\nTWO\n", "ONE\ntwo\n"][written],
    );
  });
});

describe("Write to a new file", () => {
  it("creates it, with its folder", async () => {
    const created = path.join(dir, "new", "file.txt");
    const [result] = await run([
      await prepare(writeFileTool, { filepath: created, content: "new\n" }),
    ]);
    expect(result.status).toBe("done");
    expect(readFileSync(created, "utf-8")).toBe("new\n");
  });

  it.each(["theirs\n", ""])(
    "keeps a file created while the prompt was open (%j)",
    async (theirs) => {
      const created = path.join(dir, "new.txt");
      const [result] = await run(
        [await prepare(writeFileTool, { filepath: created, content: "new\n" })],
        () => writeFileSync(created, theirs),
      );
      expect(result.content).toContain(REFUSED);
      expect(readFileSync(created, "utf-8")).toBe(theirs);
    },
  );
});
