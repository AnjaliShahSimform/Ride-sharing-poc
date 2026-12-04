// Guards for destructive code (integration-test cleanup, seeding) that must
// never run against a remote database. Pure string handling: never connects.

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const UNPARSEABLE = "(unparseable DATABASE_URL)";

function parse(url: string | undefined): URL | null {
  if (!url) return null;
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

export function isLocalDatabaseUrl(url: string | undefined): boolean {
  const parsed = parse(url);
  return parsed !== null && LOCAL_HOSTNAMES.has(parsed.hostname.toLowerCase());
}

// `host[:port]/database` only, so it is safe to log or put in an error:
// credentials and query string are never included.
export function maskedDatabaseTarget(url: string | undefined): string {
  const parsed = parse(url);
  if (!parsed || !parsed.host) return UNPARSEABLE;
  return `${parsed.host}/${parsed.pathname.replace(/^\//, "")}`;
}

export function assertLocalDatabase(url: string | undefined): void {
  if (isLocalDatabaseUrl(url)) return;
  throw new Error(
    `refusing to run against a non-local database (${maskedDatabaseTarget(url)})`,
  );
}
