import { useState } from "react";
import { ListError, ListLoading } from "../components/admin/ListMessages";
import { Pagination } from "../components/admin/Pagination";
import { NotificationRow } from "../components/NotificationRow";
import { useClampPage, useListParams } from "../hooks/useListParams";
import { useMarkAllRead, useNotificationList, useUnreadCount } from "../hooks/useNotifications";
import { useOpenNotification } from "../hooks/useOpenNotification";

export function NotificationsPage() {
  const list = useListParams([] as const);
  const { data, isLoading, isError, error } = useNotificationList(list.page, list.pageSize);
  useClampPage(data, list.page, list.pageSize, list.setPage);
  // Like the bell: unread notifications may be on other pages than this one.
  const unread = useUnreadCount().data?.count ?? 0;
  const markAllRead = useMarkAllRead();
  const openNotification = useOpenNotification();
  const [actionError, setActionError] = useState(false);

  async function handleMarkAll() {
    setActionError(false);
    try {
      await markAllRead();
    } catch {
      setActionError(true);
    }
  }

  return (
    <div>
      <div className="mb-6 flex items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold text-gray-900">Notifications</h1>
        {unread > 0 && (
          <button
            type="button"
            onClick={handleMarkAll}
            className="rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-100"
          >
            Mark all read
          </button>
        )}
      </div>
      {actionError && (
        <p role="alert" className="mb-4 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
          Couldn't mark notifications as read.
        </p>
      )}
      {isLoading && <ListLoading />}
      {isError && <ListError what="notifications" error={error} />}
      {data && data.total === 0 && <p className="text-sm text-gray-500">No notifications yet</p>}
      {data && data.items.length > 0 && (
        <ul className="divide-y divide-gray-100 overflow-hidden rounded-xl bg-white shadow-sm">
          {data.items.map((item) => (
            <NotificationRow key={item.id} item={item} onSelect={openNotification} />
          ))}
        </ul>
      )}
      {data && (
        <Pagination
          page={list.page}
          pageSize={list.pageSize}
          total={data.total}
          noun="notifications"
          onPage={list.setPage}
          onPageSize={list.setPageSize}
        />
      )}
    </div>
  );
}
