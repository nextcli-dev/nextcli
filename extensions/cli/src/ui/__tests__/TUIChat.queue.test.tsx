import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { render } from "ink-testing-library";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { env } from "../../env.js";
import { services } from "../../services/index.js";
import { messageQueue } from "../../stream/messageQueue.js";
import type { streamChatResponse as StreamChatResponse } from "../../stream/streamChatResponse.js";
import { escapeEvents } from "../../util/cli.js";
import { gracefulExit } from "../../util/exit.js";
import { AppRoot } from "../AppRoot.js";

// The whole screen with the real chat hook, queue and history service. The
// model's turns are scripted.
const { chatServices, streamChatResponse } = vi.hoisted(() => ({
  chatServices: {} as Record<string, unknown>,
  streamChatResponse: vi.fn(),
}));
vi.mock("../../hooks/useService.js", () => ({
  useServices: () => ({
    services: { ...chatServices },
    loading: false,
    error: null,
    allReady: true,
  }),
  useService: () => ({
    value: null,
    state: "ready",
    error: null,
    reload: async () => {},
  }),
}));
vi.mock("../../stream/streamChatResponse.js", () => ({
  streamChatResponse,
  requestTools: async () => [],
}));
vi.mock("../../util/exit.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  gracefulExit: vi.fn(),
}));

const ENTER = "\r";
const ESCAPE = "\u001b";
const DOWN = "\u001b[B";

/** What each turn sent, as the texts of its conversation */
let sent: string[][];
/** The model of each turn */
let models: string[];
/** What a turn does before its answer, by its message */
let during: Map<string, () => void | Promise<void>>;
/** The summary call of a compaction that runs, or ran last */
let compacting: PromiseWithResolvers<string> | undefined;
let app: ReturnType<typeof render>;

const model = (name: string) => ({ provider: "openai", name, model: name });

// Room for slow CI runners
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });
const frame = () => app.lastFrame() ?? "";
const shows = (...texts: string[]) =>
  until(() => texts.forEach((text) => expect(frame()).toContain(text)));
/** Lets everything that is ready run: effects, and turns that would start */
const settled = async () => {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};
/** The screen shows no running turn */
const idle = () =>
  until(() => expect(frame()).not.toContain("esc to interrupt"));
/** One key, once the screen that shows listens for it */
const press = async (key: string) => {
  await settled();
  app.stdin.write(key);
};
const send = async (message: string) => {
  for (const letter of message) await press(letter);
  await until(() => expect(frame()).toContain(message));
  await press(ENTER);
};
/** Keeps the turn of a message running, until the returned function is called */
const hold = (message: string) => {
  const gate = Promise.withResolvers<void>();
  during.set(message, () => gate.promise);
  return gate.resolve;
};
/** Sends a message, and queues more while its turn runs */
const sendThenQueue = async (message: string, ...queued: string[]) => {
  const release = hold(message);
  const turns = sent.length;
  await send(message);
  await until(() => expect(sent).toHaveLength(turns + 1));
  for (const next of queued) await send(next);
  return release;
};

beforeEach(async () => {
  sent = [];
  models = [];
  during = new Map();
  Object.assign(chatServices, {
    config: { config: { name: "test", models: [] } },
    model: { model: model("first-model"), llmApi: {} },
    toolPermissions: { currentMode: "normal" },
  });
  compacting = undefined;
  streamChatResponse.mockImplementation(
    async (...args: Parameters<typeof StreamChatResponse>) => {
      const [history, { name }, , { signal }, , options] = args;
      if (options?.isCompacting) {
        compacting = Promise.withResolvers<string>();
        signal.addEventListener("abort", () =>
          compacting!.reject(new Error("Aborted")),
        );
        return compacting.promise;
      }
      const texts = history
        .filter(({ message }) => message.role !== "system")
        .map(({ message }) => String(message.content));
      sent.push(texts);
      models.push(name);
      const answer = `Answer ${sent.length}.`;
      await during.get(texts.at(-1)!)?.();
      services.chatHistory.addAssistantMessage(answer);
    },
  );
  vi.spyOn(services.systemMessage, "getSystemMessage").mockResolvedValue(
    "SYSTEM",
  );
  // A message a failed test left
  while (messageQueue.getNextMessage());
  services.chatHistory.clear();
  app = render(<AppRoot />);
  await shows("Ask anything");
});

afterEach(() => {
  app.unmount();
  vi.restoreAllMocks();
});

