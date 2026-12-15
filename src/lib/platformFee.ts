import { Prisma } from "@prisma/client";

// The driver's platform fee for a ride: seats x the per-seat rate, in rupees
// (2 dp). Money stays Decimal end to end; the rate is the env string, never a
// JS number.
export function platformFee(seats: number, ratePerSeat: string): Prisma.Decimal {
  return new Prisma.Decimal(ratePerSeat).times(seats).toDecimalPlaces(2);
}

// Rupees -> integer paise, for the gateway edge only. Decimal arithmetic, so
// 0.07 is exactly 7 (0.07 * 100 in floats is 7.000000000000001).
export function toPaise(amount: Prisma.Decimal): number {
  return amount.times(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();
}
