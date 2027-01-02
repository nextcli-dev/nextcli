import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it, onTestFinished } from "vitest";

import { services } from "../services/index.js";
import { createSession } from "../session.js";
import { messageQueue } from "../stream/messageQueue.js";

import {
  attachedFilesFromMessage,
  editServeMessage,
  historyIndexFromDisplay,
  historyItemForMessage,
  imageMapFromBody,
  isShellMessage,
  parseServeMessage,
  shellRefusal,
} from "./serve.input.js";

describe("serve input", () => {
  afterEach(() => {
    messageQueue.clear();
  });

  it("reads @ mentions from the serve workspace and ignores paths outside it", async () => {
    const cwd = realpathSync.native(
      mkdtempSync(join(tmpdir(), "cn-serve-at-")),
    );
    writeFileSync(join(cwd, "notes.txt"), "from the host");
    writeFileSync(join(cwd, "my notes.txt"), "spaced");
    writeFileSync(join(cwd, "..hidden"), "dot name");
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "a.ts"), "export {}\n");
    const outside = join(dirname(cwd), `secret-${process.pid}.txt`);
    writeFileSync(outside, "do not read");
    symlinkSync(outside, join(cwd, "leak.txt"));

    expect(
      await attachedFilesFromMessage("See @notes.txt and @src/a.ts", cwd),
    ).toEqual([
      { path: join(cwd, "notes.txt"), content: "from the host" },
      { path: join(cwd, "src", "a.ts"), content: "export {}\n" },
    ]);
    expect(await attachedFilesFromMessage('See @"my notes.txt"', cwd)).toEqual([
      { path: join(cwd, "my notes.txt"), content: "spaced" },
    ]);
    expect(await attachedFilesFromMessage("See @'my notes.txt'", cwd)).toEqual([
      { path: join(cwd, "my notes.txt"), content: "spaced" },
    ]);
    expect(await attachedFilesFromMessage("See @notes.txt.", cwd)).toEqual([
      { path: join(cwd, "notes.txt"), content: "from the host" },
    ]);
    expect(await attachedFilesFromMessage("See @..hidden", cwd)).toEqual([
      { path: join(cwd, "..hidden"), content: "dot name" },
    ]);
    expect(await attachedFilesFromMessage("mail user@host", cwd)).toEqual([]);
    expect(
      await attachedFilesFromMessage(`See @../${basename(outside)}`, cwd),
    ).toEqual([]);
    expect(await attachedFilesFromMessage("See @leak.txt", cwd)).toEqual([]);
    expect(await attachedFilesFromMessage("See @missing.txt", cwd)).toEqual([]);
  });

  it("accepts a plain message and rejects bad images", () => {
    expect(parseServeMessage({ message: "hello" })).toEqual({
      message: "hello",
      imageMap: undefined,
      shell: false,
    });
    expect(parseServeMessage({ message: "!ls" }).shell).toBe(false);
    expect(() => parseServeMessage({ message: "hello", shell: true })).toThrow(
      /! command/,
    );
    expect(() => parseServeMessage({ message: "" })).toThrow(/required/);
    expect(() =>
      imageMapFromBody([{ placeholder: "[Image #1]", data: "" }]),
    ).toThrow(/placeholder and base64/);
    const data = Buffer.from("png").toString("base64");
    expect(
      imageMapFromBody([{ placeholder: "[Image #1]", data }])?.get(
        "[Image #1]",
      ),
    ).toEqual(Buffer.from("png"));
  });

  it("stores image content on the user history item", async () => {
    const item = await historyItemForMessage(
      "see [Image #1]",
      imageMapFromBody([
        {
          placeholder: "[Image #1]",
          data: Buffer.from("png").toString("base64"),
        },
      ]),
    );
    expect(item.message.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "imageUrl" })]),
    );
  });

  it("treats !cmd as shell mode and maps a displayed index past system messages", async () => {
    expect(isShellMessage("!ls")).toBe(true);
    expect(isShellMessage("!")).toBe(false);
    expect(isShellMessage("please !ls")).toBe(false);

    const history = [
      {
        message: { role: "system" as const, content: "sys" },
        contextItems: [],
      },
      {
        message: { role: "user" as const, content: "first" },
        contextItems: [],
      },
      {
        message: { role: "assistant" as const, content: "ok" },
        contextItems: [],
      },
      {
        message: { role: "user" as const, content: "second" },
        contextItems: [],
      },
    ];
    expect(historyIndexFromDisplay(history, 0)).toBe(1);
    expect(historyIndexFromDisplay(history, 2)).toBe(3);

    await services.chatHistory.initialize(createSession(history), false);
    await expect(
      editServeMessage({ fromIndex: 2, message: "edited" }, {
        readonly: false,
      } as never),
    ).resolves.toEqual({ queued: true, position: 1 });
    expect(
      services.chatHistory.getHistory().map((item) => item.message.content),
    ).toEqual(["sys", "first", "ok"]);
    expect(messageQueue.getNextMessage()?.message).toBe("edited");

    await services.chatHistory.initialize(createSession(history), false);
    await expect(
      editServeMessage(
        { fromIndex: 2, message: "/var/log/app.log shows errors" },
        { readonly: false } as never,
      ),
    ).resolves.toEqual({ queued: true, position: 1 });
    expect(messageQueue.getNextMessage()?.message).toBe(
      "/var/log/app.log shows errors",
    );
    await expect(
      editServeMessage({ fromIndex: 2, message: "/clear" }, {
        readonly: false,
      } as never),
    ).rejects.toThrow(/Slash commands/);
  });

  it("refuses a read-only ! edit before rewinding history", async () => {
    const history = [
      {
        message: { role: "user" as const, content: "keep me" },
        contextItems: [],
      },
      {
        message: { role: "assistant" as const, content: "ok" },
        contextItems: [],
      },
    ];
    await services.chatHistory.initialize(createSession(history), false);
    await expect(
      editServeMessage({ fromIndex: 0, message: "!ls", shell: true }, {
        readonly: true,
      } as never),
    ).rejects.toThrow(/read-only/);
    expect(
      services.chatHistory.getHistory().map((item) => item.message.content),
    ).toEqual(["keep me", "ok"]);
  });

  it("refuses only the ! commands an exclude rule covers", async () => {
    const state = { readonly: false } as never;
    const history = [
      {
        message: { role: "user" as const, content: "keep me" },
        contextItems: [],
      },
    ];
    const edit = (message: string) =>
      editServeMessage({ fromIndex: 0, message, shell: true }, state);
    onTestFinished(() => {
      services.toolPermissions.initializeSync();
    });
    services.toolPermissions.initializeSync({
      exclude: ["Bash(git push*)"],
      mode: "normal",
    });
    await services.chatHistory.initialize(createSession(history), false);

    await expect(edit("!git push origin main")).rejects.toThrow(/exclude rule/);
    await expect(edit("!git status && git push")).rejects.toThrow(
      /exclude rule/,
    );
    expect(services.chatHistory.getHistory()).toHaveLength(1);

    await expect(edit("!git status")).resolves.toMatchObject({ queued: true });
    expect(messageQueue.getNextMessage()).toMatchObject({
      message: "!git status",
      shell: true,
    });
    // As in the local TUI: the agent can't run it, but the person typing can
    expect(shellRefusal(state, "!sudo ls", true)).toBeUndefined();

    services.toolPermissions.initializeSync({ exclude: ["Bash"] });
    expect(shellRefusal(state, "!git status", true)).toMatch(/exclude rule/);
  });
});
