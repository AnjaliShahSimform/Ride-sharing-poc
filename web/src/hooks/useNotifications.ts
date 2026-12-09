import { useCallback } from "react";
import { keepPreviousData, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { apiFetch } from "../lib/api";
import {
  NOTIFICATION_LIST_KEY,
  NOTIFICATIONS_KEY,
  UNREAD_COUNT_KEY,
  UNREAD_COUNT_PATH,
  type NotificationItem,
  type Paged,
  type UnreadCount,
} from "../lib/notifications";

export function useUnreadCount(): UseQueryResult<UnreadCount> {
  return useQuery<UnreadCount>({
    queryKey: UNREAD_COUNT_KEY,
    queryFn: () => apiFetch(UNREAD_COUNT_PATH),
  });
}

export function useNotificationList(page: number, pageSize: number): UseQueryResult<Paged<NotificationItem>> {
  return useQuery<Paged<NotificationItem>>({
    queryKey: [...NOTIFICATION_LIST_KEY, page, pageSize],
    queryFn: () => apiFetch(`/api/notifications?page=${page}&pageSize=${pageSize}`),
    placeholderData: keepPreviousData,
  });
}

export function useMarkRead(): (id: string) => Promise<void> {
  const queryClient = useQueryClient();
  return useCallback(
    async (id: string) => {
      await apiFetch(`/api/notifications/${encodeURIComponent(id)}/read`, { method: "POST" });
      await queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_KEY });
    },
    [queryClient],
  );
}

export function useMarkAllRead(): () => Promise<void> {
  const queryClient = useQueryClient();
  return useCallback(async () => {
    await apiFetch("/api/notifications/read-all", { method: "POST" });
    await queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_KEY });
  }, [queryClient]);
}
