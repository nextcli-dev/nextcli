import * as net from "net";
import * as path from "path";

import { execaNode } from "execa";

import type { ServeSnapshot } from "../session.js";

import { waitForPattern, type CLITestContext } from "./cli-helpers.js";

interface ToolCallState {
  toolCallId: string;
  status: string;
  output?: { content: string }[];
}

/** The parts of GET /state that the e2e tests read */
export interface ServerState extends Omit<ServeSnapshot, "session"> {
  session: {
    usage: {
      promptTokens: number;
      completionTokens: number;
      totalCost: number;
    };
    history: {
      message: { role: string; content: unknown };
      contextItems?: { content: string }[];
      toolCallStates?: ToolCallState[];
    }[];
  };
}

export type CnServe = Awaited<ReturnType<typeof startServe>>;

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Runs the built `cn serve` in the test's folder, and talks to it */
export async function startServe(context: CLITestContext, args: string[] = []) {
  const port = await freePort();
  const serve = execaNode(
    context.cliPath,
    ["serve", "--port", String(port), "--config", context.configPath!, ...args],
    {
      cwd: context.testDir,
      env: {
        ...process.env,
        CONTINUE_CLI_TEST: "true",
        HOME: context.testDir,
        USERPROFILE: context.testDir,
        HOMEDRIVE: path.parse(context.testDir).root,
        HOMEPATH: path.relative(
          path.parse(context.testDir).root,
          context.testDir,
        ),
      },
      reject: false,
    },
  );
  await waitForPattern(serve, "Server started on", 20000);

  const base = `http://localhost:${port}`;
  const post = async (route: string, body: object = {}) =>
    (
      await fetch(`${base}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    ).json();
  const getState = async (): Promise<ServerState> =>
    (await fetch(`${base}/state`)).json();
  // Polls the server for a state: it has no other way to report one
  const waitForState = async (
    what: string,
    matches: (state: ServerState) => boolean,
  ): Promise<ServerState> => {
    const deadline = Date.now() + 10000;
    for (;;) {
      const state = await getState();
      if (matches(state)) {
        return state;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${what}: ${JSON.stringify(state)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  return {
    base,
    post,
    getState,
    waitForState,
    /** Resolves once the process has ended, with its exit code */
    exited: async () => (await serve).exitCode,
    stop: async () => {
      serve.kill();
      await serve.catch(() => {});
    },
  };
}
