import { describe, expect, it, vi } from "vitest";
import { logger } from "../../src/lib/logger";
import { PaymentGatewayError, ValidationError } from "../../src/lib/AppError";
import {
  CONSOLE_KEY_ID,
  CONSOLE_KEY_SECRET,
  CONSOLE_WEBHOOK_SECRET,
  createRazorpayGateway,
  gateway,
  signCheckout,
  signWebhookBody,
} from "../../src/lib/payments";

function webhookBody(event: string) {
  return Buffer.from(
    JSON.stringify({
      event,
      payload: {
        payment: { entity: { id: "pay_1", order_id: "order_1", amount: 4000, currency: "INR", status: "captured" } },
      },
    }),
  );
}

describe("console gateway", () => {
  it("is the console driver in tests", () => {
    expect(gateway.name).toBe("console");
    expect(gateway.publicKeyId).toBe(CONSOLE_KEY_ID);
  });

  it("creates dev order and refund ids", async () => {
    const o = await gateway.createOrder({ amountPaise: 4000, receipt: "r1" });
    expect(o.orderId).toMatch(/^order_dev_/);
    const r = await gateway.refund({ paymentId: "pay_1", amountPaise: 4000, idempotencyKey: "refund-key-0001" });
    expect(r.refundId).toMatch(/^rfnd_dev_/);
  });

  it("verifies a good checkout signature", () => {
    const signature = signCheckout("order_1", "pay_1", CONSOLE_KEY_SECRET);
    expect(gateway.verifyCheckoutSignature({ orderId: "order_1", paymentId: "pay_1", signature })).toBe(true);
  });

  it("rejects wrong, other-payment and empty checkout signatures", () => {
    const good = signCheckout("order_1", "pay_1", CONSOLE_KEY_SECRET);
    expect(gateway.verifyCheckoutSignature({ orderId: "order_1", paymentId: "pay_1", signature: "0".repeat(64) })).toBe(false);
    expect(gateway.verifyCheckoutSignature({ orderId: "order_1", paymentId: "pay_2", signature: good })).toBe(false);
    expect(gateway.verifyCheckoutSignature({ orderId: "order_1", paymentId: "pay_1", signature: "" })).toBe(false);
  });

  it("parses a signed payment.captured webhook", () => {
    const body = webhookBody("payment.captured");
    const event = gateway.parseWebhook(body, signWebhookBody(body, CONSOLE_WEBHOOK_SECRET));
    expect(event).toEqual({
      kind: "captured",
      payment: { orderId: "order_1", paymentId: "pay_1", amountPaise: 4000, currency: "INR" },
    });
  });

  it("ignores other signed events", () => {
    const body = webhookBody("order.paid");
    expect(gateway.parseWebhook(body, signWebhookBody(body, CONSOLE_WEBHOOK_SECRET))).toEqual({ kind: "ignored" });
  });

  it("ignores, with a warning, a signed payment.captured whose entity is incomplete", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const body = Buffer.from(JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_1" } } } }));
    expect(gateway.parseWebhook(body, signWebhookBody(body, CONSOLE_WEBHOOK_SECRET))).toEqual({ kind: "ignored" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls[0])).toContain("payment.captured");
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain(CONSOLE_WEBHOOK_SECRET);
    warn.mockRestore();
  });

  it("rejects a tampered body, a missing signature and a wrong-length signature", () => {
    const body = webhookBody("payment.captured");
    const sig = signWebhookBody(body, CONSOLE_WEBHOOK_SECRET);
    const tampered = Buffer.from(body);
    tampered[tampered.length - 3] ^= 1;
    expect(() => gateway.parseWebhook(tampered, sig)).toThrow(ValidationError);
    expect(() => gateway.parseWebhook(body, undefined)).toThrow(ValidationError);
    expect(() => gateway.parseWebhook(body, sig.slice(0, 10))).toThrow(ValidationError);
    expect(() => gateway.parseWebhook(body, signWebhookBody(body, "another-secret"))).toThrow("Invalid webhook signature");
  });
});

