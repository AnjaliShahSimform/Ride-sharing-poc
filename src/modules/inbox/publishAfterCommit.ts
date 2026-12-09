import { AsyncLocalStorage } from "node:async_hooks";
import { logger } from "../../lib/logger";
import { publishNotification } from "./bus";
import type { NotificationItem } from "./types";

// Live pushes must go out after the transaction commits, never inside it (spec §5.2,
// same rule as invalidateSearchCacheAfter): a push sent inside would announce a row a
// rollback then removes. addNotification records each new row in the collector of the
// current async call; publishAfterCommit publishes them once `work` has resolved.
//
// AsyncLocalStorage carries the collector through Prisma's interactive transactions
// (proven by tests/integration/inbox.test.ts with a real prisma.$transaction), so no
// argument has to be threaded through every service.

interface Pending {
  userId: string;
  item: NotificationItem;
}

interface Collector {
  items: Pending[];
  // Set once publishAfterCommit has finished. Anything that inherited the context but
  // runs later (a fire-and-forget promise started inside `work`) is then ignored rather
  // than pushed into a list nobody reads again: it behaves like a call made outside.
  done: boolean;
}

const storage = new AsyncLocalStorage<Collector>();

export async function publishAfterCommit<T>(work: () => Promise<T>): Promise<T> {
  // Nested call: the outermost call owns publishing, so an inner success is not
  // announced if the outer work later fails. A finished collector (inherited by work
  // that outlived its publishAfterCommit) does not count: this call then owns its own.
  const store = storage.getStore();
  if (store && !store.done) return work();

  const collector: Collector = { items: [], done: false };
  let result: T;
  try {
    result = await storage.run(collector, work);
  } finally {
    collector.done = true;
  }
  // Not awaited: the change has committed, and a stalled Redis must never delay the
  // response. Started in order; local delivery happens synchronously inside each call.
  for (const { userId, item } of collector.items) {
    publishNotification(userId, item).catch((err: unknown) => {
      // publishNotification never throws; this only keeps a bug from becoming an
      // unhandled rejection.
      logger.warn({ err }, "Publishing a live notification failed");
    });
  }
  return result;
}

// Called by addNotification. Outside publishAfterCommit this does nothing: the row is
// in the inbox and the client sees it on its next fetch.
export function collectForPublish(userId: string, item: NotificationItem): void {
  const collector = storage.getStore();
  if (!collector || collector.done) return;
  collector.items.push({ userId, item });
}
