import bcrypt from "bcryptjs";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { CSRF_HEADER_NAME, CSRF_HEADER_VALUE } from "../../src/middleware/csrf";
import { addConnection, closeAllConnections, reopenHub } from "../../src/modules/inbox/hub";
import { closeExpiredRides } from "../../src/modules/rides/rides.service";
import { resetDb } from "./testDb";

beforeEach(resetDb);
afterEach(() => {
  closeAllConnections();
  reopenHub();
});

type Agent = ReturnType<typeof request.agent>;

const PHONE = "9876543210";

async function signup(email: string, name: string, role: "DRIVER" | "RIDER"): Promise<{ agent: Agent; id: string }> {
  const agent = request.agent(app);
  await agent
    .post("/api/auth/signup")
    .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
    .send({ name, email, phone: PHONE, password: "correct-horse", role });
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return { agent, id: user.id };
}

async function createAdminAndLogin(): Promise<Agent> {
  const passwordHash = await bcrypt.hash("password123", 10);
  await prisma.user.create({
    data: { name: "Admin", email: "admin@example.com", phone: "9000000000", passwordHash, roles: ["ADMIN"] },
  });
  const agent = request.agent(app);
  await agent
    .post("/api/auth/login")
    .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
    .send({ email: "admin@example.com", password: "password123" });
  return agent;
}

function ride(totalSeats: number) {
  return {
    originLat: 23.0225,
    originLng: 72.5714,
    destLat: 19.076,
    destLng: 72.8777,
    originLabel: "Ahmedabad",
    destLabel: "Mumbai",
    departureTime: "2027-01-01T06:00:00.000Z",
    totalSeats,
    estimatedCost: "1000.00",
  };
}

async function postRide(driver: Agent, totalSeats = 3): Promise<string> {
  const res = await driver.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(ride(totalSeats));
  expect(res.status).toBe(201);
  return res.body.id as string;
}

