-- Stopovers and per-seat pricing. Hand-edited so existing rows survive:
-- Booking.costShare is renamed (not dropped) to price, the new Booking columns
-- are backfilled before NOT NULL, and every existing ride gets stops 0/1 and
-- one RidePrice (0 -> 1) equal to its estimatedCost.

-- AlterTable: Booking (rename, add nullable, backfill, then tighten)
ALTER TABLE "Booking" RENAME COLUMN "costShare" TO "price";

ALTER TABLE "Booking"
ADD COLUMN     "seats" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "fromPosition" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "toPosition" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "fromLabel" TEXT,
ADD COLUMN     "toLabel" TEXT,
ADD COLUMN     "unitPrice" DECIMAL(10,2);

UPDATE "Booking" b
SET "fromLabel" = r."originLabel",
    "toLabel" = r."destLabel",
    "unitPrice" = b."price"
FROM "Ride" r
WHERE r."id" = b."rideId";

ALTER TABLE "Booking"
ALTER COLUMN "fromLabel" SET NOT NULL,
ALTER COLUMN "toLabel" SET NOT NULL,
ALTER COLUMN "unitPrice" SET NOT NULL,
ALTER COLUMN "seats" DROP DEFAULT,
ALTER COLUMN "fromPosition" DROP DEFAULT,
ALTER COLUMN "toPosition" DROP DEFAULT;

-- CreateTable
CREATE TABLE "RideStop" (
    "id" TEXT NOT NULL,
    "rideId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "RideStop_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RidePrice" (
    "rideId" TEXT NOT NULL,
    "fromPosition" INTEGER NOT NULL,
    "toPosition" INTEGER NOT NULL,
    "price" DECIMAL(10,2) NOT NULL,

    CONSTRAINT "RidePrice_pkey" PRIMARY KEY ("rideId","fromPosition","toPosition")
);

-- CreateIndex
CREATE INDEX "RideStop_lat_lng_idx" ON "RideStop"("lat", "lng");

-- CreateIndex
CREATE UNIQUE INDEX "RideStop_rideId_position_key" ON "RideStop"("rideId", "position");

-- AddForeignKey
ALTER TABLE "RideStop" ADD CONSTRAINT "RideStop_rideId_fkey" FOREIGN KEY ("rideId") REFERENCES "Ride"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RidePrice" ADD CONSTRAINT "RidePrice_rideId_fkey" FOREIGN KEY ("rideId") REFERENCES "Ride"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: every existing ride becomes a two-stop ride with one price.
INSERT INTO "RideStop" ("id", "rideId", "position", "label", "lat", "lng")
SELECT gen_random_uuid()::text, "id", 0, "originLabel", "originLat", "originLng" FROM "Ride";

INSERT INTO "RideStop" ("id", "rideId", "position", "label", "lat", "lng")
SELECT gen_random_uuid()::text, "id", 1, "destLabel", "destLat", "destLng" FROM "Ride";

INSERT INTO "RidePrice" ("rideId", "fromPosition", "toPosition", "price")
SELECT "id", 0, 1, "estimatedCost" FROM "Ride";
