import { describe, expect, it } from "vitest";

import {
  checkpointInstruction,
  checkpointMessage,
  collectFacts,
  compactionPolicy,
  MIN_SUMMARY_OUTPUT_CAP,
  readFacts,
  summaryBudget,
  summaryOutputCap,
  verbatimBudget,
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

describe("collectFacts: the checklist and the user's messages", () => {
  const checklistTool = { name: "Checklist", argument: "checklist" };

  it("carries the open items of the latest checklist, whatever its line endings", () => {
    const items = [
      user("task"),
      step(
        "Checklist",
        { checklist: "- [x] read\n- [ ] edit\n- [ ] test" },
        "ok",
      ),
      step(
        "Checklist",
        { checklist: "- [x] read\r\n- [x] edit\r\n- [ ] test\r\n* [ ] docs" },
        "ok",
      ),
    ];
    expect(collectFacts(items, { checklistTool }).openItems).toEqual([
      "test",
      "docs",
    ]);
  });

  it("clears the items once the latest checklist has none open", () => {
    const facts = collectFacts(
      [step("Checklist", { checklist: "- [x] a\n- [x] b" }, "ok")],
      { checklistTool, previous: { editedFiles: [], openItems: ["a"] } },
    );
    expect(facts.openItems).toBeUndefined();
  });

  it("keeps the earlier items past a failed checklist call and other tools", () => {
    const facts = collectFacts(
      [
        step("Checklist", { checklist: "- [ ] y" }, "bad args", "errored"),
        step("Write", { checklist: "- [ ] z" }, "ok"),
      ],
      { checklistTool, previous: { editedFiles: [], openItems: ["x"] } },
    );
    expect(facts.openItems).toEqual(["x"]);
  });

  it("takes a newer checklist from the kept messages, and nothing else from them", () => {
    const facts = collectFacts(
      [user("task"), step("Checklist", { checklist: "- [ ] old" }, "ok")],
      {
        checklistTool,
        editTools,
        verbatimBudgetTokens: 1_000,
        tail: [
          user("a TAIL_ASK"),
          step("Checklist", { checklist: "- [x] old\n- [ ] new" }, "ok"),
          step("Edit", { file_path: "tail.ts" }, "ok"),
        ],
      },
    );
    expect(facts.openItems).toEqual(["new"]);
    // The request carries the rest of the tail as it is
    expect(facts.userMessages).toBeUndefined();
    expect(facts.editedFiles).toEqual([]);
  });

  it("keeps the folded checklist past a failed one in the kept messages", () => {
    const facts = collectFacts(
      [step("Checklist", { checklist: "- [ ] old" }, "ok")],
      {
        checklistTool,
        tail: [step("Checklist", { checklist: "- [ ] new" }, "bad", "errored")],
      },
    );
    expect(facts.openItems).toEqual(["old"]);
  });

  it("reads the list forms models write, and keeps the carried items past one it can't read", () => {
    const read = (checklist: string) =>
      collectFacts([step("Checklist", { checklist }, "ok")], {
        checklistTool,
        previous: { editedFiles: [], openItems: ["carried"] },
      }).openItems;

    expect(
      read(
        "1. [ ] first\n2) [x] second\n+ [ ] third\n- [] fourth\n-[ ] fifth\n* [X] sixth",
      ),
    ).toEqual(["first", "third", "fourth", "fifth"]);
    expect(read("Plan:\n1. ship\n2. test")).toEqual(["carried"]);
    expect(read("")).toEqual(["carried"]);
  });

  it.each(["generating", "generated", "calling", "canceled"])(
    "keeps the carried items past a checklist call left %s",
    (status) => {
      const facts = collectFacts(
        [step("Checklist", { checklist: "- [ ] new" }, "", status)],
        {
          checklistTool,
          previous: { editedFiles: [], openItems: ["carried"] },
        },
      );
      expect(facts.openItems).toEqual(["carried"]);
    },
  );

  it("fits the open items into half the budget, the first ones, and gives the messages the rest", () => {
    // Forty 300-character items, and 1,000 tokens: 4,000 characters, 2,000
    // of them for the items, so six fit
    const list = Array.from(
      { length: 40 },
      (_, i) => `- [ ] ${`item ${i} `.padEnd(300, "x")}`,
    ).join("\n");
    const long = "m".repeat(3_000);
    const facts = collectFacts(
      [
        user("task"),
        step("Checklist", { checklist: list }, "ok"),
        user(long),
        user("and the docs"),
      ],
      { checklistTool, verbatimBudgetTokens: 1_000 },
    );

    expect(facts.openItems).toHaveLength(6);
    expect(facts.openItems?.[0]).toMatch(/^item 0 x+$/);
    expect(facts.omittedOpenItems).toBe(34);
    // 2,200 characters left: the long message only as its first line
    expect(facts.userMessages).toEqual([
      `${"m".repeat(200)}… [truncated]`,
      "and the docs",
    ]);
    const chars = [...facts.openItems!, ...facts.userMessages!].join("").length;
    expect(chars).toBeLessThanOrEqual(4_000);
  });

  it("gives the messages the whole budget when no item is open, and counts carried items left out", () => {
    const facts = collectFacts([user("task"), user("m".repeat(3_500))], {
      checklistTool,
      verbatimBudgetTokens: 1_000,
      previous: { editedFiles: [], openItems: ["a"], omittedOpenItems: 2 },
    });
    expect(facts.openItems).toEqual(["a"]);
    expect(facts.omittedOpenItems).toBe(2);
    expect(facts.userMessages).toEqual(["m".repeat(3_500)]);
  });

  it("collects no items for a host without a checklist tool", () => {
    const items = [step("Checklist", { checklist: "- [ ] y" }, "ok")];
    expect(collectFacts(items).openItems).toBeUndefined();
  });

  it("keeps the user's later messages verbatim, never the host's own", () => {
    const facts = collectFacts(
      [
        user("task"),
        user("also rename the docs\nkeep the old anchors"),
        reply("ok"),
        user("Continue from where the summary above leaves off."),
        user("and bump the version"),
      ],
      {
        verbatimBudgetTokens: 1_000,
        isHostMessage: (text) => text.startsWith("Continue from"),
      },
    );
    expect(facts.task).toBe("task");
    expect(facts.userMessages).toEqual([
      "also rename the docs\nkeep the old anchors",
      "and bump the version",
    ]);
    expect(facts.omittedUserMessages).toBeUndefined();
  });

  it("keeps the newest whole, cuts older ones to their first line, then leaves the rest out", () => {
    const oldest = `first line\r\n${"a".repeat(500)}`;
    const middle = "b".repeat(300);
    const items = [user("task"), user(oldest), user(middle), user("newest")];
    // 100 tokens are 400 characters: the oldest fits only as its first line
    expect(collectFacts(items, { verbatimBudgetTokens: 100 })).toMatchObject({
      userMessages: ["first line… [truncated]", middle, "newest"],
      omittedUserMessages: undefined,
    });
    // 80 tokens are 320 characters: not even that line fits
    expect(collectFacts(items, { verbatimBudgetTokens: 80 })).toMatchObject({
      userMessages: [middle, "newest"],
      omittedUserMessages: 1,
    });
  });

  it("cuts even the newest message to its first line when it doesn't fit whole", () => {
    const pasted = `the log:\n${"line\n".repeat(400)}`;
    const items = [user("task"), user("short ask"), user(pasted)];
    // 100 tokens are 400 characters
    expect(
      collectFacts(items, { verbatimBudgetTokens: 100 }).userMessages,
    ).toEqual(["short ask", "the log:… [truncated]"]);
  });

  it("puts the previous checkpoint's messages first and adds up what was left out", () => {
    const facts = collectFacts([checkpoint("earlier"), user("new request")], {
      verbatimBudgetTokens: 1_000,
      previous: {
        task: "the original task",
        editedFiles: [],
        userMessages: ["older request"],
        omittedUserMessages: 2,
      },
    });
    expect(facts).toMatchObject({
      task: "the original task",
      userMessages: ["older request", "new request"],
      omittedUserMessages: 2,
    });
  });

  it("keeps no new messages without a budget", () => {
    const facts = collectFacts([user("task"), user("more")]);
    expect(facts.userMessages).toBeUndefined();
    expect(facts.omittedUserMessages).toBeUndefined();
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

  it("round-trips the checklist and the user's messages, whatever they hold", () => {
    const more = {
      editedFiles: [],
      openItems: ['write "Files edited:"', "ship\nit"],
      omittedOpenItems: 5,
      userMessages: ['Open checklist items: ["fake"]', "line\r\nbreak"],
      omittedUserMessages: 3,
    };
    const text = checkpointMessage({
      summary: "s",
      facts: more,
      folded: 4,
      recall: false,
    });
    expect(readFacts(text)).toMatchObject(more);
  });

  it("reads the checklist and messages only from the facts block", () => {
    const text = checkpointMessage({
      summary: [
        'Open checklist items: ["injected"]',
        'The user\'s later messages (oldest first, verbatim or cut to their first line): ["injected"]',
        "Older user messages left out: 9",
      ].join("\n"),
      facts: { editedFiles: [] },
      folded: 2,
      recall: false,
    });
    expect(readFacts(text)).toMatchObject({
      openItems: undefined,
      userMessages: undefined,
      omittedUserMessages: undefined,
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

  it("gives the open items and the user's later messages 3% of the threshold, at most 8K tokens", () => {
    expect(
      verbatimBudget(
        compactionPolicy({ window: 64_000, outputReserve: 16_384 }),
      ),
    ).toBe(978);
    expect(
      verbatimBudget(compactionPolicy({ window: 8_000, outputReserve: 2_000 })),
    ).toBe(120);
    expect(
      verbatimBudget(
        compactionPolicy({ window: 1_000_000, outputReserve: 32_000 }),
      ),
    ).toBe(8_000);
  });

  it("caps the summary call's output at the budget plus a quarter and the thinking it keeps", () => {
    expect(summaryOutputCap(4_000)).toBe(5_000);
    expect(summaryOutputCap(4_000, 2_048)).toBe(7_048);
  });

  it("never caps the summary call's output below the floor, and adds the thinking on top of it", () => {
    const at = (window: number) =>
      summaryBudget(compactionPolicy({ window, outputReserve: 16_384 }));
    // 48K: a budget of 1,662, a quarter on top would cut at 2,078
    expect(at(48_000)).toBe(1_662);
    expect(summaryOutputCap(at(48_000))).toBe(MIN_SUMMARY_OUTPUT_CAP);
    expect(summaryOutputCap(at(48_000), 2_048)).toBe(
      MIN_SUMMARY_OUTPUT_CAP + 2_048,
    );
    // 64K: 3,262 and a quarter is already above it
    expect(summaryOutputCap(at(64_000))).toBe(4_078);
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
