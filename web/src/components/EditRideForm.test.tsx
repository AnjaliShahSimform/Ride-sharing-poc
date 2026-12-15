import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { EditRideForm, type EditableRide } from "./EditRideForm";

vi.mock("./LocationPicker", async () => await import("../test/locationPickerStub"));

const ride: EditableRide = {
  id: "ride-1",
  originLabel: "Ahmedabad",
  originLat: 23.0225,
  originLng: 72.5714,
  destLabel: "Mumbai",
  destLat: 19.076,
  destLng: 72.8777,
  departureTime: "2027-01-01T06:00:00.000Z",
  totalSeats: 4,
  estimatedCost: "1300.00",
  vehicle: { vehicleId: "veh-1", make: "Maruti", model: "Ertiga", plate: "GJ01AB1234" },
  stops: [
    { id: "s0", position: 0, label: "Ahmedabad", lat: 23.0225, lng: 72.5714 },
    { id: "s1", position: 1, label: "Vadodara", lat: 22.3072, lng: 73.1812 },
    { id: "s2", position: 2, label: "Mumbai", lat: 19.076, lng: 72.8777 },
  ],
  prices: [
    { rideId: "ride-1", fromPosition: 0, toPosition: 1, price: "350.00" },
    { rideId: "ride-1", fromPosition: 0, toPosition: 2, price: "1300.00" },
    { rideId: "ride-1", fromPosition: 1, toPosition: 2, price: "1000.00" },
  ],
};

afterEach(() => vi.restoreAllMocks());

describe("EditRideForm", () => {
  it("is seeded from the ride's stops and prices and submits the same shapes", async () => {
    const spy = vi.spyOn(api, "apiFetch").mockImplementation((async () => ({ id: "ride-1" })) as never);
    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <EditRideForm ride={ride} onSaved={onSaved} onCancel={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByLabelText("Stop 1")).toHaveValue("Vadodara");
    expect(screen.getByLabelText("Ahmedabad → Vadodara")).toHaveValue("350.00");
    expect(screen.getByLabelText("Vadodara → Mumbai")).toHaveValue("1000.00");
    // the raw coordinate inputs are gone
    expect(screen.queryByLabelText(/latitude/i)).not.toBeInTheDocument();

    const direct = screen.getByLabelText("Ahmedabad → Mumbai");
    await user.clear(direct);
    await user.type(direct, "1250");
    await user.click(await screen.findByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const call = spy.mock.calls.find(([url]) => url === "/api/rides/ride-1");
    const body = (call?.[1] as { body: Record<string, unknown> }).body;
    expect(body).not.toHaveProperty("estimatedCost");
    expect(body.originLat).toBe(23.0225);
    expect(body.destLabel).toBe("Mumbai");
    expect(body.stopovers).toEqual([{ label: "Vadodara", lat: 22.3072, lng: 73.1812 }]);
    expect(body.prices).toEqual([
      { fromPosition: 0, toPosition: 1, price: "350.00" },
      { fromPosition: 0, toPosition: 2, price: "1250" },
      { fromPosition: 1, toPosition: 2, price: "1000.00" },
    ]);
    expect(body.vehicleId).toBe("veh-1");
    expect(body).not.toHaveProperty("totalSeats");
  });

  it("shows the ride's vehicle as read-only text, with no vehicle picker", () => {
    const spy = vi.spyOn(api, "apiFetch").mockImplementation((async () => ({ id: "ride-1" })) as never);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <EditRideForm ride={ride} onSaved={() => {}} onCancel={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByText("Maruti Ertiga (GJ01AB1234)")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Vehicle")).not.toBeInTheDocument();
    // the vehicle list is never fetched
    expect(spy.mock.calls.some(([url]) => url === "/api/vehicles/mine")).toBe(false);
  });

  it("sends totalSeats for a ride without a vehicle", async () => {
    const spy = vi.spyOn(api, "apiFetch").mockImplementation((async () => ({ id: "ride-1" })) as never);
    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <EditRideForm ride={{ ...ride, vehicle: null }} onSaved={onSaved} onCancel={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await user.click(await screen.findByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const call = spy.mock.calls.find(([url]) => url === "/api/rides/ride-1");
    const body = (call?.[1] as { body: Record<string, unknown> }).body;
    expect(body.totalSeats).toBe(4);
    expect(body).not.toHaveProperty("vehicleId");
  });
});
