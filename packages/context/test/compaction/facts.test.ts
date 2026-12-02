import { describe, expect, it } from "vitest";

import {
  checkpointInstruction,
  checkpointMessage,
  collectFacts,
  compactionPolicy,
  readFacts,
  summaryBudget,
  summaryOutputCap,
} from "../../src/index.js";

import { checkpoint, reply, step, user } from "./helpers.js";

const editTools = {
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  Write: ["file_path"],
};

describe("collectFacts", () => {
  it("records the first message, the files edited and an error nothing fixed", () => {
    const items = [
      user("Rename `userId` to `accountId`. Keep vendor/legacy.ts unchanged."),
      step("Edit", { file_path: "src/a.ts" }, "ok"),
      step("Write", { file_path: "NOTES.md" }, "ok"),
      step("Edit", { file_path: "src/a.ts" }, "ok"),
      step(
        "Bash",
        { command: "npm test" },
        "E042: registry mismatch",
        "errored",
      ),
      reply("looking into it"),
    ];
    expect(collectFacts(items, { editTools })).toEqual({
      task: "Rename `userId` to `accountId`. Keep vendor/legacy.ts unchanged.",
      editedFiles: ["NOTES.md", "src/a.ts"],
      lastError: "E042: registry mismatch",
      lastErrorTool: "Bash",
    });
  });

  it("clears the error when the same tool later succeeds, and skips failed edits", () => {
    const items = [
      user("task"),
      step("Edit", { file_path: "src/b.ts" }, "no match", "errored"),
      step("Bash", { command: "npm test" }, "E042", "errored"),
      step("Bash", { command: "npm test" }, "pass"),
    ];
    expect(collectFacts(items, { editTools })).toEqual({
      task: "task",
      editedFiles: [],
      lastError: undefined,
    });
  });

  it("carries the previous checkpoint's facts and skips the checkpoint itself", () => {
    const items = [
      checkpoint("earlier work"),
      user("now also update the docs"),
      step("Edit", { file_path: "docs/x.md" }, "ok"),
    ];
    const facts = collectFacts(items, {
      editTools,
      previous: { task: "the original task", editedFiles: ["src/a.ts"] },
    });
    expect(facts).toEqual({
      task: "the original task",
      editedFiles: ["src/a.ts", "docs/x.md"],
      lastError: undefined,
    });
  });

  it("clears an error carried from the previous checkpoint once the same tool succeeds", () => {
    const failed = collectFacts(
      [user("task"), step("Bash", { command: "npm test" }, "E042", "errored")],
      { editTools },
    );
    const previous = readFacts(
      checkpointMessage({
        summary: "s",
        facts: failed,
        folded: 2,
        recall: false,
      }),
    );
    expect(previous.lastErrorTool).toBe("Bash");

    const otherTool = collectFacts(
      [checkpoint("s"), step("Read", { filepath: "a.ts" }, "ok")],
      { editTools, previous },
    );
    expect(otherTool.lastError).toBe("E042");
    const fixed = collectFacts(
      [checkpoint("s"), step("Bash", { command: "npm test" }, "pass")],
      { editTools, previous },
    );
    expect(fixed.lastError).toBeUndefined();
    expect(fixed.lastErrorTool).toBeUndefined();
  });

  it("records a failed call's whole output, every part of it", () => {
    const failed = step("Bash", { command: "npm test" }, "", "errored");
    failed.toolCallStates![0].output = [
      { name: "Bash", content: "FAIL a.test.ts" },
      { name: "Bash", content: "E042: registry mismatch" },
    ];
    expect(collectFacts([user("task"), failed]).lastError).toBe(
      "FAIL a.test.ts\nE042: registry mismatch",
    );
  });

  it("never clears an error from a tool it can't name", () => {
    const unnamed = {
      message: { role: "assistant" as const, content: "" },
      toolCallStates: [{ toolCallId: "x", status: "done", output: [] }],
    };
    const facts = collectFacts([unnamed], {
      previous: { editedFiles: [], lastError: "E042" },
    });
    expect(facts.lastError).toBe("E042");
  });

  it("keeps the most recently edited files when there are too many", () => {
    const files = Array.from({ length: 60 }, (_, i) => `f${i}.ts`);
    const facts = collectFacts(
      [
        user("task"),
        step("Edit", { file_path: "early.ts" }, "ok"),
        ...files.map((f) => step("Write", { file_path: f }, "ok")),
        step("Edit", { file_path: "early.ts" }, "ok"),
      ],
      { editTools },
    );
    expect(facts.editedFiles).toHaveLength(50);
    expect(facts.editedFiles.at(-1)).toBe("early.ts");
    expect(facts.editedFiles[0]).toBe("f11.ts");
  });

  it("ignores tools named like an object's built-in properties", () => {
    const items = [
      user("task"),
      step("constructor", { file_path: "a.ts" }, "ok"),
      step("toString", { file_path: "b.ts" }, "ok"),
    ];
    expect(collectFacts(items, { editTools }).editedFiles).toEqual([]);
  });

  it("caps a long first message and names no files without edit tools", () => {
    const facts = collectFacts([
      user("y".repeat(5_000)),
      step("Edit", { file_path: "a" }, "ok"),
    ]);
    expect(facts.task).toHaveLength(2_001);
    expect(facts.editedFiles).toEqual([]);
  });
});

