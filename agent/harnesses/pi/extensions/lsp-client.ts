/**
 * Self-hosted LSP Client Extension for Pi 1.7.0
 *
 * - Reads `~/.pi/agent/lsp.json` (fallback `agent/harnesses/pi/lsp.json`).
 * - Registers `lsp` tool (diagnostics, definition, type_definition, implementation,
 *   references, hover, symbols, workspace_symbols, rename, code_actions, format,
 *   status, reload).
 * - Automatically attaches ERROR diagnostics after `edit`/`write` unless
 *   `PI_LSP_DIAGNOSTICS_ON_EDIT=0`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ActiveLspClient, DiagWaiter, LspClientState } from "./lib/lsp-client-runtime";
import type { LspDiagnostic } from "./lib/lsp-core";

export type * from "./lib/lsp-core";
export type { ActiveLspClient, DiagWaiter, LspClientState } from "./lib/lsp-client-runtime";

type LspRuntimeModule = typeof import("./lib/lsp-client-runtime");
type PiTuiModule = typeof import("@earendil-works/pi-tui");
let cachedRuntime: LspRuntimeModule | undefined;
let runtimePromise: Promise<LspRuntimeModule> | undefined;
const loadRuntime = (): Promise<LspRuntimeModule> =>
  cachedRuntime
    ? Promise.resolve(cachedRuntime)
    : (runtimePromise ??= import("./lib/lsp-client-runtime")
        .then((mod) => {
          cachedRuntime = mod;
          return mod;
        })
        .catch((err) => {
          runtimePromise = undefined;
          throw err;
        }));
const requireRuntime = (): LspRuntimeModule => {
  cachedRuntime ??= require("./lib/lsp-client-runtime") as LspRuntimeModule;
  return cachedRuntime;
};
let cachedTui: PiTuiModule | undefined;
const requireTui = (): PiTuiModule => {
  cachedTui ??= require("@earendil-works/pi-tui") as PiTuiModule;
  return cachedTui;
};
const stringEnum = <const T extends readonly string[]>(values: T, opts?: Record<string, unknown>) => Type.Unsafe<T[number]>({ ...opts, type: "string", enum: [...values] });

const NON_CODE_EXTS: ReadonlySet<string> = new Set([
  ".md",
  ".txt",
  ".log",
  ".lock",
  ".csv",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".woff",
  ".woff2",
]);

function hasNonCodeExtension(rawPath: string): boolean {
  const slash = Math.max(rawPath.lastIndexOf("/"), rawPath.lastIndexOf("\\"));
  const dot = rawPath.lastIndexOf(".");
  if (dot <= slash + 1) return false;
  return NON_CODE_EXTS.has(rawPath.slice(dot).toLowerCase());
}

export function teardownLspClient(client: ActiveLspClient, reason?: Error): void {
  return requireRuntime().teardownLspClient(client, reason);
}

export function commandExists(cmd: string): boolean {
  return requireRuntime().commandExists(cmd);
}

export function isLspClientWritable(client: Pick<ActiveLspClient, "proc">): boolean {
  return requireRuntime().isLspClientWritable(client);
}

/** Reject non-regular or symlink targets for in-place formatting. Does not confine to the workspace root. */
export function assertFormatTarget(absPath: string): number {
  return requireRuntime().assertFormatTarget(absPath);
}

/** Validate every server-supplied rename target stays inside the workspace root before anything is written. Returns file modes keyed by path (existing files only). */
export function validateWorkspaceWriteTargets(rootDir: string, targets: string[]): Map<string, number> {
  return requireRuntime().validateWorkspaceWriteTargets(rootDir, targets);
}

export default function (pi: ExtensionAPI) {
  const state: LspClientState = {
    config: undefined,
    clients: new Map<string, ActiveLspClient>(),
    lastDiagnosticsByFile: new Map<string, LspDiagnostic[]>(),
    unresolvedErrorsByFile: new Map<string, number>(),
    reaperTimer: undefined,
  };

  pi.on("session_start", async () => {
    state.lastDiagnosticsByFile.clear();
    state.unresolvedErrorsByFile.clear();
  });

  pi.on("session_shutdown", async () => {
    if (!runtimePromise && state.clients.size === 0 && !state.reaperTimer) {
      state.lastDiagnosticsByFile.clear();
      state.unresolvedErrorsByFile.clear();
      return;
    }
    const { shutdownAll } = await loadRuntime();
    shutdownAll(state);
  });

  pi.on("tool_call", async (event) => {
    if (process.env.PI_LSP_COMMIT_GUARD === "0") return;
    if (state.unresolvedErrorsByFile.size === 0) return;
    if (!event || event.toolName !== "bash") return;
    const cmd = (event.input as { command?: unknown } | undefined)?.command;
    if (typeof cmd !== "string") return;
    const { handleLspToolCall } = await loadRuntime();
    return handleLspToolCall(state, cmd);
  });

  pi.on("tool_result", async (event, ctx) => {
    if (process.env.PI_LSP_DIAGNOSTICS_ON_EDIT === "0") return;
    if ((event.toolName !== "edit" && event.toolName !== "write") || event.isError) return;
    // Fast path: skip fs/config lookup until an LSP client is warmed or auto-start is explicitly opted in.
    if (state.clients.size === 0 && process.env.PI_LSP_DIAGNOSTICS_ON_EDIT !== "1") return;
    const rawPath = (event.input as { path?: unknown } | undefined)?.path;
    if (typeof rawPath !== "string" || !rawPath) return;
    if (state.clients.size === 0 && hasNonCodeExtension(rawPath)) return;
    const { handleLspToolResult } = await loadRuntime();
    return handleLspToolResult(state, event, ctx, rawPath);
  });

  pi.registerTool({
    name: "lsp",
    exposure: "deferred",
    label: "LSP",
    description:
      "LSP: diagnostics, nav, symbols, rename, actions, format.",
    parameters: Type.Object({
      action: stringEnum([
        "diagnostics",
        "definition",
        "type_definition",
        "implementation",
        "references",
        "hover",
        "symbols",
        "workspace_symbols",
        "rename",
        "code_actions",
        "format",
        "status",
        "reload",
      ]),
      file: Type.Optional(Type.String({ description: "File" })),
      line: Type.Optional(Type.Integer({ description: "Line (1+)" })),
      character: Type.Optional(Type.Integer({ description: "Col (1+)" })),
      query: Type.Optional(Type.String({ description: "Symbol or rename target" })),
      apply: Type.Optional(Type.Boolean({ description: "Apply (false=preview)" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { executeLspTool } = await loadRuntime();
      return executeLspTool(state, params, ctx);
    },
    renderCall(args, theme) {
      const { Text } = requireTui();
      return new Text(theme.fg("toolTitle", theme.bold("lsp ")) + theme.fg("accent", args.action) + (args.file ? theme.fg("dim", ` ${args.file}`) : ""), 0, 0);
    },
    renderResult(result, { expanded }, theme) {
      const { Container, Text } = requireTui();
      const container = new Container();
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      const preview = expanded ? text : text.split("\n").slice(0, 10).join("\n");
      container.addChild(new Text(result.isError ? theme.fg("error", preview) : theme.fg("toolOutput", preview), 0, 0));
      return container;
    },
  });
}
