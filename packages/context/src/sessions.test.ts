import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HistoryManager, withoutPrompts } from "./sessions.js";

const homes: string[] = [];

function tempHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-"));
  homes.push(home);
  const folder = path.join(home, "sessions");
  fs.mkdirSync(folder);
  return folder;
}

afterEach(() => {
  for (const home of homes.splice(0)) {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

describe("session files", () => {
  it("drops the prompt on load and save, and writes the journal first", () => {
    const folder = tempHome();
    const paths = {
      folder: () => folder,
      file: (id: string) => path.join(folder, `${id}.json`),
      journal: (id: string) => path.join(folder, `${id}.jsonl`),
      listFile: () => {
        const list = path.join(folder, "sessions.json");
        if (!fs.existsSync(list)) {
          fs.writeFileSync(list, "[]");
        }
        return list;
      },
    };
    const manager = new HistoryManager(paths);
    manager.save({
      sessionId: "saved-1",
      title: "Saved",
      workspaceDirectory: "/workspace",
      history: [
        {
          message: { role: "user", content: "hello" },
          promptLogs: [{ prompt: "the whole conversation", completion: "hi" }],
        },
      ],
    });

    const sessionFile = path.join(folder, "saved-1.json");
    const journalFile = path.join(folder, "saved-1.jsonl");
    const saved = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
    expect(saved.history[0].promptLogs[0].prompt).toBeUndefined();
    expect(saved.history[0].promptLogs[0].completion).toBe("hi");
    expect(fs.existsSync(journalFile)).toBe(true);
    expect(fs.statSync(journalFile).mtimeMs).toBeLessThanOrEqual(
      fs.statSync(sessionFile).mtimeMs,
    );
    const loaded = new HistoryManager(paths).load("saved-1");
    expect(loaded.history[0].promptLogs[0].prompt).toBeUndefined();
    expect(withoutPrompts("not-an-array" as any)).toEqual([]);
  });
});

describe("deleting a session", () => {
  it("removes its file, its journal and its subagent transcripts, and leaves other sessions", () => {
    const folder = tempHome();
    const paths = {
      folder: () => folder,
      file: (id: string) => path.join(folder, `${id}.json`),
      journal: (id: string) => path.join(folder, `${id}.jsonl`),
      listFile: () => {
        const list = path.join(folder, "sessions.json");
        if (!fs.existsSync(list)) {
          fs.writeFileSync(list, "[]");
        }
        return list;
      },
    };
    const manager = new HistoryManager(paths);
    for (const sessionId of ["gone", "kept"]) {
      manager.save({
        sessionId,
        title: sessionId,
        workspaceDirectory: "/workspace",
        history: [{ message: { role: "user", content: "hello" } }],
      });
      const transcripts = path.join(folder, `${sessionId}.subagents`);
      fs.mkdirSync(transcripts);
      fs.writeFileSync(path.join(transcripts, "call_1.json"), "{}");
    }

    manager.delete("gone");

    expect(fs.readdirSync(folder).sort()).toEqual([
      "kept.json",
      "kept.jsonl",
      "kept.subagents",
      "sessions.json",
    ]);
  });
});
