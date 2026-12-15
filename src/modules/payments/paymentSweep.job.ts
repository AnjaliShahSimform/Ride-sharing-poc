import { logger } from "../../lib/logger";
import { startPeriodicJob } from "../../lib/periodicJob";
import { sweepPayments } from "./payments.service";

const INTERVAL_MS = 5 * 60 * 1000;

// Retries refunds the request path could not finish and expires payments the
// driver abandoned before paying (see sweepPayments).
export function startPaymentSweepJob(): () => Promise<void> {
  return startPeriodicJob(
    "paymentSweep",
    async () => {
      const { expired, refunded } = await sweepPayments();
      if (expired > 0 || refunded > 0) {
        logger.info({ expired, refunded }, "Payment sweep");
      }
    },
    INTERVAL_MS,
  );
}
