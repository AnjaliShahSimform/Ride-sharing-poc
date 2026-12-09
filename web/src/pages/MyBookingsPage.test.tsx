import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { MyBookingsPage } from "./MyBookingsPage";

function renderPage(path = "/bookings/mine") {
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <MyBookingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const booking = {
  id: "booking-1",
  rideId: "ride-1",
  status: "CONFIRMED",
  seats: 2,
  unitPrice: "380.50",
  price: "761.00",
  fromLabel: "Ahmedabad",
  toLabel: "Surat",
  createdAt: "2026-12-01T06:00:00.000Z",
  ride: {
    originLabel: "Ahmedabad",
    destLabel: "Mumbai",
    departureTime: "2027-01-01T06:00:00.000Z",
    status: "SCHEDULED",
  },
  driverContact: { name: "Dara Driver", phone: "+919999999999" },
  vehicle: null,
};

function envelope(items: unknown[], total = items.length, page = 1) {
  return { items, total, page, pageSize: 20 };
}

function mockApi(list: (url: string) => unknown) {
  return vi.spyOn(api, "apiFetch").mockImplementation((async (url: string) => {
    if (url.startsWith("/api/bookings/mine")) return list(url);
    throw new Error(`unexpected request: ${url}`);
  }) as never);
}

afterEach(() => vi.restoreAllMocks());

describe("MyBookingsPage", () => {
  it("renders the rider's bookings and requests page 1", async () => {
    const apiFetchMock = mockApi(() => envelope([booking]));

    renderPage();

    expect(await screen.findByText("Ahmedabad → Mumbai")).toBeInTheDocument();
    expect(apiFetchMock).toHaveBeenCalledWith("/api/bookings/mine?page=1&pageSize=20");
  });

  it("shows the booked stretch, seats and total price", async () => {
    mockApi(() => envelope([booking, { ...booking, id: "booking-2", seats: 1, price: "400.00" }]));

    renderPage();

    expect(await screen.findByText("Ahmedabad → Surat · 2 seats · ₹761")).toBeInTheDocument();
    expect(screen.getByText("Ahmedabad → Surat · 1 seat · ₹400")).toBeInTheDocument();
    expect(screen.queryByText(/your share/i)).not.toBeInTheDocument();
  });

  it("says where the car leaves when the booked stretch starts at a later stop", async () => {
    mockApi(() => envelope([{ ...booking, fromLabel: "Vadodara" }]));

    renderPage();

    expect(await screen.findByText(/^Departs Ahmedabad at /)).toBeInTheDocument();
  });

  it("shows just the departure time when the stretch starts at the ride's origin", async () => {
    mockApi(() => envelope([booking]));

    renderPage();

    await screen.findByText("Ahmedabad → Surat · 2 seats · ₹761");
    expect(screen.queryByText(/Departs/)).not.toBeInTheDocument();
  });

  it("shows an explicit empty state", async () => {
    mockApi(() => envelope([]));

    renderPage();

    expect(await screen.findByText("You haven't booked any rides yet.")).toBeInTheDocument();
  });

  it("shows the range and moves to the next page", async () => {
    const apiFetchMock = mockApi((url) =>
      url.includes("page=2") ? envelope([booking], 45, 2) : envelope([booking], 45),
    );

    renderPage();
    expect(await screen.findByText("Showing 1–20 of 45 bookings")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith("/api/bookings/mine?page=2&pageSize=20");
    });
  });
});
