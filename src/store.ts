import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AxiError } from "axi-sdk-js";
import { BUILTIN_CONFIG, type PoolConfig, resolvePoolRule } from "./config.js";
import { leaseNotFound, storeCorrupt } from "./errors.js";
import { type LockOptions, withFileLock } from "./lock.js";
import {
  type GrantRequest,
  type GrantResult,
  type ILeaseStore,
  type ExpectedUsage,
  type Lease,
  type LeaseHolderInfo,
  type LeaseStoreState,
  type PoolStatus,
  type ReleaseRequest,
  type ReleaseResult,
  type RenewRequest,
  type RenewResult,
  type StatusResult,
  parseDurationMs,
  parseDurationSeconds,
} from "./types.js";

export function getDefaultStorePath(): string {
  if (process.env.LEASE_AXI_STORE) {
    return process.env.LEASE_AXI_STORE;
  }
  const base = process.env.XDG_STATE_HOME
    ? join(process.env.XDG_STATE_HOME, "lease-axi")
    : join(homedir(), ".local", "state", "lease-axi");
  return join(base, "leases.json");
}

function defaultHolderId(): string {
  const shortId = randomUUID().slice(0, 8);
  return `${hostname()}:${process.pid}:${shortId}`;
}

export function generateLeaseId(): string {
  return `lease_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export class FileLeaseStore implements ILeaseStore {
  readonly storePath: string;
  readonly lockPath: string;
  readonly config: PoolConfig;
  private readonly lockOptions: LockOptions;

  constructor(
    storePath?: string,
    config: PoolConfig = BUILTIN_CONFIG,
    lockOptions: LockOptions = {},
  ) {
    this.storePath = storePath ?? getDefaultStorePath();
    this.lockPath = `${this.storePath}.lock`;
    this.config = config;
    this.lockOptions = {
      ...(process.env.LEASE_AXI_LOCK_TIMEOUT
        ? { timeoutMs: parseDurationMs(process.env.LEASE_AXI_LOCK_TIMEOUT) }
        : {}),
      ...lockOptions,
    };
  }

  private withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    return withFileLock(this.lockPath, fn, this.lockOptions);
  }

  /**
   * Absent means empty. Anything else that is not a valid v1 store fails
   * closed: reading a damaged or foreign file as empty would forget every
   * live lease and over-admit the pool.
   */
  private loadState(): LeaseStoreState {
    if (!existsSync(this.storePath)) {
      return {
        version: 1,
        updatedAt: new Date().toISOString(),
        leases: [],
      };
    }
    let parsed: Partial<LeaseStoreState> | null;
    try {
      parsed = JSON.parse(
        readFileSync(this.storePath, "utf8"),
      ) as Partial<LeaseStoreState> | null;
    } catch (err) {
      throw storeCorrupt(
        `Store file ${this.storePath} is unreadable or not valid JSON: ${(err as Error).message}`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw storeCorrupt(
        `Store file ${this.storePath} is not a lease store object`,
      );
    }
    if (parsed.version !== 1) {
      throw storeCorrupt(
        `Store file ${this.storePath} has unsupported version ${JSON.stringify(parsed.version)} (this lease-axi reads version 1)`,
      );
    }
    if (!Array.isArray(parsed.leases)) {
      throw storeCorrupt(`Store file ${this.storePath} has no "leases" array`);
    }
    return {
      version: 1,
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      leases: parsed.leases,
    };
  }

  private saveState(state: LeaseStoreState): void {
    const dir = dirname(this.storePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.storePath}.tmp.${randomUUID()}`;
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmpPath, this.storePath);
  }

  private reclaimExpired(state: LeaseStoreState, nowMs: number): boolean {
    const originalCount = state.leases.length;
    state.leases = state.leases.filter((lease) => {
      const expiresMs = Date.parse(lease.expiresAt);
      return Number.isFinite(expiresMs) && expiresMs > nowMs;
    });
    return state.leases.length !== originalCount;
  }

  async grant(
    req: GrantRequest,
    explicitNow?: number,
    signal?: AbortSignal,
  ): Promise<GrantResult> {
    const rule = resolvePoolRule(this.config, req.pool);
    // A configured cap is the rule; a caller cannot raise it.
    const cap =
      rule.cap ?? (req.cap !== undefined && req.cap > 0 ? req.cap : 1);
    const task = req.task?.trim() || undefined;
    if (rule.requireTask && !task) {
      throw new AxiError(
        `Pool "${req.pool}" requires a declared task (--task)`,
        "VALIDATION_ERROR",
        ["Declare what you will run, e.g. --task 'refactor parser'"],
      );
    }
    let expected: ExpectedUsage | undefined;
    if (task || req.expectDuration || req.expectSize) {
      expected = {};
      if (task) expected.task = task;
      if (req.expectDuration) {
        try {
          expected.durationSeconds = parseDurationSeconds(req.expectDuration);
        } catch (err) {
          throw new AxiError((err as Error).message, "VALIDATION_ERROR");
        }
      }
      if (req.expectSize?.trim()) expected.size = req.expectSize.trim();
    }
    const validation = <T>(fn: () => T): T => {
      try {
        return fn();
      } catch (err) {
        throw new AxiError((err as Error).message, "VALIDATION_ERROR");
      }
    };
    const ttlSeconds = req.ttl
      ? validation(() => parseDurationSeconds(req.ttl as string | number))
      : 60;
    const holder =
      req.holder && req.holder.trim() ? req.holder.trim() : defaultHolderId();
    const waitMs = req.wait
      ? validation(() => parseDurationMs(req.wait as string | number))
      : 0;
    const retryIntervalMs = req.retryInterval
      ? validation(() => parseDurationMs(req.retryInterval as string | number))
      : 100;

    const startPerf = performance.now();
    const waitDeadline = startPerf + waitMs;

    for (;;) {
      const result = await this.withLock(async () => {
        const nowMs = explicitNow ?? Date.now();
        const state = this.loadState();
        const pruned = this.reclaimExpired(state, nowMs);

        const poolLeases = state.leases.filter((l) => l.pool === req.pool);
        const aborted = signal?.aborted === true;
        if (!aborted && poolLeases.length < cap) {
          const lease: Lease = {
            id: generateLeaseId(),
            pool: req.pool,
            holder,
            cap,
            acquiredAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
            ttlSeconds,
            ...(expected ? { expected } : {}),
          };
          state.leases.push(lease);
          state.updatedAt = new Date(nowMs).toISOString();
          this.saveState(state);
          return {
            granted: true as const,
            deferred: false as const,
            lease,
          };
        }

        if (pruned) {
          state.updatedAt = new Date(nowMs).toISOString();
          this.saveState(state);
        }

        const holders: LeaseHolderInfo[] = poolLeases.map((l) => {
          const expMs = Date.parse(l.expiresAt);
          const remainingSeconds = Math.max(
            0,
            Math.round((expMs - nowMs) / 1000),
          );
          return {
            id: l.id,
            holder: l.holder,
            expiresAt: l.expiresAt,
            remainingSeconds,
            ...(l.expected?.task ? { task: l.expected.task } : {}),
          };
        });

        return {
          granted: false as const,
          deferred: true as const,
          pool: req.pool,
          cap,
          active: poolLeases.length,
          holders,
          reason: aborted
            ? "wait aborted by caller"
            : `pool capacity reached (${poolLeases.length}/${cap})`,
        };
      });

      if (result.granted) {
        return result;
      }

      // Check if we can wait further
      if (waitMs > 0 && performance.now() < waitDeadline && !signal?.aborted) {
        const remainingWait = waitDeadline - performance.now();
        try {
          await sleep(Math.min(retryIntervalMs, remainingWait), undefined, {
            ...(signal ? { signal } : {}),
          });
        } catch {
          // Caller went away mid-wait: stop retrying, do not admit.
          return result;
        }
        continue;
      }

      return result;
    }
  }

  async renew(req: RenewRequest, explicitNow?: number): Promise<RenewResult> {
    return await this.withLock(async () => {
      const nowMs = explicitNow ?? Date.now();
      const state = this.loadState();
      this.reclaimExpired(state, nowMs);

      const lease = state.leases.find((l) => l.id === req.id);
      if (!lease) {
        throw leaseNotFound(req.id);
      }

      let ttlSeconds = lease.ttlSeconds;
      if (req.ttl) {
        try {
          ttlSeconds = parseDurationSeconds(req.ttl);
        } catch (err) {
          throw new AxiError((err as Error).message, "VALIDATION_ERROR");
        }
      }
      lease.expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();
      lease.ttlSeconds = ttlSeconds;
      state.updatedAt = new Date(nowMs).toISOString();
      this.saveState(state);

      return {
        renewed: true as const,
        lease,
      };
    });
  }

  async release(
    req: ReleaseRequest,
    explicitNow?: number,
  ): Promise<ReleaseResult> {
    return await this.withLock(async () => {
      const nowMs = explicitNow ?? Date.now();
      const state = this.loadState();
      this.reclaimExpired(state, nowMs);

      const index = state.leases.findIndex((l) => l.id === req.id);
      if (index >= 0) {
        const [removed] = state.leases.splice(index, 1);
        state.updatedAt = new Date(nowMs).toISOString();
        this.saveState(state);
        return {
          released: true as const,
          id: req.id,
          pool: removed.pool,
          holder: removed.holder,
        };
      }

      return {
        released: true as const,
        id: req.id,
        alreadyReleased: true,
      };
    });
  }

  async status(
    filterPool?: string,
    explicitNow?: number,
  ): Promise<StatusResult> {
    return await this.withLock(async () => {
      const nowMs = explicitNow ?? Date.now();
      const state = this.loadState();
      const pruned = this.reclaimExpired(state, nowMs);
      if (pruned) {
        state.updatedAt = new Date(nowMs).toISOString();
        this.saveState(state);
      }

      const matchingLeases = filterPool
        ? state.leases.filter((l) => l.pool === filterPool)
        : state.leases;

      // Group by pool to compute active count and last recorded cap
      const poolMap = new Map<string, { active: number; cap: number }>();
      for (const lease of state.leases) {
        const existing = poolMap.get(lease.pool);
        if (existing) {
          existing.active += 1;
          existing.cap = Math.max(existing.cap, lease.cap);
        } else {
          poolMap.set(lease.pool, { active: 1, cap: lease.cap });
        }
      }

      const pools: PoolStatus[] = [];
      if (filterPool) {
        const found = poolMap.get(filterPool);
        pools.push({
          pool: filterPool,
          active: found ? found.active : 0,
          cap: found ? found.cap : 1,
        });
      } else {
        for (const [pool, info] of poolMap.entries()) {
          pools.push({
            pool,
            active: info.active,
            cap: info.cap,
          });
        }
      }

      const leasesWithRemaining = matchingLeases.map((l) => {
        const expMs = Date.parse(l.expiresAt);
        const remainingSeconds = Math.max(
          0,
          Math.round((expMs - nowMs) / 1000),
        );
        return {
          ...l,
          remainingSeconds,
        };
      });

      return {
        pools,
        leases: leasesWithRemaining,
      };
    });
  }
}
