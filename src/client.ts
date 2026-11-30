import { AxiError } from "axi-sdk-js";
import { authorityUnreachable, storeBusy } from "./errors.js";
import {
  type PoolsResult,
  type QuotaResult,
  type GrantRequest,
  type GrantResult,
  type ILeaseStore,
  type ReleaseRequest,
  type ReleaseResult,
  type RenewRequest,
  type RenewResult,
  type StatusResult,
} from "./types.js";

async function send(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    const cause = (err as { cause?: { message?: string } }).cause?.message;
    throw authorityUnreachable(
      `Authority at ${url} did not answer: ${(err as Error).message}${cause ? ` (${cause})` : ""}`,
    );
  }
}

/** Turn a non-success response into an error that keeps the server's code. */
async function failure(res: Response, what: string): Promise<Error> {
  const errorBody = await res.text();
  let msg = `HTTP ${res.status}: ${res.statusText}`;
  let code: string | undefined;
  try {
    const parsed = JSON.parse(errorBody) as {
      message?: string;
      error?: string;
    };
    if (parsed.message) msg = parsed.message;
    if (typeof parsed.error === "string") code = parsed.error;
  } catch {
    if (errorBody) msg = errorBody;
  }
  if (res.status === 400) return new AxiError(msg, "VALIDATION_ERROR");
  if (code === "LEASE_NOT_FOUND" || code === "STORE_CORRUPT") {
    return new AxiError(msg, code);
  }
  if (res.status === 503 || code === "STORE_BUSY") return storeBusy(msg);
  // A proxy or crashing authority is an unknown answer, not a lost lease.
  if (res.status === 502 || res.status === 504) {
    return authorityUnreachable(msg);
  }
  return new Error(`Failed to ${what} from server: ${msg}`);
}

export class HttpLeaseClient implements ILeaseStore {
  readonly baseUrl: string;

  constructor(serverUrl: string) {
    let url = serverUrl.trim();
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      url = `http://${url}`;
    }
    this.baseUrl = url.replace(/\/+$/, "");
  }

  async grant(
    req: GrantRequest,
    _now?: number,
    signal?: AbortSignal,
  ): Promise<GrantResult> {
    const res = await send(`${this.baseUrl}/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
      ...(signal ? { signal } : {}),
    });

    if (res.status === 200 || res.status === 429) {
      return (await res.json()) as GrantResult;
    }
    throw await failure(res, "grant lease");
  }

  async renew(req: RenewRequest): Promise<RenewResult> {
    const res = await send(`${this.baseUrl}/renew`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    });

    if (res.status === 200) {
      return (await res.json()) as RenewResult;
    }
    throw await failure(res, "renew lease");
  }

  async release(req: ReleaseRequest): Promise<ReleaseResult> {
    const res = await send(`${this.baseUrl}/release`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    });

    if (res.status === 200) {
      return (await res.json()) as ReleaseResult;
    }
    throw await failure(res, "release lease");
  }

  async status(pool?: string): Promise<StatusResult> {
    const target = pool
      ? `${this.baseUrl}/status?pool=${encodeURIComponent(pool)}`
      : `${this.baseUrl}/status`;
    const res = await send(target, {
      method: "GET",
      headers: { Accept: "application/json" },
    });

    if (res.status === 200) {
      return (await res.json()) as StatusResult;
    }
    throw await failure(res, "fetch status");
  }

  async pools(): Promise<PoolsResult> {
    const res = await send(`${this.baseUrl}/pools`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (res.status === 200) {
      return (await res.json()) as PoolsResult;
    }
    throw new Error(
      `Failed to fetch pools from server: HTTP ${res.status}: ${res.statusText}`,
    );
  }

  /** Read the authority's cached quota snapshot. Never probes providers. */
  async quota(pool?: string): Promise<QuotaResult> {
    const target = pool
      ? `${this.baseUrl}/quota?pool=${encodeURIComponent(pool)}`
      : `${this.baseUrl}/quota`;
    const res = await send(target, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (res.status === 200) {
      return (await res.json()) as QuotaResult;
    }
    throw new Error(
      `Failed to fetch quota from server: HTTP ${res.status}: ${res.statusText}`,
    );
  }
}
