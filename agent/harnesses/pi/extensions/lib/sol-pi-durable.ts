/**
 * SoL-Pi durable session layer.
 *
 * Uses only what Pi 1.7 already persists in the session tree: `pi.appendEntry()` custom entries
 * (never sent to the LLM), their TUI renderer, entry ids as a durable cursor (the same cursor the RPC
 * `get_entries` `since` argument takes), `pi.setSessionName()`, and the OSC 7577 program-resume command.
 * Pure helpers are exported for tests; sol-pi registers the renderer and the runtime drives the rest.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const CHECKPOINT_ENTRY = "sol-pi-checkpoint-v1";
const MIN_CHECKPOINT_INTERVAL_MS = 60_000;

export interface Checkpoint {
  v: 1;
  at: number;
  sessionId: string;
  cursor: string;
  contextTokens?: number;
  compactions: number;
}

export interface EntryLike {
  id?: string;
  type?: string;
  customType?: string;
  data?: unknown;
}

type Env = Record<string, string | undefined>;

/** Command a terminal (or a human) runs to reopen this session with the same profile. */
export function buildResumeCommand(sessionId: string, env: Env = process.env): string {
  const q = (v: string) => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
  const parts = ["pi"];
  if (env.PI_CODING_AGENT_DIR) parts.push("--agent-dir", q(env.PI_CODING_AGENT_DIR));
  if (env.PI_CODING_AGENT_SESSION_DIR) parts.push("--session-dir", q(env.PI_CODING_AGENT_SESSION_DIR));
  parts.push("--session", q(sessionId));
  return parts.join(" ");
}

export function latestCheckpoint(entries: readonly EntryLike[]): Checkpoint | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type !== "custom" || e.customType !== CHECKPOINT_ENTRY) continue;
    const d = e.data as Partial<Checkpoint> | undefined;
    if (d && d.v === 1 && typeof d.cursor === "string" && typeof d.sessionId === "string") return d as Checkpoint;
  }
  return undefined;
}

/** Entries strictly after `cursor`; an unknown cursor yields everything so no entry is silently skipped. */
export function entriesSince<T extends EntryLike>(entries: readonly T[], cursor: string | undefined): T[] {
  if (!cursor) return [...entries];
  const at = entries.findIndex((e) => e.id === cursor);
  return at < 0 ? [...entries] : entries.slice(at + 1);
}

export function checkpointDue(prev: Checkpoint | undefined, cursor: string | undefined, now: number): boolean {
  if (!cursor) return false;
  if (!prev) return true;
  return prev.cursor !== cursor && now - prev.at >= MIN_CHECKPOINT_INTERVAL_MS;
}

export function formatCheckpoint(c: Checkpoint): string {
  const tokens = c.contextTokens === undefined ? "" : ` · ctx ${c.contextTokens} tok`;
  return `durable checkpoint @${c.cursor.slice(0, 8)} · ${c.compactions} compaction(s)${tokens}`;
}

export interface DurableSnapshot {
  compactions: number;
  contextTokens?: number;
  missionSlug?: string;
}

type Ctx = {
  sessionManager?: {
    getEntries?: () => EntryLike[];
    getLeafId?: () => string | null | undefined;
    getSessionId?: () => string;
  };
};

type DurableApi = {
  appendEntry: (type: string, data?: unknown) => void;
  getSessionName?: () => string | undefined;
  setSessionName?: (n: string) => void;
};

/** Minimal pi-tui `Component`: a native createRequire() cannot see the loader's pi-tui alias. */
export function renderCheckpoint(
  entry: { data?: unknown },
  theme: { fg: (color: string, text: string) => string },
): { render: (width: number) => string[]; invalidate: () => void } | undefined {
  const cp = latestCheckpoint([{ type: "custom", customType: CHECKPOINT_ENTRY, data: entry?.data }]);
  if (!cp) return undefined;
  const text = formatCheckpoint(cp);
  return {
    render: (width) => [` ${theme.fg("dim", text.length > width - 2 ? text.slice(0, Math.max(0, width - 2)) : text)}`],
    invalidate: () => undefined,
  };
}

/** `agent_settled` step: names an unnamed session from the mission and appends a throttled checkpoint. */
export function recordCheckpoint(pi: ExtensionAPI, snap: DurableSnapshot | undefined, ctx: Ctx): void {
  const api = pi as unknown as DurableApi;
  const sm = ctx.sessionManager;
  if (!sm || !snap) return;
  try {
    if (!api.getSessionName?.() && snap.missionSlug) api.setSessionName?.(snap.missionSlug);
    const cursor = sm.getLeafId?.() ?? undefined;
    const now = Date.now();
    if (!cursor || !checkpointDue(latestCheckpoint(sm.getEntries?.() ?? []), cursor, now)) return;
    const cp: Checkpoint = {
      v: 1, at: now, sessionId: sm.getSessionId?.() ?? "", cursor,
      contextTokens: snap.contextTokens, compactions: snap.compactions,
    };
    api.appendEntry(CHECKPOINT_ENTRY, cp);
  } catch {
    // Durability is best-effort: a banner-only session may refuse entries.
  }
}

/** `/sol-pi resume` and `/sol-pi durable`; undefined when `action` is not a durable subcommand. */
export function durableCommandText(action: string, ctx: Ctx, env: Env = process.env): string | undefined {
  const sm = ctx.sessionManager;
  if (action === "resume") {
    const id = sm?.getSessionId?.();
    if (!id) return "No active session id to resume.";
    const osc = env.OSC7577_TOKEN
      ? "terminal reports this automatically (OSC 7577)"
      : "terminal does not advertise OSC 7577; run it manually";
    return `Resume: ${buildResumeCommand(id, env)}\n(${osc})`;
  }
  if (action === "durable") {
    const entries = sm?.getEntries?.() ?? [];
    const cp = latestCheckpoint(entries);
    if (!cp) return "No durable checkpoint recorded yet in this session.";
    const since = entriesSince(entries, cp.cursor).length;
    return `${formatCheckpoint(cp)}\n${since} entr${since === 1 ? "y" : "ies"} after the checkpoint (RPC get_entries since=${cp.cursor})`;
  }
  return undefined;
}
