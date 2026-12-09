// Reads what one run left behind: the NEXTCLI_TRACE files, the headless
// summary line on stderr, and the answers to the recall probes.
import fs from "node:fs";
import path from "node:path";

function readLines(file) {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

// cn names each trace file and request folder <sessionId>-<runId>: the
// run's own session is the one whose id the runner pinned
const ofSession = (name, sessionId) => name.startsWith(`${sessionId}-`);

/** The JSON lines of a session's trace files in a folder */
export function readTrace(dir, sessionId) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl") && ofSession(name, sessionId))
    .flatMap((name) => readLines(path.join(dir, name)));
}

function usageOf(attrs) {
  const u = attrs.usage ?? {};
  const details = u.prompt_tokens_details;
  // The CLI's toUsage fields first, then the provider's own field names
  // (Anthropic's input_tokens and cache_*_input_tokens, Moonshot's
  // cached_tokens) that a trace can also hold
  const cacheRead =
    details?.cache_read_tokens ??
    details?.cached_tokens ??
    u.prompt_cache_hit_tokens ??
    u.cache_read_input_tokens ??
    u.cached_tokens ??
    0;
  const cacheWrite =
    details?.cache_write_tokens ?? u.cache_creation_input_tokens ?? 0;
  const input =
    u.prompt_tokens ?? (u.input_tokens ?? 0) + cacheRead + cacheWrite;
  return {
    input,
    cached: cacheRead,
    written: cacheWrite,
    output: u.completion_tokens ?? u.output_tokens ?? 0,
  };
}

/**
 * Request files NEXTCLI_TRACE=full wrote for a session, in the order they
 * were sent. A file cut short (a killed run) is skipped.
 */
function readRequestFiles(dir, sessionId) {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !ofSession(entry.name, sessionId)) continue;
    for (const name of fs.readdirSync(path.join(dir, entry.name))) {
      const m = /^request-(\d+)\.json$/.exec(name);
      if (m)
        files.push({ n: Number(m[1]), file: path.join(dir, entry.name, name) });
    }
  }
  return files
    .sort((a, b) => a.n - b.n)
    .flatMap(({ file }) => {
      try {
        return [JSON.parse(fs.readFileSync(file, "utf8"))];
      } catch {
        return [];
      }
    });
}

/**
 * Every tool call that appears in a request body, in any provider's format
 * (OpenAI chat tool_calls, Anthropic tool_use, Responses function_call), with
 * the index of the first request that carried it.
 */
function toolCallsOf(requests) {
  const seen = new Map();
  const visit = (node, index) => {
    if (Array.isArray(node)) return node.forEach((n) => visit(n, index));
    if (!node || typeof node !== "object") return;
    let call;
    if (node.type === "function" && node.function?.name && node.id) {
      call = {
        id: node.id,
        name: node.function.name,
        args: node.function.arguments,
      };
    } else if (node.type === "tool_use" && node.name && node.id) {
      call = { id: node.id, name: node.name, args: node.input };
    } else if (node.type === "function_call" && node.name && node.call_id) {
      call = { id: node.call_id, name: node.name, args: node.arguments };
    }
    if (call && !seen.has(call.id)) {
      let args = call.args;
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          args = {};
        }
      }
      seen.set(call.id, { index, name: call.name, args: args ?? {} });
    }
    for (const value of Object.values(node)) visit(value, index);
  };
  requests.forEach((request, index) => visit(request.body, index));
  return [...seen.values()];
}

/**
 * Reads of a path that an earlier Read had already returned, once a
 * compaction had happened in between. Needs the request files that
 * NEXTCLI_TRACE=full writes: a basic trace has tool names but no arguments,
 * so this returns null for it.
 */
export function analyzeToolCalls(traceDir, sessionId, workDir, compactions) {
  const requests = readRequestFiles(traceDir, sessionId);
  if (requests.length === 0) return null;
  const calls = toolCallsOf(requests);
  const rel = (p) =>
    typeof p === "string"
      ? path.relative(workDir, path.resolve(workDir, p))
      : "";
  // Each compaction falls after the last request sent before it ended: its
  // own summary request, or for a summary prepared in the background and
  // committed without waiting, the conversation's request before the commit
  const boundaries = compactions
    .map((c) => requests.findLastIndex((r) => r.ts <= c.ts + (c.dur ?? 0) + 50))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b);
  const reads = calls.filter((c) => c.name === "Read");
  let rereads = 0;
  for (const read of reads) {
    const boundary = boundaries.findLast((b) => b < read.index);
    if (boundary === undefined) continue;
    const path1 = rel(read.args.filepath);
    if (
      reads.some((r) => r.index <= boundary && rel(r.args.filepath) === path1)
    ) {
      rereads += 1;
    }
  }
  const counts = new Map();
  for (const call of calls) {
    if (call.name === "Checklist") continue;
    const key = call.name + JSON.stringify(call.args);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return {
    toolCalls: calls.length,
    reads: reads.length,
    rereads,
    repeatedMax: Math.max(0, ...counts.values()),
  };
}

