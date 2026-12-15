import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { startPeriodicJob } from "../../src/lib/periodicJob";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("startPeriodicJob", () => {
  it("runs once immediately and again after each interval", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const stop = startPeriodicJob("t", run, 1000);
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(3);

    await stop();
  });

  it("keeps going after a run throws", async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const stop = startPeriodicJob("t", run, 1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);

    await stop();
  });

  it("stop() waits for an in-flight run and prevents further runs", async () => {
    let finish!: () => void;
    const run = vi.fn().mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    const stop = startPeriodicJob("t", run, 1000);
    expect(run).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);

    finish();
    await stopping;
    expect(stopped).toBe(true);

    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("stop() cancels a pending next run", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const stop = startPeriodicJob("t", run, 1000);
    await vi.advanceTimersByTimeAsync(0);
    await stop();

    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
