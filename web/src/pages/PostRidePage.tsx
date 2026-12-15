import { type FormEvent, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { formatPrice } from "../lib/fare";
import {
  createRidePayment,
  devPay,
  fetchFeeQuote,
  getRidePayment,
  openCheckout,
  verifyRidePayment,
  type PaymentView,
} from "../lib/payments";
import { PlatformFeeNotice } from "../components/PlatformFeeNotice";
import { LocationPicker, type LocationValue } from "../components/LocationPicker";
import { StopsPriceEditor } from "../components/StopsPriceEditor";
import { VehicleSelect } from "../components/VehicleSelect";
import { buildRouteBody } from "../lib/stops";
import type { Vehicle } from "../lib/vehicleTypes";

const emptyLocation: LocationValue = { label: "", lat: "", lng: "" };

// After the driver approves a UPI request the payment can stay CREATED for a
// while; check every 3 s for up to 2 minutes.
const POLL_INTERVAL_MS = 3000;
const POLL_MAX_ATTEMPTS = 40;

export function PostRidePage() {
  const [origin, setOrigin] = useState<LocationValue>(emptyLocation);
  const [dest, setDest] = useState<LocationValue>(emptyLocation);
  const [departureTime, setDepartureTime] = useState("");
  const [stopovers, setStopovers] = useState<LocationValue[]>([]);
  // Per-seat price of every pair of stops, keyed "from-to" by position.
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [vehicleId, setVehicleId] = useState("");
  // The seats are the chosen vehicle's capacity, so there is no seats field.
  const [vehicle, setVehicle] = useState<Vehicle | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [geoError, setGeoError] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  // The payment in progress and the exact ride body it was created for: a
  // second submit with an identical body reuses it instead of creating another.
  const [payment, setPayment] = useState<{ view: PaymentView; body: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [refundNotice, setRefundNotice] = useState<string | null>(null);
  const mounted = useRef(true);
  // Synchronous twin of `busy`: `disabled` only applies after a re-render, so a
  // fast second submit would otherwise slip through. Held from submit until the
  // attempt ends (error, Checkout dismissed, or the paid result is settled).
  const inFlight = useRef(false);
  const navigate = useNavigate();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const { data: quote } = useQuery({
    queryKey: ["ride-payment-fee", vehicleId],
    queryFn: () => fetchFeeQuote(vehicleId),
    enabled: Boolean(vehicleId),
    retry: false,
  });

  function useCurrentLocation() {
    setGeoError(null);
    if (!navigator.geolocation) {
      setGeoError("Your browser doesn't support location access.");
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setOrigin({ label: "Current location", lat: String(position.coords.latitude), lng: String(position.coords.longitude) });
        setLocating(false);
      },
      () => {
        setGeoError("Couldn't get your location. Search for it below.");
        setLocating(false);
      },
    );
  }

  function fail(err: unknown) {
    if (!mounted.current) return;
    setError(err instanceof Error ? err.message : "Something went wrong");
  }

  // What the server says about the payment decides what the driver sees next.
  async function handleResult(view: PaymentView) {
    if (!mounted.current) return;
    setPayment((current) => (current ? { ...current, view } : current));
    if (view.status === "RIDE_CREATED") {
      navigate("/rides/mine");
    } else if (view.status === "REFUND_PENDING" || view.status === "REFUNDED") {
      setRefundNotice(
        `Your payment was received but the ride could not be posted (${view.failureReason ?? "unknown reason"}). It is being refunded.`,
      );
    } else if (view.status === "EXPIRED") {
      setError("This payment expired before it was completed. Please try again.");
    } else {
      await pollUntilSettled(view.id);
    }
  }

  async function pollUntilSettled(id: string) {
    setWaiting(true);
    try {
      for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        if (!mounted.current) return;
        const view = await getRidePayment(id);
        if (!mounted.current) return;
        if (view.status !== "CREATED") {
          setWaiting(false);
          await handleResult(view);
          return;
        }
      }
      setError("We're still waiting for your payment to be confirmed. Check My rides in a minute before paying again.");
    } catch (err) {
      fail(err);
    } finally {
      if (mounted.current) setWaiting(false);
    }
  }

  function begin() {
    inFlight.current = true;
    setBusy(true);
  }

  function release() {
    inFlight.current = false;
    if (mounted.current) setBusy(false);
  }

  // Runs a step after the payment window or the dev button: verify/dev-pay,
  // then act on the result. Owns the guard until the result is settled.
  async function settle(step: () => Promise<PaymentView>) {
    begin();
    setError(null);
    try {
      await handleResult(await step());
    } catch (err) {
      fail(err);
    } finally {
      release();
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (inFlight.current) return;
    setError(null);
    setRefundNotice(null);
    const route = buildRouteBody(origin, dest, stopovers, prices);
    if (!route.ok) {
      setError(route.error);
      return;
    }
    const body = {
      ...route.body,
      departureTime: new Date(departureTime).toISOString(),
      ...(vehicleId && { vehicleId }),
    };
    const key = JSON.stringify(body);
    begin();
    // Stays held while Checkout is open: onDismiss or settle (via onPaid) release it.
    let keepHeld = false;
    try {
      let current = payment && payment.body === key && payment.view.status === "CREATED" ? payment : null;
      if (!current) {
        current = { view: await createRidePayment(body), body: key };
        if (!mounted.current) return;
        setPayment(current);
      }
      const { checkout, id } = current.view;
      if (!checkout || checkout.driver === "console") {
        // Nothing to open: the dev button (console driver) completes it.
        return;
      }
      await openCheckout(checkout, {
        onPaid: (r) => void settle(() => verifyRidePayment(id, r)),
        onDismiss: release,
      });
      keepHeld = true;
    } catch (err) {
      fail(err);
    } finally {
      if (!keepHeld) release();
    }
  }

  const inputClass =
    "mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500";
  const labelClass = "block text-sm font-medium text-gray-700";

  return (
    <form onSubmit={handleSubmit} className="rounded-xl bg-white p-8 shadow-sm">
      <h1 className="mb-6 text-2xl font-semibold text-gray-900">Post a ride</h1>
      {error && (
        <p role="alert" className="mb-4 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      )}
      <div className="space-y-4">
        <div>
          <button
            type="button"
            onClick={useCurrentLocation}
            disabled={locating}
            className="mb-2 text-sm font-medium text-blue-600 hover:underline disabled:text-gray-400"
          >
            {locating ? "Locating..." : "Use my current location"}
          </button>
          {geoError && <p className="mb-2 text-sm text-red-600">{geoError}</p>}
          <LocationPicker label="Origin" labelValue={origin.label} latValue={origin.lat} lngValue={origin.lng} onChange={setOrigin} />
        </div>
        <LocationPicker label="Destination" labelValue={dest.label} latValue={dest.lat} lngValue={dest.lng} onChange={setDest} />
        <StopsPriceEditor
          origin={origin}
          dest={dest}
          stopovers={stopovers}
          onStopoversChange={setStopovers}
          prices={prices}
          onPricesChange={setPrices}
        />
        <label className={labelClass}>
          Vehicle
          <VehicleSelect
            value={vehicleId}
            onChange={(id, selected) => {
              setVehicleId(id);
              setVehicle(selected ?? null);
            }}
            className={inputClass}
          />
        </label>
        <PlatformFeeNotice vehicleId={vehicleId} />
        <label className={labelClass}>
          Departure time
          <input
            type="datetime-local"
            value={departureTime}
            onChange={(e) => setDepartureTime(e.target.value)}
            required
            className={inputClass}
          />
        </label>
        <div className={labelClass}>
          Seats
          <p className="mt-1 rounded-md bg-gray-50 px-3 py-2 text-sm text-gray-700">
            {vehicle ? `${vehicle.seatCapacity} (set by your vehicle)` : "Choose a vehicle"}
          </p>
        </div>
      </div>
      {refundNotice && (
        <p role="status" className="mt-4 rounded-md bg-yellow-50 px-3 py-2 text-sm text-yellow-800">
          {refundNotice}
        </p>
      )}
      {waiting && (
        <p role="status" className="mt-4 text-sm text-gray-600">
          Waiting for your UPI approval…
        </p>
      )}
      <button
        type="submit"
        disabled={busy || waiting}
        className="mt-6 w-full rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:bg-gray-400"
      >
        {quote ? `Pay ${formatPrice(quote.amount)} and post ride` : "Post ride"}
      </button>
      {payment?.view.status === "CREATED" && payment.view.checkout?.driver === "console" && (
        <button
          type="button"
          disabled={busy || waiting}
          onClick={() => {
            if (!inFlight.current) void settle(() => devPay(payment.view.id));
          }}
          className="mt-2 w-full rounded-md border border-gray-300 px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:text-gray-400"
        >
          Simulate payment (dev)
        </button>
      )}
    </form>
  );
}
