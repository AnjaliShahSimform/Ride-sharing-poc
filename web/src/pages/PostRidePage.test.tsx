import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import {
  createRidePayment,
  devPay,
  fetchFeeQuote,
  getRidePayment,
  openCheckout,
  verifyRidePayment,
  type PaymentView,
} from "../lib/payments";
import { PostRidePage } from "./PostRidePage";

vi.mock("../components/LocationPicker", async () => await import("../test/locationPickerStub"));
vi.mock("../lib/payments", () => ({
  fetchFeeQuote: vi.fn(),
  createRidePayment: vi.fn(),
  verifyRidePayment: vi.fn(),
  devPay: vi.fn(),
  getRidePayment: vi.fn(),
  openCheckout: vi.fn(),
}));

function payment(over: Partial<PaymentView> = {}): PaymentView {
  return {
    id: "pay-1",
    status: "CREATED",
    amount: "100.00",
    seats: 4,
    rideId: null,
    failureReason: null,
    checkout: { driver: "razorpay", orderId: "order_1", keyId: "rzp_test", amountPaise: 10000, currency: "INR" },
    ...over,
  };
}

const razorpayPaid = { gatewayPaymentId: "pay_x", signature: "sig_x" };

beforeEach(() => {
  vi.mocked(fetchFeeQuote).mockResolvedValue({ seats: 4, ratePerSeat: "25.00", amount: "100.00" });
  vi.mocked(createRidePayment).mockResolvedValue(payment());
  vi.mocked(openCheckout).mockResolvedValue(undefined);
});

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
    throw new Error(`unexpected request: ${url}`);
  }) as never);
}

function renderPage() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/rides/new"]}>
        <Routes>
          <Route path="/rides/new" element={<PostRidePage />} />
          <Route path="/rides/mine" element={<p>My rides page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const PAY_BUTTON = /Pay ₹100 and post ride/;

async function fillCommon(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Pick Origin" }));
  await user.click(screen.getByRole("button", { name: "Pick Destination" }));
  await user.selectOptions(await screen.findByRole("combobox", { name: /vehicle/i }), "veh-1");
  await user.type(screen.getByLabelText(/departure time/i), "2027-01-01T06:00");
}

function postedBody() {
  return vi.mocked(createRidePayment).mock.calls[0][0] as Record<string, unknown>;
}

afterEach(() => vi.restoreAllMocks());

describe("PostRidePage submit shape", () => {
  it("sends estimatedCost and no stopovers for a direct ride", async () => {
    mockApi();
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);

    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));

    await waitFor(() => expect(createRidePayment).toHaveBeenCalledTimes(1));
    const body = postedBody();
    expect(body.estimatedCost).toBe("1320");
    expect(body).not.toHaveProperty("stopovers");
    expect(body).not.toHaveProperty("prices");
    expect(body.vehicleId).toBe("veh-1");
  });

  it("sends the stopovers and a full price grid, without estimatedCost", async () => {
    mockApi();
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    await user.click(screen.getByRole("button", { name: "Add stop" }));
    await user.click(screen.getByRole("button", { name: "Pick Stop 1" }));
    await user.click(screen.getByRole("button", { name: "Add stop" }));
    await user.click(screen.getByRole("button", { name: "Pick Stop 2" }));

    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));

    await waitFor(() => expect(createRidePayment).toHaveBeenCalledTimes(1));
    const body = postedBody();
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

    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/stop/i);
    expect(createRidePayment).not.toHaveBeenCalled();
    expect(spy.mock.calls.some(([url]) => url === "/api/rides")).toBe(false);
  });
});

