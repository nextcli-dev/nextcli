import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { v4 as uuidv4 } from "uuid";
import { describe, expect, it } from "vitest";

import { ChatHistoryItem, Session, Tool, ToolExtras } from "../..";
import historyManager from "../../util/history";
import { getIndexFolderPath } from "../../util/paths";
import { SqliteDatabase, sqliteHasFts5 } from "../../util/sqlite";
import { callBuiltInTool } from "../callTool";
import { BuiltInToolNames } from "../builtIn";
import { getBaseToolDefinitions } from "../index";

const item = (role: "user" | "assistant", content: string) =>
  ({
    message: { role, content },
    contextItems: [],
  }) as unknown as ChatHistoryItem;

function save(
  sessionId: string,
  history: ChatHistoryItem[],
  workspaceDirectory = "file:///work/project",
) {
  historyManager.save({
    sessionId,
    title: "t",
    workspaceDirectory,
    history,
  } as Session);
}

const extrasFor = (
  sessionId: string | undefined,
  workspaceDirs: string[] = ["file:///work/project"],
) =>
  ({
    sessionId,
    ide: { getWorkspaceDirs: async () => workspaceDirs },
  }) as unknown as ToolExtras;

const search = async (
  args: Record<string, unknown>,
  extras: ToolExtras,
): Promise<string> =>
  (await callBuiltInTool(BuiltInToolNames.SearchHistory, args, extras))
    .map((i) => i.content)
    .join("\n");

const read = async (
  args: Record<string, unknown>,
  extras: ToolExtras,
): Promise<string> =>
  (await callBuiltInTool(BuiltInToolNames.ReadHistory, args, extras))
    .map((i) => i.content)
    .join("\n");

