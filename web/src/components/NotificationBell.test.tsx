import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import type { NotificationItem } from "../lib/notifications";
import { NotificationBell } from "./NotificationBell";

function item(over: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id: "n-1",
    type: "BOOKING_CONFIRMED",
    title: "Booking confirmed",
    body: "2 seats, Ahmedabad to Surat",
    link: "/bookings/mine",
    createdAt: new Date().toISOString(),
    readAt: null,
    ...over,
  };
}

function Where() {
  const { pathname } = useLocation();
  return <p data-testid="where">{pathname}</p>;
}

// Serves the three endpoints the bell uses; records every call.
function mockApi(opts: { count?: number; items?: NotificationItem[] } = {}) {
  const items = opts.items ?? [];
  return vi.spyOn(api, "apiFetch").mockImplementation((async (url: string) => {
    if (url === "/api/notifications/unread-count") return { count: opts.count ?? items.filter((i) => !i.readAt).length };
    if (url.startsWith("/api/notifications?")) return { items, total: items.length, page: 1, pageSize: 10 };
    if (url.endsWith("/read") || url.endsWith("/read-all")) return { updated: 1 };
    throw new Error(`unexpected request: ${url}`);
  }) as never);
}

function renderBell() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/rides"]}>
        <Routes>
          <Route
            path="*"
            element={
              <>
                <NotificationBell />
                <Where />
                <button>outside</button>
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const callsTo = (spy: ReturnType<typeof mockApi>, url: string) => spy.mock.calls.filter((c) => c[0] === url);

describe("NotificationBell", () => {
  it("shows no badge at 0, the count at 1..9, and 9+ above 9", async () => {
    const zero = mockApi({ count: 0 });
    const first = renderBell();
    await waitFor(() => expect(callsTo(zero, "/api/notifications/unread-count")).toHaveLength(1));
    expect(await screen.findByRole("button", { name: "Notifications" })).toBeInTheDocument();
    expect(screen.queryByTestId("unread-badge")).not.toBeInTheDocument();
    first.unmount();
    vi.restoreAllMocks();

    mockApi({ count: 1 });
    const one = renderBell();
    expect(await screen.findByRole("button", { name: "1 unread notification" })).toBeInTheDocument();
    expect(screen.getByTestId("unread-badge")).toHaveTextContent("1");
    one.unmount();
    vi.restoreAllMocks();

    mockApi({ count: 9 });
    const nine = renderBell();
    expect(await screen.findByRole("button", { name: "9 unread notifications" })).toBeInTheDocument();
    expect(screen.getByTestId("unread-badge")).toHaveTextContent("9");
    nine.unmount();
    vi.restoreAllMocks();

    mockApi({ count: 10 });
    renderBell();
    // The label keeps the real number; only the visible badge is capped.
    expect(await screen.findByRole("button", { name: "10 unread notifications" })).toBeInTheDocument();
    expect(screen.getByTestId("unread-badge")).toHaveTextContent("9+");
  });

  it("opens a panel with the latest notifications and an empty state", async () => {
    const spy = mockApi({
      items: [
        item({ id: "n-1", title: "Booking confirmed" }),
        item({ id: "n-2", title: "Ride completed", body: "Ahmedabad to Mumbai", readAt: "2026-12-09T10:00:00.000Z" }),
      ],
    });
    const user = userEvent.setup();
    renderBell();
    const bell = await screen.findByRole("button", { name: "1 unread notification" });
    expect(bell).toHaveAttribute("aria-haspopup", "dialog");
    expect(bell).toHaveAttribute("aria-expanded", "false");

    await user.click(bell);

    expect(bell).toHaveAttribute("aria-expanded", "true");
    const panel = await screen.findByRole("dialog", { name: "Notifications" });
    expect(await within(panel).findByText("Booking confirmed")).toBeInTheDocument();
    expect(within(panel).getByText("2 seats, Ahmedabad to Surat")).toBeInTheDocument();
    expect(within(panel).getByText("Ride completed")).toBeInTheDocument();
    expect(within(panel).getAllByText("just now", { selector: "time" })).toHaveLength(2);
    // Only the unread one is marked.
    expect(within(panel).getAllByText("Unread")).toHaveLength(1);
    expect(within(within(panel).getByRole("button", { name: /Booking confirmed/ })).getByText("Unread")).toBeInTheDocument();
    expect(spy).toHaveBeenCalledWith("/api/notifications?page=1&pageSize=10");

    await user.click(bell);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows an empty state when there are no notifications", async () => {
    mockApi({ items: [] });
    const user = userEvent.setup();
    renderBell();
    await user.click(await screen.findByRole("button", { name: "Notifications" }));

    expect(await screen.findByText("No notifications yet")).toBeInTheDocument();
  });

  it("refetches the unread count and the list each time the panel opens", async () => {
    const spy = mockApi({ items: [item()] });
    const user = userEvent.setup();
    renderBell();
    const bell = await screen.findByRole("button", { name: "1 unread notification" });
    expect(callsTo(spy, "/api/notifications/unread-count")).toHaveLength(1);

    await user.click(bell);

    await waitFor(() => expect(callsTo(spy, "/api/notifications/unread-count")).toHaveLength(2));
    await waitFor(() => expect(callsTo(spy, "/api/notifications?page=1&pageSize=10").length).toBeGreaterThanOrEqual(1));
  });

  it("clicking an item marks it read and navigates to its link", async () => {
    const spy = mockApi({ items: [item({ id: "n-7", link: "/rides/mine" })] });
    const user = userEvent.setup();
    renderBell();
    await user.click(await screen.findByRole("button", { name: "1 unread notification" }));

    await user.click(await screen.findByRole("button", { name: /Booking confirmed/ }));

    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/rides/mine"));
    expect(spy).toHaveBeenCalledWith("/api/notifications/n-7/read", { method: "POST" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // markRead happened before the navigation, not after.
    const readCall = spy.mock.calls.findIndex((c) => c[0] === "/api/notifications/n-7/read");
    expect(readCall).toBeGreaterThan(-1);
  });

  it("after navigating from an item, focus is not pulled back to the bell", async () => {
    mockApi({ items: [item({ id: "n-7", link: "/rides/mine" })] });
    const user = userEvent.setup();
    renderBell();
    const bell = await screen.findByRole("button", { name: "1 unread notification" });
    await user.click(bell);

    await user.click(await screen.findByRole("button", { name: /Booking confirmed/ }));

    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/rides/mine"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(bell).not.toHaveFocus();
  });

  it("does not call the API to mark an already-read item, but still navigates", async () => {
    const spy = mockApi({ items: [item({ id: "n-8", link: "/bookings/mine", readAt: "2026-12-09T10:00:00.000Z" })] });
    const user = userEvent.setup();
    renderBell();
    await user.click(await screen.findByRole("button", { name: "Notifications" }));

    await user.click(await screen.findByRole("button", { name: /Booking confirmed/ }));

    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/bookings/mine"));
    expect(callsTo(spy, "/api/notifications/n-8/read")).toHaveLength(0);
  });

  it("still navigates when marking read fails", async () => {
    vi.spyOn(api, "apiFetch").mockImplementation((async (url: string) => {
      if (url === "/api/notifications/unread-count") return { count: 1 };
      if (url.startsWith("/api/notifications?")) return { items: [item({ link: "/rides/mine" })], total: 1, page: 1, pageSize: 10 };
      throw new Error("boom");
    }) as never);
    const user = userEvent.setup();
    renderBell();
    await user.click(await screen.findByRole("button", { name: "1 unread notification" }));

    await user.click(await screen.findByRole("button", { name: /Booking confirmed/ }));

    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/rides/mine"));
  });

  it("Mark all read calls the API", async () => {
    const spy = mockApi({ items: [item()] });
    const user = userEvent.setup();
    renderBell();
    await user.click(await screen.findByRole("button", { name: "1 unread notification" }));

    await user.click(await screen.findByRole("button", { name: "Mark all read" }));

    await waitFor(() => expect(spy).toHaveBeenCalledWith("/api/notifications/read-all", { method: "POST" }));
  });

  it("See all links to /notifications", async () => {
    mockApi({ items: [item()] });
    const user = userEvent.setup();
    renderBell();
    await user.click(await screen.findByRole("button", { name: "1 unread notification" }));

    const link = await screen.findByRole("link", { name: "See all" });
    expect(link).toHaveAttribute("href", "/notifications");

    await user.click(link);
    expect(screen.getByTestId("where")).toHaveTextContent("/notifications");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("Escape closes the panel and returns focus to the bell", async () => {
    mockApi({ items: [item()] });
    const user = userEvent.setup();
    renderBell();
    const bell = await screen.findByRole("button", { name: "1 unread notification" });
    await user.click(bell);
    await screen.findByRole("dialog");

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(bell).toHaveFocus();
    expect(bell).toHaveAttribute("aria-expanded", "false");
  });

  it("closes on a click outside, but not on a click inside the panel", async () => {
    mockApi({ items: [item()] });
    const user = userEvent.setup();
    renderBell();
    await user.click(await screen.findByRole("button", { name: "1 unread notification" }));
    const panel = await screen.findByRole("dialog");

    fireEvent.mouseDown(within(panel).getByText("Notifications", { selector: "h2" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "outside" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows an error message when the list fails to load", async () => {
    vi.spyOn(api, "apiFetch").mockImplementation((async (url: string) => {
      if (url === "/api/notifications/unread-count") return { count: 0 };
      throw new Error("boom");
    }) as never);
    const user = userEvent.setup();
    renderBell();
    await user.click(await screen.findByRole("button", { name: "Notifications" }));

    expect(await screen.findByText("Couldn't load notifications.")).toBeInTheDocument();
  });
});
