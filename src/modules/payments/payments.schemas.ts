import { z } from "zod";

export const feeQuerySchema = z.object({
  vehicleId: z.string().uuid("vehicleId must be a valid id"),
});

export const paymentIdParamSchema = z.object({
  id: z.string().uuid("id must be a valid id"),
});

// What Razorpay Checkout's success callback returns (the order id is ours, so
// it is not part of the body). The signature is checked by the service.
export const verifyPaymentSchema = z
  .object({
    gatewayPaymentId: z.string().min(1).max(100),
    signature: z.string().min(1).max(200),
  })
  .strict();

export type FeeQuery = z.infer<typeof feeQuerySchema>;
export type VerifyPaymentInput = z.infer<typeof verifyPaymentSchema>;
