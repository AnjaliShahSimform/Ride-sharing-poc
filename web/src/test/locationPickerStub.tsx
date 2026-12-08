// Test double for LocationPicker (use with vi.mock): a plain text input plus a
// "Pick <label>" button that selects a fixed place for that field label, so
// tests need neither Photon nor the real combobox.
import type { LocationValue } from "../components/LocationPicker";

export const PLACES: Record<string, LocationValue> = {
  Origin: { label: "Ahmedabad", lat: "23.0225", lng: "72.5714" },
  Destination: { label: "Mumbai", lat: "19.076", lng: "72.8777" },
  "Stop 1": { label: "Vadodara", lat: "22.3072", lng: "73.1812" },
  "Stop 2": { label: "Surat", lat: "21.1702", lng: "72.8311" },
  "Stop 3": { label: "Valsad", lat: "20.5992", lng: "72.9342" },
};

interface StubProps {
  label: string;
  labelValue: string;
  onChange: (next: LocationValue) => void;
}

export function LocationPicker({ label, labelValue, onChange }: StubProps) {
  return (
    <div>
      <label>
        {label}
        <input value={labelValue} onChange={(e) => onChange({ label: e.target.value, lat: "", lng: "" })} />
      </label>
      <button type="button" onClick={() => onChange(PLACES[label])}>
        Pick {label}
      </button>
    </div>
  );
}