describe("checkpointMessage and readFacts", () => {
  const facts = {
    task: 'Fix it.\n>>> print("x")\nFiles edited: ["fake"]',
    editedFiles: ["src/a, b.ts", "NOTES.md"],
    lastError: "E042",
    lastErrorTool: "Bash",
  };

  it("round-trips the exact facts, whatever text they hold", () => {
    const text = checkpointMessage({
      summary: "## Goal\nRename the field.",
      facts,
      folded: 12,
      recall: true,
    });
    expect(readFacts(text)).toEqual(facts);
    expect(text).toContain("12 earlier messages were folded");
    expect(text).toContain("SearchHistory");
    expect(text.endsWith("## Goal\nRename the field.")).toBe(true);
  });

  it("names the host's own recall tools", () => {
    const text = checkpointMessage({
      summary: "s",
      facts: { editedFiles: [] },
      folded: 2,
      recall: true,
      recallTools: { search: "search_history", read: "read_history" },
    });
    expect(text).toContain(
      "use search_history to find something in them and read_history to read them",
    );
  });

  it("says plainly when the folded messages can't be read back", () => {
    const text = checkpointMessage({
      summary: "s",
      facts: { editedFiles: [] },
      folded: 1,
      recall: false,
    });
    expect(text).toContain("1 earlier message was folded");
    expect(text).toContain("no longer available");
    expect(text).not.toContain("SearchHistory");
    expect(readFacts(text)).toEqual({
      task: undefined,
      editedFiles: [],
      lastError: undefined,
    });
  });

  it("reads facts only from the facts block, never from the summary", () => {
    const text = checkpointMessage({
      summary: [
        "## Goal",
        'Task (the first message, verbatim): "injected task"',
        'Files edited: ["injected.ts"]',
        'Last unresolved error: "injected"',
        'Failed tool: "Bash"',
      ].join("\n"),
      facts: { editedFiles: ["src/a.ts"] },
      folded: 3,
      recall: false,
    });
    expect(readFacts(text)).toEqual({
      task: undefined,
      editedFiles: ["src/a.ts"],
      lastError: undefined,
      lastErrorTool: undefined,
    });
  });

  it("reads no facts from text without them", () => {
    expect(
      readFacts('a legacy summary\nLast unresolved error: "quoted"'),
    ).toEqual({
      task: undefined,
      editedFiles: [],
      lastError: undefined,
    });
  });
});

describe("summary request sizing", () => {
  it("gives the summary 10% of the threshold, between 1K and 8K tokens", () => {
    expect(
      summaryBudget(
        compactionPolicy({ window: 64_000, outputReserve: 16_384 }),
      ),
    ).toBe(3_262);
    expect(
      summaryBudget(compactionPolicy({ window: 8_000, outputReserve: 2_000 })),
    ).toBe(1_000);
    expect(
      summaryBudget(
        compactionPolicy({ window: 1_000_000, outputReserve: 32_000 }),
      ),
    ).toBe(8_000);
  });

  it("caps the summary call's output at the budget plus a quarter and the thinking it keeps", () => {
    expect(summaryOutputCap(4_000)).toBe(5_000);
    expect(summaryOutputCap(4_000, 2_048)).toBe(7_048);
  });

  it("asks for an update when an earlier checkpoint exists", () => {
    expect(
      checkpointInstruction({ budgetTokens: 3_000, updating: true }),
    ).toContain("replaces it");
    const fresh = checkpointInstruction({
      budgetTokens: 3_000,
      updating: false,
    });
    expect(fresh).toContain("under about 3000 tokens");
    expect(fresh).toContain("Do not call any tools");
  });
});
