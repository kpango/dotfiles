// RTK Optimizer Extension for Pi (thin entrypoint; runtime in ./lib/rtk-optimizer-runtime)
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RtkRewriteRecord, RtkRuntimeState } from "./lib/rtk-optimizer-runtime";

export type { RtkRewriteRecord } from "./lib/rtk-optimizer-runtime";
export const RERUN_COOLDOWN_MS = 120_000;

type Runtime = typeof import("./lib/rtk-optimizer-runtime");
let cachedRuntime: Runtime | undefined;
let runtimePromise: Promise<Runtime> | undefined;

const loadRuntime = (): Promise<Runtime> =>
  cachedRuntime
    ? Promise.resolve(cachedRuntime)
    : (runtimePromise ??= import("./lib/rtk-optimizer-runtime")
        .then((mod) => (cachedRuntime = mod))
        .catch((err) => { runtimePromise = undefined; throw err; }));

const requireRuntime = (): Runtime => (cachedRuntime ??= require("./lib/rtk-optimizer-runtime") as Runtime);

export const rtkCommandFamily = (cmd: string): string => requireRuntime().rtkCommandFamily(cmd);
export const detectRtkRerun = (recent: readonly RtkRewriteRecord[], nextCommand: string, now = Date.now(), fam?: string): RtkRewriteRecord | null =>
  requireRuntime().detectRtkRerun(recent, nextCommand, now, fam);
export const appendRtkRerunTelemetry = (rec: { ts: string; family: string; previousRewritten: string; rerunCommand: string }): void =>
  requireRuntime().appendRtkRerunTelemetry(rec);

const WL_BUCKETS = new Map<number, string[]>();
for (const p of (
  "go test,cargo test,cargo check,cargo clippy,cargo build,pytest,npm test,pnpm test," +
  "bun test,make,git status,git log,git diff,docker ps,docker logs,kubectl get,kubectl logs,gh pr checks"
).split(",")) {
  const c = p.charCodeAt(0);
  (WL_BUCKETS.get(c) ?? WL_BUCKETS.set(c, []).get(c)!).push(p);
}

// Parity with agent/hooks/claude/rtk-rewrite.sh: raw prefix match, case-sensitive, 64KiB cap.
export function isWhitelistedForRtk(cmd: string): boolean {
  if (typeof cmd !== "string" || cmd.length === 0 || cmd.length > 65536) return false;
  const b = WL_BUCKETS.get(cmd.charCodeAt(0));
  if (!b || cmd.includes("\0")) return false;
  for (let i = 0; i < b.length; i++) if (cmd.startsWith(b[i])) return true;
  return false;
}

export default function (pi: ExtensionAPI) {
  let state: RtkRuntimeState | undefined;
  let hasRtkHistory = false;

  // Register session_start & tool_result BEFORE tool_call for single-slot mock harnesses.
  pi.on("session_start", async () => {
    hasRtkHistory = false;
    if (state) { state.recent.length = 0; state.bypass.clear(); }
  });

  pi.on("tool_result", async (ev: any) => {
    if (!ev || ev.toolName !== "bash") return;
    const rc = ev.details?.exitCode ?? ev.result?.exitCode;
    if (!ev.isError && !(typeof rc === "number" && rc !== 0)) return;
    const cmd = typeof ev.input?.command === "string" ? ev.input.command : "";
    if (!cmd || !/\brtk\b/.test(cmd)) return;
    const rt = await loadRuntime();
    if (rt.handleRtkToolResult((state ??= rt.createRtkRuntimeState()), cmd)) hasRtkHistory = true;
  });

  pi.on("tool_call", async (ev, _ctx) => {
    if (process.env.RTK_DISABLED === "1" || !ev || ev.toolName !== "bash" || typeof ev.input?.command !== "string") return;
    const cmd = ev.input.command;
    if (!cmd) return;
    const wl = isWhitelistedForRtk(cmd);
    if (!hasRtkHistory && !wl) return;
    const rt = await loadRuntime();
    await rt.handleRtkToolCall((state ??= rt.createRtkRuntimeState()), ev as { input: { command: string } }, cmd, wl);
    hasRtkHistory = state.recent.length > 0 || state.bypass.size > 0;
  });
}