function book(rider: Agent, rideId: string, body: object = {}) {
  return rider.post(`/api/rides/${rideId}/bookings`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(body);
}

async function setup() {
  const driver = await signup("driver@example.com", "Dara Driver", "DRIVER");
  const riderA = await signup("rider-a@example.com", "Rina Rider", "RIDER");
  const riderB = await signup("rider-b@example.com", "Ravi Rider", "RIDER");
  const rideId = await postRide(driver.agent);
  return { driver, riderA, riderB, rideId };
}

function notificationsOf(userId: string) {
  return prisma.notification.findMany({ where: { userId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
}

async function createPendingVehicle(ownerId: string, plateNumber: string, withDocuments: boolean) {
  const vehicle = await prisma.vehicle.create({
    data: {
      ownerId,
      make: "Maruti",
      model: "Swift",
      colour: "White",
      plateNumber,
      plateKey: plateNumber,
      seatCapacity: 4,
    },
  });
  if (withDocuments) {
    for (const type of ["RC", "LICENCE"] as const) {
      await prisma.vehicleDocument.create({
        data: { vehicleId: vehicle.id, type, storageKey: `test/${vehicle.id}/${type}`, mimeType: "image/png", sizeBytes: 10 },
      });
    }
  }
  return vehicle;
}

async function reviewVersionOf(admin: Agent, vehicleId: string): Promise<string> {
  const queue = await admin.get("/api/admin/vehicles");
  expect(queue.status).toBe(200);
  const item = queue.body.items.find((v: { id: string }) => v.id === vehicleId);
  return item.reviewVersion as string;
}

describe("in-app notifications for booking events", () => {
  it("booking a seat notifies the rider (BOOKING_CONFIRMED) and the driver (BOOKING_RECEIVED)", async () => {
    const { driver, riderA, rideId } = await setup();

    const res = await book(riderA.agent, rideId, { seats: 2 });
    expect(res.status).toBe(201);

    const riderRows = await notificationsOf(riderA.id);
    expect(riderRows).toHaveLength(1);
    expect(riderRows[0]).toMatchObject({
      type: "BOOKING_CONFIRMED",
      title: "Booking confirmed",
      body: "2 seats from Ahmedabad to Mumbai for ₹2000.",
      link: "/bookings/mine",
      readAt: null,
    });

    const driverRows = await notificationsOf(driver.id);
    expect(driverRows).toHaveLength(1);
    expect(driverRows[0]).toMatchObject({
      type: "BOOKING_RECEIVED",
      title: "New booking",
      body: "Rina Rider booked 2 seats from Ahmedabad to Mumbai.",
      link: "/rides/mine",
      readAt: null,
    });
  });

  it("a rider cancelling notifies the driver; a driver cancelling a booking notifies the rider", async () => {
    const { driver, riderA, riderB, rideId } = await setup();
    const a = await book(riderA.agent, rideId);
    const b = await book(riderB.agent, rideId);
    await prisma.notification.deleteMany();

    const byRider = await riderA.agent.patch(`/api/bookings/${a.body.id}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect(byRider.status).toBe(200);
    expect(await notificationsOf(riderA.id)).toHaveLength(0);
    const driverRows = await notificationsOf(driver.id);
    expect(driverRows).toHaveLength(1);
    expect(driverRows[0]).toMatchObject({
      type: "BOOKING_CANCELLED",
      title: "Booking cancelled",
      body: "Rina Rider cancelled the booking from Ahmedabad to Mumbai.",
      link: "/rides/mine",
      readAt: null,
    });

    const byDriver = await driver.agent.patch(`/api/bookings/${b.body.id}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect(byDriver.status).toBe(200);
    expect(await notificationsOf(driver.id)).toHaveLength(1);
    const riderRows = await notificationsOf(riderB.id);
    expect(riderRows).toHaveLength(1);
    expect(riderRows[0]).toMatchObject({
      type: "BOOKING_CANCELLED",
      title: "Booking cancelled",
      body: "Dara Driver cancelled the booking from Ahmedabad to Mumbai.",
      link: "/bookings/mine",
      readAt: null,
    });
  });
});

describe("in-app notifications for ride events", () => {
  it("cancelling a ride notifies every confirmed rider", async () => {
    const { driver, riderA, riderB, rideId } = await setup();
    const riderC = await signup("rider-c@example.com", "Chetan Rider", "RIDER");
    await book(riderA.agent, rideId);
    await book(riderB.agent, rideId);
    const c = await book(riderC.agent, rideId);
    await riderC.agent.patch(`/api/bookings/${c.body.id}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    await prisma.notification.deleteMany();

    const res = await driver.agent.patch(`/api/rides/${rideId}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect(res.status).toBe(200);

    for (const rider of [riderA, riderB]) {
      const rows = await notificationsOf(rider.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        type: "RIDE_CANCELLED",
        title: "Ride cancelled",
        body: "Dara Driver cancelled the ride from Ahmedabad to Mumbai.",
        link: "/bookings/mine",
        readAt: null,
      });
    }
    // Already cancelled their own booking: not a confirmed rider any more.
    expect(await notificationsOf(riderC.id)).toHaveLength(0);
    expect(await notificationsOf(driver.id)).toHaveLength(0);
  });

  it("completing a ride notifies every confirmed rider", async () => {
    const { driver, riderA, riderB, rideId } = await setup();
    await book(riderA.agent, rideId);
    await book(riderB.agent, rideId);
    await prisma.notification.deleteMany();
    await prisma.ride.update({ where: { id: rideId }, data: { departureTime: new Date(Date.now() - 60 * 60 * 1000) } });

    const res = await driver.agent.patch(`/api/rides/${rideId}/complete`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect(res.status).toBe(200);

    for (const rider of [riderA, riderB]) {
      const rows = await notificationsOf(rider.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        type: "RIDE_COMPLETED",
        title: "Ride completed",
        body: "Your ride from Ahmedabad to Mumbai is complete.",
        link: "/bookings/mine",
        readAt: null,
      });
    }
    expect(await notificationsOf(driver.id)).toHaveLength(0);
  });

  it("closeExpiredRides auto-completion notifies the riders", async () => {
    const { driver, riderA, riderB, rideId } = await setup();
    await book(riderA.agent, rideId);
    await book(riderB.agent, rideId);
    await prisma.notification.deleteMany();
    await prisma.ride.update({
      where: { id: rideId },
      data: { departureTime: new Date(Date.now() - 48 * 60 * 60 * 1000) },
    });
    const conn = { send: vi.fn(), close: vi.fn() };
    addConnection(riderA.id, conn);

    expect(await closeExpiredRides()).toBe(1);

    for (const rider of [riderA, riderB]) {
      const rows = await notificationsOf(rider.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ type: "RIDE_COMPLETED", link: "/bookings/mine", readAt: null });
    }
    expect(await notificationsOf(driver.id)).toHaveLength(0);
    // Published after that ride's transaction committed.
    expect(conn.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(conn.send.mock.calls[0][0].data)).toMatchObject({ type: "RIDE_COMPLETED" });
  });
});

describe("in-app notifications for vehicle review", () => {
  it("a vehicle review notifies the owner", async () => {
    const driver = await signup("driver@example.com", "Dara Driver", "DRIVER");
    const admin = await createAdminAndLogin();
    const approved = await createPendingVehicle(driver.id, "GJ01AB1234", true);
    const rejected = await createPendingVehicle(driver.id, "GJ01CD5678", false);

    const approvedVersion = await reviewVersionOf(admin, approved.id);
    const rejectedVersion = await reviewVersionOf(admin, rejected.id);
    const ok = await admin
      .patch(`/api/admin/vehicles/${approved.id}/review`)
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send({ decision: "APPROVED", reviewVersion: approvedVersion });
    expect(ok.status).toBe(200);
    const no = await admin
      .patch(`/api/admin/vehicles/${rejected.id}/review`)
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send({ decision: "REJECTED", reviewVersion: rejectedVersion, note: "The RC is missing" });
    expect(no.status).toBe(200);

    const rows = await notificationsOf(driver.id);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      type: "VEHICLE_REVIEWED",
      title: "Vehicle approved",
      body: "White Maruti Swift (GJ01AB1234) was approved.",
      link: "/vehicles/mine",
      readAt: null,
    });
    expect(rows[1]).toMatchObject({
      type: "VEHICLE_REVIEWED",
      title: "Vehicle rejected",
      body: "White Maruti Swift (GJ01CD5678) was rejected: The RC is missing",
      link: "/vehicles/mine",
      readAt: null,
    });
    const adminUser = await prisma.user.findUniqueOrThrow({ where: { email: "admin@example.com" } });
    expect(await notificationsOf(adminUser.id)).toHaveLength(0);
  });
});

describe("notification text and delivery", () => {
  it("no notification title or body contains a phone number", async () => {
    const { driver, riderA, riderB, rideId } = await setup();
    const a = await book(riderA.agent, rideId);
    await riderA.agent.patch(`/api/bookings/${a.body.id}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    const b = await book(riderB.agent, rideId);
    await driver.agent.patch(`/api/bookings/${b.body.id}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    await book(riderA.agent, rideId);
    await driver.agent.patch(`/api/rides/${rideId}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    const second = await postRide(driver.agent);
    await book(riderB.agent, second);
    await prisma.ride.update({ where: { id: second }, data: { departureTime: new Date(Date.now() - 60 * 60 * 1000) } });
    await driver.agent.patch(`/api/rides/${second}/complete`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    const admin = await createAdminAndLogin();
    const vehicle = await createPendingVehicle(driver.id, "GJ01AB1234", false);
    const version = await reviewVersionOf(admin, vehicle.id);
    await admin
      .patch(`/api/admin/vehicles/${vehicle.id}/review`)
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send({ decision: "REJECTED", reviewVersion: version, note: "Blurry photo" });

    const rows = await prisma.notification.findMany();
    expect(new Set(rows.map((r) => r.type))).toEqual(
      new Set(["BOOKING_CONFIRMED", "BOOKING_RECEIVED", "BOOKING_CANCELLED", "RIDE_CANCELLED", "RIDE_COMPLETED", "VEHICLE_REVIEWED"]),
    );
    for (const row of rows) {
      for (const text of [row.title, row.body]) {
        expect(text).not.toMatch(/\d{10}/);
        expect(text).not.toContain(PHONE);
        expect(text).not.toContain(`+91${PHONE}`);
      }
    }
  });

  it("a booking that fails with 409 (no seats left) creates no notification and delivers nothing", async () => {
    const driver = await signup("driver@example.com", "Dara Driver", "DRIVER");
    const riderA = await signup("rider-a@example.com", "Rina Rider", "RIDER");
    const riderB = await signup("rider-b@example.com", "Ravi Rider", "RIDER");
    const rideId = await postRide(driver.agent, 1);
    expect((await book(riderA.agent, rideId)).status).toBe(201);
    const riderConn = { send: vi.fn(), close: vi.fn() };
    const driverConn = { send: vi.fn(), close: vi.fn() };
    addConnection(riderB.id, riderConn);
    addConnection(driver.id, driverConn);

    const res = await book(riderB.agent, rideId);
    expect(res.status).toBe(409);

    expect(await notificationsOf(riderB.id)).toHaveLength(0);
    expect(await notificationsOf(driver.id)).toHaveLength(1); // rider A's booking only
    expect(riderConn.send).not.toHaveBeenCalled();
    expect(driverConn.send).not.toHaveBeenCalled();
  });

  it("a successful booking is delivered live to the registered connection after commit", async () => {
    const { driver, riderA, rideId } = await setup();
    const riderConn = { send: vi.fn(), close: vi.fn() };
    const driverConn = { send: vi.fn(), close: vi.fn() };
    addConnection(riderA.id, riderConn);
    addConnection(driver.id, driverConn);

    const res = await book(riderA.agent, rideId);
    expect(res.status).toBe(201);

    const [riderRow] = await notificationsOf(riderA.id);
    const [driverRow] = await notificationsOf(driver.id);
    expect(riderConn.send).toHaveBeenCalledTimes(1);
    expect(riderConn.send.mock.calls[0][0]).toMatchObject({ event: "notification", id: riderRow.id });
    expect(JSON.parse(riderConn.send.mock.calls[0][0].data)).toMatchObject({
      id: riderRow.id,
      type: "BOOKING_CONFIRMED",
      link: "/bookings/mine",
      readAt: null,
    });
    expect(driverConn.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(driverConn.send.mock.calls[0][0].data)).toMatchObject({ id: driverRow.id, type: "BOOKING_RECEIVED" });
  });
});
