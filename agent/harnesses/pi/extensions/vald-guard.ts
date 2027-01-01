/**
 * Vald Law Enforcement Guard Extension for Pi Coding Agent
 *
 * Enforces the 5 Vald Laws deterministically before any tool execution:
 * 1. Never edit generated *.pb.go / *_vtproto.pb.go directly — edit .proto and run make proto/all.
 * 2. Never run go build / cargo build / kubectl apply / helm install directly in vdaas/vald — use make targets.
 * 3. Never introduce a bare panic() in a production code path.
 * 4. Never call log.Fatal() outside main().
 * 5. Never silently discard an error (_ = err) — handle or propagate it.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AstEditTargets, EditPayload, ValdLawCheckResult } from "./lib/vald-guard-runtime";

export type { AstEditTargets, ValdLawCheckResult };

type ValdGuardRuntime = typeof import("./lib/vald-guard-runtime");
let cachedRuntime: ValdGuardRuntime | undefined;
let runtimePromise: Promise<ValdGuardRuntime> | undefined;
const loadRuntime = (): Promise<ValdGuardRuntime> =>
  cachedRuntime
    ? Promise.resolve(cachedRuntime)
    : (runtimePromise ??= import("./lib/vald-guard-runtime")
        .then((mod) => {
          cachedRuntime = mod;
          return mod;
        })
        .catch((err) => {
          runtimePromise = undefined;
          throw err;
        }));
const requireRuntime = (): ValdGuardRuntime => {
  cachedRuntime ??= require("./lib/vald-guard-runtime") as ValdGuardRuntime;
  return cachedRuntime;
};

/**
 * ファイルを書き換える Pi ツール名の集合。ゲートはこの集合で判定する(edit/write だけだと
 * ast_edit 経由で Vald Law 1/3/4/5 を素通りできる)。sol-pi-core.ts の EDIT_TOOLS と同じ3種。
 */
export const WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "ast_edit"]);

export function isValdRepo(cwd: string): boolean {
  const norm = cwd.replace(/\\/g, "/").toLowerCase();
  // Match `vdaas/vald` (canonical) or `vald` as a full path COMPONENT, not a bare
  // substring — otherwise unrelated dirs like `/home/x/valdemort` false-positive
  // as the Vald repo and wrongly trip the (repo-scoped) Vald Laws.
  return norm.includes("vdaas/vald") || /(^|\/)vald(\/|$)/.test(norm);
}

export function parseEditPayload(inp: Record<string, any> | undefined): EditPayload {
  return requireRuntime().parseEditPayload(inp);
}

export function resolveAstEditTargets(input: Record<string, any> | undefined, cwd: string): AstEditTargets {
  return requireRuntime().resolveAstEditTargets(input, cwd);
}

export function collectEditTexts(input: Record<string, any>): string[] {
  return requireRuntime().collectEditTexts(input);
}

export function checkValdLaws(
  toolName: string,
  input: Record<string, any>,
  cwd: string
): ValdLawCheckResult {
  return requireRuntime().checkValdLaws(toolName, input, cwd);
}

export default function (pi: ExtensionAPI) {
  let lastCwd: string | undefined;
  let lastIsVald = false;

  pi.on("tool_call", async (event, ctx) => {
    const cwd = ctx?.cwd;
    if (!cwd) return;
    if (cwd !== lastCwd) {
      lastCwd = cwd;
      lastIsVald = isValdRepo(cwd);
    }
    if (!lastIsVald) return;
    if (event.toolName !== "bash" && !WRITE_TOOLS.has(event.toolName)) return;
    const rt = await loadRuntime();
    const check = rt.checkValdLaws(event.toolName, event.input || {}, cwd);
    if (check.allowed && check.advisory) {
      ctx.ui.notify(`⚠️ ${check.advisory}`, "warning");
    }
    if (!check.allowed) {
      const msg = `🛡️ [VALD LAW ${check.lawNumber} BLOCKED]\n${check.violation}\n👉 ${check.suggestion}`;
      ctx.ui.notify(msg, "error");
      throw new Error(msg);
    }
  });
}
