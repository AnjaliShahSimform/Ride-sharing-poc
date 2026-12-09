import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { resetDb } from "./testDb";

beforeEach(resetDb);

describe("Notification table", () => {
  it("deleting a user deletes their notifications", async () => {
    const user = await prisma.user.create({
      data: {
        name: "Inbox User",
        email: "inbox@example.com",
        phone: "+919999999999",
        passwordHash: "x",
        roles: ["RIDER"],
      },
    });
    await prisma.notification.create({
      data: {
        userId: user.id,
        type: "RIDE_COMPLETED",
        title: "t",
        body: "b",
        link: "/bookings/mine",
      },
    });

    await prisma.user.delete({ where: { id: user.id } });

    expect(await prisma.notification.count()).toBe(0);
  });
});
