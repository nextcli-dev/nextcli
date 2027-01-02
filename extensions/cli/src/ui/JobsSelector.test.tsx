import { render } from "ink-testing-library";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { backgroundJobService } from "../services/BackgroundJobService.js";
import { settled } from "../test-helpers/settled.js";

import { JobsSelector } from "./JobsSelector.js";

const ENTER = "\r";

describe("JobsSelector", () => {
  let app: ReturnType<typeof render> | undefined;

  afterEach(() => {
    app?.unmount();
    app = undefined;
    for (const { id } of backgroundJobService.getRunningJobs()) {
      backgroundJobService.cancelJob(id);
    }
  });

  const press = async (key: string) => {
    await settled();
    app!.stdin.write(key);
    await settled();
  };
  const frame = () => app!.lastFrame() ?? "";

  it("cancels the active job on screen with x, and leaves an ended one alone", async () => {
    const job = backgroundJobService.createJob("npm run watch")!;
    const cancelJob = vi.spyOn(backgroundJobService, "cancelJob");
    app = render(<JobsSelector onCancel={vi.fn()} />);
    expect(frame()).toContain("Background Jobs (1)");

    await press(ENTER);
    expect(frame()).toContain("Job Details");
    expect(frame()).toContain("npm run watch");
    expect(frame()).toContain("pending");

    await press("x");
    expect(job.status).toBe("cancelled");
    expect(frame()).toContain("cancelled");

    await press("x");
    expect(cancelJob).toHaveBeenCalledOnce();
    cancelJob.mockRestore();
  });
});
