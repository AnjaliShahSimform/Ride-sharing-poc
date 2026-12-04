import { describe, expect, it } from "vitest";
import {
  assertLocalDatabase,
  isLocalDatabaseUrl,
  maskedDatabaseTarget,
} from "../../src/lib/dbTarget";

// Unit test only — pure string handling, never touches a database.
const NEON_URL =
  "postgresql://neondb_owner:s3cret@db.neon.tech/neondb?sslmode=require";

describe("isLocalDatabaseUrl", () => {
  it.each([
    "postgresql://postgres:postgres@localhost:5433/ride_sharing?schema=public",
    "postgresql://u:p@127.0.0.1:5432/x",
    "postgresql://u:p@[::1]:5432/x",
  ])("is true for %s", (url) => {
    expect(isLocalDatabaseUrl(url)).toBe(true);
  });

  it.each([
    "postgresql://u:p@ep-gentle-credit-b5w2l1v6.c-7.us-east-2.aws.neon.tech/neondb?sslmode=require",
    "postgresql://u:p@localhost.example.com/x",
    "postgresql://localhost:pw@db.neon.tech/localhost",
    "",
    undefined,
    "not a url",
  ])("is false for %s", (url) => {
    expect(isLocalDatabaseUrl(url)).toBe(false);
  });
});

describe("maskedDatabaseTarget", () => {
  it("shows host and database only, never credentials", () => {
    const masked = maskedDatabaseTarget(NEON_URL);
    expect(masked).toBe("db.neon.tech/neondb");
    expect(masked).not.toContain("neondb_owner");
    expect(masked).not.toContain("s3cret");
  });

  it("keeps the port when there is one", () => {
    expect(
      maskedDatabaseTarget(
        "postgresql://postgres:postgres@localhost:5433/ride_sharing?schema=public",
      ),
    ).toBe("localhost:5433/ride_sharing");
  });

  it("reports an unparseable URL", () => {
    expect(maskedDatabaseTarget(undefined)).toBe("(unparseable DATABASE_URL)");
  });
});

describe("assertLocalDatabase", () => {
  it("does not throw for a localhost URL", () => {
    expect(() =>
      assertLocalDatabase("postgresql://u:p@localhost:5433/ride_sharing"),
    ).not.toThrow();
  });

  it("throws for a remote URL, naming the target but not the password", () => {
    let message = "";
    try {
      assertLocalDatabase(NEON_URL);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/refusing to run/);
    expect(message).toContain("db.neon.tech");
    expect(message).not.toContain("s3cret");
  });
});