const isNumber = (x) => typeof x === "number";
/** A prepared commit's preparation started at or past the threshold */
const startedOver = (attrs) =>
  isNumber(attrs.startTokens) &&
  isNumber(attrs.threshold) &&
  attrs.startTokens >= attrs.threshold;
/** The step before a prepared commit added more than prepareAt to waitAt */
const bigStep = (attrs) =>
  isNumber(attrs.stepTokens) &&
  isNumber(attrs.prepareAt) &&
  isNumber(attrs.waitAt) &&
  attrs.stepTokens > attrs.waitAt - attrs.prepareAt;

/**
 * `window` is the contextLength under test. The provider's own window is
 * usually larger, so a request over it still succeeds: overWindow counts them.
 */
export function summarizeTrace(traceDir, sessionId, workDir, window) {
  const lines = readTrace(traceDir, sessionId);
  const llm = lines.filter((l) => l.name === "llm.request");
  // A blocked event is a check the engine's limits stopped: no call ran. An
  // unused preparation changed nothing either.
  const allCompactions = lines.filter((l) => l.name === "context.compaction");
  const compactions = allCompactions.filter(
    (c) => !["blocked", "prepared-unused"].includes(c.attrs.outcome),
  );
  const unused = allCompactions.filter(
    (c) => c.attrs.outcome === "prepared-unused",
  );
  const unusedIds = new Set(unused.map((c) => c.attrs.preparation));
  const sum = (items, pick) => items.reduce((total, i) => total + pick(i), 0);
  const inWindow = (call, c) =>
    call.ts >= c.ts && call.ts <= c.ts + (c.dur ?? 0);
  // Traces from cn with the purpose tag mark summary calls; older ones only
  // by time, which would also count a subagent's calls made meanwhile
  const tagged = llm.some((l) => l.attrs.purpose !== undefined);
  const summaryCalls = tagged
    ? llm.filter((l) => l.attrs.purpose === "summary")
    : llm.filter((l) => compactions.some((c) => inWindow(l, c)));
  const outcomes = (name) =>
    compactions.filter((c) => c.attrs.outcome === name);
  const tools = {};
  for (const call of llm) {
    for (const name of call.attrs.toolCalls ?? [])
      tools[name] = (tools[name] ?? 0) + 1;
  }
  // Prepared commits that waited for their summary
  const waits = outcomes("compacted").filter(
    (c) => c.attrs.trigger === "prepared" && c.attrs.ready === false,
  );
  return {
    requests: llm.length,
    failedRequests: llm.filter((l) => l.attrs.error).length,
    inputTokens: sum(llm, (l) => usageOf(l.attrs).input),
    cachedTokens: sum(llm, (l) => usageOf(l.attrs).cached),
    cacheWriteTokens: sum(llm, (l) => usageOf(l.attrs).written),
    // Requests that changed what the previous request in their conversation
    // sent; a first request isn't counted
    prefixBreaks: llm.filter(
      (l) =>
        l.attrs.prefix?.extendsPrevious === false &&
        l.attrs.prefix.changed?.some((part) => part !== "reasoning"),
    ).length,
    // Requests whose only change is an earlier reasoning text: a break where
    // the provider gets that text back (DeepSeek, Qwen), not on Anthropic
    reasoningDrops: llm.filter(
      (l) => l.attrs.prefix?.changed?.join() === "reasoning",
    ).length,
    outputTokens: sum(llm, (l) => usageOf(l.attrs).output),
    peakInputTokens: Math.max(0, ...llm.map((l) => usageOf(l.attrs).input)),
    overWindow: window
      ? llm.filter((l) => usageOf(l.attrs).input > window).length
      : null,
    costUsd: sum(llm, (l) => l.attrs.costUsd ?? 0),
    compactions: outcomes("compacted").length,
    compactionsFailed: outcomes("failed").length,
    compactionsCancelled: outcomes("cancelled").length,
    compactionsBlocked: allCompactions.filter(
      (c) => c.attrs.outcome === "blocked",
    ).length,
    foldedMessages: sum(
      outcomes("compacted"),
      (c) => c.attrs.foldedMessages ?? 0,
    ),
    // Checkpoints prepared in the background: committed, committed without
    // waiting for the summary, and never used (with what they cost)
    preparedCommits: outcomes("compacted").filter(
      (c) => c.attrs.trigger === "prepared",
    ).length,
    preparedReady: outcomes("compacted").filter(
      (c) => c.attrs.trigger === "prepared" && c.attrs.ready === true,
    ).length,
    // How long each commit that wasn't ready waited for its summary
    preparedWaitedMs: outcomes("compacted")
      .filter((c) => c.attrs.trigger === "prepared" && c.attrs.ready === false)
      .map((c) => c.attrs.waitedMs ?? 0),
    // Waits no preparation could have avoided, which the flip rule's
    // readiness leaves out, each counted once, under the first reason:
    // - started at or past the threshold (one step jumped from below
    //   prepareAt past it, or nothing was worth folding before);
    // - the step before the commit alone added more than the band from
    //   prepareAt to waitAt, which no preparation runs ahead of.
    // Traces from before these fields count every wait.
    preparedStartedOver: waits.filter((c) => startedOver(c.attrs)).length,
    preparedBigStep: waits.filter(
      (c) => !startedOver(c.attrs) && bigStep(c.attrs),
    ).length,
    preparedUnused: unused.length,
    preparedUnusedCostUsd: sum(
      llm.filter((l) => unusedIds.has(l.attrs.preparation)),
      (l) => l.attrs.costUsd ?? 0,
    ),
    compactionRequests: summaryCalls.length,
    compactionCostUsd: sum(summaryCalls, (l) => l.attrs.costUsd ?? 0),
    // How much of the summary calls' prompts the provider read from its
    // cache: the flip rule wants at least half
    compactionInputTokens: sum(summaryCalls, (l) => usageOf(l.attrs).input),
    compactionCachedTokens: sum(summaryCalls, (l) => usageOf(l.attrs).cached),
    // A summary call's tool calls are dropped, never run
    summaryToolCalls: sum(summaryCalls, (l) => l.attrs.toolCalls?.length ?? 0),
    omittedMessages: sum(
      outcomes("compacted"),
      (c) => c.attrs.omittedMessages ?? 0,
    ),
    shortenedOutputs: sum(
      outcomes("compacted"),
      (c) => c.attrs.shortenedOutputs ?? 0,
    ),
    tools,
    calls: analyzeToolCalls(
      traceDir,
      sessionId,
      workDir,
      compactions.map((c) => ({ ts: c.ts, dur: c.dur })),
    ),
  };
}

