import { setTimeout as sleep } from "node:timers/promises";
import { isLeaseGoneError, isTransientError } from "./errors.js";
import type { ILeaseStore, Lease } from "./types.js";

export type HeartbeatOptions = {
  id: string;
  ttl?: string | number;
  /** Time between renew attempts. */
  intervalMs: number;
  /** Stop beating (clean exit) when this fires. */
  signal?: AbortSignal;
  /**
   * How long to keep retrying before the first successful renew, when no
   * expiry is known yet. Default 60s (the default lease ttl).
   */
  initialGraceMs?: number;
  /** Test seam: wall clock in ms. */
  now?: () => number;
  /** Test seam: wait between attempts. Resolves early when `signal` fires. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Called after every attempt, for output and tests. */
  onBeat?: (beat: HeartbeatBeat) => void;
};

export type HeartbeatBeat =
  | { kind: "renewed"; lease: Lease }
  | { kind: "retry"; code: string; message: string; lastKnownExpiry: string };

export type HeartbeatOutcome =
  /** The caller stopped the heartbeat; the lease was not judged lost. */
  | { outcome: "stopped"; beats: number; retries: number }
  /** The authority answered: the lease is gone. Stop the guarded work. */
  | { outcome: "gone"; beats: number; retries: number; message: string }
  /**
   * The authority never answered and the last known expiry has passed, so the
   * slot has been reclaimed or soon will be. Stop the guarded work.
   */
  | { outcome: "lapsed"; beats: number; retries: number; expiredAt: string };

async function defaultWait(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await sleep(ms, undefined, { ...(signal ? { signal } : {}) });
  } catch {
    // aborted: the loop checks the signal
  }
}

/**
 * Keep a lease alive. Only an authoritative "not found" ends the loop as
 * `gone`; a busy store or unreachable authority is retried until the last
 * known expiry passes, because the lease may well still be alive.
 */
export async function runHeartbeat(
  store: ILeaseStore,
  options: HeartbeatOptions,
): Promise<HeartbeatOutcome> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? defaultWait;
  let beats = 0;
  let retries = 0;
  // Until the first renew succeeds the expiry is unknown; retry for the
  // grace window before declaring the lease lapsed.
  let lastKnownExpiryMs = now() + (options.initialGraceMs ?? 60_000);

  for (;;) {
    if (options.signal?.aborted) return { outcome: "stopped", beats, retries };
    try {
      const result = await store.renew({
        id: options.id,
        ...(options.ttl !== undefined ? { ttl: options.ttl } : {}),
      });
      beats += 1;
      lastKnownExpiryMs = Date.parse(result.lease.expiresAt);
      options.onBeat?.({ kind: "renewed", lease: result.lease });
    } catch (err) {
      if (isLeaseGoneError(err)) {
        return {
          outcome: "gone",
          beats,
          retries,
          message: (err as Error).message,
        };
      }
      if (!isTransientError(err)) throw err;
      retries += 1;
      options.onBeat?.({
        kind: "retry",
        code: (err as { code: string }).code,
        message: (err as Error).message,
        lastKnownExpiry: new Date(lastKnownExpiryMs).toISOString(),
      });
      if (now() >= lastKnownExpiryMs) {
        return {
          outcome: "lapsed",
          beats,
          retries,
          expiredAt: new Date(lastKnownExpiryMs).toISOString(),
        };
      }
    }
    await wait(options.intervalMs, options.signal);
  }
}
