import { PrismaClient } from "@prisma/client";
import { env } from "../config/env";

// The URL is passed explicitly, from the .env that env.ts loads with
// `override: true`, so the client can never fall back to a DATABASE_URL
// exported in the shell (this machine has one for other databases), whatever
// order modules happen to be imported in.
export const prisma = new PrismaClient({ datasources: { db: { url: env.DATABASE_URL } } });
