import { AxiError } from "axi-sdk-js";
import { parseDurationSeconds } from "./types.js";

export type CommonFlags = {
  server?: string;
  store?: string;
  config?: string;
  json: boolean;
};

export type GrantFlags = CommonFlags & {
  pool: string;
  cap: number;
  ttl: string;
  holder?: string;
  wait?: string;
  retryInterval?: string;
  task?: string;
  expectDuration?: string;
  expectSize?: string;
};

export type PoolsFlags = CommonFlags & {
  quotaFile?: string;
};

export type RenewFlags = CommonFlags & {
  id: string;
  ttl?: string;
  /** `heartbeat` only: time between renew attempts. */
  interval?: string;
};

export type ReleaseFlags = CommonFlags & {
  id: string;
};

export type StatusFlags = CommonFlags & {
  pool?: string;
};

export type ServeFlags = CommonFlags & {
  bind: string;
  port: number;
  quotaFile?: string;
  quotaIntervalSeconds?: number;
  quotaStaleAfterSeconds?: number;
  /** fm_quota advice URL for the human page (`--quota-feed`). */
  quotaFeed?: string;
};

export type MachinesFlags = {
  config?: string;
  beszelFile?: string;
  machines: string[];
  json: boolean;
};

export type QuotaFlags = CommonFlags & {
  pool?: string;
};

/** Consume `--name value` or `--name=value`; returns the value and new index, or undefined. */
function takeValue(
  args: string[],
  i: number,
  name: string,
): { value: string; next: number } | undefined {
  const arg = args[i];
  if (arg === name) {
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new AxiError(`Missing value for ${name}`, "VALIDATION_ERROR");
    }
    return { value, next: i + 1 };
  }
  if (arg.startsWith(`${name}=`)) {
    return { value: arg.slice(name.length + 1), next: i };
  }
  return undefined;
}

export function parseGrantFlags(args: string[]): GrantFlags {
  let pool = "";
  let cap = 1;
  let ttl = "60s";
  let holder: string | undefined;
  let wait: string | undefined;
  let retryInterval: string | undefined;
  let server: string | undefined = process.env.LEASE_AXI_SERVER;
  let store: string | undefined = process.env.LEASE_AXI_STORE;
  let json = false;
  let task: string | undefined;
  let expectDuration: string | undefined;
  let expectSize: string | undefined;
  let config: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const extra =
      takeValue(args, i, "--task") ??
      takeValue(args, i, "--expect-duration") ??
      takeValue(args, i, "--expect-size") ??
      takeValue(args, i, "--config");
    if (extra) {
      const name = arg.split("=")[0];
      if (name === "--task") task = extra.value;
      else if (name === "--expect-duration") expectDuration = extra.value;
      else if (name === "--expect-size") expectSize = extra.value;
      else config = extra.value;
      i = extra.next;
      continue;
    }
    if (arg === "--pool") {
      pool = args[++i] ?? "";
    } else if (arg.startsWith("--pool=")) {
      pool = arg.slice(7);
    } else if (arg === "--cap") {
      const val = Number(args[++i]);
      if (!Number.isInteger(val) || val < 1) {
        throw new AxiError(
          `Invalid --cap: "${args[i]}". Must be a positive integer`,
          "VALIDATION_ERROR",
        );
      }
      cap = val;
    } else if (arg.startsWith("--cap=")) {
      const val = Number(arg.slice(6));
      if (!Number.isInteger(val) || val < 1) {
        throw new AxiError(
          `Invalid --cap: "${arg.slice(6)}". Must be a positive integer`,
          "VALIDATION_ERROR",
        );
      }
      cap = val;
    } else if (arg === "--ttl") {
      ttl = args[++i] ?? "";
    } else if (arg.startsWith("--ttl=")) {
      ttl = arg.slice(6);
    } else if (arg === "--holder") {
      holder = args[++i];
    } else if (arg.startsWith("--holder=")) {
      holder = arg.slice(9);
    } else if (arg === "--wait") {
      wait = args[++i];
    } else if (arg.startsWith("--wait=")) {
      wait = arg.slice(7);
    } else if (arg === "--retry-interval") {
      retryInterval = args[++i];
    } else if (arg.startsWith("--retry-interval=")) {
      retryInterval = arg.slice(17);
    } else if (arg === "--server") {
      server = args[++i];
    } else if (arg.startsWith("--server=")) {
      server = arg.slice(9);
    } else if (arg === "--store") {
      store = args[++i];
    } else if (arg.startsWith("--store=")) {
      store = arg.slice(8);
    } else if (arg === "--json") {
      json = true;
    } else if (!arg.startsWith("-") && !pool) {
      pool = arg;
    } else {
      throw new AxiError(
        `Unknown flag or argument: ${arg}`,
        "VALIDATION_ERROR",
        ["Run `lease-axi grant --help` for usage details"],
      );
    }
  }

  if (!pool.trim()) {
    throw new AxiError(
      "Missing required flag --pool <name>",
      "VALIDATION_ERROR",
      ["Specify a pool name, e.g. `lease-axi grant --pool agy/default/gemini`"],
    );
  }

  return {
    pool: pool.trim(),
    cap,
    ttl,
    holder,
    wait,
    retryInterval,
    task,
    expectDuration,
    expectSize,
    config,
    server,
    store,
    json,
  };
}