describe("PostRidePage payment flow", () => {
  it("shows the quoted fee on the button and the notice", async () => {
    mockApi();
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    expect(await screen.findByRole("button", { name: PAY_BUTTON })).toBeInTheDocument();
    expect(screen.getByText(/Non-refundable/)).toBeInTheDocument();
  });

  it("creates the payment once with the built body, then opens Checkout", async () => {
    const spy = mockApi();
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));

    await waitFor(() => expect(openCheckout).toHaveBeenCalledTimes(1));
    expect(createRidePayment).toHaveBeenCalledTimes(1);
    const body = postedBody();
    expect(body.vehicleId).toBe("veh-1");
    expect(body.departureTime).toBe(new Date("2027-01-01T06:00").toISOString());
    expect(vi.mocked(openCheckout).mock.calls[0][0]).toEqual(payment().checkout);
    expect(spy.mock.calls.some(([url]) => url === "/api/rides")).toBe(false);
  });

  it("verifies after the payment and goes to My rides", async () => {
    mockApi();
    vi.mocked(verifyRidePayment).mockResolvedValue(payment({ status: "RIDE_CREATED", rideId: "ride-1", checkout: null }));
    vi.mocked(openCheckout).mockImplementation(async (_c, h) => h.onPaid(razorpayPaid));
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));

    expect(await screen.findByText("My rides page")).toBeInTheDocument();
    expect(verifyRidePayment).toHaveBeenCalledWith("pay-1", razorpayPaid);
  });

  it("keeps the button disabled and ignores a second submit while Checkout is open", async () => {
    mockApi();
    vi.mocked(openCheckout).mockImplementation(async () => undefined); // resolves, no outcome yet
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));
    await waitFor(() => expect(openCheckout).toHaveBeenCalledTimes(1));

    const button = screen.getByRole("button", { name: PAY_BUTTON });
    expect(button).toBeDisabled();
    await user.click(button);
    // Even a submit that gets past the disabled attribute (before a re-render) is ignored.
    fireEvent.submit(button.closest("form")!);
    fireEvent.submit(button.closest("form")!);

    expect(createRidePayment).toHaveBeenCalledTimes(1);
    expect(openCheckout).toHaveBeenCalledTimes(1);
  });

  it("after Checkout is dismissed, re-enables the button and reuses the same order", async () => {
    mockApi();
    let handlers: Parameters<typeof openCheckout>[1] | undefined;
    vi.mocked(openCheckout).mockImplementation(async (_c, h) => {
      handlers = h;
    });
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));
    await waitFor(() => expect(openCheckout).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: PAY_BUTTON })).toBeDisabled();

    act(() => handlers!.onDismiss());

    const button = screen.getByRole("button", { name: PAY_BUTTON });
    expect(button).toBeEnabled();
    await user.click(button);
    await waitFor(() => expect(openCheckout).toHaveBeenCalledTimes(2));
    expect(createRidePayment).toHaveBeenCalledTimes(1);
    expect(vi.mocked(openCheckout).mock.calls[1][0]).toEqual(vi.mocked(openCheckout).mock.calls[0][0]);
  });

  it("keeps the button disabled while a payment made in Checkout is being verified", async () => {
    mockApi();
    let handlers: Parameters<typeof openCheckout>[1] | undefined;
    vi.mocked(openCheckout).mockImplementation(async (_c, h) => {
      handlers = h;
    });
    let finishVerify!: (v: PaymentView) => void;
    vi.mocked(verifyRidePayment).mockImplementation(() => new Promise((resolve) => (finishVerify = resolve)));
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));
    await waitFor(() => expect(openCheckout).toHaveBeenCalledTimes(1));

    act(() => handlers!.onPaid(razorpayPaid));
    expect(screen.getByRole("button", { name: PAY_BUTTON })).toBeDisabled();
    await act(async () => finishVerify(payment({ status: "RIDE_CREATED", rideId: "ride-1", checkout: null })));

    expect(await screen.findByText("My rides page")).toBeInTheDocument();
  });

  it("creates a new payment when the form changed since the last one", async () => {
    mockApi();
    vi.mocked(openCheckout).mockImplementation(async (_c, h) => h.onDismiss());
    vi.mocked(createRidePayment)
      .mockResolvedValueOnce(payment({ id: "pay-1" }))
      .mockResolvedValueOnce(payment({ id: "pay-2" }));
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));
    await waitFor(() => expect(openCheckout).toHaveBeenCalledTimes(1));

    const time = screen.getByLabelText(/departure time/i);
    await user.clear(time);
    await user.type(time, "2027-01-02T07:30");
    await user.click(screen.getByRole("button", { name: PAY_BUTTON }));

    await waitFor(() => expect(createRidePayment).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(openCheckout).toHaveBeenCalledTimes(2));
  });

  it("with the console driver, offers a Simulate button that calls devPay", async () => {
    mockApi();
    vi.mocked(createRidePayment).mockResolvedValue(
      payment({ checkout: { driver: "console", orderId: "order_c", keyId: "", amountPaise: 10000, currency: "INR" } }),
    );
    vi.mocked(devPay).mockResolvedValue(payment({ status: "RIDE_CREATED", rideId: "ride-1", checkout: null }));
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    expect(screen.queryByRole("button", { name: "Simulate payment (dev)" })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));

    await user.click(await screen.findByRole("button", { name: "Simulate payment (dev)" }));

    expect(devPay).toHaveBeenCalledWith("pay-1");
    expect(openCheckout).not.toHaveBeenCalled();
    expect(await screen.findByText("My rides page")).toBeInTheDocument();
  });

  it("shows the refund message and stays put when the ride could not be posted", async () => {
    mockApi();
    vi.mocked(verifyRidePayment).mockResolvedValue(
      payment({ status: "REFUNDED", failureReason: "vehicle no longer approved", checkout: null }),
    );
    vi.mocked(openCheckout).mockImplementation(async (_c, h) => h.onPaid(razorpayPaid));
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));

    expect(
      await screen.findByText(
        "Your payment was received but the ride could not be posted (vehicle no longer approved). It is being refunded.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("My rides page")).not.toBeInTheDocument();
  });

  it("re-enables the button after Checkout is dismissed", async () => {
    mockApi();
    vi.mocked(openCheckout).mockImplementation(async (_c, h) => h.onDismiss());
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));

    await waitFor(() => expect(openCheckout).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: PAY_BUTTON })).toBeEnabled();
    expect(screen.getByLabelText(/departure time/i)).toHaveValue("2027-01-01T06:00");
  });

  it("shows an API error from creating the payment", async () => {
    mockApi();
    vi.mocked(createRidePayment).mockRejectedValue(new api.ApiError(409, "Vehicle not approved"));
    const user = userEvent.setup();
    renderPage();
    await fillCommon(user);
    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Vehicle not approved");
    expect(screen.getByRole("button", { name: PAY_BUTTON })).toBeEnabled();
  });
});

