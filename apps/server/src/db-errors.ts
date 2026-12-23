/**
 * IR-372: classify Postgres failures that mean "the database is unreachable"
 * rather than "the query/schema is wrong". The API error handler maps these
 * to the degraded 503 body; real SQL/schema errors stay 500.
 *
 * Drizzle wraps driver errors (`DrizzleQueryError.cause`), and postgres.js
 * can surface Node socket errors (`ECONNREFUSED`, `CONNECT_TIMEOUT`, ...) or
 * PostgreSQL SQLSTATEs (`08xxx` connection exception, `57P0x` shutdown /
 * cannot connect now, `53300` too many connections). Walk the cause chain and
 * aggregate errors so every wrapping shape is covered.
 */
const CONNECTIVITY_CODES: Readonly<Record<string, true>> = {
  // Node socket errors
  ECONNREFUSED: true,
  ECONNRESET: true,
  ECONNABORTED: true,
  ETIMEDOUT: true,
  EPIPE: true,
  ENOTFOUND: true,
  EHOSTUNREACH: true,
  ENETUNREACH: true,
  EAI_AGAIN: true,
  // postgres.js connection errors (Errors.connection)
  CONNECT_TIMEOUT: true,
  CONNECTION_CLOSED: true,
  CONNECTION_DESTROYED: true,
  CONNECTION_ENDED: true,
  // PostgreSQL SQLSTATEs: server shutting down / refusing connections, capacity
  "57P01": true,
  "57P02": true,
  "57P03": true,
  "57P04": true,
  "53300": true,
};

function isConnectivityCode(code: unknown): boolean {
  if (typeof code !== "string") return false;
  // SQLSTATE class 08 = connection exception.
  return Object.hasOwn(CONNECTIVITY_CODES, code) || code.startsWith("08");
}

function walkConnectivity(value: unknown, depth: number): boolean {
  if (depth > 6 || value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.some((item) => walkConnectivity(item, depth + 1));
  if (typeof value !== "object" && typeof value !== "function") return false;
  if ("code" in value && isConnectivityCode(value.code)) return true;
  if ("errors" in value && walkConnectivity(value.errors, depth + 1)) return true;
  if ("cause" in value && value.cause !== value && walkConnectivity(value.cause, depth + 1)) return true;
  return false;
}

/** True when an error (or any wrapped cause) is a DB connectivity failure. */
export function isDatabaseConnectivityError(err: unknown): boolean {
  return walkConnectivity(err, 0);
}

const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

function walkSqlState(value: unknown, depth: number): boolean {
  if (depth > 6 || value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.some((item) => walkSqlState(item, depth + 1));
  if (typeof value !== "object" && typeof value !== "function") return false;
  if ("code" in value && typeof value.code === "string" && SQLSTATE_PATTERN.test(value.code)) return true;
  if ("errors" in value && walkSqlState(value.errors, depth + 1)) return true;
  if ("cause" in value && value.cause !== value && walkSqlState(value.cause, depth + 1)) return true;
  return false;
}

/** True when an error (or any wrapped cause) is a connectivity or SQLSTATE DB failure. */
export function isDatabaseQueryError(err: unknown): boolean {
  return isDatabaseConnectivityError(err) || walkSqlState(err, 0);
}
