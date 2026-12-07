/**
 * Time-to-Stop-and-Remind (TTSR) Rule Parser & Matcher Core
 *
 * Parses `~/.pi/agent/rules/*-ttsr.md` frontmatter (`globs`, `condition`,
 * `scope`, `interruptMode`, `repeatMode`) and evaluates tool calls / stream text.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface TtsrRule {
  name: string;
  description: string;
  globs: string[];
  conditions: RegExp[];
  scopes: Array<{ tool: string; fileGlob?: string }>;
  interruptMode: "tool-only" | "stream-and-tool";
  repeatMode: "after-gap" | "once" | "always";
  body: string;
}

export interface TtsrRuntimeState {
  lastFiredTurn: Map<string, number>;
}

export interface TtsrRuleCapabilities {
  hasStreamRules: boolean;
  hasEditRules: boolean;
  hasWriteRules: boolean;
  hasEditOrWriteRules: boolean;
}

export function summarizeTtsrRuleCapabilities(rules: readonly TtsrRule[]): TtsrRuleCapabilities {
  const hasStreamRules = rules.some((r) => r.interruptMode !== "tool-only");
  const hasEditRules = rules.some((r) => r.scopes.length === 0 || r.scopes.some((s) => s.tool === "edit"));
  const hasWriteRules = rules.some((r) => r.scopes.length === 0 || r.scopes.some((s) => s.tool === "write"));
  return {
    hasStreamRules,
    hasEditRules,
    hasWriteRules,
    hasEditOrWriteRules: hasEditRules || hasWriteRules,
  };
}

export function hasToolRulesFor(
  caps: Pick<TtsrRuleCapabilities, "hasEditRules" | "hasWriteRules">,
  toolName: string,
): boolean {
  if (toolName === "edit") return caps.hasEditRules;
  if (toolName === "write") return caps.hasWriteRules;
  return false;
}

export function createTtsrState(): TtsrRuntimeState {
  return { lastFiredTurn: new Map() };
}

const MAX_GLOB_CACHE = 512;
const MAX_TTSR_RULE_BYTES = 512 * 1024;
const RULE_READ_CHUNK_BYTES = 16 * 1024;
const RULE_OPEN_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

const GLOB_META_RE = /[.+^${}()|[\]\\]/;
const BACKSLASH_RE = /\\/g;
const LEADING_SLASHES_RE = /^\/+/;
const OUTER_QUOTES_RE = /^["']|["']$/g;
const SCOPE_EXPR_RE = /^tool:([a-zA-Z0-9_-]+)(?:\(([^)]+)\))?$/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/;
const NEWLINE_SPLIT_RE = /\r?\n/;
const LIST_ITEM_RE = /^\s+-\s+(.*)$/;
const ESCAPED_BACKSLASH_RE = /\\\\/g;
const ESCAPED_QUOTE_RE = /\\"/g;
const FRONTMATTER_KV_RE = /^([a-zA-Z0-9_-]+):\s*(.*)$/;
const TTSR_SUFFIX_RE = /-ttsr\.md$/;

const globRegexCache = new Map<string, RegExp>();

export function clearTtsrGlobCache(): void {
  globRegexCache.clear();
}

export function getTtsrGlobCacheSize(): number {
  return globRegexCache.size;
}

function globToRegex(glob: string): RegExp {
  const cached = globRegexCache.get(glob);
  if (cached) {
    globRegexCache.delete(glob);
    globRegexCache.set(glob, cached);
    return cached;
  }
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        out += "(?:[^/]+/)*";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += ".";
    } else if (GLOB_META_RE.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  const re = new RegExp(`${out}$`);
  if (globRegexCache.size >= MAX_GLOB_CACHE) {
    const oldest = globRegexCache.keys().next().value;
    if (oldest !== undefined) globRegexCache.delete(oldest);
  }
  globRegexCache.set(glob, re);
  return re;
}

function matchesNormalizedGlob(
  norm: string,
  base: string,
  stripped: string,
  glob: string,
): boolean {
  const re = globToRegex(glob);
  return re.test(norm) || re.test(base) || (glob.startsWith("**/") && re.test(stripped));
}

export function matchesGlobList(filePath: string, globs: string[]): boolean {
  if (globs.length === 0) return true;
  const norm = filePath.replace(BACKSLASH_RE, "/");
  const base = path.posix.basename(norm);
  const stripped = norm.replace(LEADING_SLASHES_RE, "");
  for (let i = 0; i < globs.length; i++) {
    if (matchesNormalizedGlob(norm, base, stripped, globs[i])) return true;
  }
  return false;
}

function parseScopes(raw: string): Array<{ tool: string; fileGlob?: string }> {
  const out: Array<{ tool: string; fileGlob?: string }> = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim().replace(OUTER_QUOTES_RE, "");
    const m = SCOPE_EXPR_RE.exec(trimmed);
    if (m) {
      out.push({ tool: m[1], fileGlob: m[2] });
    }
  }
  return out;
}

function parseInlineOrScalarList(raw: string): string[] {
  const t = raw.trim();
  if (!t) return [];
  if (t.startsWith("[") && t.endsWith("]")) {
    try {
      const parsed = JSON.parse(t);
      if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
    } catch {
      return t
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(OUTER_QUOTES_RE, ""))
        .filter(Boolean);
    }
  }
  const unquoted = t.replace(OUTER_QUOTES_RE, "");
  return unquoted ? [unquoted] : [];
}

