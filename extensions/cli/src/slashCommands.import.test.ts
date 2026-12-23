import fs from "fs";
import os from "os";
import path from "path";

import { getSessionsFolderPath } from "@nextcli/local-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AssistantConfig } from "./services/types.js";
import { handleSlashCommands } from "./slashCommands.js";

vi.mock("./telemetry/telemetryService.js", () => ({
  telemetryService: { recordSlashCommand: vi.fn() },
}));

/** A session file as `/export` writes it, with the given id */
function exportFile(dir: string, sessionId: string): string {
  const file = path.join(dir, "export.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      exportedAt: new Date().toISOString(),
      session: {
        sessionId,
        title: "Imported",
        workspaceDirectory: "/workspace",
        history: [
          { message: { role: "user", content: "hi" }, contextItems: [] },
        ],
      },
    }),
  );
  return file;
}

const sessionFiles = () =>
  fs
    .readdirSync(getSessionsFolderPath())
    .filter((name) => name.endsWith(".json") && name !== "sessions.json");

describe("/import", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-import-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    "../escaped",
    "nested/escaped",
    "/tmp/escaped",
    // The index's own name, and a Windows device name
    "sessions",
    "Sessions",
    "NUL",
  ])(
    "gives a session whose id can't name its file (%j) a new id inside the sessions folder",
    async (sessionId) => {
      const before = sessionFiles();
      const outside = path.join(getSessionsFolderPath(), "..", "escaped.json");

      const result = await handleSlashCommands(
        `/import ${exportFile(dir, sessionId)}`,
        {} as AssistantConfig,
      );

      expect(result?.output).toContain("Session imported with new ID");
      expect(result?.output).toContain("can't name a session file");
      expect(fs.existsSync(outside)).toBe(false);
      const added = sessionFiles().filter((name) => !before.includes(name));
      expect(added).toHaveLength(1);
      expect(added[0]).toMatch(/^[0-9a-f-]{36}\.json$/);
      // The index is still a list, and lists the new id
      const index = JSON.parse(
        fs.readFileSync(
          path.join(getSessionsFolderPath(), "sessions.json"),
          "utf8",
        ),
      );
      expect(
        index.map((meta: { sessionId: string }) => meta.sessionId),
      ).toContain(added[0].replace(/\.json$/, ""));
    },
  );
});
