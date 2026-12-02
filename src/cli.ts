import { encode } from "@toon-format/toon";
import { AxiError, runAxiCli } from "axi-sdk-js";
import {
  DeferralError,
  grantCommand,
  heartbeatCommand,
  HeartbeatEndedError,
  machinesCommand,
  type LeaseContext,
  poolsCommand,
  quotaCommand,
  releaseCommand,
  renewCommand,
  serveCommand,
  showCommand,
  statusCommand,
} from "./commands.js";
import { LEASE_GONE_EXIT_CODE, leaseExitCode } from "./errors.js";
import { renderGrant } from "./render.js";
import { DEFERRAL_EXIT_CODE } from "./types.js";
import { VERSION } from "./version.js";

function renderError(
  message: string,
  code: string,
  suggestions: string[] = [],
): string {
  const record: Record<string, unknown> = {
    error: {
      code,
      message,
    },
  };
  if (suggestions.length > 0) {
    record.suggestions = suggestions;
  }
  return encode(record);
}

export const DESCRIPTION =
  "Agent ergonomic pool lease CLI: grant, renew and release concurrency slots with heartbeat expiry";

export const TOP_HELP = `usage: lease-axi <command> [flags]
commands[10]:
  grant, renew, show, heartbeat, release, status (list), pools, quota, machines, serve
output:
  Default TOON reports compact agent-ergonomic state. Pass --json for structured JSON output.
  When a pool is at capacity, grant defers the caller and exits with status 75 (EX_TEMPFAIL).
verbs:
  grant: Acquire a slot in a pool with a cap and TTL, print the lease or defer with exit 75
  renew: Heartbeat extends lease TTL (exit 3 lease gone, 75 retry: store busy or authority unreachable)
  show: Holder view of one lease: live with remaining TTL, or exit 3 if gone
  heartbeat: Keep a lease alive in a loop; retries transient errors, exits 3 only when the lease is gone or lapsed
  release: Free an acquired lease slot immediately
  status: Inspect active pools, holder leases, and remaining TTLs (alias: list)
  pools: Join quota-axi state with pool config and leases; flag idle pools (unstarted or near reset, no lease)
  quota: Read the server's cached quota snapshot with its age (stale flagged); never probes providers
  machines: Rank machines by beszel load against per-machine limits; refuse over-limit machines (exit 75 when none eligible)
  serve: Run lightweight HTTP authority server for tailnet / cross-machine lease coordination; GET / is a live lease page
flags[20]:
  --pool <name>, --cap <n>, --ttl <duration>, --interval <duration>, --holder <id>, --wait <duration>, --retry-interval <duration>, --task <text>, --expect-duration <duration>, --expect-size <text>, --config <path>, --quota-file <path>, --quota-interval <duration>, --quota-stale-after <duration>, --quota-feed <url>, --machine <names>, --beszel-file <path>, --server <url>, --store <path>, --json
examples:
  lease-axi grant --pool agy/default/gemini --cap 1 --ttl 60s
  lease-axi grant --pool agy/default/gemini --cap 1 --wait 30s
  lease-axi renew lease_01h7abc123 --ttl 60s
  lease-axi heartbeat lease_01h7abc123 --ttl 60s --interval 20s
  lease-axi show lease_01h7abc123
  lease-axi release lease_01h7abc123
  lease-axi grant --pool agy/default/argon --holder worker-1 --task "refactor parser" --expect-duration 20m --expect-size medium
  lease-axi pools
  lease-axi machines
  lease-axi machines --machine mini0,mini1 --json
  lease-axi quota --server http://authority:7117
  lease-axi status
  lease-axi status --pool agy/default/gemini
  lease-axi serve --bind 0.0.0.0 --port 7117
  lease-axi status --server http://authority:7117
`;

export function normalizeArgv(raw: string[]): string[] {
  if (raw[0] === "--") raw = raw.slice(1);
  if (raw.length === 0) return ["status"];
  if (raw[0] === "--help" || raw[0] === "-h") return ["--help"];
  if (raw[0] === "--version" || raw[0] === "-v") return ["--version"];
  if (raw[0] === "list") return ["status", ...raw.slice(1)];
  return raw;
}

export type MainOptions = {
  argv?: string[];
  stdout?: { write: (chunk: string) => unknown };
  binPath?: string;
};

export async function main(options: MainOptions = {}): Promise<void> {
  const binPath = options.binPath ?? process.argv[1] ?? "lease-axi";
  const argv = normalizeArgv(options.argv ?? process.argv.slice(2));

  await runAxiCli<LeaseContext>({
    argv,
    description: DESCRIPTION,
    version: VERSION,
    topLevelHelp: TOP_HELP,
    ...(options.stdout ? { stdout: options.stdout } : {}),
    commands: {
      grant: grantCommand,
      renew: renewCommand,
      show: showCommand,
      heartbeat: heartbeatCommand,
      release: releaseCommand,
      status: statusCommand,
      pools: poolsCommand,
      quota: quotaCommand,
      machines: machinesCommand,
      list: statusCommand,
      serve: serveCommand,
    },
    home: statusCommand,
    resolveContext: () => ({ binPath }),
    getCommandHelp: (_command) => TOP_HELP,
    formatError: (error: unknown) => {
      if (error instanceof DeferralError) {
        return {
          output: `${renderGrant(error.result, error.json)}\n`,
          exitCode: DEFERRAL_EXIT_CODE,
        };
      }
      if (error instanceof HeartbeatEndedError) {
        return { output: `${error.output}\n`, exitCode: LEASE_GONE_EXIT_CODE };
      }
      if (error instanceof AxiError) {
        return {
          output: `${renderError(error.message, error.code, error.suggestions)}\n`,
          exitCode: leaseExitCode(error),
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        output: `${renderError(message, "UNKNOWN")}\n`,
        exitCode: 1,
      };
    },
  });
}