describe("search_history and read_history", () => {
  it("finds a fact from before a compaction and reads it back", async () => {
    const id = uuidv4();
    const marker = `zephyrquartz${id.slice(0, 8)}`;
    save(id, [
      item("user", `REQUIREMENT ${marker}: keep the public API`),
      item("assistant", "Understood"),
    ]);
    // The compaction replaces both turns with a summary
    save(id, [
      {
        ...item("assistant", "Summary of the work"),
        conversationSummary: "Summary of the work",
      } as ChatHistoryItem,
      item("user", "Continue"),
    ]);

    const found = await search({ query: marker }, extrasFor(id));
    expect(found).toMatch(/this session #0 \(user, compacted\)/);
    expect(found).toContain("REQUIREMENT");

    const text = await read({ from: 0, to: 1 }, extrasFor(id));
    expect(text).toContain(`#0 (compacted) user: REQUIREMENT ${marker}`);
    expect(text).toContain("#1 (compacted) assistant: Understood");
  });

  it("redacts secrets when reading", async () => {
    const id = uuidv4();
    save(id, [
      item(
        "user",
        "my key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
      ),
    ]);
    const text = await read({ from: 0 }, extrasFor(id));
    expect(text).toContain("my key is");
    expect(text).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("session scope does not see another session", async () => {
    const mine = uuidv4();
    const other = uuidv4();
    const marker = `otherfact${other.slice(0, 8)}`;
    save(mine, [item("user", "nothing here")]);
    save(other, [item("user", `the ${marker} lives elsewhere`)]);

    expect(await search({ query: marker }, extrasFor(mine))).toContain(
      "No matches",
    );
    expect(
      await search({ query: marker, scope: "all" }, extrasFor(mine)),
    ).toContain(`session ${other} (`);
  });

  it("session scope without a session id is an error item", async () => {
    const result = await search({ query: "anything" }, extrasFor(undefined));
    expect(result).toMatch(/^Error: .*session/);
  });

  it("workspace scope finds a folder's sessions however they wrote it", async () => {
    const marker = `wsfact${uuidv4().slice(0, 8)}`;
    // A folder with a space, and a link to it
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-ws-"));
    const app = path.join(root, "My Work", "app");
    const link = path.join(root, "link");
    fs.mkdirSync(app, { recursive: true });
    fs.symlinkSync(app, link, "junction");
    const fromVsCode = uuidv4();
    const fromCn = uuidv4();
    const throughLink = uuidv4();
    const outside = uuidv4();
    // VS Code records a percent-encoded URI, cn process.cwd()
    save(fromVsCode, [item("user", `${marker} vs`)], pathToFileURL(app).href);
    save(fromCn, [item("user", `${marker} cn`)], app);
    save(throughLink, [item("user", `${marker} link`)], link);
    save(
      outside,
      [item("user", `${marker} outside`)],
      pathToFileURL(root).href,
    );
    const folders = [pathToFileURL(app).href];
    if (process.platform === "darwin" || process.platform === "win32") {
      folders.push(pathToFileURL(app.toUpperCase()).href);
    }

    try {
      for (const folder of folders) {
        const result = await search(
          { query: marker, scope: "workspace", limit: 10 },
          extrasFor(uuidv4(), [folder]),
        );
        expect(result).toContain(`session ${fromVsCode}`);
        expect(result).toContain(`session ${fromCn}`);
        expect(result).toContain(`session ${throughLink}`);
        expect(result).not.toContain(outside);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("workspace scope keeps another host's folder apart", async () => {
    const marker = `remotefact${uuidv4().slice(0, 8)}`;
    const remote = uuidv4();
    save(
      remote,
      [item("user", `${marker} on box`)],
      "vscode-remote://ssh-remote+box/home/me/proj",
    );
    const inWindow = (folder: string) =>
      search(
        { query: marker, scope: "workspace" },
        extrasFor(uuidv4(), [folder]),
      );

    expect(
      await inWindow("vscode-remote://ssh-remote+other/home/me/proj"),
    ).toContain("No matches");
    expect(await inWindow("file:///home/me/proj")).toContain("No matches");
    expect(
      await inWindow("vscode-remote://ssh-remote+box/home/me/proj"),
    ).toContain(`session ${remote}`);
  });

  it("read_history leaves out undone turns, as search does", async () => {
    const id = uuidv4();
    save(id, [
      item("user", "first"),
      item("assistant", "kept"),
      item("user", "the undone ask"),
    ]);
    // The user undid the last turn
    save(id, [item("user", "first"), item("assistant", "kept")]);

    const text = await read({ from: 0, to: 5 }, extrasFor(id));

    expect(text).toContain("#1 assistant: kept");
    expect(text).not.toContain("undone");
  });

  it("says where to read on when the size limit stops a read", async () => {
    const id = uuidv4();
    save(id, [
      item("assistant", "a".repeat(30_000)),
      item("assistant", "b".repeat(30_000)),
      item("assistant", "c".repeat(30_000)),
    ]);

    const text = await read({ from: 0, to: 2 }, extrasFor(id));

    expect(text).toContain("#1 assistant");
    expect(text).not.toContain("#2 assistant");
    expect(text).toMatch(/read from #2 for the rest\.$/);
  });

  it("says a read may be incomplete while another process holds the index", async () => {
    const id = uuidv4();
    save(id, [item("user", "indexed before the lock")]);
    await read({ from: 0 }, extrasFor(id));
    save(id, [
      item("user", "indexed before the lock"),
      item("assistant", "written while the index is held"),
    ]);
    // Another VS Code window or a cn process, in the middle of a write
    const other = await SqliteDatabase.open(
      path.join(
        getIndexFolderPath(),
        sqliteHasFts5() ? "history.sqlite" : "history-basic.sqlite",
      ),
    );
    await other.exec("BEGIN IMMEDIATE");
    let text: string;
    try {
      text = await read({ from: 0, to: 1 }, extrasFor(id));
    } finally {
      await other.exec("ROLLBACK");
      await other.close();
    }

    expect(text).toContain("#0 user: indexed before the lock");
    expect(text).toMatch(/isn't fully indexed yet/);
    expect(await read({ from: 1 }, extrasFor(id))).toBe(
      "#1 assistant: written while the index is held",
    );
  });

  it("search_history marks a partial match with the words it lacks", async () => {
    const id = uuidv4();
    save(id, [item("user", "the login screen froze")]);

    const found = await search({ query: "login retry" }, extrasFor(id));

    expect(found).toMatch(
      /^this session #0 \(user, partial, missing: retry\): .*login/,
    );
    expect(found).toContain("partial matches lack some of the words");
  });

  it("read_history outlines the conversation, with a summary VS Code set", async () => {
    const id = uuidv4();
    const turns = [
      item("user", "Refactor the importer"),
      item("assistant", "Done refactoring"),
    ];
    save(id, turns);
    save(id, [
      turns[0],
      {
        ...turns[1],
        conversationSummary: "Summary: the importer was split",
      } as ChatHistoryItem,
      item("user", "Now the exporter"),
    ]);

    const outline = await read({ outline: true }, extrasFor(id));

    expect(outline).toBe(
      [
        "#0 user: Refactor the importer",
        "#1 summary: Summary: the importer was split",
        "#2 user: Now the exporter",
      ].join("\n"),
    );
  });

  it("read_history places a cn checkpoint before the messages it kept", async () => {
    const id = uuidv4();
    const turns = [
      item("user", "Fix the loader"),
      item("assistant", "Fixed"),
      item("user", "now the tests"),
      item("assistant", "tests pass"),
    ];
    save(id, turns);
    // cn's checkpoint replaces the first two turns and keeps the last two
    save(id, [
      {
        ...item("user", "[Checkpoint] 2 earlier messages were folded."),
        conversationSummary: "The loader is fixed",
      } as ChatHistoryItem,
      ...turns.slice(2),
    ]);

    const text = await read({ from: 2, to: 4 }, extrasFor(id));
    const outline = await read({ outline: true }, extrasFor(id));

    expect(text).toContain(
      "#4 (comes before #2-#3 in the conversation) user: [Checkpoint]",
    );
    expect(outline).toContain(
      "#0 (compacted) user: Fix the loader\n#2 user: now the tests\n#4 (comes before #2-#3 in the conversation) summary:",
    );
  });

  it("read_history checks the session id of an outline too", async () => {
    expect(
      await read({ outline: true, session: "../x" }, extrasFor(uuidv4())),
    ).toMatch(/^Error: .*not a session id/);
  });

  it.each(["this session", "This Session"])(
    "read_history reads the current session for the label search_history prints (%j)",
    async (label) => {
      const sessionId = uuidv4();
      save(sessionId, [item("user", "first ask"), item("assistant", "answer")]);

      const found = await search({ query: "answer" }, extrasFor(sessionId));
      expect(found).toMatch(/^this session #1 /);
      expect(
        await read({ session: label, from: 1 }, extrasFor(sessionId)),
      ).toBe(await read({ from: 1 }, extrasFor(sessionId)));
      expect(
        await read({ session: label, from: 1 }, extrasFor(sessionId)),
      ).toContain("answer");
      expect(
        await read({ session: label, outline: true }, extrasFor(sessionId)),
      ).toContain("first ask");
    },
  );

  it("read_history reads a session named `this` as that session, not the current one", async () => {
    // cn serve --id this makes one
    save("this", [
      item("user", "named ask"),
      item("assistant", "NAMED_ANSWER"),
    ]);
    const current = uuidv4();
    save(current, [item("user", "first ask"), item("assistant", "answer")]);

    const named = await read({ session: "this", from: 1 }, extrasFor(current));
    expect(named).toContain("NAMED_ANSWER");
    expect(named).not.toContain("answer\n");
  });

  it("rejects a session id that is not a file name", async () => {
    expect(
      await read({ session: "../x", from: 0 }, extrasFor(uuidv4())),
    ).toMatch(/^Error: .*not a session id/);
  });
});

describe("history tool policies", () => {
  const tool = (name: BuiltInToolNames): Tool =>
    getBaseToolDefinitions().find((t) => t.function.name === name)!;

  it("are offered, read-only and allowed without permission by default", () => {
    for (const name of [
      BuiltInToolNames.SearchHistory,
      BuiltInToolNames.ReadHistory,
    ]) {
      expect(tool(name).readonly).toBe(true);
      expect(tool(name).defaultToolPolicy).toBe("allowedWithoutPermission");
    }
  });

  it("search_history asks for scope all only", () => {
    const { evaluateToolCallPolicy } = tool(BuiltInToolNames.SearchHistory);
    const base = "allowedWithoutPermission";
    expect(evaluateToolCallPolicy!(base, { query: "x", scope: "all" })).toBe(
      "allowedWithPermission",
    );
    expect(
      evaluateToolCallPolicy!(base, { query: "x", scope: "session" }),
    ).toBe("allowedWithoutPermission");
    expect(evaluateToolCallPolicy!(base, { query: "x" })).toBe(
      "allowedWithoutPermission",
    );
    expect(evaluateToolCallPolicy!("disabled", { scope: "all" })).toBe(
      "disabled",
    );
  });

  it("read_history does not ask for the label search_history prints", () => {
    const { evaluateToolCallPolicy } = tool(BuiltInToolNames.ReadHistory);
    const base = "allowedWithoutPermission";
    for (const session of ["this session", "This Session", "  "]) {
      expect(evaluateToolCallPolicy!(base, { from: 1, session })).toBe(base);
    }
    // A session can be named `this`: it is another session
    for (const session of ["abc", "this"]) {
      expect(evaluateToolCallPolicy!(base, { from: 1, session })).toBe(
        "allowedWithPermission",
      );
    }
  });

  it("read_history needs no position for an outline", () => {
    const { parameters } = tool(BuiltInToolNames.ReadHistory).function;
    expect(parameters?.required ?? []).not.toContain("from");
  });

  it("read_history asks for another session only", () => {
    const { evaluateToolCallPolicy } = tool(BuiltInToolNames.ReadHistory);
    const base = "allowedWithoutPermission";
    expect(evaluateToolCallPolicy!(base, { from: 1 })).toBe(
      "allowedWithoutPermission",
    );
    expect(evaluateToolCallPolicy!(base, { from: 1, session: "abc" })).toBe(
      "allowedWithPermission",
    );
    expect(
      evaluateToolCallPolicy!(base, { outline: true, session: "abc" }),
    ).toBe("allowedWithPermission");
    expect(evaluateToolCallPolicy!(base, { outline: true })).toBe(
      "allowedWithoutPermission",
    );
  });
});
