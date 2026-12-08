import { fareRange } from "./fare";
import type { LocationValue } from "../components/LocationPicker";

// Shapes of GET /api/rides/mine's `stops` and `prices`. A ride's stops are
// numbered by position: origin 0, stopovers 1..k, destination k+1.
export interface RideStopDto {
  id: string;
  position: number;
  label: string;
  lat: number;
  lng: number;
}

export interface RidePriceDto {
  rideId: string;
  fromPosition: number;
  toPosition: number;
  price: string;
}

export const MAX_STOPOVERS = 3;

const SUGGESTED_RATE_PER_KM = 3; // ₹ per km, a starting point only

// Every ordered pair i<j of `stopCount` stops: the stretches a rider can book.
export function allPairs(stopCount: number): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < stopCount; i++) {
    for (let j = i + 1; j < stopCount; j++) pairs.push([i, j]);
  }
  return pairs;
}

export function pairKey(i: number, j: number): string {
  return `${i}-${j}`;
}

// A starting price for a stretch: ₹3/km in whole rupees, kept inside the range
// the server will accept for that distance.
export function suggestPrice(km: number): string {
  const { min, max } = fareRange(km);
  const raw = Math.round(km * SUGGESTED_RATE_PER_KM);
  return String(Math.min(max, Math.max(min, raw)));
}

// Re-keys a price map after stops were added or removed. `mapPosition` gives a
// position's new number, or null when that stop is gone (its pairs are dropped).
export function remapPriceKeys(
  prices: Record<string, string>,
  mapPosition: (position: number) => number | null,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, price] of Object.entries(prices)) {
    const [from, to] = key.split("-").map(Number);
    const newFrom = mapPosition(from);
    const newTo = mapPosition(to);
    if (newFrom !== null && newTo !== null) next[pairKey(newFrom, newTo)] = price;
  }
  return next;
}

export type RouteBodyResult = { ok: true; body: Record<string, unknown> } | { ok: false; error: string };

const hasCoords = (place: LocationValue) => place.lat.trim() !== "" && place.lng.trim() !== "";

// The route-and-price part of the POST/PATCH ride body. No stopovers: the old
// shape with a single `estimatedCost` (the per-seat price of the whole trip).
// Stopovers: the intermediate stops and the full price grid, and no
// `estimatedCost` (the server derives it). The server re-validates all of it.
export function buildRouteBody(
  origin: LocationValue,
  dest: LocationValue,
  stopovers: LocationValue[],
  prices: Record<string, string>,
): RouteBodyResult {
  if (!hasCoords(origin) || !hasCoords(dest)) {
    return { ok: false, error: "Select a location from the dropdown for both origin and destination." };
  }
  if (stopovers.some((stop) => !hasCoords(stop))) {
    return { ok: false, error: "Select a location from the dropdown for every stop, or remove the empty ones." };
  }
  const pairs = allPairs(stopovers.length + 2);
  if (pairs.some(([i, j]) => (prices[pairKey(i, j)] ?? "").trim() === "")) {
    return { ok: false, error: "Enter a price per seat for every stretch." };
  }

  const route = {
    originLabel: origin.label,
    originLat: Number(origin.lat),
    originLng: Number(origin.lng),
    destLabel: dest.label,
    destLat: Number(dest.lat),
    destLng: Number(dest.lng),
  };
  if (stopovers.length === 0) {
    return { ok: true, body: { ...route, estimatedCost: prices[pairKey(0, 1)].trim() } };
  }
  return {
    ok: true,
    body: {
      ...route,
      stopovers: stopovers.map((s) => ({ label: s.label, lat: Number(s.lat), lng: Number(s.lng) })),
      prices: pairs.map(([i, j]) => ({ fromPosition: i, toPosition: j, price: prices[pairKey(i, j)].trim() })),
    },
  };
}
