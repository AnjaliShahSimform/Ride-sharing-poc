import { beforeEach, describe, expect, it } from "vitest";
import "../../src/config/env";
import { ConflictError } from "../../src/lib/AppError";
import { prisma } from "../../src/lib/prisma";
import { createRide, editRide } from "../../src/modules/rides/rides.service";
import { makeDriver, makeVehicle, rideInput } from "./paymentFixtures";
import { resetDb } from "./testDb";

beforeEach(resetDb);

async function setup() {
  const driver = await makeDriver();
  const a = await makeVehicle(driver.id, { seatCapacity: 4 });
  const b = await makeVehicle(driver.id, { seatCapacity: 6 });
  const ride = await createRide(driver.id, rideInput({ vehicleId: a.id, totalSeats: undefined }));
  return { driver, a, b, ride };
}

describe("editRide and the vehicle", () => {
  it("refuses a different vehicle and leaves the ride untouched", async () => {
    const { driver, a, b, ride } = await setup();
    await expect(
      editRide(driver.id, ride.id, rideInput({ vehicleId: b.id, totalSeats: undefined, estimatedCost: "700.00" })),
    ).rejects.toThrow(new ConflictError("A ride's vehicle can't be changed. Cancel this ride and post a new one."));

    const after = await prisma.ride.findUniqueOrThrow({ where: { id: ride.id }, include: { vehicle: true } });
    expect(after.totalSeats).toBe(4);
    expect(after.estimatedCost.toString()).toBe("600");
    expect(after.vehicle?.vehicleId).toBe(a.id);
  });

  it("allows an edit that names the same vehicle", async () => {
    const { driver, a, ride } = await setup();
    await editRide(driver.id, ride.id, rideInput({ vehicleId: a.id, totalSeats: undefined, estimatedCost: "700.00" }));

    const after = await prisma.ride.findUniqueOrThrow({ where: { id: ride.id } });
    expect(after.totalSeats).toBe(4);
    expect(after.estimatedCost.toString()).toBe("700");
  });

  it("keeps the ride's seats when the vehicle's capacity changed and was re-approved", async () => {
    const { driver, a, ride } = await setup();
    // A capacity edit sends the vehicle back to PENDING; an admin approves it again.
    await prisma.vehicle.update({ where: { id: a.id }, data: { seatCapacity: 7, status: "APPROVED" } });

    await editRide(driver.id, ride.id, rideInput({ vehicleId: a.id, totalSeats: undefined, estimatedCost: "700.00" }));

    const after = await prisma.ride.findUniqueOrThrow({ where: { id: ride.id } });
    expect(after.totalSeats).toBe(4);
    expect(after.seatsAvailable).toBe(4);
    expect(after.estimatedCost.toString()).toBe("700");
  });

  it("still edits a ride that has no vehicle", async () => {
    const driver = await makeDriver();
    const ride = await createRide(driver.id, rideInput());
    await editRide(driver.id, ride.id, rideInput({ estimatedCost: "650.00" }));

    const after = await prisma.ride.findUniqueOrThrow({ where: { id: ride.id } });
    expect(after.estimatedCost.toString()).toBe("650");
  });
});