describe("PostRidePage waiting for UPI approval", () => {
  afterEach(() => vi.useRealTimers());

  it("polls the payment every 3 seconds until the ride is created", async () => {
    mockApi();
    vi.mocked(verifyRidePayment).mockResolvedValue(payment());
    vi.mocked(getRidePayment)
      .mockResolvedValueOnce(payment())
      .mockResolvedValueOnce(payment({ status: "RIDE_CREATED", rideId: "ride-1", checkout: null }));
    vi.mocked(openCheckout).mockImplementation(async (_c, h) => h.onPaid(razorpayPaid));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderPage();
    await fillCommon(user);
    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));

    expect(await screen.findByText("Waiting for your UPI approval…")).toBeInTheDocument();
    expect(getRidePayment).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(getRidePayment).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Waiting for your UPI approval…")).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(3000);

    expect(await screen.findByText("My rides page")).toBeInTheDocument();
    expect(getRidePayment).toHaveBeenCalledTimes(2);
    expect(getRidePayment).toHaveBeenCalledWith("pay-1");
  });

  it("gives up after 2 minutes and re-enables the button", async () => {
    mockApi();
    vi.mocked(verifyRidePayment).mockResolvedValue(payment());
    vi.mocked(getRidePayment).mockResolvedValue(payment());
    vi.mocked(openCheckout).mockImplementation(async (_c, h) => h.onPaid(razorpayPaid));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderPage();
    await fillCommon(user);
    await user.click(await screen.findByRole("button", { name: PAY_BUTTON }));
    await screen.findByText("Waiting for your UPI approval…");

    await vi.advanceTimersByTimeAsync(121_000);

    expect(await screen.findByRole("alert")).toHaveTextContent(/still waiting/i);
    expect(getRidePayment).toHaveBeenCalledTimes(40);
    expect(screen.queryByText("Waiting for your UPI approval…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: PAY_BUTTON })).toBeEnabled();
  });
});
