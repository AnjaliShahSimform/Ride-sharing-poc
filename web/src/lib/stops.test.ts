import { describe, expect, it } from "vitest";
import { fareRange } from "./fare";
import { allPairs, buildRouteBody, pairKey, remapPriceKeys, suggestPrice } from "./stops";

describe("allPairs", () => {
  it("lists every i<j pair of the stops", () => {
    expect(allPairs(2)).toEqual([[0, 1]]);
    expect(allPairs(3)).toEqual([
      [0, 1],
      [0, 2],
      [1, 2],
    ]);
    expect(allPairs(4)).toHaveLength(6);
    expect(allPairs(5)).toHaveLength(10);
  });
});

describe("pairKey", () => {
  it("joins the positions with a dash", () => {
    expect(pairKey(0, 3)).toBe("0-3");
  });
});

describe("suggestPrice", () => {
  it("is 3 rupees per km in whole rupees", () => {
    expect(suggestPrice(100)).toBe("300");
    expect(suggestPrice(100.4)).toBe("301");
  });

  it("stays inside the allowed range", () => {
    for (const km of [0, 1, 5, 50, 200, 900, 5000]) {
      const { min, max } = fareRange(km);
      const price = Number(suggestPrice(km));
      expect(price).toBeGreaterThanOrEqual(min);
      expect(price).toBeLessThanOrEqual(max);
      expect(Number.isInteger(price)).toBe(true);
    }
  });
});

describe("remapPriceKeys", () => {
  it("moves prices to their new positions and drops pairs that lost a stop", () => {
    const prices = { "0-1": "100", "0-2": "200", "1-2": "120" };
    // remove position 1: 2 becomes 1
    const next = remapPriceKeys(prices, (p) => (p === 1 ? null : p > 1 ? p - 1 : p));
    expect(next).toEqual({ "0-1": "200" });
  });
});

describe("buildRouteBody", () => {
  const origin = { label: "Ahmedabad", lat: "23.0225", lng: "72.5714" };
  const dest = { label: "Mumbai", lat: "19.076", lng: "72.8777" };

  it("sends estimatedCost and no stopovers for a direct ride", () => {
    const result = buildRouteBody(origin, dest, [], { "0-1": "1300" });
    expect(result).toEqual({
      ok: true,
      body: {
        originLabel: "Ahmedabad",
        originLat: 23.0225,
        originLng: 72.5714,
        destLabel: "Mumbai",
        destLat: 19.076,
        destLng: 72.8777,
        estimatedCost: "1300",
      },
    });
  });

  it("refuses a stopover that was never picked from the list", () => {
    const result = buildRouteBody(origin, dest, [{ label: "Bar", lat: "", lng: "" }], {});
    expect(result.ok).toBe(false);
  });

  it("refuses a missing price", () => {
    const result = buildRouteBody(origin, dest, [], { "0-1": " " });
    expect(result.ok).toBe(false);
  });
});
