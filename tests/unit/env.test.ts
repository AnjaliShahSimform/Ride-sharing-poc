import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Unit test only — never touches the database. Mocks dotenv so the real
// .env file (which sets FRONTEND_ORIGIN without a trailing slash) can't
// override the value this test deliberately sets on process.env.
const REQUIRED_ENV = {
  DATABASE_URL: "postgresql://postgres:postgres@localhost:5433/ride_sharing?schema=public",
  DIRECT_URL: "postgresql://postgres:postgres@localhost:5433/ride_sharing?schema=public",
  JWT_SECRET: "test-secret-at-least-16-chars",
};

describe("env.FRONTEND_ORIGIN", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.doMock("dotenv", () => ({ default: { config: vi.fn() } }));
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.doUnmock("dotenv");
  });

  it("strips a single trailing slash so it matches a browser's Origin header", async () => {
    process.env = {
      ...process.env,
      ...REQUIRED_ENV,
      FRONTEND_ORIGIN: "https://example.com/",
    };

    const { env } = await import("../../src/config/env");

    expect(env.FRONTEND_ORIGIN).toBe("https://example.com");
  });
});

describe("env payment settings", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.doMock("dotenv", () => ({ default: { config: vi.fn() } }));
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.doUnmock("dotenv");
    vi.restoreAllMocks();
  });

  function setEnv(extra: Record<string, string>) {
    const base = { ...process.env, ...REQUIRED_ENV };
    // The developer's real .env may define these; the cases below set their own.
    for (const key of [
      "PLATFORM_FEE_PER_SEAT",
      "PAYMENT_DRIVER",
      "REQUIRE_PLATFORM_FEE",
      "RAZORPAY_KEY_ID",
      "RAZORPAY_KEY_SECRET",
      "RAZORPAY_WEBHOOK_SECRET",
    ]) {
      delete (base as Record<string, string | undefined>)[key];
    }
    process.env = { ...base, ...extra };
  }

  // env.ts calls process.exit(1) on an invalid configuration; turn that into a
  // throw so the test can assert it, and capture what it printed.
  async function importExpectingExit() {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    await expect(import("../../src/config/env")).rejects.toThrow("process.exit(1)");
    return errors.join("\n");
  }

  it("defaults to a console payment driver, a fee of 10 a seat and the flag on", async () => {
    setEnv({});

    const { env } = await import("../../src/config/env");

    expect(env.PLATFORM_FEE_PER_SEAT).toBe("10");
    expect(env.PAYMENT_DRIVER).toBe("console");
    expect(env.REQUIRE_PLATFORM_FEE).toBe(true);
    expect(env.RAZORPAY_KEY_ID).toBeUndefined();
  });

  it("turns the platform fee flag off only when set to false", async () => {
    setEnv({ REQUIRE_PLATFORM_FEE: "false" });

    const { env } = await import("../../src/config/env");

    expect(env.REQUIRE_PLATFORM_FEE).toBe(false);
  });

  it.each(["abc", "-5", "1.234", "0", "0.00", ""])("rejects PLATFORM_FEE_PER_SEAT=%j", async (value) => {
    setEnv({ PLATFORM_FEE_PER_SEAT: value });

    const output = await importExpectingExit();

    expect(output).toContain("PLATFORM_FEE_PER_SEAT");
  });

  it.each(["25", "12.5", "7.25"])("accepts PLATFORM_FEE_PER_SEAT=%s", async (value) => {
    setEnv({ PLATFORM_FEE_PER_SEAT: value });

    const { env } = await import("../../src/config/env");

    expect(env.PLATFORM_FEE_PER_SEAT).toBe(value);
  });

  it("refuses PAYMENT_DRIVER=razorpay without the three RAZORPAY_* variables", async () => {
    setEnv({ PAYMENT_DRIVER: "razorpay" });

    const output = await importExpectingExit();

    expect(output).toContain("RAZORPAY_KEY_ID");
    expect(output).toContain("RAZORPAY_KEY_SECRET");
    expect(output).toContain("RAZORPAY_WEBHOOK_SECRET");
  });

  it("accepts PAYMENT_DRIVER=razorpay with all three variables", async () => {
    setEnv({
      PAYMENT_DRIVER: "razorpay",
      RAZORPAY_KEY_ID: "rzp_test_id",
      RAZORPAY_KEY_SECRET: "secret",
      RAZORPAY_WEBHOOK_SECRET: "whsec",
    });

    const { env } = await import("../../src/config/env");

    expect(env.PAYMENT_DRIVER).toBe("razorpay");
    expect(env.RAZORPAY_KEY_ID).toBe("rzp_test_id");
  });
});
