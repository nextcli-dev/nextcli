import * as http from "http";
import * as net from "net";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";

import { gracefulExit } from "../util/exit.js";

import { serve } from "./serve.js";

// The real server; no turn runs
vi.mock("../services/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/index.js")>();
  const state = {
    config: { name: "test" },
    llmApi: {},
    model: { provider: "openai", model: "gpt-4" },
  };
  return {
    ...actual,
    initializeServices: vi.fn(),
    getService: vi.fn(async () => state),
  };
});
vi.mock("../util/exit.js", () => ({
  gracefulExit: vi.fn(async () => {}),
  updateAgentMetadata: vi.fn(async () => {}),
}));

// Room for slow CI runners
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });

let listen: MockInstance<typeof http.Server.prototype.listen>;
let log: MockInstance<typeof console.log>;
let errors: MockInstance<typeof console.error>;
const logged = () => log.mock.calls.flat().join("\n");

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Starts the server, and gives the address it is bound to */
async function start(port: number, host?: string): Promise<string> {
  await serve(undefined, { port: String(port), host });
  await until(() => expect(logged()).toContain("Server started on"));
  const server = listen.mock.contexts[0] as http.Server;
  return (server.address() as net.AddressInfo).address;
}

beforeEach(() => {
  vi.mocked(gracefulExit).mockClear();
  listen = vi.spyOn(http.Server.prototype, "listen");
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  const server = listen.mock.contexts[0] as http.Server;
  vi.restoreAllMocks();
  if (server.listening) {
    await new Promise((resolve) => server.close(resolve));
  }
});

// Every start adds one, which outlives its server
afterAll(() => {
  process.removeAllListeners("SIGINT");
});

describe("the address cn serve listens on", () => {
  const WARNING = "Warning: there is no authentication";

  it("is this machine's own by default", async () => {
    const port = await freePort();

    expect(await start(port)).toBe("127.0.0.1");

    expect(logged()).toContain(`Server started on http://127.0.0.1:${port}`);
    expect(logged()).not.toContain(WARNING);
    // As a client connects that only knows the port
    const response = await fetch(`http://localhost:${port}/state`);
    expect(response.status).toBe(200);
  });

  it("is the one given with --host, with a warning when others can connect", async () => {
    const port = await freePort();

    expect(await start(port, "0.0.0.0")).toBe("0.0.0.0");

    expect(logged()).toContain(`Server started on http://0.0.0.0:${port}`);
    expect(logged()).toContain(WARNING);
    expect(logged()).toContain(
      "give the agent tasks, approve its tool calls and save allow rules in ~/.continue/permissions.yaml for future sessions",
    );
  });

  it("gets no warning for another name of this machine's own", async () => {
    await start(await freePort(), "localhost");

    expect(logged()).not.toContain(WARNING);
  });

  it("is refused when this machine doesn't have it", async () => {
    const port = await freePort();

    // Reserved for documentation (RFC 5737)
    await serve(undefined, { port: String(port), host: "192.0.2.1" });
    await until(() => expect(gracefulExit).toHaveBeenCalledWith(1));

    expect(errors.mock.calls.flat().join()).toContain(
      `Can't listen on 192.0.2.1:${port}`,
    );
    expect(logged()).not.toContain("Server started");
  });

  it("is refused when another program has the port", async () => {
    const other = net.createServer();
    await new Promise<void>((resolve) =>
      other.listen(0, "127.0.0.1", () => resolve()),
    );
    const { port } = other.address() as net.AddressInfo;

    await serve(undefined, { port: String(port) });
    await until(() => expect(gracefulExit).toHaveBeenCalledWith(1));
    await new Promise((resolve) => other.close(resolve));

    expect(errors.mock.calls.flat().join()).toMatch(
      new RegExp(`Can't listen on 127\\.0\\.0\\.1:${port}: .*EADDRINUSE`),
    );
    expect(logged()).not.toContain("Server started");
  });
});
