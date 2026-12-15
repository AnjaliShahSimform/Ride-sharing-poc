import { logger } from "./logger";

// Periodic loop, same shape as the notifications relay: one run immediately
// (so a process that was asleep or down catches up as soon as it's back), then
// every intervalMs. The work should be "everything due right now", not a
// per-item timer, so missed ticks cost nothing but delay. A failing run is
// logged and the loop continues. Returns a stop function that cancels the
// pending run and waits for an in-flight one to finish.
export function startPeriodicJob(name: string, run: () => Promise<void>, intervalMs: number): () => Promise<void> {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> = Promise.resolve();

  async function tick() {
    try {
      await run();
    } catch (err) {
      logger.error({ err, job: name }, "Periodic job run failed; will retry next interval");
    }
    if (!stopped) {
      timer = setTimeout(() => {
        inFlight = tick();
      }, intervalMs);
    }
  }

  inFlight = tick();

  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await inFlight;
  };
}
