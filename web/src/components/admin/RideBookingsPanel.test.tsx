import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../../lib/api";
import { RideBookingsPanel } from "./RideBookingsPanel";

afterEach(() => vi.restoreAllMocks());

describe("RideBookingsPanel", () => {
  it("shows each booking's stretch, seats and total price", async () => {
    vi.spyOn(api, "apiFetch").mockResolvedValue([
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
        rider: { id: "u1", name: "Rita Rider", email: "rita@example.com", phone: "+919999999999" },
      },
    ] as never);

    render(
      <QueryClientProvider client={new QueryClient()}>
        <RideBookingsPanel rideId="ride-1" />
      </QueryClientProvider>,
    );

    const row = (await screen.findByText("Rita Rider")).closest("tr") as HTMLElement;
    expect(row).toHaveTextContent("Ahmedabad → Surat");
    expect(row).toHaveTextContent("2");
    expect(row).toHaveTextContent("₹761");
    expect(screen.getByRole("columnheader", { name: "Seats" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Price" })).toBeInTheDocument();
    expect(screen.queryByText(/fare share/i)).not.toBeInTheDocument();
  });
});
