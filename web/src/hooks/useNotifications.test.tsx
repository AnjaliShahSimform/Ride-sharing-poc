import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { useMarkAllRead, useMarkRead, useNotificationList, useUnreadCount } from "./useNotifications";

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, wrapper };
}

describe("useNotifications", () => {
  it("useUnreadCount reads the unread-count endpoint under the unread key", async () => {
    const fetchSpy = vi.spyOn(api, "apiFetch").mockResolvedValue({ count: 4 });
    const { queryClient, wrapper } = setup();

    const { result } = renderHook(() => useUnreadCount(), { wrapper });

    await waitFor(() => expect(result.current.data).toEqual({ count: 4 }));
    expect(fetchSpy).toHaveBeenCalledWith("/api/notifications/unread-count");
    expect(queryClient.getQueryData(["notifications", "unread"])).toEqual({ count: 4 });
  });

  it("useNotificationList fetches one page under the list key", async () => {
    const page = { items: [], total: 0, page: 2, pageSize: 10 };
    const fetchSpy = vi.spyOn(api, "apiFetch").mockResolvedValue(page);
    const { queryClient, wrapper } = setup();

    const { result } = renderHook(() => useNotificationList(2, 10), { wrapper });

    await waitFor(() => expect(result.current.data).toEqual(page));
    expect(fetchSpy).toHaveBeenCalledWith("/api/notifications?page=2&pageSize=10");
    expect(queryClient.getQueryData(["notifications", "list", 2, 10])).toEqual(page);
  });

});

describe("useMarkRead", () => {
  it("posts to /api/notifications/:id/read and refreshes the queries", async () => {
    const fetchSpy = vi.spyOn(api, "apiFetch").mockResolvedValue(null);
    const { queryClient, wrapper } = setup();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    const { result } = renderHook(() => useMarkRead(), { wrapper });
    await act(() => result.current("n-1"));

    expect(fetchSpy).toHaveBeenCalledWith("/api/notifications/n-1/read", { method: "POST" });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["notifications"] });
  });

});

describe("useMarkAllRead", () => {
  it("posts to /api/notifications/read-all and refreshes the queries", async () => {
    const fetchSpy = vi.spyOn(api, "apiFetch").mockResolvedValue({ updated: 3 });
    const { queryClient, wrapper } = setup();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    const { result } = renderHook(() => useMarkAllRead(), { wrapper });
    await act(() => result.current());

    expect(fetchSpy).toHaveBeenCalledWith("/api/notifications/read-all", { method: "POST" });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["notifications"] });
  });
});
