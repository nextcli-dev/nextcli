import { describe, expect, it } from "vitest";

import { compactionPolicy } from "../../src/index.js";

describe("compactionPolicy", () => {
  it.each([
    // window, reserve, buffer, threshold, prepareAt, minFold, waitAt
    [16_000, 8_000, 4_000, 4_000, 3_200, 800, 6_000],
    // The eval's 64K window with the 16,384 reserve: the pilot's trace said 32,616
    [64_000, 16_384, 15_000, 32_616, 26_093, 6_524, 40_116],
    [128_000, 16_384, 15_000, 96_616, 77_293, 19_324, 104_116],
    [200_000, 64_000, 15_000, 121_000, 96_800, 24_200, 128_500],
    [1_000_000, 32_000, 15_000, 953_000, 762_400, 190_600, 960_500],
  ])(
    "window %i with reserve %i: buffer %i, threshold %i, prepare at %i, fold at least %i, wait from %i",
    (window, outputReserve, buffer, threshold, prepareAt, minFold, waitAt) => {
      const policy = compactionPolicy({ window, outputReserve });
      expect(policy).toMatchObject({
        buffer,
        threshold,
        prepareAt,
        minFold,
        waitAt,
        valid: true,
      });
      // Requests run ahead of a summary into half the buffer, never the reserve
      expect(policy.waitAt).toBeLessThan(window - outputReserve);
      expect(policy.steps).toEqual([
        { label: "model context length", tokens: window },
        { label: "output reserve", tokens: -outputReserve },
        { label: "buffer", tokens: -buffer },
      ]);
    },
  );

  it.each([
    // window, reserve, tokens from prepareAt to waitAt, background
    [48_000, 16_384, 10_823, false],
    [64_000, 16_384, 14_023, false],
    [80_000, 16_384, 17_223, false],
    [100_000, 16_384, 21_223, true],
    [128_000, 16_384, 26_823, true],
    [200_000, 64_000, 31_700, true],
  ])(
    "window %i with reserve %i leaves a summary a head start of %i: in the background %s",
    (window, outputReserve, headStart, background) => {
      const policy = compactionPolicy({ window, outputReserve });
      expect(policy.waitAt - policy.prepareAt).toBe(headStart);
      expect(policy.background).toBe(background);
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
