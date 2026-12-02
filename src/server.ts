import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { AxiError } from "axi-sdk-js";
import { BUILTIN_CONFIG, type PoolConfig } from "./config.js";
import { httpStatusForError } from "./errors.js";
import { renderPage } from "./page.js";
import { buildPoolsView } from "./pools.js";
import { type QuotaSource, resolveQuotaSource } from "./quota.js";
import { QuotaCache } from "./quota-cache.js";
import { QuotaFeed } from "./quota-feed.js";
import { FileLeaseStore } from "./store.js";
import {
  type GrantRequest,
  type ILeaseStore,
  type ReleaseRequest,
  type RenewRequest,
} from "./types.js";
import { VERSION } from "./version.js";

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const MAX_SIZE = 1024 * 1024; // 1MB

    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_SIZE) {
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks as unknown as Uint8Array[]).toString(
          "utf8",
        );
        if (!raw.trim()) {
          resolve({} as T);
          return;
        }
        resolve(JSON.parse(raw) as T);
      } catch (err) {
        reject(new Error(`Malformed JSON body: ${(err as Error).message}`));
      }
    });

    req.on("error", (err) => {
      reject(err);
    });
  });
}

/** How long a page view waits for a quota feed fetch already in flight. */
const PAGE_FEED_WAIT_MS = 1500;

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
  });
  res.end(html);
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  data: unknown,
): void {
  const json = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(json),
  });
  res.end(json);
}

export type LeaseServerOptions = {
  config?: PoolConfig;
  quota?: QuotaSource;
  /** Shared snapshot cache; built from `quota` when omitted. */
  quotaCache?: QuotaCache;
  /** External quota feed shown on the human page; off when omitted. */
  quotaFeed?: QuotaFeed;
};

export function createLeaseServer(
  store: ILeaseStore,
  options: LeaseServerOptions = {},
): Server {
  const config = options.config ?? BUILTIN_CONFIG;
  const cache =
    options.quotaCache ?? new QuotaCache(options.quota ?? resolveQuotaSource());
  const quota = cache.asSource();
  const pageQuota = cache.asSource({ wait: false });
  const feed = options.quotaFeed ?? new QuotaFeed();
  const server = createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const url = new URL(
          req.url ?? "/",
          `http://${req.headers.host ?? "localhost"}`,
        );
        const pathname = url.pathname;
        const method = req.method?.toUpperCase();

        if (method === "GET" && pathname === "/health") {
          sendJson(res, 200, {
            status: "ok",
            uptime: process.uptime(),
            version: VERSION,
          });
          return;
        }

        if (method === "GET" && (pathname === "/" || pathname === "/page")) {
          // Human page. Never waits on a quota probe: the feed is read from
          // its cache, and a first view waits briefly for a fetch in flight.
          feed.refreshIfDue();
          if (!feed.state().available) await feed.settle(PAGE_FEED_WAIT_MS);
          const status = await store.status();
          const pools = await buildPoolsView(status, pageQuota, config);
          sendHtml(
            res,
            renderPage({ status, pools, feed: feed.state(), config }),
          );
          return;
        }

        if (
          method === "GET" &&
          (pathname === "/status" || pathname === "/list")
        ) {
          const pool = url.searchParams.get("pool") ?? undefined;
          const result = await store.status(pool);
          sendJson(res, 200, result);
          return;
        }

        if (method === "GET" && pathname === "/pools") {
          const status = await store.status();
          const view = await buildPoolsView(status, quota, config);
          const snap = await cache.get();
          sendJson(res, 200, {
            ...view,
            quota: {
              ...view.quota,
              fetchedAt: snap.fetchedAt,
              ageSeconds: snap.ageSeconds,
              stale: snap.stale,
            },
          });
          return;
        }

        if (method === "GET" && pathname === "/quota") {
          const pool = url.searchParams.get("pool") ?? undefined;
          sendJson(res, 200, await cache.get(pool));
          return;
        }

        if (method === "POST" && pathname === "/grant") {
          const body = await readJsonBody<GrantRequest>(req);
          if (!body.pool || typeof body.pool !== "string") {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: "Missing or invalid required field 'pool'",
            });
            return;
          }
          // A --wait grant can outlive its caller. Abort the wait when the
          // client socket closes, and hand back a slot granted in the same
          // instant so a vanished caller never holds a ghost lease.
          const gone = new AbortController();
          res.on("close", () => {
            if (!res.writableEnded) gone.abort();
          });
          const result = await store.grant(body, undefined, gone.signal);
          if (gone.signal.aborted) {
            if (result.granted) {
              await store.release({ id: result.lease.id });
            }
            return;
          }
          if (result.granted) {
            sendJson(res, 200, result);
          } else {
            // HTTP 429 Too Many Requests corresponds to pool capacity deferral
            sendJson(res, 429, result);
          }
          return;
        }

        if (method === "POST" && pathname === "/renew") {
          const body = await readJsonBody<RenewRequest>(req);
          if (!body.id || typeof body.id !== "string") {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: "Missing or invalid required field 'id'",
            });
            return;
          }
          const result = await store.renew(body);
          sendJson(res, 200, result);
          return;
        }

        if (method === "POST" && pathname === "/release") {
          const body = await readJsonBody<ReleaseRequest>(req);
          if (!body.id || typeof body.id !== "string") {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: "Missing or invalid required field 'id'",
            });
            return;
          }
          const result = await store.release(body);
          sendJson(res, 200, result);
          return;
        }

        sendJson(res, 404, {
          error: "NOT_FOUND",
          message: `Unknown endpoint ${method} ${pathname}`,
        });
      } catch (err) {
        if (err instanceof AxiError) {
          // Keep the taxonomy on the wire: 404 only for a lease that is
          // really gone, 503 for a busy store, never a blanket "not found".
          sendJson(res, httpStatusForError(err.code), {
            error: err.code,
            message: err.message,
          });
          return;
        }
        sendJson(res, 500, {
          error: "INTERNAL_ERROR",
          message: (err as Error).message,
        });
      }
    },
  );
  server.on("close", () => cache.stop());
  return server;
}

