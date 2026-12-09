import { describe, expect, it } from "vitest";
import { renderEmail } from "../../src/modules/notifications/templates";

const stretch = { originLabel: "Baroda", destLabel: "Surat", departureTime: "2027-01-01T06:00:00.000Z" };

function render(name: string, vars: unknown) {
  const email = renderEmail(name, vars);
  if (!email) throw new Error(`no template ${name}`);
  return email;
}

describe("renderEmail", () => {
  it("BOOKING_CONFIRMED shows the seats, the stretch and the fixed total, and never says it may change", () => {
    const { text, html } = render("BOOKING_CONFIRMED", {
      riderName: "Rina",
      driverName: "Dara",
      driverPhone: "+919999999999",
      seats: 2,
      price: "760",
      ride: stretch,
    });
    for (const body of [text, html]) {
      expect(body).toContain("2 seats");
      expect(body).toContain("₹760");
      expect(body).toContain("Baroda");
      expect(body).toContain("Surat");
      expect(body).not.toContain("may change");
    }
  });

  it("uses the singular for one seat and a clean rupee amount for a decimal price", () => {
    const { text } = render("BOOKING_CONFIRMED", {
      riderName: "Rina",
      driverName: "Dara",
      driverPhone: "1",
      seats: 1,
      price: "380.50",
      ride: stretch,
    });
    expect(text).toMatch(/\b1 seat\b/);
    expect(text).not.toContain("1 seats");
    expect(text).toContain("₹380.50");
  });

  it("BOOKING_RECEIVED mentions the rider's stretch, seats, total and seats left", () => {
    const { text } = render("BOOKING_RECEIVED", {
      driverName: "Dara",
      riderName: "Rina",
      riderPhone: "+919999999999",
      seats: 2,
      price: "760",
      seatsLeft: 1,
      ride: stretch,
    });
    expect(text).toContain("Rina");
    expect(text).toContain("Baroda → Surat");
    expect(text).toContain("2 seats");
    expect(text).toContain("₹760");
    expect(text).toContain("1");
  });

  it("BOOKING_CANCELLED, RIDE_CANCELLED and RIDE_COMPLETED use the booking's stretch labels", () => {
    const cancelled = render("BOOKING_CANCELLED", {
      recipientName: "Dara",
      otherName: "Rina",
      cancelledBy: "RIDER",
      ride: stretch,
    });
    const rideCancelled = render("RIDE_CANCELLED", { riderName: "Rina", driverName: "Dara", ride: stretch });
    const completed = render("RIDE_COMPLETED", { riderName: "Rina", driverName: "Dara", ride: stretch });
    for (const email of [cancelled, rideCancelled, completed]) {
      expect(email.text).toContain("Baroda → Surat");
    }
  });

  it("BOOKING_CONFIRMED still renders an old-format payload (costShare, no seats)", () => {
    const { text, html } = render("BOOKING_CONFIRMED", {
      riderName: "Rina",
      driverName: "Dara",
      driverPhone: "+919999999999",
      costShare: "380.50",
      ride: stretch,
    });
    for (const body of [text, html]) {
      expect(body).not.toContain("undefined");
      expect(body).not.toContain("NaN");
    }
    expect(text).toMatch(/\b1 seat\b/);
    expect(text).toContain("₹380.50");
  });

  it("BOOKING_RECEIVED still renders an old-format payload (seatsAvailable, no seats/price/seatsLeft)", () => {
    const { text, html } = render("BOOKING_RECEIVED", {
      driverName: "Dara",
      riderName: "Rina",
      riderPhone: "+919999999999",
      seatsAvailable: 2,
      ride: stretch,
    });
    for (const body of [text, html]) {
      expect(body).not.toContain("undefined");
      expect(body).not.toContain("NaN");
    }
    expect(text).toMatch(/\b1 seat\b/);
    expect(text).toContain("Seats still available on that stretch: 2.");
  });

  it("BOOKING_RECEIVED omits the seats-left sentence when neither seatsLeft nor seatsAvailable exists", () => {
    const { text } = render("BOOKING_RECEIVED", {
      driverName: "Dara",
      riderName: "Rina",
      riderPhone: "1",
      ride: stretch,
    });
    expect(text).not.toContain("undefined");
    expect(text).not.toContain("NaN");
    expect(text).not.toContain("Seats still available");
  });

  it("says the car leaves the ride's origin when the stretch starts at a later stop", () => {
    const ride = { ...stretch, departsFrom: "Ahmedabad" };
    const vars = { riderName: "Rina", driverName: "Dara", ride };
    for (const [name, extra] of [
      ["BOOKING_CONFIRMED", { driverPhone: "1", seats: 1, price: "10" }],
      ["BOOKING_RECEIVED", { driverName: "Dara", riderPhone: "1", seats: 1, price: "10", seatsLeft: 1 }],
      ["BOOKING_CANCELLED", { recipientName: "Dara", otherName: "Rina", cancelledBy: "RIDER" }],
      ["RIDE_CANCELLED", {}],
      ["RIDE_COMPLETED", {}],
    ] as const) {
      const { text } = render(name, { ...vars, ...extra });
      expect(text, name).toContain("Baroda → Surat (the car leaves Ahmedabad at ");
    }
  });

  it("keeps the plain wording when the stretch starts at the ride's origin", () => {
    const { text } = render("RIDE_COMPLETED", {
      riderName: "Rina",
      driverName: "Dara",
      ride: { ...stretch, originLabel: "Ahmedabad", departsFrom: "Ahmedabad" },
    });
    expect(text).toContain("Ahmedabad → Surat, ");
    expect(text).not.toContain("the car leaves");
  });

  it("BOOKING_CANCELLED by the rider says the booking was cancelled and the seats are available again", () => {
    const { text } = render("BOOKING_CANCELLED", {
      recipientName: "Dara",
      otherName: "Rina",
      cancelledBy: "RIDER",
      ride: stretch,
    });
    expect(text).toContain("Rina cancelled their booking on Baroda → Surat");
    expect(text).toContain("Those seats are available again.");
    expect(text).not.toContain("their seat");
  });

  it("escapes user-supplied labels in the HTML body", () => {
    const { html } = render("BOOKING_CONFIRMED", {
      riderName: "Rina",
      driverName: "Dara",
      driverPhone: "1",
      seats: 1,
      price: "10",
      ride: { ...stretch, originLabel: "<b>x</b>" },
    });
    expect(html).not.toContain("<b>x</b>");
  });
});
