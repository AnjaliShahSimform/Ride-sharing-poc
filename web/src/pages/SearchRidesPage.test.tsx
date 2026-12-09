import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { SearchRidesPage } from "./SearchRidesPage";

vi.mock("../components/LocationPicker", () => {
  const places: Record<string, { label: string; lat: string; lng: string }> = {
    "Leaving from": { label: "Ahmedabad", lat: "23.0225", lng: "72.5714" },
    "Going to": { label: "Mumbai", lat: "19.076", lng: "72.8777" },
  };
  return {
    LocationPicker: ({ label, onChange }: { label: string; onChange: (v: unknown) => void }) => (
      <button type="button" onClick={() => onChange(places[label])}>
        Pick {label}
      </button>
    ),
  };
});

const stop = (id: string, position: number, label: string) => ({ id, position, label, lat: 20, lng: 72 });

const result = {
  id: "ride-1",
  originLabel: "Ahmedabad",
  destLabel: "Mumbai",
  departureTime: "2027-01-01T06:00:00.000Z",
  totalSeats: 4,
  seatsAvailable: 4,
  estimatedCost: "1000",
  stops: [stop("s0", 0, "Ahmedabad"), stop("s1", 1, "Vadodara"), stop("s2", 2, "Surat"), stop("s3", 3, "Mumbai")],
  fromStop: stop("s0", 0, "Ahmedabad"),
  toStop: stop("s2", 2, "Surat"),
  unitPrice: "380.50",
  seatsFree: 3,
  pickupDistanceKm: 1.2,
  dropDistanceKm: 3.4,
};

function mockApi(opts: { results?: unknown[]; bookError?: Error } = {}) {
  return vi.spyOn(api, "apiFetch").mockImplementation((async (url: string, options?: { method?: string }) => {
    if (url === "/api/auth/me") return { user: { id: "u1", roles: ["RIDER"] } };
    if (url.startsWith("/api/rides/search")) return opts.results ?? [result];
    if (url === "/api/rides/ride-1/bookings" && options?.method === "POST") {
      if (opts.bookError) throw opts.bookError;
      return { id: "b1", seats: 2, unitPrice: "380.50", price: "761.00", fromLabel: "Ahmedabad", toLabel: "Surat" };
    }
    throw new Error(`unexpected request: ${url}`);
  }) as never);
}

function renderPage() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <SearchRidesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function search(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Pick Leaving from" }));
  await user.click(screen.getByRole("button", { name: "Pick Going to" }));
  await user.click(screen.getByRole("button", { name: "Search" }));
}

const searchCalls = (spy: ReturnType<typeof mockApi>) =>
  spy.mock.calls.filter(([url]) => String(url).startsWith("/api/rides/search")).length;

afterEach(() => vi.restoreAllMocks());

describe("SearchRidesPage results", () => {
  it("shows the matched stretch, per-seat price, seats left, via stops and the origin departure", async () => {
    mockApi();
    const user = userEvent.setup();
    renderPage();
    await search(user);

    const card = await screen.findByRole("listitem");
    expect(card).toHaveTextContent("Ahmedabad → Surat · ₹380.50 per seat · 3 seats left");
    expect(card).toHaveTextContent("via Vadodara");
    expect(card).not.toHaveTextContent("via Vadodara, Surat");
    expect(card).toHaveTextContent("Departs Ahmedabad at");
    expect(card).toHaveTextContent("1.2 km from your pickup · 3.4 km from your drop");
    expect(card).not.toHaveTextContent("4/4");
  });

  it("uses the singular for one seat left and omits via when there is no stop between", async () => {
    mockApi({
      results: [{ ...result, seatsFree: 1, unitPrice: "150", toStop: stop("s1", 1, "Vadodara") }],
    });
    const user = userEvent.setup();
    renderPage();
    await search(user);

    const card = await screen.findByRole("listitem");
    expect(card).toHaveTextContent("Ahmedabad → Vadodara · ₹150 per seat · 1 seat left");
    expect(card).not.toHaveTextContent("via");
  });

  it("books the seats the results were searched with, with the exact request body, and shows the total", async () => {
    const spy = mockApi();
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "More seats" }));
    await search(user);
    await screen.findByRole("listitem");

    const book = screen.getByRole("button", { name: "Book 2 seats · ₹761" });
    await user.click(book);

    expect(spy).toHaveBeenCalledWith("/api/rides/ride-1/bookings", {
      method: "POST",
      body: { seats: 2, fromStopId: "s0", toStopId: "s2", expectedPrice: "380.50" },
    });
    expect(await screen.findByText("Booked! 2 seats · ₹761 total")).toBeInTheDocument();
  });

  it("keeps booking the searched seat count when the stepper changes after searching", async () => {
    const spy = mockApi();
    const user = userEvent.setup();
    renderPage();
    await search(user);
    await screen.findByRole("listitem");
    await user.click(screen.getByRole("button", { name: "More seats" }));
    await user.click(screen.getByRole("button", { name: "More seats" }));

    await user.click(screen.getByRole("button", { name: "Book 1 seat · ₹380.50" }));

    expect(spy).toHaveBeenCalledWith("/api/rides/ride-1/bookings", {
      method: "POST",
      body: { seats: 1, fromStopId: "s0", toStopId: "s2", expectedPrice: "380.50" },
    });
  });

  it("renders an old-shaped (pre-stops) cached result without crashing and offers no Book button", async () => {
    const oldShape = {
      id: "ride-1",
      originLabel: "Ahmedabad",
      destLabel: "Mumbai",
      departureTime: "2027-01-01T06:00:00.000Z",
      totalSeats: 4,
      seatsAvailable: 2,
      estimatedCost: "1000",
    };
    mockApi({ results: [oldShape] });
    const user = userEvent.setup();
    renderPage();
    await search(user);

    const card = await screen.findByRole("listitem");
    expect(card).toHaveTextContent("Ahmedabad → Mumbai");
    expect(card).not.toHaveTextContent("undefined");
    expect(card).not.toHaveTextContent("NaN");
    expect(screen.queryByRole("button", { name: /^Book/ })).not.toBeInTheDocument();
  });

  it("labels a single seat in the Book button", async () => {
    mockApi();
    const user = userEvent.setup();
    renderPage();
    await search(user);

    expect(await screen.findByRole("button", { name: "Book 1 seat · ₹380.50" })).toBeInTheDocument();
  });

  it("shows the server's 409 message and refetches the results", async () => {
    const spy = mockApi({ bookError: new api.ApiError(409, "The price changed to ₹400 per seat.") });
    const user = userEvent.setup();
    renderPage();
    await search(user);
    await user.click(await screen.findByRole("button", { name: /^Book 1 seat/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The price changed to ₹400 per seat.");
    await waitFor(() => expect(searchCalls(spy)).toBe(2));
  });
});
