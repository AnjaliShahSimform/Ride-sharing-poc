import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { env } from "../config/env";
import { PaymentGatewayError, ValidationError } from "./AppError";
import { logger } from "./logger";

export type CapturedPayment = { orderId: string; paymentId: string; amountPaise: number; currency: string };
export type WebhookEvent = { kind: "captured"; payment: CapturedPayment } | { kind: "ignored" };

export interface PaymentGateway {
  readonly name: "console" | "razorpay";
  readonly publicKeyId: string;
  createOrder(i: { amountPaise: number; receipt: string }): Promise<{ orderId: string }>;
  verifyCheckoutSignature(i: { orderId: string; paymentId: string; signature: string }): boolean;
  // Throws ValidationError("Invalid webhook signature") unless the signature matches the raw body.
  parseWebhook(rawBody: Buffer, signature: string | undefined): WebhookEvent;
  refund(i: { paymentId: string; amountPaise: number; idempotencyKey: string }): Promise<{ refundId: string }>;
}

// Dev-only credentials for the console driver. Public on purpose: the console
// driver must never be used in production (the boot warns).
export const CONSOLE_KEY_ID = "rzp_console";
export const CONSOLE_KEY_SECRET = "console-dev-secret";
export const CONSOLE_WEBHOOK_SECRET = "console-dev-webhook-secret";

function hmacHex(data: Buffer | string, secret: string): string {
  return createHmac("sha256", secret).update(data).digest("hex");
}

// Razorpay Checkout's success signature: HMAC-SHA256 of "<order_id>|<payment_id>" keyed with the key secret.
export function signCheckout(orderId: string, paymentId: string, secret: string): string {
  return hmacHex(`${orderId}|${paymentId}`, secret);
}

// Razorpay's webhook signature: HMAC-SHA256 of the raw request bytes keyed with the webhook secret.
export function signWebhookBody(rawBody: Buffer | string, secret: string): string {
  return hmacHex(rawBody, secret);
}

