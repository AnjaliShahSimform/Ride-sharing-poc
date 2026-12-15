import { app } from "./app";
import { env } from "./config/env";
import { logger } from "./lib/logger";
import "./lib/sms";
import { prisma } from "./lib/prisma";
import { closeRedis } from "./lib/redis";
import { startBackgroundJobs, stopBackgroundJobs } from "./background";
import { startInboxSubscriber, stopInboxSubscriber } from "./modules/inbox/bus";
import { closeAllConnections } from "./modules/inbox/hub";

const server = app.listen(env.PORT, () => {
  logger.info(`Server listening on port ${env.PORT}`);
});

// Web process only, not in startBackgroundJobs: the separate worker has no SSE streams
// and only publishes. Never throws and never blocks boot.
startInboxSubscriber().catch((err) => logger.error({ err }, "Failed to start the inbox subscriber"));

if (!env.REQUIRE_APPROVED_VEHICLE) {
  logger.warn("REQUIRE_APPROVED_VEHICLE=false: rides can be posted without an approved vehicle");
}

if (!env.REQUIRE_PLATFORM_FEE) {
  logger.warn("REQUIRE_PLATFORM_FEE=false: rides can be posted without paying the platform fee");
}
if (env.PAYMENT_DRIVER === "console" && env.NODE_ENV === "production") {
  logger.warn("PAYMENT_DRIVER=console in production: platform fee payments are simulated, no money is collected");
}

if (!env.REQUIRE_PHONE_VERIFICATION) {
  logger.warn("REQUIRE_PHONE_VERIFICATION=false: accounts are not required to verify their phone");
}
if (env.REQUIRE_PHONE_VERIFICATION && env.SMS_DRIVER === "console" && env.NODE_ENV === "production") {
  logger.warn("SMS_DRIVER=console in production: verification codes are only logged, nobody receives them");
}
if (env.OTP_FIXED_CODE && env.SMS_DRIVER === "console") {
  logger.warn("OTP_FIXED_CODE is set: every phone verification code is the same fixed value");
}

if (env.RUN_WORKER_IN_PROCESS) {
  // A broker/SMTP problem must never take the API down, so failure to start
  // is logged, not fatal.
  startBackgroundJobs().catch((err) => logger.error({ err }, "Failed to start background jobs"));
}

async function shutdown(signal: string) {
  logger.info(`Received ${signal}, shutting down gracefully`);
  // server.close() only calls back once every response has ended, and an SSE stream
  // never ends by itself: end them first or a SIGTERM hangs until the platform kills us.
  // Streams are closed right before server.close (after the awaited unsubscribe) so none
  // can register in between.
  await stopInboxSubscriber();
  closeAllConnections();
  server.close(async () => {
    if (env.RUN_WORKER_IN_PROCESS) {
      await stopBackgroundJobs();
    }
    await closeRedis();
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
