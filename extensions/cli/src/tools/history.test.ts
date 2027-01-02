import path from "path";
import { pathToFileURL } from "url";

import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { syncJournal } from "@nextcli/context/archive";
import { SqliteDatabase, sqliteHasFts5 } from "@nextcli/context/sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CompactionMode, resetCompactionMode } from "../checkpoint/mode.js";
import {
  getAutoModePolicies,
  getDefaultToolPolicies,
  getPlanModePolicies,
} from "../permissions/defaultPolicies.js";
import { checkToolPermission } from "../permissions/permissionChecker.js";
import { services } from "../services/index.js";
import {
  getCurrentSession,
  getSessionDir,
  startNewSession,
  updateSessionHistory,
} from "../session.js";
import { useCompactionMode } from "../test-helpers/compaction-mode.js";

import { readHistoryTool, searchHistoryTool } from "./history.js";
import { Tool } from "./types.js";

import { validateToolCallArgsPresent } from "./index.js";

// vitest.global-dir-setup.ts gives each test file its own CONTINUE_GLOBAL_DIR:
// cn saves sessions there, and HistoryManager writes their transcripts

const user = (content: string): ChatHistoryItem => ({
  message: { role: "user", content },
  contextItems: [],
});
const reply = (content: string): ChatHistoryItem => ({
  message: { role: "assistant", content },
  contextItems: [],
});
const read = (file: string, output: string): ChatHistoryItem => ({
  message: { role: "assistant", content: "" },
  contextItems: [],
  toolCallStates: [
    {
      toolCallId: file,
      status: "done",
      toolCall: {
        id: file,
        type: "function",
        function: { name: "Read", arguments: JSON.stringify({ file }) },
      },
      parsedArgs: { file },
      output: [{ name: file, description: file, content: output }],
    },
  ],
});

/** As the agent loop calls a tool: preprocess, then run */
async function call(tool: Tool, args: Record<string, unknown>) {
  const prepared = await tool.preprocess!(args);
  return tool.run(prepared.args);
}

/** A transcript of a session saved by another cn or by VS Code */
function otherSession(sessionId: string, workspace: string, text: string) {
  syncJournal(
    path.join(getSessionDir(), `${sessionId}.jsonl`),
    [user(text), reply("done")],
    { workspace },
  );
}

