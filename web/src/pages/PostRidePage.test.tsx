import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { PostRidePage } from "./PostRidePage";

vi.mock("../components/LocationPicker", async () => await import("../test/locationPickerStub"));

const vehicle = {
  id: "veh-1",
  make: "Maruti",
  model: "Ertiga",
  colour: "White",
  plateNumber: "GJ01AB1234",
  seatCapacity: 4,
  status: "APPROVED",
};

function mockApi() {
  return vi.spyOn(api, "apiFetch").mockImplementation((async (url: string) => {
    if (url === "/api/vehicles/mine") return [vehicle];
    if (url === "/api/rides") return { id: "ride-1" };
    throw new Error(`unexpected request: ${url}`);
  }) as never);
}

function renderPage() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <PostRidePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function fillCommon(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Pick Origin" }));
  await user.click(screen.getByRole("button", { name: "Pick Destination" }));
  await user.selectOptions(await screen.findByRole("combobox", { name: /vehicle/i }), "veh-1");
  await user.type(screen.getByLabelText(/departure time/i), "2027-01-01T06:00");
}

function postedBody(spy: ReturnType<typeof mockApi>) {
  const call = spy.mock.calls.find(([url]) => url === "/api/rides");
  return (call?.[1] as { body: Record<string, unknown> }).body;
}

afterEach(() => vi.restoreAllMocks());

describe("PostRidePage submit shape", () => {
  it("sends estimatedCost and no stopovers for a direct ride", async () => {
    const spy = mockApi();
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);

    await user.click(screen.getByRole("button", { name: "Post ride" }));

    await waitFor(() => expect(spy.mock.calls.some(([url]) => url === "/api/rides")).toBe(true));
    const body = postedBody(spy);
    expect(body.estimatedCost).toBe("1320");
    expect(body).not.toHaveProperty("stopovers");
    expect(body).not.toHaveProperty("prices");
    expect(body.vehicleId).toBe("veh-1");
  });

  it("sends the stopovers and a full price grid, without estimatedCost", async () => {
    const spy = mockApi();
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    await user.click(screen.getByRole("button", { name: "Add stop" }));
    await user.click(screen.getByRole("button", { name: "Pick Stop 1" }));
    await user.click(screen.getByRole("button", { name: "Add stop" }));
    await user.click(screen.getByRole("button", { name: "Pick Stop 2" }));

    await user.click(screen.getByRole("button", { name: "Post ride" }));

    await waitFor(() => expect(spy.mock.calls.some(([url]) => url === "/api/rides")).toBe(true));
    const body = postedBody(spy);
    expect(body).not.toHaveProperty("estimatedCost");
    expect(body.stopovers).toEqual([
      { label: "Vadodara", lat: 22.3072, lng: 73.1812 },
      { label: "Surat", lat: 21.1702, lng: 72.8311 },
    ]);
    const prices = body.prices as Array<{ fromPosition: number; toPosition: number; price: string }>;
    expect(prices).toHaveLength(6);
    expect(prices.map((p) => `${p.fromPosition}-${p.toPosition}`).sort()).toEqual(
      ["0-1", "0-2", "0-3", "1-2", "1-3", "2-3"].sort(),
    );
    for (const p of prices) {
      expect(Object.keys(p).sort()).toEqual(["fromPosition", "price", "toPosition"]);
      expect(typeof p.price).toBe("string");
      expect(p.price).toMatch(/^\d+(\.\d{1,2})?$/);
    }
  });

  it("does not post while a stopover is still unpicked", async () => {
    const spy = mockApi();
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    await user.click(screen.getByRole("button", { name: "Add stop" }));

    await user.click(screen.getByRole("button", { name: "Post ride" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/stop/i);
    expect(spy.mock.calls.some(([url]) => url === "/api/rides")).toBe(false);
  });
});
