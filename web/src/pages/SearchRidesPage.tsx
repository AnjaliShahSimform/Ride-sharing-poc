import { type FormEvent, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch, ApiError } from "../lib/api";
import { useCurrentUser } from "../hooks/useCurrentUser";
import { LocationPicker, type LocationValue } from "../components/LocationPicker";
import { formatPrice, seatsText } from "../lib/fare";

interface RideStop {
  id: string;
  position: number;
  label: string;
}

interface RideResult {
  id: string;
  originLabel: string;
  destLabel: string;
  departureTime: string;
  totalSeats: number;
  seatsAvailable: number;
  // Full-trip price per seat; the card shows the matched stretch's unitPrice.
  estimatedCost: string;
  // The fields below are absent from results an older server cached before
  // stops existed (for up to a minute after a deploy): every use is guarded.
  stops?: RideStop[];
  // The stops the rider's pickup and drop matched, the per-seat price of that
  // stretch and how many seats are free on it.
  fromStop?: RideStop;
  toStop?: RideStop;
  unitPrice?: string;
  seatsFree?: number;
  // Straight-line distances from the searched pickup / drop, added by the
  // backend search; optional so an older cached response still renders.
  pickupDistanceKm?: number;
  dropDistanceKm?: number;
}

interface SubmittedParams {
  originLat: string;
  originLng: string;
  destLat: string;
  destLng: string;
  // Absent when no travel date was picked: the search is then route-only.
  earliestDeparture?: string;
  latestDeparture?: string;
  seats: string;
}

const MIN_SEATS = 1;
const MAX_SEATS = 8;

// The ride's stops strictly between the matched pickup and drop, as "A, B"
// ("" when there are none).
function viaStops(ride: RideResult): string {
  const { fromStop, toStop } = ride;
  if (!fromStop || !toStop) {
    return "";
  }
  return (ride.stops ?? [])
    .filter((stop) => stop.position > fromStop.position && stop.position < toStop.position)
    .map((stop) => stop.label)
    .join(", ");
}

const emptyLocation: LocationValue = { label: "", lat: "", lng: "" };

