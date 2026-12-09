import type { Notification, Prisma } from "@prisma/client";
import { env } from "../../config/env";
import { NotFoundError } from "../../lib/AppError";
import { pageArgs, type PageQuery, type Paged } from "../../lib/pagination";
import { prisma } from "../../lib/prisma";
import { collectForPublish } from "./publishAfterCommit";
import type { NewNotification, NotificationItem, NotificationType } from "./types";

export function toItem(row: Notification): NotificationItem {
  return {
    id: row.id,
    type: row.type as NotificationType,
    title: row.title,
    body: row.body,
    link: row.link,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt ? row.readAt.toISOString() : null,
  };
}

// Called inside the transaction of the change that caused the notification, so
// it exists iff the change committed (same rule as writeAuditLog/enqueueEmail).
// Inside publishAfterCommit the new item is also pushed live once `work` resolves.
export async function addNotification(
  tx: Prisma.TransactionClient,
  userId: string,
  input: NewNotification,
): Promise<void> {
  if (!env.IN_APP_NOTIFICATIONS_ENABLED) return;
  const row = await tx.notification.create({ data: { userId, ...input } });
  collectForPublish(userId, toItem(row));
}

export async function listNotifications(userId: string, query: PageQuery): Promise<Paged<NotificationItem>> {
  const [rows, total] = await Promise.all([
    prisma.notification.findMany({
      where: { userId },
      // id breaks ties so rows created in the same instant never straddle pages.
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...pageArgs(query),
    }),
    prisma.notification.count({ where: { userId } }),
  ]);
  return { items: rows.map(toItem), total, page: query.page, pageSize: query.pageSize };
}

export function countUnread(userId: string): Promise<number> {
  return prisma.notification.count({ where: { userId, readAt: null } });
}

// Idempotent: an already-read row is left alone (readAt keeps its first value).
// Only a row that is not the caller's, or does not exist, is a 404.
export async function markRead(userId: string, id: string): Promise<void> {
  const { count } = await prisma.notification.updateMany({
    where: { id, userId, readAt: null },
    data: { readAt: new Date() },
  });
  if (count > 0) return;
  const exists = await prisma.notification.findFirst({ where: { id, userId }, select: { id: true } });
  if (!exists) throw new NotFoundError("Notification not found");
}

export async function markAllRead(userId: string): Promise<{ updated: number }> {
  const { count } = await prisma.notification.updateMany({
    where: { userId, readAt: null },
    data: { readAt: new Date() },
  });
  return { updated: count };
}
