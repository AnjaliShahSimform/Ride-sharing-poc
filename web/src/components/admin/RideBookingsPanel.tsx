import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "../../lib/api";
import { formatPrice } from "../../lib/fare";
import { ListError, ListLoading } from "./ListMessages";

interface AdminRideBooking {
  id: string;
  status: "CONFIRMED" | "CANCELLED";
  seats: number;
  unitPrice: string;
  price: string;
  fromLabel: string;
  toLabel: string;
  createdAt: string;
  cancelledAt: string | null;
  rider: { id: string; name: string; email: string; phone: string };
}

const statusBadgeClass: Record<AdminRideBooking["status"], string> = {
  CONFIRMED: "bg-green-100 text-green-700",
  CANCELLED: "bg-gray-100 text-gray-600",
};

const statusLabel: Record<AdminRideBooking["status"], string> = {
  CONFIRMED: "Confirmed",
  CANCELLED: "Cancelled",
};

// The riders (confirmed and cancelled) of one ride, shown when an admin expands its row.
export function RideBookingsPanel({ rideId }: { rideId: string }) {
  const { data, isLoading, isError, error } = useQuery<AdminRideBooking[]>({
    queryKey: ["admin", "rides", rideId, "bookings"],
    queryFn: () => apiFetch(`/api/admin/rides/${rideId}/bookings`),
  });

  if (isLoading) return <ListLoading />;
  if (isError) return <ListError what="bookings" error={error} />;
  if (!data || data.length === 0) return <p className="text-sm text-gray-500">No bookings yet</p>;

  return (
    <table className="w-full text-left text-xs">
      <thead className="text-gray-500">
        <tr>
          <th className="px-3 py-2 font-medium">Rider</th>
          <th className="px-3 py-2 font-medium">Email</th>
          <th className="px-3 py-2 font-medium">Phone</th>
          <th className="px-3 py-2 font-medium">Stretch</th>
          <th className="px-3 py-2 font-medium">Seats</th>
          <th className="px-3 py-2 font-medium">Price</th>
          <th className="px-3 py-2 font-medium">Status</th>
          <th className="px-3 py-2 font-medium">Booked</th>
          <th className="px-3 py-2 font-medium">Cancelled</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-gray-200">
        {data.map((b) => (
          <tr key={b.id}>
            <td className="px-3 py-2 font-medium text-gray-900">{b.rider.name}</td>
            <td className="px-3 py-2 text-gray-600">{b.rider.email}</td>
            <td className="px-3 py-2 text-gray-600">{b.rider.phone}</td>
            <td className="px-3 py-2 text-gray-600">
              {b.fromLabel} → {b.toLabel}
            </td>
            <td className="px-3 py-2 text-gray-600">{b.seats}</td>
            <td className="px-3 py-2 text-gray-600">{formatPrice(b.price)}</td>
            <td className="px-3 py-2">
              <span className={`rounded-full px-2 py-0.5 font-medium ${statusBadgeClass[b.status]}`}>
                {statusLabel[b.status]}
              </span>
            </td>
            <td className="px-3 py-2 text-gray-500">{new Date(b.createdAt).toLocaleString()}</td>
            <td className="px-3 py-2 text-gray-500">
              {b.cancelledAt ? new Date(b.cancelledAt).toLocaleString() : "—"}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
