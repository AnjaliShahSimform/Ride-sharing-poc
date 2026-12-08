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
