import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { isInternalLink, queryKeysToRefresh, type NotificationItem } from "../lib/notifications";
import { useMarkRead } from "./useNotifications";

// What clicking a notification does, in the bell and on the full page: mark it
// read (if it isn't yet), refresh the data of the page it links to (the live
// event may have been missed while disconnected), then go to its link — only if
// that is an in-app path. A failed mark-read must not trap the user, so it only
// costs them the read flag.
export function useOpenNotification(): (item: NotificationItem) => Promise<void> {
  const markRead = useMarkRead();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  return useCallback(
    async (item: NotificationItem) => {
      if (item.readAt === null) {
        try {
          await markRead(item.id);
        } catch {
          // still navigate; the count corrects itself on the next refetch
        }
      }
      for (const queryKey of queryKeysToRefresh(item.type)) void queryClient.invalidateQueries({ queryKey });
      if (isInternalLink(item.link)) navigate(item.link);
    },
    [markRead, navigate, queryClient],
  );
}
