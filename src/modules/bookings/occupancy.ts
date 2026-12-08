// Pure seat math for a ride with stops 0..n. Leg k runs stop k -> k+1, so a
// booking from position f to position t occupies legs f..t-1. Callers pass
// only CONFIRMED bookings; occupancy is summed seats, not counted rows.

type Occupant = { fromPosition: number; toPosition: number; seats: number };

export function legOccupancy(bookings: Occupant[], legCount: number): number[] {
  const legs = new Array<number>(legCount).fill(0);
  for (const b of bookings) {
    for (let k = Math.max(0, b.fromPosition); k < Math.min(legCount, b.toPosition); k++) {
      legs[k] += b.seats;
    }
  }
  return legs;
}

// Seats free on every leg from..to-1 at once (the most a new booking over that
// stretch could take).
export function freeSeatsOnStretch(totalSeats: number, occupancy: number[], from: number, to: number): number {
  let fullest = 0;
  for (let k = from; k < to; k++) {
    fullest = Math.max(fullest, occupancy[k] ?? 0);
  }
  return Math.max(0, totalSeats - fullest);
}

// Ride.seatsAvailable's display value: free seats on the fullest leg.
export function freeSeatsOnFullestLeg(totalSeats: number, occupancy: number[]): number {
  return freeSeatsOnStretch(totalSeats, occupancy, 0, occupancy.length);
}
