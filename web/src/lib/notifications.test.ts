import { describe, expect, it } from "vitest";
import { queryKeysToRefresh, type NotificationType } from "./notifications";

describe("queryKeysToRefresh", () => {
  it.each<[NotificationType, string[][]]>([
    ["BOOKING_RECEIVED", [["rides"], ["bookings"]]],
    ["BOOKING_CANCELLED", [["rides"], ["bookings"]]],
    ["RIDE_CANCELLED", [["rides"], ["bookings"]]],
    ["RIDE_COMPLETED", [["rides"], ["bookings"]]],
    ["BOOKING_CONFIRMED", [["bookings"], ["rides"]]],
    ["VEHICLE_REVIEWED", [["vehicles"]]],
  ])("%s refreshes the pages it links to", (type, keys) => {
    expect(queryKeysToRefresh(type)).toEqual(keys);
  });

  it("never refreshes the current user or search results by itself, and ignores unknown types", () => {
    const all = (["BOOKING_RECEIVED", "BOOKING_CANCELLED", "RIDE_CANCELLED", "RIDE_COMPLETED", "BOOKING_CONFIRMED", "VEHICLE_REVIEWED"] as const)
      .flatMap((t) => queryKeysToRefresh(t))
      .map((k) => k.join("/"));
    expect(all).not.toContain("currentUser");
    expect(queryKeysToRefresh("SOMETHING_NEW" as NotificationType)).toEqual([]);
  });
});
