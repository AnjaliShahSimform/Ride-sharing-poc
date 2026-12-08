import { describe, expect, it } from "vitest";
import { freeSeatsOnFullestLeg, freeSeatsOnStretch, legOccupancy } from "../../src/modules/bookings/occupancy";

describe("legOccupancy", () => {
  it("counts back-to-back 1-seat bookings once per leg", () => {
    const bookings = [
      { fromPosition: 0, toPosition: 1, seats: 1 },
      { fromPosition: 1, toPosition: 2, seats: 1 },
    ];
    expect(legOccupancy(bookings, 2)).toEqual([1, 1]);
  });

  it("sums seats, not bookings, over every leg a booking covers", () => {
    expect(legOccupancy([{ fromPosition: 0, toPosition: 2, seats: 2 }], 2)).toEqual([2, 2]);
  });

  it("returns zeros with no bookings", () => {
    expect(legOccupancy([], 3)).toEqual([0, 0, 0]);
  });

  it("adds overlapping bookings on shared legs only", () => {
    const bookings = [
      { fromPosition: 0, toPosition: 2, seats: 1 },
      { fromPosition: 1, toPosition: 3, seats: 2 },
    ];
    expect(legOccupancy(bookings, 3)).toEqual([1, 3, 2]);
  });
});

describe("freeSeatsOnStretch", () => {
  it("is the minimum free over legs from..to-1", () => {
    expect(freeSeatsOnStretch(1, [1, 0], 1, 2)).toBe(1);
    expect(freeSeatsOnStretch(1, [1, 0], 0, 2)).toBe(0);
  });

  it("never goes below zero", () => {
    expect(freeSeatsOnStretch(1, [3, 0], 0, 1)).toBe(0);
  });
});

describe("freeSeatsOnFullestLeg", () => {
  it("is total minus the fullest leg", () => {
    expect(freeSeatsOnFullestLeg(3, [2, 0])).toBe(1);
  });

  it("is the total on an empty ride", () => {
    expect(freeSeatsOnFullestLeg(4, [0, 0, 0])).toBe(4);
  });
});
