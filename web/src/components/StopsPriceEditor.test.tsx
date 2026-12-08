import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { PLACES } from "../test/locationPickerStub";
import { StopsPriceEditor } from "./StopsPriceEditor";
import type { LocationValue } from "./LocationPicker";

vi.mock("./LocationPicker", async () => await import("../test/locationPickerStub"));

function Harness({
  initialStopovers = [],
  initialPrices = {},
}: {
  initialStopovers?: LocationValue[];
  initialPrices?: Record<string, string>;
}) {
  const [stopovers, setStopovers] = useState<LocationValue[]>(initialStopovers);
  const [prices, setPrices] = useState<Record<string, string>>(initialPrices);
  return (
    <StopsPriceEditor
      origin={PLACES.Origin}
      dest={PLACES.Destination}
      stopovers={stopovers}
      onStopoversChange={setStopovers}
      prices={prices}
      onPricesChange={setPrices}
    />
  );
}

const priceInputs = () => screen.queryAllByLabelText(/→/);

describe("StopsPriceEditor", () => {
  it("shows only the single price input with no stopovers", () => {
    render(<Harness />);

    expect(priceInputs()).toHaveLength(0);
    expect(screen.getByLabelText(/price per seat/i)).toHaveValue("1320");
    expect(screen.getByRole("button", { name: "Add stop" })).toBeInTheDocument();
  });

  it("shows a price input for every pair of stops", () => {
    render(<Harness initialStopovers={[PLACES["Stop 1"]]} />);

    expect(priceInputs()).toHaveLength(3);
    expect(screen.getByLabelText("Ahmedabad → Vadodara")).toBeInTheDocument();
    expect(screen.getByLabelText("Ahmedabad → Mumbai")).toBeInTheDocument();
    expect(screen.getByLabelText("Vadodara → Mumbai")).toBeInTheDocument();
  });

  it("adds inputs when a stop is added and drops them when one is removed", async () => {
    const user = userEvent.setup();
    render(<Harness initialStopovers={[PLACES["Stop 1"]]} />);

    await user.click(screen.getByRole("button", { name: "Add stop" }));
    expect(priceInputs()).toHaveLength(6);
    expect(screen.getByLabelText("Stop 2")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Remove stop 2" }));
    expect(priceInputs()).toHaveLength(3);
  });

  it("hides Add stop at three stopovers", async () => {
    const user = userEvent.setup();
    render(<Harness initialStopovers={[PLACES["Stop 1"], PLACES["Stop 2"]]} />);

    await user.click(screen.getByRole("button", { name: "Add stop" }));

    expect(screen.queryByRole("button", { name: "Add stop" })).not.toBeInTheDocument();
    expect(priceInputs()).toHaveLength(10);
  });

  it("pre-fills a suggestion that stays inside the allowed range", () => {
    render(<Harness initialStopovers={[PLACES["Stop 1"]]} />);

    const price = Number((screen.getByLabelText("Ahmedabad → Vadodara") as HTMLInputElement).value);
    expect(price).toBeGreaterThanOrEqual(100);
    expect(price).toBeLessThanOrEqual(1000);
  });

  it("never overwrites a price the user typed, and keeps it when a stop is added", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const direct = screen.getByLabelText(/price per seat/i);
    await user.clear(direct);
    await user.type(direct, "999");
    await user.click(screen.getByRole("button", { name: "Add stop" }));
    await user.click(screen.getByRole("button", { name: "Pick Stop 1" }));

    expect(screen.getByLabelText("Ahmedabad → Mumbai")).toHaveValue("999");
    // the new pairs got suggestions
    expect(screen.getByLabelText("Ahmedabad → Vadodara")).not.toHaveValue("");
    expect(screen.getByLabelText("Vadodara → Mumbai")).not.toHaveValue("");
  });

  it("keeps a typed price for a pair that survives removing a stop", async () => {
    const user = userEvent.setup();
    render(<Harness initialStopovers={[PLACES["Stop 1"], PLACES["Stop 2"]]} />);

    const surat = screen.getByLabelText("Surat → Mumbai");
    await user.clear(surat);
    await user.type(surat, "222");
    await user.click(screen.getByRole("button", { name: "Remove stop 1" }));

    expect(screen.getByLabelText("Surat → Mumbai")).toHaveValue("222");
  });
});
