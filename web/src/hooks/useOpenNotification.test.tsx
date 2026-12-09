import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import type { NotificationItem } from "../lib/notifications";
import { useOpenNotification } from "./useOpenNotification";

function item(over: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id: "n-1",
    type: "BOOKING_RECEIVED",
    title: "New booking",
    body: "Rina booked 1 seat",
    link: "/rides/mine",
    createdAt: "2026-12-09T10:00:00.000Z",
    readAt: null,
    ...over,
  };
}

function setup() {
  const spy = vi.spyOn(api, "apiFetch").mockResolvedValue(null as never);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/start"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  );
  const hook = renderHook(() => ({ open: useOpenNotification(), where: useLocation().pathname }), { wrapper });
  return { spy, queryClient, ...hook };
}

afterEach(() => vi.restoreAllMocks());

describe("useOpenNotification", () => {
  it("marks an unread item read and navigates to its internal link", async () => {
    const { spy, result } = setup();

    await act(() => result.current.open(item({ id: "n-5" })));

    expect(spy).toHaveBeenCalledWith("/api/notifications/n-5/read", { method: "POST" });
    expect(result.current.where).toBe("/rides/mine");
  });

  it("invalidates the linked page's queries before navigating (an event missed while offline)", async () => {
    const { queryClient, result } = setup();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    await act(() => result.current.open(item({ type: "BOOKING_RECEIVED", readAt: "2026-12-09T11:00:00.000Z" })));

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["rides"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["bookings"] });
    expect(result.current.where).toBe("/rides/mine");
  });

  it.each(["https://evil.example/x", "//evil.example/x", "javascript:alert(1)", "rides/mine", ""])(
    "does not navigate to a non-internal link (%s), but still marks it read",
    async (link) => {
      const { spy, result } = setup();

      await act(() => result.current.open(item({ id: "n-6", link })));

      expect(spy).toHaveBeenCalledWith("/api/notifications/n-6/read", { method: "POST" });
      expect(result.current.where).toBe("/start");
    },
  );
});
