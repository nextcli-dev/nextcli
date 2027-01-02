import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { services } from "../services/index.js";
import { createSession } from "../session.js";
import { messageQueue } from "../stream/messageQueue.js";

import {
  attachedFilesFromMessage,
  editServeMessage,
  historyIndexFromDisplay,
  imageMapFromBody,
  isShellMessage,
  parseServeMessage,
} from "./serve.input.js";

describe("serve input", () => {
  const dirs: string[] = [];
  afterEach(() => {
    messageQueue.clear();
  });

  it("reads @ mentions from the serve workspace and ignores paths outside it", async () => {
    const cwd = realpathSync.native(
      mkdtempSync(join(tmpdir(), "cn-serve-at-")),
    );
    dirs.push(cwd);
    writeFileSync(join(cwd, "notes.txt"), "from the host");
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "a.ts"), "export {}\n");

    expect(
      await attachedFilesFromMessage("See @notes.txt and @src/a.ts", cwd),
    ).toEqual([
      { path: join(cwd, "notes.txt"), content: "from the host" },
      { path: join(cwd, "src", "a.ts"), content: "export {}\n" },
    ]);
    expect(await attachedFilesFromMessage("mail user@host", cwd)).toEqual([]);
    expect(await attachedFilesFromMessage("See @../secret.txt", cwd)).toEqual(
      [],
    );
    expect(await attachedFilesFromMessage("See @missing.txt", cwd)).toEqual([]);
  });

  it("accepts a plain message and rejects bad images", () => {
    expect(parseServeMessage({ message: "hello" })).toEqual({
      message: "hello",
      images: undefined,
    });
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
      editServeMessage({ fromIndex: 2, message: "edited" }),
    ).resolves.toEqual({ queued: true, position: 1 });
    expect(
      services.chatHistory.getHistory().map((item) => item.message.content),
    ).toEqual(["sys", "first", "ok"]);
    expect(messageQueue.getNextMessage()?.message).toBe("edited");
  });
});
