import type { LocationValue } from "../components/LocationPicker";

const STORAGE_KEY = "recentPlaces";
const MAX_RECENT = 5;

// Per-browser convenience only: every storage access is wrapped in try/catch
// (private windows, blocked site data or a full quota make it throw), and the
// picker works the same without it.
export function getRecentPlaces(): LocationValue[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (p): p is LocationValue =>
          !!p &&
          typeof p.label === "string" &&
          typeof p.lat === "string" &&
          typeof p.lng === "string" &&
          // Older versions stored geolocation fixes; those go stale, so hide them.
          p.label !== "Current location",
      )
      .slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

export function addRecentPlace(place: LocationValue): void {
  try {
    const rest = getRecentPlaces().filter((p) => p.lat !== place.lat || p.lng !== place.lng);
    const next = [place, ...rest].slice(0, MAX_RECENT);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable — recents are a nicety, not a requirement.
  }
}
