import { type FormEvent, useState } from "react";
import { apiFetch, ApiError } from "../lib/api";
import { buildRouteBody, pairKey, type RidePriceDto, type RideStopDto } from "../lib/stops";
import { LocationPicker, type LocationValue } from "./LocationPicker";
import { StopsPriceEditor } from "./StopsPriceEditor";
import { VehicleSelect } from "./VehicleSelect";

export interface EditableRide {
  id: string;
  originLabel: string;
  originLat: number;
  originLng: number;
  destLabel: string;
  destLat: number;
  destLng: number;
  departureTime: string;
  totalSeats: number;
  estimatedCost: string;
  // Ordered by position; absent only on rides from before stopovers existed.
  stops?: RideStopDto[];
  prices?: RidePriceDto[];
  vehicle?: { vehicleId: string } | null;
}

interface EditRideFormProps {
  ride: EditableRide;
  onSaved: () => void;
  onCancel: () => void;
}

// datetime-local inputs need "YYYY-MM-DDTHH:mm" in local time, not an ISO
// UTC string — same conversion PostRidePage does in reverse on submit.
function toDatetimeLocalValue(isoString: string): string {
  const d = new Date(isoString);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const placeOf = (stop: RideStopDto): LocationValue => ({ label: stop.label, lat: String(stop.lat), lng: String(stop.lng) });

// The form starts from the ride's stops and price grid. Without `stops` it
// falls back to the ride's own endpoints and its single full-trip price.
function seedRoute(ride: EditableRide) {
  const stops = [...(ride.stops ?? [])].sort((a, b) => a.position - b.position);
  if (stops.length < 2) {
    return {
      origin: { label: ride.originLabel, lat: String(ride.originLat), lng: String(ride.originLng) },
      dest: { label: ride.destLabel, lat: String(ride.destLat), lng: String(ride.destLng) },
      stopovers: [] as LocationValue[],
      prices: { [pairKey(0, 1)]: ride.estimatedCost },
    };
  }
  const prices: Record<string, string> = {};
  for (const p of ride.prices ?? []) prices[pairKey(p.fromPosition, p.toPosition)] = p.price;
  return {
    origin: placeOf(stops[0]),
    dest: placeOf(stops[stops.length - 1]),
    stopovers: stops.slice(1, -1).map(placeOf),
    prices,
  };
}

export function EditRideForm({ ride, onSaved, onCancel }: EditRideFormProps) {
  const [seed] = useState(() => seedRoute(ride));
  const [origin, setOrigin] = useState<LocationValue>(seed.origin);
  const [dest, setDest] = useState<LocationValue>(seed.dest);
  const [stopovers, setStopovers] = useState<LocationValue[]>(seed.stopovers);
  const [prices, setPrices] = useState<Record<string, string>>(seed.prices);
  const [departureTime, setDepartureTime] = useState(toDatetimeLocalValue(ride.departureTime));
  const [vehicleId, setVehicleId] = useState(ride.vehicle?.vehicleId ?? "");
  // The seats are the vehicle's capacity: the ride's current count until another
  // vehicle is chosen, then that vehicle's.
  const [seats, setSeats] = useState(ride.totalSeats);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const route = buildRouteBody(origin, dest, stopovers, prices);
    if (!route.ok) {
      setError(route.error);
      return;
    }
    setSaving(true);
    try {
      await apiFetch(`/api/rides/${ride.id}`, {
        method: "PATCH",
        body: {
          ...route.body,
          departureTime: new Date(departureTime).toISOString(),
          // With a vehicle the server sets the seats; without one (only while the
          // vehicle requirement is off) it needs the existing count.
          ...(vehicleId ? { vehicleId } : { totalSeats: ride.totalSeats }),
        },
      });
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong");
      setSaving(false);
    }
  }

  const inputClass =
    "mt-1 block w-full rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500";
  const labelClass = "block text-xs font-medium text-gray-700";

  return (
    <form onSubmit={handleSubmit} className="mt-3 space-y-3 border-t border-gray-100 pt-3">
      {error && (
        <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      )}
      <LocationPicker label="Origin" labelValue={origin.label} latValue={origin.lat} lngValue={origin.lng} onChange={setOrigin} />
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
            setSeats(selected ? selected.seatCapacity : ride.totalSeats);
          }}
          className={inputClass}
        />
      </label>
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
        <p className="mt-1 rounded-md bg-gray-50 px-3 py-1.5 text-sm text-gray-700">{seats} (set by the vehicle)</p>
      </div>
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={saving}
          className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"
        >
          {saving ? "Saving..." : "Save changes"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-100"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
