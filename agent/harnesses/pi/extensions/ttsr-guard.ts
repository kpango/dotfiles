/**
 * Self-hosted TTSR (Time-to-Stop-and-Remind) Guardrail Extension for Pi 1.7.0
 *
 * Reads `*-ttsr.md` rules from `~/.pi/agent/rules/` and `.pi/rules/` and injects
 * guardrail reminders when tool inputs or stream outputs match forbidden patterns.
 */

import fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TtsrRule, TtsrRuleCapabilities, TtsrRuntimeState as TtsrState } from "./lib/ttsr-core";

export type * from "./lib/ttsr-core";

type TtsrCoreModule = typeof import("./lib/ttsr-core");
let corePromise: Promise<TtsrCoreModule> | undefined, cachedCore: TtsrCoreModule | undefined;
const loadCore = (): Promise<TtsrCoreModule> =>
  (corePromise ??= import("./lib/ttsr-core").then((m) => (cachedCore = m), (e) => { corePromise = undefined; throw e; }));

const RULE_CACHE_TTL_MS = 10_000, MAX_RULE_CACHE = 32, MAX_TARGET_CACHE = 256;

const putBounded = <V>(m: Map<string, V>, max: number, k: string, v: V): V => {
  if (m.size >= max) {
    const oldest = m.keys().next().value;
    if (oldest !== undefined) m.delete(oldest);
  }
  m.set(k, v);
  return v;
};

function unwrapHeaderPath(rawPath: string): string {
  const t = rawPath.trimEnd();
  if (t.length >= 2 && t[0] === "[" && t[t.length - 1] === "]") {
    const inner = t.slice(1, -1);
    const tag = /#[0-9A-Fa-f]{4}$/.exec(inner);
    const part = tag ? inner.slice(0, tag.index) : inner;
    if (part.length > 0 && (tag || !part.includes("#"))) return part;
  }
  return rawPath;
}

function resolveTargetPaths(absPath: string): string[] {
  const out = [absPath];
  try {
    const real = fs.realpathSync(absPath);
    if (real !== absPath) out.push(real);
    return out;
  } catch {}
  try {
    if (fs.lstatSync(absPath).isSymbolicLink()) {
      const resolved = path.resolve(path.dirname(absPath), fs.readlinkSync(absPath));
      if (!out.includes(resolved)) out.push(resolved);
    }
  } catch {}
  try {
    const viaParent = path.join(fs.realpathSync(path.dirname(absPath)), path.basename(absPath));
    if (!out.includes(viaParent)) out.push(viaParent);
  } catch {}
  return out;
}

const addedDiffLines = (s: string) => s.split("\n").filter((l) => l.startsWith("+")).map((l) => l.slice(1)).join("\n");

function extractWriteContent(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  const parts: string[] = [];
  for (const k of ["content", "newText", "new_string"]) if (typeof input[k] === "string") parts.push(input[k] as string);
  if (Array.isArray(input.edits)) {
    for (const op of input.edits) {
      if (!op || typeof op !== "object") continue;
      const rec = op as Record<string, unknown>;
      for (const k of ["content", "newText", "new_string", "replacement"]) if (typeof rec[k] === "string") parts.push(rec[k] as string);
      if (typeof rec.diff === "string") parts.push(rec.op === "create" ? rec.diff : addedDiffLines(rec.diff));
    }
  }
  for (const rawKey of ["input", "_input"]) if (typeof input[rawKey] === "string") parts.push(addedDiffLines(input[rawKey] as string));
  return parts.join("\n");
}

interface TtsrRuleCacheEntry extends TtsrRuleCapabilities {
  rules: TtsrRule[];
  loadedAt: number;
}

export default function (pi: ExtensionAPI) {
  let state: TtsrState | undefined, turnIndex = 0;
  const getState = (core: TtsrCoreModule): TtsrState => (state ??= core.createTtsrState());
  const ruleCache = new Map<string, TtsrRuleCacheEntry>();
  const targetCache = new Map<string, string[]>();

  function getCachedRuleEntry(core: TtsrCoreModule, cwd: string): TtsrRuleCacheEntry {
    const key = cwd || "", now = Date.now(), cached = ruleCache.get(key);
    if (cached && now - cached.loadedAt < RULE_CACHE_TTL_MS) return cached;
    const rules = core.loadTtsrRules(core.defaultTtsrRuleDirs(cwd));
    return putBounded(ruleCache, MAX_RULE_CACHE, key, { rules, loadedAt: now, ...core.summarizeTtsrRuleCapabilities(rules) });
  }

  const getTargetPaths = (absPath: string): string[] =>
    targetCache.get(absPath) ?? putBounded(targetCache, MAX_TARGET_CACHE, absPath, resolveTargetPaths(absPath));

  pi.on("session_start", async () => { ruleCache.clear(); targetCache.clear(); });
  pi.on?.("session_shutdown", async () => {
    ruleCache.clear(); targetCache.clear(); state = undefined; turnIndex = 0;
    if (cachedCore) cachedCore.clearTtsrGlobCache();
  });
  pi.on("turn_start", async () => { turnIndex++; });

  pi.on("message_end", async (event, ctx) => {
    const msg = event.message as { role?: string; content?: Array<{ type?: string; text?: string }> } | undefined;
    if (msg?.role !== "assistant" || !Array.isArray(msg.content) || msg.content.length === 0) return;
    const core = await loadCore();
    const entry = getCachedRuleEntry(core, ctx.cwd);
    if (!entry.hasStreamRules) return;
    const text = msg.content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => c.text!).join("\n");
    if (!text) return;
    const hit = core.evaluateTtsrText(entry.rules, text, getState(core), turnIndex);
    if (!hit) return;
    pi.sendMessage({ customType: "ttsr-reminder", content: `[TTSR:${hit.matched.name}]\n${hit.matched.body}`, display: true });
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "edit" && event.toolName !== "write") return;
    const input = event.input as Record<string, unknown> | undefined;
    const rawPath = typeof input?.path === "string" ? input.path : typeof input?.file_path === "string" ? input.file_path : "";
    if (!rawPath) return;

    const core = await loadCore();
    const entry = getCachedRuleEntry(core, ctx.cwd);
    if (entry.rules.length === 0 || !entry.hasEditOrWriteRules || !core.hasToolRulesFor(entry, event.toolName)) return;

    const content = extractWriteContent(input);
    if (!content) return;
    const cleanPath = unwrapHeaderPath(rawPath);
    const absPath = path.isAbsolute(cleanPath) ? cleanPath : path.resolve(ctx.cwd, cleanPath);
    for (const candidate of getTargetPaths(absPath)) {
      const hit = core.evaluateTtsrToolCall(entry.rules, event.toolName, candidate, content, getState(core), turnIndex);
      if (hit) return { block: true, reason: `[TTSR:${hit.matched.name}] Matched ${hit.pattern}\n\n${hit.matched.body}` };
    }
  });
}
