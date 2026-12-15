import type { Request, Response } from "express";
import { gateway } from "../../lib/payments";
import { settleCaptured } from "./payments.service";

// The gateway's server-to-server callback. No auth and no CSRF header: the
// HMAC signature over the exact raw bytes is the credential (app.ts mounts this
// before express.json with express.raw, so req.body is the untouched Buffer).
// 200 for handled, ignored and unknown-order events (nothing to retry); a bad
// signature throws ValidationError (400); any other failure propagates as a 5xx
// so the gateway redelivers, which settleCaptured makes safe.
export async function paymentWebhookHandler(req: Request, res: Response) {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const event = gateway.parseWebhook(raw, req.header("x-razorpay-signature"));
  if (event.kind === "captured") {
    await settleCaptured(event.payment, { checkAmount: true });
  }
  res.status(200).json({ ok: true });
}
