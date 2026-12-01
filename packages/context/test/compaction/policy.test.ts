import { describe, expect, it } from "vitest";

import { compactionPolicy } from "../../src/index.js";

describe("compactionPolicy", () => {
  it.each([
    // window, reserve, buffer, threshold, prepareAt
    [16_000, 8_000, 4_000, 4_000, 3_200],
    // The eval's 64K window with the 16,384 reserve: the pilot's trace said 32,616
    [64_000, 16_384, 15_000, 32_616, 26_093],
    [128_000, 16_384, 15_000, 96_616, 77_293],
    [200_000, 64_000, 15_000, 121_000, 96_800],
    [1_000_000, 32_000, 15_000, 953_000, 762_400],
  ])(
    "window %i with reserve %i: buffer %i, threshold %i, prepare at %i",
    (window, outputReserve, buffer, threshold, prepareAt) => {
      const policy = compactionPolicy({ window, outputReserve });
      expect(policy).toMatchObject({
        buffer,
        threshold,
        prepareAt,
        valid: true,
      });
      expect(policy.steps).toEqual([
        { label: "model context length", tokens: window },
        { label: "output reserve", tokens: -outputReserve },
        { label: "buffer", tokens: -buffer },
      ]);
    },
  );

  it("reports a reserve that fills the window as invalid instead of throwing", () => {
    expect(
      compactionPolicy({ window: 8_000, outputReserve: 8_000 }),
    ).toMatchObject({ threshold: 0, valid: false });
    expect(
      compactionPolicy({ window: 64_000, outputReserve: 120_000 }).valid,
    ).toBe(false);
  });
});
