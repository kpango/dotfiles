/**
 * Tooling Hub for Pi Coding Agent
 *
 * Consolidates 9 zero-event CLI bridge, developer ergonomics, editor, AST search,
 * sandbox, questionnaire, and web access extensions into a single module.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type {
  AstGrepMatch,
  HermesProfile,
  SandboxBackend,
  SandboxRunParams,
  SearchResult,
} from "./lib/tooling-hub-exec";

export type { AstGrepMatch, HermesProfile, SandboxBackend, SandboxRunParams, SearchResult };

type ExecMod = typeof import("./lib/tooling-hub-exec");
type TuiMod = typeof import("@earendil-works/pi-tui");
let cachedExec: ExecMod | undefined;
let execPromise: Promise<ExecMod> | undefined;
const loadExec = (): Promise<ExecMod> =>
  cachedExec
    ? Promise.resolve(cachedExec)
    : (execPromise ??= import("./lib/tooling-hub-exec").then(
        (m) => ((cachedExec = m), m),
        (err) => {
          execPromise = undefined;
          throw err;
        },
      ));
const requireExec = (): ExecMod => (cachedExec ??= require("./lib/tooling-hub-exec") as ExecMod);
let cachedTui: TuiMod | undefined;
const requireTui = (): TuiMod => (cachedTui ??= require("@earendil-works/pi-tui") as TuiMod);

export const HERMES_PROFILES = ["chief", "researcher", "swe", "perf", "sec-reviewer", "ops"] as const;
export const BACKENDS = ["auto", "gondolin", "pa-sandbox"] as const;
export const CUSTOM_INPUT_SENTINEL = "Other (type custom response)";
const stringEnum = <const T extends readonly string[]>(values: T, opts?: Record<string, unknown>) =>
  Type.Unsafe<T[number]>({ ...opts, type: "string", enum: [...values] });

export const buildClaudeArgs: ExecMod["buildClaudeArgs"] = (p) => requireExec().buildClaudeArgs(p);
export const buildHermesArgs: ExecMod["buildHermesArgs"] = (p) => requireExec().buildHermesArgs(p);
export const isTmuxActive: ExecMod["isTmuxActive"] = () => requireExec().isTmuxActive();
export const buildHelixCommand: ExecMod["buildHelixCommand"] = (f, l, t, s) => requireExec().buildHelixCommand(f, l, t, s);
export const openHelix: ExecMod["openHelix"] = (f, l, c, s) => requireExec().openHelix(f, l, c, s);
export const detectAstGrepBinary: ExecMod["detectAstGrepBinary"] = () => requireExec().detectAstGrepBinary();
export const buildSearchCommand: ExecMod["buildSearchCommand"] = (b, p, l, t) => requireExec().buildSearchCommand(b, p, l, t);
export const parseAstGrepJson: ExecMod["parseAstGrepJson"] = (o) => requireExec().parseAstGrepJson(o);
export const runAstSearch: ExecMod["runAstSearch"] = (p, c, l, t) => requireExec().runAstSearch(p, c, l, t);
export const resolveScriptPath: ExecMod["resolveScriptPath"] = (e) => requireExec().resolveScriptPath(e);
export const buildArgs: ExecMod["buildArgs"] = (p) => requireExec().buildArgs(p);
export const runSandbox: ExecMod["runSandbox"] = (p, c, e) => requireExec().runSandbox(p, c, e);
export const buildQuestionOptions: ExecMod["buildQuestionOptions"] = (o, a) => requireExec().buildQuestionOptions(o, a);
export const isBlockedHost: ExecMod["isBlockedHost"] = (h) => requireExec().isBlockedHost(h);
export const assertSafeFetchUrl: ExecMod["assertSafeFetchUrl"] = (u) => requireExec().assertSafeFetchUrl(u);
export const htmlToMarkdown: ExecMod["htmlToMarkdown"] = (h) => requireExec().htmlToMarkdown(h);
export const fetchUrl: ExecMod["fetchUrl"] = async (u, m) => (await loadExec()).fetchUrl(u, m);
export const searchWeb: ExecMod["searchWeb"] = async (q, l) => (await loadExec()).searchWeb(q, l);

const ClaudeParams = Type.Object({
  cwd: Type.Optional(Type.String({ description: "CWD" })),
  dangerouslySkipPermissions: Type.Optional(Type.Boolean({ description: "Skip perms", default: true })),
  model: Type.Optional(Type.String({ description: "sonnet|opus|haiku" })),
  prompt: Type.String({ description: "Prompt" }),
  systemPrompt: Type.Optional(Type.String({ description: "System" })),
  timeout: Type.Optional(Type.Integer({ description: "Sec (180)", default: 180, minimum: 1 })),
});

export function registerBridgeClaude(pi: ExtensionAPI) {
  pi.registerTool({
    name: "claude_code",
    exposure: "deferred",
    label: "Claude Code CLI",
    description: "Run prompt via Claude CLI.",
    parameters: ClaudeParams,
    async execute(_id, params, signal, onUpdate, ctx) {
      return (await loadExec()).executeClaudeCode(params, signal, onUpdate, ctx);
    },
    renderCall: (args, theme) => requireExec().renderClaudeCall(requireTui().Text, args, theme),
    renderResult: (result, { expanded }, theme) => {
      const { Container, Text } = requireTui();
      return requireExec().renderCliBridgeResult(Container, Text, "Claude Code", result, expanded, theme);
    },
  });

  pi.registerCommand("claude", {
    description: "Delegate a prompt directly to Claude Code CLI",
    handler: async (args, ctx) => (await loadExec()).handleClaudeCommand(pi, args, ctx),
  });
}

const AgyParams = Type.Object({
  cwd: Type.Optional(Type.String({ description: "CWD" })),
  effort: Type.Optional(
    stringEnum(["low", "medium", "high", "xhigh", "max"], {
      description: "Effort",
      default: "high",
    }),
  ),
  mode: Type.Optional(
    stringEnum(["accept-edits", "auto", "plan"], {
      description: "Mode",
      default: "accept-edits",
    }),
  ),
  model: Type.Optional(Type.String({ description: "Model" })),
  prompt: Type.String({ description: "Prompt" }),
  sandbox: Type.Optional(Type.Boolean({ description: "Sandbox", default: false })),
  timeout: Type.Optional(Type.Integer({ description: "Sec (180)", default: 180, minimum: 1 })),
});

export function registerBridgeAntigravity(pi: ExtensionAPI) {
  pi.registerTool({
    name: "antigravity_cli",
    exposure: "deferred",
    label: "Antigravity CLI (AGY)",
    description: "Run prompt via Antigravity CLI.",
    parameters: AgyParams,
    async execute(_id, params, signal, onUpdate, ctx) {
      return (await loadExec()).executeAntigravityCli(params, signal, onUpdate, ctx);
    },
    renderCall: (args, theme) => requireExec().renderAntigravityCall(requireTui().Text, args, theme),
    renderResult: (result, { expanded }, theme) => {
      const { Container, Text } = requireTui();
      return requireExec().renderCliBridgeResult(Container, Text, "Antigravity", result, expanded, theme);
    },
  });

  pi.registerCommand("agy-cli", {
    description: "Delegate a prompt directly to Antigravity CLI (AGY)",
    handler: async (args, ctx) => (await loadExec()).handleAgyCommand(pi, args, ctx),
  });
}

const HermesParams = Type.Object({
  profile: Type.Optional(stringEnum(HERMES_PROFILES, { description: "Profile", default: "chief" })),
  prompt: Type.String({ description: "Query" }),
  timeoutMs: Type.Optional(Type.Integer({ description: "Ms (180000)", default: 180000, minimum: 5000, maximum: 600000 })),
});

export function registerBridgeHermes(pi: ExtensionAPI) {
  pi.registerTool({
    name: "hermes_query",
    exposure: "deferred",
    label: "Query Hermes Agent / OMH",
    description: "Query Hermes (research/plan).",
    parameters: HermesParams,
    async execute(_id, params, signal, onUpdate, ctx) {
      return (await loadExec()).executeHermesQuery(params, signal, onUpdate, ctx);
    },
  });
}

export function registerDeveloperErgonomics(pi: ExtensionAPI) {
  pi.registerCommand("doctor", {
    description: "Run complete system diagnostic checks for Pi harness",
    handler: async (_args, ctx) => (await loadExec()).runDoctorCommand(ctx),
  });
  pi.registerCommand("diff", {
    description: "Display current uncommitted git changes",
    handler: async (_args, ctx) => (await loadExec()).runDiffCommand(ctx),
  });
  pi.registerCommand("clean", {
    description: "Clean temporary worktrees and cache files",
    handler: async (_args, ctx) => (await loadExec()).runCleanCommand(ctx),
  });
}

const HelixParams = Type.Object({
  file: Type.String({ description: "Path" }),
  line: Type.Optional(Type.Integer({ description: "Line" })),
  split: Type.Optional(stringEnum(["h", "v"], { description: "Split", default: "h" })),
});

export function registerHelixBridge(pi: ExtensionAPI) {
  pi.registerTool({
    name: "open_in_helix",
    exposure: "deferred",
    label: "Open in Helix",
    description: "Open file in Helix via tmux.",
    parameters: HelixParams,
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return (await loadExec()).executeOpenInHelix(params as { file: string; line?: number; split?: "h" | "v" }, ctx);
    },
  });

  pi.registerCommand("hx", {
    description: "Open file in Helix editor (/hx <path> [line])",
    handler: async (args, ctx) => (await loadExec()).handleHxCommand(args, ctx),
  });
}

const AstGrepParams = Type.Object({
  language: Type.Optional(Type.String({ description: "Lang" })),
  path: Type.Optional(Type.String({ description: "Path" })),
  pattern: Type.String({ description: "Pattern" }),
});

export function registerAstGrep(pi: ExtensionAPI) {
  pi.registerTool({
    name: "ast_grep_search",
    exposure: "deferred",
    label: "AST Grep Search",
    description: "AST search via ast-grep.",
    parameters: AstGrepParams,
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return (await loadExec()).executeAstGrepSearch(params as { pattern: string; language?: string; path?: string }, ctx.cwd);
    },
  });
}

const SandboxRunParamsSchema = Type.Object({
  allowHosts: Type.Optional(Type.Array(Type.String(), { description: "Allow hosts" })),
  backend: Type.Optional(stringEnum(BACKENDS, { description: "Backend" })),
  command: Type.Array(Type.String(), { description: "Argv" }),
  timeoutSec: Type.Optional(Type.Number({ description: "Sec (120,<=900)" })),
});

export function registerSandboxRun(pi: ExtensionAPI) {
  pi.registerTool({
    name: "sandbox_run",
    exposure: "deferred",
    label: "Sandbox Run",
    description: "Run argv in Gondolin/pa-sandbox.",
    parameters: SandboxRunParamsSchema,
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return (await loadExec()).executeSandboxRun(params as SandboxRunParams, ctx);
    },
  });
}

const QuestionParams = Type.Object({
  allowCustomInput: Type.Optional(Type.Boolean({ description: "Custom (true)", default: true })),
  options: Type.Optional(Type.Array(Type.String(), { description: "Choices" })),
  title: Type.String({ description: "Title" }),
});

export function registerQuestionnaire(pi: ExtensionAPI) {
  pi.registerTool({
    name: "questionnaire",
    exposure: "deferred",
    label: "Interactive Question",
    description: "Ask user a choice/text question.",
    parameters: QuestionParams,
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return (await loadExec()).executeQuestionnaire(params, ctx);
    },
    renderCall: (args, theme) => requireExec().renderQuestionnaireCall(requireTui().Text, args, theme),
    renderResult: (result, _opts, theme) => requireExec().renderQuestionnaireResult(requireTui().Text, result, theme),
  });
}

const WebFetchParams = Type.Object({
  maxChars: Type.Optional(Type.Integer({ description: "Max (32000)" })),
  url: Type.String({ description: "URL" }),
});

const WebSearchParams = Type.Object({
  limit: Type.Optional(Type.Integer({ description: "Max (5)" })),
  query: Type.String({ description: "Query" }),
});

export function registerWebAccess(pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_fetch",
    exposure: "deferred",
    label: "Web Fetch",
    description: "Fetch URL as Markdown (SSRF-safe).",
    parameters: WebFetchParams,
    async execute(_id, params) {
      return (await loadExec()).executeWebFetch(params);
    },
  });

  pi.registerTool({
    name: "web_search",
    exposure: "deferred",
    label: "Web Search",
    description: "Search web docs, RFCs, APIs.",
    parameters: WebSearchParams,
    async execute(_id, params) {
      return (await loadExec()).executeWebSearch(params);
    },
  });
}

export default function (pi: ExtensionAPI) {
  registerBridgeClaude(pi);
  registerBridgeAntigravity(pi);
  registerBridgeHermes(pi);
  registerDeveloperErgonomics(pi);
  registerHelixBridge(pi);
  registerAstGrep(pi);
  registerSandboxRun(pi);
  registerQuestionnaire(pi);
  registerWebAccess(pi);
}
