import { useEffect, useId, useRef } from "react";
import { distanceKm } from "../lib/fare";
import { allPairs, MAX_STOPOVERS, pairKey, remapPriceKeys, suggestPrice } from "../lib/stops";
import { FareHint } from "./FareHint";
import { LocationPicker, type LocationValue } from "./LocationPicker";

interface StopsPriceEditorProps {
  origin: LocationValue;
  dest: LocationValue;
  stopovers: LocationValue[];
  onStopoversChange: (next: LocationValue[]) => void;
  prices: Record<string, string>;
  onPricesChange: (next: Record<string, string>) => void;
}

const emptyLocation: LocationValue = { label: "", lat: "", lng: "" };

function kmBetween(a: LocationValue, b: LocationValue): number | null {
  const values = [a.lat, a.lng, b.lat, b.lng].map((v) => (v.trim() === "" ? NaN : Number(v)));
  if (values.some(Number.isNaN)) return null;
  return distanceKm(values[0], values[1], values[2], values[3]);
}

// The stops between origin and destination (up to 3, each picked by name) and
// one per-seat price for every pair of stops a rider could book. Prices start
// at a suggestion (₹3/km, inside the allowed range); a price the driver typed,
// or one the parent seeded, is never overwritten. The server enforces the real
// rules, including that a longer trip never costs less than one inside it.
export function StopsPriceEditor({
  origin,
  dest,
  stopovers,
  onStopoversChange,
  prices,
  onPricesChange,
}: StopsPriceEditorProps) {
  const baseId = useId();
  // Prices this component filled in itself, by pair: only those may be replaced
  // by a newer suggestion when a stop moves.
  const suggested = useRef<Record<string, string>>({});

  const points = [origin, ...stopovers, dest];
  const pairs = allPairs(points.length);
  const signature = points.map((p) => `${p.lat},${p.lng}`).join("|");

  useEffect(() => {
    let next: Record<string, string> | null = null;
    for (const [i, j] of pairs) {
      const km = kmBetween(points[i], points[j]);
      if (km === null) continue;
      const key = pairKey(i, j);
      const suggestion = suggestPrice(km);
      const current = prices[key];
      if (current === undefined || (current === suggested.current[key] && current !== suggestion)) {
        next ??= { ...prices };
        next[key] = suggestion;
        suggested.current[key] = suggestion;
      }
    }
    if (next) onPricesChange(next);
    // `points` and `pairs` derive from `signature` and the stop count.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, prices]);

  // Adding appends a stopover just before the destination, which moves the
  // destination one position up; the old pairs follow their stops.
  function addStop() {
    const lastBefore = stopovers.length + 1;
    const mapPosition = (p: number) => (p === lastBefore ? p + 1 : p);
    suggested.current = remapPriceKeys(suggested.current, mapPosition);
    onPricesChange(remapPriceKeys(prices, mapPosition));
    onStopoversChange([...stopovers, emptyLocation]);
  }

  function removeStop(index: number) {
    const removed = index + 1;
    const mapPosition = (p: number) => (p === removed ? null : p > removed ? p - 1 : p);
    suggested.current = remapPriceKeys(suggested.current, mapPosition);
    onPricesChange(remapPriceKeys(prices, mapPosition));
    onStopoversChange(stopovers.filter((_, i) => i !== index));
  }

  function changeStop(index: number, next: LocationValue) {
    onStopoversChange(stopovers.map((stop, i) => (i === index ? next : stop)));
  }

  function nameOf(position: number): string {
    const place = points[position];
    if (place.label.trim() !== "") return place.label;
    if (position === 0) return "Origin";
    if (position === points.length - 1) return "Destination";
    return `Stop ${position}`;
  }

  const inputClass =
    "block w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500";

  return (
    <div className="space-y-4">
      {stopovers.map((stop, index) => (
        <div key={index} className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <LocationPicker
              label={`Stop ${index + 1}`}
              labelValue={stop.label}
              latValue={stop.lat}
              lngValue={stop.lng}
              onChange={(next) => changeStop(index, next)}
            />
          </div>
          <button
            type="button"
            onClick={() => removeStop(index)}
            aria-label={`Remove stop ${index + 1}`}
            className="shrink-0 rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-700 hover:bg-gray-100"
          >
            Remove
          </button>
        </div>
      ))}
      {stopovers.length < MAX_STOPOVERS && (
        <button type="button" onClick={addStop} className="text-sm font-medium text-blue-600 hover:underline">
          Add stop
        </button>
      )}
      <div className="space-y-3">
        {pairs.map(([i, j]) => {
          const key = pairKey(i, j);
          const id = `${baseId}-${key}`;
          const label = stopovers.length === 0 ? "Price per seat (₹)" : `${nameOf(i)} → ${nameOf(j)}`;
          return (
            <div key={key}>
              <label htmlFor={id} className="block text-sm font-medium text-gray-700">
                {label}
              </label>
              <div className="mt-1 flex items-center gap-2">
                {stopovers.length > 0 && <span className="text-sm text-gray-500">₹</span>}
                <input
                  id={id}
                  type="text"
                  inputMode="decimal"
                  value={prices[key] ?? ""}
                  onChange={(e) => onPricesChange({ ...prices, [key]: e.target.value })}
                  className={inputClass}
                />
              </div>
              <div className="mt-1">
                <FareHint
                  originLat={points[i].lat}
                  originLng={points[i].lng}
                  destLat={points[j].lat}
                  destLng={points[j].lng}
                  fare={prices[key] ?? ""}
                />
              </div>
            </div>
          );
        })}
        {stopovers.length > 0 && (
          <p className="text-xs text-gray-500">
            A longer trip should not cost less than a trip inside it. Each price is per seat.
          </p>
        )}
      </div>
    </div>
  );
}
