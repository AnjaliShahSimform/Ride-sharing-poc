import { startRideExpiryJob } from "./modules/rides/rideExpiry.job";
import { startNotifications, stopNotifications } from "./modules/notifications";
import { startPaymentSweepJob } from "./modules/payments/paymentSweep.job";

// Everything that runs outside a request: the outbox relay + email consumer,
// the ride expiry job and the payment sweep. Started either inside the web process
// (RUN_WORKER_IN_PROCESS=true) or by worker.ts as its own process.
let stopExpiryJob: (() => Promise<void>) | undefined;
let stopPaymentSweepJob: (() => Promise<void>) | undefined;

export async function startBackgroundJobs() {
  // Expiry first and on its own: it only needs Postgres, so a broker/SMTP
  // problem in startNotifications() must not stop rides from being closed.
  stopExpiryJob = startRideExpiryJob();
  // Likewise Postgres-only (the gateway is plain HTTPS), so also independent of the broker.
  stopPaymentSweepJob = startPaymentSweepJob();
  await startNotifications();
}

export async function stopBackgroundJobs() {
  await stopExpiryJob?.();
  stopExpiryJob = undefined;
  await stopPaymentSweepJob?.();
  stopPaymentSweepJob = undefined;
  await stopNotifications();
}
