import { randomUUID } from "node:crypto";
import { CreateBucketCommand, DeleteObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Prisma, PrismaClient, Role, RideStatus, BookingStatus, VehicleStatus } from "@prisma/client";
import bcrypt from "bcryptjs";
import dotenv from "dotenv";
import { freeSeatsOnFullestLeg, freeSeatsOnStretch, legOccupancy } from "../src/modules/bookings/occupancy";
import { checkPrices } from "../src/lib/routePricing";
import { auditCleanupWhere, resolveSeedSettings } from "./seedSettings";

// Not `override`: a variable exported in the shell (say an explicit DATABASE_URL
// to seed a different database) still wins over .env, as it always has for the
// seed. The S3_* settings below are read from here too.
dotenv.config();

const prisma = new PrismaClient();
const SALT_ROUNDS = 10;

const HOUR = 60 * 60 * 1000;
const NOW = Date.now();

function daysFromNow(days: number, hour: number) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  date.setHours(hour, 0, 0, 0);
  return date;
}

function addHours(date: Date, hours: number) {
  return new Date(date.getTime() + hours * HOUR);
}

// Nothing in the seed may be timestamped in the future (an audit entry or a
// booking can't predate "now" less than an hour ago), so every history time
// is clamped to just before the moment the seed runs.
function clampPast(date: Date) {
  const limit = NOW - HOUR;
  return date.getTime() > limit ? new Date(limit) : date;
}

// ---------------------------------------------------------------------------
// Placeholder documents for the PENDING vehicles, so an admin can try the whole
// review (view both documents, then Approve) straight after seeding. They go
// into the same private bucket the API uses (the S3_* settings; MinIO locally).
// Storage that isn't configured or isn't reachable is skipped with a note, never
// an error — and a document row is only ever written after its file is stored,
// so nothing can point at a missing file. The files are tiny generated PDFs that
// state the plate the admin is meant to check, marked as demo data.
// ---------------------------------------------------------------------------
function storageFromEnv() {
  const { S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY, S3_REGION } = process.env;
  if (!S3_ENDPOINT || !S3_BUCKET || !S3_ACCESS_KEY || !S3_SECRET_KEY) {
    return null;
  }
  return {
    bucket: S3_BUCKET,
    client: new S3Client({
      region: S3_REGION || "us-east-1",
      endpoint: S3_ENDPOINT,
      forcePathStyle: true, // MinIO and most S3-compatible hosts need path-style URLs
      credentials: { accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY },
    }),
  };
}
type Storage = NonNullable<ReturnType<typeof storageFromEnv>>;

async function ensureBucket({ client, bucket }: Storage) {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  }
}

async function removeObjects({ client, bucket }: Storage, keys: string[]) {
  await Promise.allSettled(keys.map((Key) => client.send(new DeleteObjectCommand({ Bucket: bucket, Key }))));
}