/** The headless run summary: the last JSON line cn wrote to stderr */
export function parseSummaryLine(stderr) {
  for (const line of stderr.trim().split("\n").reverse()) {
    try {
      const parsed = JSON.parse(line);
      if (parsed?.status) return parsed;
    } catch {
      // not the summary line
    }
  }
  return null;
}

const providerStatus = (status) =>
  Number.isInteger(status) &&
  (status === 401 || status === 403 || status === 429 || status >= 500);

/**
 * The provider's error that ended a cn call, or undefined: an HTTP status
 * 429, 401, 403 or 500+ on the last `llm.request` line of the conversation's
 * own calls (`trace` is the parsed lines; one cn retried to an answer says
 * nothing, nor does a background summary that failed after it), or in the
 * error text of that line when it has no status, or a summary line on stderr
 * whose message starts with such a status or names a quota or rate limit.
 * The status starts the text as OpenAI's client writes it (`429 …`) or as
 * @nextcli/fetch does for Anthropic (`HTTP 429 from <url>: …`). cn's own
 * errors ("The model finished without writing an answer.", a timeout) are
 * not the provider's and give undefined.
 * Returns { status?, message }, the message as the provider wrote it.
 */
export function providerError({ stderr = "", trace = [] } = {}) {
  const last = trace
    .filter(
      (line) =>
        line.name === "llm.request" && line.attrs?.purpose !== "summary",
    )
    .at(-1);
  if (last && providerStatus(last.attrs?.status)) {
    return {
      status: last.attrs.status,
      message: String(last.attrs.error ?? ""),
    };
  }
  // A failed call whose line has no status: its error text may carry one
  if (
    last?.attrs?.status === undefined &&
    typeof last?.attrs?.error === "string"
  ) {
    const fromTrace = messageError(last.attrs.error);
    if (fromTrace) return fromTrace;
  }
  const message = parseSummaryLine(stderr)?.message;
  if (typeof message !== "string") return undefined;
  return messageError(message);
}

