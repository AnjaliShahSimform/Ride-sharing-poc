import { Prisma } from "@prisma/client";
import { distanceKm, fareRange, formatRupees } from "./fare";

// Pure rules for a ride's per-seat price grid. A ride with n+1 stops (origin,
// 0-3 stopovers, destination; positions 0..n) carries one price for every
// ordered pair i < j. No database access here, so the unit tests can cover it.

export interface StopPoint {
  label: string;
  lat: number;
  lng: number;
}

export interface PairPrice {
  fromPosition: number;
  toPosition: number;
  price: string;
}

export interface PriceIssue {
  message: string;
  pair?: [number, number];
}

// The one format for a price or fare string: digits, up to 2 decimal places.
export const PRICE_FORMAT = /^\d+(\.\d{1,2})?$/;

// Every i<j pair of `stopCount` stops, ordered by from then to.
export function allPairs(stopCount: number): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  for (let from = 0; from < stopCount; from++) {
    for (let to = from + 1; to < stopCount; to++) {
      pairs.push([from, to]);
    }
  }
  return pairs;
}

const key = (from: number, to: number) => `${from}-${to}`;

// Empty when the grid is valid. Issues carry the pair they are about, and their
// messages name the pair by its stop labels (the 400's `details` is flattened
// to the first path segment, so the message is what tells the driver which
// price to fix).
export function checkPrices(stops: StopPoint[], prices: PairPrice[]): PriceIssue[] {
  const issues: PriceIssue[] = [];
  const name = (from: number, to: number) => `${stops[from].label} → ${stops[to].label}`;
  const last = stops.length - 1;

  // 1. Structure: every submitted price must be a distinct, forward, in-range pair.
  const seen = new Map<string, PairPrice>();
  for (const p of prices) {
    const pair: [number, number] = [p.fromPosition, p.toPosition];
    if (!Number.isInteger(p.fromPosition) || !Number.isInteger(p.toPosition) || p.toPosition <= p.fromPosition) {
      issues.push({ pair, message: `Price for stop ${p.fromPosition} → ${p.toPosition} is invalid: the end must come after the start` });
      continue;
    }
    if (p.fromPosition < 0 || p.toPosition > last) {
      issues.push({ pair, message: `Price for stop ${p.fromPosition} → ${p.toPosition} is beyond the last stop (${last})` });
      continue;
    }
    const k = key(p.fromPosition, p.toPosition);
    if (seen.has(k)) {
      issues.push({ pair, message: `Duplicate price for ${name(p.fromPosition, p.toPosition)}` });
      continue;
    }
    seen.set(k, p);
  }

  // 2. Completeness: exactly one price for every pair.
  for (const [from, to] of allPairs(stops.length)) {
    if (!seen.has(key(from, to))) {
      issues.push({ pair: [from, to], message: `Missing price for ${name(from, to)}` });
    }
  }

  // 3. Format, then the fare band for that pair's own straight-line distance.
  const valid = new Map<string, Prisma.Decimal>();
  for (const [k, p] of seen) {
    const { fromPosition: from, toPosition: to } = p;
    if (!PRICE_FORMAT.test(p.price)) {
      issues.push({ pair: [from, to], message: `Price for ${name(from, to)} must be a decimal with up to 2 places` });
      continue;
    }
    const fare = Number(p.price);
    const km = distanceKm(stops[from].lat, stops[from].lng, stops[to].lat, stops[to].lng);
    const { min, max } = fareRange(km);
    if (fare < min || fare > max) {
      issues.push({
        pair: [from, to],
        message: `Price ${formatRupees(fare)} is too ${fare < min ? "low" : "high"} for ${name(from, to)} (~${Math.round(km)} km, allowed ${formatRupees(min)}–${formatRupees(max)})`,
      });
      continue;
    }
    valid.set(k, new Prisma.Decimal(p.price));
  }

  // 4. Monotonic: a trip never costs less than a trip it contains. Compared as
  // Decimals, never floats. Reported on the longer trip.
  for (const [outerKey, outer] of valid) {
    const [oFrom, oTo] = outerKey.split("-").map(Number);
    for (const [innerKey, inner] of valid) {
      if (innerKey === outerKey) continue;
      const [iFrom, iTo] = innerKey.split("-").map(Number);
      if (oFrom <= iFrom && iTo <= oTo && outer.lessThan(inner)) {
        issues.push({
          pair: [oFrom, oTo],
          message: `Price for ${name(oFrom, oTo)} (${formatRupees(outer.toNumber())}) is less than the price for ${name(iFrom, iTo)} (${formatRupees(inner.toNumber())}), which it contains`,
        });
      }
    }
  }

  return issues;
}
