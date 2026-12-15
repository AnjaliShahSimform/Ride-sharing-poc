import { logger } from "../../lib/logger";
import { startPeriodicJob } from "../../lib/periodicJob";
import { closeExpiredRides } from "./rides.service";

const INTERVAL_MS = 5 * 60 * 1000;

// One run immediately, then every INTERVAL_MS (see startPeriodicJob). The work
// is "everything past the cutoff right now", not a per-ride timer, so missed
// ticks cost nothing but delay.
export function startRideExpiryJob(): () => Promise<void> {
  return startPeriodicJob(
    "rideExpiry",
    async () => {
      const closed = await closeExpiredRides();
      if (closed > 0) {
        logger.info({ closed }, "Closed expired rides");
      }
    },
    INTERVAL_MS,
  );
}
