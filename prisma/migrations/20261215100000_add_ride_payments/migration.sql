-- CreateEnum
CREATE TYPE "RidePaymentStatus" AS ENUM ('CREATED', 'RIDE_CREATED', 'REFUND_PENDING', 'REFUNDED', 'EXPIRED');

-- CreateTable
CREATE TABLE "RidePayment" (
    "id" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "vehicleId" TEXT,
    "seats" INTEGER NOT NULL,
    "ratePerSeat" DECIMAL(10,2) NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "payload" JSONB,
    "status" "RidePaymentStatus" NOT NULL DEFAULT 'CREATED',
    "gatewayOrderId" TEXT NOT NULL,
    "gatewayPaymentId" TEXT,
    "gatewayRefundId" TEXT,
    "rideId" TEXT,
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paidAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RidePayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RidePayment_gatewayOrderId_key" ON "RidePayment"("gatewayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "RidePayment_gatewayPaymentId_key" ON "RidePayment"("gatewayPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "RidePayment_rideId_key" ON "RidePayment"("rideId");

-- CreateIndex
CREATE INDEX "RidePayment_status_createdAt_idx" ON "RidePayment"("status", "createdAt");

-- CreateIndex
CREATE INDEX "RidePayment_driverId_idx" ON "RidePayment"("driverId");

-- AddForeignKey
ALTER TABLE "RidePayment" ADD CONSTRAINT "RidePayment_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RidePayment" ADD CONSTRAINT "RidePayment_rideId_fkey" FOREIGN KEY ("rideId") REFERENCES "Ride"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: every ride that exists before this feature gets a mock payment record,
-- so "every ride has a payment" holds from day one (and the admin/refund code never
-- meets a ride without one). These rows are NOT real money: gatewayOrderId is
-- 'mock_<rideId>', there is no gatewayPaymentId, and 10.00 is the PLATFORM_FEE_PER_SEAT
-- default at the time of writing. Rides of every status are included.
-- vehicleId comes from the ride's vehicle snapshot where it has one.
INSERT INTO "RidePayment" (
    "id", "driverId", "vehicleId", "seats", "ratePerSeat", "amount", "currency", "payload",
    "status", "gatewayOrderId", "gatewayPaymentId", "gatewayRefundId", "rideId",
    "failureReason", "createdAt", "paidAt", "updatedAt"
)
SELECT
    gen_random_uuid()::text, r."driverId", rv."vehicleId", r."totalSeats", 10.00, r."totalSeats" * 10.00, 'INR', NULL,
    'RIDE_CREATED'::"RidePaymentStatus", 'mock_' || r."id", NULL, NULL, r."id",
    NULL, r."createdAt", r."createdAt", r."createdAt"
FROM "Ride" r
LEFT JOIN "RideVehicle" rv ON rv."rideId" = r."id";
