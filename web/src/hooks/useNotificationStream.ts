import { useEffect } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch, apiUrl } from "../lib/api";
import {
  NOTIFICATION_LIST_KEY,
  NOTIFICATION_STREAM_PATH,
  NOTIFICATIONS_KEY,
  queryKeysToRefresh,
  UNREAD_COUNT_KEY,
  UNREAD_COUNT_PATH,
  type NotificationType,
  type UnreadCount,
} from "../lib/notifications";

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
// Consecutive failed attempts (stream never reached "open", or the refresh call
// failed with something other than a 401) before we stop and wait for the user
// to come back to the tab (spec §5.6).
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
//   connecting|open --error--> refreshing (apiFetch) --> backoff --> connecting
//   refresh fails: 401 --> stopped (refresh failed = logged out, for good);
//                  anything else --> counts as a failed attempt --> backoff --> connecting
//   5 failed attempts in a row --> waiting
//   open --evicted--> waiting
//   tab hidden --> waiting (stream closed, no timers, pending refresh ignored)
//   waiting --tab visible / focus--> connecting
//
// An attempt fails when its stream never reached "open" or its refresh call failed;
// it is counted once even if both happen.
function startStream(queryClient: QueryClient): () => void {
  type State = "connecting" | "open" | "refreshing" | "backoff" | "waiting" | "stopped";
  let state: State = "connecting";
  let disposed = false;
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failedOpens = 0;
  let backoffMs = INITIAL_BACKOFF_MS;
  // Bumped by every open() and pause(): a refresh that resolves after either is stale.
  let epoch = 0;

  const catchUp = () => void queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_KEY });

  function closeSource() {
    source?.close();
    source = null;
  }

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function onNotification(event: MessageEvent) {
    // Can be one too high until the next open/focus refetch (e.g. the item was
    // already read in another tab); the catch-up corrects it.
    const cached = queryClient.getQueryData<UnreadCount>(UNREAD_COUNT_KEY);
    if (isCount(cached)) {
      queryClient.setQueryData<UnreadCount>(UNREAD_COUNT_KEY, { count: cached.count + 1 });
    } else {
      void queryClient.invalidateQueries({ queryKey: UNREAD_COUNT_KEY });
    }
    void queryClient.invalidateQueries({ queryKey: NOTIFICATION_LIST_KEY });
    // Refresh the page the notification is about (e.g. My rides for a new booking).
    let type: unknown;
    try {
      type = (JSON.parse(String(event.data)) as { type?: unknown } | null)?.type;
    } catch {
      return;
    }
    if (typeof type !== "string") return;
    for (const queryKey of queryKeysToRefresh(type as NotificationType)) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }

  function open() {
    if (disposed) return;
    epoch += 1;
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

    es.addEventListener("notification", (event) => {
      if (!current()) return;
      onNotification(event as MessageEvent);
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
      void reconnect(!reachedOpen);
    });
  }

  async function reconnect(alreadyCounted: boolean) {
    state = "refreshing";
    const myEpoch = epoch;
    const stale = () => disposed || epoch !== myEpoch;
    try {
      // Goes through apiFetch's shared single-flight refresh on a 401.
      const result = await apiFetch<unknown>(UNREAD_COUNT_PATH);
      if (stale()) return;
      if (isCount(result)) queryClient.setQueryData<UnreadCount>(UNREAD_COUNT_KEY, result);
    } catch (err) {
      if (stale()) return;
      if (err instanceof ApiError && err.status === 401) {
        state = "stopped";
        return;
      }
      // Network blip, 5xx...: a failed attempt, not a reason to give up on a focused tab.
      if (!alreadyCounted) failedOpens += 1;
      if (failedOpens >= MAX_FAILED_OPENS) {
        state = "waiting";
        return;
      }
    }
    state = "backoff";
    const delay = backoffMs;
    backoffMs = nextBackoffMs(backoffMs);
    timer = setTimeout(() => {
      timer = null;
      open();
    }, delay);
  }

  // Hidden tab: close the stream so a forgotten tab doesn't keep the server awake.
  function pause() {
    if (state === "stopped") return;
    epoch += 1;
    clearTimer();
    closeSource();
    state = "waiting";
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
    if (disposed) return;
    if (document.visibilityState === "hidden") pause();
    else if (document.visibilityState === "visible") onReturn();
  }

  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("focus", onReturn);
  open();

  return () => {
    disposed = true;
    clearTimer();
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
