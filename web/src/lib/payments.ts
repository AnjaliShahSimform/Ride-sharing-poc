import { apiFetch } from "./api";

// Mirrors the backend's PaymentView (src/modules/payments). `checkout` is
// non-null only while the payment is CREATED or EXPIRED.
export type PaymentView = {
  id: string;
  status: "CREATED" | "RIDE_CREATED" | "REFUND_PENDING" | "REFUNDED" | "EXPIRED";
  amount: string;
  seats: number;
  rideId: string | null;
  failureReason: string | null;
  checkout: {
    driver: "console" | "razorpay";
    orderId: string;
    keyId: string;
    amountPaise: number;
    currency: "INR";
  } | null;
};

type PaidResult = { gatewayPaymentId: string; signature: string };

// Display only: the server computes the fee that is actually charged.
export function fetchFeeQuote(vehicleId: string): Promise<{ seats: number; ratePerSeat: string; amount: string }> {
  return apiFetch(`/api/ride-payments/fee?vehicleId=${encodeURIComponent(vehicleId)}`);
}

// `body` is the same ride body that used to go to POST /api/rides.
export function createRidePayment(body: unknown): Promise<PaymentView> {
  return apiFetch("/api/ride-payments", { method: "POST", body });
}

export function verifyRidePayment(id: string, r: PaidResult): Promise<PaymentView> {
  return apiFetch(`/api/ride-payments/${id}/verify`, { method: "POST", body: r });
}

// Only works while the server's payment driver is "console" (else 404).
export function devPay(id: string): Promise<PaymentView> {
  return apiFetch(`/api/ride-payments/${id}/dev-pay`, { method: "POST" });
}

export function getRidePayment(id: string): Promise<PaymentView> {
  return apiFetch(`/api/ride-payments/${id}`);
}

interface RazorpayResponse {
  razorpay_payment_id: string;
  razorpay_signature: string;
}

interface RazorpayOptions {
  key: string;
  order_id: string;
  amount: number;
  currency: string;
  name: string;
  handler: (response: RazorpayResponse) => void;
  modal: { ondismiss: () => void };
}

declare global {
  interface Window {
    Razorpay?: new (options: RazorpayOptions) => { open(): void };
  }
}

const CHECKOUT_SRC = "https://checkout.razorpay.com/v1/checkout.js";
let scriptLoad: Promise<void> | null = null;

function loadCheckoutScript(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  scriptLoad ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = CHECKOUT_SRC;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      scriptLoad = null; // let a later attempt retry
      reject(new Error("Couldn't load the payment window. Check your connection and try again."));
    };
    document.body.appendChild(script);
  });
  return scriptLoad;
}

// Loads Razorpay Checkout on first use and opens it. Resolves once the window
// is open; the outcome arrives through the handlers.
export async function openCheckout(
  checkout: NonNullable<PaymentView["checkout"]>,
  h: { onPaid(r: PaidResult): void; onDismiss(): void },
): Promise<void> {
  await loadCheckoutScript();
  if (!window.Razorpay) throw new Error("The payment window is unavailable. Try again.");
  new window.Razorpay({
    key: checkout.keyId,
    order_id: checkout.orderId,
    amount: checkout.amountPaise,
    currency: checkout.currency,
    name: "Ride Share",
    handler: (r) => h.onPaid({ gatewayPaymentId: r.razorpay_payment_id, signature: r.razorpay_signature }),
    modal: { ondismiss: () => h.onDismiss() },
  }).open();
}
