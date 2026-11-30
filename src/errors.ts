import { AxiError } from "axi-sdk-js";
import { DEFERRAL_EXIT_CODE } from "./types.js";

/**
 * Error taxonomy for the holder's side of a lease. A caller that holds (or
 * wants to keep) a lease must be able to tell these apart from the exit code:
 *
 * - LEASE_NOT_FOUND: the authority answered and the lease is gone. Stop work.
 * - STORE_BUSY / AUTHORITY_UNREACHABLE: the answer is unknown. The lease may
 *   still be alive, so keep working and retry (exit 75, same as deferral).
 * - STORE_CORRUPT: the store file is damaged or foreign. Needs an operator.
 * - VALIDATION_ERROR: caller bug (exit 2, from axi-sdk-js).
 */
export const LEASE_GONE_EXIT_CODE = 3;
export const STORE_CORRUPT_EXIT_CODE = 4;

export const TRANSIENT_ERROR_CODES = ["STORE_BUSY", "AUTHORITY_UNREACHABLE"];

export function isTransientError(error: unknown): boolean {
  return (
    error instanceof AxiError && TRANSIENT_ERROR_CODES.includes(error.code)
  );
}

export function isLeaseGoneError(error: unknown): boolean {
  return error instanceof AxiError && error.code === "LEASE_NOT_FOUND";
}

export function leaseNotFound(id: string): AxiError {
  return new AxiError(`Lease "${id}" not found or expired`, "LEASE_NOT_FOUND", [
    "The lease expired, was released, or never existed; stop the work it guarded",
  ]);
}

export function storeBusy(message: string): AxiError {
  return new AxiError(message, "STORE_BUSY", [
    "The store lock is held by another process; the lease may still be alive, retry",
  ]);
}

export function authorityUnreachable(message: string): AxiError {
  return new AxiError(message, "AUTHORITY_UNREACHABLE", [
    "The authority did not answer; the lease may still be alive, retry",
  ]);
}

export function storeCorrupt(message: string): AxiError {
  return new AxiError(message, "STORE_CORRUPT", [
    "Inspect the store file; move it aside only once you know no live leases depend on it",
  ]);
}

/** Process exit code for a lease-axi error; 1 stays the catch-all. */
export function leaseExitCode(error: AxiError): number {
  switch (error.code) {
    case "VALIDATION_ERROR":
      return 2;
    case "LEASE_NOT_FOUND":
      return LEASE_GONE_EXIT_CODE;
    case "STORE_CORRUPT":
      return STORE_CORRUPT_EXIT_CODE;
    case "STORE_BUSY":
    case "AUTHORITY_UNREACHABLE":
      return DEFERRAL_EXIT_CODE;
    default:
      return 1;
  }
}

/** HTTP status the authority answers with for a given error code. */
export function httpStatusForError(code: string): number {
  switch (code) {
    case "VALIDATION_ERROR":
      return 400;
    case "LEASE_NOT_FOUND":
      return 404;
    case "STORE_BUSY":
      return 503;
    default:
      return 500;
  }
}
