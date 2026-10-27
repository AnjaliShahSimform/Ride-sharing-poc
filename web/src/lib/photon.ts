import type { LocationValue } from "../components/LocationPicker";
import { INDIA_BBOX } from "./indiaBounds";

interface PhotonProperties {
  name?: string;
  street?: string;
  city?: string;
  district?: string;
  county?: string;
  state?: string;
  countrycode?: string;
}

interface PhotonFeature {
  properties?: PhotonProperties;
  geometry?: { coordinates?: [number, number] };
}

// Short, human label such as "Sola Bridge BRTS, Ahmedabad, Gujarat": the
// place's own name, its city (else district, else county) and its state, with
// empty and consecutive-duplicate parts dropped.
function buildLabel(p: PhotonProperties): string {
  const parts = [p.name ?? p.street, p.city ?? p.district ?? p.county, p.state];
  const out: string[] = [];
  for (const part of parts) {
    const text = part?.trim();
    if (text && text !== out[out.length - 1]) out.push(text);
  }
  return out.join(", ");
}

// Photon (komoot's OpenStreetMap geocoder) — free, no API key, sends CORS `*`,
// and built for search-as-you-type. Called directly from the browser, not
// through apiFetch (that helper is for this app's own backend and adds a CSRF
// header that doesn't belong on a third-party GET). `bbox` limits results to
// India's rectangle; the countrycode filter below removes the slivers of
// neighbouring countries the rectangle admits. GeoJSON coordinates are
// [lng, lat]. Throws on a non-OK response or network failure; an AbortError
// from `signal` propagates so callers can ignore it.
export async function searchPhoton(query: string, signal: AbortSignal): Promise<LocationValue[]> {
  const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=5&lang=en&bbox=${INDIA_BBOX}`;
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(`Photon request failed with status ${res.status}`);
  }
  const data = (await res.json()) as { features?: PhotonFeature[] };

  const seen = new Set<string>();
  const places: LocationValue[] = [];
  for (const feature of data.features ?? []) {
    const props = feature.properties;
    const coords = feature.geometry?.coordinates;
    if (!props || props.countrycode !== "IN" || !coords) continue;
    const label = buildLabel(props);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    places.push({ label, lat: String(coords[1]), lng: String(coords[0]) });
  }
  return places;
}
