import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import type { NotificationItem } from "../lib/notifications";
import { useMarkRead } from "./useNotifications";

// What clicking a notification does, in the bell and on the full page: mark it
// read (if it isn't yet), then go to its link. A failed mark-read must not trap
// the user, so it only costs them the read flag.
export function useOpenNotification(): (item: NotificationItem) => Promise<void> {
  const markRead = useMarkRead();
  const navigate = useNavigate();
  return useCallback(
    async (item: NotificationItem) => {
      if (item.readAt === null) {
        try {
          await markRead(item.id);
        } catch {
          // still navigate; the count corrects itself on the next refetch
        }
      }
      navigate(item.link);
    },
    [markRead, navigate],
  );
}
