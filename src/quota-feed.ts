/**
 * Read-only client for an external quota feed: the fm_quota advice endpoint
 * (`GET .../fm_quota/advice`). lease-axi does not read vendors here; one quota
 * reader keeps doing that and this module only fetches what it publishes, so
 * the human page can show quota facts beside each pool.
 *
 * Every account-specific value comes from the runtime feed. Nothing here names
 * an account, host or vendor login.
 */

/** One allowance line: week, session, Fable, or a pool window such as "Gem". */
export type FeedRow = {
  label: string;
  /** % of the allowance left, when the feed has a number. */
  left?: number;
  /** % of the window's time already gone (even-spend pace line). */
  pace?: number;
  resetsAt?: string;
  /** Why there is no number (for example "signed out", "stale 3h"). */
  grey?: string;
};

/** One account or provider pool as the feed reports it. */
export type FeedBlock = {
  kind: "account" | "pool";
  /** Feed key used to match lease pools; never rendered. */
  key: string;
  label: string;
  /** Feed state, e.g. normal, stale, no_reading. Accounts only. */
  state?: string;
  why?: string;
  readingAt?: string;
  readingAgeMinutes?: number;
  /** True when the feed marks this block's reading as old or failed. */
  stale: boolean;
  cap?: number;
  activeAgents: number;
  note?: string;
  rows: FeedRow[];
};

export type FeedSnapshot = {
  generatedAt?: string;
  blocks: FeedBlock[];
};

export type QuotaFeedState = {
  configured: boolean;
  /** False until one fetch has succeeded. */
  available: boolean;
  fetchedAt: string | null;
  /** Seconds since the last good fetch. */
  ageSeconds: number | null;
  /** True when the last good copy is older than `staleAfterSeconds`. */
  stale: boolean;
  /** Last fetch error; the previous good copy is still served. */
  error?: string;
  snapshot: FeedSnapshot | null;
};

export const DEFAULT_FEED_TTL_SECONDS = 30;
export const DEFAULT_FEED_TIMEOUT_MS = 4000;

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function row(label: string, raw: unknown): FeedRow | undefined {
  const r = obj(raw);
  if (!r) return undefined;
  const out: FeedRow = { label };
  const left = num(r.left);
  const pace = num(r.pace);
  const resetsAt = str(r.resets) ?? str(r.resetsAt);
  const grey = str(r.grey);
  if (left !== undefined) out.left = left;
  if (pace !== undefined) out.pace = pace;
  if (resetsAt) out.resetsAt = resetsAt;
  if (grey) out.grey = grey;
  else if (left === undefined) out.grey = "no reading";
  return out;
}

function activeAgents(raw: Record<string, unknown>): number {
  return Math.max(0, Math.round(num(raw.active_agents) ?? 0));
}

function accountBlock(raw: unknown, index: number): FeedBlock | undefined {
  const a = obj(raw);
  if (!a) return undefined;
  const key = str(a.account) ?? str(a.label) ?? `account-${index + 1}`;
  const state = str(a.state);
  const rows: FeedRow[] = [];
  for (const [field, label] of [
    ["week", "week"],
    ["session", "session"],
    ["fable", "Fable"],
  ] as const) {
    const r = row(label, a[field]);
    if (r) rows.push(r);
  }
  if (rows.length === 0) {
    rows.push({
      label: "all",
      // A stale account's reason is shown above its rows; do not repeat it.
      grey:
        state === "stale"
          ? "no current numbers"
          : (str(a.why) ?? (state === "no_reading" ? "no reading" : "no data")),
    });
  }
  const ageMin = num(a.reading_age_min);
  const aged = obj(a.aged);
  return {
    kind: "account",
    key,
    label: str(a.label) ?? key,
    state,
    why: str(a.why),
    readingAt: str(a.reading_at),
    readingAgeMinutes: ageMin,
    stale: state === "stale" || aged?.stale === true,
    activeAgents: activeAgents(a),
    rows,
  };
}

function poolBlock(raw: unknown, index: number): FeedBlock | undefined {
  const p = obj(raw);
  if (!p) return undefined;
  const key = str(p.pool) ?? `pool-${index + 1}`;
  const rows = (Array.isArray(p.rows) ? p.rows : [])
    .map((r) => row(str(obj(r)?.k) ?? "?", r))
    .filter((r): r is FeedRow => r !== undefined);
  const cap = num(p.cap);
  const aged = obj(p.aged);
  return {
    kind: "pool",
    key,
    label: str(p.label) ?? key,
    stale:
      aged?.stale === true || rows.some((r) => /^stale\b/.test(r.grey ?? "")),
    activeAgents: activeAgents(p),
    ...(cap !== undefined ? { cap } : {}),
    ...(str(p.note) ? { note: str(p.note) } : {}),
    rows,
  };
}

