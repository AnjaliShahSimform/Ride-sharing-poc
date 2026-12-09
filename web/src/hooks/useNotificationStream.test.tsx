import { StrictMode, type ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { nextBackoffMs, useNotificationStream } from "./useNotificationStream";

type Listener = (event: MessageEvent) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  withCredentials: boolean;
  closed = false;
  private listeners = new Map<string, Set<Listener>>();

  constructor(url: string, init?: { withCredentials?: boolean }) {
    this.url = url;
    this.withCredentials = init?.withCredentials ?? false;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: Listener) {
    this.listeners.get(type)?.delete(fn);
  }

  close() {
    this.closed = true;
  }

  emit(type: string, data = "") {
    for (const fn of this.listeners.get(type) ?? []) fn(new MessageEvent(type, { data }));
  }

  open() {
    this.emit("open");
  }

  fail() {
    this.emit("error");
  }
}

const instances = () => FakeEventSource.instances;
const latest = () => instances()[instances().length - 1];
const openInstances = () => instances().filter((es) => !es.closed);

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

function setup(enabled = true, strict = false) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) => {
    const tree = <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    return strict ? <StrictMode>{tree}</StrictMode> : tree;
  };
  const hook = renderHook(({ on }) => useNotificationStream(on), { wrapper, initialProps: { on: enabled } });
  return { queryClient, ...hook };
}

// Runs pending microtasks (the awaited refresh call) and then advances the clock.
async function advance(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

async function act0(fn: () => void) {
  await act(async () => {
    fn();
    await vi.advanceTimersByTimeAsync(0);
  });
}

let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  fetchSpy = vi.spyOn(api, "apiFetch").mockResolvedValue({ count: 0 });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Reflect.deleteProperty(document, "visibilityState");
});

