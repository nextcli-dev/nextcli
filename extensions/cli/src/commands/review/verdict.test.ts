import { describe, expect, it } from "vitest";

import { parseVerdict } from "./verdict.js";

const fail = {
  verdict: "FAIL",
  summary: "A secret is committed.",
  complete: true,
  findings: [
    {
      file: "src/config.ts",
      line: 12,
      title: "Hardcoded API key",
      details: "Move it to the environment.",
    },
  ],
};

describe("parseVerdict", () => {
  it("reads a bare JSON answer", () => {
    expect(parseVerdict(JSON.stringify(fail))).toEqual(fail);
  });

  it("reads an answer in a json fence", () => {
    expect(
      parseVerdict("```json\n" + JSON.stringify(fail, null, 2) + "\n```"),
    ).toEqual(fail);
  });

  it("reads the JSON after some prose, and the last verdict wins", () => {
    const answer = `I looked at the diff. First draft: {"verdict": "PASS", "summary": "ok", "findings": []}
Final answer:
${JSON.stringify(fail)}`;

    expect(parseVerdict(answer)?.verdict).toBe("FAIL");
  });

  it("takes the verdict in any case and fills what is missing", () => {
    expect(parseVerdict('{"verdict": "pass"}')).toEqual({
      verdict: "PASS",
      summary: "No summary given",
      complete: true,
      findings: [],
    });
  });

  it("keeps complete: false", () => {
    expect(
      parseVerdict('{"verdict": "FAIL", "complete": false, "findings": []}')
        ?.complete,
    ).toBe(false);
  });

  it("drops the findings of a PASS and findings without a file", () => {
    expect(
      parseVerdict(JSON.stringify({ ...fail, verdict: "PASS" }))?.findings,
    ).toEqual([]);
    expect(
      parseVerdict(
        JSON.stringify({
          verdict: "FAIL",
          findings: [{ title: "no file" }, { file: "a.ts", line: "x" }],
        }),
      )?.findings,
    ).toEqual([{ file: "a.ts", title: "Finding", details: "" }]);
  });

  it("is undefined without a verdict", () => {
    expect(parseVerdict("No issues found.")).toBeUndefined();
    expect(parseVerdict('{"verdict": "maybe"}')).toBeUndefined();
    expect(parseVerdict('{"summary": "ok"}')).toBeUndefined();
    expect(parseVerdict("")).toBeUndefined();
  });

  it("isn't misled by braces inside strings", () => {
    const answer = JSON.stringify({
      verdict: "FAIL",
      findings: [{ file: "a.ts", title: "t", details: "use `{}` here }" }],
    });

    expect(parseVerdict(answer)?.findings[0].details).toBe("use `{}` here }");
  });
});
