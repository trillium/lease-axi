import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseServeFlags } from "../src/args.js";
import { HttpLeaseClient } from "../src/client.js";
import { parsePoolConfig } from "../src/config.js";
import type { QuotaSource } from "../src/quota.js";
import {
  parseAdviceFeed,
  QuotaFeed,
  resolveQuotaFeedUrl,
} from "../src/quota-feed.js";
import { type RunningServer, startServer } from "../src/server.js";

const ADVICE = readFileSync(
  join(import.meta.dirname, "fixtures", "fm-quota-advice.json"),
  "utf8",
);

/** quota-axi is never run in tests. */
const NO_QUOTA_AXI: QuotaSource = {
  describe: "test:none",
  read: async () => {
    throw new Error("quota-axi not used in this test");
  },
};

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** A loopback stand-in for the fm_quota advice endpoint. */
async function feedServer(
  handler: Handler,
): Promise<{ url: string; server: Server }> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/fm_quota/advice`, server };
}

function closeServer(s: Server): Promise<void> {
  s.closeAllConnections();
  return new Promise((r) => s.close(() => r()));
}

const serveAdvice: Handler = (_req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(ADVICE);
};

describe("parseAdviceFeed", () => {
  it("reads accounts and pools with % left, reset, age and stale", () => {
    const snap = parseAdviceFeed(JSON.parse(ADVICE));
    expect(snap.generatedAt).toBe("2026-11-03T12:00:00Z");
    const alpha = snap.blocks.find((b) => b.key === "acct-alpha");
    expect(alpha).toMatchObject({
      kind: "account",
      label: "Alpha",
      readingAgeMinutes: 2,
      stale: false,
      activeAgents: 1,
    });
    expect(alpha?.rows.map((r) => [r.label, r.left, r.resetsAt])).toEqual([
      ["week", 64, "2026-11-07T18:00:00Z"],
      ["session", 18, "2026-11-03T14:00:00Z"],
      ["Fable", 90, "2026-11-07T18:00:00Z"],
    ]);
    const beta = snap.blocks.find((b) => b.key === "acct-beta");
    expect(beta?.stale).toBe(true);
    expect(beta?.rows).toEqual([{ label: "all", grey: "no current numbers" }]);
    const agy = snap.blocks.find((b) => b.key === "agy");
    expect(agy).toMatchObject({ kind: "pool", cap: 1, note: "resets Dec 9" });
    expect(snap.blocks.find((b) => b.key === "grok")?.stale).toBe(true);
    expect(snap.blocks.find((b) => b.key === "codex")?.rows[0].grey).toBe(
      "signed out",
    );
  });

  it("rejects a document that is not an advice feed", () => {
    expect(() => parseAdviceFeed({ hello: "world" })).toThrow(
      /not an advice document/,
    );
    expect(() => parseAdviceFeed([1, 2])).toThrow(/not an advice document/);
    expect(() => parseAdviceFeed(null)).toThrow(/not an advice document/);
  });

  it("skips malformed entries instead of failing the whole feed", () => {
    const snap = parseAdviceFeed({
      accounts: [42, { label: "Gamma", week: "nope" }],
      others: [null, { pool: "agy", rows: [{ k: "Gem", left: "x" }] }],
    });
    expect(snap.blocks.map((b) => b.label)).toEqual(["Gamma", "agy"]);
    expect(snap.blocks[0].rows[0].grey).toBe("no data");
    expect(snap.blocks[1].rows[0]).toEqual({
      label: "Gem",
      grey: "no reading",
    });
  });
});

describe("QuotaFeed cache", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    while (servers.length) await closeServer(servers.pop()!);
  });

  it("is off when no URL is configured", async () => {
    const feed = new QuotaFeed();
    await feed.refresh();
    expect(feed.state()).toMatchObject({
      configured: false,
      available: false,
    });
  });

  it("fetches once per TTL and flags an old copy stale", async () => {
    let hits = 0;
    const { url, server } = await feedServer((req, res) => {
      hits++;
      serveAdvice(req, res);
    });
    servers.push(server);
    let now = Date.parse("2026-11-03T12:00:00Z");
    const feed = new QuotaFeed({ url, ttlSeconds: 30, now: () => now });
    feed.refreshIfDue();
    await feed.settle(2000);
    expect(feed.state()).toMatchObject({ available: true, ageSeconds: 0 });
    feed.refreshIfDue();
    await feed.settle(2000);
    expect(hits).toBe(1);

    // The source goes away: the last good copy ages past 4 TTLs.
    await closeServer(servers.pop()!);
    now += 150_000;
    feed.refreshIfDue();
    await feed.settle(2000);
    const st = feed.state();
    expect(st.available).toBe(true);
    expect(st.stale).toBe(true);
    expect(st.ageSeconds).toBe(150);
    expect(st.error).toBeTruthy();
  });

  it("reports an unreachable source without throwing", async () => {
    const { url, server } = await feedServer(serveAdvice);
    await closeServer(server);
    const feed = new QuotaFeed({ url });
    await feed.refresh();
    const st = feed.state();
    expect(st.available).toBe(false);
    expect(st.error).toBeTruthy();
  });

  it("reports a malformed body and keeps no snapshot", async () => {
    const { url, server } = await feedServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("<html>not json</html>");
    });
    servers.push(server);
    const feed = new QuotaFeed({ url });
    await feed.refresh();
    expect(feed.state()).toMatchObject({
      available: false,
      error: "quota feed did not return valid JSON",
    });
  });

  it("reports an HTTP error status", async () => {
    const { url, server } = await feedServer((_req, res) => {
      res.writeHead(502);
      res.end();
    });
    servers.push(server);
    const feed = new QuotaFeed({ url });
    await feed.refresh();
    expect(feed.state().error).toBe("HTTP 502");
  });

  it("times out a source that never answers", async () => {
    const { url, server } = await feedServer(() => {
      /* never answers */
    });
    servers.push(server);
    const feed = new QuotaFeed({ url, timeoutMs: 100 });
    await feed.refresh();
    expect(feed.state().error).toBe("no answer within 100 ms");
  });

  it("resolves the URL from the flag, then LEASE_AXI_QUOTA_FEED", () => {
    const prev = process.env.LEASE_AXI_QUOTA_FEED;
    try {
      process.env.LEASE_AXI_QUOTA_FEED = "http://env.example/advice";
      expect(resolveQuotaFeedUrl()).toBe("http://env.example/advice");
      expect(resolveQuotaFeedUrl("http://flag.example/advice")).toBe(
        "http://flag.example/advice",
      );
      process.env.LEASE_AXI_QUOTA_FEED = "  ";
      expect(resolveQuotaFeedUrl()).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.LEASE_AXI_QUOTA_FEED;
      else process.env.LEASE_AXI_QUOTA_FEED = prev;
    }
  });

  it("parses and validates serve --quota-feed", () => {
    expect(
      parseServeFlags(["--quota-feed", "http://127.0.0.1:1/advice"]).quotaFeed,
    ).toBe("http://127.0.0.1:1/advice");
    expect(() => parseServeFlags(["--quota-feed", "not a url"])).toThrow(
      /Invalid --quota-feed/,
    );
    expect(() => parseServeFlags(["--quota-feed=file:///etc/x"])).toThrow(
      /Invalid --quota-feed/,
    );
  });
});

describe("GET / page on serve", () => {
  let dir: string;
  const running: RunningServer[] = [];
  const servers: Server[] = [];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "lease-axi-test-page-"));
  });

  afterEach(async () => {
    while (running.length) await running.pop()!.close();
    while (servers.length) await closeServer(servers.pop()!);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function serve(name: string, feed?: QuotaFeed) {
    const s = await startServer({
      bind: "127.0.0.1",
      port: 0,
      storePath: join(dir, `${name}.json`),
      config: parsePoolConfig({ providers: { agy: { cap: 1 } } }),
      quota: NO_QUOTA_AXI,
      ...(feed ? { quotaFeed: feed } : {}),
    });
    running.push(s);
    return s;
  }

  async function page(url: string) {
    const res = await fetch(url);
    return { res, html: await res.text() };
  }

  it("serves an empty state at / and /page with the feed off", async () => {
    const s = await serve("empty");
    for (const path of ["/", "/page"]) {
      const { res, html } = await page(`${s.url}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(html).toContain("No pools in use");
      expect(html).toContain("quota feed off");
      expect(html).toContain('http-equiv="refresh"');
      expect(html).toContain("caps by provider: agy 1");
      // No external assets.
      expect(html).not.toMatch(/(src|href)=["']?https?:/);
    }
  });

  it("shows holders, slots and the matched quota rows beside each pool", async () => {
    const { url, server } = await feedServer(serveAdvice);
    servers.push(server);
    const s = await serve("held", new QuotaFeed({ url }));
    const client = new HttpLeaseClient(s.url);
    const g = await client.grant({
      pool: "agy/default/gemini",
      holder: "worker-<b>1</b>",
      ttl: "10m",
      task: "index repo",
      expectDuration: "20m",
      expectSize: "medium",
    });
    expect(g.granted).toBe(true);

    const { html } = await page(`${s.url}/`);
    expect(html).toContain("agy/default/gemini");
    expect(html).toContain("1/1</b> full");
    expect(html).toContain("worker-&lt;b&gt;1&lt;/b&gt;");
    expect(html).not.toContain("worker-<b>1</b>");
    expect(html).toContain("index repo");
    expect(html).toContain("expects 20m · size medium");
    expect(html).toMatch(/expires in (9m|10m)/);
    // The agy feed block sits inside the pool card, before the bucket list.
    const card = html.slice(
      html.indexOf("agy/default/gemini"),
      html.indexOf("Quota buckets"),
    );
    expect(card).toContain("Antigravity");
    expect(card).toContain("resets Dec 9");
    // Unmatched buckets are listed with % left, age and stale flags.
    const rest = html.slice(html.indexOf("Quota buckets"));
    expect(rest).toContain("Alpha");
    expect(rest).toContain("64%");
    expect(rest).toContain("reading 2m old");
    expect(rest).toContain("Beta");
    expect(rest).toContain('class="tag warn">stale');
    expect(rest).toContain("stale: newest reading is 3.0 h old");
    expect(rest).toContain("signed out");
    expect(rest).not.toContain("acct-alpha");
    expect(html).not.toContain("quota source unreachable");
  });

  it("says the quota source is unreachable and still renders leases", async () => {
    const { url, server } = await feedServer(serveAdvice);
    await closeServer(server);
    const s = await serve("down", new QuotaFeed({ url }));
    const { res, html } = await page(`${s.url}/`);
    expect(res.status).toBe(200);
    expect(html).toContain("quota source unreachable");
    expect(html).toContain("No pools in use");
  });

  it("says the source is unreachable when it answers with junk", async () => {
    const { url, server } = await feedServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"unexpected":true}');
    });
    servers.push(server);
    const s = await serve("junk", new QuotaFeed({ url }));
    const { html } = await page(`${s.url}/`);
    expect(html).toContain("quota source unreachable");
    expect(html).toContain("not an advice document");
  });

  it("never blocks on a hung quota source", async () => {
    const { url, server } = await feedServer(() => {
      /* never answers */
    });
    servers.push(server);
    const s = await serve("hung", new QuotaFeed({ url, timeoutMs: 60_000 }));
    const t0 = Date.now();
    const { res, html } = await page(`${s.url}/`);
    expect(res.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(html).toContain("waiting for the first reading");
  });

  it("leaves the JSON API unchanged", async () => {
    const s = await serve("api");
    const status = await fetch(`${s.url}/status`);
    expect(status.headers.get("content-type")).toBe("application/json");
    expect(await status.json()).toEqual({ pools: [], leases: [] });
    const missing = await fetch(`${s.url}/nope`);
    expect(missing.status).toBe(404);
    const post = await fetch(`${s.url}/`, { method: "POST" });
    expect(post.status).toBe(404);
  });
});
