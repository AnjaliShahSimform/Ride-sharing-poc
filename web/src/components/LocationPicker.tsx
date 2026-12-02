import { useEffect, useId, useRef, useState } from "react";
import { searchPhoton } from "../lib/photon";
import { addRecentPlace, getRecentPlaces } from "../lib/recentPlaces";

export interface LocationValue {
  label: string;
  lat: string;
  lng: string;
}

interface LocationPickerProps {
  label: string;
  labelValue: string;
  latValue: string;
  lngValue: string;
  onChange: (next: LocationValue) => void;
  required?: boolean;
  // Opt-in extras (the search page turns them on; PostRidePage, the other
  // user of this picker, keeps the plain one).
  showCurrentLocation?: boolean;
  showRecent?: boolean;
}

type Status = "idle" | "loading" | "ok" | "empty" | "error";

const MIN_QUERY_LENGTH = 3;
const DEBOUNCE_MS = 400;

export function LocationPicker({
  label,
  labelValue,
  latValue,
  lngValue,
  onChange,
  required,
  showCurrentLocation = false,
  showRecent = false,
}: LocationPickerProps) {
  const [suggestions, setSuggestions] = useState<LocationValue[]>([]);
  const [status, setStatus] = useState<Status>("idle");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [recents, setRecents] = useState<LocationValue[]>([]);
  const [locating, setLocating] = useState(false);
  const [geoError, setGeoError] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const labelValueRef = useRef(labelValue);
  labelValueRef.current = labelValue;
  const baseId = useId();
  const inputId = `${baseId}-input`;
  const listId = `${baseId}-list`;

  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      abortRef.current?.abort();
    };
  }, []);

  // Close the list when the user clicks anywhere outside this picker.
  useEffect(() => {
    function onDocumentMouseDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onDocumentMouseDown);
    return () => document.removeEventListener("mousedown", onDocumentMouseDown);
  }, []);

  function cancelPendingSearch() {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    abortRef.current?.abort();
  }

  const showingRecents = showRecent && labelValue.trim() === "" && recents.length > 0;
  const options = showingRecents ? recents : suggestions;
  const dropdownVisible = open && (showingRecents || status !== "idle");

  function handleInputChange(text: string) {
    // Typing invalidates any previously selected coordinates — a stale
    // lat/lng paired with new free-text would silently search the wrong
    // place.
    onChange({ label: text, lat: "", lng: "" });
    setSuggestions([]);
    setActiveIndex(-1);
    setGeoError(null);
    setOpen(true);
    cancelPendingSearch();

    if (text.trim().length < MIN_QUERY_LENGTH) {
      setStatus("idle");
      return;
    }

    setStatus("loading");
    timeoutRef.current = setTimeout(() => {
      const controller = new AbortController();
      abortRef.current = controller;
      searchPhoton(text.trim(), controller.signal)
        .then((places) => {
          setSuggestions(places);
          setStatus(places.length > 0 ? "ok" : "empty");
        })
        .catch((err: unknown) => {
          // A superseded request is aborted on purpose — not an error.
          if (err instanceof DOMException && err.name === "AbortError") return;
          setStatus("error");
        });
    }, DEBOUNCE_MS);
  }

  function handleSelect(place: LocationValue, remember = true) {
    cancelPendingSearch();
    onChange(place);
    if (showRecent && remember) addRecentPlace(place);
    setSuggestions([]);
    setStatus("idle");
    setActiveIndex(-1);
    setOpen(false);
    setGeoError(null);
  }

  function handleFocus() {
    setOpen(true);
    if (showRecent) setRecents(getRecentPlaces());
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      setOpen(false);
      return;
    }
    if (!dropdownVisible) {
      if (e.key === "ArrowDown" && options.length > 0) {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (e.key === "ArrowDown" && options.length > 0) {
      e.preventDefault();
      setActiveIndex((i) => (i + 1) % options.length);
    } else if (e.key === "ArrowUp" && options.length > 0) {
      e.preventDefault();
      setActiveIndex((i) => (i <= 0 ? options.length - 1 : i - 1));
    } else if (e.key === "Enter") {
      // Only swallow Enter when it actually selects an option; otherwise
      // (still searching, no results, error, nothing highlighted) it behaves
      // normally so the form can still be submitted from the keyboard.
      const chosen = activeIndex >= 0 ? options[activeIndex] : undefined;
      if (chosen) {
        e.preventDefault();
        handleSelect(chosen);
      }
    }
  }

  function useMyLocation() {
    setGeoError(null);
    if (!navigator.geolocation) {
      setGeoError("Your browser doesn't support location access.");
      return;
    }
    setLocating(true);
    const textAtClick = labelValueRef.current;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false);
        // The user typed or picked something while the fix was pending — keep theirs.
        if (labelValueRef.current !== textAtClick) return;
        // Not remembered: a position fix goes stale, so "Current location" in
        // Recent would later search from the wrong place.
        handleSelect(
          {
            label: "Current location",
            lat: String(pos.coords.latitude),
            lng: String(pos.coords.longitude),
          },
          false,
        );
      },
      () => {
        setLocating(false);
        setGeoError("Couldn't get your location. Search for it below.");
      },
      { timeout: 10000 },
    );
  }

  const optionId = (i: number) => `${baseId}-option-${i}`;

  return (
    <div
      ref={rootRef}
      className="relative"
      // Close when focus leaves the whole picker (Tab / Shift+Tab out), so
      // the list can't stay open over the next field. Focus moving between
      // the input and the picker's own button stays inside and keeps it open.
      onBlur={(e) => {
        if (!rootRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <label htmlFor={inputId} className="block text-sm font-medium text-gray-700">
        {label}
      </label>
      <div className="mt-1 flex gap-2">
        <input
          id={inputId}
          value={labelValue}
          onChange={(e) => handleInputChange(e.target.value)}
          onFocus={handleFocus}
          onKeyDown={handleKeyDown}
          required={required}
          autoComplete="off"
          role="combobox"
          aria-expanded={dropdownVisible}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={dropdownVisible && activeIndex >= 0 ? optionId(activeIndex) : undefined}
          className="block min-w-0 w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
        />
        {showCurrentLocation && (
          <button
            type="button"
            onClick={useMyLocation}
            disabled={locating}
            className="shrink-0 rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-60"
          >
            {locating ? "Locating…" : "Use my location"}
          </button>
        )}
      </div>
      {geoError && (
        <p role="alert" className="mt-1 text-xs text-red-600">
          {geoError}
        </p>
      )}
      {/* Hidden fields so a parent form's "has a real location been picked?"
          check has something concrete to read, same as before this
          component existed. */}
      <input type="hidden" value={latValue} />
      <input type="hidden" value={lngValue} />
      {dropdownVisible && (
        <div className="absolute z-10 mt-1 w-full rounded-md border border-gray-200 bg-white shadow-lg">
          {showingRecents && <p className="px-3 pt-2 text-xs font-medium uppercase text-gray-500">Recent</p>}
          {!showingRecents && status === "loading" && (
            <p role="status" className="px-3 py-2 text-sm text-gray-500">
              Searching…
            </p>
          )}
          {!showingRecents && status === "empty" && (
            <p role="status" className="px-3 py-2 text-sm text-gray-500">
              No places found
            </p>
          )}
          {!showingRecents && status === "error" && (
            <p role="alert" className="px-3 py-2 text-sm text-red-600">
              Couldn't reach the map service. Try again.
            </p>
          )}
          {options.length > 0 && (
            <ul id={listId} role="listbox" aria-label={`${label} suggestions`}>
              {options.map((place, i) => (
                <li
                  key={`${place.label}|${place.lat},${place.lng}`}
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === activeIndex}
                  // mousedown (not click) so selection lands before the input
                  // blurs, and preventDefault keeps focus in the input.
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleSelect(place);
                  }}
                  onMouseEnter={() => setActiveIndex(i)}
                  className={`cursor-pointer px-3 py-2 text-sm text-gray-700 ${i === activeIndex ? "bg-gray-100" : ""}`}
                >
                  {place.label}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
