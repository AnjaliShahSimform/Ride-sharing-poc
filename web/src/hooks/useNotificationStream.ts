import { useEffect } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch, apiUrl } from "../lib/api";
import {
  NOTIFICATION_LIST_KEY,
  NOTIFICATION_STREAM_PATH,
  NOTIFICATIONS_KEY,
  UNREAD_COUNT_KEY,
  UNREAD_COUNT_PATH,
  type UnreadCount,
} from "../lib/notifications";

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
// Consecutive attempts that never reached "open" before we stop and wait for
// the user to come back to the tab (spec §5.6).
const MAX_FAILED_OPENS = 5;

export function nextBackoffMs(current: number): number {
  return Math.min(current * 2, MAX_BACKOFF_MS);
}

function isCount(value: unknown): value is UnreadCount {
  return (
    typeof value === "object" &&
    value !== null &&
    Number.isFinite((value as UnreadCount).count) &&
    (value as UnreadCount).count >= 0
  );
}

// The reconnect state machine for one stream. One instance per effect run, so
// a StrictMode re-run or an `enabled` flip gets a fresh one and the old one is
// disposed: every async continuation checks `disposed` before acting.
//
//   connecting --open--> open
//   connecting|open --error--> (refresh via apiFetch) --> backoff --> connecting
//                    \-- 5th failed open in a row --> waiting
//   open --evicted--> waiting
//   refresh throws: 401 --> stopped (logged out); anything else --> waiting
//   waiting --tab visible / focus--> connecting
function startStream(queryClient: QueryClient): () => void {
  type State = "connecting" | "open" | "refreshing" | "backoff" | "waiting" | "stopped";
  let state: State = "connecting";
  let disposed = false;
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failedOpens = 0;
  let backoffMs = INITIAL_BACKOFF_MS;

  const catchUp = () => void queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_KEY });

  function closeSource() {
    source?.close();
    source = null;
  }

  function open() {
    if (disposed) return;
    state = "connecting";
    let reachedOpen = false;
    const es = new EventSource(apiUrl(NOTIFICATION_STREAM_PATH), { withCredentials: true });
    source = es;
    const current = () => !disposed && source === es;

    es.addEventListener("open", () => {
      if (!current()) return;
      reachedOpen = true;
      state = "open";
      failedOpens = 0;
      backoffMs = INITIAL_BACKOFF_MS;
      catchUp();
    });

    es.addEventListener("notification", () => {
      if (!current()) return;
      const cached = queryClient.getQueryData<UnreadCount>(UNREAD_COUNT_KEY);
      if (isCount(cached)) {
        queryClient.setQueryData<UnreadCount>(UNREAD_COUNT_KEY, { count: cached.count + 1 });
      } else {
        void queryClient.invalidateQueries({ queryKey: UNREAD_COUNT_KEY });
      }
      void queryClient.invalidateQueries({ queryKey: NOTIFICATION_LIST_KEY });
    });

    es.addEventListener("evicted", () => {
      if (!current()) return;
      closeSource();
      state = "waiting";
    });

    es.addEventListener("error", () => {
      if (!current()) return;
      // Close it ourselves: the browser's own retry can't refresh the cookie.
      closeSource();
      if (!reachedOpen) failedOpens += 1;
      if (failedOpens >= MAX_FAILED_OPENS) {
        state = "waiting";
        return;
      }
      void reconnect();
    });
  }

  async function reconnect() {
    state = "refreshing";
    try {
      // Goes through apiFetch's shared single-flight refresh on a 401.
      const result = await apiFetch<unknown>(UNREAD_COUNT_PATH);
      if (disposed) return;
      if (isCount(result)) queryClient.setQueryData<UnreadCount>(UNREAD_COUNT_KEY, result);
    } catch (err) {
      if (disposed) return;
      state = err instanceof ApiError && err.status === 401 ? "stopped" : "waiting";
      return;
    }
    state = "backoff";
    const delay = backoffMs;
    backoffMs = nextBackoffMs(backoffMs);
    timer = setTimeout(() => {
      timer = null;
      open();
    }, delay);
  }

  function onReturn() {
    if (disposed) return;
    catchUp();
    if (state === "waiting") {
      failedOpens = 0;
      backoffMs = INITIAL_BACKOFF_MS;
      open();
    }
  }

  function onVisibilityChange() {
    if (document.visibilityState === "visible") onReturn();
  }

  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("focus", onReturn);
  open();

  return () => {
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    closeSource();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("focus", onReturn);
  };
}

// Keeps the unread count and notification lists live while `enabled`.
// A no-op where EventSource doesn't exist (jsdom, very old browsers).
export function useNotificationStream(enabled: boolean): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") return;
    return startStream(queryClient);
  }, [enabled, queryClient]);
}
