import fs from "fs";

import { savedSession } from "@nextcli/chat-contracts/saved-session";
import { describe, expect, it } from "vitest";

import historyManager from "./history";
import { getSessionFilePath } from "./paths";

const PROMPT = "the whole rendered conversation sent to the model";

describe("shared saved session", () => {
  it("loads tool results, signed reasoning, usage, and undo, and drops the prompt", () => {
    const file = getSessionFilePath(savedSession.sessionId);
    fs.mkdirSync(file.replace(/[^/]+$/, ""), { recursive: true });
    const onDisk = JSON.parse(JSON.stringify(savedSession));
    onDisk.history[1].promptLogs[0].prompt = PROMPT;
    fs.writeFileSync(file, JSON.stringify(onDisk));

    const loaded = historyManager.load(savedSession.sessionId);
    expect(JSON.stringify(loaded)).not.toContain(PROMPT);
    expect(loaded.history[0].checkpoint).toEqual(
      savedSession.history[0].checkpoint,
    );
    expect(loaded.history[1].reasoning?.details?.[0].signature).toBe(
      "signed-reasoning",
    );
    expect(
      loaded.history[1].promptLogs?.[0].usage?.promptTokensDetails,
    ).toEqual({ cachedTokens: 12 });
    expect(loaded.history[1].toolCallStates?.[0].output?.[0].content).toContain(
      "answer = 1",
    );
    expect(loaded.history[2].message.role).toBe("tool");

    historyManager.save(loaded);
    const again = historyManager.load(savedSession.sessionId);
    expect(again.history[1].reasoning?.details?.[0].signature).toBe(
      "signed-reasoning",
    );
    expect(again.history[0].checkpoint?.roots[0].written).toEqual([
      "src/app.ts",
    ]);
  });
});