describe("messages queued during a turn", () => {
  it("are sent in order after it, also behind a command", async () => {
    const release = await sendThenQueue("Go", "/help", "One", "Two");
    await shows("/help", "One", "Two");

    release();
    await shows("Answer 3.");

    expect(sent).toEqual([
      ["Go"],
      ["Go", "Answer 1.", "One"],
      ["Go", "Answer 1.", "One", "Answer 2.", "Two"],
    ]);
  });

  it("stay on screen until they are sent", async () => {
    const release = await sendThenQueue("Go", "One", "Two");
    const releaseOne = hold("One");

    release();
    await until(() => expect(sent).toHaveLength(2));
    await settled();
    await shows("Two");
    // In the chat, and no longer among the queued ones
    expect(frame().match(/One/g)).toHaveLength(1);

    releaseOne();
    await shows("Answer 3.");
  });

  it.each([
    { queued: ["One"], asked: ["Go", "One", "Typed"] },
    { queued: ["/help", "One"], asked: ["Go", "One", "Typed"] },
  ])(
    "$queued go before a message sent just as they start",
    async ({ queued, asked }) => {
      const release = await sendThenQueue("Go", ...queued);
      const releaseOne = hold("One");
      for (const letter of "Typed") await press(letter);
      await shows("Typed");
      await settled();

      // The screen still shows an idle agent when Enter arrives
      const takeNext = messageQueue.getNextMessage.bind(messageQueue);
      vi.spyOn(messageQueue, "getNextMessage").mockImplementationOnce(() => {
        process.nextTick(() => app.stdin.write(ENTER));
        return takeNext();
      });
      release();
      await until(() => expect(sent).toHaveLength(2));
      await settled();
      expect(sent).toHaveLength(2);

      releaseOne();
      await until(() => expect(sent).toHaveLength(3));
      expect(sent[2].filter((text) => !text.startsWith("Answer"))).toEqual(
        asked,
      );
    },
  );

  it("are sent in the cleared chat after /clear", async () => {
    const release = await sendThenQueue("Go", "/clear", "Later");

    release();
    await until(() => expect(sent).toHaveLength(2));

    expect(sent[1]).toEqual(["Later"]);
  });

  it("are not sent after /exit", async () => {
    const release = await sendThenQueue("Go", "/exit", "Later");

    release();
    await until(() => expect(gracefulExit).toHaveBeenCalled());
    await settled();

    expect(sent).toHaveLength(1);
  });

  it("go before a message typed after Escape, while the turn still ends", async () => {
    const release = await sendThenQueue("Go", "One");

    await press(ESCAPE);
    await idle();
    await send("Typed");
    await settled();
    expect(sent).toHaveLength(1);

    release();
    await until(() => expect(sent).toHaveLength(3));
    expect(sent.slice(1).map((texts) => texts.at(-1))).toEqual([
      "One",
      "Typed",
    ]);
    // Nothing is left to go on with
    await until(() => expect(frame()).not.toContain("Interrupted by user"));
  });

  it("go on after Escape, and Enter doesn't resume the stopped turn", async () => {
    const release = await sendThenQueue("Go", "One");

    await press(ESCAPE);
    await idle();
    expect(frame()).not.toContain("Press enter to continue");
    await press(ENTER);
    release();
    await shows("Answer 2.");
    await settled();

    expect(sent.map((texts) => texts.at(-1))).toEqual(["Go", "One"]);
  });

  it("are dropped when an earlier message is edited", async () => {
    await send("First");
    await shows("Answer 1.");
    const release = await sendThenQueue("Go", "Later");

    // The stopped turn still ends when the message list opens
    await press(ESCAPE);
    await idle();
    const escaped = once(escapeEvents, "user-escape");
    await press(ESCAPE);
    await escaped;
    await press(ESCAPE);
    await shows("Enter to edit");
    release();
    await settled();
    expect(sent).toHaveLength(2);

    await press(ENTER);
    await press(ENTER);
    await until(() => expect(sent).toHaveLength(3));
    await shows("Answer 3.");
    await settled();
    expect(sent).toHaveLength(3);
    expect(frame()).not.toContain("Later");
  });

  it("wait for the /model screen, and go to the model chosen there", async () => {
    const switching = Promise.withResolvers<void>();
    vi.spyOn(services.model, "getAvailableChatModels").mockReturnValue(
      ["first-model", "second-model"].map((name, index) => ({
        provider: "openai",
        name,
        index,
      })),
    );
    vi.spyOn(services.model, "getCurrentModelIndex").mockReturnValue(0);
    vi.spyOn(services.model, "switchModel").mockImplementation(async () => {
      await switching.promise;
      chatServices.model = { model: model("second-model"), llmApi: {} };
      return {} as never;
    });
    const release = await sendThenQueue("Go", "/model", "Later");

    release();
    await shows("Model settings");
    await settled();
    expect(sent).toHaveLength(1);

    await press(ENTER);
    await shows("second-model");
    await press(DOWN);
    await press(ENTER);
    await until(() => expect(services.model.switchModel).toHaveBeenCalled());
    // The screen is closed, and the switch isn't done
    await shows("Ask anything");
    await settled();
    expect(sent).toHaveLength(1);

    switching.resolve();
    await until(() => expect(sent).toHaveLength(2));
    expect(models).toEqual(["first-model", "second-model"]);
  });
});

