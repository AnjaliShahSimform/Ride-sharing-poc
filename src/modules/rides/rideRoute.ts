import type { Prisma } from "@prisma/client";
import type { PairPrice, StopPoint } from "../../lib/routePricing";

// What a ride read back to its driver carries: its stops in driving order and
// the full price grid. Never used by the search query (see rides.service.ts).
export const routeInclude = {
  stops: { orderBy: { position: "asc" } },
  prices: true,
} satisfies Prisma.RideInclude;

// Replaces a ride's route wholesale. Stop ids are never reused: a booking that
// points at a stop by id must not silently follow it to a different place, so an
// edit deletes the old rows and creates new ones. Callers hold the Ride lock.
export async function replaceRoute(
  tx: Prisma.TransactionClient,
  rideId: string,
  stops: StopPoint[],
  prices: PairPrice[],
): Promise<void> {
  await tx.ridePrice.deleteMany({ where: { rideId } });
  await tx.rideStop.deleteMany({ where: { rideId } });
  await tx.rideStop.createMany({
    data: stops.map((s, position) => ({ rideId, position, label: s.label, lat: s.lat, lng: s.lng })),
  });
  await tx.ridePrice.createMany({
    data: prices.map((p) => ({ rideId, fromPosition: p.fromPosition, toPosition: p.toPosition, price: p.price })),
  });
}