// A minimal but valid one-page PDF (ASCII text only, standard Helvetica).
function placeholderPdf(lines: string[]): Buffer {
  const escape = (text: string) => text.replace(/[\\()]/g, "\\$&");
  const content = ["BT", "/F1 14 Tf", "72 720 Td", "20 TL", ...lines.map((line) => `(${escape(line)}) Tj T*`), "ET"].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 4 0 R >> >> >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

// ---------------------------------------------------------------------------
// Users. Every account shares one password (see seedSettings.ts). ADMIN has no self-service signup
// path (auth.schemas.ts's signupSchema only accepts DRIVER/RIDER), so this
// seed is where the admin account gets created. Every user holds exactly one
// role: an account is a driver, a rider or the admin, never a mix.
// ---------------------------------------------------------------------------
const USER_DEFS = {
  dara: { name: "Dara Driver", email: "dara.driver@example.com", phone: "9000000001", roles: [Role.DRIVER] },
  ravi: { name: "Ravi Driver", email: "ravi.driver@example.com", phone: "9000000002", roles: [Role.DRIVER] },
  priya: { name: "Priya Driver", email: "priya.driver@example.com", phone: "9000000005", roles: [Role.DRIVER] },
  kiran: { name: "Kiran Driver", email: "kiran.driver@example.com", phone: "9000000006", roles: [Role.DRIVER] },
  meera: { name: "Meera Driver", email: "meera.driver@example.com", phone: "9000000010", roles: [Role.DRIVER] },
  vikram: { name: "Vikram Driver", email: "vikram.driver@example.com", phone: "9000000011", roles: [Role.DRIVER] },
  aditi: { name: "Aditi Driver", email: "aditi.driver@example.com", phone: "9000000016", roles: [Role.DRIVER] },
  rina: { name: "Rina Rider", email: "rina.rider@example.com", phone: "9000000003", roles: [Role.RIDER] },
  sam: { name: "Sam Rider", email: "sam.rider@example.com", phone: "9000000004", roles: [Role.RIDER] },
  neha: { name: "Neha Rider", email: "neha.rider@example.com", phone: "9000000007", roles: [Role.RIDER] },
  arjun: { name: "Arjun Rider", email: "arjun.rider@example.com", phone: "9000000008", roles: [Role.RIDER] },
  isha: { name: "Isha Rider", email: "isha.rider@example.com", phone: "9000000012", roles: [Role.RIDER] },
  rohan: { name: "Rohan Rider", email: "rohan.rider@example.com", phone: "9000000013", roles: [Role.RIDER] },
  tanvi: { name: "Tanvi Rider", email: "tanvi.rider@example.com", phone: "9000000014", roles: [Role.RIDER] },
  karan: { name: "Karan Rider", email: "karan.rider@example.com", phone: "9000000015", roles: [Role.RIDER] },
  admin: { name: "Admin", email: "admin@example.com", phone: "9000000009", roles: [Role.ADMIN] },
} as const;
type UserKey = keyof typeof USER_DEFS;

// ---------------------------------------------------------------------------
// Vehicles — one of every state. Seeded vehicles skip the document workflow
// (like the seed already skips signup): the APPROVED ones let drivers post rides
// straight away, the PENDING ones fill the admin review queue (with placeholder
// documents when storage is set up, so Approve is clickable — see above), and
// the REJECTED one shows the rejection note and the resubmit path.
// Plates follow the app's Indian-plate format; `plateKey` is the unique handle
// and is NULL for a REJECTED vehicle (frees the plate), as in the real flow.
// ---------------------------------------------------------------------------
interface VehicleDef {
  owner: UserKey;
  make: string;
  model: string;
  colour: string;
  plateNumber: string;
  seatCapacity: number;
  status: VehicleStatus;
  createdDaysAgo: number;
  rejectionNote?: string;
}
const VEHICLE_DEFS = {
  swift: { owner: "dara", make: "Maruti", model: "Swift", colour: "White", plateNumber: "GJ01AB1234", seatCapacity: 4, status: "APPROVED", createdDaysAgo: 45 },
  creta: { owner: "ravi", make: "Hyundai", model: "Creta", colour: "Grey", plateNumber: "MH12CD5678", seatCapacity: 4, status: "APPROVED", createdDaysAgo: 44 },
  city: { owner: "priya", make: "Honda", model: "City", colour: "Black", plateNumber: "KA03EF9012", seatCapacity: 4, status: "APPROVED", createdDaysAgo: 43 },
  innova: { owner: "kiran", make: "Toyota", model: "Innova", colour: "Silver", plateNumber: "DL8CAF3456", seatCapacity: 6, status: "APPROVED", createdDaysAgo: 42 },
  punch: { owner: "meera", make: "Tata", model: "Punch", colour: "Orange", plateNumber: "TN09JK2468", seatCapacity: 4, status: "APPROVED", createdDaysAgo: 41 },
  xuv: { owner: "meera", make: "Mahindra", model: "XUV700", colour: "Red", plateNumber: "TN10LM1357", seatCapacity: 6, status: "APPROVED", createdDaysAgo: 35 },
  seltos: { owner: "vikram", make: "Kia", model: "Seltos", colour: "White", plateNumber: "UP32NP8642", seatCapacity: 4, status: "APPROVED", createdDaysAgo: 40 },
  i20: { owner: "aditi", make: "Hyundai", model: "i20", colour: "Blue", plateNumber: "MP09ST1122", seatCapacity: 4, status: "APPROVED", createdDaysAgo: 30 },
  nexon: { owner: "kiran", make: "Tata", model: "Nexon", colour: "Blue", plateNumber: "RJ14GH7890", seatCapacity: 4, status: "PENDING", createdDaysAgo: 2 },
  kiger: { owner: "aditi", make: "Renault", model: "Kiger", colour: "Yellow", plateNumber: "MP04UV3344", seatCapacity: 4, status: "PENDING", createdDaysAgo: 1 },
  ertiga: {
    owner: "vikram",
    make: "Maruti",
    model: "Ertiga",
    colour: "Grey",
    plateNumber: "HR26QR9753",
    seatCapacity: 6,
    status: "REJECTED",
    createdDaysAgo: 12,
    rejectionNote: "The plate on the RC does not match the registration number entered. Please re-upload the correct RC.",
  },
} satisfies Record<string, VehicleDef>;
type VehicleKey = keyof typeof VEHICLE_DEFS;

// ---------------------------------------------------------------------------
// Rides and their bookings. Departures are relative to the day the seed runs.
// Every number that has to agree is derived by simulateRide() from the booking
// list, never typed by hand: seatsAvailable, each booking's price, the
// cancellation timestamps and the audit trail all come from one timeline.
// A ride without `vehicle` is a "legacy" ride (posted before vehicles existed):
// it has no snapshot, which the UI shows as "vehicle details not provided".
// ---------------------------------------------------------------------------
interface Place {
  label: string;
  lat: number;
  lng: number;
}
const AHMEDABAD: Place = { label: "Ahmedabad", lat: 23.0225, lng: 72.5714 };
const MUMBAI: Place = { label: "Mumbai", lat: 19.076, lng: 72.8777 };
const VADODARA: Place = { label: "Vadodara", lat: 22.3072, lng: 73.1812 };
const SURAT: Place = { label: "Surat", lat: 21.1702, lng: 72.8311 };
const DELHI: Place = { label: "Delhi", lat: 28.7041, lng: 77.1025 };
const JAIPUR: Place = { label: "Jaipur", lat: 26.9124, lng: 75.7873 };
const CHANDIGARH: Place = { label: "Chandigarh", lat: 30.7333, lng: 76.7794 };
const BANGALORE: Place = { label: "Bangalore", lat: 12.9716, lng: 77.5946 };
const CHENNAI: Place = { label: "Chennai", lat: 13.0827, lng: 80.2707 };
const COIMBATORE: Place = { label: "Coimbatore", lat: 11.0168, lng: 76.9558 };
const PUNE: Place = { label: "Pune", lat: 18.5204, lng: 73.8567 };
const HYDERABAD: Place = { label: "Hyderabad", lat: 17.385, lng: 78.4867 };
const KOLKATA: Place = { label: "Kolkata", lat: 22.5726, lng: 88.3639 };
const BHUBANESWAR: Place = { label: "Bhubaneswar", lat: 20.2961, lng: 85.8245 };
const KOCHI: Place = { label: "Kochi", lat: 9.9312, lng: 76.2673 };
const THIRUVANANTHAPURAM: Place = { label: "Thiruvananthapuram", lat: 8.5241, lng: 76.9366 };
const LUCKNOW: Place = { label: "Lucknow", lat: 26.8467, lng: 80.9462 };
const KANPUR: Place = { label: "Kanpur", lat: 26.4499, lng: 80.3319 };
const INDORE: Place = { label: "Indore", lat: 22.7196, lng: 75.8577 };
const BHOPAL: Place = { label: "Bhopal", lat: 23.2599, lng: 77.4126 };

type BookingState = "CONFIRMED" | "RIDER_CANCELLED";
interface BookingSpec {
  rider: UserKey;
  // Stop positions (0 = origin, last = destination) and seats; the defaults are
  // the whole trip and one seat.
  from?: number;
  to?: number;
  seats?: number;
  // CONFIRMED stays confirmed — unless the ride itself is CANCELLED by its
  // driver, in which case it is flipped to CANCELLED along with the ride.
  state: BookingState;
}
interface RideSpec {
  driver: UserKey;
  vehicle?: VehicleKey;
  from: Place;
  to: Place;
  day: number;
  hour: number;
  // Only for a ride without a vehicle: a ride with one always has the vehicle's
  // seat capacity, exactly as the API sets it.
  seats?: number;
  // Up to three stops between `from` and `to`, in driving order. With them,
  // `prices` is the full per-seat grid (key "i-j" for stop i -> stop j) and
  // `cost` must equal the origin -> destination price; without them, `cost`
  // is the single per-seat price of the one stretch.
  stopovers?: Place[];
  prices?: Record<string, string>;
  cost: string;
  status: RideStatus;
  postedDaysBefore: number;
  edited?: boolean;
  // Closed by the background job instead of the driver: COMPLETED needs at
  // least one confirmed rider (AUTO_COMPLETED); CANCELLED needs none
  // (EXPIRED_NO_BOOKINGS).
  closedBySystem?: boolean;
  bookings?: BookingSpec[];
}

const RIDE_SPECS: RideSpec[] = [
  // --- Dara (Swift, 4 seats) — Ahmedabad hub: one of every status. ---
  { driver: "dara", vehicle: "swift", from: AHMEDABAD, to: MUMBAI, day: 3, hour: 7, cost: "1200.00", status: RideStatus.SCHEDULED, postedDaysBefore: 6 },
  { driver: "dara", vehicle: "swift", from: AHMEDABAD, to: MUMBAI, day: 10, hour: 9, cost: "1350.00", status: RideStatus.SCHEDULED, postedDaysBefore: 4, bookings: [{ rider: "rina", state: "CONFIRMED" }] },
  { driver: "dara", vehicle: "swift", from: AHMEDABAD, to: VADODARA, day: -2, hour: 8, cost: "450.00", status: RideStatus.COMPLETED, postedDaysBefore: 8, bookings: [{ rider: "sam", state: "CONFIRMED" }, { rider: "neha", state: "CONFIRMED" }, { rider: "isha", state: "CONFIRMED" }] },
  { driver: "dara", vehicle: "swift", from: AHMEDABAD, to: SURAT, day: 5, hour: 6, cost: "600.00", status: RideStatus.CANCELLED, postedDaysBefore: 7, bookings: [{ rider: "arjun", state: "CONFIRMED" }, { rider: "rohan", state: "CONFIRMED" }] },
  { driver: "dara", from: AHMEDABAD, to: SURAT, day: -20, hour: 7, seats: 3, cost: "500.00", status: RideStatus.COMPLETED, postedDaysBefore: 5, bookings: [{ rider: "rina", state: "CONFIRMED" }, { rider: "sam", state: "CONFIRMED" }] },
  // Stopovers (Ahmedabad -> Vadodara -> Surat -> Mumbai), per-seat prices for every pair.
  // Rina rides the first stretch and Sam the rest, so the ride shows 3 of 4 seats free per leg.
  {
    driver: "dara",
    vehicle: "swift",
    from: AHMEDABAD,
    to: MUMBAI,
    stopovers: [VADODARA, SURAT],
    prices: { "0-1": "300.00", "1-2": "350.00", "2-3": "650.00", "0-2": "600.00", "1-3": "950.00", "0-3": "1200.00" },
    day: 7,
    hour: 6,
    cost: "1200.00",
    status: RideStatus.SCHEDULED,
    postedDaysBefore: 5,
    bookings: [{ rider: "rina", state: "CONFIRMED", from: 0, to: 1 }, { rider: "sam", state: "CONFIRMED", from: 1, to: 3 }],
  },
  // Same route, one rider booking two seats for the whole trip.
  {
    driver: "dara",
    vehicle: "swift",
    from: AHMEDABAD,
    to: MUMBAI,
    stopovers: [VADODARA, SURAT],
    prices: { "0-1": "320.00", "1-2": "380.00", "2-3": "700.00", "0-2": "650.00", "1-3": "1050.00", "0-3": "1350.00" },
    day: 13,
    hour: 7,
    cost: "1350.00",
    status: RideStatus.SCHEDULED,
    postedDaysBefore: 4,
    bookings: [{ rider: "neha", state: "CONFIRMED", seats: 2 }],
  },

  // --- Ravi (Creta, 4 seats) — long-haul north/south. ---
  { driver: "ravi", vehicle: "creta", from: DELHI, to: JAIPUR, day: 4, hour: 6, cost: "900.00", status: RideStatus.SCHEDULED, postedDaysBefore: 5 },
  { driver: "ravi", vehicle: "creta", from: DELHI, to: JAIPUR, day: 4, hour: 18, cost: "950.00", status: RideStatus.SCHEDULED, postedDaysBefore: 5, bookings: [{ rider: "sam", state: "CONFIRMED" }, { rider: "tanvi", state: "CONFIRMED" }] },
  { driver: "ravi", vehicle: "creta", from: BANGALORE, to: CHENNAI, day: 6, hour: 5, cost: "800.00", status: RideStatus.SCHEDULED, postedDaysBefore: 4, bookings: [{ rider: "karan", state: "CONFIRMED" }, { rider: "isha", state: "RIDER_CANCELLED" }] },
  { driver: "ravi", vehicle: "creta", from: DELHI, to: CHANDIGARH, day: -3, hour: 6, cost: "700.00", status: RideStatus.COMPLETED, postedDaysBefore: 9, bookings: [{ rider: "rina", state: "CONFIRMED" }, { rider: "neha", state: "CONFIRMED" }, { rider: "rohan", state: "CONFIRMED" }, { rider: "tanvi", state: "CONFIRMED" }] },

  // --- Priya (City, 4 seats) — Pune / Hyderabad. ---
  { driver: "priya", vehicle: "city", from: PUNE, to: HYDERABAD, day: 2, hour: 22, cost: "1100.00", status: RideStatus.SCHEDULED, postedDaysBefore: 6, bookings: [{ rider: "neha", state: "CONFIRMED" }, { rider: "arjun", state: "RIDER_CANCELLED" }] },
  { driver: "priya", vehicle: "city", from: PUNE, to: MUMBAI, day: 1, hour: 7, cost: "350.00", status: RideStatus.SCHEDULED, postedDaysBefore: 5, bookings: [{ rider: "rina", state: "CONFIRMED" }, { rider: "sam", state: "CONFIRMED" }, { rider: "neha", state: "CONFIRMED" }] },
  { driver: "priya", vehicle: "city", from: HYDERABAD, to: BANGALORE, day: 8, hour: 6, cost: "1050.00", status: RideStatus.SCHEDULED, postedDaysBefore: 3, edited: true },
  { driver: "priya", vehicle: "city", from: PUNE, to: MUMBAI, day: -9, hour: 7, cost: "350.00", status: RideStatus.COMPLETED, postedDaysBefore: 6, closedBySystem: true, bookings: [{ rider: "isha", state: "CONFIRMED" }, { rider: "karan", state: "CONFIRMED" }] },

  // --- Kiran (Innova, 6 seats) — east coast / Kerala. ---
  { driver: "kiran", vehicle: "innova", from: KOLKATA, to: BHUBANESWAR, day: 7, hour: 6, cost: "700.00", status: RideStatus.SCHEDULED, postedDaysBefore: 5, bookings: [{ rider: "arjun", state: "CONFIRMED" }] },
  { driver: "kiran", vehicle: "innova", from: KOCHI, to: BANGALORE, day: 9, hour: 20, cost: "950.00", status: RideStatus.SCHEDULED, postedDaysBefore: 4 },
  { driver: "kiran", vehicle: "innova", from: KOCHI, to: THIRUVANANTHAPURAM, day: -5, hour: 9, cost: "400.00", status: RideStatus.COMPLETED, postedDaysBefore: 7, bookings: [{ rider: "rina", state: "CONFIRMED" }, { rider: "tanvi", state: "CONFIRMED" }] },
  { driver: "kiran", vehicle: "innova", from: KOCHI, to: THIRUVANANTHAPURAM, day: 12, hour: 6, cost: "500.00", status: RideStatus.SCHEDULED, postedDaysBefore: 3, bookings: [{ rider: "sam", state: "CONFIRMED" }, { rider: "neha", state: "CONFIRMED" }, { rider: "isha", state: "CONFIRMED" }, { rider: "rohan", state: "CONFIRMED" }, { rider: "karan", state: "CONFIRMED" }] },

  // --- Meera (Punch 4 seats, XUV700 6 seats) — Tamil Nadu; two approved vehicles. ---
  { driver: "meera", vehicle: "punch", from: CHENNAI, to: COIMBATORE, day: 3, hour: 6, cost: "650.00", status: RideStatus.SCHEDULED, postedDaysBefore: 4, bookings: [{ rider: "rohan", state: "CONFIRMED" }] },
  { driver: "meera", vehicle: "xuv", from: CHENNAI, to: COIMBATORE, day: 11, hour: 7, cost: "700.00", status: RideStatus.SCHEDULED, postedDaysBefore: 3, bookings: [{ rider: "arjun", state: "CONFIRMED" }] },
  { driver: "meera", vehicle: "punch", from: BANGALORE, to: CHENNAI, day: -1, hour: 6, cost: "800.00", status: RideStatus.COMPLETED, postedDaysBefore: 6, bookings: [{ rider: "karan", state: "CONFIRMED" }, { rider: "tanvi", state: "RIDER_CANCELLED" }] },
  { driver: "meera", vehicle: "punch", from: COIMBATORE, to: CHENNAI, day: -2, hour: 9, cost: "650.00", status: RideStatus.CANCELLED, postedDaysBefore: 5, closedBySystem: true },

  // --- Vikram (Seltos, 4 seats) — Uttar Pradesh; his Ertiga was rejected. ---
  { driver: "vikram", vehicle: "seltos", from: LUCKNOW, to: KANPUR, day: 2, hour: 8, cost: "300.00", status: RideStatus.SCHEDULED, postedDaysBefore: 4, bookings: [{ rider: "rina", state: "CONFIRMED" }, { rider: "rohan", state: "CONFIRMED" }, { rider: "karan", state: "RIDER_CANCELLED" }] },
  { driver: "vikram", vehicle: "seltos", from: LUCKNOW, to: DELHI, day: 14, hour: 5, cost: "1500.00", status: RideStatus.SCHEDULED, postedDaysBefore: 3 },
  { driver: "vikram", vehicle: "seltos", from: DELHI, to: LUCKNOW, day: -4, hour: 5, cost: "1400.00", status: RideStatus.CANCELLED, postedDaysBefore: 8, bookings: [{ rider: "sam", state: "CONFIRMED" }, { rider: "isha", state: "CONFIRMED" }] },

  // --- Aditi (i20, 4 seats) — DRIVER; her Kiger is still pending. ---
  { driver: "aditi", vehicle: "i20", from: INDORE, to: BHOPAL, day: 5, hour: 7, cost: "400.00", status: RideStatus.SCHEDULED, postedDaysBefore: 4, bookings: [{ rider: "neha", state: "CONFIRMED" }] },
  { driver: "aditi", vehicle: "i20", from: BHOPAL, to: INDORE, day: -6, hour: 7, cost: "400.00", status: RideStatus.COMPLETED, postedDaysBefore: 6, bookings: [{ rider: "arjun", state: "CONFIRMED" }, { rider: "tanvi", state: "CONFIRMED" }] },
];

// ---------------------------------------------------------------------------
// Replays one ride's history in time order and returns every row the ride
// needs. It mirrors what the services do: a booking fixes its price at the
// ride's per-seat price for its stretch times its seats and writes Booking
// CREATED (the price never changes afterwards); a rider cancelling writes
// Booking CANCELLED and gives its seats back on its own stretch; a driver
// cancelling the ride flips the remaining CONFIRMED bookings to CANCELLED but
// does NOT give seats back (transitionRide); completing leaves bookings as
// they are. seatsAvailable is derived like the services do: free seats on the
// fullest leg of the CONFIRMED bookings (occupancy.ts).
// ---------------------------------------------------------------------------
type AuditRow = Prisma.AuditLogCreateManyInput;

function simulateRide(spec: RideSpec, ids: Record<UserKey, string>, vehicleIds: Record<VehicleKey, string>) {
  const rideId = randomUUID();
  const departure = daysFromNow(spec.day, spec.hour);
  const createdAt = clampPast(addHours(departure, -spec.postedDaysBefore * 24));
  const driverId = ids[spec.driver];
  const cost = new Prisma.Decimal(spec.cost);
  const bookingSpecs = spec.bookings ?? [];
  const rideName = `Ride ${spec.from.label}->${spec.to.label}`;

  // Stops 0..n and the per-seat price grid. A ride without stopovers has the one
  // pair 0 -> 1 priced at `cost`. The grid goes through the same rules the API
  // applies (complete, inside the fare band, monotonic), so the seed fails loudly
  // instead of writing data the app would refuse.
  const stops: Place[] = [spec.from, ...(spec.stopovers ?? []), spec.to];
  const lastStop = stops.length - 1;
  const priceGrid: Record<string, string> = spec.prices ?? { [`0-${lastStop}`]: spec.cost };
  const pairPrices = Object.entries(priceGrid).map(([pair, price]) => {
    const [fromPosition, toPosition] = pair.split("-").map(Number);
    return { fromPosition, toPosition, price };
  });
  const priceIssues = checkPrices(stops, pairPrices);
  if (priceIssues.length > 0) throw new Error(`${rideName}: ${priceIssues.map((i) => i.message).join("; ")}`);
  if (!cost.equals(new Prisma.Decimal(priceGrid[`0-${lastStop}`]))) throw new Error(`${rideName}: cost must equal the origin -> destination price`);
  const pairPrice = (from: number, to: number) => new Prisma.Decimal(priceGrid[`${from}-${to}`]);

  const vehicleDef = spec.vehicle ? VEHICLE_DEFS[spec.vehicle] : undefined;
  if (spec.vehicle && vehicleDef) {
    // Guard against a typo in the tables above silently seeding data the app
    // itself would refuse: own vehicle, APPROVED, and enough seats.
    if (vehicleDef.owner !== spec.driver) throw new Error(`Ride ${spec.from.label}->${spec.to.label}: ${spec.vehicle} is not ${spec.driver}'s vehicle`);
    if (vehicleDef.status !== "APPROVED") throw new Error(`Ride ${spec.from.label}->${spec.to.label}: ${spec.vehicle} is not APPROVED`);
    if (spec.seats !== undefined) throw new Error(`Ride ${spec.from.label}->${spec.to.label}: seats come from the vehicle, drop "seats"`);
  }
  const totalSeats = vehicleDef ? vehicleDef.seatCapacity : spec.seats;
  if (totalSeats === undefined) throw new Error(`Ride ${spec.from.label}->${spec.to.label}: a ride without a vehicle needs "seats"`);
  if (spec.closedBySystem && spec.status === RideStatus.COMPLETED && bookingSpecs.length === 0) throw new Error("A system-completed ride needs confirmed riders");
  if (spec.closedBySystem && spec.status === RideStatus.CANCELLED && bookingSpecs.length > 0) throw new Error("A system-expired ride has no bookings");
  // Every booking's stretch, resolved from the spec's defaults.
  const stretches = bookingSpecs.map((b) => ({
    from: b.from ?? 0,
    to: b.to ?? lastStop,
    seats: b.seats ?? 1,
  }));
  bookingSpecs.forEach((b, idx) => {
    if (!USER_DEFS[b.rider].roles.some((r) => r === Role.RIDER)) throw new Error(`${b.rider} is not a RIDER`);
    if (b.rider === spec.driver) throw new Error(`${b.rider} cannot book their own ride`);
    const { from, to, seats } = stretches[idx];
    if (!(from >= 0 && from < to && to <= lastStop)) throw new Error(`${rideName}: ${b.rider}'s stretch ${from} -> ${to} is not on the route`);
    if (!Number.isInteger(seats) || seats < 1 || seats > 8) throw new Error(`${rideName}: ${b.rider}'s seats must be 1..8`);
  });

  const audits: AuditRow[] = [];
  const audit = (action: string, actorId: string, at: Date, metadata?: Prisma.InputJsonValue, entityType = "Ride", entityId = rideId) => {
    audits.push({ entityType, entityId, action, actorId, createdAt: at, ...(metadata === undefined ? {} : { metadata }) });
  };

  audit("CREATED", driverId, createdAt, spec.vehicle ? { vehicleId: vehicleIds[spec.vehicle] } : undefined);
  if (spec.edited) {
    audit("UPDATED", driverId, clampPast(addHours(createdAt, 2)), spec.vehicle ? { vehicleId: vehicleIds[spec.vehicle] } : undefined);
  }

  // Timeline events, in time order. A rider's cancellation can't be on or after
  // the ride's departure day (rideTime.ts), so it is capped at 00:00 of that day.
  const dayStart = new Date(departure);
  dayStart.setHours(0, 0, 0, 0);
  type Event = { at: Date; kind: "BOOK" | "RIDER_CANCEL"; idx: number };
  const events: Event[] = [];
  const bookedAt: Date[] = [];
  bookingSpecs.forEach((b, idx) => {
    const booked = clampPast(addHours(createdAt, 4 * (idx + 1)));
    bookedAt.push(booked);
    events.push({ at: booked, kind: "BOOK", idx });
    if (b.state === "RIDER_CANCELLED") {
      const cancelAt = clampPast(new Date(Math.min(addHours(booked, 5).getTime(), dayStart.getTime() - HOUR)));
      events.push({ at: cancelAt < booked ? booked : cancelAt, kind: "RIDER_CANCEL", idx });
    }
  });
  events.sort((a, b) => a.at.getTime() - b.at.getTime()); // stable: ties keep booking-before-cancel order

  const bookingIds = bookingSpecs.map(() => randomUUID());
  const confirmed = new Set<number>();
  // A booking's price is fixed when it is made: the stretch's per-seat price times its seats.
  const unitPrices = stretches.map((s) => pairPrice(s.from, s.to));
  const prices = stretches.map((s, idx) => unitPrices[idx].times(s.seats));
  const cancelledAt: (Date | null)[] = bookingSpecs.map(() => null);
  let lastEventAt = createdAt;
  const confirmedStretches = () => [...confirmed].map((idx) => ({ fromPosition: stretches[idx].from, toPosition: stretches[idx].to, seats: stretches[idx].seats }));

  for (const ev of events) {
    const riderId = ids[bookingSpecs[ev.idx].rider];
    if (ev.kind === "BOOK") {
      // The same check bookSeat makes: every leg of the stretch must have room.
      const { from, to, seats } = stretches[ev.idx];
      if (freeSeatsOnStretch(totalSeats, legOccupancy(confirmedStretches(), lastStop), from, to) < seats) {
        throw new Error(`${rideName}: not enough seats for ${bookingSpecs[ev.idx].rider}'s booking`);
      }
      confirmed.add(ev.idx);
      audit("CREATED", riderId, ev.at, { rideId, fromPosition: from, toPosition: to, seats, price: prices[ev.idx].toString() }, "Booking", bookingIds[ev.idx]);
    } else {
      confirmed.delete(ev.idx);
      cancelledAt[ev.idx] = ev.at;
      audit("CANCELLED", riderId, ev.at, { rideId }, "Booking", bookingIds[ev.idx]);
    }
    lastEventAt = ev.at;
  }

  // Free seats on the fullest leg of the CONFIRMED bookings at this point. A
  // rider's cancellation gave its seats back; a driver cancelling the ride
  // below does not (seatsAvailable is left as it was, like the real transition).
  const seatsAvailable = freeSeatsOnFullestLeg(totalSeats, legOccupancy(confirmedStretches(), lastStop));

  if (spec.status === RideStatus.COMPLETED) {
    if (spec.closedBySystem) {
      audit("COMPLETED", "system", clampPast(addHours(departure, 13)), { reason: "AUTO_COMPLETED" });
    } else {
      audit("COMPLETED", driverId, clampPast(addHours(departure, 2)));
    }
  } else if (spec.status === RideStatus.CANCELLED) {
    if (spec.closedBySystem) {
      audit("CANCELLED", "system", clampPast(addHours(departure, 13)), { reason: "EXPIRED_NO_BOOKINGS" });
    } else {
      // The driver cancels the ride before its departure day; every still-CONFIRMED
      // booking is cancelled with it, in the same step.
      const cancelAt = clampPast(new Date(Math.min(addHours(lastEventAt, 6).getTime(), dayStart.getTime() - HOUR)));
      const at = cancelAt < lastEventAt ? lastEventAt : cancelAt;
      const cascaded = [...confirmed];
      for (const idx of cascaded) cancelledAt[idx] = at;
      audit("CANCELLED", driverId, at, { cascadedBookingIds: cascaded.map((idx) => bookingIds[idx]) });
      confirmed.clear();
    }
  }

  const rideRow: Prisma.RideCreateManyInput = {
    id: rideId,
    driverId,
    originLabel: spec.from.label,
    originLat: spec.from.lat,
    originLng: spec.from.lng,
    destLabel: spec.to.label,
    destLat: spec.to.lat,
    destLng: spec.to.lng,
    departureTime: departure,
    totalSeats,
    seatsAvailable,
    estimatedCost: cost,
    status: spec.status,
    createdAt,
  };

  // Fresh ids every run: a booking points at a stop by id, and ids are never reused.
  const stopRows: Prisma.RideStopCreateManyInput[] = stops.map((place, position) => ({
    id: randomUUID(),
    rideId,
    position,
    label: place.label,
    lat: place.lat,
    lng: place.lng,
  }));
  const priceRows: Prisma.RidePriceCreateManyInput[] = pairPrices.map((p) => ({ rideId, ...p }));

  const bookingRows: Prisma.BookingCreateManyInput[] = bookingSpecs.map((b, idx) => ({
    id: bookingIds[idx],
    rideId,
    riderId: ids[b.rider],
    status: cancelledAt[idx] ? BookingStatus.CANCELLED : BookingStatus.CONFIRMED,
    seats: stretches[idx].seats,
    fromPosition: stretches[idx].from,
    toPosition: stretches[idx].to,
    fromLabel: stops[stretches[idx].from].label,
    toLabel: stops[stretches[idx].to].label,
    unitPrice: unitPrices[idx],
    price: prices[idx],
    createdAt: bookedAt[idx],
    cancelledAt: cancelledAt[idx],
  }));

  const snapshotRow: Prisma.RideVehicleCreateManyInput | undefined =
    spec.vehicle && vehicleDef
      ? {
          rideId,
          vehicleId: vehicleIds[spec.vehicle],
          make: vehicleDef.make,
          model: vehicleDef.model,
          colour: vehicleDef.colour,
          plate: vehicleDef.plateNumber,
        }
      : undefined;

  return { rideRow, stopRows, priceRows, bookingRows, snapshotRow, audits };
}

async function main() {
  // First thing, before any query: refuses a non-local database unless it was
  // asked for explicitly with a strong password (see prisma/seedSettings.ts).
  const settings = resolveSeedSettings({
    databaseUrl: process.env.DATABASE_URL,
    argv: process.argv,
    env: process.env,
  });
  console.log(`Seeding ${settings.target}`);
  const passwordHash = await bcrypt.hash(settings.password, SALT_ROUNDS);

  const ids = {} as Record<UserKey, string>;
  for (const key of Object.keys(USER_DEFS) as UserKey[]) {
    const def = USER_DEFS[key];
    const user = await prisma.user.upsert({
      where: { email: def.email },
      update: {},
      create: { name: def.name, email: def.email, phone: def.phone, passwordHash, roles: [...def.roles], createdAt: daysFromNow(-60, 10), phoneVerifiedAt: daysFromNow(-60, 10) },
    });
    ids[key] = user.id;
  }
  const seededUserIds = Object.values(ids);
  const seededDriverIds = (Object.keys(USER_DEFS) as UserKey[])
    .filter((key) => USER_DEFS[key].roles.some((r) => r === Role.DRIVER))
    .map((key) => ids[key]);

  // Re-running the seed must not pile up duplicates: clear everything these
  // seeded drivers own, children before parents (FK order), plus the audit
  // trail for it. AuditLog has no foreign keys, so it is matched by the ids it
  // refers to and, on a local database only, by the seeded users who acted.
  // OutboxEvent is deliberately never seeded — a running email relay would try to send it for real.
  const oldRides = await prisma.ride.findMany({ where: { driverId: { in: seededDriverIds } }, select: { id: true } });
  const oldBookings = await prisma.booking.findMany({ where: { rideId: { in: oldRides.map((r) => r.id) } }, select: { id: true } });
  const oldVehicles = await prisma.vehicle.findMany({ where: { ownerId: { in: seededDriverIds } }, select: { id: true } });
  const oldDocuments = await prisma.vehicleDocument.findMany({
    where: { vehicleId: { in: oldVehicles.map((v) => v.id) } },
    select: { storageKey: true },
  });
  await prisma.auditLog.deleteMany({
    where: auditCleanupWhere({
      local: settings.local,
      seededUserIds,
      entityIds: [...oldRides, ...oldBookings, ...oldVehicles].map((row) => row.id),
    }),
  });
  await prisma.booking.deleteMany({ where: { ride: { driverId: { in: seededDriverIds } } } });
  // Payments first: RidePayment.rideId is SetNull, so deleting the rides before them would orphan the rows.
  await prisma.ridePayment.deleteMany({ where: { driverId: { in: seededDriverIds } } });
  await prisma.ride.deleteMany({ where: { driverId: { in: seededDriverIds } } }); // cascades RideVehicle, RideStop, RidePrice
  await prisma.vehicle.deleteMany({ where: { ownerId: { in: seededDriverIds } } }); // cascades VehicleDocument

  // The rows are gone; take their files out of the bucket too (best effort — an
  // unreachable bucket must not stop the seed), so re-seeding doesn't pile up.
  const storage = storageFromEnv();
  if (storage && oldDocuments.length > 0) {
    await removeObjects(storage, oldDocuments.map((doc) => doc.storageKey));
  }

  // Vehicles, with the history an admin review leaves behind.
  const vehicleIds = {} as Record<VehicleKey, string>;
  const vehicleAudits: AuditRow[] = [];
  const vehicleRows: Prisma.VehicleCreateManyInput[] = [];
  for (const key of Object.keys(VEHICLE_DEFS) as VehicleKey[]) {
    const def: VehicleDef = VEHICLE_DEFS[key];
    const id = randomUUID();
    vehicleIds[key] = id;
    const createdAt = daysFromNow(-def.createdDaysAgo, 11);
    const reviewedAt = def.status === "PENDING" ? null : addHours(createdAt, 24);
    vehicleRows.push({
      id,
      ownerId: ids[def.owner],
      make: def.make,
      model: def.model,
      colour: def.colour,
      plateNumber: def.plateNumber,
      plateKey: def.status === "REJECTED" ? null : def.plateNumber,
      seatCapacity: def.seatCapacity,
      status: def.status,
      rejectionNote: def.rejectionNote ?? null,
      reviewedById: reviewedAt ? ids.admin : null,
      reviewedAt,
      createdAt,
    });
    vehicleAudits.push({ entityType: "Vehicle", entityId: id, action: "CREATED", actorId: ids[def.owner], createdAt });
    if (reviewedAt) {
      vehicleAudits.push({
        entityType: "Vehicle",
        entityId: id,
        action: def.status,
        actorId: ids.admin,
        createdAt: reviewedAt,
        ...(def.rejectionNote ? { metadata: { note: def.rejectionNote } } : {}),
      });
    }
  }
  await prisma.vehicle.createMany({ data: vehicleRows });

  // Placeholder RC + licence for each PENDING vehicle. All or nothing: if any
  // upload fails, the files already stored are removed and no row is written.
  const documentRows: Prisma.VehicleDocumentCreateManyInput[] = [];
  let documentNote: string;
  if (!storage) {
    documentNote = "no documents — S3_* settings not found in .env";
  } else {
    const uploadedKeys: string[] = [];
    try {
      await ensureBucket(storage);
      for (const key of Object.keys(VEHICLE_DEFS) as VehicleKey[]) {
        const def: VehicleDef = VEHICLE_DEFS[key];
        if (def.status !== "PENDING") continue;
        const owner = USER_DEFS[def.owner].name;
        const uploadedAt = addHours(daysFromNow(-def.createdDaysAgo, 11), 1);
        const documents: { type: "RC" | "LICENCE"; lines: string[] }[] = [
          {
            type: "RC",
            lines: [
              "SAMPLE REGISTRATION CERTIFICATE (demo data)",
              `Registration no: ${def.plateNumber}`,
              `Vehicle: ${def.make} ${def.model}, ${def.colour}`,
              `Owner: ${owner}`,
              "Generated by the seed script. Not a real document.",
            ],
          },
          {
            type: "LICENCE",
            lines: ["SAMPLE DRIVING LICENCE (demo data)", `Holder: ${owner}`, "Generated by the seed script. Not a real document."],
          },
        ];
        for (const doc of documents) {
          const body = placeholderPdf(doc.lines);
          const storageKey = `vehicles/${vehicleIds[key]}/${doc.type}/${randomUUID()}`;
          await storage.client.send(
            new PutObjectCommand({ Bucket: storage.bucket, Key: storageKey, Body: body, ContentType: "application/pdf" }),
          );
          uploadedKeys.push(storageKey);
          documentRows.push({
            vehicleId: vehicleIds[key],
            type: doc.type,
            storageKey,
            mimeType: "application/pdf",
            sizeBytes: body.length,
            uploadedAt,
          });
          vehicleAudits.push({
            entityType: "Vehicle",
            entityId: vehicleIds[key],
            action: "DOCUMENT_UPLOADED",
            actorId: ids[def.owner],
            createdAt: uploadedAt,
            metadata: { type: doc.type, resubmitted: false },
          });
        }
      }
      await prisma.vehicleDocument.createMany({ data: documentRows });
      documentNote = `placeholder RC + licence PDFs uploaded for ${documentRows.length / 2} pending vehicles`;
    } catch (error) {
      await removeObjects(storage, uploadedKeys);
      documentRows.length = 0;
      // Drop the audit entries for uploads that didn't stick.
      for (let i = vehicleAudits.length - 1; i >= 0; i--) {
        if (vehicleAudits[i].action === "DOCUMENT_UPLOADED") vehicleAudits.splice(i, 1);
      }
      const reason = error instanceof Error ? error.message : String(error);
      documentNote = `no documents — storage not reachable (${reason})`;
    }
  }

  // Rides, their bookings and the audit trail, all from simulateRide().
  const rideRows: Prisma.RideCreateManyInput[] = [];
  const bookingRows: Prisma.BookingCreateManyInput[] = [];
  const stopRows: Prisma.RideStopCreateManyInput[] = [];
  const priceRows: Prisma.RidePriceCreateManyInput[] = [];
  const snapshotRows: Prisma.RideVehicleCreateManyInput[] = [];
  const auditRows: AuditRow[] = [...vehicleAudits];
  for (const spec of RIDE_SPECS) {
    const sim = simulateRide(spec, ids, vehicleIds);
    rideRows.push(sim.rideRow);
    stopRows.push(...sim.stopRows);
    priceRows.push(...sim.priceRows);
    bookingRows.push(...sim.bookingRows);
    if (sim.snapshotRow) snapshotRows.push(sim.snapshotRow);
    auditRows.push(...sim.audits);
  }
  await prisma.ride.createMany({ data: rideRows });
  await prisma.rideStop.createMany({ data: stopRows });
  await prisma.ridePrice.createMany({ data: priceRows });
  await prisma.rideVehicle.createMany({ data: snapshotRows });
  // Seeded rides count as already paid, like the migration's backfill: one mock RIDE_CREATED
  // payment per ride (the default PLATFORM_FEE_PER_SEAT of 10), so each ride has its fee row.
  const seededRatePerSeat = new Prisma.Decimal("10.00");
  const snapshotVehicleByRide = new Map(snapshotRows.map((row) => [row.rideId, row.vehicleId]));
  const paymentRows: Prisma.RidePaymentCreateManyInput[] = rideRows.map((ride) => {
    const rideId = ride.id as string;
    return {
      driverId: ride.driverId,
      rideId,
      vehicleId: snapshotVehicleByRide.get(rideId) ?? null,
      seats: ride.totalSeats,
      ratePerSeat: seededRatePerSeat,
      amount: seededRatePerSeat.times(ride.totalSeats),
      status: "RIDE_CREATED",
      gatewayOrderId: `mock_${rideId}`,
      paidAt: new Date(),
    };
  });
  await prisma.ridePayment.createMany({ data: paymentRows });
  await prisma.booking.createMany({ data: bookingRows });
  await prisma.auditLog.createMany({ data: auditRows });

  const [users, vehicles, rides, bookings, audits] = await Promise.all([
    prisma.user.count({ where: { id: { in: seededUserIds } } }),
    prisma.vehicle.count({ where: { ownerId: { in: seededDriverIds } } }),
    prisma.ride.count({ where: { driverId: { in: seededDriverIds } } }),
    prisma.booking.count({ where: { ride: { driverId: { in: seededDriverIds } } } }),
    prisma.auditLog.count(),
  ]);

  console.log("Seed complete.");
  console.log(`  ${users} users, ${vehicles} vehicles, ${rides} rides, ${bookings} bookings, ${audits} audit entries in the database.`);
  console.log("  Drivers: dara / ravi / priya / kiran / meera / vikram / aditi .driver@example.com");
  console.log("  Riders:  rina / sam / neha / arjun / isha / rohan / tanvi / karan .rider@example.com");
  console.log("  Admin:   admin@example.com");
  console.log(
    settings.local
      ? `  Password for all: ${settings.password}`
      : "  Password for all: the SEED_PASSWORD you supplied (not printed).",
  );
  console.log("  Vehicles: kiran's Nexon and aditi's Kiger are PENDING (admin review queue); vikram's Ertiga is REJECTED.");
  console.log(`  Pending-vehicle documents: ${documentNote}.`);
  if (!documentRows.length) {
    console.log("    To get Approve buttons: add the S3_* lines from .env.example, run `docker compose up -d minio`, re-run the seed.");
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
