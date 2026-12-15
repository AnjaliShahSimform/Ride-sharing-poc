import { useQuery } from "@tanstack/react-query";
import { formatPrice } from "../lib/fare";
import { fetchFeeQuote } from "../lib/payments";

// The fee the driver pays to post a ride with this vehicle. Display only: the
// server computes the amount actually charged.
export function PlatformFeeNotice({ vehicleId }: { vehicleId: string }) {
  const { data, error } = useQuery({
    queryKey: ["ride-payment-fee", vehicleId],
    queryFn: () => fetchFeeQuote(vehicleId),
    enabled: Boolean(vehicleId),
    retry: false,
  });

  if (!vehicleId) return null;
  if (error) return <p className="text-sm text-red-600">{error instanceof Error ? error.message : "Couldn't load the platform fee."}</p>;
  if (!data) return null;

  return (
    <p className="rounded-md bg-blue-50 px-3 py-2 text-sm text-blue-800">
      Platform fee: {data.seats} seats x {formatPrice(data.ratePerSeat)} = {formatPrice(data.amount)}. Non-refundable,
      even if you cancel the ride.
    </p>
  );
}
