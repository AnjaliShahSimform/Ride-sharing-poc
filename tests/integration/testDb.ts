import { env } from "../../src/config/env";
import { assertLocalDatabase } from "../../src/lib/dbTarget";
import { prisma } from "../../src/lib/prisma";

// Every integration test file shares one real database (vitest.config.ts's
// fileParallelism: false), so cleanup must be shared too — children before
// parents, respecting FK order. Extend this when a new table gets a FK.
export async function resetDb() {
  // On 2 Dec this suite emptied the production database because .env pointed
  // at it. Refuse before any deleteMany unless the target is local.
  assertLocalDatabase(env.DATABASE_URL);
  await prisma.booking.deleteMany();
  await prisma.ridePayment.deleteMany();
  await prisma.ride.deleteMany();
  await prisma.auditLog.deleteMany();
  await prisma.outboxEvent.deleteMany();
  await prisma.notification.deleteMany();
  await prisma.user.deleteMany();
}