describe("messages queued behind a command that changes the chat", () => {
  it("are sent once its screen is cancelled", async () => {
    const release = await sendThenQueue("Go", "/model", "Later");

    release();
    await shows("Model settings");
    await settled();
    expect(sent).toHaveLength(1);

    await press(ESCAPE);
    await until(() => expect(sent).toHaveLength(2));
  });

  it("wait for the /config screen, and for the new configuration", async () => {
    const configFile = path.join(env.continueHome, "config.yaml");
    const hadConfig = existsSync(configFile);
    if (!hadConfig) writeFileSync(configFile, "");
    const loading = Promise.withResolvers<void>();
    const load = vi
      .spyOn(services.config, "updateConfigPath")
      .mockReturnValue(loading.promise);
    const release = await sendThenQueue("Go", "/config", "Later");

    release();
    await shows("Select Configuration", "Local config.yaml");
    await press(ENTER);
    await until(() => expect(load).toHaveBeenCalled());
    await settled();
    expect(sent).toHaveLength(1);

    loading.resolve();
    await until(() => expect(sent).toHaveLength(2));
    if (!hadConfig) rmSync(configFile);
  });

  it("are sent in the chat chosen in /resume", async () => {
    await send("First");
    await shows("Answer 1.");
    await send("/title Old chat");
    await shows("Session title updated");
    await send("/clear");
    const release = await sendThenQueue("Go", "/resume", "Later");

    release();
    await shows("Recent Sessions", "Old chat");
    await settled();
    expect(sent).toHaveLength(2);
    await press(DOWN);
    await press(ENTER);

    await until(() => expect(sent).toHaveLength(3));
    expect(sent[2]).toEqual(["First", "Answer 1.", "Later"]);
  });

  it("are sent after /compact", async () => {
    await send("Go");
    await shows("Answer 1.");
    await send("/compact");
    await until(() => expect(compacting).toBeDefined());
    await send("Later");
    expect(sent).toHaveLength(1);

    compacting!.resolve("SUMMARY");
    await until(() => expect(sent).toHaveLength(2));
    expect(sent[1].join()).toContain("SUMMARY");
    expect(sent[1].at(-1)).toBe("Later");
  });

  it("are dropped when Escape stops a compaction", async () => {
    await send("Go");
    await shows("Answer 1.");
    await send("/compact");
    await until(() => expect(compacting).toBeDefined());
    await send("Later");

    await press(ESCAPE);
    await until(() => expect(frame()).not.toContain("Later"));
    await send("Other");
    await until(() => expect(sent).toHaveLength(2));
    await settled();

    expect(sent).toHaveLength(2);
    expect(sent[1].at(-1)).toBe("Other");
  });
});

describe("messages queued behind /undo and /redo", () => {
  let base: string;
  const file = (name: string) => path.join(base, "repo", name);

  beforeEach(async () => {
    // .native expands Windows short names (RUNNER~1) like the snapshots do
    base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "cn-queue-")));
    execFileSync("git", ["init", "-q", path.join(base, "repo")]);
    await services.snapshot.initialize({
      enabled: true,
      cwd: path.join(base, "repo"),
      storeRoot: path.join(base, "store"),
    });
    await services.snapshot.settled();
  });
  afterEach(async () => {
    await services.snapshot.initialize({ enabled: false });
    rmSync(base, { recursive: true, force: true });
  });

  it("wait until the newest turn is undone", async () => {
    during.set("First", () => writeFileSync(file("first.txt"), "1"));
    await send("First");
    await shows("Answer 1.");
    const release = await sendThenQueue(
      "Second",
      "/undo",
      "Later",
      "After that",
    );
    writeFileSync(file("second.txt"), "2");
    const filesAtLater: boolean[] = [];
    const later = Promise.withResolvers<void>();
    during.set("Later", () => {
      filesAtLater.push(existsSync(file("first.txt")));
      filesAtLater.push(existsSync(file("second.txt")));
      return later.promise;
    });

    release();
    await shows("Undo turn from: Second", "second.txt");
    await settled();
    expect(sent).toHaveLength(2);

    // Restore code and conversation
    await press(ENTER);
    await until(() => expect(filesAtLater).toEqual([true, false]));
    expect(sent[2]).toEqual(["First", "Answer 1.", "Later"]);
    // The one behind it still shows that it waits
    await settled();
    await shows("After that");
    later.resolve();
    await until(() => expect(sent).toHaveLength(4));
  });

  it("wait until the files are back", async () => {
    during.set("First", () => writeFileSync(file("first.txt"), "1"));
    await send("First");
    await shows("Answer 1.");
    await send("/undo");
    await shows("Restore code only");
    await press(DOWN);
    await press(ENTER);
    await shows("Use /redo to put them back");
    const redoing = Promise.withResolvers<void>();
    const redo = services.snapshot.redo.bind(services.snapshot);
    vi.spyOn(services.snapshot, "redo").mockImplementation(async () => {
      await redoing.promise;
      return redo();
    });

    await send("/redo");
    await until(() => expect(services.snapshot.redo).toHaveBeenCalled());
    await messageQueue.enqueueMessage("Later");
    await settled();
    expect(sent).toHaveLength(1);

    let wasBack: boolean | undefined;
    during.set("Later", () => {
      wasBack = existsSync(file("first.txt"));
    });
    redoing.resolve();
    await until(() => expect(wasBack).toBe(true));
  });
});
