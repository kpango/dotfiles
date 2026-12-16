/**
 * Lightweight Agent Discovery & Tier Resolution Core for Pi
 *
 * Extracted from `subagents.ts` so `guard-hub.ts` (fable-gate) can resolve
 * subagent definitions and model tiers lazily without statically importing
 * `subagents.ts` (78+ KB + `@earendil-works/pi-tui` + `typebox` + worktree/LCM cores).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBareModelAliases, getPiRoleToTier } from "./model-catalog";
import { isValidRoleRef, loadModelRoutingJson } from "./model-roles-core";
import { loadVerifiedModels, pickVerified } from "./verified-models";

export interface AgentConfig {
  name: string;
  description: string;
  tools?: string[];
  model?: string;
  modelTier?: string;
  effort?: string;
  systemPrompt: string;
  source: "user" | "project";
  filePath: string;
}

export interface ModelResolutionContext {
  tools?: string[];
  task?: string;
  prompt?: string;
  type?: "code_research" | "web_research" | string;
  trigger?: "rate_limit" | "token_exhaustion" | "cost_saver" | "context_overflow" | string;
  fallbackIndex?: number;
}

const BOM_RE = /^\uFEFF/;
const FRONTMATTER_OPEN_RE = /^---\r?\n/;
const FRONTMATTER_CLOSE_RE = /\r?\n---(?:\r?\n|$)/;
const MAX_FRONTMATTER_SCAN_CHARS = 64 * 1024;
const LINE_SPLIT_RE = /\r?\n/;
const INDENT_ONLY_RE = /^\s+/;
const LEADING_INDENT_RE = /^ {1,4}/;
const LIST_ITEM_RE = /^\s+-\s+(.*)$/;
const WS_CHAR_RE = /\s/;
const DOT_RE = /\./g;
const WEB_KEYWORD_RE = /\b(?:web|urls?|https?|rfcs?|docs?|documentation|papers?|research)\b/i;
const CODE_KEYWORD_RE = /\b(?:shards?|sharding|codebases?|grep|ast|lint(?:er|ing)?|scans?|scanning|surveys?)\b/i;
const INVISIBLE_SMUGGLING_RE = /[\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu;
const CREDENTIAL_PATH_RE = /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube)(?:\/|$)|(?:^|\/)(?:auth\.json|\.env(?:\.[^/]+)?)$/i;
const INVALID_AGENT_NAME_RE = /[/\\\0]|\.\./;

const FORBIDDEN_FRONTMATTER_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CODE_TOOL_NAMES = new Set(["read", "write", "edit", "grep", "find", "ls", "bash"]);
const O_CLOEXEC = (fs.constants as Record<string, number>).O_CLOEXEC ?? 0;
const AGENT_OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | O_CLOEXEC;

const TOOL_NAME_MAPPING: Record<string, string[]> = {
  Read: ["read"],
  Write: ["write"],
  Edit: ["edit"],
  Bash: ["bash"],
  Grep: ["grep"],
  Glob: ["find", "ls"],
  Agent: ["agent"],
  Workflow: ["workflow"],
  Skill: ["skill"],
};

export function mapToolNames(rawTools: string | string[]): string[] {
  const tokens = Array.isArray(rawTools)
    ? rawTools.map((t) => t.trim()).filter((t) => t.length > 0)
    : rawTools
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
  const mapped: string[] = [];
  for (const t of tokens) {
    mapped.push(...(TOOL_NAME_MAPPING[t] ?? [t.toLowerCase()]));
  }
  return mapped;
}

function stripInlineYamlComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble && (i === 0 || WS_CHAR_RE.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquoteScalar(raw: string): string {
  const s = raw.trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  return s;
}

function parseFlowArray(inner: string): string[] {
  const items: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inDouble) {
      if (ch === "\\" && i + 1 < inner.length) {
        current += ch + inner[++i];
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      current += ch;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          current += "''";
          i++;
          continue;
        }
        inSingle = false;
      }
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === ",") {
      const val = unquoteScalar(current);
      if (val) items.push(val);
      current = "";
      continue;
    }
    current += ch;
  }
  const val = unquoteScalar(current);
  if (val) items.push(val);
  return items;
}

function parseFrontmatter(content: string): { frontmatter: Record<string, any>; body: string } {
  const normalized = content.replace(BOM_RE, "");
  const openMatch = FRONTMATTER_OPEN_RE.exec(normalized);
  if (!openMatch) return { frontmatter: Object.create(null), body: normalized };
  const openLen = openMatch[0].length;
  const scanHead = normalized.slice(openLen, MAX_FRONTMATTER_SCAN_CHARS);
  const closeMatch = FRONTMATTER_CLOSE_RE.exec(scanHead);
  if (!closeMatch) return { frontmatter: Object.create(null), body: normalized };
  const rawFm = scanHead.slice(0, closeMatch.index);
  const body = normalized.slice(openLen + closeMatch.index + closeMatch[0].length);
  const frontmatter: Record<string, any> = Object.create(null);
  const lines = rawFm.split(LINE_SPLIT_RE);

  let activeListKey: string | null = null;
  let activeListDiscard = false;
  let activeBlockKey: string | null = null;
  let activeBlockDiscard = false;
  let activeBlockFolded = false;
  let blockLines: string[] = [];

  const flushBlock = () => {
    if (activeBlockKey) {
      frontmatter[activeBlockKey] = activeBlockFolded
        ? blockLines.map((l) => l.trim()).join(" ").trim()
        : blockLines.join("\n").trimEnd();
      activeBlockKey = null;
      blockLines = [];
    }
    activeBlockDiscard = false;
  };

  for (const line of lines) {
    if (activeBlockKey || activeBlockDiscard) {
      if (line.trim() === "" || INDENT_ONLY_RE.test(line)) {
        if (!activeBlockDiscard) {
          blockLines.push(line.replace(LEADING_INDENT_RE, ""));
        }
        continue;
      }
      flushBlock();
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const listItemMatch = line.match(LIST_ITEM_RE);
    if (listItemMatch && (activeListKey || activeListDiscard)) {
      if (activeListKey) {
        const itemVal = unquoteScalar(stripInlineYamlComment(listItemMatch[1]));
        if (itemVal) {
          (frontmatter[activeListKey] as string[]).push(itemVal);
        }
      }
      continue;
    }

    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) {
      activeListKey = null;
      activeListDiscard = false;
      continue;
    }
    const key = unquoteScalar(line.slice(0, colonIdx));
    if (!key) continue;
    activeListKey = null;
    activeListDiscard = false;

    const rawVal = stripInlineYamlComment(line.slice(colonIdx + 1));
    const isForbidden = FORBIDDEN_FRONTMATTER_KEYS.has(key);
    if (rawVal === "|" || rawVal === ">" || rawVal === "|-" || rawVal === ">-") {
      activeBlockKey = isForbidden ? null : key;
      activeBlockDiscard = isForbidden;
      activeBlockFolded = rawVal.startsWith(">");
      blockLines = [];
      continue;
    }
    if (isForbidden) {
      if (rawVal === "") {
        activeListDiscard = true;
      }
      continue;
    }
    if (rawVal === "") {
      frontmatter[key] = [];
      activeListKey = key;
      continue;
    }
    if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      const inner = rawVal.slice(1, -1).trim();
      frontmatter[key] = inner ? parseFlowArray(inner) : [];
      continue;
    }
    const lower = rawVal.toLowerCase();
    if (lower === "true") frontmatter[key] = true;
    else if (lower === "false") frontmatter[key] = false;
    else frontmatter[key] = unquoteScalar(rawVal);
  }
  flushBlock();
  return { frontmatter, body };
}

function resolveModelTierUnchecked(
  modelStr: string | undefined,
  context?: ModelResolutionContext,
  routingOverride?: ReturnType<typeof loadModelRoutingJson>,
): string | undefined {
  if (!modelStr || modelStr.toLowerCase() === "inherit") return undefined;

  const roleToTier = getPiRoleToTier();
  const lowerModel = modelStr.toLowerCase();
  let cleanTier = Object.hasOwn(roleToTier, lowerModel) ? roleToTier[lowerModel] : modelStr;
  let subRoute: "code_research" | "web_research" | undefined;

  for (const sep of ["-", ":", "_"]) {
    if (modelStr.includes(sep)) {
      const parts = modelStr.split(sep);
      const base = parts[0];
      const sub = parts.slice(1).join(sep).toLowerCase();
      if (["low", "medium", "high", "xhigh", "max"].includes(base.toLowerCase())) {
        cleanTier = base;
        if (sub === "code" || sub === "code_research" || sub === "coderesearch") {
          subRoute = "code_research";
        } else if (sub === "web" || sub === "web_research" || sub === "webresearch") {
          subRoute = "web_research";
        }
        break;
      }
    }
  }

  if (!subRoute && cleanTier.toLowerCase() === "low" && context) {
    if (context.type === "code_research" || context.type === "code") {
      subRoute = "code_research";
    } else if (context.type === "web_research" || context.type === "web") {
      subRoute = "web_research";
    } else {
      let hasWebTool = false;
      let hasCodeTool = false;
      if (context.tools && context.tools.length > 0) {
        for (const rawTool of context.tools) {
          const t = rawTool.toLowerCase();
          if (t.includes("fetch") || t.includes("web") || t.includes("curl") || t.includes("url")) {
            hasWebTool = true;
            break;
          }
          if (!hasCodeTool && CODE_TOOL_NAMES.has(t)) {
            hasCodeTool = true;
          }
        }
      }

      if (hasWebTool) {
        subRoute = "web_research";
      } else {
        const text =
          context.task && context.prompt
            ? `${context.task} ${context.prompt}`
            : context.task || context.prompt || "";
        const hasWebKeyword = text.length > 0 && WEB_KEYWORD_RE.test(text);
        const hasCodeKeyword = text.length > 0 && CODE_KEYWORD_RE.test(text);

        if (hasWebKeyword && !hasCodeKeyword) {
          subRoute = "web_research";
        } else if (hasCodeTool || hasCodeKeyword) {
          subRoute = "code_research";
        }
      }
    }
  }

  const normalizedTier = ["Low", "Medium", "High", "XHigh", "Max"].find(
    (t) => t.toLowerCase() === cleanTier.toLowerCase(),
  );
  if (!normalizedTier) {
    if (!modelStr.includes("/")) {
      const bareAliases = getBareModelAliases();
      const lowerBare = modelStr.toLowerCase();
      const alias = Object.hasOwn(bareAliases, lowerBare) ? bareAliases[lowerBare] : undefined;
      if (alias) return alias;
    }
    return modelStr;
  }

  const parsed = routingOverride !== undefined ? routingOverride : loadModelRoutingJson();
  if (parsed?.tiers?.[normalizedTier]) {
    const tierCfg = parsed.tiers[normalizedTier];
    if (subRoute && tierCfg.sub_routes?.[subRoute]?.model) {
      return tierCfg.sub_routes[subRoute].model;
    }

    const fallbacks = tierCfg.fallbacks as Array<{ model?: string; trigger?: string }> | undefined;
    if (fallbacks && fallbacks.length > 0) {
      if (
        context?.fallbackIndex !== undefined &&
        context.fallbackIndex >= 0 &&
        context.fallbackIndex < fallbacks.length
      ) {
        return fallbacks[context.fallbackIndex].model ?? modelStr;
      }
      if (context?.trigger) {
        const matched = fallbacks.find((f) => f.trigger === context.trigger);
        if (matched?.model) {
          return matched.model;
        }
      }
    }

    if (tierCfg.model) {
      return tierCfg.model;
    }
  }
  return modelStr;
}

export function toChildCliModelArg(model: string): string {
  if (model.startsWith("openai/")) {
    return `openai-codex/${model.slice("openai/".length)}`;
  }
  if (model.startsWith("antigravity-cli/")) {
    const id = model.slice("antigravity-cli/".length);
    return `antigravity/${id.replace(DOT_RE, "-")}`;
  }
  return model;
}

export function resolveModelTier(
  modelStr: string | undefined,
  context?: ModelResolutionContext,
): string | undefined {
  if (isValidRoleRef(modelStr)) return modelStr;
  const resolved = resolveModelTierUnchecked(modelStr, context);
  return pickVerified(resolved, loadVerifiedModels());
}

const AGENT_DIR_CACHE_TTL_MS = 5000;
interface AgentFileStat {
  name: string;
  realPath: string;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
}
interface AgentDirCacheEntry {
  cachedAt: number;
  dirMtimeNs: bigint;
  fileStats: Array<{ name: string; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }>;
  envKey: string;
  verifiedFingerprint: string;
  agents: AgentConfig[];
}
const MAX_AGENT_DIR_CACHE_ENTRIES = 64;
const MAX_AGENT_MD_BYTES = 1024 * 1024;
const MAX_AGENT_MD_BYTES_BIGINT = BigInt(MAX_AGENT_MD_BYTES);
const MAX_AGENTS_PER_DIR = 128;
const MAX_DIR_TOTAL_BYTES = 4 * 1024 * 1024;
const agentDirCache = new Map<string, AgentDirCacheEntry>();

function isSafeAgentRealPath(realPath: string): boolean {
  const norm = realPath.replace(/\\/g, "/");
  if (!norm.toLowerCase().endsWith(".md")) return false;
  return !CREDENTIAL_PATH_RE.test(norm);
}

function cloneAgents(list: readonly AgentConfig[]): AgentConfig[] {
  return list.map((a) => ({ ...a, ...(a.tools ? { tools: [...a.tools] } : {}) }));
}

export function clearAgentDiscoveryCache(): void {
  agentDirCache.clear();
}

export function getAgentDiscoveryCacheSizeForTest(): number {
  return agentDirCache.size;
}

const verifiedFingerprintCache = new WeakMap<Set<string>, string>();

function fingerprintVerifiedModels(verified: Set<string> | null | undefined): string {
  if (!verified) return "null";
  const cached = verifiedFingerprintCache.get(verified);
  if (cached !== undefined) return cached;
  const fp = Array.from(verified).sort().join("|");
  verifiedFingerprintCache.set(verified, fp);
  return fp;
}

function readBoundedAgentFile(
  filePath: string,
): { content: string; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint; byteLength: number } | null {
  const realPath = fs.realpathSync(filePath);
  if (!isSafeAgentRealPath(realPath)) return null;
  const fd = fs.openSync(realPath, AGENT_OPEN_FLAGS);
  try {
    const fresh = fs.fstatSync(fd, { bigint: true });
    if (!fresh.isFile() || fresh.size > MAX_AGENT_MD_BYTES_BIGINT) return null;

    const limit = MAX_AGENT_MD_BYTES + 1;
    let buf = Buffer.allocUnsafe(Math.min(Math.max(Number(fresh.size) + 1, 1), limit));
    let totalBytes = 0;

    while (totalBytes < limit) {
      if (totalBytes === buf.length) {
        const nextLen = Math.min(Math.max(buf.length * 2, 4096), limit);
        const grown = Buffer.allocUnsafe(nextLen);
        buf.copy(grown, 0, 0, totalBytes);
        buf = grown;
      }
      const bytesRead = fs.readSync(fd, buf, totalBytes, buf.length - totalBytes, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > MAX_AGENT_MD_BYTES) return null;
    }

    const slice = buf.subarray(0, totalBytes);
    if (slice.includes(0x00)) return null;
    const content = slice.toString("utf-8").replace(INVISIBLE_SMUGGLING_RE, "");
    return {
      content,
      ino: fresh.ino,
      mtimeNs: fresh.mtimeNs,
      ctimeNs: fresh.ctimeNs,
      size: fresh.size,
      byteLength: totalBytes,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function loadAgentsFromDir(dir: string, source: "user" | "project"): AgentConfig[] {
  let dirStat: fs.BigIntStats;
  try {
    dirStat = fs.statSync(dir, { bigint: true });
    if (!dirStat.isDirectory()) return [];
  } catch {
    return [];
  }

  const verified = loadVerifiedModels();
  const verifiedFingerprint = fingerprintVerifiedModels(verified);
  const envKey = `${process.env.HOME ?? ""}|${process.env.XDG_CACHE_HOME ?? ""}|${process.env.AGENT_MODEL_LIST_DIR ?? ""}|${process.env.PI_MODEL_ROUTING_PATH ?? ""}`;
  const cacheKey = `${source}:${path.resolve(dir)}`;
  const now = Date.now();
  const cached = agentDirCache.get(cacheKey);
  if (cached) {
    agentDirCache.delete(cacheKey);
    agentDirCache.set(cacheKey, cached);
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const mdEntries = entries
    .filter((e) => !e.isDirectory() && e.name.endsWith(".md"))
    .sort((a, b) => a.name.localeCompare(b.name));
  const currentStats: AgentFileStat[] = [];
  for (const entry of mdEntries) {
    if (currentStats.length >= MAX_AGENTS_PER_DIR) break;
    try {
      const candidatePath = path.join(dir, entry.name);
      const realPath = fs.realpathSync(candidatePath);
      if (!isSafeAgentRealPath(realPath)) continue;
      const st = fs.statSync(realPath, { bigint: true });
      if (!st.isFile() || st.size > MAX_AGENT_MD_BYTES_BIGINT) continue;
      currentStats.push({
        name: entry.name,
        realPath,
        ino: st.ino,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        size: st.size,
      });
    } catch {
      // Skip unreadable stat, symlink loop, or broken symlink
    }
  }

  if (
    cached &&
    now - cached.cachedAt < AGENT_DIR_CACHE_TTL_MS &&
    cached.dirMtimeNs === dirStat.mtimeNs &&
    cached.envKey === envKey &&
    cached.verifiedFingerprint === verifiedFingerprint &&
    cached.fileStats.length === currentStats.length &&
    cached.fileStats.every(
      (s, i) =>
        s.name === currentStats[i].name &&
        s.ino === currentStats[i].ino &&
        s.mtimeNs === currentStats[i].mtimeNs &&
        s.ctimeNs === currentStats[i].ctimeNs &&
        s.size === currentStats[i].size,
    )
  ) {
    return cloneAgents(cached.agents);
  }

  const routing = loadModelRoutingJson();
  const agents: AgentConfig[] = [];
  const refreshedStats: Array<{ name: string; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }> = [];
  let dirTotalBytes = 0;
  for (const st of currentStats) {
    if (agents.length >= MAX_AGENTS_PER_DIR) break;
    const filePath = path.join(dir, st.name);
    try {
      const loaded = readBoundedAgentFile(filePath);
      if (!loaded) continue;
      if (dirTotalBytes + loaded.byteLength > MAX_DIR_TOTAL_BYTES) continue;
      dirTotalBytes += loaded.byteLength;
      refreshedStats.push({
        name: st.name,
        ino: loaded.ino,
        mtimeNs: loaded.mtimeNs,
        ctimeNs: loaded.ctimeNs,
        size: loaded.size,
      });
      const { frontmatter, body } = parseFrontmatter(loaded.content);
      const rawName = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
      if (rawName && INVALID_AGENT_NAME_RE.test(rawName)) continue;
      const name = rawName || path.basename(st.name, ".md");
      const description =
        typeof frontmatter.description === "string" && frontmatter.description.trim()
          ? frontmatter.description
          : "Specialized subagent";
      let tools: string[] | undefined;
      if (Array.isArray(frontmatter.tools) || typeof frontmatter.tools === "string") {
        tools = mapToolNames(frontmatter.tools);
      }

      const effort =
        typeof frontmatter.effort === "string" && frontmatter.effort.trim()
          ? frontmatter.effort.trim().toLowerCase()
          : undefined;
      const modelStr =
        typeof frontmatter.model === "string" && frontmatter.model.trim()
          ? frontmatter.model.trim()
          : undefined;
      let resolvedModel: string | undefined;
      if (isValidRoleRef(modelStr)) {
        resolvedModel = modelStr;
      } else {
        const unchecked = resolveModelTierUnchecked(
          modelStr,
          { tools, prompt: `${description} ${body.trim()}` },
          routing,
        );
        resolvedModel = pickVerified(unchecked, verified);
      }

      agents.push({
        name,
        description,
        tools,
        model: resolvedModel,
        modelTier: modelStr,
        effort,
        systemPrompt: body.trim(),
        source,
        filePath,
      });
    } catch {
      // Skip unreadable files
    }
  }

  agentDirCache.delete(cacheKey);
  while (agentDirCache.size >= MAX_AGENT_DIR_CACHE_ENTRIES) {
    const oldest = agentDirCache.keys().next().value;
    if (oldest === undefined) break;
    agentDirCache.delete(oldest);
  }
  agentDirCache.set(cacheKey, {
    cachedAt: now,
    dirMtimeNs: dirStat.mtimeNs,
    fileStats: refreshedStats,
    envKey,
    verifiedFingerprint,
    agents,
  });
  return cloneAgents(agents);
}

export function loadAgentsFromDirForTest(dir: string, source: "user" | "project"): AgentConfig[] {
  return loadAgentsFromDir(dir, source);
}

export function discoverAgents(cwd: string): AgentConfig[] {
  const homeDir = process.env.HOME || os.homedir();
  const userAgentDir = path.join(homeDir, ".pi", "agent", "agents");
  const projectAgentDir = path.join(cwd, ".pi", "agents");

  const userAgents = loadAgentsFromDir(userAgentDir, "user");
  const projectAgents = loadAgentsFromDir(projectAgentDir, "project");

  const map = new Map<string, AgentConfig>();
  for (const a of userAgents) map.set(a.name, a);
  for (const a of projectAgents) map.set(a.name, a);
  return Array.from(map.values());
}