describe("razorpay gateway", () => {
  const cfg = { keyId: "rzp_test_abc", keySecret: "secret", webhookSecret: "whsec" };
  const basic = `Basic ${Buffer.from("rzp_test_abc:secret").toString("base64")}`;

  function stub(status: number, json: unknown) {
    return vi.fn(async () => new Response(JSON.stringify(json), { status, headers: { "Content-Type": "application/json" } }));
  }

  it("creates an order", async () => {
    const f = stub(200, { id: "order_X" });
    const g = createRazorpayGateway(cfg, f as unknown as typeof fetch);
    expect(g.publicKeyId).toBe("rzp_test_abc");
    expect(await g.createOrder({ amountPaise: 4000, receipt: "rcpt1" })).toEqual({ orderId: "order_X" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.razorpay.com/v1/orders");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(basic);
    expect(JSON.parse(init.body as string)).toEqual({ amount: 4000, currency: "INR", receipt: "rcpt1" });
  });

  it("refunds with the idempotency header", async () => {
    const f = stub(200, { id: "rfnd_X" });
    const g = createRazorpayGateway(cfg, f as unknown as typeof fetch);
    expect(await g.refund({ paymentId: "pay_9", amountPaise: 4000, idempotencyKey: "refund-key-0001" })).toEqual({ refundId: "rfnd_X" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.razorpay.com/v1/payments/pay_9/refund");
    expect((init.headers as Record<string, string>)["X-Refund-Idempotency"]).toBe("refund-key-0001");
    expect(JSON.parse(init.body as string)).toEqual({ amount: 4000 });
  });

  it("treats an already fully refunded payment as success, returning the existing refund", async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "BAD_REQUEST_ERROR", description: "The payment has been fully refunded already" } }), { status: 400 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [{ id: "rfnd_OLD" }] }), { status: 200 }));
    const g = createRazorpayGateway(cfg, f as unknown as typeof fetch);
    expect(await g.refund({ paymentId: "pay_9", amountPaise: 4000, idempotencyKey: "refund-key-0001" })).toEqual({ refundId: "rfnd_OLD" });
    expect((f.mock.calls[1] as unknown as [string])[0]).toBe("https://api.razorpay.com/v1/payments/pay_9/refunds");
  });

  it("throws PaymentGatewayError without leaking the cause on a non-2xx answer", async () => {
    const f = stub(500, { error: { description: "SECRET-PROVIDER-DETAIL" } });
    const g = createRazorpayGateway(cfg, f as unknown as typeof fetch);
    const err = await g.createOrder({ amountPaise: 1, receipt: "r" }).catch((e) => e);
    expect(err).toBeInstanceOf(PaymentGatewayError);
    expect(err.message).not.toContain("SECRET-PROVIDER-DETAIL");
    const err2 = await g.refund({ paymentId: "p", amountPaise: 1, idempotencyKey: "refund-key-0001" }).catch((e) => e);
    expect(err2).toBeInstanceOf(PaymentGatewayError);
  });

  it("throws PaymentGatewayError on a network failure", async () => {
    const f = vi.fn().mockRejectedValue(new Error("boom"));
    const g = createRazorpayGateway(cfg, f as unknown as typeof fetch);
    await expect(g.createOrder({ amountPaise: 1, receipt: "r" })).rejects.toBeInstanceOf(PaymentGatewayError);
  });

  it("verifies checkout signatures and webhooks with its own secrets", () => {
    const g = createRazorpayGateway(cfg, vi.fn() as unknown as typeof fetch);
    expect(g.verifyCheckoutSignature({ orderId: "o", paymentId: "p", signature: signCheckout("o", "p", "secret") })).toBe(true);
    expect(g.verifyCheckoutSignature({ orderId: "o", paymentId: "p", signature: signCheckout("o", "p", "whsec") })).toBe(false);
    const body = webhookBody("payment.captured");
    expect(g.parseWebhook(body, signWebhookBody(body, "whsec")).kind).toBe("captured");
    expect(() => g.parseWebhook(body, signWebhookBody(body, "secret"))).toThrow(ValidationError);
  });
});
