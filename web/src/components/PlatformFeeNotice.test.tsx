import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchFeeQuote } from "../lib/payments";
import { PlatformFeeNotice } from "./PlatformFeeNotice";

vi.mock("../lib/payments", () => ({ fetchFeeQuote: vi.fn() }));

function renderNotice(vehicleId: string) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PlatformFeeNotice vehicleId={vehicleId} />
    </QueryClientProvider>,
  );
}

afterEach(() => vi.clearAllMocks());

describe("PlatformFeeNotice", () => {
  it("renders nothing without a vehicle", () => {
    const { container } = renderNotice("");
    expect(container).toBeEmptyDOMElement();
    expect(fetchFeeQuote).not.toHaveBeenCalled();
  });

  it("shows the quoted amounts and that the fee is non-refundable", async () => {
    vi.mocked(fetchFeeQuote).mockResolvedValue({ seats: 4, ratePerSeat: "25.00", amount: "100.00" });
    renderNotice("veh-1");
    expect(await screen.findByText(/Platform fee: 4 seats x ₹25 = ₹100\./)).toBeInTheDocument();
    expect(screen.getByText(/Non-refundable, even if you cancel the ride\./)).toBeInTheDocument();
    expect(fetchFeeQuote).toHaveBeenCalledWith("veh-1");
  });

  it("shows the error message when the quote fails", async () => {
    vi.mocked(fetchFeeQuote).mockRejectedValue(new Error("Vehicle not found"));
    renderNotice("veh-1");
    expect(await screen.findByText("Vehicle not found")).toBeInTheDocument();
  });
});
