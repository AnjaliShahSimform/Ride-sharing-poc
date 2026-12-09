export type NotificationType =
  | "BOOKING_CONFIRMED"
  | "BOOKING_RECEIVED"
  | "BOOKING_CANCELLED"
  | "RIDE_CANCELLED"
  | "RIDE_COMPLETED"
  | "VEHICLE_REVIEWED";

// What a caller hands to addNotification; the recipient is a separate argument.
export interface NewNotification {
  type: NotificationType;
  title: string;
  body: string;
  link: string;
}

// The wire shape of one inbox row (never carries userId).
export interface NotificationItem {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  link: string;
  createdAt: string; // ISO
  readAt: string | null; // ISO
}
