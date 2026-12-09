import { relativeTime } from "../lib/relativeTime";
import type { NotificationItem } from "../lib/notifications";

// One notification, as a real button so it is keyboard- and screen-reader
// operable. Shared by the bell's panel and the /notifications page.
export function NotificationRow({
  item,
  onSelect,
}: {
  item: NotificationItem;
  onSelect: (item: NotificationItem) => void;
}) {
  const unread = item.readAt === null;
  return (
    <li>
      <button
        type="button"
        onClick={() => onSelect(item)}
        className={`flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-gray-50 ${unread ? "bg-blue-50" : ""}`}
      >
        <span
          aria-hidden="true"
          className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${unread ? "bg-blue-600" : "bg-transparent"}`}
        />
        <span className="min-w-0 flex-1">
          {unread && <span className="sr-only">Unread</span>}
          <span className={`block text-sm text-gray-900 ${unread ? "font-semibold" : "font-medium"}`}>{item.title}</span>
          <span className="mt-0.5 block text-sm text-gray-600">{item.body}</span>
          <time dateTime={item.createdAt} className="mt-1 block text-xs text-gray-500">
            {relativeTime(item.createdAt)}
          </time>
        </span>
      </button>
    </li>
  );
}