describe("useNotificationStream", () => {
  it("opens one credentialed EventSource on the stream URL", () => {
    setup();

    expect(instances()).toHaveLength(1);
    expect(latest().url).toBe(api.apiUrl("/api/notifications/stream"));
    expect(latest().url.endsWith("/api/notifications/stream")).toBe(true);
    expect(latest().withCredentials).toBe(true);
  });

  it("a notification event bumps the cached unread count and invalidates the list", async () => {
    const { queryClient } = setup();
    queryClient.setQueryData(["notifications", "unread"], { count: 2 });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    await act0(() => latest().emit("notification", JSON.stringify({ id: "n-1" })));

    expect(queryClient.getQueryData(["notifications", "unread"])).toEqual({ count: 3 });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["notifications", "list"] });
  });

  it("a notification event invalidates the queries of the page it links to", async () => {
    const { queryClient } = setup();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    await act0(() => latest().emit("notification", JSON.stringify({ id: "n-1", type: "BOOKING_RECEIVED" })));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["rides"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["bookings"] });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["vehicles"] });

    invalidate.mockClear();
    await act0(() => latest().emit("notification", JSON.stringify({ id: "n-2", type: "VEHICLE_REVIEWED" })));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["vehicles"] });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["rides"] });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["currentUser"] });
  });

  it("a notification event with unparseable data still updates the badge and list", async () => {
    const { queryClient } = setup();
    queryClient.setQueryData(["notifications", "unread"], { count: 1 });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    await act0(() => latest().emit("notification", "not json"));

    expect(queryClient.getQueryData(["notifications", "unread"])).toEqual({ count: 2 });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["notifications", "list"] });
  });

  it("a notification with no cached count refetches it instead of writing NaN", async () => {
    const { queryClient } = setup();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    await act0(() => latest().emit("notification", "{}"));

    expect(queryClient.getQueryData(["notifications", "unread"])).toBeUndefined();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["notifications", "unread"] });
  });

  it("an open event refetches the unread count (catch-up)", async () => {
    const { queryClient } = setup();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    await act0(() => latest().open());

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["notifications"] });
  });

  it("an error calls the unread-count fetch before reopening, after a 1s backoff", async () => {
    const { queryClient } = setup();
    fetchSpy.mockResolvedValue({ count: 7 });
    const first = latest();

    await act0(() => first.fail());

    expect(first.closed).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith("/api/notifications/unread-count");
    expect(queryClient.getQueryData(["notifications", "unread"])).toEqual({ count: 7 });
    expect(instances()).toHaveLength(1);

    await advance(999);
    expect(instances()).toHaveLength(1);
    await advance(1);
    expect(instances()).toHaveLength(2);
    expect(openInstances()).toHaveLength(1);
  });

  it("the backoff doubles up to 30s and resets after an open", async () => {
    setup();

    await act0(() => latest().fail());
    await advance(1000);
    expect(instances()).toHaveLength(2);

    await act0(() => latest().fail());
    await advance(1999);
    expect(instances()).toHaveLength(2);
    await advance(1);
    expect(instances()).toHaveLength(3);

    await act0(() => latest().fail());
    await advance(3999);
    expect(instances()).toHaveLength(3);
    await advance(1);
    expect(instances()).toHaveLength(4);

    // A successful open resets the backoff to 1s.
    await act0(() => latest().open());
    await act0(() => latest().fail());
    await advance(1000);
    expect(instances()).toHaveLength(5);

    // The doubling is capped at 30s.
    expect(nextBackoffMs(1000)).toBe(2000);
    expect(nextBackoffMs(16000)).toBe(30000);
    expect(nextBackoffMs(30000)).toBe(30000);
  });

  it("an evicted event closes the source and does not reconnect", async () => {
    setup();
    await act0(() => latest().open());

    await act0(() => latest().emit("evicted", "{}"));
    await advance(120_000);

    expect(instances()).toHaveLength(1);
    expect(latest().closed).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("it reconnects when the tab becomes visible", async () => {
    const { queryClient } = setup();
    await act0(() => latest().open());
    await act0(() => latest().emit("evicted", "{}"));
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    await act0(() => setVisibility("hidden"));
    expect(instances()).toHaveLength(1);

    await act0(() => setVisibility("visible"));
    expect(instances()).toHaveLength(2);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["notifications"] });

    // focus right after visibility must not open a second stream
    await act0(() => window.dispatchEvent(new Event("focus")));
    expect(instances()).toHaveLength(2);
    expect(openInstances()).toHaveLength(1);
  });

  it("it reconnects on window focus after an eviction", async () => {
    setup();
    await act0(() => latest().emit("evicted", "{}"));

    await act0(() => window.dispatchEvent(new Event("focus")));

    expect(instances()).toHaveLength(2);
    expect(openInstances()).toHaveLength(1);
  });

  it("focus while the stream is healthy only refetches, it does not reopen", async () => {
    const { queryClient } = setup();
    await act0(() => latest().open());
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    await act0(() => window.dispatchEvent(new Event("focus")));

    expect(instances()).toHaveLength(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["notifications"] });
  });

  it("five failed opens in a row stop the retries until the tab is visible again", async () => {
    setup();

    for (const wait of [1000, 2000, 4000, 8000]) {
      await act0(() => latest().fail());
      await advance(wait);
    }
    expect(instances()).toHaveLength(5);
    expect(fetchSpy).toHaveBeenCalledTimes(4);

    await act0(() => latest().fail());
    await advance(120_000);
    expect(instances()).toHaveLength(5);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(openInstances()).toHaveLength(0);

    await act0(() => setVisibility("visible"));
    expect(instances()).toHaveLength(6);

    // the counter was reset: a new failure retries after 1s again
    await act0(() => latest().fail());
    await advance(1000);
    expect(instances()).toHaveLength(7);
  });

  it("if the refresh call throws, no new EventSource is created", async () => {
    fetchSpy.mockRejectedValue(new api.ApiError(401, "Unauthorized"));
    setup();

    await act0(() => latest().fail());
    await advance(120_000);

    expect(instances()).toHaveLength(1);
    expect(openInstances()).toHaveLength(0);
  });

  it("a network error on the refresh call retries with backoff and recovers (focused tab keeps live updates)", async () => {
    fetchSpy.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue({ count: 4 });
    const { queryClient } = setup();
    await act0(() => latest().open());

    await act0(() => latest().fail());
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await advance(999);
    expect(instances()).toHaveLength(1);
    await advance(1);
    expect(instances()).toHaveLength(2);

    // the server is reachable again but the new stream drops once more
    await act0(() => latest().fail());
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData(["notifications", "unread"])).toEqual({ count: 4 });
    await advance(1999);
    expect(instances()).toHaveLength(2);
    await advance(1);
    expect(instances()).toHaveLength(3);
    await act0(() => latest().open());
    expect(openInstances()).toHaveLength(1);
  });

  it("five non-401 refresh failures in a row wait for focus, which reopens the stream", async () => {
    fetchSpy.mockRejectedValue(new api.ApiError(503, "Service Unavailable"));
    setup();
    await act0(() => latest().open());

    for (const wait of [1000, 2000, 4000, 8000]) {
      await act0(() => latest().fail());
      await advance(wait);
    }
    expect(instances()).toHaveLength(5);

    await act0(() => latest().fail());
    await advance(120_000);
    expect(instances()).toHaveLength(5);
    expect(openInstances()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    await act0(() => window.dispatchEvent(new Event("focus")));
    expect(instances()).toHaveLength(6);
    expect(openInstances()).toHaveLength(1);
  });

  it("a 401 from the refresh call stops for good: focus and visibility do not reopen", async () => {
    fetchSpy.mockRejectedValue(new api.ApiError(401, "Unauthorized"));
    setup();
    await act0(() => latest().open());

    await act0(() => latest().fail());
    await advance(120_000);
    await act0(() => window.dispatchEvent(new Event("focus")));
    await act0(() => setVisibility("visible"));

    expect(instances()).toHaveLength(1);
    expect(openInstances()).toHaveLength(0);
  });

  it("a hidden tab closes the stream with nothing pending, and becoming visible reopens one stream", async () => {
    const { queryClient } = setup();
    await act0(() => latest().open());

    await act0(() => setVisibility("hidden"));
    expect(latest().closed).toBe(true);
    expect(openInstances()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    await advance(120_000);
    expect(instances()).toHaveLength(1);

    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await act0(() => setVisibility("visible"));
    await act0(() => window.dispatchEvent(new Event("focus")));
    expect(instances()).toHaveLength(2);
    expect(openInstances()).toHaveLength(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["notifications"] });
  });

  it("hiding the tab cancels a pending reconnect and an in-flight refresh", async () => {
    let resolveFetch: (v: unknown) => void = () => {};
    fetchSpy.mockReturnValueOnce(new Promise((resolve) => (resolveFetch = resolve)));
    setup();

    // in-flight refresh, then hidden: the refresh result must not schedule a reopen
    await act0(() => latest().fail());
    await act0(() => setVisibility("hidden"));
    await act0(() => resolveFetch({ count: 1 }));
    await advance(120_000);
    expect(instances()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    // visible again: one fresh stream; a failure schedules a reconnect; hiding cancels it
    await act0(() => setVisibility("visible"));
    expect(instances()).toHaveLength(2);
    await act0(() => latest().fail());
    expect(vi.getTimerCount()).toBe(1);
    await act0(() => setVisibility("hidden"));
    expect(vi.getTimerCount()).toBe(0);
    await advance(120_000);
    expect(instances()).toHaveLength(2);
    expect(openInstances()).toHaveLength(0);
  });

  it("does nothing when EventSource is undefined or enabled is false", async () => {
    setup(false);
    expect(instances()).toHaveLength(0);

    vi.stubGlobal("EventSource", undefined);
    const { unmount } = setup(true);
    await advance(10_000);
    unmount();

    expect(instances()).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("disabling the hook closes the stream and a pending refresh never reopens it", async () => {
    let resolveFetch: (v: unknown) => void = () => {};
    fetchSpy.mockReturnValue(new Promise((resolve) => (resolveFetch = resolve)));
    const { rerender } = setup(true);

    await act0(() => latest().fail());
    rerender({ on: false });
    await act0(() => resolveFetch({ count: 1 }));
    await advance(120_000);

    expect(instances()).toHaveLength(1);
    expect(openInstances()).toHaveLength(0);
  });

  it("unmount closes the source and clears timers", async () => {
    const removeWindow = vi.spyOn(window, "removeEventListener");
    const removeDocument = vi.spyOn(document, "removeEventListener");
    const { unmount } = setup();

    await act0(() => latest().fail());
    expect(vi.getTimerCount()).toBe(1); // the pending 1s reconnect
    await advance(1000);
    expect(instances()).toHaveLength(2);
    await act0(() => latest().fail()); // a second reconnect is now pending

    unmount();

    expect(latest().closed).toBe(true);
    expect(openInstances()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(removeWindow).toHaveBeenCalledWith("focus", expect.any(Function));
    expect(removeDocument).toHaveBeenCalledWith("visibilitychange", expect.any(Function));

    await advance(120_000);
    await act0(() => window.dispatchEvent(new Event("focus")));
    expect(instances()).toHaveLength(2);
  });

  it("StrictMode's double effect leaves exactly one live stream", () => {
    setup(true, true);

    expect(openInstances()).toHaveLength(1);
  });
});