export type HolderVerb = "renew" | "heartbeat" | "show";

export function parseRenewFlags(
  args: string[],
  verb: HolderVerb = "renew",
): RenewFlags {
  let id = "";
  let ttl: string | undefined;
  let interval: string | undefined;
  let server: string | undefined = process.env.LEASE_AXI_SERVER;
  let store: string | undefined = process.env.LEASE_AXI_STORE;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--id") {
      id = args[++i] ?? "";
    } else if (arg.startsWith("--id=")) {
      id = arg.slice(5);
    } else if (arg === "--ttl" && verb !== "show") {
      ttl = args[++i];
    } else if (arg.startsWith("--ttl=") && verb !== "show") {
      ttl = arg.slice(6);
    } else if (arg === "--interval" && verb === "heartbeat") {
      interval = args[++i];
    } else if (arg.startsWith("--interval=") && verb === "heartbeat") {
      interval = arg.slice(11);
    } else if (arg === "--server") {
      server = args[++i];
    } else if (arg.startsWith("--server=")) {
      server = arg.slice(9);
    } else if (arg === "--store") {
      store = args[++i];
    } else if (arg.startsWith("--store=")) {
      store = arg.slice(8);
    } else if (arg === "--json") {
      json = true;
    } else if (!arg.startsWith("-") && !id) {
      id = arg;
    } else {
      throw new AxiError(
        `Unknown flag or argument: ${arg}`,
        "VALIDATION_ERROR",
        [`Run \`lease-axi ${verb} --help\` for usage details`],
      );
    }
  }

  if (!id.trim()) {
    throw new AxiError("Missing required lease id", "VALIDATION_ERROR", [
      `Specify a lease id, e.g. \`lease-axi ${verb} <id>\` or \`lease-axi ${verb} --id <id>\``,
    ]);
  }

  return {
    id: id.trim(),
    ttl,
    ...(interval !== undefined ? { interval } : {}),
    server,
    store,
    json,
  };
}

export function parseReleaseFlags(args: string[]): ReleaseFlags {
  let id = "";
  let server: string | undefined = process.env.LEASE_AXI_SERVER;
  let store: string | undefined = process.env.LEASE_AXI_STORE;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--id") {
      id = args[++i] ?? "";
    } else if (arg.startsWith("--id=")) {
      id = arg.slice(5);
    } else if (arg === "--server") {
      server = args[++i];
    } else if (arg.startsWith("--server=")) {
      server = arg.slice(9);
    } else if (arg === "--store") {
      store = args[++i];
    } else if (arg.startsWith("--store=")) {
      store = arg.slice(8);
    } else if (arg === "--json") {
      json = true;
    } else if (!arg.startsWith("-") && !id) {
      id = arg;
    } else {
      throw new AxiError(
        `Unknown flag or argument: ${arg}`,
        "VALIDATION_ERROR",
        ["Run `lease-axi release --help` for usage details"],
      );
    }
  }

  if (!id.trim()) {
    throw new AxiError("Missing required lease id", "VALIDATION_ERROR", [
      "Specify a lease id, e.g. `lease-axi release <id>` or `lease-axi release --id <id>`",
    ]);
  }

  return {
    id: id.trim(),
    server,
    store,
    json,
  };
}

export function parseStatusFlags(args: string[]): StatusFlags {
  let pool: string | undefined;
  let server: string | undefined = process.env.LEASE_AXI_SERVER;
  let store: string | undefined = process.env.LEASE_AXI_STORE;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--pool") {
      pool = args[++i];
    } else if (arg.startsWith("--pool=")) {
      pool = arg.slice(7);
    } else if (arg === "--server") {
      server = args[++i];
    } else if (arg.startsWith("--server=")) {
      server = arg.slice(9);
    } else if (arg === "--store") {
      store = args[++i];
    } else if (arg.startsWith("--store=")) {
      store = arg.slice(8);
    } else if (arg === "--json") {
      json = true;
    } else if (!arg.startsWith("-") && !pool) {
      pool = arg;
    } else {
      throw new AxiError(
        `Unknown flag or argument: ${arg}`,
        "VALIDATION_ERROR",
        ["Run `lease-axi status --help` for usage details"],
      );
    }
  }

  return {
    pool: pool?.trim(),
    server,
    store,
    json,
  };
}

function durationFlag(name: string, value: string): number {
  try {
    return parseDurationSeconds(value);
  } catch {
    throw new AxiError(
      `Invalid ${name}: "${value}". Use a duration like 30s, 5m or 1h`,
      "VALIDATION_ERROR",
    );
  }
}

export function parseQuotaFlags(args: string[]): QuotaFlags {
  let server: string | undefined = process.env.LEASE_AXI_SERVER;
  let pool: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const hit = takeValue(args, i, "--server") ?? takeValue(args, i, "--pool");
    if (hit) {
      if (arg.split("=")[0] === "--server") server = hit.value;
      else pool = hit.value;
      i = hit.next;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new AxiError(
        `Unknown flag or argument: ${arg}`,
        "VALIDATION_ERROR",
        ["Run `lease-axi quota --help` for usage details"],
      );
    }
  }
  return { server, pool, json };
}

