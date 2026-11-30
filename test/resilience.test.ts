import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { AxiError } from "axi-sdk-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HttpLeaseClient } from "../src/client.js";
import { runHeartbeat } from "../src/heartbeat.js";
import { type RunningServer, startServer } from "../src/server.js";
import { FileLeaseStore } from "../src/store.js";
import type { ILeaseStore, Lease } from "../src/types.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = join(__dirname, "..", "dist", "bin", "lease-axi.js");

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  delete env.LEASE_AXI_SERVER;
  delete env.LEASE_AXI_STORE;
  delete env.LEASE_AXI_CONFIG;
  return env;
}

async function runCli(
  args: string[],
  env: NodeJS.ProcessEnv = cleanEnv(),
): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await execFileAsync("node", [CLI_PATH, ...args], {
      env,
    });
    return { code: 0, stdout };
  } catch (err) {
    const e = err as { code: number; stdout: string };
    return { code: e.code, stdout: e.stdout };
  }
}

/** A lock file held by this live process, as a stuck holder would leave it. */
function holdLock(storePath: string): void {
  writeFileSync(
    `${storePath}.lock`,
    JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token: "stuck-holder",
      acquiredAt: Date.now(),
    }),
  );
}

describe("ghost leases: a --wait grant dies with its client", () => {
  let tempDir: string;
  let server: RunningServer;
  let store: FileLeaseStore;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "lease-axi-test-ghost-"));
    store = new FileLeaseStore(join(tempDir, "leases.json"));
    server = await startServer({ bind: "127.0.0.1", port: 0, store });
  });

  afterEach(async () => {
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("does not grant a lease to a client that hung up while waiting", async () => {
    const holder = await store.grant({ pool: "ghost", cap: 1, holder: "real" });
    expect(holder.granted).toBe(true);
    if (!holder.granted) return;

    const ctl = new AbortController();
    const waiting = fetch(`${server.url}/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pool: "ghost",
        cap: 1,
        holder: "ghost",
        wait: "10s",
        retryInterval: "50ms",
      }),
      signal: ctl.signal,
    }).catch((e: Error) => e);

    await sleep(300);
    ctl.abort();
    expect(await waiting).toBeInstanceOf(Error);
    await sleep(100);

    // The slot frees after the waiter is gone; nobody must pick it up.
    await store.release({ id: holder.lease.id });
    await sleep(400);

    const status = await store.status("ghost");
    expect(status.leases).toEqual([]);
  });

  it("stops polling the store once the client is gone", async () => {
    await store.grant({ pool: "poll", cap: 1, holder: "real" });
    let calls = 0;
    const original = store.grant.bind(store);
    store.grant = async (req, now, signal) => {
      calls += 1;
      return original(req, now, signal);
    };
    const ctl = new AbortController();
    const waiting = fetch(`${server.url}/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pool: "poll",
        wait: "10s",
        retryInterval: "20ms",
      }),
      signal: ctl.signal,
    }).catch(() => undefined);
    await sleep(200);
    ctl.abort();
    await waiting;
    await sleep(100);
    expect(calls).toBe(1);
  });

  it("FileLeaseStore.grant returns without admitting when its signal aborts", async () => {
    await store.grant({ pool: "sig", cap: 1, holder: "real" });
    const ctl = new AbortController();
    const started = Date.now();
    setTimeout(() => ctl.abort(), 150);
    const result = await store.grant(
      { pool: "sig", holder: "w", wait: "10s", retryInterval: "20ms" },
      undefined,
      ctl.signal,
    );
    expect(result.granted).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    expect((await store.status("sig")).leases).toHaveLength(1);
  });

  it("never admits a caller whose signal is already aborted", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const result = await store.grant(
      { pool: "free", cap: 5 },
      undefined,
      ctl.signal,
    );
    expect(result.granted).toBe(false);
    expect((await store.status("free")).leases).toEqual([]);
  });
});

