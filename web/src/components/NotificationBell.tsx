import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useMarkAllRead, useNotificationList, useUnreadCount } from "../hooks/useNotifications";
import { useNotificationStream } from "../hooks/useNotificationStream";
import { useOpenNotification } from "../hooks/useOpenNotification";
import { NOTIFICATIONS_KEY, type NotificationItem } from "../lib/notifications";
import { NotificationRow } from "./NotificationRow";

const PANEL_SIZE = 10;

function Panel({ unreadCount, onClose }: { unreadCount: number; onClose: (returnFocus: boolean) => void }) {
  const { data, isLoading, isError } = useNotificationList(1, PANEL_SIZE);
  const markAllRead = useMarkAllRead();
  const openNotification = useOpenNotification();
  const [actionError, setActionError] = useState(false);

  async function handleSelect(item: NotificationItem) {
    await openNotification(item);
    // We are on the linked page now: leave focus where the navigation put it.
    onClose(false);
  }

  async function handleMarkAll() {
    setActionError(false);
    try {
      await markAllRead();
    } catch {
      setActionError(true);
    }
  }

  return (
    <div
      role="dialog"
      aria-label="Notifications"
      className="absolute right-0 z-20 mt-2 w-96 max-w-[calc(100vw-2rem)] rounded-xl border border-gray-200 bg-white shadow-lg"
    >
      <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3">
        <h2 className="text-sm font-semibold text-gray-900">Notifications</h2>
        {unreadCount > 0 && (
          <button type="button" onClick={handleMarkAll} className="text-sm font-medium text-blue-600 hover:text-blue-700">
            Mark all read
          </button>
        )}
      </div>
      {actionError && (
        <p role="alert" className="bg-red-50 px-4 py-2 text-sm text-red-700">
          Couldn't mark notifications as read.
        </p>
      )}
      {isLoading ? (
        <p className="px-4 py-6 text-center text-sm text-gray-500">Loading...</p>
      ) : isError ? (
        <p role="alert" className="px-4 py-6 text-center text-sm text-red-700">
          Couldn't load notifications.
        </p>
      ) : data && data.items.length === 0 ? (
        <p className="px-4 py-6 text-center text-sm text-gray-500">No notifications yet</p>
      ) : (
        <ul className="max-h-96 divide-y divide-gray-100 overflow-y-auto">
          {data?.items.map((item) => (
            <NotificationRow key={item.id} item={item} onSelect={handleSelect} />
          ))}
        </ul>
      )}
      <div className="border-t border-gray-200 px-4 py-2 text-right">
        <Link to="/notifications" onClick={() => onClose(false)} className="text-sm font-medium text-blue-600 hover:text-blue-700">
          See all
        </Link>
      </div>
    </div>
  );
}

// Render only for a logged-in user: it opens the live stream, and that hook
// stays stopped after a 401 until it is remounted.
export function NotificationBell() {
  useNotificationStream(true);
  const queryClient = useQueryClient();
  const { data } = useUnreadCount();
  const count = data?.count ?? 0;
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  }

  function toggle() {
    if (open) return close(false);
    // Catch-up: a live event missed while the tab slept must not leave stale content.
    void queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_KEY });
    setOpen(true);
  }

  // Listeners exist only while the panel is open and are removed on close/unmount.
  useEffect(() => {
    if (!open) return;
    function onMouseDown(e: MouseEvent) {
      if (!containerRef.current?.contains(e.target as Node)) setOpen(false);
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    }
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const label = count === 0 ? "Notifications" : `${count} unread notification${count === 1 ? "" : "s"}`;

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={toggle}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="relative rounded-full border border-gray-200 p-2 text-gray-600 hover:bg-gray-50 hover:text-blue-600"
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.7 21a2 2 0 0 1-3.4 0" />
        </svg>
        {count > 0 && (
          <span
            data-testid="unread-badge"
            aria-hidden="true"
            className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 px-1 text-[10px] font-semibold leading-none text-white"
          >
            {count > 9 ? "9+" : count}
          </span>
        )}
      </button>
      {open && <Panel unreadCount={count} onClose={close} />}
    </div>
  );
}
