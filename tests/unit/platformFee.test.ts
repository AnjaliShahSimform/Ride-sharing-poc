import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { platformFee, toPaise } from "../../src/lib/platformFee";

describe("platformFee", () => {
  it("multiplies seats by the per-seat rate", () => {
    expect(platformFee(4, "10").toString()).toBe("40");
    expect(platformFee(6, "12.50").toString()).toBe("75");
  });
});

describe("toPaise", () => {
  it("converts rupees to an exact integer number of paise", () => {
    expect(toPaise(new Prisma.Decimal("40.00"))).toBe(4000);
    expect(toPaise(new Prisma.Decimal("0.07"))).toBe(7);
    expect(toPaise(new Prisma.Decimal("1234567.89"))).toBe(123456789);
  });
});