describe("holder error taxonomy", () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "lease-axi-test-taxonomy-"));
    storePath = join(tempDir, "leases.json");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("renew of an absent lease is LEASE_NOT_FOUND", async () => {
    const store = new FileLeaseStore(storePath);
    await expect(store.renew({ id: "lease_nope" })).rejects.toMatchObject({
      code: "LEASE_NOT_FOUND",
    });
  });

  it("renew with a bad ttl is a validation error, not a lost lease", async () => {
    const store = new FileLeaseStore(storePath);
    const g = await store.grant({ pool: "p", holder: "h" });
    if (!g.granted) throw new Error("expected grant");
    await expect(
      store.renew({ id: g.lease.id, ttl: "abc" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("a busy store is STORE_BUSY on renew, not LEASE_NOT_FOUND", async () => {
    const store = new FileLeaseStore(storePath, undefined, { timeoutMs: 100 });
    holdLock(storePath);
    await expect(store.renew({ id: "lease_x" })).rejects.toMatchObject({
      code: "STORE_BUSY",
    });
  });

  describe("over HTTP", () => {
    let server: RunningServer;
    let store: FileLeaseStore;
    let client: HttpLeaseClient;

    beforeEach(async () => {
      store = new FileLeaseStore(storePath, undefined, { timeoutMs: 100 });
      server = await startServer({ bind: "127.0.0.1", port: 0, store });
      client = new HttpLeaseClient(server.url);
    });

    afterEach(async () => {
      await server.close();
    });

    it("answers 404 only for a lease that is really gone", async () => {
      const res = await fetch(`${server.url}/renew`, {
        method: "POST",
        body: JSON.stringify({ id: "lease_nope" }),
      });
      expect(res.status).toBe(404);
      await expect(client.renew({ id: "lease_nope" })).rejects.toMatchObject({
        code: "LEASE_NOT_FOUND",
      });
    });

    it("answers 503 STORE_BUSY when the lock stalls, and the client keeps the code", async () => {
      holdLock(storePath);
      const res = await fetch(`${server.url}/renew`, {
        method: "POST",
        body: JSON.stringify({ id: "lease_any" }),
      });
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toBe(
        "STORE_BUSY",
      );
      await expect(client.renew({ id: "lease_any" })).rejects.toMatchObject({
        code: "STORE_BUSY",
      });
      await expect(client.grant({ pool: "p" })).rejects.toMatchObject({
        code: "STORE_BUSY",
      });
    });

    it("surfaces a corrupt store as STORE_CORRUPT over the wire", async () => {
      writeFileSync(storePath, "{ not json");
      const err = await client.status().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AxiError);
      expect((err as AxiError).code).toBe("STORE_CORRUPT");
    });
  });

  it("an unreachable authority is AUTHORITY_UNREACHABLE for every verb", async () => {
    const client = new HttpLeaseClient("http://127.0.0.1:1");
    await expect(client.renew({ id: "x" })).rejects.toMatchObject({
      code: "AUTHORITY_UNREACHABLE",
    });
    await expect(client.grant({ pool: "p" })).rejects.toMatchObject({
      code: "AUTHORITY_UNREACHABLE",
    });
    await expect(client.release({ id: "x" })).rejects.toMatchObject({
      code: "AUTHORITY_UNREACHABLE",
    });
    await expect(client.status()).rejects.toMatchObject({
      code: "AUTHORITY_UNREACHABLE",
    });
  });

  it("CLI exit codes: gone 3, unreachable 75, bad ttl 2", async () => {
    const gone = await runCli(["renew", "lease_nope", "--store", storePath]);
    expect(gone.code).toBe(3);
    expect(gone.stdout).toContain("LEASE_NOT_FOUND");

    const unreachable = await runCli([
      "renew",
      "lease_nope",
      "--server",
      "http://127.0.0.1:1",
    ]);
    expect(unreachable.code).toBe(75);
    expect(unreachable.stdout).toContain("AUTHORITY_UNREACHABLE");

    const badTtl = await runCli([
      "grant",
      "--pool",
      "p",
      "--ttl",
      "abc",
      "--store",
      storePath,
    ]);
    expect(badTtl.code).toBe(2);
  });

  it("show prints a live lease and exits 3 for a gone one", async () => {
    const store = new FileLeaseStore(storePath);
    const g = await store.grant({ pool: "p", holder: "h", ttl: "5m" });
    if (!g.granted) throw new Error("expected grant");
    const live = await runCli(["show", g.lease.id, "--store", storePath]);
    expect(live.code).toBe(0);
    expect(live.stdout).toContain("state: live");
    expect(live.stdout).toContain(g.lease.id);

    const missing = await runCli(["show", "lease_nope", "--store", storePath]);
    expect(missing.code).toBe(3);
  });
});

describe("heartbeat", () => {
  function lease(expiresAtMs: number): Lease {
    return {
      id: "lease_hb",
      pool: "p",
      holder: "h",
      cap: 1,
      acquiredAt: new Date(0).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      ttlSeconds: 60,
    };
  }

  function scripted(
    steps: Array<"ok" | "gone" | "busy" | "unreachable">,
    clock: { t: number },
  ): ILeaseStore {
    let i = 0;
    const next = () => steps[Math.min(i++, steps.length - 1)];
    return {
      async renew() {
        const step = next();
        if (step === "ok") {
          return { renewed: true as const, lease: lease(clock.t + 60_000) };
        }
        if (step === "gone") {
          throw new AxiError("Lease gone", "LEASE_NOT_FOUND");
        }
        throw new AxiError(
          step,
          step === "busy" ? "STORE_BUSY" : "AUTHORITY_UNREACHABLE",
        );
      },
    } as unknown as ILeaseStore;
  }

  function run(
    steps: Array<"ok" | "gone" | "busy" | "unreachable">,
    maxWaits: number,
  ) {
    const clock = { t: 1_000_000 };
    const ctl = new AbortController();
    let waits = 0;
    const store = scripted(steps, clock);
    return runHeartbeat(store, {
      id: "lease_hb",
      intervalMs: 20_000,
      now: () => clock.t,
      signal: ctl.signal,
      wait: async (ms) => {
        clock.t += ms;
        if (++waits >= maxWaits) ctl.abort();
      },
    });
  }

  it("keeps beating through transient errors and recovers", async () => {
    const result = await run(["ok", "busy", "unreachable", "ok"], 6);
    expect(result.outcome).toBe("stopped");
    expect(result.beats).toBeGreaterThanOrEqual(2);
    expect(result.retries).toBe(2);
  });

  it("stops with gone only on an authoritative not-found", async () => {
    const result = await run(["ok", "ok", "gone"], 10);
    expect(result).toMatchObject({ outcome: "gone", beats: 2, retries: 0 });
  });

  it("reports lapsed when the authority stays silent past the last expiry", async () => {
    const result = await run(["ok", "unreachable"], 20);
    expect(result.outcome).toBe("lapsed");
    expect(result.retries).toBeGreaterThanOrEqual(1);
  });

  it("does not give up before the grace window when the first renew fails", async () => {
    const result = await run(["busy", "busy", "ok"], 6);
    expect(result.outcome).toBe("stopped");
    expect(result.beats).toBeGreaterThanOrEqual(1);
  });

  it("rethrows validation errors instead of looping forever", async () => {
    const store = {
      renew: async () => {
        throw new AxiError("bad ttl", "VALIDATION_ERROR");
      },
    } as unknown as ILeaseStore;
    await expect(
      runHeartbeat(store, { id: "x", intervalMs: 10 }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("CLI heartbeat exits 3 immediately when the lease is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lease-axi-test-hb-"));
    try {
      const out = await runCli([
        "heartbeat",
        "lease_nope",
        "--store",
        join(dir, "leases.json"),
        "--interval",
        "50ms",
      ]);
      expect(out.code).toBe(3);
      expect(out.stdout).toContain("outcome: gone");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a corrupt or foreign store file never reads as empty", () => {
  let tempDir: string;
  let storePath: string;
  let store: FileLeaseStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "lease-axi-test-corrupt-"));
    storePath = join(tempDir, "leases.json");
    store = new FileLeaseStore(storePath);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("treats an absent file as empty", async () => {
    expect((await store.status()).leases).toEqual([]);
  });

  const bad: Array<[string, string]> = [
    ["truncated JSON", '{"version":1,"leases":[{"id":'],
    ["empty file", ""],
    ["JSON null", "null"],
    ["a JSON array", "[]"],
    ["wrong shape", '{"version":1,"leases":"nope"}'],
    ["missing version", '{"leases":[]}'],
    [
      "a future version holding a live lease",
      JSON.stringify({
        version: 2,
        leases: [
          {
            id: "lease_live",
            pool: "p",
            holder: "h",
            cap: 1,
            acquiredAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            ttlSeconds: 60,
          },
        ],
      }),
    ],
  ];

  for (const [name, content] of bad) {
    it(`fails closed on ${name} and leaves the file untouched`, async () => {
      writeFileSync(storePath, content);
      for (const op of [
        () => store.grant({ pool: "p", cap: 1, holder: "intruder" }),
        () => store.status(),
        () => store.renew({ id: "lease_live" }),
        () => store.release({ id: "lease_live" }),
      ]) {
        await expect(op()).rejects.toMatchObject({ code: "STORE_CORRUPT" });
      }
      expect(readFileSync(storePath, "utf8")).toBe(content);
    });
  }

  it("exits 4 from the CLI with a distinct code", async () => {
    writeFileSync(storePath, "garbage");
    const out = await runCli(["grant", "--pool", "p", "--store", storePath]);
    expect(out.code).toBe(4);
    expect(out.stdout).toContain("STORE_CORRUPT");
  });
});

describe("lock timeout is a retryable deferral, exit 75", () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "lease-axi-test-locktimeout-"));
    storePath = join(tempDir, "leases.json");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("grant fails with STORE_BUSY when the lock cannot be taken", async () => {
    const store = new FileLeaseStore(storePath, undefined, { timeoutMs: 100 });
    holdLock(storePath);
    await expect(store.grant({ pool: "p" })).rejects.toMatchObject({
      code: "STORE_BUSY",
    });
  });

  it("CLI grant exits 75 with STORE_BUSY, not 1", async () => {
    holdLock(storePath);
    const out = await runCli(
      ["grant", "--pool", "p", "--store", storePath],
      cleanEnv({ LEASE_AXI_LOCK_TIMEOUT: "200ms" }),
    );
    expect(out.code).toBe(75);
    expect(out.stdout).toContain("STORE_BUSY");
  });
});