// Constant-time comparison; a length mismatch is rejected first because
// timingSafeEqual throws on unequal lengths.
function signatureMatches(expected: string, given: string | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

function checkoutMatches(secret: string, i: { orderId: string; paymentId: string; signature: string }): boolean {
  return signatureMatches(signCheckout(i.orderId, i.paymentId, secret), i.signature);
}

// Both drivers speak Razorpay's webhook JSON, so one parser serves both.
function parseVerifiedWebhook(rawBody: Buffer, signature: string | undefined, secret: string): WebhookEvent {
  if (!signatureMatches(signWebhookBody(rawBody, secret), signature)) {
    throw new ValidationError("Invalid webhook signature");
  }
  let body: any;
  try {
    body = JSON.parse(rawBody.toString("utf8"));
  } catch {
    // Signed but not JSON: nothing we can act on.
    return { kind: "ignored" };
  }
  if (body?.event !== "payment.captured") return { kind: "ignored" };
  const p = body?.payload?.payment?.entity;
  if (
    typeof p?.id !== "string" ||
    typeof p?.order_id !== "string" ||
    !Number.isInteger(p?.amount) ||
    typeof p?.currency !== "string"
  ) {
    // Signed by the gateway yet unusable: ignoring it silently could hide a changed payload shape
    // (a paid order that never settles), so say so. The event name is the only thing logged.
    logger.warn({ event: body.event }, "Ignoring a signed payment webhook with an incomplete payment entity");
    return { kind: "ignored" };
  }
  return {
    kind: "captured",
    payment: { orderId: p.order_id, paymentId: p.id, amountPaise: p.amount, currency: p.currency },
  };
}

// Local dev / tests: nothing leaves the machine. Ids are made up, and the
// signatures use fixed dev secrets so the dev form (and the integration
// tests) can "pay" without a Razorpay account.
class ConsoleGateway implements PaymentGateway {
  readonly name = "console" as const;
  readonly publicKeyId = CONSOLE_KEY_ID;

  async createOrder(i: { amountPaise: number; receipt: string }) {
    const orderId = `order_dev_${randomUUID()}`;
    logger.info({ orderId, ...i }, "Payment order (console driver, not a real order)");
    return { orderId };
  }

  verifyCheckoutSignature(i: { orderId: string; paymentId: string; signature: string }) {
    return checkoutMatches(CONSOLE_KEY_SECRET, i);
  }

  parseWebhook(rawBody: Buffer, signature: string | undefined) {
    return parseVerifiedWebhook(rawBody, signature, CONSOLE_WEBHOOK_SECRET);
  }

  async refund(i: { paymentId: string; amountPaise: number; idempotencyKey: string }) {
    const refundId = `rfnd_dev_${randomUUID()}`;
    logger.info({ refundId, ...i }, "Payment refund (console driver, not a real refund)");
    return { refundId };
  }
}

export type RazorpayConfig = { keyId: string; keySecret: string; webhookSecret: string };

const RAZORPAY_API = "https://api.razorpay.com/v1";

// UNVERIFIED against a live account: Razorpay's docs say only that a fully
// refunded payment answers 400 "The payment has been fully refunded already."
// without documenting error.code, so we match on the description text.
// Kept in one place so it is easy to adjust.
function isAlreadyRefunded(status: number, detail: any): boolean {
  if (status !== 400) return false;
  const text = String(detail?.error?.description ?? "").toLowerCase();
  return text.includes("fully refunded");
}

// Razorpay over plain fetch (no SDK), basic auth with the key id/secret.
// Orders carry no capture flag: auto-capture is the account's dashboard
// default (Account & Settings > Payments Capture), which we rely on.
class RazorpayGateway implements PaymentGateway {
  readonly name = "razorpay" as const;
  readonly publicKeyId: string;

  constructor(
    private cfg: RazorpayConfig,
    private fetchImpl: typeof fetch,
  ) {
    this.publicKeyId = cfg.keyId;
  }

  private async call(method: "GET" | "POST", path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
    return this.fetchImpl(`${RAZORPAY_API}${path}`, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${this.cfg.keyId}:${this.cfg.keySecret}`).toString("base64")}`,
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  }

  async createOrder(i: { amountPaise: number; receipt: string }) {
    try {
      const res = await this.call("POST", "/orders", { amount: i.amountPaise, currency: "INR", receipt: i.receipt });
      if (!res.ok) throw new Error(`Razorpay orders responded ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
      const json: any = await res.json();
      if (typeof json?.id !== "string") throw new Error("Razorpay order response had no id");
      return { orderId: json.id as string };
    } catch (err) {
      logger.error({ err }, "Razorpay createOrder failed");
      throw new PaymentGatewayError();
    }
  }

  verifyCheckoutSignature(i: { orderId: string; paymentId: string; signature: string }) {
    return checkoutMatches(this.cfg.keySecret, i);
  }

  parseWebhook(rawBody: Buffer, signature: string | undefined) {
    return parseVerifiedWebhook(rawBody, signature, this.cfg.webhookSecret);
  }

  async refund(i: { paymentId: string; amountPaise: number; idempotencyKey: string }) {
    const path = `/payments/${encodeURIComponent(i.paymentId)}`;
    try {
      const res = await this.call("POST", `${path}/refund`, { amount: i.amountPaise }, { "X-Refund-Idempotency": i.idempotencyKey });
      if (res.ok) {
        const json: any = await res.json();
        if (typeof json?.id !== "string") throw new Error("Razorpay refund response had no id");
        return { refundId: json.id as string };
      }
      const detail: any = await res.json().catch(() => null);
      if (isAlreadyRefunded(res.status, detail)) {
        // A retry after a half-finished refund: report the refund that exists.
        const existing = await this.call("GET", `${path}/refunds`);
        if (existing.ok) {
          const list: any = await existing.json();
          const id = list?.items?.[0]?.id;
          if (typeof id === "string") return { refundId: id };
        }
      }
      throw new Error(`Razorpay refund responded ${res.status}: ${JSON.stringify(detail)?.slice(0, 300)}`);
    } catch (err) {
      logger.error({ err }, "Razorpay refund failed");
      throw new PaymentGatewayError();
    }
  }
}

export function createRazorpayGateway(cfg: Partial<RazorpayConfig>, fetchImpl: typeof fetch = fetch): PaymentGateway {
  if (!cfg.keyId || !cfg.keySecret || !cfg.webhookSecret) {
    throw new Error("PAYMENT_DRIVER=razorpay needs RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET");
  }
  return new RazorpayGateway({ keyId: cfg.keyId, keySecret: cfg.keySecret, webhookSecret: cfg.webhookSecret }, fetchImpl);
}

function createGateway(): PaymentGateway {
  if (env.PAYMENT_DRIVER === "razorpay") {
    return createRazorpayGateway({
      keyId: env.RAZORPAY_KEY_ID,
      keySecret: env.RAZORPAY_KEY_SECRET,
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
    });
  }
  return new ConsoleGateway();
}

export const gateway: PaymentGateway = createGateway();
