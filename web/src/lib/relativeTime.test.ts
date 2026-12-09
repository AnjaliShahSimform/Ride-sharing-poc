import { describe, expect, it } from "vitest";
import { relativeTime } from "./relativeTime";

const NOW = new Date("2026-12-09T12:00:00.000Z").getTime();
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("relativeTime", () => {
  it("says just now for under a minute (and for a clock slightly ahead)", () => {
    expect(relativeTime(ago(5 * SECOND), NOW)).toBe("just now");
    expect(relativeTime(ago(-30 * SECOND), NOW)).toBe("just now");
  });

  it("counts minutes, hours and days", () => {
    expect(relativeTime(ago(MINUTE), NOW)).toBe("1 min ago");
    expect(relativeTime(ago(5 * MINUTE + 20 * SECOND), NOW)).toBe("5 min ago");
    expect(relativeTime(ago(2 * HOUR + 10 * MINUTE), NOW)).toBe("2 h ago");
    expect(relativeTime(ago(3 * DAY + HOUR), NOW)).toBe("3 d ago");
  });

  it("switches to a calendar date after a week", () => {
    const old = ago(10 * DAY);
    expect(relativeTime(old, NOW)).toBe(new Date(old).toLocaleDateString());
  });

  it("returns an empty string for an unparseable timestamp", () => {
    expect(relativeTime("not a date", NOW)).toBe("");
  });
});
