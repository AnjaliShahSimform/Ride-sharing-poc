import { isLocalDatabaseUrl, maskedDatabaseTarget } from "../src/lib/dbTarget";

// Decides, before the seed connects to anything, whether it may run and with
// which password. Pure: reads only its arguments.

const DEFAULT_PASSWORD = "password123";
const CONFIRM_FLAG = "--confirm-production";
const MIN_PASSWORD_LENGTH = 12;

export interface SeedSettings {
  password: string;
  local: boolean;
  target: string;
}

export function resolveSeedSettings(input: {
  databaseUrl: string | undefined;
  argv: string[];
  env: Record<string, string | undefined>;
}): SeedSettings {
  const { databaseUrl, argv, env } = input;
  const target = maskedDatabaseTarget(databaseUrl);
  const supplied = env.SEED_PASSWORD || undefined;

  if (isLocalDatabaseUrl(databaseUrl)) {
    return { password: supplied ?? DEFAULT_PASSWORD, local: true, target };
  }

  if (!argv.includes(CONFIRM_FLAG)) {
    throw new Error(
      `refusing to seed a non-local database (${target}) without ${CONFIRM_FLAG}. ` +
        `Pass ${CONFIRM_FLAG} and set SEED_PASSWORD (at least ${MIN_PASSWORD_LENGTH} characters) to seed it deliberately.`,
    );
  }

  // The demo password (11 characters) is below the minimum, so it is refused here too.
  if (supplied === undefined || supplied.length < MIN_PASSWORD_LENGTH) {
    throw new Error(
      `seeding a non-local database (${target}) needs SEED_PASSWORD set to at least ${MIN_PASSWORD_LENGTH} characters.`,
    );
  }
  return { password: supplied, local: false, target };
}
