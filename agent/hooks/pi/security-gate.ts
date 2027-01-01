/**
 * Security Gate Extension for Pi
 *
 * Enforces safety boundaries across shell command execution and file writes,
 * protecting credentials, sensitive files, destructive disk ops, production namespaces,
 * and repository-specific invariants (Vald Law).
 *
 * Heavy logic lives in `./lib/security-gate-runtime` and is loaded lazily on demand.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  AstEditTargets,
  DecideResult,
  EditPayload,
  McpToolSchemaLike,
  SecurityGateState,
} from "./lib/security-gate-runtime";

export type { AstEditTargets, DecideResult, EditPayload, McpToolSchemaLike };

const GATE_MODULE_URL = import.meta.url;

type RuntimeModule = typeof import("./lib/security-gate-runtime");
let cachedRuntime: RuntimeModule | undefined;
const requireRuntime = (): RuntimeModule => {
  cachedRuntime ??= require("./lib/security-gate-runtime") as RuntimeModule;
  return cachedRuntime;
};

let runtimePromise: Promise<RuntimeModule> | undefined;
const loadRuntime = (): Promise<RuntimeModule> =>
  cachedRuntime
    ? Promise.resolve(cachedRuntime)
    : (runtimePromise ??= import("./lib/security-gate-runtime")
        .then((mod) => {
          cachedRuntime = mod;
          return mod;
        })
        .catch((err) => {
          runtimePromise = undefined;
          throw err;
        }));

export const WRITE_TOOLS: ReadonlySet<string> = new Set(["write", "edit", "ast_edit"]);

const EXTERNAL_TAINT_TOOLS: ReadonlySet<string> = new Set([
  "read_mcp_resource",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "web_search",
  "web_fetch",
  "fetch",
]);

export function isExternalUntrustedTool(toolName: string): boolean {
  return toolName.startsWith("mcp__") || EXTERNAL_TAINT_TOOLS.has(toolName);
}

export function parseEditPayload(inp: Record<string, any> | undefined): EditPayload {
  return requireRuntime().parseEditPayload(inp);
}

export function normalizeToolPath(raw: string, home: string): string {
  return requireRuntime().normalizeToolPath(raw, home);
}

export function resolveAstEditTargets(input: Record<string, any> | undefined, cwd: string): AstEditTargets {
  return requireRuntime().resolveAstEditTargets(input, cwd);
}

export async function handleShellCommandResult(
  result: DecideResult,
  command: string,
  confirmFn: (title: string, message: string) => Promise<boolean>,
  hasUI: boolean,
): Promise<{ block: true; reason: string } | undefined> {
  return requireRuntime().handleShellCommandResult(result, command, confirmFn, hasUI);
}

export function canonicalizeForHash(value: unknown): string {
  return requireRuntime().canonicalizeForHash(value);
}

export function computeToolSchemaHash(tool: McpToolSchemaLike): string {
  return requireRuntime().computeToolSchemaHash(tool);
}

export function defaultMcpPinsPath(): string | undefined {
  return requireRuntime().defaultMcpPinsPath();
}

export class McpSchemaPinStore {
  private readonly inner: InstanceType<RuntimeModule["McpSchemaPinStore"]>;

  constructor(pinFilePath?: string) {
    const { McpSchemaPinStore: Impl } = requireRuntime();
    this.inner = new Impl(pinFilePath);
  }

  get lastLoadRecovered(): boolean {
    return this.inner.lastLoadRecovered;
  }

  get size(): number {
    return this.inner.size;
  }

  reload(): void {
    this.inner.reload();
  }

  clear(removePersisted = false): void {
    this.inner.clear(removePersisted);
  }

  observeTools(tools: readonly McpToolSchemaLike[]): { changedTools: string[] } {
    return this.inner.observeTools(tools);
  }
}

export function isOutboundNetworkCommand(command: string): boolean {
  return requireRuntime().isOutboundNetworkCommand(command);
}

export function inspectExternalToolResult(
  toolName: string,
  content: unknown,
  structuredContent?: unknown,
): {
  modified: boolean;
  tainted: boolean;
  strippedBidi: boolean;
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
} {
  return requireRuntime().inspectExternalToolResult(toolName, content, structuredContent);
}

function hasMcpTools(pi: ExtensionAPI): boolean {
  const tools = typeof (pi as { getAllTools?: unknown }).getAllTools === "function" ? pi.getAllTools() : undefined;
  return Array.isArray(tools) && tools.some((t) => typeof t?.name === "string" && t.name.startsWith("mcp__"));
}

export default function (pi: ExtensionAPI) {
  const state: SecurityGateState = {
    mcpPins: undefined,
    sessionTaintSources: new Set<string>(),
  };

  // Register session_start and tool_result BEFORE tool_call so single-slot mock
  // harnesses (which capture the last handler) still invoke tool_call.
  pi.on("session_start", async () => {
    if (!state.mcpPins && !hasMcpTools(pi)) {
      state.sessionTaintSources.clear();
      return;
    }
    const rt = await loadRuntime();
    rt.handleSessionStart(pi, state);
  });

  pi.on("tool_result", async (event) => {
    if (!event || typeof event.toolName !== "string") return;
    if (!isExternalUntrustedTool(event.toolName)) return;
    const rt = await loadRuntime();
    const res = rt.handleToolResult(event, state);
    if (!res) return;
    return {
      content: res.content as unknown as typeof event.content,
      ...(res.structuredContent !== undefined
        ? { structuredContent: res.structuredContent as typeof event.structuredContent }
        : {}),
    };
  });

  pi.on("tool_call", async (event, ctx) => {
    const isMcp = event.toolName.startsWith("mcp__") || event.toolName === "codemode";
    if (!isMcp && event.toolName !== "bash" && !WRITE_TOOLS.has(event.toolName)) {
      return;
    }
    const rt = await loadRuntime();
    return rt.handleToolCall(pi, event, ctx, state, GATE_MODULE_URL);
  });
}
