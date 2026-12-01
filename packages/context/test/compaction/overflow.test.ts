import { describe, expect, it } from "vitest";

import { omitToolOutputs, SHRINK_STEPS, ShrinkStep } from "../../src/index.js";

import { reply, step, toolResult, user } from "./helpers.js";

describe("omitToolOutputs", () => {
  const items = [
    user("task"),
    step("Read", { path: "a.log" }, "old log"),
    toolResult("old result"),
    step("Read", { path: "b.log" }, "newer log"),
    step("Read", { path: "c.log" }, "newest log"),
    reply("done"),
  ];
  const pointer = (i: number) => `[omitted, see ReadHistory #${i}]`;

  it("replaces older outputs with a pointer and keeps the newest whole", () => {
    const out = omitToolOutputs(items, { keepNewest: 2, pointer });
    expect(out[1].toolCallStates![0].output).toEqual([
      { name: "Read", content: "[omitted, see ReadHistory #1]" },
    ]);
    expect(out[2].message.content).toBe("[omitted, see ReadHistory #2]");
    expect(out[3]).toBe(items[3]);
    expect(out[4]).toBe(items[4]);
    // Every call still has its result, and messages without output are untouched
    expect(out).toHaveLength(items.length);
    expect(out[0]).toBe(items[0]);
    expect(out[5]).toBe(items[5]);
  });

  it("does not change the items it is given", () => {
    const before = JSON.stringify(items);
    omitToolOutputs(items, { keepNewest: 0, pointer });
    expect(JSON.stringify(items)).toBe(before);
  });

  it("keeps everything when there are no more outputs than keepNewest", () => {
    const out = omitToolOutputs(items, { keepNewest: 10, pointer });
    out.forEach((item, i) => expect(item).toBe(items[i]));
  });
});

describe("SHRINK_STEPS", () => {
  it("omits outputs first, then drops turns, then gives up", () => {
    expect(SHRINK_STEPS).toEqual([
      ShrinkStep.OmitOutputs,
      ShrinkStep.DropOldestTurns,
      ShrinkStep.Fail,
    ]);
  });
});