/**
 * Turn an fm_quota advice document into blocks. Throws when the document is
 * not an advice document at all, so a wrong URL never reads as "no quota".
 */
export function parseAdviceFeed(doc: unknown): FeedSnapshot {
  const root = obj(doc);
  if (!root || (!Array.isArray(root.accounts) && !Array.isArray(root.others))) {
    throw new Error(
      "quota feed is not an advice document (no accounts or others list)",
    );
  }
  const accounts = Array.isArray(root.accounts) ? root.accounts : [];
  const others = Array.isArray(root.others) ? root.others : [];
  const blocks = [
    ...accounts.map(accountBlock),
    ...others.map(poolBlock),
  ].filter((b): b is FeedBlock => b !== undefined);
  return { generatedAt: str(root.generatedAt), blocks };
}

export type QuotaFeedOptions = {
  /** Feed URL; the feed is off when unset. */
  url?: string;
  /** A cached copy younger than this is served without refetching. */
  ttlSeconds?: number;
  /** Per-fetch timeout. */
  timeoutMs?: number;
  /** A last good copy older than this is flagged stale. Default 4 TTLs. */
  staleAfterSeconds?: number;
  fetch?: typeof fetch;
  now?: () => number;
};

/**
 * Caches the feed with a short TTL. `state()` never waits on the network: a
 * due refresh runs in the background and readers get the last good copy.
 */
export class QuotaFeed {
  readonly url: string | undefined;
  readonly ttlSeconds: number;
  readonly timeoutMs: number;
  readonly staleAfterSeconds: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private snapshot: FeedSnapshot | null = null;
  private fetchedAtMs: number | null = null;
  private attemptedAtMs: number | null = null;
  private error: string | undefined;
  private inflight: Promise<void> | null = null;

  constructor(options: QuotaFeedOptions = {}) {
    this.url = options.url?.trim() || undefined;
    this.ttlSeconds = options.ttlSeconds ?? DEFAULT_FEED_TTL_SECONDS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FEED_TIMEOUT_MS;
    this.staleAfterSeconds = options.staleAfterSeconds ?? this.ttlSeconds * 4;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  get configured(): boolean {
    return this.url !== undefined;
  }

  /** Fetch now. Concurrent callers share one fetch. Never rejects. */
  refresh(): Promise<void> {
    if (!this.url) return Promise.resolve();
    if (!this.inflight) {
      const url = this.url;
      this.attemptedAtMs = this.now();
      this.inflight = (async () => {
        try {
          const res = await this.fetchImpl(url, {
            signal: AbortSignal.timeout(this.timeoutMs),
            headers: { Accept: "application/json" },
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const text = await res.text();
          let doc: unknown;
          try {
            doc = JSON.parse(text);
          } catch {
            throw new Error("quota feed did not return valid JSON");
          }
          this.snapshot = parseAdviceFeed(doc);
          this.fetchedAtMs = this.now();
          this.error = undefined;
        } catch (err) {
          const e = err as Error & { cause?: { code?: unknown } };
          // Keep the cause's code, not its message: the message names the
          // feed's address, which the page must not show.
          const code =
            typeof e.cause?.code === "string" ? ` (${e.cause.code})` : "";
          this.error =
            e.name === "TimeoutError"
              ? `no answer within ${this.timeoutMs} ms`
              : `${e.message}${code}`;
        } finally {
          this.inflight = null;
        }
      })();
    }
    return this.inflight;
  }

  /** Start a background refresh when the cached copy is older than the TTL. */
  refreshIfDue(): void {
    if (!this.url || this.inflight) return;
    const last = this.attemptedAtMs;
    if (last === null || this.now() - last >= this.ttlSeconds * 1000) {
      void this.refresh();
    }
  }

  /** Wait up to `ms` for a fetch in flight, so a first page view can show data. */
  async settle(ms: number): Promise<void> {
    const inflight = this.inflight;
    if (!inflight) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      inflight,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  /** The cached copy with its age. Never waits on the network. */
  state(): QuotaFeedState {
    const ageSeconds =
      this.fetchedAtMs === null
        ? null
        : Math.max(0, Math.round((this.now() - this.fetchedAtMs) / 1000));
    return {
      configured: this.configured,
      available: this.snapshot !== null,
      fetchedAt:
        this.fetchedAtMs === null
          ? null
          : new Date(this.fetchedAtMs).toISOString(),
      ageSeconds,
      stale: ageSeconds !== null && ageSeconds > this.staleAfterSeconds,
      ...(this.error ? { error: this.error } : {}),
      snapshot: this.snapshot,
    };
  }
}

/** `--quota-feed` beats LEASE_AXI_QUOTA_FEED; unset means off. */
export function resolveQuotaFeedUrl(flag?: string): string | undefined {
  const v = flag ?? process.env.LEASE_AXI_QUOTA_FEED;
  return v && v.trim() ? v.trim() : undefined;
}