export function parseTtsrRuleMarkdown(markdown: string, fallbackName = "ttsr-rule"): TtsrRule | null {
  const m = FRONTMATTER_RE.exec(markdown);
  if (!m) return null;

  const fm = m[1];
  const body = m[2].trim();
  const lines = fm.split(NEWLINE_SPLIT_RE);

  let name = fallbackName;
  let description = "";
  const globs: string[] = [];
  const conditionStrings: string[] = [];
  let scopeRaw = "";
  let interruptMode: "tool-only" | "stream-and-tool" = "tool-only";
  let repeatMode: "after-gap" | "once" | "always" = "after-gap";

  let activeList: "globs" | "condition" | null = null;
  for (const line of lines) {
    const listItem = LIST_ITEM_RE.exec(line);
    if (listItem && activeList) {
      let val = listItem[1].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1).replace(ESCAPED_BACKSLASH_RE, "\\").replace(ESCAPED_QUOTE_RE, '"');
      }
      if (activeList === "globs") globs.push(val);
      else conditionStrings.push(val);
      continue;
    }

    activeList = null;
    const kv = FRONTMATTER_KV_RE.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim().replace(OUTER_QUOTES_RE, "");
    if (key === "name" && val) name = val;
    else if (key === "description") description = val;
    else if (key === "globs") {
      if (val === "") activeList = "globs";
      else globs.push(...parseInlineOrScalarList(kv[2]));
    } else if (key === "condition") {
      if (val === "") activeList = "condition";
      else conditionStrings.push(...parseInlineOrScalarList(kv[2]));
    } else if (key === "scope") scopeRaw = val;
    else if (key === "interruptMode" && (val === "tool-only" || val === "stream-and-tool")) interruptMode = val;
    else if (key === "repeatMode" && (val === "after-gap" || val === "once" || val === "always")) repeatMode = val;
  }

  const conditions: RegExp[] = [];
  for (const c of conditionStrings) {
    try {
      conditions.push(new RegExp(c));
    } catch {
      // Skip invalid regex safely.
    }
  }
  if (conditions.length === 0) return null;

  return {
    name,
    description,
    globs,
    conditions,
    scopes: parseScopes(scopeRaw),
    interruptMode,
    repeatMode,
    body,
  };
}

function readRegularRuleFile(fullPath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(fullPath, RULE_OPEN_FLAGS);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_TTSR_RULE_BYTES) {
      return null;
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (true) {
      const remaining = MAX_TTSR_RULE_BYTES - totalBytes;
      const toRead = remaining > 0 ? Math.min(RULE_READ_CHUNK_BYTES, remaining + 1) : 1;
      const chunk = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > MAX_TTSR_RULE_BYTES) {
        return null;
      }
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, totalBytes).toString("utf-8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

export function loadTtsrRules(rulesDirs: string[]): TtsrRule[] {
  const rules: TtsrRule[] = [];
  const seenNames = new Set<string>();
  for (const dir of rulesDirs) {
    if (!dir) continue;
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith("-ttsr.md")).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      const content = readRegularRuleFile(path.join(dir, file));
      if (!content) continue;
      const parsed = parseTtsrRuleMarkdown(content, file.replace(TTSR_SUFFIX_RE, ""));
      if (parsed && !seenNames.has(parsed.name)) {
        seenNames.add(parsed.name);
        rules.push(parsed);
      }
    }
  }
  return rules;
}

export function defaultTtsrRuleDirs(cwd: string, home = process.env.HOME || os.homedir()): string[] {
  return [
    path.join(cwd, ".pi", "rules"),
    path.join(home, ".pi", "agent", "rules"),
    path.join(cwd, "agent", "rules"),
  ];
}

function canFire(rule: TtsrRule, state: TtsrRuntimeState, turnIndex: number): boolean {
  const prev = state.lastFiredTurn.get(rule.name);
  if (prev === undefined) return true;
  if (rule.repeatMode === "once") return false;
  if (rule.repeatMode === "after-gap") return turnIndex - prev >= 2;
  return true;
}

export function evaluateTtsrToolCall(
  rules: TtsrRule[],
  toolName: string,
  filePath: string,
  content: string,
  state: TtsrRuntimeState,
  turnIndex: number,
): { matched: TtsrRule; pattern: string } | null {
  if (!content || rules.length === 0) return null;
  const norm = filePath.replace(BACKSLASH_RE, "/");
  const base = path.posix.basename(norm);
  const stripped = norm.replace(LEADING_SLASHES_RE, "");
  for (const rule of rules) {
    if (!canFire(rule, state, turnIndex)) continue;
    if (rule.scopes.length > 0) {
      let scopeMatch = false;
      for (const s of rule.scopes) {
        if (s.tool === toolName && (!s.fileGlob || matchesNormalizedGlob(norm, base, stripped, s.fileGlob))) {
          scopeMatch = true;
          break;
        }
      }
      if (!scopeMatch) continue;
    }
    if (rule.globs.length > 0) {
      let globMatch = false;
      for (const g of rule.globs) {
        if (matchesNormalizedGlob(norm, base, stripped, g)) {
          globMatch = true;
          break;
        }
      }
      if (!globMatch) continue;
    }
    for (const re of rule.conditions) {
      if (re.test(content)) {
        state.lastFiredTurn.set(rule.name, turnIndex);
        return { matched: rule, pattern: re.source };
      }
    }
  }
  return null;
}

export function evaluateTtsrText(
  rules: TtsrRule[],
  text: string,
  state: TtsrRuntimeState,
  turnIndex: number,
): { matched: TtsrRule; pattern: string } | null {
  if (!text) return null;
  for (const rule of rules) {
    if (rule.interruptMode === "tool-only") continue;
    if (!canFire(rule, state, turnIndex)) continue;
    for (const re of rule.conditions) {
      if (re.test(text)) {
        state.lastFiredTurn.set(rule.name, turnIndex);
        return { matched: rule, pattern: re.source };
      }
    }
  }
  return null;
}