describe("SearchHistory and ReadHistory", () => {
  it("find a fact from before a compaction and read the turn back", async () => {
    startNewSession();
    updateSessionHistory([
      user("REQUIREMENT: keep the v1 API"),
      read(
        "src/auth/token.ts",
        "throws TOKEN_EXPIRED_419 when the clock skews",
      ),
      reply("Fixed the skew"),
    ]);
    // cn's compaction replaces the session with its summary
    updateSessionHistory([
      {
        ...reply("Summary of the fix"),
        conversationSummary: "Summary of the fix",
      },
      user("Continue"),
    ]);

    const found = await call(searchHistoryTool, { query: "TOKEN_EXPIRED_419" });
    const turns = await call(readHistoryTool, { from: 0, to: 1 });

    expect(found).toMatch(/^this session #1 \(assistant Read, compacted\):/);
    expect(turns).toContain(
      "#0 (compacted) user: REQUIREMENT: keep the v1 API",
    );
    expect(turns).toContain("TOKEN_EXPIRED_419");
  });

  it("search this session by default, this folder's or every session when asked", async () => {
    startNewSession();
    updateSessionHistory([user("nothing relevant here")]);
    otherSession("same-folder", process.cwd(), "the PLANTED_FACT here");
    // VS Code records the folder as a file:// URI
    otherSession(
      "vscode-same-folder",
      pathToFileURL(process.cwd()).href,
      "the PLANTED_FACT in VS Code",
    );
    otherSession("other-project", "/elsewhere", "the PLANTED_FACT there");

    const session = await call(searchHistoryTool, { query: "PLANTED_FACT" });
    const workspace = await call(searchHistoryTool, {
      query: "PLANTED_FACT",
      scope: "workspace",
    });
    const all = await call(searchHistoryTool, {
      query: "PLANTED_FACT",
      scope: "all",
    });

    // Without FTS5 (Node 22.15) a "Basic search" line follows
    expect(session.split("\n")[0]).toBe('No match for "PLANTED_FACT".');
    expect(workspace).toContain("same-folder #0 (user)");
    expect(workspace).toContain("vscode-same-folder #0 (user)");
    expect(workspace).not.toContain("other-project");
    expect(all).toContain("other-project #0");
  });

  it("redact secrets in what they return", async () => {
    startNewSession();
    updateSessionHistory([
      user("export OPENAI_API_KEY=sk-proj-abcdefghijklmnop1234 and retry"),
    ]);

    const found = await call(searchHistoryTool, { query: "retry" });
    const turns = await call(readHistoryTool, { from: 0, to: 0 });

    expect(found).not.toContain("sk-proj");
    expect(turns).toBe("#0 user: export OPENAI_API_KEY=[redacted] and retry");
  });

  it("mark a partial match with the words it lacks", async () => {
    startNewSession();
    updateSessionHistory([user("the login screen froze"), reply("noted")]);

    const found = await call(searchHistoryTool, { query: "login retry" });

    expect(found).toMatch(
      /^this session #0 \(user, partial, missing: retry\): .*login/,
    );
    expect(found).toContain("Partial matches lack some of the words");
  });

  it("outline a compacted session: its user turns and the summary", async () => {
    startNewSession();
    updateSessionHistory([
      user("REQUIREMENT: keep the v1 API"),
      read("src/auth/token.ts", "the token code"),
      reply("Fixed the skew"),
    ]);
    updateSessionHistory([
      {
        ...reply("Summary of the fix"),
        conversationSummary: "Summary of the fix",
      },
      user("Continue"),
    ]);
    const args = { outline: true };
    validateToolCallArgsPresent(
      {
        id: "c1",
        name: "ReadHistory",
        arguments: args,
        argumentsStr: "",
        startNotified: false,
      },
      readHistoryTool,
    );

    const outline = await call(readHistoryTool, args);

    expect(outline).toBe(
      [
        "#0 (compacted) user: REQUIREMENT: keep the v1 API",
        "#3 summary: Summary of the fix",
        "#4 user: Continue",
      ].join("\n"),
    );
  });

  it("place a checkpoint before the messages it kept, though written after them", async () => {
    startNewSession();
    const turns = [
      user("REQUIREMENT: keep the v1 API"),
      reply("Fixed the skew"),
      user("now the tests"),
      reply("tests pass"),
    ];
    updateSessionHistory(turns);
    const checkpoint = {
      ...user("[Checkpoint] 2 earlier messages were folded."),
      conversationSummary: "The skew is fixed",
    };
    updateSessionHistory([checkpoint, ...turns.slice(2)]);

    const read = await call(readHistoryTool, { from: 2, to: 4 });
    const outline = await call(readHistoryTool, { outline: true });

    expect(read).toContain(
      "#4 (comes before #2-#3 in the conversation) user: [Checkpoint]",
    );
    expect(read).toContain("#2 user: now the tests");
    expect(outline).toContain(
      "#4 (comes before #2-#3 in the conversation) summary:",
    );
  });

  it("page a long outline, and name another session in its preview", async () => {
    startNewSession();
    updateSessionHistory(
      Array.from({ length: 105 }, (_, i) => user(`turn ${i}`)),
    );

    const first = await call(readHistoryTool, { outline: true });
    const rest = await call(readHistoryTool, { outline: true, from: 100 });
    const preview = await readHistoryTool.preprocess!({
      outline: true,
      session: "another-session",
      from: 5,
    });

    expect(first.split("\n")).toHaveLength(101);
    expect(first).toMatch(/More: read the outline from #100\.$/);
    expect(rest).toBe(
      [100, 101, 102, 103, 104].map((i) => `#${i} user: turn ${i}`).join("\n"),
    );
    expect(preview.preview).toEqual([
      {
        type: "text",
        content: "Will read the outline of another-session from #5",
      },
    ]);
  });

  it("read one item when only from is given", async () => {
    startNewSession();
    updateSessionHistory([user("first ask"), reply("first answer")]);

    expect(await call(readHistoryTool, { from: 1 })).toBe(
      "#1 assistant: first answer",
    );
  });

  it.each(["this session", "This Session"])(
    "read this session when the model passes the label %j, even headless",
    async (label) => {
      startNewSession();
      updateSessionHistory([user("first ask"), reply("first answer")]);
      vi.spyOn(services.toolPermissions, "isHeadless").mockReturnValue(true);

      expect(await call(readHistoryTool, { session: label, from: 1 })).toBe(
        "#1 assistant: first answer",
      );
      vi.restoreAllMocks();
    },
  );

  it("say where to read on when the size limit stops a read", async () => {
    startNewSession();
    updateSessionHistory([
      read("a.log", "a".repeat(30_000)),
      read("b.log", "b".repeat(30_000)),
      read("c.log", "c".repeat(30_000)),
    ]);

    const turns = await call(readHistoryTool, { from: 0, to: 2 });

    expect(turns).toContain("#1 assistant");
    expect(turns).not.toContain("#2 assistant");
    expect(turns).toMatch(/read from #2 for the rest\.$/);
  });

  it("say a read may be incomplete while the index is busy", async () => {
    startNewSession();
    updateSessionHistory([user("indexed before the lock")]);
    await call(readHistoryTool, { from: 0, to: 0 });
    updateSessionHistory([
      user("indexed before the lock"),
      reply("written while another process holds the index"),
    ]);
    // The tool's index, as another cn or a VS Code window would hold it
    const index = path.join(
      path.dirname(getSessionDir()),
      "index",
      sqliteHasFts5() ? "history.sqlite" : "history-basic.sqlite",
    );
    const other = await SqliteDatabase.open(index);
    await other.exec("BEGIN IMMEDIATE");
    let turns: string;
    try {
      turns = await call(readHistoryTool, { from: 0, to: 1 });
    } finally {
      await other.exec("ROLLBACK");
      await other.close();
    }

    expect(turns).toContain("#0 user: indexed before the lock");
    expect(turns).toMatch(/isn't fully indexed yet .*read again/);
    expect(await call(readHistoryTool, { from: 1, to: 1 })).toBe(
      "#1 assistant: written while another process holds the index",
    );
  });
});

describe("SearchHistory and ReadHistory permissions", () => {
  const permission = (
    name: string,
    args: Record<string, unknown>,
    policies = getDefaultToolPolicies(),
  ) => checkToolPermission({ name, arguments: args }, { policies }).permission;

  it("run without asking on this session in the terminal UI", () => {
    expect(permission("SearchHistory", { query: "x" })).toBe("allow");
    expect(
      permission("SearchHistory", { query: "x", scope: "workspace" }),
    ).toBe("allow");
    expect(
      permission("ReadHistory", {
        session: getCurrentSession().sessionId,
        from: 0,
        to: 3,
      }),
    ).toBe("allow");
    expect(
      permission("SearchHistory", { query: "x" }, getPlanModePolicies()),
    ).toBe("allow");
  });

  it("run without asking when ReadHistory gets the label SearchHistory prints", () => {
    for (const session of ["this session", "This Session"]) {
      expect(permission("ReadHistory", { session, from: 0, to: 3 })).toBe(
        "allow",
      );
      expect(
        permission(
          "ReadHistory",
          { session, from: 0, to: 3 },
          getAutoModePolicies(),
        ),
      ).toBe("allow");
    }
  });

  it("ask before reaching every session or another session's turns", () => {
    expect(permission("SearchHistory", { query: "x", scope: "all" })).toBe(
      "ask",
    );
    expect(
      permission("ReadHistory", { session: "another", from: 0, to: 3 }),
    ).toBe("ask");
  });

  describe("with legacy compaction", () => {
    useCompactionMode(CompactionMode.Legacy);

    it("are not offered where nobody is present", () => {
      expect(
        permission(
          "SearchHistory",
          { query: "x" },
          getDefaultToolPolicies(true),
        ),
      ).toBe("exclude");
      expect(
        permission(
          "ReadHistory",
          { from: 0, to: 1 },
          getPlanModePolicies(true),
        ),
      ).toBe("exclude");
    });
  });
});

describe("SearchHistory and ReadHistory with checkpoint compaction", () => {
  const permission = (
    name: string,
    args: Record<string, unknown>,
    policies: ReturnType<typeof getDefaultToolPolicies>,
  ) => checkToolPermission({ name, arguments: args }, { policies }).permission;
  const checkpointMode = () => {
    process.env.NEXTCLI_COMPACTION = "checkpoint";
    resetCompactionMode();
  };

  afterEach(() => {
    delete process.env.NEXTCLI_COMPACTION;
    resetCompactionMode();
    vi.restoreAllMocks();
  });

  it("are offered where nobody is present, to read this session back", () => {
    checkpointMode();
    vi.spyOn(services.toolPermissions, "isHeadless").mockReturnValue(true);
    const current = getCurrentSession().sessionId;

    for (const policies of [
      getDefaultToolPolicies(true),
      getPlanModePolicies(true),
      getAutoModePolicies(true),
    ]) {
      expect(permission("SearchHistory", { query: "x" }, policies)).toBe(
        "allow",
      );
      expect(
        permission("SearchHistory", { query: "x", scope: "session" }, policies),
      ).toBe("allow");
      expect(
        permission(
          "ReadHistory",
          { session: current, from: 0, to: 3 },
          policies,
        ),
      ).toBe("allow");
    }
  });

  it.each([
    ["by default", getDefaultToolPolicies],
    ["with --auto", getAutoModePolicies],
  ])(
    "need a person for other sessions, so a headless run never reads them (%s)",
    (_, policiesFor) => {
      checkpointMode();
      vi.spyOn(services.toolPermissions, "isHeadless").mockReturnValue(true);
      const policies = policiesFor(true);

      expect(
        permission(
          "SearchHistory",
          { query: "x", scope: "workspace" },
          policies,
        ),
      ).toBe("ask");
      expect(
        permission("SearchHistory", { query: "x", scope: "all" }, policies),
      ).toBe("ask");
      expect(
        permission(
          "ReadHistory",
          { session: "another", from: 0, to: 3 },
          policies,
        ),
      ).toBe("ask");
    },
  );

  it("tell a headless run it can read only this session, as an error it can go on from", async () => {
    checkpointMode();
    vi.spyOn(services.toolPermissions, "isHeadless").mockReturnValue(true);

    for (const scope of ["workspace", "all"]) {
      await expect(
        searchHistoryTool.preprocess!({ query: "x", scope }),
      ).rejects.toThrow(
        "Only this session's history can be searched in a run with nobody present: search again with scope session.",
      );
    }
    await expect(
      readHistoryTool.preprocess!({ session: "another", from: 0 }),
    ).rejects.toThrow("Only this session's history can be read");
    // This session stays open to it
    await expect(
      searchHistoryTool.preprocess!({ query: "x", scope: "session" }),
    ).resolves.toBeDefined();
    await expect(
      readHistoryTool.preprocess!({
        session: getCurrentSession().sessionId,
        from: 0,
      }),
    ).resolves.toBeDefined();
  });

  it("let a headless run read the current session by its label, not another by id", async () => {
    checkpointMode();
    vi.spyOn(services.toolPermissions, "isHeadless").mockReturnValue(true);

    for (const session of ["this session", "This Session"]) {
      await expect(
        readHistoryTool.preprocess!({ session, from: 0 }),
      ).resolves.toMatchObject({
        args: { session: getCurrentSession().sessionId },
      });
      expect(
        permission(
          "ReadHistory",
          { session, from: 0, to: 3 },
          getAutoModePolicies(true),
        ),
      ).toBe("allow");
    }
    await expect(
      readHistoryTool.preprocess!({ session: "another", from: 0 }),
    ).rejects.toThrow("Only this session's history can be read");
  });

  it("take a bare `this` as the id of a session so named, not this one", async () => {
    // cn serve --id this makes one; SearchHistory prints its hits as `this #4`
    expect(
      permission(
        "ReadHistory",
        { session: "this", from: 0 },
        getDefaultToolPolicies(),
      ),
    ).toBe("ask");
    checkpointMode();
    vi.spyOn(services.toolPermissions, "isHeadless").mockReturnValue(true);
    await expect(
      readHistoryTool.preprocess!({ session: "this", from: 0 }),
    ).rejects.toThrow("Only this session's history can be read");
  });

  it("still search the folder's sessions freely with someone present", () => {
    checkpointMode();
    vi.spyOn(services.toolPermissions, "isHeadless").mockReturnValue(false);

    expect(
      permission(
        "SearchHistory",
        { query: "x", scope: "workspace" },
        getDefaultToolPolicies(),
      ),
    ).toBe("allow");
  });

  it("stay closed to headless runs in legacy mode", () => {
    process.env.NEXTCLI_COMPACTION = "legacy";
    resetCompactionMode();
    expect(
      permission("SearchHistory", { query: "x" }, getDefaultToolPolicies(true)),
    ).toBe("exclude");
    expect(
      permission("SearchHistory", { query: "x" }, getAutoModePolicies(true)),
    ).toBe("exclude");
  });
});
