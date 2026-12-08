import { describe, expect, it } from "vitest";
import { allPairs, checkPrices, type PairPrice, type StopPoint } from "../../src/lib/routePricing";

const stops: StopPoint[] = [
  { label: "Ahmedabad", lat: 23.0225, lng: 72.5714 },
  { label: "Vadodara", lat: 22.3072, lng: 73.1812 },
  { label: "Surat", lat: 21.1702, lng: 72.8311 },
  { label: "Mumbai", lat: 19.076, lng: 72.8777 },
];

function grid(overrides: Record<string, string> = {}): PairPrice[] {
  const base: Record<string, string> = {
    "0-1": "150.00",
    "0-2": "300.00",
    "0-3": "600.00",
    "1-2": "200.00",
    "1-3": "500.00",
    "2-3": "300.00",
  };
  return allPairs(4).map(([fromPosition, toPosition]) => ({
    fromPosition,
    toPosition,
    price: overrides[`${fromPosition}-${toPosition}`] ?? base[`${fromPosition}-${toPosition}`],
  }));
}

describe("allPairs", () => {
  it("lists every i<j pair, ordered by from then to", () => {
    expect(allPairs(4)).toEqual([
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 2],
      [1, 3],
      [2, 3],
    ]);
  });

  it("has a single pair for a two-stop ride", () => {
    expect(allPairs(2)).toEqual([[0, 1]]);
  });
});

describe("checkPrices", () => {
  it("accepts a full, in-band, monotonic grid", () => {
    expect(checkPrices(stops, grid())).toEqual([]);
  });

  it("flags a missing pair", () => {
    const issues = checkPrices(stops, grid().filter((p) => !(p.fromPosition === 1 && p.toPosition === 2)));
    expect(issues).toHaveLength(1);
    expect(issues[0].pair).toEqual([1, 2]);
    expect(issues[0].message).toContain("Vadodara");
    expect(issues[0].message).toContain("Surat");
  });

  it("flags a duplicate pair", () => {
    const issues = checkPrices(stops, [...grid(), { fromPosition: 0, toPosition: 1, price: "150.00" }]);
    expect(issues.map((i) => i.pair)).toContainEqual([0, 1]);
    expect(issues.some((i) => /duplicate/i.test(i.message))).toBe(true);
  });

  it("flags a pair whose toPosition is not after its fromPosition", () => {
    const issues = checkPrices(stops, [...grid(), { fromPosition: 2, toPosition: 2, price: "100.00" }]);
    expect(issues.map((i) => i.pair)).toContainEqual([2, 2]);
  });

  it("flags a pair beyond the last stop", () => {
    const issues = checkPrices(stops, [...grid(), { fromPosition: 2, toPosition: 4, price: "100.00" }]);
    expect(issues.map((i) => i.pair)).toContainEqual([2, 4]);
  });

  it("flags a backwards pair as an unknown extra", () => {
    const issues = checkPrices(stops, [...grid(), { fromPosition: 3, toPosition: 1, price: "100.00" }]);
    expect(issues.map((i) => i.pair)).toContainEqual([3, 1]);
  });

  it("flags a price below the allowed range for that pair, naming the range", () => {
    // Ahmedabad -> Vadodara is ~100 km, so the floor is about 100 rupees.
    const issues = checkPrices(stops, grid({ "0-1": "20.00" }));
    expect(issues).toHaveLength(1);
    expect(issues[0].pair).toEqual([0, 1]);
    expect(issues[0].message).toContain("too low");
    expect(issues[0].message).toMatch(/allowed ₹\d[\d,]*–₹\d[\d,]*/);
  });

  it("flags a price above the allowed range for that pair, naming the range", () => {
    const issues = checkPrices(stops, grid({ "0-1": "5000.00" }));
    expect(issues).toHaveLength(1);
    expect(issues[0].pair).toEqual([0, 1]);
    expect(issues[0].message).toContain("too high");
    expect(issues[0].message).toMatch(/allowed ₹\d[\d,]*–₹\d[\d,]*/);
  });

  it("flags a longer trip priced below a trip it contains", () => {
    // 0->3 (500) is in band on its own but below 0->1 (900) and 0->2 (950).
    const issues = checkPrices(stops, grid({ "0-1": "900.00", "0-2": "950.00", "0-3": "500.00" }));
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.every((i) => i.pair?.[0] === 0 && i.pair?.[1] === 3)).toBe(true);
    expect(issues[0].message).toMatch(/less than/i);
  });

  it("accepts equal prices for nested trips", () => {
    expect(checkPrices(stops, grid({ "0-2": "250.00", "1-2": "250.00" }))).toEqual([]);
  });

  it("flags a malformed price", () => {
    const issues = checkPrices(stops, grid({ "2-3": "abc" }));
    expect(issues.map((i) => i.pair)).toContainEqual([2, 3]);
  });

  it("works for a two-stop ride", () => {
    const two = [stops[0], stops[3]];
    expect(checkPrices(two, [{ fromPosition: 0, toPosition: 1, price: "1000.00" }])).toEqual([]);
    expect(checkPrices(two, [])).toHaveLength(1);
  });
});
