import { describe, expect, it } from "vitest";
import { isDatabaseConnectivityError, isDatabaseQueryError } from "../src/db-errors.js";

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("isDatabaseConnectivityError (IR-372)", () => {
  it("recognizes Node socket and postgres.js connection codes", () => {
    for (const code of [
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "ENOTFOUND",
      "CONNECT_TIMEOUT",
      "CONNECTION_CLOSED",
      "CONNECTION_DESTROYED",
    ]) {
      expect(isDatabaseConnectivityError(coded(`connection ${code}`, code))).toBe(true);
    }
  });

  it("recognizes PostgreSQL connection/shutdown/capacity SQLSTATEs", () => {
    for (const code of ["08000", "08006", "57P01", "57P02", "57P03", "53300"]) {
      expect(isDatabaseConnectivityError(coded(`pg ${code}`, code))).toBe(true);
    }
  });

  it("walks wrapped causes and aggregate errors", () => {
    const inner = coded("connect ECONNREFUSED 10.0.0.1:5432", "ECONNREFUSED");
    const drizzleWrapped = new Error("Failed query", { cause: new Error("driver", { cause: inner }) });
    expect(isDatabaseConnectivityError(drizzleWrapped)).toBe(true);
    expect(isDatabaseConnectivityError(new AggregateError([new Error("noise"), inner], "failed"))).toBe(true);
  });

  it("does not classify SQL/schema errors or plain failures as connectivity", () => {
    expect(isDatabaseConnectivityError(coded('column "x" does not exist', "42703"))).toBe(false);
    expect(isDatabaseConnectivityError(coded("duplicate key", "23505"))).toBe(false);
    expect(isDatabaseConnectivityError(coded("duplicate column", "42701"))).toBe(false);
    expect(isDatabaseConnectivityError(new Error("schema mismatch"))).toBe(false);
    expect(isDatabaseConnectivityError(null)).toBe(false);
    expect(isDatabaseConnectivityError(undefined)).toBe(false);
  });

  it("recognizes connectivity and PostgreSQL SQLSTATE errors as database query errors (IR-372)", () => {
    expect(isDatabaseQueryError(coded("connect ECONNREFUSED", "ECONNREFUSED"))).toBe(true);
    expect(isDatabaseQueryError(new Error("Failed query", { cause: coded('column "x" does not exist', "42703") }))).toBe(true);
    expect(isDatabaseQueryError(coded("duplicate key", "23505"))).toBe(true);
    expect(isDatabaseQueryError(new Error("recipe staging failed (upstream fetch)"))).toBe(false);
    expect(isDatabaseQueryError(new class JobBusyError extends Error {}("busy"))).toBe(false);
  });
});