export type ServerOptions = {
  bind?: string;
  port?: number;
  store?: ILeaseStore;
  storePath?: string;
  config?: PoolConfig;
  quota?: QuotaSource;
  /** Seconds between quota probes. Default 300. */
  quotaIntervalSeconds?: number;
  /** Seconds before a snapshot is flagged stale. Default 3 intervals. */
  quotaStaleAfterSeconds?: number;
  /** fm_quota advice URL shown on the human page; off when unset. */
  quotaFeedUrl?: string;
  /** Prebuilt feed (tests); wins over `quotaFeedUrl`. */
  quotaFeed?: QuotaFeed;
};

export type RunningServer = {
  server: Server;
  url: string;
  bind: string;
  port: number;
  close: () => Promise<void>;
};

export async function startServer(
  options: ServerOptions = {},
): Promise<RunningServer> {
  const bind = options.bind ?? process.env.LEASE_AXI_BIND ?? "127.0.0.1";
  const port =
    options.port ??
    (process.env.LEASE_AXI_PORT ? Number(process.env.LEASE_AXI_PORT) : 7117);
  const config = options.config ?? BUILTIN_CONFIG;
  const store = options.store ?? new FileLeaseStore(options.storePath, config);

  const quotaCache = new QuotaCache(options.quota ?? resolveQuotaSource(), {
    intervalSeconds: options.quotaIntervalSeconds,
    staleAfterSeconds: options.quotaStaleAfterSeconds,
  });
  const quotaFeed =
    options.quotaFeed ?? new QuotaFeed({ url: options.quotaFeedUrl });
  const server = createLeaseServer(store, { config, quotaCache, quotaFeed });

  return new Promise<RunningServer>((resolve, reject) => {
    server.on("error", (err) => {
      reject(err);
    });

    server.listen(port, bind, () => {
      quotaCache.start();
      quotaFeed.refreshIfDue();
      const addr = server.address() as AddressInfo;
      const actualPort = addr.port;
      const actualHost =
        addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
      const url = `http://${actualHost}:${actualPort}`;

      resolve({
        server,
        url,
        bind,
        port: actualPort,
        close: async () => {
          return new Promise<void>((resClose, rejClose) => {
            server.close((err) => {
              if (err) rejClose(err);
              else resClose();
            });
          });
        },
      });
    });
  });
}
