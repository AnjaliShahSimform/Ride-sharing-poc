// In-app notification types and query keys. Duplicated on purpose from the
// backend's src/modules/inbox/ (this package shares no imports with src/).
export type { Paged } from "../hooks/useListParams";

export type NotificationType =
  | "BOOKING_CONFIRMED"
  | "BOOKING_RECEIVED"
  | "BOOKING_CANCELLED"
  | "RIDE_CANCELLED"
  | "RIDE_COMPLETED"
  | "VEHICLE_REVIEWED";

export interface NotificationItem {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  link: string;
  createdAt: string; // ISO
  readAt: string | null;
}

export interface UnreadCount {
  count: number;
}

// Every notification query lives under this prefix, so invalidating it
// refreshes both the unread count and every list page.
export const NOTIFICATIONS_KEY = ["notifications"] as const;
export const UNREAD_COUNT_KEY = ["notifications", "unread"] as const;
export const NOTIFICATION_LIST_KEY = ["notifications", "list"] as const;

export const UNREAD_COUNT_PATH = "/api/notifications/unread-count";
export const NOTIFICATION_STREAM_PATH = "/api/notifications/stream";