/** `--quota-feed` must be an http(s) URL. */
function feedUrlFlag(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AxiError(
      `Invalid --quota-feed: "${value}". Must be an http(s) URL`,
      "VALIDATION_ERROR",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AxiError(
      `Invalid --quota-feed: "${value}". Must be an http(s) URL`,
      "VALIDATION_ERROR",
    );
  }
  return value;
}

export function parseServeFlags(args: string[]): ServeFlags {
  let bind = process.env.LEASE_AXI_BIND ?? "127.0.0.1";
  let port = process.env.LEASE_AXI_PORT
    ? Number(process.env.LEASE_AXI_PORT)
    : 7117;
  let store: string | undefined = process.env.LEASE_AXI_STORE;
  let config: string | undefined;
  let quotaFile: string | undefined;
  let quotaIntervalSeconds: number | undefined = process.env
    .LEASE_AXI_QUOTA_INTERVAL
    ? durationFlag(
        "LEASE_AXI_QUOTA_INTERVAL",
        process.env.LEASE_AXI_QUOTA_INTERVAL,
      )
    : undefined;
  let quotaStaleAfterSeconds: number | undefined;
  let quotaFeed: string | undefined;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const hit =
      takeValue(args, i, "--quota-feed") ??
      takeValue(args, i, "--config") ??
      takeValue(args, i, "--quota-file") ??
      takeValue(args, i, "--quota-interval") ??
      takeValue(args, i, "--quota-stale-after");
    if (hit) {
      const name = arg.split("=")[0];
      if (name === "--quota-feed") quotaFeed = feedUrlFlag(hit.value);
      else if (name === "--config") config = hit.value;
      else if (name === "--quota-file") quotaFile = hit.value;
      else if (name === "--quota-interval")
        quotaIntervalSeconds = durationFlag(name, hit.value);
      else quotaStaleAfterSeconds = durationFlag(name, hit.value);
      i = hit.next;
      continue;
    }
    if (arg === "--bind") {
      bind = args[++i] ?? bind;
    } else if (arg.startsWith("--bind=")) {
      bind = arg.slice(7);
    } else if (arg === "--port") {
      const p = Number(args[++i]);
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        throw new AxiError(
          `Invalid --port: "${args[i]}". Must be an integer 1-65535`,
          "VALIDATION_ERROR",
        );
      }
      port = p;
    } else if (arg.startsWith("--port=")) {
      const p = Number(arg.slice(7));
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        throw new AxiError(
          `Invalid --port: "${arg.slice(7)}". Must be an integer 1-65535`,
          "VALIDATION_ERROR",
        );
      }
      port = p;
    } else if (arg === "--store") {
      store = args[++i];
    } else if (arg.startsWith("--store=")) {
      store = arg.slice(8);
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new AxiError(
        `Unknown flag or argument: ${arg}`,
        "VALIDATION_ERROR",
        ["Run `lease-axi serve --help` for usage details"],
      );
    }
  }

  return {
    bind,
    port,
    store,
    config,
    quotaFile,
    quotaIntervalSeconds,
    quotaStaleAfterSeconds,
    ...(quotaFeed !== undefined ? { quotaFeed } : {}),
    json,
  };
}

export function parsePoolsFlags(args: string[]): PoolsFlags {
  let server: string | undefined = process.env.LEASE_AXI_SERVER;
  let store: string | undefined = process.env.LEASE_AXI_STORE;
  let config: string | undefined;
  let quotaFile: string | undefined;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const hit =
      takeValue(args, i, "--server") ??
      takeValue(args, i, "--store") ??
      takeValue(args, i, "--config") ??
      takeValue(args, i, "--quota-file");
    if (hit) {
      const name = arg.split("=")[0];
      if (name === "--server") server = hit.value;
      else if (name === "--store") store = hit.value;
      else if (name === "--config") config = hit.value;
      else quotaFile = hit.value;
      i = hit.next;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new AxiError(
        `Unknown flag or argument: ${arg}`,
        "VALIDATION_ERROR",
        ["Run `lease-axi pools --help` for usage details"],
      );
    }
  }

  return { server, store, config, quotaFile, json };
}

export function parseMachinesFlags(args: string[]): MachinesFlags {
  let config: string | undefined;
  let beszelFile: string | undefined;
  const machines: string[] = [];
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const hit =
      takeValue(args, i, "--config") ??
      takeValue(args, i, "--beszel-file") ??
      takeValue(args, i, "--machine");
    if (hit) {
      const name = arg.split("=")[0];
      if (name === "--config") config = hit.value;
      else if (name === "--beszel-file") beszelFile = hit.value;
      else machines.push(...hit.value.split(",").filter(Boolean));
      i = hit.next;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new AxiError(
        `Unknown flag or argument: ${arg}`,
        "VALIDATION_ERROR",
        ["Run `lease-axi machines --help` for usage details"],
      );
    }
  }
  return { config, beszelFile, machines, json };
}
