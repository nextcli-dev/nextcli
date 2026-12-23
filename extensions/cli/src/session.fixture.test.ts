import fs from "fs";
import path from "path";

import { savedSession } from "@nextcli/chat-contracts/saved-session";
import { describe, expect, it } from "vitest";

import { loadSession, saveSession } from "./session.js";

const PROMPT = "the whole rendered conversation sent to the model";

describe("shared saved session", () => {
  it("keeps tool results, signed reasoning, usage, and undo, and drops the prompt", () => {
    const dir = path.join(process.env.CONTINUE_GLOBAL_DIR!, "sessions");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${savedSession.sessionId}.json`);
    const onDisk = JSON.parse(JSON.stringify(savedSession));
    onDisk.history[1].promptLogs[0].prompt = PROMPT;
    fs.writeFileSync(file, JSON.stringify(onDisk));
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(file, future, future);

    const loaded = loadSession();
    expect(loaded?.history[1].promptLogs?.[0]).toMatchObject({
      prompt: PROMPT,
    });

    saveSession();

    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(JSON.stringify(saved)).not.toContain(PROMPT);
    expect(saved.history[0].checkpoint).toEqual(
      savedSession.history[0].checkpoint,
    );
    expect(saved.history[1].reasoning?.details?.[0].signature).toBe(
      "signed-reasoning",
    );
    expect(saved.history[1].promptLogs[0].usage).toEqual({
      promptTokens: 100,
      completionTokens: 5,
      promptTokensDetails: { cachedTokens: 12 },
    });
    expect(saved.history[1].toolCallStates[0].output[0].content).toContain(
      "answer = 1",
    );
    expect(saved.history[2].message.role).toBe("tool");
  });
});