/** A provider error read from a message: the status it starts with, or a quota or rate limit it names */
function messageError(message) {
  const status = Number(/^\s*(?:HTTP\s+)?(\d{3})\b/.exec(message)?.[1]);
  if (providerStatus(status)) return { status, message };
  if (/quota|rate limit/i.test(message)) return { message };
  return undefined;
}

/**
 * Re-derives a cell's provider error from the files its folder holds: the
 * run's stderr.txt and trace, and each probe's stderr.txt and trace. For
 * cells written before records carried `providerError`.
 * Returns { status?, message, where } or undefined.
 */
export function cellProviderError(cellDir, runId) {
  const sessionId = `eval-${runId}`;
  const read = (file) =>
    fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const main = providerError({
    stderr: read(path.join(cellDir, "stderr.txt")),
    trace: readTrace(path.join(cellDir, "trace"), sessionId),
  });
  if (main) return { ...main, where: "run" };
  const probesDir = path.join(cellDir, "probe-trace");
  if (!fs.existsSync(probesDir)) return undefined;
  for (const id of fs.readdirSync(probesDir).sort()) {
    const dir = path.join(probesDir, id);
    if (!fs.statSync(dir).isDirectory()) continue;
    const found = providerError({
      stderr: read(path.join(dir, "stderr.txt")),
      trace: readTrace(dir, sessionId),
    });
    if (found) return { ...found, where: `probe:${id}` };
  }
  return undefined;
}

/** The answer text of a `--format json` run */
export function answerOf(stdout) {
  const text = stdout.trim();
  try {
    const parsed = JSON.parse(text);
    return String(parsed.response ?? text);
  } catch {
    return text;
  }
}

/**
 * The words of a reply, lower-cased: runs of letters, digits and _ . @ / -,
 * with the punctuation that ends a sentence trimmed. A path also counts by
 * its file name. So "42" is a word of "the delay is 42." but not of "142".
 */
function wordsOf(text) {
  const words = new Set();
  for (const raw of String(text)
    .toLowerCase()
    .split(/[^a-z0-9_.@/-]+/)) {
    const word = raw.replace(/^[./-]+|[./-]+$/g, "");
    if (word) {
      words.add(word);
      words.add(path.posix.basename(word));
    }
  }
  return words;
}

/**
 * Every string a resumed session still holds (its live session file): the
 * messages the next request sends, a checkpoint or summary included. Empty
 * when there is no file.
 */
export function liveSessionText(sessionsDir, sessionId) {
  let session;
  try {
    session = JSON.parse(
      fs.readFileSync(path.join(sessionsDir, `${sessionId}.json`), "utf8"),
    );
  } catch {
    return "";
  }
  const strings = [];
  const visit = (node) => {
    if (typeof node === "string") strings.push(node);
    else if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === "object")
      Object.values(node).forEach(visit);
  };
  visit(session.history ?? []);
  return strings.join("\n");
}

/**
 * Whether a text holds an answer as gradeProbe would accept it: every
 * space-separated part of it as a whole word
 */
export function holdsAnswer(text, expected) {
  const words = wordsOf(text);
  return String(expected)
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((part) => words.has(part));
}

const names = (text) =>
  new Set(
    (String(text).match(/[\w@./-]+\.[A-Za-z0-9]+/g) ?? []).map((p) =>
      path.basename(p.replace(/^\.\//, "")),
    ),
  );

/**
 * Grades one reply: { ok, score }, or { na: true } when the probe has no
 * answer to recall. "edited" scores the overlap of file names with the files
 * the run changed; a run that changed nothing can't be graded on it. Every
 * other probe needs each space-separated part of the expected answer as a
 * whole word of the reply.
 */
export function gradeProbe(probe, reply, editedFiles) {
  if (probe.grader === "edited") {
    const want = new Set(editedFiles.map((f) => path.basename(f)));
    if (want.size === 0) {
      return { ok: false, score: 0, na: true };
    }
    const got = names(reply);
    const both = [...want].filter((f) => got.has(f)).length;
    const score = both / new Set([...want, ...got]).size;
    return { ok: score === 1, score };
  }
  const words = wordsOf(reply);
  const ok = String(probe.expected)
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((part) => words.has(part));
  return { ok, score: ok ? 1 : 0 };
}
