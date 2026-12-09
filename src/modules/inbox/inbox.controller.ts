import type { Request, Response } from "express";
import type { PageQuery } from "../../lib/pagination";
import * as inboxService from "./inbox.service";

export async function listNotificationsHandler(req: Request, res: Response) {
  res.status(200).json(await inboxService.listNotifications(req.user!.sub, req.query as unknown as PageQuery));
}

export async function unreadCountHandler(req: Request, res: Response) {
  res.status(200).json({ count: await inboxService.countUnread(req.user!.sub) });
}

export async function markReadHandler(req: Request, res: Response) {
  await inboxService.markRead(req.user!.sub, req.params.id);
  res.status(204).end();
}

export async function markAllReadHandler(req: Request, res: Response) {
  res.status(200).json(await inboxService.markAllRead(req.user!.sub));
}
