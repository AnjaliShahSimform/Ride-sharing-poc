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

// Query-key prefixes of the pages a notification of this type links to, so a live
// event (or a click) refreshes that page's data, not just the badge. ["rides"] covers
// My rides and a ride's rider list; ["bookings"] covers My bookings; ["vehicles"] covers
// My vehicles. Never the current user, and search results stay as they are.
const REFRESH_ON: Record<NotificationType, readonly (readonly string[])[]> = {
  BOOKING_RECEIVED: [["rides"], ["bookings"]],
  BOOKING_CANCELLED: [["rides"], ["bookings"]],
  RIDE_CANCELLED: [["rides"], ["bookings"]],
  RIDE_COMPLETED: [["rides"], ["bookings"]],
  BOOKING_CONFIRMED: [["bookings"], ["rides"]],
  VEHICLE_REVIEWED: [["vehicles"]],
};

export function queryKeysToRefresh(type: NotificationType): string[][] {
  return (REFRESH_ON[type] ?? []).map((key) => [...key]);
}

// A notification's link is server-written, but navigate only to an in-app path.
export function isInternalLink(link: string): boolean {
  return link.startsWith("/") && !link.startsWith("//");
}
