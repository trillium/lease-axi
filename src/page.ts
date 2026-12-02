import type { PoolConfig } from "./config.js";
import type { FeedBlock, FeedRow, QuotaFeedState } from "./quota-feed.js";
import type {
  PoolView,
  PoolWindowState,
  PoolsResult,
  StatusResult,
} from "./types.js";
import { VERSION } from "./version.js";

/** Seconds between automatic page reloads. */
export const PAGE_REFRESH_SECONDS = 30;

export type PageInput = {
  status: StatusResult;
  pools: PoolsResult;
  feed: QuotaFeedState;
  config: PoolConfig;
  nowMs?: number;
};

function esc(v: unknown): string {
  return String(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Compact span: 45s, 12m, 3h 20m, 2d 4h. */
export function span(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  return h ? `${d}d ${h}h` : `${d}d`;
}

function resetText(iso: string | undefined, nowMs: number): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const d = (t - nowMs) / 1000;
  return d <= 0 ? "reset since reading" : `resets in ${span(d)}`;
}

function level(left: number): string {
  return left <= 10 ? "bad" : left <= 30 ? "warn" : "ok";
}

function bar(
  label: string,
  left: number | undefined,
  opts: {
    pace?: number;
    resetsAt?: string;
    grey?: string;
    stale?: boolean;
    nowMs: number;
  },
): string {
  const name = `<span class="k">${esc(label)}</span>`;
  if (left === undefined) {
    return `<div class="row grey">${name}<span class="track"><i class="hatch"></i></span><span class="v">${esc(opts.grey ?? "no reading")}</span></div>`;
  }
  const pct = Math.max(0, Math.min(100, left));
  const pace =
    opts.pace !== undefined
      ? `<b class="pace" style="left:${Math.max(0, Math.min(100, 100 - opts.pace)).toFixed(1)}%" title="even-spend pace"></b>`
      : "";
  const reset = resetText(opts.resetsAt, opts.nowMs);
  const title = opts.resetsAt ? ` title="resets ${esc(opts.resetsAt)}"` : "";
  return `<div class="row${opts.stale ? " stale" : ""}"${title}>${name}<span class="track"><i class="${level(pct)}" style="width:${pct.toFixed(1)}%"></i>${pace}</span><span class="v num">${esc(Math.round(left))}%</span>${reset ? `<span class="rs">${esc(reset)}</span>` : ""}</div>`;
}

function feedRows(rows: FeedRow[], stale: boolean, nowMs: number): string {
  return rows
    .map((r) =>
      bar(r.label, r.left, {
        pace: r.pace,
        resetsAt: r.resetsAt,
        grey: r.grey,
        stale,
        nowMs,
      }),
    )
    .join("");
}

function ageText(minutes: number | undefined): string {
  return minutes === undefined ? "" : `reading ${span(minutes * 60)} old`;
}

function feedBlock(
  b: FeedBlock,
  nowMs: number,
  capNote?: string,
  cls = "qb",
): string {
  const flags = [
    b.stale ? `<span class="tag warn">stale</span>` : "",
    b.state && b.state !== "stale" && b.state !== "normal"
      ? `<span class="tag">${esc(b.state.replace(/_/g, " "))}</span>`
      : "",
  ].join("");
  const meta = [
    ageText(b.readingAgeMinutes),
    b.note ?? "",
    b.activeAgents
      ? `${b.activeAgents} agent${b.activeAgents === 1 ? "" : "s"} working`
      : "",
    capNote ?? "",
  ]
    .filter(Boolean)
    .map(esc)
    .join(" · ");
  const why = b.stale && b.why ? `<p class="why">${esc(b.why)}</p>` : "";
  return `<div class="${cls}"><div class="qh"><b>${esc(b.label)}</b>${flags}</div>${meta ? `<p class="meta">${meta}</p>` : ""}${why}${feedRows(b.rows, b.stale, nowMs)}</div>`;
}

function windowRows(windows: PoolWindowState[], nowMs: number): string {
  return windows
    .map((w) => bar(w.id, w.percentRemaining, { resetsAt: w.resetsAt, nowMs }))
    .join("");
}

/** Feed blocks that belong to a lease pool: same name, provider or account. */
function matches(b: FeedBlock, pool: PoolView): boolean {
  return (
    b.key === pool.pool ||
    (b.kind === "pool" && b.key === pool.provider) ||
    (b.kind === "account" && b.key === pool.account)
  );
}

function holderRows(pool: string, status: StatusResult, nowMs: number): string {
  const leases = status.leases.filter((l) => l.pool === pool);
  if (leases.length === 0) return "";
  return `<ul class="holders">${leases
    .map((l) => {
      const age = (nowMs - Date.parse(l.acquiredAt)) / 1000;
      const exp = l.remainingSeconds;
      const extra = [
        l.expected?.durationSeconds
          ? `expects ${span(l.expected.durationSeconds)}`
          : "",
        l.expected?.size ? `size ${l.expected.size}` : "",
      ]
        .filter(Boolean)
        .map(esc)
        .join(" · ");
      return `<li><div class="hl"><b>${esc(l.holder)}</b><span class="num ${exp < 30 ? "warn" : "mut"}">expires in ${esc(span(exp))}</span></div>${l.expected?.task ? `<div class="task">${esc(l.expected.task)}</div>` : ""}<div class="meta num">held ${esc(span(age))} · ${esc(l.id)}${extra ? ` · ${extra}` : ""}</div></li>`;
    })
    .join("")}</ul>`;
}

function slots(p: PoolView): string {
  if (p.cap === null) {
    return `<span class="slots"><b class="num">${p.active}</b> held · no cap</span>`;
  }
  const free = Math.max(0, p.cap - p.active);
  const dots = Array.from(
    { length: Math.min(p.cap, 12) },
    (_, i) => `<i class="${i < p.active ? "on" : ""}"></i>`,
  ).join("");
  const full = free === 0 ? " full" : "";
  return `<span class="slots${full}"><span class="dots">${dots}</span><b class="num">${p.active}/${p.cap}</b> ${free === 0 ? "full" : `${free} free`}</span>`;
}

function poolCard(
  p: PoolView,
  input: PageInput,
  blocks: FeedBlock[],
  nowMs: number,
): string {
  const idle = p.idle
    ? `<span class="tag acc">idle: ${esc(p.idle)}</span>`
    : "";
  const capSrc =
    p.capSource === "config"
      ? "cap from config"
      : p.capSource === "lease"
        ? "cap from lease"
        : "";
  const qa = p.quota
    ? `<p class="sub">quota-axi</p>${windowRows(p.quota.windows, nowMs)}`
    : "";
  const fq = blocks.map((b) => feedBlock(b, nowMs)).join("");
  return `<section class="card"><div class="ph"><b class="pool">${esc(p.pool)}</b>${idle}</div><div class="pm">${slots(p)}${capSrc ? `<span class="mut">${esc(capSrc)}</span>` : ""}</div>${holderRows(p.pool, input.status, nowMs) || `<p class="empty">no holders</p>`}${qa}${fq}</section>`;
}

function feedBanner(feed: QuotaFeedState): string {
  if (!feed.configured) {
    return `<div class="banner mut">quota feed off: start serve with <code>--quota-feed &lt;url&gt;</code> or <code>LEASE_AXI_QUOTA_FEED</code></div>`;
  }
  if (feed.error) {
    const last =
      feed.available && feed.ageSeconds !== null
        ? ` · showing the last good copy, ${esc(span(feed.ageSeconds))} old`
        : "";
    return `<div class="banner bad"><b>quota source unreachable</b> · ${esc(feed.error)}${last}</div>`;
  }
  if (!feed.available) {
    return `<div class="banner mut">quota source: waiting for the first reading</div>`;
  }
  if (feed.stale && feed.ageSeconds !== null) {
    return `<div class="banner warn">quota copy is ${esc(span(feed.ageSeconds))} old</div>`;
  }
  return "";
}

const CSS = `:root{color-scheme:dark;--bg:#121212;--fg:#e8e8e8;--mut:#9a9a9a;--line:#2c2c2c;--card:#1a1a1a;--track:#262626;--ok:#5cc98a;--warn:#e8b04a;--bad:#ff7b7b;--acc:#7aa6ff;--cap:#3fd6e0}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.4 system-ui,-apple-system,sans-serif}
main{max-width:640px;margin:0 auto;padding:12px 12px 32px}
.num{font-variant-numeric:tabular-nums}.mut{color:var(--mut)}.warn{color:var(--warn)}.bad{color:var(--bad)}
code{font-size:.9em}
.top{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:10px}
.top h1{font-size:1.15em;margin:0}.top span{font-size:.75em;color:var(--mut)}
h2{font-size:.8em;text-transform:uppercase;letter-spacing:.06em;color:var(--mut);margin:18px 2px 8px}
.banner{border:1px solid var(--line);border-radius:10px;padding:8px 10px;margin:8px 0;font-size:.85em;background:var(--card)}
.banner.bad{border-color:var(--bad);color:var(--bad)}.banner.warn{border-color:var(--warn);color:var(--warn)}
.card,.qb.solo{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin:0 0 10px}
.ph,.qh{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.pool{font-size:1em;overflow-wrap:anywhere}
.pm{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:6px 0;font-size:.85em}
.slots{display:flex;align-items:center;gap:6px}.slots.full b{color:var(--warn)}
.dots{display:inline-flex;gap:3px}.dots i{width:10px;height:10px;border-radius:50%;border:1.5px solid var(--cap)}.dots i.on{background:var(--cap)}
.slots.full .dots i{border-color:var(--warn)}.slots.full .dots i.on{background:var(--warn)}
.tag{font-size:.7em;border:1px solid var(--mut);color:var(--mut);border-radius:6px;padding:0 5px}
.tag.warn{border-color:var(--warn);color:var(--warn)}.tag.acc{border-color:var(--acc);color:var(--acc)}
.empty{color:var(--mut);font-size:.85em;margin:4px 0}
.holders{list-style:none;margin:6px 0;padding:0}
.holders li{border-top:1px solid var(--line);padding:6px 0}
.hl{display:flex;justify-content:space-between;gap:8px;font-size:.9em}.hl b{overflow-wrap:anywhere}.hl span{white-space:nowrap;font-size:.85em}
.task{font-size:.85em}.meta{font-size:.75em;color:var(--mut);margin:2px 0;overflow-wrap:anywhere}
.why{font-size:.75em;color:var(--warn);margin:2px 0}
.sub{font-size:.7em;text-transform:uppercase;letter-spacing:.05em;color:var(--mut);margin:8px 0 2px}
.qb{margin-top:8px;padding-top:6px;border-top:1px solid var(--line)}
.qb.solo{margin-top:0}
.row{display:grid;grid-template-columns:4.2em 1fr 2.8em;grid-template-areas:"k t v" ". r r";align-items:center;column-gap:8px;font-size:.85em;margin:5px 0}
.row .k{grid-area:k;color:var(--mut);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .track{grid-area:t;position:relative;height:10px;border-radius:5px;background:var(--track);overflow:hidden}
.row .track i{position:absolute;left:0;top:0;bottom:0;border-radius:5px}
.row .track i.ok{background:var(--ok)}.row .track i.warn{background:var(--warn)}.row .track i.bad{background:var(--bad)}
.row .track i.hatch{width:100%;background:repeating-linear-gradient(135deg,var(--track) 0 3px,#3a3a3a 3px 6px)}
.row .pace{position:absolute;top:-1px;bottom:-1px;width:2px;background:var(--fg);opacity:.7}
.row .v{grid-area:v;text-align:right}
.row .rs{grid-area:r;font-size:.8em;color:var(--mut)}
.row.grey .v{grid-column:2/4;grid-row:2;text-align:left;color:var(--mut);font-size:.8em}
.row.stale .track i:not(.hatch){opacity:.45}
footer{margin-top:16px;font-size:.7em;color:var(--mut)}`;

/** Server-rendered human page: live leases per pool with quota facts beside them. */
export function renderPage(input: PageInput): string {
  const nowMs = input.nowMs ?? Date.now();
  const blocks = input.feed.snapshot?.blocks ?? [];
  const used = new Set<FeedBlock>();
  const cards = input.pools.pools.map((p) => {
    const mine = blocks.filter((b) => matches(b, p));
    for (const b of mine) used.add(b);
    return poolCard(p, input, mine, nowMs);
  });
  const held = input.status.leases.length;
  const poolsHtml =
    cards.length > 0
      ? cards.join("")
      : `<section class="card"><p class="empty">No pools in use: nothing is held right now.</p>${providerCaps(input.config)}</section>`;
  const rest = blocks.filter((b) => !used.has(b));
  const restHtml = rest
    .map((b) => {
      const rule =
        b.kind === "pool" ? input.config.providers[b.key] : undefined;
      const capNote =
        rule?.cap !== undefined ? `lease cap ${rule.cap}` : undefined;
      return feedBlock(b, nowMs, capNote, "qb solo");
    })
    .join("");
  const feed = input.feed;
  const feedAge =
    feed.available && feed.ageSeconds !== null
      ? `quota copy ${span(feed.ageSeconds)} old`
      : "";
  const gen = feed.snapshot?.generatedAt
    ? ` · feed generated ${esc(feed.snapshot.generatedAt)}`
    : "";
  const quotaSection =
    rest.length > 0
      ? `<h2>Quota buckets</h2>${restHtml}`
      : feed.configured && feed.available && blocks.length === 0
        ? `<h2>Quota buckets</h2><p class="empty">the quota source lists no buckets</p>`
        : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="${PAGE_REFRESH_SECONDS}"><title>lease-axi · pools</title><style>${CSS}</style></head>
<body><main>
<div class="top"><h1>Leases</h1><span class="num">${held} held · ${esc(new Date(nowMs).toISOString().slice(11, 19))} UTC</span></div>
${feedBanner(feed)}
<h2>Pools</h2>
${poolsHtml}
${quotaSection}
<footer>lease-axi ${esc(VERSION)} · reloads every ${PAGE_REFRESH_SECONDS}s${feedAge ? ` · ${esc(feedAge)}` : ""}${gen} · bar = % left, white tick = even-spend pace</footer>
</main></body></html>`;
}

function providerCaps(config: PoolConfig): string {
  const caps = Object.entries(config.providers)
    .filter(([, r]) => r.cap !== undefined)
    .map(([k, r]) => `${esc(k)} ${esc(r.cap)}`);
  if (caps.length === 0) return "";
  return `<p class="meta">caps by provider: ${caps.join(" · ")}</p>`;
}
