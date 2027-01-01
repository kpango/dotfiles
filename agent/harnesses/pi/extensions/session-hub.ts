/**
 * Session Hub Extension for Pi 1.7.0
 *
 * Consolidates session-tree checkpoints & /branch-review, async git-checkpoint
 * (/undo, /rollback), handoff export, session history search & auto-retention,
 * and opt-in tool journal into a single shared-git-cache extension.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type {
  CheckpointStore,
  HandoffData,
  SessionCheckpoint,
  SessionHubMutableState,
  SessionSearchResult,
} from "./lib/session-hub-runtime";

export type { CheckpointStore, HandoffData, SessionCheckpoint, SessionSearchResult };

type SessionRuntimeModule = typeof import("./lib/session-hub-runtime");
let cachedRuntime: SessionRuntimeModule | undefined, runtimePromise: Promise<SessionRuntimeModule> | undefined;
const loadRuntime = (): Promise<SessionRuntimeModule> =>
  cachedRuntime ? Promise.resolve(cachedRuntime) : (runtimePromise ??= import("./lib/session-hub-runtime").then((m) => (cachedRuntime = m), (err) => { runtimePromise = undefined; throw err; }));
const requireRuntime = (): SessionRuntimeModule => (cachedRuntime ??= require("./lib/session-hub-runtime") as SessionRuntimeModule);

const SearchSessionsParams = Type.Object({
  limit: Type.Optional(Type.Integer({ description: "Max (5)" })),
  query: Type.String({ description: "Query" }),
});

export const BRANCH_REVIEW_HANDOFF_INSTRUCTIONS = `Summarize this branch-isolated code review into 4 terse sections ONLY:
1. Verdict (PASS / FAIL)
2. Findings (P0/P1/P2 with file:line)
3. Fix Queue (ordered concrete edits)
4. Human Reviewer Callouts (decisions only a human should make)
[PINNED INVARIANTS] Preserve safety/security rules, read-before-write, Vald Laws (when applicable), and active artifact pointers (obs_*, lcm-*, @fix_plan.md) verbatim.
Drop raw diff hunks and verbose file excerpts.`;

export const addCheckpoint = (store: CheckpointStore, name: string, gitSha: string, branch: string, notes?: string): SessionCheckpoint => requireRuntime().addCheckpoint(store, name, gitSha, branch, notes);
export const findCheckpoint = (store: CheckpointStore, identifier: string): SessionCheckpoint | null => requireRuntime().findCheckpoint(store, identifier);
export const renderCheckpointTree = (store: CheckpointStore): string => requireRuntime().renderCheckpointTree(store);
export const resolveGitDir = (cwd: string): string | null => requireRuntime().resolveGitDir(cwd);
export const getWorktreeStorePath = (cwd: string): string => requireRuntime().getWorktreeStorePath(cwd);
export const loadStore = (cwd: string): CheckpointStore => requireRuntime().loadStore(cwd);
export const saveStore = (cwd: string, store: CheckpointStore): void => { requireRuntime().saveStore(cwd, store); };
export const budgetBranchReviewDiff = (diffExcerpt: string, maxBytes = 32_768): string => requireRuntime().budgetBranchReviewDiff(diffExcerpt, maxBytes);
export const buildBranchReviewPrompt = (targetLabel: string, diffStat: string, diffExcerpt: string): string => requireRuntime().buildBranchReviewPrompt(targetLabel, diffStat, diffExcerpt);
export const parsePorcelainPaths = (statusOut: string): string[] => requireRuntime().parsePorcelainPaths(statusOut);
export const extractGitContext = (cwd: string): { branch: string; sha: string; modified: string[] } => requireRuntime().extractGitContext(cwd);
export const buildHandoffExecutionCommand = (targetHarness: "claude" | "agy" | "hermes", objective: string, modifiedFiles: string[] = []): { bin: string; args: string[] } => requireRuntime().buildHandoffExecutionCommand(targetHarness, objective, modifiedFiles);
export const shDisplayQuote = (a: string): string => requireRuntime().shDisplayQuote(a);
export const formatHandoffMarkdown = (data: HandoffData, targetHarness?: "claude" | "agy" | "hermes" | "file"): string => requireRuntime().formatHandoffMarkdown(data, targetHarness);
export const getSessionsDir = (): string => requireRuntime().getSessionsDir();
export const searchSessionFiles = (sessionsDir: string, query: string, maxResults = 10): SessionSearchResult[] => requireRuntime().searchSessionFiles(sessionsDir, query, maxResults);
export const formatSessionSearchResults = (results: SessionSearchResult[], query: string): string => requireRuntime().formatSessionSearchResults(results, query);
export const isReadOnlyToolCall = (toolName: string, params: unknown): boolean => requireRuntime().isReadOnlyToolCall(toolName, params);

const MUTATING_TOOLS = new Set(["write", "edit", "ast_edit", "bash"]);

export default function (pi: ExtensionAPI) {
  const state: SessionHubMutableState = {
    originLeafId: null,
    checkpoints: new Map<string, string>(),
    lastStashHash: null,
    currentEntryId: undefined,
    dirtySinceCheckpoint: false,
    checkpointInFlight: false,
  };
  let pruneTimer: ReturnType<typeof setTimeout> | undefined;
  let sessionGen = 0;

  const resetSessionState = () => {
    sessionGen++;
    if (pruneTimer) {
      clearTimeout(pruneTimer);
      pruneTimer = undefined;
    }
    state.originLeafId = null;
    state.checkpoints.clear();
    state.lastStashHash = null;
    state.currentEntryId = undefined;
    state.dirtySinceCheckpoint = false;
    state.checkpointInFlight = false;
  };

  const schedulePrune = (gen: number, ctx: any) => {
    if (gen !== sessionGen || process.env.PI_SESSION_RETENTION_DAYS === "0") return;
    pruneTimer = setTimeout(() => {
      pruneTimer = undefined;
      if (gen !== sessionGen) return;
      void loadRuntime().then((rt) => (gen === sessionGen ? rt.runAutoRetentionPrune(ctx) : undefined)).catch(() => {});
    }, 1500);
    pruneTimer.unref?.();
  };

  pi.on("session_start", (_event, ctx) => {
    if (cachedRuntime) cachedRuntime.clearGitDirCache();
    resetSessionState();
    if (process.env.PI_SUBAGENT === "1") return;
    const gen = sessionGen;
    if (process.env.PI_SESSION_JOURNAL === "1") {
      return loadRuntime().then((rt) => (gen === sessionGen ? rt.ensureSessionJournal(ctx) : undefined)).then(() => schedulePrune(gen, ctx));
    }
    schedulePrune(gen, ctx);
  });

  pi.on("session_before_switch", resetSessionState);
  pi.on("session_shutdown", resetSessionState);

  pi.on("turn_start", (_event, ctx) => {
    if (!state.dirtySinceCheckpoint || state.checkpointInFlight) return;
    const gen = sessionGen;
    return loadRuntime().then((rt) => {
      if (gen !== sessionGen || !rt.resolveGitDir(ctx.cwd)) return;
      rt.triggerTurnStartCheckpoint(ctx.cwd, state);
    });
  });

  pi.on("tool_result", (event: any, ctx: any) => {
    const leaf = ctx?.sessionManager?.getLeafEntry?.();
    if (leaf) state.currentEntryId = leaf.id;
    if (MUTATING_TOOLS.has(event.toolName) && !event.isError) state.dirtySinceCheckpoint = true;
    if (process.env.PI_SESSION_JOURNAL !== "1") return;
    const gen = sessionGen;
    return loadRuntime().then((rt) => (gen === sessionGen ? rt.recordToolJournalResult(event, ctx) : undefined));
  });

  pi.on("session_before_fork", (event, ctx) => {
    const ref = state.checkpoints.get(event.entryId);
    if (!ref || !ctx.hasUI) return;
    const gen = sessionGen;
    return ctx.ui
      .select("Restore code state to fork point?", ["Yes, restore workspace to that point", "No, keep current code"])
      .then((choice: string | undefined) => {
        if (gen !== sessionGen || !choice?.startsWith("Yes")) return;
        return loadRuntime().then((rt) => (gen === sessionGen ? rt.applyForkCheckpoint(ref, ctx) : undefined));
      });
  });

  pi.registerCommand("checkpoint", {
    description: "Create a session checkpoint (/checkpoint <name> [notes])",
    handler: async (args, ctx) => (await loadRuntime()).runCheckpointCommand(args, ctx),
  });

  pi.registerCommand("cptree", {
    description: "View session checkpoint tree and rewind history",
    handler: async (_args, ctx) => (await loadRuntime()).runCptreeCommand(ctx),
  });

  pi.registerCommand("cp-rewind", {
    description: "Rewind session to a named checkpoint (/cp-rewind <name-or-id>)",
    handler: async (args, ctx) => (await loadRuntime()).runCpRewindCommand(args, ctx),
  });

  pi.registerCommand("branch-review", {
    description: "Run tree-isolated code review (/branch-review [uncommitted|branch:<base>|return])",
    handler: async (args, ctx) =>
      (await loadRuntime()).runBranchReviewCommand(pi, args, ctx, state, BRANCH_REVIEW_HANDOFF_INSTRUCTIONS),
  });

  pi.registerCommand("undo", {
    description: "Rollback file modifications made in the most recent turn",
    handler: async (_args, ctx) => (await loadRuntime()).runUndoCommand(ctx, state),
  });

  pi.registerCommand("rollback", {
    description: "Alias for /undo",
    handler: async () => (await loadRuntime()).runRollbackCommand(pi),
  });

  pi.registerCommand("handoff-export", {
    description: "Export session context and generate handoff doc (/handoff-export [claude|agy|hermes|file])",
    handler: async (args, ctx) => (await loadRuntime()).runHandoffExportCommand(args, ctx),
  });

  pi.registerTool({
    name: "search_sessions",
    exposure: "deferred",
    label: "Search Sessions",
    description: "Search past sessions.",
    parameters: SearchSessionsParams,
    async execute(_id, params) {
      return (await loadRuntime()).execSearchSessions(params as { query: string; limit?: number });
    },
  });

  pi.registerCommand("sessions", {
    description: "Search historical sessions (/sessions <query>) or prune old ones (/sessions prune <days>)",
    handler: async (args, ctx) => (await loadRuntime()).runSessionsCommand(args, ctx),
  });

  pi.registerCommand("journal", {
    description: "Inspect or clear tool execution journal (/journal [status|clear]; set PI_SESSION_JOURNAL=1 to record)",
    handler: async (args, ctx) => (await loadRuntime()).runJournalCommand(args, ctx),
  });
}
