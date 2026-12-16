/**
 * Self-hosted DAP (Debug Adapter Protocol) Client Extension for Pi 1.7.0
 *
 * - Reads `~/.pi/agent/dap.json` (fallback `agent/harnesses/pi/dap.json`).
 * - Supports `dlv dap` (TCP socket) and `lldb-dap` (stdio).
 * - Registers `debug` tool for launch, attach, breakpoints, stepping, stack inspection,
 *   variable lookup, and expression evaluation.
 */

import type * as net from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ActiveDapSession, DapClientState, DapToolParams } from "./lib/dap-client-runtime";

export type * from "./lib/dap-core";

type DapRuntimeModule = typeof import("./lib/dap-client-runtime");
type PiTuiModule = typeof import("@earendil-works/pi-tui");
let cachedRuntime: DapRuntimeModule | undefined;
let runtimePromise: Promise<DapRuntimeModule> | undefined;
const loadRuntime = (): Promise<DapRuntimeModule> =>
  cachedRuntime
    ? Promise.resolve(cachedRuntime)
    : (runtimePromise ??= import("./lib/dap-client-runtime")
        .then((mod) => {
          cachedRuntime = mod;
          return mod;
        })
        .catch((err) => {
          runtimePromise = undefined;
          throw err;
        }));
const requireRuntime = (): DapRuntimeModule => {
  cachedRuntime ??= require("./lib/dap-client-runtime") as DapRuntimeModule;
  return cachedRuntime;
};
let cachedTui: PiTuiModule | undefined;
const requireTui = (): PiTuiModule => {
  cachedTui ??= require("@earendil-works/pi-tui") as PiTuiModule;
  return cachedTui;
};
const stringEnum = <const T extends readonly string[]>(values: T, opts?: Record<string, unknown>) => Type.Unsafe<T[number]>({ ...opts, type: "string", enum: [...values] });

let cachedDapSchema: ReturnType<typeof Type.Object> | undefined;
const ensureSchema = () =>
  (cachedDapSchema ??= Type.Object({
    action: stringEnum([
      "launch",
      "attach",
      "terminate",
      "sessions",
      "output",
      "set_breakpoint",
      "remove_breakpoint",
      "continue",
      "step_over",
      "step_in",
      "step_out",
      "pause",
      "stack_trace",
      "threads",
      "scopes",
      "variables",
      "evaluate",
    ]),
    sessionId: Type.Optional(Type.String()),
    adapter: Type.Optional(Type.String({ description: "Adapter (dlv, lldb-dap)" })),
    program: Type.Optional(Type.String({ description: "Binary/pkg path" })),
    pid: Type.Optional(Type.Number({ description: "PID" })),
    args: Type.Optional(Type.Array(Type.String())),
    file: Type.Optional(Type.String({ description: "File" })),
    line: Type.Optional(Type.Number({ description: "Line (1+)" })),
    condition: Type.Optional(Type.String()),
    threadId: Type.Optional(Type.Number()),
    frameId: Type.Optional(Type.Number()),
    variablesReference: Type.Optional(Type.Number()),
    expression: Type.Optional(Type.String()),
  }));

export function appendBoundedOutput(buf: string[], text: string, maxChunks = 500, maxBytes = 256 * 1024): void {
  return requireRuntime().appendBoundedOutput(buf, text, maxChunks, maxBytes);
}

export function commandExists(cmd: string): boolean {
  return requireRuntime().commandExists(cmd);
}

export async function connectDapSocket(
  netMod: typeof import("node:net"),
  host: string,
  port: number,
  timeoutMs = 10_000,
): Promise<net.Socket> {
  const { connectDapSocket: impl } = await loadRuntime();
  return impl(netMod, host, port, timeoutMs);
}

export default function (pi: ExtensionAPI) {
  const state: DapClientState = {
    config: undefined,
    sessions: new Map<string, ActiveDapSession>(),
    sessionCounter: 0,
    reaperTimer: undefined,
  };

  pi.on("session_shutdown", async () => {
    if (!runtimePromise && state.sessions.size === 0 && !state.reaperTimer) return;
    const { shutdownAllDap } = await loadRuntime();
    shutdownAllDap(state);
  });

  pi.registerTool({
    name: "debug",
    exposure: "deferred",
    label: "DAP Debug",
    description:
      "DAP (dlv, lldb-dap): launch, breakpoints, step, eval.",
    promptSnippet: "DAP debugger (dlv/lldb-dap): breakpoints, eval.",
    parameters: ensureSchema(),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { executeDapTool } = await loadRuntime();
      return executeDapTool(state, params as DapToolParams, ctx);
    },
    renderResult(result) {
      const { Text } = requireTui();
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      const preview = text.split("\n").slice(0, 12).join("\n");
      return new Text(preview, 0, 0);
    },
  });
}
