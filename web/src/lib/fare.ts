// The price rule the API enforces (src/lib/fare.ts), applied per seat to each
// pair of stops, repeated here only to show the allowed range while the driver
// fills in the form — this package shares
// no imports with the backend, so change both together. The server is the
// authority: it re-checks on submit and its message names the allowed range.
const MIN_RATE_PER_KM = 1; // ₹ per km
const MAX_RATE_PER_KM = 10; // ₹ per km
const MIN_FARE = 10; // ₹
const MAX_FARE = 50_000; // ₹
const SHORT_RIDE_MAX_FARE = 200; // ₹

const EARTH_RADIUS_KM = 6371;

// Great-circle (haversine) distance in km.
export function distanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function fareRange(distance: number): { min: number; max: number } {
  const min = Math.max(MIN_FARE, Math.ceil(distance * MIN_RATE_PER_KM));
  const max = Math.min(MAX_FARE, Math.max(SHORT_RIDE_MAX_FARE, Math.floor(distance * MAX_RATE_PER_KM)));
  return { min, max };
}

export function formatRupees(amount: number): string {
  return `₹${amount.toLocaleString("en-IN")}`;
}

// Money as shown to people: whole rupees without decimals ("₹760"), anything
// else with two ("₹380.50"). Takes the API's decimal strings or numbers. Display
// only: the server computes every amount that is actually charged.
export function formatPrice(amount: number | string): string {
  const value = Math.round(Number(amount) * 100) / 100;
  if (Number.isNaN(value)) {
    return "";
  }
  return `₹${value.toLocaleString("en-IN", {
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

// "1 seat", "2 seats".
export function seatsText(count: number): string {
  return `${count} ${count === 1 ? "seat" : "seats"}`;
}
