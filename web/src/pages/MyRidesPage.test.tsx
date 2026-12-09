import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { MyRidesPage } from "./MyRidesPage";

function renderPage(path = "/rides/mine") {
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <MyRidesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const scheduledRide = {
  id: "ride-1",
  originLabel: "Ahmedabad",
  destLabel: "Mumbai",
  departureTime: "2027-01-01T06:00:00.000Z",
  status: "SCHEDULED",
  totalSeats: 3,
  seatsAvailable: 3,
  stops: [
    { id: "s0", position: 0, label: "Ahmedabad", lat: 23, lng: 72 },
    { id: "s1", position: 1, label: "Vadodara", lat: 22, lng: 73 },
    { id: "s2", position: 2, label: "Surat", lat: 21, lng: 72 },
    { id: "s3", position: 3, label: "Mumbai", lat: 19, lng: 72 },
  ],
};

const cancelledRide = { ...scheduledRide, id: "ride-2", status: "CANCELLED" };

function envelope(items: unknown[], total = items.length, page = 1) {
  return { items, total, page, pageSize: 20 };
}

// Routes by URL: the page also fetches each ride's riders, so a plain
// sequence of mocked responses would be consumed by the wrong request.
function mockApi(list: (url: string) => unknown) {
  return vi.spyOn(api, "apiFetch").mockImplementation((async (url: string, options?: { method?: string }) => {
    if (url.startsWith("/api/rides/mine")) return list(url);
    if (/^\/api\/rides\/[^/]+\/bookings$/.test(url)) return [];
    if (options?.method === "PATCH") return { id: "ride-1", status: "CANCELLED" };
    throw new Error(`unexpected request: ${url}`);
  }) as never);
}

afterEach(() => vi.restoreAllMocks());

describe("MyRidesPage", () => {
  it("labels the seat count as taken on the busiest stretch", async () => {
    mockApi(() => envelope([{ ...scheduledRide, seatsAvailable: 1 }]));

    renderPage();

    expect(await screen.findByText("2 of 3 seats taken on the busiest stretch")).toBeInTheDocument();
  });

  it("renders the driver's rides", async () => {
    mockApi(() => envelope([scheduledRide]));

    renderPage();

    expect(await screen.findByText(/Ahmedabad/)).toBeInTheDocument();
  });

  it("shows the ride's stop list", async () => {
    mockApi(() => envelope([scheduledRide]));

    renderPage();

    expect(await screen.findByText("Ahmedabad → Vadodara → Surat → Mumbai")).toBeInTheDocument();
  });

  it("falls back to origin → destination when the ride has no stops", async () => {
    mockApi(() => envelope([{ ...scheduledRide, stops: undefined }]));

    renderPage();

    expect(await screen.findByText("Ahmedabad → Mumbai")).toBeInTheDocument();
  });

  it("shows each rider's stretch, seats and price instead of a cost share", async () => {
    vi.spyOn(api, "apiFetch").mockImplementation((async (url: string) => {
      if (url.startsWith("/api/rides/mine")) return envelope([scheduledRide]);
      if (url === "/api/rides/ride-1/bookings")
        return [
          {
            id: "b1",
            status: "CONFIRMED",
            seats: 2,
            unitPrice: "380.50",
            price: "761.00",
            fromLabel: "Ahmedabad",
            toLabel: "Surat",
            createdAt: "2026-12-01T06:00:00.000Z",
            cancelledAt: null,
            riderName: "Rita Rider",
            riderContact: { name: "Rita Rider", phone: "+919999999999" },
          },
        ];
      throw new Error(`unexpected request: ${url}`);
    }) as never);

    renderPage();

    const row = await screen.findByText(/Rita Rider · \+919999999999/);
    expect(row).toHaveTextContent("Ahmedabad → Surat · 2 seats · ₹761");
  });

  it("shows an explicit empty state when there are no rides", async () => {
    mockApi(() => envelope([]));

    renderPage();

    expect(await screen.findByText("You haven't posted any rides yet.")).toBeInTheDocument();
  });

  it("shows cancel/complete buttons only for a SCHEDULED ride", async () => {
    mockApi(() => envelope([scheduledRide, cancelledRide]));

    renderPage();
    await waitFor(() => {
      expect(screen.getAllByRole("listitem").length).toBe(2);
    });

    const items = screen.getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("SCHEDULED");
    expect(items[0].querySelector("button")).not.toBeNull();
    expect(items[1]).toHaveTextContent("CANCELLED");
    expect(items[1].querySelector("button")).toBeNull();
  });

  it("cancels a ride and refetches the list", async () => {
    let rides = [scheduledRide];
    const apiFetchMock = mockApi(() => envelope(rides));

    renderPage();
    await waitFor(() => {
      expect(screen.getAllByRole("listitem").length).toBeGreaterThan(0);
    });
    rides = [cancelledRide];
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(await screen.findByText("CANCELLED")).toBeInTheDocument();
    expect(apiFetchMock).toHaveBeenCalledWith("/api/rides/ride-1/cancel", { method: "PATCH" });
  });

  it("requests page 1 with the default page size", async () => {
    const apiFetchMock = mockApi(() => envelope([scheduledRide]));

    renderPage();
    await screen.findByText(/Ahmedabad/);

    expect(apiFetchMock).toHaveBeenCalledWith("/api/rides/mine?page=1&pageSize=20");
  });

  it("shows the range and moves to the next page", async () => {
    const apiFetchMock = mockApi((url) =>
      url.includes("page=2") ? envelope([cancelledRide], 45, 2) : envelope([scheduledRide], 45),
    );

    renderPage();
    expect(await screen.findByText("Showing 1–20 of 45 rides")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith("/api/rides/mine?page=2&pageSize=20");
    });
  });

  it("jumps to the last real page when the page is past the end", async () => {
    const apiFetchMock = mockApi((url) =>
      url.includes("page=3") ? envelope([], 25, 3) : envelope([scheduledRide], 25, 2),
    );

    renderPage("/rides/mine?page=3");

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith("/api/rides/mine?page=2&pageSize=20");
    });
    expect(await screen.findByText(/Ahmedabad/)).toBeInTheDocument();
  });
});
