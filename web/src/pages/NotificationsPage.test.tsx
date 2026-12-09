import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import type { NotificationItem } from "../lib/notifications";
import { NotificationsPage } from "./NotificationsPage";

function item(n: number, over: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id: `n-${n}`,
    type: "BOOKING_CONFIRMED",
    title: `Title ${n}`,
    body: `Body ${n}`,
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

function renderPage(path = "/notifications") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/notifications" element={<NotificationsPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function mockList(handler: (url: string) => unknown, unread = 0) {
  return vi.spyOn(api, "apiFetch").mockImplementation((async (url: string, init?: unknown) => {
    if (url.startsWith("/api/notifications?")) return handler(url);
    if (url.endsWith("/read") || url.endsWith("/read-all")) return { updated: 1 };
    if (url === "/api/notifications/unread-count") return { count: unread };
    throw new Error(`unexpected request: ${url} ${JSON.stringify(init)}`);
  }) as never);
}

describe("NotificationsPage", () => {
  it("renders the paginated list and moves to page 2", async () => {
    const spy = mockList((url) =>
      url.includes("page=2")
        ? { items: [item(21)], total: 21, page: 2, pageSize: 20 }
        : { items: [item(1), item(2, { readAt: "2026-12-09T10:00:00.000Z" })], total: 21, page: 1, pageSize: 20 },
    );
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByText("Title 1")).toBeInTheDocument();
    expect(screen.getByText("Body 1")).toBeInTheDocument();
    expect(spy).toHaveBeenCalledWith("/api/notifications?page=1&pageSize=20");
    expect(screen.getAllByText("Unread")).toHaveLength(1);
    expect(screen.getByText("Showing 1–20 of 21 notifications")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Next" }));

    expect(await screen.findByText("Title 21")).toBeInTheDocument();
    expect(spy).toHaveBeenCalledWith("/api/notifications?page=2&pageSize=20");
    expect(screen.queryByText("Title 1")).not.toBeInTheDocument();
  });

  it("reads the page from the URL", async () => {
    const spy = mockList(() => ({ items: [item(21)], total: 21, page: 2, pageSize: 20 }));
    renderPage("/notifications?page=2");

    expect(await screen.findByText("Title 21")).toBeInTheDocument();
    expect(spy).toHaveBeenCalledWith("/api/notifications?page=2&pageSize=20");
  });

  it("shows an empty state", async () => {
    mockList(() => ({ items: [], total: 0, page: 1, pageSize: 20 }));
    renderPage();

    expect(await screen.findByText("No notifications yet")).toBeInTheDocument();
  });

  it("clicking an item marks it read and navigates to its link", async () => {
    const spy = mockList(() => ({ items: [item(1, { id: "n-9", link: "/rides/mine" })], total: 1, page: 1, pageSize: 20 }));
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: /Title 1/ }));

    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/rides/mine"));
    expect(spy).toHaveBeenCalledWith("/api/notifications/n-9/read", { method: "POST" });
  });

  it("Mark all read calls the API", async () => {
    const spy = mockList(() => ({ items: [item(1)], total: 1, page: 1, pageSize: 20 }), 1);
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Mark all read" }));

    await waitFor(() => expect(spy).toHaveBeenCalledWith("/api/notifications/read-all", { method: "POST" }));
  });

  it("shows Mark all read from the unread count, even when this page's items are all read", async () => {
    mockList(() => ({ items: [item(1, { readAt: "2026-12-09T10:00:00.000Z" })], total: 21, page: 1, pageSize: 20 }), 3);
    renderPage();

    expect(await screen.findByRole("button", { name: "Mark all read" })).toBeInTheDocument();
  });

  it("hides Mark all read when the unread count is 0, even with an unread item on the page", async () => {
    const spy = mockList(() => ({ items: [item(1)], total: 1, page: 1, pageSize: 20 }), 0);
    renderPage();

    expect(await screen.findByText("Title 1")).toBeInTheDocument();
    await waitFor(() => expect(spy).toHaveBeenCalledWith("/api/notifications/unread-count"));
    expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();
  });

  it("shows an error message when loading fails", async () => {
    mockList(() => {
      throw new Error("boom");
    });
    renderPage();

    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to load notifications.");
  });
});