export function SearchRidesPage() {
  const [origin, setOrigin] = useState<LocationValue>(emptyLocation);
  const [dest, setDest] = useState<LocationValue>(emptyLocation);
  const [date, setDate] = useState("");
  const [seats, setSeats] = useState(MIN_SEATS);
  const [submitted, setSubmitted] = useState<SubmittedParams | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const queryClient = useQueryClient();
  const { data: currentUser } = useCurrentUser();
  const isRider = currentUser?.user.roles.includes("RIDER") ?? false;
  const [bookError, setBookError] = useState<string | null>(null);
  const [bookSuccess, setBookSuccess] = useState<string | null>(null);
  const [bookingInProgress, setBookingInProgress] = useState<string | null>(null);

  // The seat count the displayed results were searched with. The stepper can
  // move afterwards, but the cards (seats left, price) describe this number.
  const searchedSeats = Number(submitted?.seats ?? MIN_SEATS);

  async function handleBook(ride: RideResult) {
    if (bookingInProgress || !ride.fromStop || !ride.toStop) {
      return;
    }
    setBookError(null);
    setBookSuccess(null);
    setBookingInProgress(ride.id);
    try {
      // expectedPrice is the per-seat price the rider saw; the server rejects
      // the booking with a 409 if it changed, and computes the total itself.
      const booking = await apiFetch<{ seats: number; price: string }>(`/api/rides/${ride.id}/bookings`, {
        method: "POST",
        body: { seats: searchedSeats, fromStopId: ride.fromStop.id, toStopId: ride.toStop.id, expectedPrice: ride.unitPrice },
      });
      await queryClient.invalidateQueries({ queryKey: ["rides", "search"] });
      setBookSuccess(`Booked! ${seatsText(booking.seats)} · ${formatPrice(booking.price)} total`);
    } catch (err) {
      setBookError(err instanceof ApiError ? err.message : "Something went wrong");
      // A 409 means the results are stale (price, seats or route changed).
      await queryClient.invalidateQueries({ queryKey: ["rides", "search"] });
    } finally {
      setBookingInProgress(null);
    }
  }

  const { data, isLoading, isError, error } = useQuery<RideResult[]>({
    queryKey: ["rides", "search", submitted],
    queryFn: () => apiFetch(`/api/rides/search?${new URLSearchParams(submitted as unknown as Record<string, string>).toString()}`),
    enabled: submitted !== null,
    retry: false,
  });

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    if (!origin.lat || !origin.lng || !dest.lat || !dest.lng) {
      setFormError("Select a location from the dropdown for both origin and destination.");
      return;
    }
    // An optional single calendar date, expanded to its full local day
    // (midnight to midnight) and converted to UTC — the backend takes an exact
    // earliest/latest departure range. With no date, neither is sent and the
    // search covers every upcoming ride on the route.
    setSubmitted({
      originLat: origin.lat,
      originLng: origin.lng,
      destLat: dest.lat,
      destLng: dest.lng,
      seats: String(seats),
      ...(date && {
        earliestDeparture: new Date(`${date}T00:00:00`).toISOString(),
        latestDeparture: new Date(`${date}T23:59:59.999`).toISOString(),
      }),
    });
  }

  const inputClass =
    "mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500";
  const labelClass = "block text-sm font-medium text-gray-700";

  const stepperButtonClass =
    "flex h-9 w-9 items-center justify-center rounded-md border border-gray-300 text-lg text-gray-700 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-40";

  return (
    <div>
      <h1 className="mb-6 text-2xl font-semibold text-gray-900">Search rides</h1>
      <form onSubmit={handleSubmit} className="rounded-xl bg-white p-4 shadow-sm sm:p-8">
        {formError && (
          <p role="alert" className="mb-4 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
            {formError}
          </p>
        )}
        <div className="space-y-4">
          <LocationPicker
            label="Leaving from"
            labelValue={origin.label}
            latValue={origin.lat}
            lngValue={origin.lng}
            onChange={setOrigin}
            showCurrentLocation
            showRecent
          />
          <LocationPicker
            label="Going to"
            labelValue={dest.label}
            latValue={dest.lat}
            lngValue={dest.lng}
            onChange={setDest}
            showRecent
          />
          <div className="flex items-start gap-3">
            <label className={`${labelClass} min-w-0 flex-1`}>
              Date <span className="font-normal text-gray-500">(optional)</span>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={inputClass} />
              <span className="mt-1 block text-xs font-normal text-gray-500">Leave empty to see all upcoming rides.</span>
            </label>
            <div className="shrink-0">
              <span id="seats-label" className={labelClass}>
                Seats
              </span>
              <div role="group" aria-labelledby="seats-label" className="mt-1 flex items-center gap-2">
                <button
                  type="button"
                  aria-label="Fewer seats"
                  onClick={() => setSeats((n) => Math.max(MIN_SEATS, n - 1))}
                  disabled={seats <= MIN_SEATS}
                  className={stepperButtonClass}
                >
                  −
                </button>
                <span aria-live="polite" className="w-5 text-center text-sm font-medium text-gray-900">
                  {seats}
                </span>
                <button
                  type="button"
                  aria-label="More seats"
                  onClick={() => setSeats((n) => Math.min(MAX_SEATS, n + 1))}
                  disabled={seats >= MAX_SEATS}
                  className={stepperButtonClass}
                >
                  +
                </button>
              </div>
            </div>
          </div>
        </div>
        <button
          type="submit"
          className="mt-6 w-full rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700"
        >
          Search
        </button>
      </form>

      <div className="mt-6">
        {isLoading && <p className="text-sm text-gray-500">Searching...</p>}
        {isError && (
          <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
            {error instanceof ApiError ? error.message : "Search failed"}
          </p>
        )}
        {data && data.length === 0 && <p className="text-sm text-gray-500">No rides match your search.</p>}
        {data && data.length > 0 && (
          <>
            {bookError && (
              <p role="alert" className="mb-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
                {bookError}
              </p>
            )}
            {bookSuccess && (
              <p className="mb-3 rounded-md bg-green-50 px-3 py-2 text-sm text-green-700">{bookSuccess}</p>
            )}
            <h2 className="mb-3 text-sm font-medium text-gray-700">
              {data.length} {data.length === 1 ? "ride" : "rides"} · nearest first
            </h2>
            <ul className="space-y-3">
              {data.map((ride) => (
                <li key={ride.id} className="flex items-center justify-between gap-3 rounded-xl bg-white p-4 shadow-sm">
                  <div className="min-w-0">
                    <p className="text-gray-900">
                      <span className="font-medium">
                        {ride.fromStop?.label ?? ride.originLabel} → {ride.toStop?.label ?? ride.destLabel}
                      </span>
                      {ride.unitPrice !== undefined && <> · {formatPrice(ride.unitPrice)} per seat</>} ·{" "}
                      {seatsText(ride.seatsFree ?? ride.seatsAvailable)} left
                    </p>
                    {viaStops(ride) && <p className="mt-0.5 text-sm text-gray-500">via {viaStops(ride)}</p>}
                    <p className="mt-1 text-sm text-gray-500">
                      Departs {ride.originLabel} at {new Date(ride.departureTime).toLocaleString()}
                    </p>
                    {typeof ride.pickupDistanceKm === "number" && typeof ride.dropDistanceKm === "number" && (
                      <p className="mt-0.5 text-xs text-gray-500">
                        {ride.pickupDistanceKm} km from your pickup · {ride.dropDistanceKm} km from your drop
                      </p>
                    )}
                  </div>
                  {isRider && ride.fromStop && ride.toStop && ride.unitPrice !== undefined && (
                    <button
                      onClick={() => handleBook(ride)}
                      disabled={bookingInProgress === ride.id}
                      className="shrink-0 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-300"
                    >
                      {bookingInProgress === ride.id
                        ? "Booking..."
                        : `Book ${seatsText(searchedSeats)} · ${formatPrice(Number(ride.unitPrice) * searchedSeats)}`}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
