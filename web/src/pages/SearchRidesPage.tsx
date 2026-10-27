import { type FormEvent, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch, ApiError } from "../lib/api";
import { useCurrentUser } from "../hooks/useCurrentUser";
import { LocationPicker, type LocationValue } from "../components/LocationPicker";
import { fareLabel } from "../lib/fare";

interface RideResult {
  id: string;
  originLabel: string;
  destLabel: string;
  departureTime: string;
  totalSeats: number;
  seatsAvailable: number;
  estimatedCost: string;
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

  async function handleBook(rideId: string) {
    if (bookingInProgress) {
      return;
    }
    setBookError(null);
    setBookSuccess(null);
    setBookingInProgress(rideId);
    try {
      const booking = await apiFetch<{ costShare: string }>(`/api/rides/${rideId}/bookings`, { method: "POST" });
      await queryClient.invalidateQueries({ queryKey: ["rides", "search"] });
      setBookSuccess(`Booked! Your share: ₹${booking.costShare}`);
    } catch (err) {
      setBookError(err instanceof ApiError ? err.message : "Something went wrong");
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
                    <p className="font-medium text-gray-900">
                      {ride.originLabel} → {ride.destLabel}
                    </p>
                    <p className="mt-1 text-sm text-gray-500">
                      {new Date(ride.departureTime).toLocaleString()} · {ride.seatsAvailable}/{ride.totalSeats} seats
                    </p>
                    <p className="mt-0.5 text-sm text-gray-700">{fareLabel(ride.estimatedCost, ride.totalSeats)}</p>
                    {typeof ride.pickupDistanceKm === "number" && typeof ride.dropDistanceKm === "number" && (
                      <p className="mt-0.5 text-xs text-gray-500">
                        {ride.pickupDistanceKm} km from your pickup · {ride.dropDistanceKm} km from your drop
                      </p>
                    )}
                  </div>
                  {isRider && (
                    <button
                      onClick={() => handleBook(ride.id)}
                      disabled={bookingInProgress === ride.id}
                      className="shrink-0 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-300"
                    >
                      {bookingInProgress === ride.id ? "Booking..." : "Book"}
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
