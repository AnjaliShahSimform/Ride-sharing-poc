import { afterEach, describe, expect, it, vi } from "vitest";

// The PrismaClient must be built from the URL src/config/env loaded from .env,
// never from a DATABASE_URL that happens to be exported in the shell (this
// machine has one pointing at another project's, and a hosted, database).
const constructed: unknown[] = [];

vi.mock("@prisma/client", () => ({
  PrismaClient: class {
    constructor(options?: unknown) {
      constructed.push(options);
    }
  },
}));

const original = process.env.DATABASE_URL;

afterEach(() => {
  if (original === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = original;
  constructed.length = 0;
  vi.resetModules();
});

describe("prisma client", () => {
  it("is built with the .env URL even if the shell exports a different DATABASE_URL", async () => {
    process.env.DATABASE_URL = "postgresql://shell:shell@shell-host.invalid:5432/shell_db";
    vi.resetModules();

    // prisma first, env after: the import order that used to hit the wrong database.
    await import("../../src/lib/prisma");
    const { env } = await import("../../src/config/env");

    expect(constructed).toHaveLength(1);
    expect(constructed[0]).toEqual({ datasources: { db: { url: env.DATABASE_URL } } });
    expect(env.DATABASE_URL).not.toContain("shell-host.invalid");
  });
});
