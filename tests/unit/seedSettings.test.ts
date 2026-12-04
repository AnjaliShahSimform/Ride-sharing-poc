import { describe, expect, it } from "vitest";
import { auditCleanupWhere, resolveSeedSettings } from "../../prisma/seedSettings";

// Unit test only — pure settings resolution, never touches a database.
const LOCAL = "postgresql://postgres:postgres@localhost:5433/ride_sharing";
const REMOTE = "postgresql://u:p@db.neon.tech/neondb";
const FLAG = "--confirm-production";
const ARGV = ["node", "seed.ts"];
const STRONG = "x".repeat(12);

describe("resolveSeedSettings: local database", () => {
  it("uses the default demo password with no env and no flag", () => {
    const s = resolveSeedSettings({ databaseUrl: LOCAL, argv: ARGV, env: {} });
    expect(s).toMatchObject({ password: "password123", local: true });
  });

  it("honours SEED_PASSWORD", () => {
    const s = resolveSeedSettings({
      databaseUrl: LOCAL,
      argv: ARGV,
      env: { SEED_PASSWORD: "another-pass" },
    });
    expect(s.password).toBe("another-pass");
  });

  it("treats an empty SEED_PASSWORD as unset", () => {
    const s = resolveSeedSettings({
      databaseUrl: LOCAL,
      argv: ARGV,
      env: { SEED_PASSWORD: "" },
    });
    expect(s.password).toBe("password123");
  });
});

describe("resolveSeedSettings: non-local database", () => {
  it("refuses without --confirm-production", () => {
    expect(() =>
      resolveSeedSettings({
        databaseUrl: REMOTE,
        argv: ARGV,
        env: { SEED_PASSWORD: STRONG },
      }),
    ).toThrow(FLAG);
  });

  it("refuses with the flag but no SEED_PASSWORD", () => {
    expect(() =>
      resolveSeedSettings({ databaseUrl: REMOTE, argv: [...ARGV, FLAG], env: {} }),
    ).toThrow("SEED_PASSWORD");
  });

  it("refuses an 11-character password", () => {
    expect(() =>
      resolveSeedSettings({
        databaseUrl: REMOTE,
        argv: [...ARGV, FLAG],
        env: { SEED_PASSWORD: "x".repeat(11) },
      }),
    ).toThrow();
  });

  it("accepts a 12-character password", () => {
    const s = resolveSeedSettings({
      databaseUrl: REMOTE,
      argv: [...ARGV, FLAG],
      env: { SEED_PASSWORD: STRONG },
    });
    expect(s).toMatchObject({ password: STRONG, local: false });
  });

  it("refuses the well-known demo password", () => {
    expect(() =>
      resolveSeedSettings({
        databaseUrl: REMOTE,
        argv: [...ARGV, FLAG],
        env: { SEED_PASSWORD: "password123" },
      }),
    ).toThrow();
  });

  it("reports a masked target without credentials", () => {
    const s = resolveSeedSettings({
      databaseUrl: REMOTE,
      argv: [...ARGV, FLAG],
      env: { SEED_PASSWORD: STRONG },
    });
    expect(s.target).toBe("db.neon.tech/neondb");
  });

  it("finds the flag anywhere in argv", () => {
    const s = resolveSeedSettings({
      databaseUrl: REMOTE,
      argv: ["node", FLAG, "seed.ts"],
      env: { SEED_PASSWORD: STRONG },
    });
    expect(s.local).toBe(false);
  });

  it.each([undefined, ""])("treats databaseUrl %j as non-local", (databaseUrl) => {
    expect(() =>
      resolveSeedSettings({ databaseUrl, argv: ARGV, env: {} }),
    ).toThrow(FLAG);
  });
});

describe("auditCleanupWhere", () => {
  const seededUserIds = ["u1", "u2"];
  const entityIds = ["r1", "b1"];

  it("on a local database keeps the broad filter (seeded actors or old entities)", () => {
    expect(auditCleanupWhere({ local: true, seededUserIds, entityIds })).toEqual({
      OR: [
        { actorId: { in: seededUserIds } },
        { entityId: { in: entityIds } },
      ],
    });
  });

  it("on a non-local database matches old entities only, with no actorId anywhere", () => {
    const where = auditCleanupWhere({ local: false, seededUserIds, entityIds });
    expect(where).toEqual({ entityId: { in: entityIds } });
    expect(JSON.stringify(where)).not.toContain("actorId");
  });
});
