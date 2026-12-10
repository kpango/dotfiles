import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "./fs-atomic";
import type { DesignTreeNode, InterviewSession } from "./grill-elicitation-core";
import {
  detectUnifiedSpecAnchor,
  formatMastAlignmentBlock,
  MAX_CONTEXT_BYTES,
  MAX_CONTEXT_CACHE_ENTRIES,
  parseContextMd,
  sanitizePromptData,
  type ContextDecision,
  type ContextSnapshot,
  type UnifiedSpecAnchor,
} from "./mission-bridge";


export interface LensReviewFinding {
  lens: string;
  severity: "blocker" | "warning" | "note";
  message: string;
  lineSnippet?: string;
  reproEvidence?: string;
}

const REVIEW_LENSES = [
  "security",
  "architecture",
  "perf-simd",
  "code-quality",
  "docs-comment",
  "systems-lang",
  "shell-config",
  "infra-config",
] as const;

const HEURISTIC_LENSES: ReadonlySet<string> = new Set([
  "security",
  "perf-simd",
  "code-quality",
  "docs-comment",
  "systems-lang",
  "shell-config",
]);

const DIFF_B_PREFIX_RE = /^b\//;
const DIFF_HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const DIFF_GIT_HEADER_RE = /^diff --git a\/(.+?) b\/(.+)$/;

const LENS_SECRET_ASSIGN_RE =
  /(?:["']?(?:api[_-]?key|secret|password|private_key|bearer)["']?)\s*[:=]\s*["'][^"']+["']/i;
const HEURISTIC_SECRET_ASSIGN_RE = /(?:api[_-]?key|secret|password|bearer)\s*[:=]/i;
const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PROVIDER_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/;
const INVARIANT_VIOLATION_RE = /\.pb\.go|\bpanic\s*\(|\blog\.Fatal\w*\s*\(|\b_\s*=\s*err\b/;

const GO_GOROUTINE_RE = /\bgo\s+func\s*\(/;
const GO_CANCEL_HINT_RE = /\b(?:ctx|done|stop|cancel)\b/;
const CLONE_CALL_RE = /\.Clone\(\)|\.clone\(\)/;
const LOOP_CONSTRUCT_RE = /\b(?:for|while)\b|\bloop\s*\{|\brange\b|\.(?:forEach|map)\s*\(/;
const CODE_MARKER_RE = /\/\/\s*TODO|\/\/\s*FIXME|\/\/\s*HACK/;
const AGENT_SYMLINK_RE = /(?:ln\s+-s|symlink)\s+.*agent\//;
const HOME_VAR_RE = /\$HOME/;
const GENERATED_CODE_HEADER_RE = /\/\/\s*Generated\s+code\b/;

const CONFIDENCE_SCORE_RE = /\b(?:authorConfidence|selfScore|confidence)\s*[:=]\s*[0-9.]+%?/gi;
const REGEX_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
const FILE_LINE_EVIDENCE_RE = /(?:^|[\s(`"'])([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+:\d+)\b/g;

const VACUOUS_CMD_PREFIX_RE = /^(?:true|:|exit\s+0|echo\b|skip\b)/i;
const VACUOUS_CMD_SUFFIX_RE = /(?:\|\||;|&&|\|)\s*(?:true|:|exit\s+0)\s*$/i;
const VACUOUS_PIPE_SINK_RE = /\|\s*(?:true|:|exit\s+0)(?:\s*[;&|)]|$)/i;
const VACUOUS_SKIP_FLAG_RE = /--(?:skip-tests|pass-with-no-tests|passWithNoTests)\b/i;
const VACUOUS_GO_EMPTY_RUN_RE = /\bgo\s+test\b[^\n]*-run\s*=?\s*['"]?(?:\^\$|nonexistent)['"]?/i;
const VACUOUS_BUN_EMPTY_FILTER_RE = /\bbun\s+test\b[^\n]*(?:-t|--test-name-pattern)(?:\s+|=)(?:['"]?\^\$['"]?|""|'')/i;
const VACUOUS_PYTEST_EMPTY_FILTER_RE = /\bpytest\b[^\n]*(?:-k(?:\s+|=)(?:['"]?(?:nonexistent|nothing|none|\^\$)['"]?|""|'')|--collect-only\b)/i;
const VACUOUS_JS_EMPTY_FILTER_RE = /\b(?:vitest|jest)\b[^\n]*(?:-t|--testNamePattern)(?:\s+|=)(?:['"]?(?:\^\$|nonexistent)['"]?|""|'')/i;
const VACUOUS_CARGO_LIST_RE = /\bcargo\s+test\b[^\n]*--list\b/i;

const LEADING_DOT_SLASH_RE = /^\.\//;
const TEST_FILE_SUFFIX_RE = /\.(test|spec)\.[^.]+$/i;
const GO_TEST_SUFFIX_RE = /_test$/i;
const FILE_EXT_RE = /\.[^.]+$/;
const TEST_FIXTURE_PATH_RE = /(?:^|\/)__fixtures__\/|\.(?:test|spec)\.[^./]+$|_test\.go$/i;
const HASH_COMMENT_FILE_RE = /\.(?:sh|bash|zsh|py|rb|ya?ml|toml|nix)$|(?:^|\/)Makefile(?:\.[^/]+)?$/i;

const REFUSAL_PATTERNS_RE =
  /^\s*(?:i(?:'m| am)\s+(?:sorry|unable)|i\s+cannot\s+(?:assist|comply|review|fulfill|complete)|as\s+an\s+ai\b)/i;

const ALLOWED_MODEL_VOTE_KEYS = new Set([
  "modelName",
  "verdict",
  "rationale",
  "concerns",
  "heuristic",
  "reproEvidence",
  "confidence",
]);

const ALLOWED_LENS_FINDING_KEYS = new Set([
  "lens",
  "severity",
  "message",
  "lineSnippet",
  "reproEvidence",
]);

const MAX_QUALITY_CACHE_ENTRIES = 64;
const MAX_CACHED_DIFF_BYTES = 2 * 1024 * 1024;
const qualityDiffCache = new Map<string, LensReviewFinding[]>();

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

export function validateLensFinding(input: unknown): ValidationResult<LensReviewFinding> {
  if (!isPlainRecord(input)) {
    return { ok: false, error: "LensReviewFinding must be a plain object" };
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_LENS_FINDING_KEYS.has(key)) {
      return { ok: false, error: `Unexpected LensReviewFinding key: ${key}` };
    }
  }
  if (typeof input.lens !== "string" || !(REVIEW_LENSES as readonly string[]).includes(input.lens)) {
    return { ok: false, error: "Invalid lens" };
  }
  if (input.severity !== "blocker" && input.severity !== "warning" && input.severity !== "note") {
    return { ok: false, error: "Invalid severity" };
  }
  if (typeof input.message !== "string" || input.message.trim().length === 0 || REFUSAL_PATTERNS_RE.test(input.message)) {
    return { ok: false, error: "Invalid message" };
  }
  if (input.lineSnippet !== undefined && typeof input.lineSnippet !== "string") {
    return { ok: false, error: "lineSnippet must be a string" };
  }
  if (input.reproEvidence !== undefined && (typeof input.reproEvidence !== "string" || input.reproEvidence.trim().length === 0)) {
    return { ok: false, error: "reproEvidence must be a non-empty string" };
  }
  if (input.severity === "blocker" && (typeof input.reproEvidence !== "string" || input.reproEvidence.trim().length === 0)) {
    return { ok: false, error: "Blocker finding requires non-empty reproEvidence" };
  }
  const value: LensReviewFinding = {
    lens: input.lens,
    severity: input.severity,
    message: input.message,
  };
  if (input.lineSnippet !== undefined) value.lineSnippet = input.lineSnippet;
  if (input.reproEvidence !== undefined) value.reproEvidence = input.reproEvidence;
  return { ok: true, value };
}

export function validateModelVote(input: unknown): ValidationResult<ModelVote> {
  if (!isPlainRecord(input)) {
    return { ok: false, error: "ModelVote must be a plain object" };
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_MODEL_VOTE_KEYS.has(key)) {
      return { ok: false, error: `Unexpected ModelVote key: ${key}` };
    }
  }
  if (typeof input.modelName !== "string" || input.modelName.trim().length === 0) {
    return { ok: false, error: "modelName must be a non-empty string" };
  }
  if (input.verdict !== "PASS" && input.verdict !== "FAIL") {
    return { ok: false, error: "verdict must be PASS or FAIL" };
  }
  if (typeof input.rationale !== "string" || input.rationale.trim().length === 0) {
    return { ok: false, error: "rationale must be a non-empty string" };
  }
  if (REFUSAL_PATTERNS_RE.test(input.rationale)) {
    return { ok: false, error: "rationale contains model refusal" };
  }
  if (input.concerns !== undefined && !isNonEmptyStringArray(input.concerns)) {
    return { ok: false, error: "concerns must be an array of non-empty strings" };
  }
  if (input.heuristic !== undefined && typeof input.heuristic !== "boolean") {
    return { ok: false, error: "heuristic must be a boolean" };
  }
  if (input.reproEvidence !== undefined) {
    const validStr = typeof input.reproEvidence === "string" && input.reproEvidence.trim().length > 0;
    const validArr = isNonEmptyStringArray(input.reproEvidence);
    if (!validStr && !validArr) {
      return { ok: false, error: "reproEvidence must be a non-empty string or string[]" };
    }
  }
  if (
    input.confidence !== undefined &&
    (typeof input.confidence !== "number" || !Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1)
  ) {
    return { ok: false, error: "confidence must be a finite number in [0, 1]" };
  }
  if (input.verdict === "FAIL") {
    const hasConcerns = Array.isArray(input.concerns) && input.concerns.length > 0;
    const hasEvidence =
      (typeof input.reproEvidence === "string" && input.reproEvidence.trim().length > 0) ||
      (Array.isArray(input.reproEvidence) && input.reproEvidence.length > 0);
    if (!hasConcerns && !hasEvidence) {
      return { ok: false, error: "FAIL verdict requires non-empty concerns or reproEvidence" };
    }
  }
  const value: ModelVote = {
    modelName: input.modelName,
    verdict: input.verdict,
    rationale: input.rationale,
  };
  if (input.concerns !== undefined) value.concerns = [...input.concerns];
  if (input.heuristic !== undefined) value.heuristic = input.heuristic;
  if (input.reproEvidence !== undefined) {
    value.reproEvidence = Array.isArray(input.reproEvidence) ? [...input.reproEvidence] : (input.reproEvidence as string);
  }
  if (input.confidence !== undefined) value.confidence = input.confidence;
  return { ok: true, value };
}

export function parseModelVoteJson(
  raw: string,
  opts?: { modelName?: string; truncated?: boolean; finishReason?: string },
): { ok: true; vote: ModelVote } | { ok: false; error: string; vote: ModelVote } {
  const fallbackModel = opts?.modelName?.trim() || "unknown";
  const failClosed = (error: string): { ok: false; error: string; vote: ModelVote } => ({
    ok: false,
    error,
    vote: {
      modelName: fallbackModel,
      verdict: "FAIL",
      rationale: `Fail-closed vote rejection: ${error}`,
      concerns: [error],
    },
  });

  if (opts?.truncated) {
    return failClosed("Truncated model response");
  }
  if (
    opts?.finishReason === "length" ||
    opts?.finishReason === "max_tokens" ||
    opts?.finishReason === "content_filter"
  ) {
    return failClosed(`Incomplete finishReason: ${opts.finishReason}`);
  }
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return failClosed("Empty model vote payload");
  }
  let text = raw.trim();
  if (text.startsWith("```") && text.endsWith("```")) {
    const firstNl = text.indexOf("\n");
    if (firstNl !== -1 && text.length - 3 > firstNl + 1) {
      text = text.slice(firstNl + 1, -3).trim();
    }
  }
  if (REFUSAL_PATTERNS_RE.test(text)) {
    return failClosed("Model refusal payload");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err: any) {
    return failClosed(`Invalid JSON: ${err?.message || "parse error"}`);
  }
  const checked = validateModelVote(parsed);
  if (!checked.ok) {
    return failClosed(checked.error);
  }
  return { ok: true, vote: checked.value };
}

export function clearQualityCacheForTest(): void {
  qualityDiffCache.clear();
}

export function getQualityCacheSizeForTest(): number {
  return qualityDiffCache.size;
}

function hashDiff(diff: string): string {
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  return createHash("sha256").update(diff).digest("hex");
}

function isTestOrFixtureFile(filePath: string): boolean {
  return filePath.length > 0 && TEST_FIXTURE_PATH_RE.test(filePath);
}

function allowsHashComments(filePath: string): boolean {
  return filePath.length > 0 && HASH_COMMENT_FILE_RE.test(filePath);
}

function stripCommentsAndStrings(
  line: string,
  inBlockComment: boolean,
  hashCommentAllowed: boolean,
  isGoFile = false,
): { code: string; inBlockComment: boolean } {
  let out = "";
  let inBlock = inBlockComment;
  let quote: string | null = null;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inBlock) {
      if (ch === "*" && line[i + 1] === "/") {
        inBlock = false;
        out += " ";
        i++;
      }
      continue;
    }
    if (quote !== null) {
      if (ch === "\\" && !(isGoFile && quote === "`")) {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += " ";
      }
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") {
      break;
    }
    if (ch === "/" && line[i + 1] === "*") {
      inBlock = true;
      out += " ";
      i++;
      continue;
    }
    if (hashCommentAllowed && ch === "#") {
      break;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += " ";
      continue;
    }
    out += ch;
  }

  return { code: out, inBlockComment: inBlock };
}

function countBraceDelta(code: string): number {
  let delta = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "{") delta++;
    else if (code[i] === "}") delta--;
  }
  return delta;
}

export interface TouchedConfigFlags {
  proto: string[];
  makefile: string[];
  nix: string[];
  systemd: string[];
  allFlagged: string[];
}

export function extractDiffFiles(diff: string): string[] {
  const files = new Set<string>();
  forEachLine(diff, (line) => {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      if (p && p !== "/dev/null") {
        files.add(p.replace(DIFF_B_PREFIX_RE, ""));
      }
    } else if (line.startsWith("diff --git ")) {
      const m = line.match(DIFF_GIT_HEADER_RE);
      if (m && m[2]) {
        files.add(m[2]);
      }
    }
  });
  return Array.from(files);
}

export function classifyTouchedConfigFiles(diffOrFiles: string | string[]): TouchedConfigFlags {
  const files = typeof diffOrFiles === "string" ? extractDiffFiles(diffOrFiles) : diffOrFiles;
  const proto: string[] = [];
  const makefile: string[] = [];
  const nix: string[] = [];
  const systemd: string[] = [];
  const allFlagged: string[] = [];

  for (const raw of files) {
    const f = raw.replaceAll("\\", "/").replace(LEADING_DOT_SLASH_RE, "");
    const base = path.posix.basename(f);
    let matched = false;
    if (f.endsWith(".proto")) {
      proto.push(f);
      matched = true;
    }
    if (base === "Makefile" || base.startsWith("Makefile.") || f.startsWith("Makefile.d/") || f.includes("/Makefile.d/")) {
      makefile.push(f);
      matched = true;
    }
    if (f.endsWith(".nix")) {
      nix.push(f);
      matched = true;
    }
    if (f.startsWith("systemd/") || f.includes("/systemd/")) {
      systemd.push(f);
      matched = true;
    }
    if (matched) allFlagged.push(f);
  }

  return { proto, makefile, nix, systemd, allFlagged };
}

export function forEachLine(text: string, fn: (line: string) => void): void {
  let start = 0;
  while (true) {
    const nl = text.indexOf("\n", start);
    let end = nl === -1 ? text.length : nl;
    // Strip trailing \r only before \n so EOF standalone \r matches split(/\r?\n/) identically.
    if (nl !== -1 && end > start && text.charCodeAt(end - 1) === 13) end--;
    fn(text.slice(start, end));
    if (nl === -1) return;
    start = nl + 1;
  }
}

export function countLinesStreaming(text: string): number {
  let count = 0;
  forEachLine(text, () => {
    count++;
  });
  return count;
}

export function evaluateDiffLenses(diff: string): LensReviewFinding[] {
  if (!diff || !diff.trim()) return [];

  const canCache = diff.length <= MAX_CACHED_DIFF_BYTES;
  let cacheKey = "";
  if (canCache) {
    cacheKey = hashDiff(diff);
    const cached = qualityDiffCache.get(cacheKey);
    if (cached) {
      qualityDiffCache.delete(cacheKey);
      qualityDiffCache.set(cacheKey, cached);
      return cached.map((f) => ({ ...f }));
    }
  }

  const orderedFindings: Array<{ order: number; finding: LensReviewFinding }> = [];
  let nextOrder = 0;
  let currentFile = "";
  let currentLine = 0;
  let braceDepth = 0;
  let inBlockComment = false;
  let loopStack: number[] = [];
  let pyLoopIndents: number[] = [];
  let pendingLoopHeader = false;
  let activeGoroutines: Array<{
    reproEvidence: string;
    lineSnippet: string;
    localDepth: number;
    hasCancel: boolean;
    order: number;
  }> = [];

  const flushPendingGoroutines = () => {
    for (const g of activeGoroutines) {
      if (!g.hasCancel) {
        orderedFindings.push({
          order: g.order,
          finding: {
            lens: "systems-lang",
            severity: "warning",
            message: "Goroutine spawned without visible context cancellation channel (potential goroutine leak).",
            lineSnippet: g.lineSnippet,
            reproEvidence: g.reproEvidence,
          },
        });
      }
    }
    activeGoroutines = [];
  };

  const resetHunkContext = () => {
    flushPendingGoroutines();
    braceDepth = 0;
    inBlockComment = false;
    loopStack = [];
    pyLoopIndents = [];
    pendingLoopHeader = false;
  };

  forEachLine(diff, (line) => {
    if (line.startsWith("diff --git ")) {
      resetHunkContext();
      const m = line.match(DIFF_GIT_HEADER_RE);
      if (m && m[2]) currentFile = m[2];
      return;
    }
    if (line.startsWith("+++ ")) {
      resetHunkContext();
      const rawPath = line.slice(4).trim();
      currentFile = rawPath === "/dev/null" ? "" : rawPath.replace(DIFF_B_PREFIX_RE, "");
      return;
    }
    const hunkMatch = line.match(DIFF_HUNK_HEADER_RE);
    if (hunkMatch) {
      resetHunkContext();
      currentLine = parseInt(hunkMatch[1], 10);
      return;
    }
    if (line.startsWith("---") || line.startsWith("index ")) {
      return;
    }
    if (line.startsWith("-")) {
      return;
    }

    const isAdded = line.startsWith("+");
    if (!isAdded && !line.startsWith(" ") && currentLine === 0 && activeGoroutines.length === 0 && loopStack.length === 0) {
      return;
    }

    const lineNo = currentLine > 0 ? currentLine : 1;
    if (currentLine > 0) currentLine++;

    const rawContent = isAdded ? line.substring(1) : line.startsWith(" ") ? line.substring(1) : line;
    const isGo = currentFile === "" || currentFile.endsWith(".go");
    const isPy = currentFile.endsWith(".py");
    const stripped = stripCommentsAndStrings(rawContent, inBlockComment, allowsHashComments(currentFile), isGo);
    inBlockComment = stripped.inBlockComment;
    const codeOnly = stripped.code;

    // Update enclosing goroutines on non-deleted lines while brace depth > 0.
    if (activeGoroutines.length > 0) {
      const hasCancelOnLine = GO_CANCEL_HINT_RE.test(codeOnly);
      const delta = countBraceDelta(codeOnly);
      const remaining: typeof activeGoroutines = [];
      for (const g of activeGoroutines) {
        if (hasCancelOnLine) g.hasCancel = true;
        g.localDepth += delta;
        if (g.localDepth <= 0) {
          if (!g.hasCancel) {
            orderedFindings.push({
              order: g.order,
              finding: {
                lens: "systems-lang",
                severity: "warning",
                message: "Goroutine spawned without visible context cancellation channel (potential goroutine leak).",
                lineSnippet: g.lineSnippet,
                reproEvidence: g.reproEvidence,
              },
            });
          }
        } else {
          remaining.push(g);
        }
      }
      activeGoroutines = remaining;
    }

    if (isPy && codeOnly.trim().length > 0) {
      const indent = rawContent.length - rawContent.trimStart().length;
      while (pyLoopIndents.length > 0 && indent <= pyLoopIndents[pyLoopIndents.length - 1]) {
        pyLoopIndents.pop();
      }
    }

    const hadPendingLoop = pendingLoopHeader;
    if (codeOnly.trim().length > 0) {
      pendingLoopHeader = false;
    }

    const lineStartsLoop = LOOP_CONSTRUCT_RE.test(codeOnly);
    const inEnclosingLoop = loopStack.length > 0 || pyLoopIndents.length > 0 || hadPendingLoop;
    const reproEvidence = currentFile ? `${currentFile}:${lineNo}` : `diff-line:${lineNo}`;

    if (isAdded) {
      const isFixture = isTestOrFixtureFile(currentFile);
      if (
        (!isFixture && LENS_SECRET_ASSIGN_RE.test(rawContent)) ||
        PRIVATE_KEY_HEADER_RE.test(rawContent) ||
        PROVIDER_TOKEN_RE.test(rawContent)
      ) {
        orderedFindings.push({
          order: nextOrder++,
          finding: {
            lens: "security",
            severity: "blocker",
            message: "Potential plaintext credential / secret detected in diff.",
            lineSnippet: rawContent.trim(),
            reproEvidence,
          },
        });
      }

      if (isGo) {
        const goMatch = GO_GOROUTINE_RE.exec(codeOnly);
        if (goMatch) {
          const sameLineCancel = GO_CANCEL_HINT_RE.test(codeOnly);
          let localDepth = 0;
          let sawOpen = false;
          let closedOnSameLine = false;
          for (let i = goMatch.index; i < codeOnly.length; i++) {
            if (codeOnly[i] === "{") {
              localDepth++;
              sawOpen = true;
            } else if (codeOnly[i] === "}" && sawOpen) {
              localDepth--;
              if (localDepth <= 0) {
                closedOnSameLine = true;
                break;
              }
            }
          }
          if (sawOpen && !closedOnSameLine && localDepth > 0) {
            activeGoroutines.push({
              reproEvidence,
              lineSnippet: rawContent.trim(),
              localDepth,
              hasCancel: sameLineCancel,
              order: nextOrder++,
            });
          } else if (!sameLineCancel) {
            orderedFindings.push({
              order: nextOrder++,
              finding: {
                lens: "systems-lang",
                severity: "warning",
                message: "Goroutine spawned without visible context cancellation channel (potential goroutine leak).",
                lineSnippet: rawContent.trim(),
                reproEvidence,
              },
            });
          }
        }
      }

      if (CLONE_CALL_RE.test(codeOnly) && (inEnclosingLoop || lineStartsLoop)) {
        orderedFindings.push({
          order: nextOrder++,
          finding: {
            lens: "perf-simd",
            severity: "warning",
            message: "Deep clone/copy detected within loop construct (potential hot-path allocation).",
            lineSnippet: rawContent.trim(),
            reproEvidence,
          },
        });
      }

      if (!isFixture && CODE_MARKER_RE.test(rawContent)) {
        orderedFindings.push({
          order: nextOrder++,
          finding: {
            lens: "code-quality",
            severity: "note",
            message: "TODO / FIXME / HACK marker introduced in code diff.",
            lineSnippet: rawContent.trim(),
            reproEvidence,
          },
        });
      }

      if (AGENT_SYMLINK_RE.test(rawContent) && !HOME_VAR_RE.test(rawContent)) {
        orderedFindings.push({
          order: nextOrder++,
          finding: {
            lens: "shell-config",
            severity: "blocker",
            message: "Possible repo-internal intermediate symlink detected (violates dotfiles SSoT rule).",
            lineSnippet: rawContent.trim(),
            reproEvidence,
          },
        });
      }

      if (GENERATED_CODE_HEADER_RE.test(rawContent)) {
        orderedFindings.push({
          order: nextOrder++,
          finding: {
            lens: "docs-comment",
            severity: "warning",
            message: "Generated code header added to editable source.",
            lineSnippet: rawContent.trim(),
            reproEvidence,
          },
        });
      }
    }

    if (isPy) {
      if (lineStartsLoop && codeOnly.trimEnd().endsWith(":")) {
        pyLoopIndents.push(rawContent.length - rawContent.trimStart().length);
      }
    } else {
      let needLoopOpen = lineStartsLoop || (hadPendingLoop && codeOnly.includes("{"));
      let sawOpenForLoop = false;
      for (let i = 0; i < codeOnly.length; i++) {
        if (codeOnly[i] === "{") {
          if (needLoopOpen) {
            loopStack.push(braceDepth);
            needLoopOpen = false;
            sawOpenForLoop = true;
          }
          braceDepth++;
        } else if (codeOnly[i] === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
          while (loopStack.length > 0 && loopStack[loopStack.length - 1] >= braceDepth) {
            loopStack.pop();
          }
        }
      }
      if (lineStartsLoop && !sawOpenForLoop && !codeOnly.includes(";")) {
        pendingLoopHeader = true;
      }
    }
  });

  flushPendingGoroutines();
  orderedFindings.sort((a, b) => a.order - b.order);
  const findings = orderedFindings.map((item) => item.finding);

  if (canCache) {
    if (qualityDiffCache.size >= MAX_QUALITY_CACHE_ENTRIES) {
      const oldest = qualityDiffCache.keys().next().value;
      if (oldest !== undefined) qualityDiffCache.delete(oldest);
    }
    qualityDiffCache.set(cacheKey, findings.map((f) => ({ ...f })));
  }

  return findings;
}

// ---------------------------------------------------------------------------
// Lane P: Bounded O_NOFOLLOW Context Contract Loader & Spec-to-Diff Drift Gate
// ---------------------------------------------------------------------------

export interface ContextPreMortem {
  id: string;
  likelihood: string;
  impact: string;
  failureMode: string;
  mitigation: string;
  anchoredTokens: string[];
}

export interface ContextEarsRule {
  id: string;
  polarity: "prohibition" | "requirement";
  clause: string;
  anchoredTokens: string[];
}

export interface ContextBoundaryRule {
  id: string;
  raw: string;
  from?: string;
  to?: string;
}

export interface ContextSpecContract {
  snapshot: ContextSnapshot;
  allDecisions: ContextDecision[];
  decisionForbiddenTokens: Record<string, string[]>;
  allNonGoals: string[];
  earsRules: ContextEarsRule[];
  boundaries: ContextBoundaryRule[];
  preMortems: ContextPreMortem[];
  testConstraints: string[];
  specHash: string;
}

export type SpecDriftCategory =
  | "decision"
  | "non-goal"
  | "ears"
  | "boundary"
  | "pre-mortem"
  | "clarity-gate"
  | "grill-sync"
  | "test-evidence";
export type SpecDriftStatus = "PASS" | "FAIL" | "WARN" | "N/A";

export interface SpecDriftCheck {
  specId: string;
  category: SpecDriftCategory;
  mastCategory: "MAST-i" | "MAST-ii" | "MAST-iii";
  status: SpecDriftStatus;
  severity: "blocker" | "warning" | "note";
  message: string;
  reproEvidence?: string;
  lineSnippet?: string;
  deterministic: true;
}

export interface SpecDriftEvaluation {
  contextDetected: boolean;
  specHash?: string;
  topic?: string;
  alignmentBlock?: string;
  checks: SpecDriftCheck[];
  blockers: number;
  warnings: number;
  passed: number;
  abstained: number;
  status: "PASS" | "CONDITIONAL" | "REJECTED" | "NO_CONTEXT";
}

interface BoundedContextCacheEntry {
  mtimeMs: number;
  size: number;
  ino: number;
  dev: number;
  contract: ContextSpecContract;
}

const MAX_SPEC_LINES = 4000;
const MAX_SPEC_LINE_CHARS = 2048;
const MAX_SPEC_DECISIONS = 24;
const MAX_SPEC_NON_GOALS = 16;
const MAX_SPEC_EARS = 16;
const MAX_SPEC_BOUNDARIES = 8;
const MAX_SPEC_PRE_MORTEMS = 12;
const MAX_SPEC_TEST_CONSTRAINTS = 8;
const MAX_SPEC_DRIFT_CACHE_ENTRIES = 64;
const MAX_SPEC_SNIPPET_CHARS = 200;

const contextContractCache = new Map<string, BoundedContextCacheEntry>();
const specDriftCache = new Map<string, SpecDriftEvaluation>();

const SPEC_H2_RE = /^##\s+(.+)$/u;
const SPEC_BULLET_RE = /^[-*]\s+(.+)$/u;
const SPEC_DECISION_TAG_RE = /\[(D\d{1,4}):(type1|type2)\]/iu;
const SPEC_MATRIX_ID_RE = /^D\d{1,4}$/iu;
const SPEC_MATRIX_DOOR_RE = /^(type1|type2)$/iu;
const SPEC_NON_GOAL_PREFIX_RE = /^Non-Goals?(?:\s*\([^)]{0,40}\))?:\s*(.+)$/iu;
const SPEC_TEST_CONSTRAINT_PREFIX_RE = /^Test\s+constraints?:\s*(.+)$/iu;
const SPEC_EXCLUDED_CONSTRAINT_RE = /^(?:Constraints|Test\s+constraints?|Assumption|Clarity)\b/iu;
const SPEC_PRE_MORTEM_RE =
  /^(?:\*\*)?(?:Pre-Mortem\s*\(([^/()]{1,20})\/([^/()]{1,20})\)|\[([^/\]]{1,20})\/([^/\]]{1,20})\])(?:\*\*)?\s*:?\s*(.+)$/iu;
const SPEC_BOUNDARY_DIR_RE = /Allowed\s+dependency\s+direction\s*:\s*(.+)$/iu;
const SPEC_ARROW_PAIR_RE = /^`?([^`→\-\r\n]{1,80}?)`?\s*(?:->|→)\s*`?([^`→(\r\n]{1,80}?)`?(?:\s*\(.*\))?\.?$/u;
const SPEC_EARS_SHALL_NOT_RE = /\bSHALL\s+NOT\b/u;
const SPEC_EARS_SHALL_RE = /\bSHALL\b/u;
const SPEC_BACKTICK_TOKEN_RE = /`([^`\r\n]{2,120})`/gu;
const SPEC_PROHIBIT_PATH_RE =
  /\b(?:do\s+not|don't|never|must\s+not|cannot)\s+(?:modify|edit|touch|change|alter|delete|update)\s+`?([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+|[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]*)`?/giu;
const SPEC_PROHIBIT_DEP_RE =
  /\b(?:no\s+(?:external\s+|new\s+|third-party\s+)?(?:dependency|dependencies|package|library|dep)|without\s+(?:adding\s+)?(?:dependency|package))\s+`?(@?[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)?)`?/giu;
const SPEC_FORBIDDEN_DECISION_TOKEN_RE =
  /\b(?:avoid|forbid|forbidden|ban|banned|reject|rejected|never\s+use|do\s+not\s+use|must\s+not\s+use|not|no)\s+`([^`\r\n]{2,120})`/giu;
const SPEC_HOST_PATH_RE = /(?:^|[\s(`"'])(?:\/(?:home|Users|tmp|var|private\/var|root)\/[^\s`"',;)\]]+)/gu;
const SPEC_DOC_FILE_RE = /(?:^|\/)(?:README|CHANGELOG|LICENSE|CONTEXT)(?:\.[^/]+)?$|\.(?:md|markdown|txt|rst)$|(?:^|\/)docs\//iu;
const SPEC_TEST_FILE_RE =
  /(?:^|\/)__fixtures__\/|(?:^|\/)tests?\/|\.(?:test|spec)\.[^./]+$|_test\.(?:go|py|rs|ts|js)$|(?:^|\/)test_[^/]+\.py$/iu;
const SPEC_IMPORT_FROM_RE = /\b(?:import|export)\b[^;\n]*?\bfrom\s+["']([^"'\r\n]+)["']/gu;
const SPEC_BARE_IMPORT_RE = /\bimport\s+["']([^"'\r\n]+)["']/gu;
const SPEC_REQUIRE_CALL_RE = /\brequire\s*\(\s*["']([^"'\r\n]+)["']\s*\)/gu;
const SPEC_PY_IMPORT_RE = /^\s*(?:from\s+([a-zA-Z0-9_.-]+)\s+import\b|import\s+([a-zA-Z0-9_.-]+))/u;
const SPEC_RUST_USE_RE = /^\s*(?:pub\s+)?use\s+([a-zA-Z0-9_:]+)/u;
const SPEC_MANIFEST_FILE_RE = /(?:^|\/)(?:package\.json|go\.mod|Cargo\.toml|pyproject\.toml|requirements\.txt)$/iu;
const SPEC_DEP_STOPWORDS = new Set([
  "changes",
  "overhead",
  "runtime",
  "new",
  "external",
  "any",
  "or",
  "and",
  "for",
  "the",
  "in",
  "on",
  "to",
  "of",
  "with",
  "speculative",
  "unnecessary",
  "third-party",
]);

const ALLOWED_SPEC_DRIFT_CHECK_KEYS = new Set([
  "specId",
  "category",
  "mastCategory",
  "status",
  "severity",
  "message",
  "reproEvidence",
  "lineSnippet",
  "deterministic",
]);
const ALLOWED_SPEC_DRIFT_CATEGORIES = new Set<SpecDriftCategory>([
  "decision",
  "non-goal",
  "ears",
  "boundary",
  "pre-mortem",
  "clarity-gate",
  "grill-sync",
  "test-evidence",
]);
const ALLOWED_SPEC_DRIFT_STATUSES = new Set<SpecDriftStatus>(["PASS", "FAIL", "WARN", "N/A"]);

const DIFF_HUNK_OLD_NEW_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const SPEC_CONTEXT_FILE_RE = /(?:^|\/)CONTEXT\.md$/iu;
const SPEC_CONTRACT_REMOVED_RE = /\bSHALL\s+NOT\b|\bSHALL\b|\[D\d{1,4}:type1\]/iu;
const SPEC_FIXTURE_ONLY_RE = /(?:^|\/)__fixtures__\//iu;
const TEST_ASSERTION_RE =
  /\b(?:expect|assert|check)\s*\(|\bassert\.[a-zA-Z_]\w*\s*\(|\.(?:toBe|toEqual|toStrictEqual|toContain|toMatch|toThrow|rejects|resolves)\b|\b(?:strictEqual|deepStrictEqual|throws|rejects)\s*\(/u;
const TEST_BLOCK_START_RE = /\b(?:test|it)\s*\(/u;
const TAUTOLOGY_OP_RE = /^(?:true|false|null|undefined|-?\d+(?:\.\d+)?|["'][^"'\r\n]*["']|[A-Za-z_$][\w$.]*)$/u;
const TAUTOLOGY_EXPECT_RE = /\bexpect\s*\(\s*([^()\r\n]{1,60}?)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*([^()\r\n]{1,60}?)\s*\)/gu;
const TAUTOLOGY_ASSERT_TRUE_RE = /\bassert(?:\.ok)?\s*\(\s*true\s*(?:,|\))/u;
const TAUTOLOGY_ASSERT_EQ_RE = /\bassert\.(?:strictEqual|equal|deepStrictEqual)\s*\(\s*([^(),\r\n]{1,60}?)\s*,\s*([^(),\r\n]{1,60}?)\s*(?:,|\))/gu;
const PROD_ERROR_FLOW_RE = /\bthrow\s+|\bcatch\s*\(|\bstatus\s*:\s*["'](?:REJECTED|FAIL)["']/u;
const TEST_NEG_INDICATOR_RE = /\b(?:toThrow|throws?|rejects|FAIL|REJECTED|null|invalid|malformed|error|denied|blocked|catch|refuse|escape|symlink)\b/iu;
const GENERIC_PATH_SEGMENTS = new Set(["src", "lib", "pkg", "app", "index", "internal", "cmd"]);

export function clearContextCacheForTest(): void {
  contextContractCache.clear();
}

export function getContextCacheSizeForTest(): number {
  return contextContractCache.size;
}

export function clearSpecDriftCacheForTest(): void {
  specDriftCache.clear();
}

export function getSpecDriftCacheSizeForTest(): number {
  return specDriftCache.size;
}

function decodeUtf8PrefixSafe(buf: Buffer): string {
  if (buf.length === 0) return "";
  let end = buf.length;
  let cont = 0;
  while (end > 0 && cont < 4 && (buf[end - 1] & 0xc0) === 0x80) {
    end--;
    cont++;
  }
  if (end > 0 && cont < 4) {
    const lead = buf[end - 1];
    const expected =
      (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (cont + 1 < expected) end--;
    else end += cont;
  } else {
    end = buf.length;
  }
  return buf.subarray(0, end).toString("utf8");
}

async function readHandleBounded(fh: fs.promises.FileHandle, maxBytes: number): Promise<Buffer> {
  if (maxBytes <= 0) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < maxBytes) {
    const want = Math.min(8192, maxBytes - total);
    const buf = Buffer.allocUnsafe(want);
    const { bytesRead } = await fh.read(buf, 0, want, null);
    if (bytesRead <= 0) break;
    chunks.push(bytesRead === want ? buf : buf.subarray(0, bytesRead));
    total += bytesRead;
  }
  return total === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

type SafeReadOutcome =
  | { ok: true; text: string; size: number; stat: fs.Stats }
  | { ok: false; reason: "enoent" | "symlink" | "not_regular" | "too_large" | "io"; error?: string; size?: number };

async function readRegularFileNoFollowBounded(filePath: string, maxBytes: number): Promise<SafeReadOutcome> {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(filePath, flags);
  } catch (err: any) {
    const code = err?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, reason: "enoent", error: err?.message || String(err) };
    }
    if (code === "ELOOP" || code === "EMLINK") {
      return { ok: false, reason: "symlink", error: "refusing to overwrite symbolic link" };
    }
    if (code === "EISDIR") {
      return { ok: false, reason: "not_regular", error: "not a regular file" };
    }
    return { ok: false, reason: "io", error: err?.message || String(err) };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      return { ok: false, reason: "not_regular", error: "not a regular file" };
    }
    if (st.size > maxBytes) {
      return { ok: false, reason: "too_large", size: st.size, error: `file size ${st.size} exceeds ${maxBytes} bytes` };
    }
    const buf = await readHandleBounded(fh, maxBytes + 1);
    if (buf.length > maxBytes) {
      return { ok: false, reason: "too_large", size: buf.length, error: `file grew past ${maxBytes} bytes` };
    }
    return { ok: true, text: decodeUtf8PrefixSafe(buf), size: buf.length, stat: st };
  } catch (err: any) {
    return { ok: false, reason: "io", error: err?.message || String(err) };
  } finally {
    await fh.close().catch(() => {});
  }
}

function redactHostPaths(text: string): string {
  if (!text) return "";
  return text.replace(SPEC_HOST_PATH_RE, (match) => {
    const first = match[0];
    return first === "/" ? "[REDACTED_PATH]" : `${first}[REDACTED_PATH]`;
  });
}

function sanitizeSpecSnippet(text: string, maxChars = MAX_SPEC_SNIPPET_CHARS): string {
  const clean = redactHostPaths(sanitizePromptData(text).normalize("NFC").trim());
  return clean.length <= maxChars ? clean : `${clean.slice(0, Math.max(0, maxChars - 3))}...`;
}

function stripSpecBoldOnly(text: string): string {
  return text.replace(/\*\*/gu, "").trim();
}

function stripSpecEmphasis(text: string): string {
  return text.replace(/\*\*/gu, "").replace(/`/gu, "").trim();
}

function extractBacktickTokens(text: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  SPEC_BACKTICK_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SPEC_BACKTICK_TOKEN_RE.exec(text)) !== null) {
    const tok = sanitizePromptData(m[1]).normalize("NFC").trim();
    if (tok.length >= 2 && !seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
      if (tokens.length >= 12) break;
    }
  }
  return tokens;
}

function classifySpecSection(heading: string):
  | "glossary"
  | "invariants"
  | "boundaries"
  | "constraints"
  | "premortem"
  | "decisions"
  | "other" {
  const lower = heading.toLowerCase();
  if (lower.includes("domain glossary") || lower.includes("ドメイン用語集")) return "glossary";
  if (lower.includes("system invariants") || lower.includes("システム不変条件")) return "invariants";
  if (lower.includes("boundary") || lower.includes("contracts") || lower.includes("責務境界")) return "boundaries";
  if (
    lower.includes("non-goal") ||
    lower.includes("constraints") ||
    lower.includes("既知の制約") ||
    lower.includes("非目標")
  ) {
    return "constraints";
  }
  if (
    lower.includes("pre-mortem") ||
    lower.includes("verification") ||
    lower.includes("事前検死") ||
    lower.includes("検証契約")
  ) {
    return "premortem";
  }
  if (lower.includes("decision matrix")) return "decisions";
  return "other";
}

function splitFirstSpecSeparator(text: string): string {
  const emIdx = text.indexOf(" — ");
  const dashIdx = text.indexOf(" -- ");
  let cut = -1;
  if (emIdx >= 0 && dashIdx >= 0) cut = Math.min(emIdx, dashIdx);
  else if (emIdx >= 0) cut = emIdx;
  else if (dashIdx >= 0) cut = dashIdx;
  return (cut >= 0 ? text.slice(0, cut) : text).trim();
}

function parseSpecDecisionFromBullet(bulletBody: string): ContextDecision | null {
  const m = SPEC_DECISION_TAG_RE.exec(bulletBody);
  if (!m) return null;
  const id = m[1].toUpperCase();
  const door = m[2].toLowerCase() as "type1" | "type2";
  const before = stripSpecEmphasis(bulletBody.slice(0, m.index))
    .replace(/\s*Design Choice\s*$/iu, "")
    .trim();
  const afterRaw = bulletBody.slice(m.index + m[0].length).replace(/^\s*:\s*/u, "");
  const choice = stripSpecEmphasis(splitFirstSpecSeparator(afterRaw)).slice(0, 120);
  const category = (before || "Decision").slice(0, 40);
  return {
    id,
    door,
    category: sanitizePromptData(category).normalize("NFC").trim() || "Decision",
    choice: sanitizePromptData(choice).normalize("NFC").trim() || "(unspecified)",
  };
}

function parseSpecDecisionFromMatrixRow(trimmedLine: string): ContextDecision | null {
  if (!trimmedLine.startsWith("|")) return null;
  const inner = trimmedLine.slice(1, trimmedLine.endsWith("|") ? trimmedLine.length - 1 : trimmedLine.length);
  const cells = inner.split("|").map((c) => c.trim());
  if (cells.length < 4) return null;
  if (!SPEC_MATRIX_ID_RE.test(cells[0]) || !SPEC_MATRIX_DOOR_RE.test(cells[1])) return null;
  const id = cells[0].toUpperCase();
  const door = cells[1].toLowerCase() as "type1" | "type2";
  const category = sanitizePromptData(stripSpecEmphasis(cells[2])).normalize("NFC").trim().slice(0, 40) || "Decision";
  const choice = sanitizePromptData(stripSpecEmphasis(cells[3])).normalize("NFC").trim().slice(0, 120) || "(unspecified)";
  return { id, door, category, choice };
}

function extractForbiddenDecisionTokens(rawLine: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  SPEC_FORBIDDEN_DECISION_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SPEC_FORBIDDEN_DECISION_TOKEN_RE.exec(rawLine)) !== null) {
    const tok = sanitizePromptData(m[1]).normalize("NFC").trim();
    if (tok.length >= 2 && !seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
      if (tokens.length >= 8) break;
    }
  }
  return tokens;
}

function parseBoundaryRule(rawBody: string, id: string): ContextBoundaryRule {
  const cleanRaw = sanitizePromptData(stripSpecBoldOnly(rawBody)).normalize("NFC").trim().slice(0, 220);
  const dirMatch = SPEC_BOUNDARY_DIR_RE.exec(cleanRaw);
  const candidate = dirMatch ? dirMatch[1].trim() : cleanRaw;
  const pairMatch = SPEC_ARROW_PAIR_RE.exec(candidate);
  if (pairMatch) {
    const from = stripSpecEmphasis(pairMatch[1]).replace(LEADING_DOT_SLASH_RE, "").replace(/\/+$/u, "").trim();
    const to = stripSpecEmphasis(pairMatch[2]).replace(LEADING_DOT_SLASH_RE, "").replace(/\/+$/u, "").trim();
    if (from && to && !/\s{2,}/.test(from) && !/\s{2,}/.test(to)) {
      return { id, raw: cleanRaw, from, to };
    }
  }
  return { id, raw: cleanRaw };
}

export function parseContextSpecContract(text: string, file = ""): ContextSpecContract | null {
  if (!text) return null;
  const snapshot = parseContextMd(text, file);
  if (!snapshot) return null;

  const cleanText = sanitizePromptData(text, { preserveNewlines: true });
  const rawLines = cleanText.split(/\r?\n/u).slice(0, MAX_SPEC_LINES);

  let section: ReturnType<typeof classifySpecSection> = "other";

  const seenDecisionIds = new Set<string>();
  const allDecisions: ContextDecision[] = [];
  const decisionForbiddenTokens: Record<string, string[]> = {};

  const seenNonGoals = new Set<string>();
  const allNonGoals: string[] = [];

  const seenEars = new Set<string>();
  const earsRules: ContextEarsRule[] = [];

  const seenBoundaries = new Set<string>();
  const boundaries: ContextBoundaryRule[] = [];

  const preMortems: ContextPreMortem[] = [];
  const seenTestConstraints = new Set<string>();
  const testConstraints: string[] = [];

  const addDecision = (d: ContextDecision, rawSource: string) => {
    if (seenDecisionIds.has(d.id)) return;
    seenDecisionIds.add(d.id);
    if (allDecisions.length < MAX_SPEC_DECISIONS) {
      allDecisions.push(d);
    }
    const forbidden = extractForbiddenDecisionTokens(rawSource);
    if (forbidden.length > 0) {
      decisionForbiddenTokens[d.id] = forbidden;
    }
    if (SPEC_BOUNDARY_DIR_RE.test(rawSource) && boundaries.length < MAX_SPEC_BOUNDARIES) {
      const bnd = parseBoundaryRule(rawSource, `BND-${boundaries.length + 1}`);
      if (!seenBoundaries.has(bnd.raw)) {
        seenBoundaries.add(bnd.raw);
        boundaries.push(bnd);
      }
    }
  };

  const addNonGoal = (raw: string) => {
    const clean = sanitizePromptData(stripSpecBoldOnly(raw)).normalize("NFC").trim().slice(0, 220);
    if (!clean || seenNonGoals.has(clean)) return;
    seenNonGoals.add(clean);
    if (allNonGoals.length < MAX_SPEC_NON_GOALS) allNonGoals.push(clean);
  };

  const maybeAddEars = (body: string) => {
    if (earsRules.length >= MAX_SPEC_EARS) return;
    const isProhibition = SPEC_EARS_SHALL_NOT_RE.test(body);
    const isRequirement = !isProhibition && SPEC_EARS_SHALL_RE.test(body);
    if (!isProhibition && !isRequirement) return;
    const clause = sanitizePromptData(stripSpecBoldOnly(body)).normalize("NFC").trim().slice(0, 240);
    if (!clause || seenEars.has(clause)) return;
    seenEars.add(clause);
    earsRules.push({
      id: `EARS-${earsRules.length + 1}`,
      polarity: isProhibition ? "prohibition" : "requirement",
      clause,
      anchoredTokens: extractBacktickTokens(body),
    });
  };

  for (const rawLine of rawLines) {
    const line = rawLine.length > MAX_SPEC_LINE_CHARS ? rawLine.slice(0, MAX_SPEC_LINE_CHARS) : rawLine;
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith("## ")) {
      const h2 = SPEC_H2_RE.exec(trimmed);
      if (h2) section = classifySpecSection(h2[1]);
      continue;
    }

    if (trimmed.startsWith("|")) {
      const matDecision = parseSpecDecisionFromMatrixRow(trimmed);
      if (matDecision) addDecision(matDecision, trimmed);
      continue;
    }

    const bulletMatch = SPEC_BULLET_RE.exec(trimmed);
    if (!bulletMatch) continue;
    const body = bulletMatch[1].trim();
    if (!body) continue;

    const decision = parseSpecDecisionFromBullet(body);
    if (decision) {
      addDecision(decision, body);
      maybeAddEars(body);
      continue;
    }

    const tcMatch = SPEC_TEST_CONSTRAINT_PREFIX_RE.exec(stripSpecBoldOnly(body));
    if (tcMatch) {
      const tc = sanitizePromptData(tcMatch[1]).normalize("NFC").trim().slice(0, 200);
      if (tc && !seenTestConstraints.has(tc) && testConstraints.length < MAX_SPEC_TEST_CONSTRAINTS) {
        seenTestConstraints.add(tc);
        testConstraints.push(tc);
      }
      continue;
    }

    const ngMatch = SPEC_NON_GOAL_PREFIX_RE.exec(stripSpecBoldOnly(body));
    if (ngMatch) {
      addNonGoal(ngMatch[1]);
      continue;
    }

    const pmMatch = SPEC_PRE_MORTEM_RE.exec(body);
    if (pmMatch) {
      if (preMortems.length < MAX_SPEC_PRE_MORTEMS) {
        const likelihood = sanitizePromptData(pmMatch[1] ?? pmMatch[3] ?? "medium").trim().toLowerCase();
        const impact = sanitizePromptData(pmMatch[2] ?? pmMatch[4] ?? "medium").trim().toLowerCase();
        const rest = pmMatch[5] ?? "";
        const arrowIdx = rest.indexOf("->") >= 0 ? rest.indexOf("->") : rest.indexOf("→");
        const fmRaw = arrowIdx >= 0 ? rest.slice(0, arrowIdx) : rest;
        const mitRaw =
          arrowIdx >= 0 ? rest.slice(arrowIdx + (rest[arrowIdx] === "→" ? 1 : 2)).replace(/^\s*Mitigation\s*:\s*/iu, "") : "";
        preMortems.push({
          id: `PM${preMortems.length + 1}`,
          likelihood,
          impact,
          failureMode: sanitizePromptData(stripSpecBoldOnly(fmRaw)).normalize("NFC").trim().slice(0, 200),
          mitigation: sanitizePromptData(stripSpecBoldOnly(mitRaw)).normalize("NFC").trim().slice(0, 200),
          anchoredTokens: extractBacktickTokens(body),
        });
      }
      continue;
    }

    maybeAddEars(body);

    if (SPEC_BOUNDARY_DIR_RE.test(body) || (section === "boundaries" && (body.includes("->") || body.includes("→")))) {
      if (boundaries.length < MAX_SPEC_BOUNDARIES) {
        const bnd = parseBoundaryRule(body, `BND-${boundaries.length + 1}`);
        if (!seenBoundaries.has(bnd.raw)) {
          seenBoundaries.add(bnd.raw);
          boundaries.push(bnd);
        }
      }
      continue;
    }

    if (section === "constraints" && !SPEC_EXCLUDED_CONSTRAINT_RE.test(stripSpecBoldOnly(body))) {
      addNonGoal(body);
    }
  }

  allDecisions.sort((a, b) => (a.door === b.door ? 0 : a.door === "type1" ? -1 : 1));

  // Deterministic 16-hex specHash excluding host filesystem paths.
  const hashPayload = {
    snapshotContentHash: snapshot.contentHash,
    allDecisions,
    decisionForbiddenTokens,
    allNonGoals,
    earsRules,
    boundaries,
    preMortems,
    testConstraints,
  };
  const specHash = hashDiff(JSON.stringify(hashPayload)).slice(0, 16);

  return {
    snapshot,
    allDecisions,
    decisionForbiddenTokens,
    allNonGoals,
    earsRules,
    boundaries,
    preMortems,
    testConstraints,
    specHash,
  };
}

function putBoundedContextCache(key: string, entry: BoundedContextCacheEntry): void {
  contextContractCache.delete(key);
  while (contextContractCache.size >= MAX_CONTEXT_CACHE_ENTRIES) {
    const oldest = contextContractCache.keys().next();
    if (oldest.done) break;
    contextContractCache.delete(oldest.value);
  }
  contextContractCache.set(key, entry);
}

function cloneContextSpecContract(c: ContextSpecContract): ContextSpecContract {
  return {
    snapshot: {
      ...c.snapshot,
      decisions: c.snapshot.decisions.map((d) => ({ ...d })),
      nonGoals: [...c.snapshot.nonGoals],
    },
    allDecisions: c.allDecisions.map((d) => ({ ...d })),
    decisionForbiddenTokens: Object.fromEntries(
      Object.entries(c.decisionForbiddenTokens).map(([k, v]) => [k, [...v]]),
    ),
    allNonGoals: [...c.allNonGoals],
    earsRules: c.earsRules.map((r) => ({ ...r, anchoredTokens: [...r.anchoredTokens] })),
    boundaries: c.boundaries.map((b) => ({ ...b })),
    preMortems: c.preMortems.map((pm) => ({ ...pm, anchoredTokens: [...pm.anchoredTokens] })),
    testConstraints: [...c.testConstraints],
    specHash: c.specHash,
  };
}

export async function loadBoundedContextForReview(
  cwd: string,
  opts?: { maxBytes?: number; maxLevels?: number },
): Promise<ContextSpecContract | null> {
  if (!cwd) return null;
  const maxBytes = opts?.maxBytes ?? MAX_CONTEXT_BYTES;
  const maxLevels = opts?.maxLevels ?? 4;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || !Number.isFinite(maxLevels) || maxLevels <= 0) {
    return null;
  }

  // Phase 1: walk upward to discover the git repo root (via lstat(.git)) and collect search dirs.
  const walkedDirs: string[] = [];
  let repoRootIdx = -1;
  let dir = path.resolve(cwd);
  const probeLimit = Math.max(Math.floor(maxLevels), 1);

  for (let i = 0; i < probeLimit; i++) {
    walkedDirs.push(dir);
    const gitLst = await fs.promises.lstat(path.join(dir, ".git")).catch(() => null);
    if (gitLst && !gitLst.isSymbolicLink() && (gitLst.isDirectory() || gitLst.isFile())) {
      repoRootIdx = i;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // Validate intermediate directories: refuse symlinked dirs inside repo boundary (allow OS symlinks above repoRoot).
  let searchDirs: string[];
  if (repoRootIdx >= 0) {
    searchDirs = walkedDirs.slice(0, repoRootIdx + 1);
    for (const d of searchDirs) {
      const lst = await fs.promises.lstat(d).catch(() => null);
      if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
        return null;
      }
    }
  } else {
    searchDirs = [];
    for (const d of walkedDirs) {
      const lst = await fs.promises.lstat(d).catch(() => null);
      if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
        break;
      }
      searchDirs.push(d);
    }
    if (searchDirs.length === 0) return null;
  }

  // Phase 2: open CONTEXT.md directly via single-FD O_RDONLY | O_NOFOLLOW | O_NONBLOCK + fstat.
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  for (const d of searchDirs) {
    const candidate = path.join(d, "CONTEXT.md");
    let fh: fs.promises.FileHandle;
    try {
      fh = await fs.promises.open(candidate, openFlags);
    } catch (err: any) {
      if (err?.code === "ENOENT") continue;
      // Symlink (ELOOP/EMLINK), EISDIR, EACCES, etc. -> fail closed without negative caching.
      contextContractCache.delete(candidate);
      return null;
    }

    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size > maxBytes) {
        contextContractCache.delete(candidate);
        return null;
      }
      const cached = contextContractCache.get(candidate);
      if (
        cached &&
        cached.mtimeMs === st.mtimeMs &&
        cached.size === st.size &&
        cached.ino === st.ino &&
        cached.dev === st.dev
      ) {
        putBoundedContextCache(candidate, cached);
        return cloneContextSpecContract(cached.contract);
      }

      const buf = await readHandleBounded(fh, maxBytes + 1).catch(() => null);
      if (!buf || buf.length > maxBytes) {
        contextContractCache.delete(candidate);
        return null;
      }

      const contract = parseContextSpecContract(decodeUtf8PrefixSafe(buf), candidate);
      if (!contract) {
        // Zero negative caching.
        contextContractCache.delete(candidate);
        return null;
      }
      putBoundedContextCache(candidate, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        ino: st.ino,
        dev: st.dev,
        contract,
      });
      return cloneContextSpecContract(contract);
    } finally {
      await fh.close().catch(() => {});
    }
  }

  return null;
}

interface DiffAddedLine {
  file: string;
  lineNo: number;
  raw: string;
  codeOnly: string;
  commentFree: string;
}

interface DiffRemovedSpecLine {
  file: string;
  lineNo: number;
  raw: string;
}

interface ParsedDiffForSpec {
  modifiedFiles: string[];
  filesWithAdditions: Set<string>;
  fileFirstLine: Map<string, number>;
  addedLines: DiffAddedLine[];
  testFiles: string[];
  nonDocProdFiles: string[];
  prodAddedCountByFile: Map<string, number>;
  removedSpecLines: DiffRemovedSpecLine[];
  addedCtxLines: Set<string>;
}

function stripCommentsPreserveStrings(
  line: string,
  inBlockComment: boolean,
  hashCommentAllowed: boolean,
  isGoFile = false,
): string {
  let out = "";
  let inBlock = inBlockComment;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inBlock) {
      if (ch === "*" && line[i + 1] === "/") {
        inBlock = false;
        out += " ";
        i++;
      }
      continue;
    }
    if (quote !== null) {
      out += ch;
      if (ch === "\\" && !(isGoFile && quote === "`") && i + 1 < line.length) {
        out += line[i + 1];
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "/" && line[i + 1] === "*") {
      inBlock = true;
      out += " ";
      i++;
      continue;
    }
    if (hashCommentAllowed && ch === "#") break;
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    }
    out += ch;
  }
  return out;
}

function normDiffPath(p: string): string {
  return p.replaceAll("\\", "/").replace(LEADING_DOT_SLASH_RE, "");
}

function parseDiffForSpec(diff: string): ParsedDiffForSpec {
  const modifiedSet = new Set<string>();
  const filesWithAdditions = new Set<string>();
  const fileFirstLine = new Map<string, number>();
  const addedLines: DiffAddedLine[] = [];
  const removedSpecLines: DiffRemovedSpecLine[] = [];
  const addedCtxLines = new Set<string>();
  let cur = "", old = "", curLn = 0, oldLn = 0, inBlk = false, wasNull = false;

  forEachLine(diff, (line) => {
    if (line.startsWith("diff --git ")) {
      inBlk = false;
      wasNull = false;
      const m = line.match(DIFF_GIT_HEADER_RE);
      if (m?.[2]) {
        old = normDiffPath(m[1]);
        cur = normDiffPath(m[2]);
        modifiedSet.add(cur);
      }
      return;
    }
    if (line.startsWith("--- ")) {
      const r = line.slice(4).trim();
      wasNull = r === "/dev/null";
      old = !wasNull && r ? normDiffPath(r.replace(/^a\//, "")) : "";
      return;
    }
    if (line.startsWith("+++ ")) {
      inBlk = false;
      const r = line.slice(4).trim();
      if (r === "/dev/null") cur = "";
      else {
        cur = normDiffPath(r.replace(DIFF_B_PREFIX_RE, ""));
        modifiedSet.add(cur);
        if (wasNull) {
          filesWithAdditions.add(cur);
          if (!fileFirstLine.has(cur)) fileFirstLine.set(cur, 1);
        }
      }
      return;
    }
    const hm = line.match(DIFF_HUNK_OLD_NEW_RE);
    if (hm) {
      inBlk = false;
      oldLn = parseInt(hm[1], 10);
      curLn = parseInt(hm[2], 10);
      return;
    }
    if (line.startsWith("index ")) return;
    if (line.startsWith("-")) {
      const ln = oldLn > 0 ? oldLn++ : 1;
      const f = old || cur;
      if (f && SPEC_CONTEXT_FILE_RE.test(f) && SPEC_CONTRACT_REMOVED_RE.test(line.slice(1))) {
        removedSpecLines.push({ file: f, lineNo: ln, raw: line.slice(1) });
      }
      return;
    }
    const isAdd = line.startsWith("+");
    const isCtx = line.startsWith(" ");
    if (!isAdd && !isCtx) return;
    const lineNo = curLn > 0 ? curLn++ : 1;
    if (isCtx && oldLn > 0) oldLn++;
    const raw = line.slice(1);
    const isGo = cur.endsWith(".go");
    const hashOk = allowsHashComments(cur);
    const commentFree = stripCommentsPreserveStrings(raw, inBlk, hashOk, isGo);
    const stripped = stripCommentsAndStrings(raw, inBlk, hashOk, isGo);
    inBlk = stripped.inBlockComment;
    if (isAdd) {
      if (cur) {
        filesWithAdditions.add(cur);
        if (!fileFirstLine.has(cur)) fileFirstLine.set(cur, lineNo);
        if (SPEC_CONTEXT_FILE_RE.test(cur) && raw.trim()) addedCtxLines.add(raw.trim());
      }
      addedLines.push({ file: cur, lineNo, raw, codeOnly: stripped.code, commentFree });
    }
  });

  const modifiedFiles = Array.from(modifiedSet);
  const testFiles = modifiedFiles.filter((f) => SPEC_TEST_FILE_RE.test(f));
  const nonDocProdFiles = modifiedFiles.filter((f) => filesWithAdditions.has(f) && !SPEC_DOC_FILE_RE.test(f) && !SPEC_TEST_FILE_RE.test(f));
  const prodSet = new Set(nonDocProdFiles);
  const prodAddedCountByFile = new Map<string, number>();
  for (const l of addedLines) {
    if (prodSet.has(l.file) && l.codeOnly.trim()) prodAddedCountByFile.set(l.file, (prodAddedCountByFile.get(l.file) ?? 0) + 1);
  }
  return { modifiedFiles, filesWithAdditions, fileFirstLine, addedLines, testFiles, nonDocProdFiles, prodAddedCountByFile, removedSpecLines, addedCtxLines };
}

function isPathLikeAnchor(token: string): boolean {
  return (
    token.includes("/") ||
    /\.(?:ts|tsx|js|jsx|mjs|cjs|json|go|py|rs|sh|bash|ya?ml|toml|nix|proto|md|sql|lock|c|cc|cpp|h|hpp)$/iu.test(token)
  );
}

function matchesFileAnchor(filePath: string, rawAnchor: string): boolean {
  const normFile = normDiffPath(filePath);
  const normAnchor = normDiffPath(rawAnchor);
  if (!normFile || !normAnchor) return false;
  if (normAnchor.endsWith("/")) return normFile.startsWith(normAnchor) || normFile.includes(`/${normAnchor}`);
  return normFile === normAnchor || normFile.endsWith(`/${normAnchor}`) || normFile.startsWith(`${normAnchor}/`) || normFile.includes(`/${normAnchor}/`);
}

function isIdentCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function matchesCodeToken(code: string, token: string): boolean {
  if (!code || !token) return false;
  const startsWord = isIdentCharCode(token.charCodeAt(0));
  const endsWord = isIdentCharCode(token.charCodeAt(token.length - 1));
  let from = 0;
  while (true) {
    const idx = code.indexOf(token, from);
    if (idx === -1) return false;
    const beforeOk = !startsWord || idx === 0 || !isIdentCharCode(code.charCodeAt(idx - 1));
    const afterIdx = idx + token.length;
    const afterOk = !endsWord || afterIdx >= code.length || !isIdentCharCode(code.charCodeAt(afterIdx));
    if (beforeOk && afterOk) return true;
    from = idx + 1;
  }
}

function extractImportTargets(commentFreeLine: string, filePath: string): string[] {
  const targets: string[] = [];
  for (const re of [SPEC_IMPORT_FROM_RE, SPEC_BARE_IMPORT_RE, SPEC_REQUIRE_CALL_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(commentFreeLine)) !== null) {
      if (m[1]) targets.push(m[1]);
    }
  }
  const pyMatch = SPEC_PY_IMPORT_RE.exec(commentFreeLine);
  if (pyMatch) {
    const t = pyMatch[1] || pyMatch[2];
    if (t) targets.push(t.replaceAll(".", "/"));
  }
  const rsMatch = SPEC_RUST_USE_RE.exec(commentFreeLine);
  if (rsMatch && rsMatch[1]) {
    targets.push(rsMatch[1].replaceAll("::", "/"));
  }
  if (filePath.endsWith(".go")) {
    const goImp = /^\s*(?:import\s+)?(?:[a-zA-Z_][a-zA-Z0-9_]*\s+)?"([^"\r\n]+)"/u.exec(commentFreeLine);
    if (goImp && goImp[1]) targets.push(goImp[1]);
  }
  return targets;
}

function matchesImportOrDepTarget(target: string, depOrModule: string): boolean {
  const normTarget = target.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  const normDep = depOrModule.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (!normTarget || !normDep) return false;
  if (normTarget === normDep) return true;
  if (normTarget.startsWith(`${normDep}/`) || normTarget.endsWith(`/${normDep}`)) return true;
  if (normTarget.includes(`/${normDep}/`)) return true;
  // Relative imports like "../api/handler" matching module "pkg/api" via tail segment "api"
  const depTail = path.posix.basename(normDep);
  if (depTail.length >= 2 && (normTarget.startsWith("../") || normTarget.startsWith("./"))) {
    const stripped = normTarget.replace(/^(?:\.\.\/)+/u, "");
    if (stripped === depTail || stripped.startsWith(`${depTail}/`) || stripped.includes(`/${depTail}/`)) {
      return true;
    }
  }
  return false;
}

function matchesModulePath(filePath: string, mod: string): boolean {
  const nf = normDiffPath(filePath);
  const nm = normDiffPath(mod).replace(/\/+$/u, "");
  if (!nf || !nm) return false;
  return nf === nm || nf.startsWith(`${nm}/`) || nf.includes(`/${nm}/`) || path.posix.basename(nf).replace(FILE_EXT_RE, "") === nm;
}

function lineMatchesDependency(line: DiffAddedLine, dep: string): boolean {
  const importTargets = extractImportTargets(line.commentFree, line.file);
  if (importTargets.some((t) => matchesImportOrDepTarget(t, dep))) {
    return true;
  }
  if (SPEC_MANIFEST_FILE_RE.test(line.file)) {
    const esc = dep.replace(REGEX_ESCAPE_RE, "\\$&");
    if (new RegExp(`(?:["']${esc}["']|\\b${esc}\\b)`).test(line.commentFree)) {
      return true;
    }
  }
  return false;
}

function extractNonGoalAnchors(nonGoal: string): Array<{ kind: "path" | "dep" | "token"; value: string }> {
  const anchors: Array<{ kind: "path" | "dep" | "token"; value: string }> = [];
  const seen = new Set<string>();
  const push = (kind: "path" | "dep" | "token", value: string) => {
    const clean = value.trim();
    if (clean.length < 2) return;
    const key = `${kind}:${clean}`;
    if (seen.has(key)) return;
    seen.add(key);
    anchors.push({ kind, value: clean });
  };

  for (const tok of extractBacktickTokens(nonGoal)) {
    push(isPathLikeAnchor(tok) ? "path" : "token", tok);
  }

  SPEC_PROHIBIT_PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SPEC_PROHIBIT_PATH_RE.exec(nonGoal)) !== null) {
    if (m[1]) push("path", m[1]);
  }

  SPEC_PROHIBIT_DEP_RE.lastIndex = 0;
  while ((m = SPEC_PROHIBIT_DEP_RE.exec(nonGoal)) !== null) {
    const dep = (m[1] ?? "").trim();
    if (dep.length >= 2 && !SPEC_DEP_STOPWORDS.has(dep.toLowerCase())) {
      push("dep", dep);
    }
  }

  return anchors;
}

function hasAlignedTestFile(targetFile: string, testFiles: readonly string[]): boolean {
  if (testFiles.length === 0) return false;
  const targetDir = path.posix.dirname(targetFile);
  const targetStem = path.posix.basename(targetFile).replace(FILE_EXT_RE, "");
  return testFiles.some((tf) => {
    const normTf = tf.replaceAll("\\", "/").replace(LEADING_DOT_SLASH_RE, "");
    const dir = path.posix.dirname(normTf);
    const base = path.posix.basename(normTf).replace(TEST_FILE_SUFFIX_RE, "").replace(GO_TEST_SUFFIX_RE, "").replace(/^test_/iu, "");
    if (dir === targetDir) return true;
    if (base.length > 0 && base === targetStem) return true;
    return dirsOverlapWithBoundary(targetDir, dir);
  });
}

function isTautologicalAssertion(line: string): boolean {
  if (!line) return false;
  if (TAUTOLOGY_ASSERT_TRUE_RE.test(line)) return true;
  for (const re of [TAUTOLOGY_EXPECT_RE, TAUTOLOGY_ASSERT_EQ_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const a = m[1].trim();
      if (a === m[2].trim() && TAUTOLOGY_OP_RE.test(a)) return true;
    }
  }
  return false;
}

function matchesTestConstraint(constraints: readonly string[], filePath: string, tokens: readonly string[] = []): boolean {
  if (constraints.length === 0) return false;
  const norm = normDiffPath(filePath);
  const segs = norm.split("/").map((s) => s.replace(FILE_EXT_RE, "").toLowerCase()).filter((s) => s.length >= 3 && !GENERIC_PATH_SEGMENTS.has(s));
  for (const tc of constraints) {
    const lo = tc.toLowerCase();
    for (const bt of extractBacktickTokens(tc)) {
      if (matchesFileAnchor(norm, bt) || matchesModulePath(norm, bt) || tokens.includes(bt)) return true;
    }
    if (segs.some((s) => lo.includes(s)) || tokens.some((t) => t.length >= 3 && lo.includes(t.toLowerCase()))) return true;
  }
  return false;
}

function cloneSpecDriftEvaluation(ev: SpecDriftEvaluation): SpecDriftEvaluation {
  return { ...ev, checks: ev.checks.map((c) => ({ ...c })) };
}

export function validateSpecDriftCheck(input: unknown): ValidationResult<SpecDriftCheck> {
  if (!isPlainRecord(input)) return { ok: false, error: "SpecDriftCheck must be a plain object" };
  for (const k of Object.keys(input)) if (!ALLOWED_SPEC_DRIFT_CHECK_KEYS.has(k)) return { ok: false, error: `Unexpected SpecDriftCheck key: ${k}` };
  if (typeof input.specId !== "string" || !input.specId.trim()) return { ok: false, error: "Invalid specId" };
  if (typeof input.category !== "string" || !ALLOWED_SPEC_DRIFT_CATEGORIES.has(input.category as SpecDriftCategory)) return { ok: false, error: "Invalid category" };
  if (input.mastCategory !== "MAST-i" && input.mastCategory !== "MAST-ii" && input.mastCategory !== "MAST-iii") return { ok: false, error: "Invalid mastCategory" };
  if (typeof input.status !== "string" || !ALLOWED_SPEC_DRIFT_STATUSES.has(input.status as SpecDriftStatus)) return { ok: false, error: "Invalid status" };
  if (input.severity !== "blocker" && input.severity !== "warning" && input.severity !== "note") return { ok: false, error: "Invalid severity" };
  if (typeof input.message !== "string" || !input.message.trim() || REFUSAL_PATTERNS_RE.test(input.message)) return { ok: false, error: "Invalid message" };
  if (input.deterministic !== true) return { ok: false, error: "deterministic must be true" };
  if (input.lineSnippet !== undefined && typeof input.lineSnippet !== "string") return { ok: false, error: "Invalid lineSnippet" };
  if (input.reproEvidence !== undefined && (typeof input.reproEvidence !== "string" || !input.reproEvidence.trim())) return { ok: false, error: "Invalid reproEvidence" };
  if (input.status === "FAIL" || input.severity === "blocker") {
    const ev = typeof input.reproEvidence === "string" ? input.reproEvidence.trim() : "";
    FILE_LINE_EVIDENCE_RE.lastIndex = 0;
    if (!ev || !FILE_LINE_EVIDENCE_RE.test(ev)) return { ok: false, error: "FAIL/blocker requires file:line reproEvidence" };
  }
  const value: SpecDriftCheck = {
    specId: input.specId,
    category: input.category as SpecDriftCategory,
    mastCategory: input.mastCategory,
    status: input.status as SpecDriftStatus,
    severity: input.severity,
    message: input.message,
    deterministic: true,
    ...(input.reproEvidence !== undefined ? { reproEvidence: input.reproEvidence } : {}),
    ...(input.lineSnippet !== undefined ? { lineSnippet: input.lineSnippet } : {}),
  };
  return { ok: true, value };
}

export function evaluateSpecDrift(
  diff: string,
  spec: ContextSpecContract | null,
  unifiedAnchor?: UnifiedSpecAnchor | null,
): SpecDriftEvaluation {
  const hasActiveAnchor = Boolean(unifiedAnchor && unifiedAnchor.drift !== "context-only" && unifiedAnchor.drift !== "mission-only");
  if (!spec && !hasActiveAnchor) {
    return { contextDetected: false, checks: [], blockers: 0, warnings: 0, passed: 0, abstained: 0, status: "NO_CONTEXT" };
  }
  const normalizedDiff = diff || "";
  const canCache = normalizedDiff.length <= MAX_CACHED_DIFF_BYTES;
  let cacheKey = "";
  if (canCache) {
    cacheKey = `${hashDiff(normalizedDiff)}:${spec?.specHash ?? "none"}:${unifiedAnchor?.specHash ?? ""}`;
    const cached = specDriftCache.get(cacheKey);
    if (cached) {
      specDriftCache.delete(cacheKey);
      specDriftCache.set(cacheKey, cached);
      return cloneSpecDriftEvaluation(cached);
    }
  }

  const parsed = parseDiffForSpec(normalizedDiff);
  const checks: SpecDriftCheck[] = [];
  const snip = sanitizeSpecSnippet;
  const isProdLine = (l: DiffAddedLine) => Boolean(l.file && !SPEC_TEST_FILE_RE.test(l.file) && !SPEC_DOC_FILE_RE.test(l.file));
  const pushCheck = (
    specId: string, category: SpecDriftCategory, mastCategory: SpecDriftCheck["mastCategory"],
    status: SpecDriftStatus, message: string, reproEvidence?: string, lineSnippet?: string,
  ) => {
    checks.push({
      specId, category, mastCategory, status,
      severity: status === "FAIL" ? "blocker" : status === "WARN" ? "warning" : "note",
      message, deterministic: true,
      ...(reproEvidence ? { reproEvidence } : {}),
      ...(lineSnippet ? { lineSnippet } : {}),
    });
  };
  const testAddedLines = parsed.addedLines.filter((l) => l.file && SPEC_TEST_FILE_RE.test(l.file));
  const testConstraints = spec?.testConstraints ?? [];
  const findProdTokenHit = (tokens: readonly string[]) => {
    for (const tok of tokens) {
      const mf = parsed.nonDocProdFiles.find((f) => matchesFileAnchor(f, tok) || matchesModulePath(f, tok));
      if (mf) return { file: mf, lineNo: parsed.fileFirstLine.get(mf) ?? 1 };
      const ln = parsed.addedLines.find((l) => isProdLine(l) && matchesCodeToken(l.codeOnly, tok));
      if (ln) return { file: ln.file, lineNo: ln.lineNo };
    }
    return null;
  };

  // Rule 0a: GRILL-SYNC & Mission Blocked Scope (MAST-i)
  if (unifiedAnchor) {
    const ahead = unifiedAnchor.drift === "grill-ahead" || unifiedAnchor.unsyncedType1Count > 0;
    const inProg = !ahead && unifiedAnchor.drift === "grill-in-progress";
    const hasGrill = ahead || inProg || unifiedAnchor.sources.includes(".pi/grill-session.json");
    if (parsed.nonDocProdFiles.length > 0) {
      const fp = parsed.nonDocProdFiles[0];
      const ev = `${fp}:${parsed.fileFirstLine.get(fp) ?? 1}`;
      if (ahead) pushCheck("GRILL-SYNC", "grill-sync", "MAST-i", "FAIL", `Grill ahead of CONTEXT.md (unsyncedT1=${unifiedAnchor.unsyncedType1Count}, rev=${unifiedAnchor.grillRevision ?? 0}).`, ev);
      else if (inProg) pushCheck("GRILL-SYNC", "grill-sync", "MAST-i", "WARN", `Grill session in_progress (rev=${unifiedAnchor.grillRevision ?? 0}) on prod diff.`, ev);
      else if (hasGrill) pushCheck("GRILL-SYNC", "grill-sync", "MAST-i", "PASS", `Grill synced (rev=${unifiedAnchor.grillRevision ?? 0}).`);
    } else if (hasGrill) {
      pushCheck("GRILL-SYNC", "grill-sync", "MAST-i", "PASS", "Grill sync skipped on non-prod diff.");
    }
    const blockedIds = unifiedAnchor.mission?.gateReady === false ? unifiedAnchor.mission.tasks.blockedIds : [];
    if (blockedIds.length > 0 && parsed.nonDocProdFiles.length > 0) {
      for (const rawBid of blockedIds) {
        const bid = rawBid.trim();
        if (!bid) continue;
        const mf = parsed.nonDocProdFiles.find((f) => f.toLowerCase().includes(bid.toLowerCase()));
        const ln = mf ? null : parsed.addedLines.find((l) => isProdLine(l) && matchesCodeToken(l.codeOnly, bid));
        if (mf || ln) {
          const ev = mf ? `${mf}:${parsed.fileFirstLine.get(mf) ?? 1}` : `${ln!.file}:${ln!.lineNo}`;
          pushCheck("MISSION-BLOCKED", "grill-sync", "MAST-i", "WARN", `Mission blocked (${blockedIds.slice(0, 4).join(", ")}); prod touches \`${snip(bid, 40)}\`.`, ev);
          break;
        }
      }
    }
  }

  // Rule 0b: Spec-Weakening Guard (MAST-i)
  const weakened = parsed.removedSpecLines.filter((r) => !parsed.addedCtxLines.has(r.raw.trim()));
  if (weakened.length > 0 && parsed.nonDocProdFiles.length > 0 && !(unifiedAnchor?.drift === "none" && (unifiedAnchor.grillRevision ?? 0) > 0)) {
    const w = weakened[0];
    pushCheck("SPEC-WEAKENING", "grill-sync", "MAST-i", "FAIL", `Spec-weakening: removed ${weakened.length} contract line(s) from ${snip(w.file, 80)} with prod edits.`, `${w.file}:${w.lineNo}`, snip(w.raw));
  }

  // Rule 1: Non-Goals (MAST-ii) — merged deduped with unifiedAnchor.nonGoals
  const ngKey = (s: string) => stripSpecEmphasis(s).toLowerCase();
  const mergedNonGoals: string[] = [...(spec?.allNonGoals ?? [])];
  const seenNg = new Set(mergedNonGoals.map(ngKey));
  for (const ng of unifiedAnchor?.nonGoals ?? []) {
    const clean = sanitizePromptData(stripSpecBoldOnly(ng)).normalize("NFC").trim().slice(0, 220);
    if (clean && !seenNg.has(ngKey(clean)) && mergedNonGoals.length < MAX_SPEC_NON_GOALS * 2) {
      seenNg.add(ngKey(clean));
      mergedNonGoals.push(clean);
    }
  }
  mergedNonGoals.forEach((ng, idx) => {
    const specId = `NG${idx + 1}`;
    const anchors = extractNonGoalAnchors(ng);
    if (anchors.length === 0) {
      pushCheck(specId, "non-goal", "MAST-ii", "N/A", `Prose-only Non-Goal deferred: ${snip(ng, 140)}`);
      return;
    }
    let hit: { ev: string; snippet?: string; anchor: string } | null = null;
    for (const a of anchors) {
      if (hit) break;
      if (a.kind === "path") {
        const mf = parsed.modifiedFiles.find((f) => parsed.filesWithAdditions.has(f) && matchesFileAnchor(f, a.value));
        if (mf) {
          const sample = parsed.addedLines.find((l) => l.file === mf);
          hit = { ev: `${mf}:${parsed.fileFirstLine.get(mf) ?? 1}`, snippet: sample ? snip(sample.raw) : undefined, anchor: a.value };
        }
      } else {
        const ln = parsed.addedLines.find((l) => matchesCodeToken(l.codeOnly, a.value) || lineMatchesDependency(l, a.value));
        if (ln) hit = { ev: `${ln.file || "diff-line"}:${ln.lineNo}`, snippet: snip(ln.raw), anchor: a.value };
      }
    }
    if (hit) pushCheck(specId, "non-goal", "MAST-ii", "FAIL", `Non-Goal violated (\`${snip(hit.anchor, 80)}\`): ${snip(ng, 140)}`, hit.ev, hit.snippet);
    else pushCheck(specId, "non-goal", "MAST-ii", "PASS", `Non-Goal respected: ${snip(ng, 140)}`);
  });

  // Rule 2: EARS SHALL NOT (2a) & positive EARS SHALL (2b)
  for (const rule of spec?.earsRules ?? []) {
    if (rule.anchoredTokens.length === 0) {
      pushCheck(rule.id, "ears", "MAST-i", "N/A", `EARS ${rule.polarity} deferred: ${snip(rule.clause, 140)}`);
      continue;
    }
    if (rule.polarity === "requirement") {
      const sm = SPEC_EARS_SHALL_RE.exec(rule.clause);
      const scopeToks = extractBacktickTokens(sm ? rule.clause.slice(0, sm.index) : "");
      const obToks = extractBacktickTokens(sm ? rule.clause.slice(sm.index + sm[0].length) : "");
      if (obToks.length === 0) {
        pushCheck(rule.id, "ears", "MAST-i", "N/A", `EARS SHALL lacks obligation anchor: ${snip(rule.clause, 140)}`);
        continue;
      }
      const touched = scopeToks.length > 0
        ? findProdTokenHit(scopeToks)
        : parsed.nonDocProdFiles.length > 0
          ? { file: parsed.nonDocProdFiles[0], lineNo: parsed.fileFirstLine.get(parsed.nonDocProdFiles[0]) ?? 1 }
          : null;
      if (!touched) {
        pushCheck(rule.id, "ears", "MAST-i", "N/A", `EARS SHALL scope untouched: ${snip(rule.clause, 140)}`);
        continue;
      }
      let obHit: { file: string; lineNo: number; token: string; snippet: string } | null = null;
      for (const tok of obToks) {
        const isPath = isPathLikeAnchor(tok);
        const ln = parsed.addedLines.find((l) => isProdLine(l) && ((isPath && matchesFileAnchor(l.file, tok)) || matchesCodeToken(l.codeOnly, tok)));
        if (ln) { obHit = { file: ln.file, lineNo: ln.lineNo, token: tok, snippet: snip(ln.raw) }; break; }
      }
      if (!obHit) {
        pushCheck(rule.id, "ears", "MAST-i", "WARN", `EARS SHALL obligation missing (${obToks.map((t) => `\`${snip(t, 40)}\``).join("/")}): ${snip(rule.clause, 120)}`, `${touched.file}:${touched.lineNo}`);
        continue;
      }
      const tested = parsed.testFiles.some((tf) => {
        if (SPEC_FIXTURE_ONLY_RE.test(tf)) return false;
        const tl = testAddedLines.filter((l) => l.file === tf);
        return tl.some((l) => l.raw.includes(rule.id) || obToks.some((t) => matchesCodeToken(l.commentFree, t) || l.raw.includes(t))) &&
          tl.some((l) => TEST_ASSERTION_RE.test(l.commentFree) && !isTautologicalAssertion(l.commentFree));
      });
      if (tested) pushCheck(rule.id, "ears", "MAST-i", "PASS", `EARS SHALL satisfied with test (\`${snip(obHit.token, 60)}\`).`, `${obHit.file}:${obHit.lineNo}`);
      else {
        const esc = matchesTestConstraint(testConstraints, obHit.file, obToks);
        pushCheck(rule.id, "ears", "MAST-iii", esc ? "FAIL" : "WARN", `EARS SHALL \`${snip(obHit.token, 60)}\` lacks test assertion (${rule.id}).`, `${obHit.file}:${obHit.lineNo}`, obHit.snippet);
      }
      continue;
    }
    let hit: { ev: string; snippet: string; token: string } | null = null;
    for (const token of rule.anchoredTokens) {
      const isPath = isPathLikeAnchor(token);
      const ln = parsed.addedLines.find((l) => (isPath || !isTestOrFixtureFile(l.file)) && ((isPath && matchesFileAnchor(l.file, token)) || matchesCodeToken(l.codeOnly, token)));
      if (ln) { hit = { ev: `${ln.file || "diff-line"}:${ln.lineNo}`, snippet: snip(ln.raw), token }; break; }
    }
    if (hit) pushCheck(rule.id, "ears", "MAST-i", "FAIL", `EARS SHALL NOT violated (\`${snip(hit.token, 80)}\`): ${snip(rule.clause, 140)}`, hit.ev, hit.snippet);
    else pushCheck(rule.id, "ears", "MAST-i", "PASS", `EARS SHALL NOT satisfied: ${snip(rule.clause, 140)}`);
  }

  // Rule 3: Boundary Dependency Direction (MAST-i)
  for (const bnd of spec?.boundaries ?? []) {
    if (!bnd.from || !bnd.to || bnd.from.toLowerCase() === bnd.to.toLowerCase()) {
      pushCheck(bnd.id, "boundary", "MAST-i", "N/A", `Boundary deferred: ${snip(bnd.raw, 140)}`);
      continue;
    }
    const ln = parsed.addedLines.find((l) => l.file && !isTestOrFixtureFile(l.file) && matchesModulePath(l.file, bnd.to!) && extractImportTargets(l.commentFree, l.file).some((t) => matchesImportOrDepTarget(t, bnd.from!)));
    if (ln) pushCheck(bnd.id, "boundary", "MAST-i", "FAIL", `Reverse dep: \`${snip(bnd.to, 60)}\` imports \`${snip(bnd.from, 60)}\`.`, `${ln.file}:${ln.lineNo}`, snip(ln.raw));
    else pushCheck(bnd.id, "boundary", "MAST-i", "PASS", `Boundary respected (${snip(bnd.from, 60)} -> ${snip(bnd.to, 60)})`);
  }

  // Rule 4a: Clarity Gate (MAST-i)
  if (spec) {
    const s = spec.snapshot;
    const hasMeta = s.clarityReady !== undefined || s.unresolvedType1 !== undefined || s.clarityScore !== undefined;
    const open = s.clarityReady === false || (s.unresolvedType1 ?? 0) > 0 || (s.clarityScore !== undefined && s.clarityScore < 85);
    if (open && parsed.nonDocProdFiles.length > 0) {
      const fp = parsed.nonDocProdFiles[0];
      pushCheck("CLARITY-GATE", "clarity-gate", "MAST-i", "WARN", `Clarity Gate open (score=${s.clarityScore ?? "n/a"}, ready=${s.clarityReady ?? "n/a"}, t1=${s.unresolvedType1 ?? 0}).`, `${fp}:${parsed.fileFirstLine.get(fp) ?? 1}`);
    } else if (hasMeta) pushCheck("CLARITY-GATE", "clarity-gate", "MAST-i", "PASS", "Clarity Gate satisfied.");
  }

  // Rule 4b: Type-1 Decisions (MAST-i/ii) — merged with unifiedAnchor.decisions
  const mergedDecisions: ContextDecision[] = [...(spec?.allDecisions ?? [])];
  const seenDecIds = new Set(mergedDecisions.map((d) => d.id));
  const mergedForbidden: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(spec?.decisionForbiddenTokens ?? {})) mergedForbidden[k] = [...v];
  for (const d of unifiedAnchor?.decisions ?? []) {
    const extra = d.door === "type1" ? extractForbiddenDecisionTokens(d.choice) : [];
    if (!seenDecIds.has(d.id)) {
      seenDecIds.add(d.id);
      mergedDecisions.push(d);
      if (extra.length > 0) mergedForbidden[d.id] = extra;
    } else if (extra.length > 0) {
      mergedForbidden[d.id] = Array.from(new Set([...(mergedForbidden[d.id] ?? []), ...extra]));
    }
  }
  for (const dec of mergedDecisions) {
    const forbidden = mergedForbidden[dec.id] ?? [];
    if (dec.door !== "type1" || forbidden.length === 0) {
      pushCheck(dec.id, "decision", "MAST-ii", "N/A", `Decision ${dec.id}[${dec.door}] deferred: ${snip(dec.choice, 120)}`);
      continue;
    }
    let hit: { ev: string; snippet: string; token: string } | null = null;
    for (const tok of forbidden) {
      const isPath = isPathLikeAnchor(tok);
      const ln = parsed.addedLines.find((l) => (isPath || !isTestOrFixtureFile(l.file)) && ((isPath && matchesFileAnchor(l.file, tok)) || matchesCodeToken(l.codeOnly, tok) || lineMatchesDependency(l, tok)));
      if (ln) { hit = { ev: `${ln.file || "diff-line"}:${ln.lineNo}`, snippet: snip(ln.raw), token: tok }; break; }
    }
    if (hit) pushCheck(dec.id, "decision", "MAST-i", "FAIL", `Type-1 ${dec.id} violated (\`${snip(hit.token, 80)}\`): ${snip(dec.choice, 120)}`, hit.ev, hit.snippet);
    else pushCheck(dec.id, "decision", "MAST-i", "PASS", `Type-1 ${dec.id} respected: ${snip(dec.choice, 120)}`);
  }

  // Rule 5: Pre-Mortem Mitigation (MAST-ii)
  for (const pm of spec?.preMortems ?? []) {
    if ((pm.likelihood !== "high" && pm.impact !== "high") || pm.anchoredTokens.length === 0) {
      pushCheck(pm.id, "pre-mortem", "MAST-ii", "N/A", `Pre-Mortem ${pm.id} (${pm.likelihood}/${pm.impact}) deferred.`);
      continue;
    }
    const tgt = findProdTokenHit(pm.anchoredTokens);
    if (!tgt) { pushCheck(pm.id, "pre-mortem", "MAST-ii", "N/A", `Pre-Mortem ${pm.id} untouched.`); continue; }
    const ev = `${tgt.file}:${tgt.lineNo}`;
    if (hasAlignedTestFile(tgt.file, parsed.testFiles)) pushCheck(pm.id, "pre-mortem", "MAST-ii", "PASS", `Pre-Mortem ${pm.id} covered by aligned test.`, ev);
    else pushCheck(pm.id, "pre-mortem", "MAST-ii", "WARN", `High Pre-Mortem ${pm.id} lacks aligned test: ${snip(pm.failureMode, 120)}`, ev);
  }

  // Rule 6: Test-Evidence Critic Gate (MAST-iii)
  let totalProdAdded = 0;
  for (const mf of parsed.nonDocProdFiles) {
    const n = parsed.prodAddedCountByFile.get(mf) ?? 0;
    totalProdAdded += n;
    if (n >= 8 && !hasAlignedTestFile(mf, parsed.testFiles)) {
      pushCheck("TEST-PRESENCE", "test-evidence", "MAST-iii", matchesTestConstraint(testConstraints, mf) ? "FAIL" : "WARN", `Prod \`${snip(mf, 80)}\` has ${n} added lines without aligned test.`, `${mf}:${parsed.fileFirstLine.get(mf) ?? 1}`);
    }
  }
  for (const tf of parsed.testFiles) {
    if (SPEC_FIXTURE_ONLY_RE.test(tf)) continue;
    const tl = testAddedLines.filter((l) => l.file === tf);
    const taut = tl.find((l) => isTautologicalAssertion(l.commentFree));
    if (taut) pushCheck("TEST-TAUTOLOGY", "test-evidence", "MAST-iii", "FAIL", `Tautological assertion in \`${snip(tf, 80)}\`.`, `${taut.file}:${taut.lineNo}`, snip(taut.raw));
    if (tl.length >= 3) {
      const starts = tl.reduce<number[]>((acc, l, i) => (TEST_BLOCK_START_RE.test(l.commentFree) ? [...acc, i] : acc), []);
      for (let b = 0; b < starts.length; b++) {
        const seg = tl.slice(starts[b], b + 1 < starts.length ? starts[b + 1] : tl.length);
        if (seg.length >= 3 && !seg.some((l) => TEST_ASSERTION_RE.test(l.commentFree))) {
          pushCheck("TEST-ASSERTION-FREE", "test-evidence", "MAST-iii", "WARN", `Multi-line test block (${seg.length} lines) has no assertions.`, `${tf}:${seg[0].lineNo}`, snip(seg[0].raw));
          break;
        }
      }
    }
  }
  if (totalProdAdded >= 8 || testConstraints.length > 0) {
    const errHit = parsed.addedLines.find((l) => isProdLine(l) && PROD_ERROR_FLOW_RE.test(l.commentFree));
    if (errHit && !testAddedLines.some((l) => TEST_NEG_INDICATOR_RE.test(l.raw))) {
      pushCheck("TEST-ERROR-PATH", "test-evidence", "MAST-iii", "WARN", "Exceptional/reject flow lacks negative-path test evidence.", `${errHit.file}:${errHit.lineNo}`, snip(errHit.raw));
    }
  }

  let blockers = 0, warnings = 0, passed = 0, abstained = 0;
  for (const c of checks) {
    if (c.status === "FAIL") blockers++;
    else if (c.status === "WARN") warnings++;
    else if (c.status === "PASS") passed++;
    else abstained++;
  }
  const rawBlock = spec
    ? formatMastAlignmentBlock(spec.snapshot, unifiedAnchor?.mission ?? null)
    : unifiedAnchor?.mission ? formatMastAlignmentBlock(null, unifiedAnchor.mission) : "";
  const evaluation: SpecDriftEvaluation = {
    contextDetected: true,
    specHash: spec?.specHash ?? unifiedAnchor?.specHash,
    topic: redactHostPaths(sanitizePromptData(spec?.snapshot.topic ?? unifiedAnchor?.topic ?? "Spec").normalize("NFC")),
    alignmentBlock: redactHostPaths(sanitizePromptData(rawBlock, { preserveNewlines: true }).normalize("NFC")),
    checks, blockers, warnings, passed, abstained,
    status: blockers > 0 ? "REJECTED" : warnings > 0 ? "CONDITIONAL" : "PASS",
  };
  if (canCache) {
    if (specDriftCache.size >= MAX_SPEC_DRIFT_CACHE_ENTRIES) {
      const oldest = specDriftCache.keys().next().value;
      if (oldest !== undefined) specDriftCache.delete(oldest);
    }
    specDriftCache.set(cacheKey, cloneSpecDriftEvaluation(evaluation));
  }
  return evaluation;
}

export function formatAdversarialReport(
  findings: LensReviewFinding[],
  totalDiffLines: number,
  options?: { touchedFiles?: string[]; diff?: string; specDrift?: SpecDriftEvaluation | null; mastBlock?: string },
): string {
  let report = `# 🛡️ Adversarial Review PRE-SCREEN — heuristic (${totalDiffLines} diff lines analyzed)\n\n`;
  report += `> ⚠️ **PRE-SCREEN ONLY** — これは正規表現ベースの軽量な事前スクリーニングであり、`;
  report += `swarm-loop Phase 4.5 / swarm-graph Phase G4.5 の**8-Agent 敵対的レビューの代替ではありません**。\n`;
  report += `> 本番は \`agent/agents/*-adversarial-reviewer.md\`(8体)を pi の \`subagent\` ツールで個別起動して実ファイルを意味的に検査すること。\n\n`;

  let blockers = 0;
  let warnings = 0;
  let notes = 0;
  const byLens = new Map<string, LensReviewFinding[]>();
  for (const f of findings) {
    if (f.severity === "blocker") blockers++;
    else if (f.severity === "warning") warnings++;
    else if (f.severity === "note") notes++;
    let bucket = byLens.get(f.lens);
    if (!bucket) {
      bucket = [];
      byLens.set(f.lens, bucket);
    }
    bucket.push(f);
  }

  const activeSpecDrift = options?.specDrift?.contextDetected ? options.specDrift : null;
  const totalBlockers = blockers + (activeSpecDrift?.blockers ?? 0);
  const totalWarnings = warnings + (activeSpecDrift?.warnings ?? 0);

  if (totalBlockers === 0 && totalWarnings === 0) {
    report +=
      notes === 0
        ? `✅ **PRE-SCREEN STATUS: PASS (no heuristic findings across ${HEURISTIC_LENSES.size} heuristic lenses; architecture/infra-config require subagent review)**\n\n`
        : `✅ **PRE-SCREEN STATUS: PASS (${notes} advisory note${notes === 1 ? "" : "s"}, no blockers/warnings; architecture/infra-config require subagent review)**\n\n`;
  } else if (totalBlockers > 0) {
    report += `❌ **PRE-SCREEN STATUS: REJECTED (${totalBlockers} blocker${totalBlockers === 1 ? "" : "s"} in heuristic pre-screen; still requires Phase 4.5 8-agent review)**\n\n`;
  } else {
    report += `⚠️ **PRE-SCREEN STATUS: CONDITIONAL (${totalWarnings} warning${totalWarnings === 1 ? "" : "s"} to verify; still requires Phase 4.5 8-agent review)**\n\n`;
  }

  const touchedFlags = options?.touchedFiles
    ? classifyTouchedConfigFiles(options.touchedFiles)
    : options?.diff
      ? classifyTouchedConfigFiles(options.diff)
      : null;

  for (const lens of REVIEW_LENSES) {
    const lensFindings = byLens.get(lens);
    if (!HEURISTIC_LENSES.has(lens)) {
      report += `### [—] Lens: \`${lens}\` (not covered by heuristic pre-screen)\n`;
      report += `- Requires \`${lens}-adversarial-reviewer\` subagent (semantic file review) at Phase 4.5 / G4.5. Heuristic result is NOT authoritative for this lens.\n`;
      if (touchedFlags && lens === "architecture" && touchedFlags.proto.length > 0) {
        report += `- Touched schema/interface files requiring architecture review: ${touchedFlags.proto.join(", ")}\n`;
      } else if (touchedFlags && lens === "infra-config" && touchedFlags.allFlagged.length > 0) {
        report += `- Touched infra/config files requiring infra-config review: ${touchedFlags.allFlagged.join(", ")}\n`;
      }
      report += "\n";
      continue;
    }
    const lensCount = lensFindings ? lensFindings.length : 0;
    report += `### [${lensCount > 0 ? "⚠️" : "✓"}] Lens: \`${lens}\`\n`;
    if (!lensFindings || lensCount === 0) {
      report += `- No violations found.\n\n`;
    } else {
      for (const f of lensFindings) {
        report += `- **[${f.severity.toUpperCase()}]**: ${f.message}\n`;
        if (f.lineSnippet) report += `  \`${f.lineSnippet}\`\n`;
        if (f.severity === "blocker") {
          report += `  - **Repro/Evidence**: ${f.reproEvidence ?? f.lineSnippet ?? "missing (blocker requires concrete file:line or repro command)"}\n`;
        }
      }
      report += "\n";
    }
  }

  if (activeSpecDrift) {
    const icon = activeSpecDrift.blockers > 0 ? "❌" : activeSpecDrift.warnings > 0 ? "⚠️" : "✓";
    const hashTag = activeSpecDrift.specHash ? ` [${sanitizeSpecSnippet(activeSpecDrift.specHash, 16)}]` : "";
    report += `### [${icon}] Spec-to-Diff Alignment (MAST Cat i/ii/iii — CONTEXT.md${hashTag})\n`;
    const mastRaw = options?.mastBlock ?? activeSpecDrift.alignmentBlock ?? "";
    if (mastRaw.trim().length > 0) {
      const mastClean = redactHostPaths(sanitizePromptData(mastRaw, { preserveNewlines: true }).normalize("NFC").trim());
      for (const line of mastClean.split(/\r?\n/u)) {
        if (line.trim()) report += `> ${line.trim()}\n`;
      }
    }
    report += `- Binary checklist: ${activeSpecDrift.passed} PASS, ${activeSpecDrift.blockers} FAIL, ${activeSpecDrift.warnings} WARN, ${activeSpecDrift.abstained} N/A (deferred to semantic 8-Agent review)\n`;
    for (const c of activeSpecDrift.checks) {
      if (c.status !== "FAIL" && c.status !== "WARN") continue;
      report += `- **[${c.status}/${c.severity.toUpperCase()}] [${sanitizeSpecSnippet(c.specId, 32)}] (${c.mastCategory})**: ${redactHostPaths(sanitizePromptData(c.message))}\n`;
      if (c.lineSnippet) {
        report += `  \`${redactHostPaths(sanitizePromptData(c.lineSnippet))}\`\n`;
      }
      if (c.reproEvidence) {
        report += `  - **Repro/Evidence**: ${redactHostPaths(sanitizePromptData(c.reproEvidence))}\n`;
      }
    }
    report += "\n";
  }

  return report.trim();
}

export interface ModelVote {
  modelName: string;
  verdict: "PASS" | "FAIL";
  rationale: string;
  concerns?: string[];
  heuristic?: boolean;
  reproEvidence?: string | string[];
  confidence?: number;
}

export interface GroundedDissent {
  modelName: string;
  evidence: string[];
  concerns: string[];
}

export interface ConsensusVerdict {
  approved: boolean;
  independentApproved: boolean;
  allHeuristic: boolean;
  anyHeuristic: boolean;
  unanimous: boolean;
  passCount: number;
  failCount: number;
  totalVotes: number;
  votes: ModelVote[];
  report: string;
  mode?: "unanimous" | "majority-sentinel";
  groundedDissents?: GroundedDissent[];
  minoritySentinelTriggered?: boolean;
}

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_GIT_MAX_BUFFER = 10 * 1024 * 1024;
const GIT_SAFE_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "diff.external=",
] as const;

function buildGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    LC_ALL: "C",
  };
  delete env.GIT_EXTERNAL_DIFF;
  return env;
}

function assertSafeGitRef(baseRef: string): string {
  if (baseRef.includes("\0") || baseRef.startsWith("-")) {
    throw new Error(`Invalid git baseRef: "${baseRef}"`);
  }
  return baseRef;
}

export function runGitDiff(cwd: string, baseRef?: string): string {
  const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
  const ref = assertSafeGitRef(baseRef || "HEAD");
  const res = spawnSync("git", [...GIT_SAFE_CONFIG_ARGS, "diff", "--no-ext-diff", "--end-of-options", ref, "--"], {
    cwd,
    encoding: "utf-8",
    maxBuffer: DEFAULT_GIT_MAX_BUFFER,
    timeout: DEFAULT_GIT_TIMEOUT_MS,
    killSignal: "SIGTERM",
    env: buildGitEnv(),
  });
  if (res.error) throw res.error;
  return typeof res.stdout === "string" ? res.stdout : "";
}

async function runGitAsync(
  cwd: string,
  args: string[],
  opts?: { timeoutMs?: number; maxBufferBytes?: number; signal?: AbortSignal },
): Promise<string> {
  const { spawn } = await import("node:child_process");
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBufferBytes = opts?.maxBufferBytes ?? DEFAULT_GIT_MAX_BUFFER;
  const signal = opts?.signal;

  if (signal?.aborted) {
    throw new Error("Aborted");
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let hasExited = false;
    let terminating = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let escalationTimer: ReturnType<typeof setTimeout> | null = null;
    let forceResolveTimer: ReturnType<typeof setTimeout> | null = null;
    let totalStdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let abortHandler: (() => void) | null = null;

    let child: ReturnType<typeof spawn>;

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (escalationTimer) {
        clearTimeout(escalationTimer);
        escalationTimer = null;
      }
      if (forceResolveTimer) {
        clearTimeout(forceResolveTimer);
        forceResolveTimer = null;
      }
      if (signal && abortHandler) {
        signal.removeEventListener("abort", abortHandler);
        abortHandler = null;
      }
    };

    const finish = (err: Error | null, output = "") => {
      if (settled) return;
      settled = true;
      cleanup();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      if (err) reject(err);
      else resolve(output);
    };

    const killGroup = (sig: NodeJS.Signals) => {
      if (child?.pid && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            // already gone
          }
        }
      }
    };

    const terminateChild = (reasonError: Error) => {
      if (terminating || settled) return;
      terminating = true;
      killGroup("SIGTERM");
      escalationTimer = setTimeout(() => {
        if (!hasExited) {
          killGroup("SIGKILL");
        }
        forceResolveTimer = setTimeout(() => {
          finish(reasonError);
        }, 1000);
        forceResolveTimer.unref?.();
      }, 3000);
      escalationTimer.unref?.();
    };

    try {
      const safeArgs =
        args[0] === "diff" && !args.includes("--no-ext-diff")
          ? ["diff", "--no-ext-diff", ...args.slice(1)]
          : args;
      child = spawn("git", [...GIT_SAFE_CONFIG_ARGS, ...safeArgs], {
        cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildGitEnv(),
      });
    } catch (err: any) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        terminateChild(new Error(`git ${args[0] || "command"} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    if (signal) {
      abortHandler = () => {
        terminateChild(new Error("Aborted"));
      };
      if (signal.aborted) {
        abortHandler();
      } else {
        signal.addEventListener("abort", abortHandler, { once: true });
      }
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalStdoutBytes += buf.length;
      if (totalStdoutBytes > maxBufferBytes) {
        terminateChild(new Error(`git stdout exceeded maxBuffer (${maxBufferBytes} bytes)`));
        return;
      }
      stdoutChunks.push(buf);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrChunks.length < 32) {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
    });

    child.on("exit", () => {
      hasExited = true;
    });

    child.on("error", (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });

    child.on("close", (code) => {
      if (settled) return;
      if (terminating) {
        finish(new Error("git process terminated"));
        return;
      }
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf-8").trim();
        finish(new Error(stderr || `git exited with code ${code ?? "null"}`));
        return;
      }
      finish(null, Buffer.concat(stdoutChunks).toString("utf-8"));
    });
  });
}

function extractGroundedEvidenceFromVote(vote: ModelVote): string[] {
  const evidence = new Set<string>();
  const addFromText = (text: string) => {
    FILE_LINE_EVIDENCE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FILE_LINE_EVIDENCE_RE.exec(text)) !== null) {
      evidence.add(m[1]);
    }
  };
  if (typeof vote.reproEvidence === "string" && vote.reproEvidence.trim().length > 0) {
    evidence.add(vote.reproEvidence.trim());
    addFromText(vote.reproEvidence);
  } else if (Array.isArray(vote.reproEvidence)) {
    for (const item of vote.reproEvidence) {
      if (typeof item === "string" && item.trim().length > 0) {
        evidence.add(item.trim());
        addFromText(item);
      }
    }
  }
  if (Array.isArray(vote.concerns)) {
    for (const c of vote.concerns) {
      if (typeof c === "string") addFromText(c);
    }
  }
  if (typeof vote.rationale === "string") {
    addFromText(vote.rationale);
  }
  return Array.from(evidence);
}

export interface CriticEvidenceGroundingItem {
  modelName: string;
  cited: string[];
  verified: string[];
  unverified: string[];
  status: "VERIFIED" | "UNVERIFIED_EVIDENCE" | "NO_CITATIONS";
}

export interface CriticEvidenceGroundingResult {
  allGrounded: boolean;
  modifiedFiles: string[];
  results: CriticEvidenceGroundingItem[];
}

export function verifyCriticEvidenceGrounding(votes: readonly ModelVote[], diff: string): CriticEvidenceGroundingResult {
  const modifiedFiles = parseDiffForSpec(diff || "").modifiedFiles;
  const results: CriticEvidenceGroundingItem[] = [];
  for (const vote of votes) {
    if (vote.verdict !== "FAIL") continue;
    const citedSet = new Set<string>();
    for (const item of extractGroundedEvidenceFromVote(vote)) {
      FILE_LINE_EVIDENCE_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = FILE_LINE_EVIDENCE_RE.exec(item)) !== null) citedSet.add(m[1]);
    }
    const cited = Array.from(citedSet);
    const verified: string[] = [];
    const unverified: string[] = [];
    for (const tok of cited) {
      const f = normDiffPath(tok.slice(0, tok.lastIndexOf(":")));
      (modifiedFiles.some((mf) => mf === f || mf.endsWith(`/${f}`)) ? verified : unverified).push(tok);
    }
    results.push({
      modelName: vote.modelName, cited, verified, unverified,
      status: cited.length === 0 ? "NO_CITATIONS" : unverified.length > 0 ? "UNVERIFIED_EVIDENCE" : "VERIFIED",
    });
  }
  return { allGrounded: results.every((r) => r.unverified.length === 0), modifiedFiles, results };
}

export function evaluateConsensus(
  votes: ModelVote[],
  options?: { requireIndependentModels?: boolean; mode?: "unanimous" | "majority-sentinel" },
): ConsensusVerdict {
  const mode = options?.mode ?? "unanimous";
  const totalVotes = votes.length;
  const passCount = votes.filter((v) => v.verdict === "PASS").length;
  const failCount = totalVotes - passCount;
  const unanimous = totalVotes > 0 && passCount === totalVotes;
  const allHeuristic = totalVotes > 0 && votes.every((v) => v.heuristic);
  const anyHeuristic = totalVotes > 0 && votes.some((v) => v.heuristic);
  const independentApproved = unanimous && !anyHeuristic;

  const groundedDissents: GroundedDissent[] = [];
  for (const v of votes) {
    if (v.verdict !== "FAIL") continue;
    const evidence = extractGroundedEvidenceFromVote(v);
    if (evidence.length > 0) {
      groundedDissents.push({
        modelName: v.modelName,
        evidence,
        concerns: v.concerns ? [...v.concerns] : [],
      });
    }
  }

  let approved: boolean;
  let minoritySentinelTriggered = false;
  if (mode === "majority-sentinel") {
    const hasMajority = totalVotes > 0 && passCount > totalVotes / 2;
    const hasGroundedDissent = groundedDissents.length > 0;
    minoritySentinelTriggered = hasMajority && hasGroundedDissent;
    approved = hasMajority && !hasGroundedDissent && (!options?.requireIndependentModels || !anyHeuristic);
  } else {
    minoritySentinelTriggered = !unanimous && groundedDissents.length > 0;
    approved = options?.requireIndependentModels ? independentApproved : unanimous;
  }

  let report = `# ⚖️ Multi-Model Unanimous Consensus Report\n\n`;
  if (allHeuristic) {
    report += approved
      ? `✅ **PRE-SCREEN STATUS: PASS (deterministic heuristic, no independent model votes)**\n`
      : `❌ **PRE-SCREEN STATUS: FAIL (deterministic heuristic, no independent model votes)**\n`;
    report += `This run used the local deterministic heuristic only. For true 3-model\nunanimous consensus, invoke the external consensus workflow (claude_code /\nantigravity / hermes_query bridges) on the same diff.\n\n`;
  } else if (anyHeuristic) {
    report += approved
      ? `⚠️ **STATUS: PASS with heuristic fallback votes (not full model unanimity)**\n`
      : `❌ **STATUS: REJECTED (${failCount}/${totalVotes} votes flagged concerns)**\n`;
    report += `One or more votes were produced by the deterministic heuristic; treat the\nresult as provisional until independent model consensus is available.\n\n`;
  } else if (mode === "majority-sentinel") {
    if (approved) {
      report += `✅ **CONSENSUS STATUS: APPROVED (${passCount}/${totalVotes} MAJORITY PASS, no grounded minority dissent)**\n\n`;
    } else if (minoritySentinelTriggered) {
      report += `❌ **CONSENSUS STATUS: REJECTED (MINORITY SENTINEL — ${groundedDissents.length} grounded dissent(s) overturned ${passCount}/${totalVotes} majority)**\n\n`;
    } else {
      report += `❌ **CONSENSUS STATUS: REJECTED (${failCount}/${totalVotes} models flagged concerns)**\n\n`;
    }
  } else if (approved) {
    report += `✅ **CONSENSUS STATUS: APPROVED (3/3 UNANIMOUS PASS)**\n`;
    report += `All 3 independent frontier model perspectives approved the proposed changes.\n\n`;
  } else {
    report += `❌ **CONSENSUS STATUS: REJECTED (${failCount}/${totalVotes} models flagged concerns)**\n`;
    report += `Strict unanimous approval policy failed. Changes must address all reviewer objections before gate pass.\n\n`;
  }

  report += `### Reviewer Breakdown:\n`;
  if (allHeuristic) {
    const v = votes[0];
    const icon = v.verdict === "PASS" ? "✅ PASS" : "❌ FAIL";
    report += `- **[${icon}] Deterministic heuristic pre-screen**\n`;
    report += `  Rationale: ${v.rationale}\n`;
    if (v.concerns && v.concerns.length > 0) {
      report += `  Concerns:\n`;
      for (const c of v.concerns) report += `    - ${c}\n`;
    }
    report += `- (heuristic-only run: no independent model invocations were made)\n`;
  } else {
    for (const v of votes) {
      const icon = v.verdict === "PASS" ? "✅ PASS" : "❌ FAIL";
      report += `- **[${icon}] ${v.modelName}**\n`;
      report += `  Rationale: ${v.rationale}\n`;
      if (v.concerns && v.concerns.length > 0) {
        report += `  Concerns:\n`;
        for (const c of v.concerns) report += `    - ${c}\n`;
      }
      if (v.reproEvidence) {
        const evList = Array.isArray(v.reproEvidence) ? v.reproEvidence : [v.reproEvidence];
        if (evList.length > 0) {
          report += `  Evidence: ${evList.join(", ")}\n`;
        }
      }
    }
  }

  return {
    approved,
    independentApproved,
    allHeuristic,
    anyHeuristic,
    unanimous,
    passCount,
    failCount,
    totalVotes,
    votes,
    report: report.trim(),
    mode,
    groundedDissents,
    minoritySentinelTriggered,
  };
}

export function parseDiffHeuristicReview(
  diff: string,
  modelName: string,
  opts?: { specDrift?: SpecDriftEvaluation | null },
): ModelVote {
  let hasSecret = false;
  let hasInvariant = false;

  forEachLine(diff, (line) => {
    if (!line.startsWith("+") || line.startsWith("+++")) return;
    if (hasSecret && hasInvariant) return;
    const added = line.slice(1);
    if (
      !hasSecret &&
      (HEURISTIC_SECRET_ASSIGN_RE.test(added) ||
        PRIVATE_KEY_HEADER_RE.test(added) ||
        PROVIDER_TOKEN_RE.test(added))
    ) {
      hasSecret = true;
    }
    if (!hasInvariant && INVARIANT_VIOLATION_RE.test(added)) {
      hasInvariant = true;
    }
  });

  const issues: string[] = [];
  if (hasSecret) {
    issues.push("Plaintext credential / secret key pattern identified.");
  }
  if (hasInvariant) {
    issues.push("Invariant / Vald Law violation detected (protobuf edit, bare panic/log.Fatal, or discarded error).");
  }

  const specEvidence: string[] = [];
  const specDrift = opts?.specDrift;
  if (specDrift && specDrift.contextDetected) {
    for (const c of specDrift.checks) {
      if (c.status !== "FAIL") continue;
      const cleanId = sanitizeSpecSnippet(c.specId, 32);
      const cleanMsg = redactHostPaths(sanitizePromptData(c.message));
      const cleanEv = c.reproEvidence ? redactHostPaths(sanitizePromptData(c.reproEvidence)) : "";
      issues.push(cleanEv ? `[CONTEXT.md ${cleanId}] ${cleanMsg} (${cleanEv})` : `[CONTEXT.md ${cleanId}] ${cleanMsg}`);
      if (cleanEv) {
        specEvidence.push(`${cleanEv} (CONTEXT.md ${cleanId})`);
      }
    }
  }

  if (issues.length > 0) {
    const vote: ModelVote = {
      modelName,
      verdict: "FAIL",
      rationale: `Rejected due to ${issues.length} critical safety/invariant violation(s).`,
      concerns: issues,
      heuristic: true,
    };
    if (specEvidence.length > 0) {
      vote.reproEvidence = specEvidence;
    }
    return vote;
  }

  return {
    modelName,
    verdict: "PASS",
    rationale: "Clean diff with no invariant violations, syntax regressions, or security leaks.",
    heuristic: true,
  };
}

export interface BlindReviewCandidateInput {
  id?: string;
  author?: string;
  model?: string;
  diff: string;
  rationale?: string;
}

export interface BlindReviewCandidate {
  anonymousLabel: string;
  originalIndex: number;
  diff: string;
  rationale?: string;
}

export interface SwappedReviewPair {
  pairId: string;
  order: "forward" | "swapped";
  first: BlindReviewCandidate;
  second: BlindReviewCandidate;
}

function redactTextTokens(
  text: string,
  author?: string,
  model?: string,
  trimResult = false,
): string {
  let out = text.replace(CONFIDENCE_SCORE_RE, "[REDACTED_SCORE]");
  for (const token of [author, model]) {
    if (token && token.trim().length >= 2) {
      const esc = token.trim().replace(REGEX_ESCAPE_RE, "\\$&");
      out = out.replace(new RegExp(esc, "gi"), "[REDACTED]");
    }
  }
  return trimResult ? out.trim() : out;
}

function redactIdentityAndConfidence(
  rationale: string | undefined,
  author?: string,
  model?: string,
): string | undefined {
  if (!rationale) return rationale;
  return redactTextTokens(rationale, author, model, true);
}

function findCommentStartInCodeLine(body: string): { index: number; blockOpen: boolean } {
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote !== null) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && body[i + 1] === "/") {
      return { index: i, blockOpen: false };
    }
    if (ch === "/" && body[i + 1] === "*") {
      return { index: i, blockOpen: true };
    }
    if (ch === "#" && !/^#(?:include|define|ifdef|ifndef|endif|pragma|if|else|elif)\b/.test(body.slice(i))) {
      return { index: i, blockOpen: false };
    }
    if (ch === "<" && body.startsWith("<!--", i)) {
      return { index: i, blockOpen: false };
    }
  }
  return { index: -1, blockOpen: false };
}

const BLOCK_COMMENT_END = "*" + "/";

function redactDiffComments(diff: string, author?: string, model?: string): string {
  if (!diff) return diff;
  const lineEnding = diff.includes("\r\n") ? "\r\n" : "\n";
  const outLines: string[] = [];
  let inBlockComment = false;

  forEachLine(diff, (line) => {
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("@@ ")
    ) {
      inBlockComment = false;
      outLines.push(line);
      return;
    }
    if (!line.startsWith("+") && !line.startsWith("-") && !line.startsWith(" ")) {
      outLines.push(line);
      return;
    }
    const prefix = line[0];
    const body = line.slice(1);
    if (inBlockComment) {
      const endIdx = body.indexOf(BLOCK_COMMENT_END);
      if (endIdx === -1) {
        outLines.push(prefix + redactTextTokens(body, author, model, false));
      } else {
        inBlockComment = false;
        const commentPart = body.slice(0, endIdx + 2);
        const rest = body.slice(endIdx + 2);
        outLines.push(prefix + redactTextTokens(commentPart, author, model, false) + rest);
      }
      return;
    }
    const hit = findCommentStartInCodeLine(body);
    if (hit.index === -1) {
      outLines.push(line);
      return;
    }
    const before = body.slice(0, hit.index);
    const commentSlice = body.slice(hit.index);
    if (hit.blockOpen) {
      const closeIdx = commentSlice.indexOf(BLOCK_COMMENT_END, 2);
      if (closeIdx === -1) {
        inBlockComment = true;
        outLines.push(prefix + before + redactTextTokens(commentSlice, author, model, false));
      } else {
        const blockPart = commentSlice.slice(0, closeIdx + 2);
        const tail = commentSlice.slice(closeIdx + 2);
        outLines.push(prefix + before + redactTextTokens(blockPart, author, model, false) + tail);
      }
      return;
    }
    outLines.push(prefix + before + redactTextTokens(commentSlice, author, model, false));
  });

  return outLines.join(lineEnding);
}

export function prepareBlindReviewCandidates(
  candidates: BlindReviewCandidateInput[],
  seed?: number,
): BlindReviewCandidate[] {
  const indexed = candidates.map((c, idx) => ({
    originalIndex: idx,
    diff: redactDiffComments(c.diff, c.author, c.model),
    rationale: redactIdentityAndConfidence(c.rationale, c.author, c.model),
  }));
  let state = (seed ?? indexed.reduce((acc, c) => acc ^ (c.diff.length * 2654435761 + c.originalIndex), 0x9e3779b9)) >>> 0;
  const nextRand = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  for (let i = indexed.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    [indexed[i], indexed[j]] = [indexed[j], indexed[i]];
  }
  return indexed.map((item, pos) => ({
    anonymousLabel: `Candidate ${String.fromCharCode(65 + (pos % 26))}${pos >= 26 ? Math.floor(pos / 26) : ""}`,
    originalIndex: item.originalIndex,
    diff: item.diff,
    rationale: item.rationale,
  }));
}

export function buildSwappedReviewPairs(candidates: BlindReviewCandidate[]): SwappedReviewPair[] {
  const pairs: SwappedReviewPair[] = [];
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const pairId = `${i}-${j}`;
      pairs.push({
        pairId,
        order: "forward",
        first: candidates[i],
        second: candidates[j],
      });
      pairs.push({
        pairId,
        order: "swapped",
        first: candidates[j],
        second: candidates[i],
      });
    }
  }
  return pairs;
}

export interface DiffTestAlignmentResult {
  aligned: boolean;
  vacuous: boolean;
  modifiedFiles: string[];
  reason: string;
}

const ENV_ASSIGNMENT_PREFIX_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/;
const WRAPPER_CMD_PREFIX_RE =
  /^(?:(?:env(?:\s+-[A-Za-z]+|\s+[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*))*)|command|exec|nice(?:\s+-n\s+-?\d+)?|time|timeout\s+\S+)\s+/i;
const SHELL_C_WRAPPER_RE = /^(?:(?:ba|z|da|k)?sh)\s+(?:-[a-z]*c[a-z]*)\s+(['"])([\s\S]*)\1\s*$/i;
const SUBSHELL_WRAPPER_RE = /^(?:\$\(([\s\S]*)\)|\(([\s\S]*)\)|\{\s*([\s\S]*?)\s*;?\s*\})$/;
const VACUOUS_SEGMENT_ONLY_RE = /^(?:true|:|exit\s+0)$/i;

function unwrapCommandSegment(segment: string): string {
  let cur = segment.trim();
  for (let i = 0; i < 8; i++) {
    const prev = cur;
    cur = cur.replace(ENV_ASSIGNMENT_PREFIX_RE, "").trim();
    cur = cur.replace(WRAPPER_CMD_PREFIX_RE, "").trim();
    const shMatch = cur.match(SHELL_C_WRAPPER_RE);
    if (shMatch) {
      cur = shMatch[2].trim();
      continue;
    }
    const subMatch = cur.match(SUBSHELL_WRAPPER_RE);
    if (subMatch) {
      cur = (subMatch[1] ?? subMatch[2] ?? subMatch[3] ?? "").trim();
      continue;
    }
    if (cur === prev) break;
  }
  return cur;
}

function splitShellSegments(cmd: string): string[] {
  const segments: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote !== null) {
      if (ch === "\\" && quote !== "'") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      segments.push(cmd.slice(start, i));
      start = i + 1;
    } else if ((ch === "&" && cmd[i + 1] === "&") || (ch === "|" && cmd[i + 1] === "|")) {
      segments.push(cmd.slice(start, i));
      i++;
      start = i + 1;
    } else if (ch === "|") {
      segments.push(cmd.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(cmd.slice(start));
  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

function isVacuousTestCommand(cmd: string): boolean {
  if (!cmd) return true;
  if (VACUOUS_CMD_PREFIX_RE.test(cmd)) return true;
  if (VACUOUS_CMD_SUFFIX_RE.test(cmd)) return true;
  if (VACUOUS_PIPE_SINK_RE.test(cmd)) return true;
  if (VACUOUS_SKIP_FLAG_RE.test(cmd)) return true;
  if (VACUOUS_GO_EMPTY_RUN_RE.test(cmd)) return true;
  if (VACUOUS_BUN_EMPTY_FILTER_RE.test(cmd)) return true;
  if (VACUOUS_PYTEST_EMPTY_FILTER_RE.test(cmd)) return true;
  if (VACUOUS_JS_EMPTY_FILTER_RE.test(cmd)) return true;
  if (VACUOUS_CARGO_LIST_RE.test(cmd)) return true;

  const unwrappedWhole = unwrapCommandSegment(cmd);
  if (unwrappedWhole !== cmd && isVacuousTestCommand(unwrappedWhole)) {
    return true;
  }

  const segments = splitShellSegments(cmd);
  if (segments.length === 0) return true;
  const unwrappedSegments = segments.map(unwrapCommandSegment);
  if (unwrappedSegments.every((s) => VACUOUS_CMD_PREFIX_RE.test(s) || VACUOUS_SEGMENT_ONLY_RE.test(s))) {
    return true;
  }
  if (segments.length > 1) {
    const tail = unwrappedSegments[unwrappedSegments.length - 1];
    if (VACUOUS_SEGMENT_ONLY_RE.test(tail)) return true;
  }
  return unwrappedSegments.some(
    (s) =>
      VACUOUS_SKIP_FLAG_RE.test(s) ||
      VACUOUS_GO_EMPTY_RUN_RE.test(s) ||
      VACUOUS_BUN_EMPTY_FILTER_RE.test(s) ||
      VACUOUS_PYTEST_EMPTY_FILTER_RE.test(s) ||
      VACUOUS_JS_EMPTY_FILTER_RE.test(s) ||
      VACUOUS_CARGO_LIST_RE.test(s),
  );
}

function dirsOverlapWithBoundary(dirA: string, dirB: string): boolean {
  if (dirA === dirB) return true;
  if (dirA === "." || dirB === ".") return false;
  return dirA.startsWith(dirB + "/") || dirB.startsWith(dirA + "/");
}

export function checkDiffTestAlignment(
  diff: string,
  command: string,
  executedFiles?: string[],
): DiffTestAlignmentResult {
  const modifiedFileSet = new Set<string>();
  forEachLine(diff, (line) => {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      if (p && p !== "/dev/null") {
        modifiedFileSet.add(p.replace(DIFF_B_PREFIX_RE, ""));
      }
    } else if (line.startsWith("diff --git ")) {
      const m = line.match(DIFF_GIT_HEADER_RE);
      if (m && m[2]) {
        modifiedFileSet.add(m[2]);
      }
    }
  });
  const modifiedFiles = Array.from(modifiedFileSet);
  const cmd = (command || "").trim();
  if (isVacuousTestCommand(cmd)) {
    return {
      aligned: false,
      vacuous: true,
      modifiedFiles,
      reason: `Vacuous or skipped verification command ("${cmd || "<empty>"}") for ${modifiedFiles.length} modified file(s).`,
    };
  }
  if (modifiedFiles.length > 0 && Array.isArray(executedFiles)) {
    if (executedFiles.length === 0) {
      return {
        aligned: false,
        vacuous: true,
        modifiedFiles,
        reason: "Executed test file list is empty despite modified diff hunks.",
      };
    }
    const modDirs = new Set<string>();
    const modMeta = modifiedFiles.map((mf) => {
      const dir = path.posix.dirname(mf);
      modDirs.add(dir);
      return {
        dir,
        stem: path.posix.basename(mf).replace(FILE_EXT_RE, ""),
      };
    });
    const touchesSameScope = executedFiles.some((ef) => {
      const normEf = ef.replaceAll("\\", "/").replace(LEADING_DOT_SLASH_RE, "");
      const dir = path.posix.dirname(normEf);
      const base = path.posix.basename(normEf).replace(TEST_FILE_SUFFIX_RE, "").replace(GO_TEST_SUFFIX_RE, "");
      if (modDirs.has(dir)) return true;
      return modMeta.some(
        (meta) => (base.length > 0 && meta.stem === base) || dirsOverlapWithBoundary(meta.dir, dir),
      );
    });
    if (!touchesSameScope) {
      return {
        aligned: false,
        vacuous: true,
        modifiedFiles,
        reason: `Executed tests (${executedFiles.join(", ")}) do not overlap modified packages (${Array.from(modDirs).join(", ")}).`,
      };
    }
  }
  return {
    aligned: true,
    vacuous: false,
    modifiedFiles,
    reason: "Verification command aligns with modified diff hunks.",
  };
}

let ponytailCorePromise: Promise<typeof import("./ponytail-guard-core")> | null = null;
function loadPonytailCore() {
  if (!ponytailCorePromise) ponytailCorePromise = import("./ponytail-guard-core");
  return ponytailCorePromise;
}

let grillCorePromise: Promise<typeof import("./grill-elicitation-core")> | null = null;
function loadGrillCore() {
  if (!grillCorePromise) grillCorePromise = import("./grill-elicitation-core");
  return grillCorePromise;
}

async function runAdversarialReviewCore(cwd: string, diffArgs: string[], signal?: AbortSignal) {
  const diff = await runGitAsync(cwd, diffArgs, { signal });
  const findings = evaluateDiffLenses(diff);
  const [specContract, unifiedAnchor] = await Promise.all([
    loadBoundedContextForReview(cwd),
    detectUnifiedSpecAnchor(cwd).catch(() => null),
  ]);
  const specDrift = evaluateSpecDrift(diff, specContract, unifiedAnchor);
  const report = formatAdversarialReport(findings, countLinesStreaming(diff), {
    diff,
    ...(specDrift.contextDetected ? { specDrift } : {}),
  });
  return { findings, specDrift, report };
}

export async function executeAdversarialReview(params: { stagedOnly?: boolean }, ctx: any, signal?: AbortSignal) {
  try {
    const diffArgs = params?.stagedOnly ? ["diff", "--no-ext-diff", "--cached"] : ["diff", "--no-ext-diff", "HEAD"];
    const { findings, specDrift, report } = await runAdversarialReviewCore(ctx.cwd, diffArgs, signal);
    return {
      content: [{ type: "text" as const, text: report }],
      details: {
        findingsCount: findings.length,
        contextDetected: specDrift.contextDetected,
        specDriftBlockers: specDrift.blockers,
        specDriftWarnings: specDrift.warnings,
        ...(specDrift.specHash ? { specHash: specDrift.specHash } : {}),
      },
    };
  } catch (e: any) {
    return { content: [{ type: "text" as const, text: `Failed to inspect git diff: ${e.message}` }], details: { error: e.message } };
  }
}

export async function handleAdversarialReviewCommand(ctx: any, signal?: AbortSignal) {
  try {
    const { findings, specDrift, report } = await runAdversarialReviewCore(ctx.cwd, ["diff", "--no-ext-diff", "HEAD"], signal);
    ctx.ui.notify(report, findings.some((f) => f.severity === "blocker") || specDrift.blockers > 0 ? "error" : "info");
  } catch (e: any) {
    ctx.ui.notify(`Review error: ${e.message}`, "error");
  }
}

export async function executeConsensusVerification(params: { baseRef?: string }, ctx: any) {
  try {
    const { getConsensusModels } = await import("./model-catalog");
    const diff = runGitDiff(ctx.cwd, params?.baseRef);
    const votes = getConsensusModels(ctx.cwd).map((m) => parseDiffHeuristicReview(diff, m.label));
    const verdict = evaluateConsensus(votes);
    return {
      content: [{ type: "text" as const, text: verdict.report }],
      details: {
        approved: verdict.approved,
        independentApproved: verdict.independentApproved,
        allHeuristic: verdict.allHeuristic,
        anyHeuristic: verdict.anyHeuristic,
      },
    };
  } catch (e: any) {
    return {
      content: [{ type: "text" as const, text: `Consensus check failed: ${e.message}` }],
      details: { error: e.message },
    };
  }
}

export async function handleConsensusCommand(ctx: any) {
  try {
    const { getConsensusModels } = await import("./model-catalog");
    const diff = runGitDiff(ctx.cwd);
    const votes = getConsensusModels(ctx.cwd).map((m) => parseDiffHeuristicReview(diff, m.label));
    const verdict = evaluateConsensus(votes);
    ctx.ui.notify(verdict.report, verdict.approved ? "info" : "error");
  } catch (e: any) {
    ctx.ui.notify(`Consensus error: ${e.message}`, "error");
  }
}

const MAX_AUDIT_FILE_BYTES = 1024 * 1024;

export async function executePonytailAudit(
  args: any,
  ctx: any,
  signal?: AbortSignal,
): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown> }> {
  const { getLadderSteps, auditCode, auditDiff, formatAuditReport } = await loadPonytailCore();
  const action = args.action || "ladder";
  const repoRoot = ctx?.cwd || process.cwd();

  if (action === "ladder") {
    const steps = getLadderSteps();
    let md = `# 🪜 Ponytail 7-Step Anti-Overengineering Logic Ladder\n\n`;
    md += `*Always solve at the highest step possible before moving down:*\n\n`;
    for (const s of steps) {
      md += `### Step ${s.step}: ${s.name}\n`;
      md += `• **Question**: "${s.question}"\n`;
      md += `• **Rule**: ${s.rule}\n\n`;
    }
    return { content: [{ type: "text", text: md.trim() }], details: { stepsCount: steps.length } };
  }

  if (action === "audit_diff") {
    let diffContent = args.diff;
    if (!diffContent) {
      try {
        diffContent = await runGitAsync(repoRoot, ["diff", "--no-ext-diff", "HEAD"], { signal });
        if (!diffContent.trim()) {
          diffContent = await runGitAsync(repoRoot, ["diff", "--no-ext-diff", "--cached"], { signal });
        }
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `❌ Failed to execute git diff: ${err?.message || err}` }],
          details: { error: String(err) },
        };
      }
    }

    if (!diffContent || !diffContent.trim()) {
      return {
        content: [{ type: "text", text: `ℹ️ Working tree is clean. No git diff detected to audit.` }],
        details: { emptyDiff: true },
      };
    }

    const res = auditDiff(diffContent);
    return {
      content: [{ type: "text", text: formatAuditReport(res, "Active Git Diff") }],
      details: {
        passed: res.passed,
        bloatScore: res.bloatScore,
        bloatFindingsCount: res.bloatFindings.length,
        safetyFindingsCount: res.safetyFindings.length,
      },
    };
  }

  if (action === "audit_code") {
    let codeText = args.code;
    let targetFile = args.path || "inline.ts";

    if (!codeText && args.path) {
      const fullPath = path.resolve(repoRoot, args.path);
      let realRoot: string;
      let realTarget: string;
      try {
        realRoot = fs.realpathSync(repoRoot);
        realTarget = fs.realpathSync(fullPath);
      } catch (err: any) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
          return {
            content: [{ type: "text", text: `❌ File not found: ${fullPath}` }],
            details: { notFound: fullPath },
          };
        }
        return {
          content: [{ type: "text", text: `❌ Failed to resolve file ${fullPath}: ${err?.message || err}` }],
          details: { error: String(err) },
        };
      }
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
        return {
          content: [{ type: "text", text: `❌ Refusing to audit path outside repository root: ${args.path}` }],
          details: { pathEscape: args.path },
        };
      }
      const readRes = await readRegularFileNoFollowBounded(realTarget, MAX_AUDIT_FILE_BYTES);
      if (!readRes.ok) {
        if (readRes.reason === "enoent") {
          return {
            content: [{ type: "text", text: `❌ File not found: ${fullPath}` }],
            details: { notFound: fullPath },
          };
        }
        if (readRes.reason === "symlink") {
          return {
            content: [{ type: "text", text: `❌ Refusing to audit symlink target: ${args.path}` }],
            details: { pathEscape: args.path },
          };
        }
        if (readRes.reason === "not_regular") {
          return {
            content: [{ type: "text", text: `❌ Not a regular file: ${args.path}` }],
            details: { notRegularFile: args.path },
          };
        }
        if (readRes.reason === "too_large") {
          const size = readRes.size ?? MAX_AUDIT_FILE_BYTES + 1;
          return {
            content: [{ type: "text", text: `❌ File too large to audit (${size} bytes > ${MAX_AUDIT_FILE_BYTES}): ${args.path}` }],
            details: { tooLarge: size },
          };
        }
        return {
          content: [{ type: "text", text: `❌ Failed to read file ${fullPath}: ${readRes.error || "read error"}` }],
          details: { error: readRes.error || "read error" },
        };
      }
      codeText = readRes.text;
      targetFile = args.path;
    }

    if (!codeText) {
      return {
        content: [{ type: "text", text: `❌ No source code or valid file path provided for audit.` }],
        details: { missingInput: true },
      };
    }

    const res = auditCode(codeText, args.language, targetFile);
    return {
      content: [{ type: "text", text: formatAuditReport(res, targetFile) }],
      details: {
        passed: res.passed,
        bloatScore: res.bloatScore,
        bloatFindingsCount: res.bloatFindings.length,
        safetyFindingsCount: res.safetyFindings.length,
      },
    };
  }

  return {
    content: [{ type: "text", text: `Unknown action: ${action}. Use 'ladder', 'audit_code', or 'audit_diff'.` }],
    details: { unknownAction: action },
  };
}

export async function handlePonytailCommand(args: string | undefined, ctx: any): Promise<void> {
  const parts = (args || "").trim().split(/\s+/);
  const subCommand = parts[0]?.toLowerCase() || "ladder";

  if (subCommand === "ladder") {
    const res = await executePonytailAudit({ action: "ladder" }, ctx);
    ctx?.ui?.notify?.(res.content?.[0]?.text || "No ladder data", "info");
    return;
  }
  if (subCommand === "check") {
    const filePath = parts[1];
    if (!filePath) {
      ctx?.ui?.notify?.("Usage: /ponytail check <filepath>", "warning");
      return;
    }
    const res = await executePonytailAudit({ action: "audit_code", path: filePath }, ctx);
    ctx?.ui?.notify?.(res.content?.[0]?.text || "No output", "info");
    return;
  }
  if (subCommand === "diff") {
    const res = await executePonytailAudit({ action: "audit_diff" }, ctx);
    ctx?.ui?.notify?.(res.content?.[0]?.text || "No diff", "info");
    return;
  }
  ctx?.ui?.notify?.("Usage: /ponytail [ladder | check <path> | diff]", "warning");
}

export interface GrillSessionState {
  session: InterviewSession | null;
  revision?: number;
  compactionCount?: number;
  lastPersistedRevision?: number;
}

const MAX_GRILL_CHECKPOINT_BYTES = 512 * 1024;
const MAX_GRILL_WAL_BYTES = 1024 * 1024;
const MAX_GRILL_ARCHIVE_FILES = 16;
const GRILL_CHECKPOINT_FILENAME = "grill-session.json";
const GRILL_WAL_FILENAME = "grill-events.jsonl";
const UI_SELECT_SUFFIX_RE = /(?:\s+\[Recommended\])?:[\s\S]*$/;

type GrillCoreModule = typeof import("./grill-elicitation-core");
type GrillEventInput =
  | import("./grill-elicitation-core").GrillEvent
  | { type: "SessionStarted"; session: InterviewSession; revision?: number; timestamp?: string }
  | { type: "NodeAdded"; node: DesignTreeNode; revision?: number; timestamp?: string }
  | { type: "AnswerRecorded"; nodeId: string; selectedOption: string; rationale?: string; revision?: number; timestamp?: string }
  | {
      type: "AnswerRevised";
      nodeId: string;
      newOption: string;
      rationale?: string;
      previousOption?: string;
      revision?: number;
      timestamp?: string;
    }
  | { type: "Type2DefaultsAccepted"; acceptedIds?: string[]; revision?: number; timestamp?: string }
  | { type: "ContextSynthesized"; contextPath?: string; revision?: number; timestamp?: string }
  | { type: "SessionCompacted"; compactionCount?: number; revision?: number; timestamp?: string };

function resolveExplicitGrillCwd(ctx: any): string | null {
  return typeof ctx?.cwd === "string" && ctx.cwd.trim().length > 0 ? ctx.cwd.trim() : null;
}

function inspectPiDirNoFollow(
  cwd: string,
  createIfMissing: boolean,
): { ok: true; dir: string } | { ok: false; reason: "enoent" | "symlink" | "not_dir" | "io"; code?: string; error: string } {
  const piDir = path.join(cwd, ".pi");
  try {
    const lst = fs.lstatSync(piDir);
    if (lst.isSymbolicLink()) {
      return { ok: false, reason: "symlink", code: "ELOOP", error: `refusing symlinked .pi directory: ${piDir}` };
    }
    if (!lst.isDirectory()) {
      return { ok: false, reason: "not_dir", code: "ENOTDIR", error: `.pi path is not a directory: ${piDir}` };
    }
    return { ok: true, dir: piDir };
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      if (!createIfMissing) {
        return { ok: false, reason: "enoent", code: "ENOENT", error: ".pi directory does not exist" };
      }
      try {
        fs.mkdirSync(piDir, { mode: 0o700 });
        const lstAfter = fs.lstatSync(piDir);
        if (lstAfter.isSymbolicLink() || !lstAfter.isDirectory()) {
          return { ok: false, reason: "symlink", code: "ELOOP", error: `refusing non-directory/symlink .pi: ${piDir}` };
        }
        return { ok: true, dir: piDir };
      } catch (mkErr: any) {
        return { ok: false, reason: "io", code: mkErr?.code, error: mkErr?.message || String(mkErr) };
      }
    }
    return { ok: false, reason: "io", code: err?.code, error: err?.message || String(err) };
  }
}

function parseJsonlBufferSafe(buf: Buffer): { values: unknown[]; read: number; truncatedBytes: number } {
  const bunJsonl = (globalThis as any).Bun?.JSONL;
  if (typeof bunJsonl?.parseChunk === "function") {
    try {
      const res = bunJsonl.parseChunk(buf);
      const values = Array.isArray(res?.values) ? res.values : [];
      let read = typeof res?.read === "number" && res.read >= 0 ? Math.min(res.read, buf.length) : 0;
      while (read < buf.length && (buf[read] === 0x0a || buf[read] === 0x0d)) {
        read++;
      }
      const truncatedBytes = Math.max(0, buf.length - read);
      return { values, read, truncatedBytes };
    } catch {
      // Fall through to pure-JS line-by-line parser
    }
  }
  const values: unknown[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const nlIdx = buf.indexOf(0x0a, offset);
    if (nlIdx === -1) {
      break;
    }
    const lineStr = buf.subarray(offset, nlIdx).toString("utf8").trim();
    if (!lineStr) {
      offset = nlIdx + 1;
      continue;
    }
    try {
      values.push(JSON.parse(lineStr));
      offset = nlIdx + 1;
    } catch {
      break;
    }
  }
  return { values, read: offset, truncatedBytes: Math.max(0, buf.length - offset) };
}

function appendWalLineNoFollow(walPath: string, line: string): { ok: true } | { ok: false; code?: string; error: string } {
  try {
    const lst = fs.lstatSync(walPath);
    if (lst.isSymbolicLink()) {
      return { ok: false, code: "ELOOP", error: `refusing symlinked grill WAL: ${walPath}` };
    }
    if (!lst.isFile()) {
      return { ok: false, code: "EINVAL", error: `grill WAL is not a regular file: ${walPath}` };
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      return { ok: false, code: err?.code, error: err?.message || String(err) };
    }
  }

  let fd: number | undefined;
  try {
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(walPath, flags, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // best-effort when fs does not support fchmod
    }
    const buf = Buffer.from(line.endsWith("\n") ? line : `${line}\n`, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (n <= 0) throw new Error("short write to grill WAL");
      offset += n;
    }
    fs.fsyncSync(fd);
    return { ok: true };
  } catch (err: any) {
    return { ok: false, code: err?.code, error: err?.message || String(err) };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function truncateWalNoFollow(walPath: string, validBytes: number): boolean {
  let fd: number | undefined;
  try {
    const flags = fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(walPath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return false;
    fs.ftruncateSync(fd, Math.max(0, validBytes));
    fs.fsyncSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function pruneOldGrillArchives(piDir: string): void {
  try {
    const entries = fs
      .readdirSync(piDir)
      .filter((name) => /^grill-session-.+\.json$/.test(name))
      .map((name) => {
        const full = path.join(piDir, name);
        try {
          const lst = fs.lstatSync(full);
          if (lst.isSymbolicLink() || !lst.isFile()) return null;
          return { full, mtimeMs: lst.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((e): e is { full: string; mtimeMs: number } => e !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const stale of entries.slice(MAX_GRILL_ARCHIVE_FILES)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {
        // ignore cleanup race
      }
    }
  } catch {
    // best-effort retention hygiene
  }
}

/**
 * Loads active `.trail/learnings/*.md` documents from `repoRoot` using bounded `O_NOFOLLOW`
 * regular-file reads. Refuses symlinked `.trail`, `.trail/learnings`, or leaf files.
 */
export async function loadActiveTrailLearnings(
  repoRoot: string,
  maxFiles = 64,
  maxBytesPerFile = 32768,
): Promise<import("./grill-elicitation-core").TrailLearningDoc[]> {
  const cleanRoot = typeof repoRoot === "string" ? repoRoot.trim() : "";
  if (!cleanRoot) return [];

  const trailDir = path.join(cleanRoot, ".trail");
  const learningsDir = path.join(trailDir, "learnings");
  try {
    const trailSt = fs.lstatSync(trailDir);
    if (trailSt.isSymbolicLink() || !trailSt.isDirectory()) return [];
    const learnSt = fs.lstatSync(learningsDir);
    if (learnSt.isSymbolicLink() || !learnSt.isDirectory()) return [];
  } catch {
    return [];
  }

  let fileNames: string[];
  try {
    fileNames = fs
      .readdirSync(learningsDir)
      .filter((name) => name.endsWith(".md") && !name.startsWith("."))
      .sort()
      .reverse()
      .slice(0, Math.max(0, Math.floor(maxFiles)));
  } catch {
    return [];
  }

  if (fileNames.length === 0) return [];
  const { parseTrailLearningDoc } = await loadGrillCore();
  const docs: import("./grill-elicitation-core").TrailLearningDoc[] = [];

  for (const name of fileNames) {
    const fullPath = path.join(learningsDir, name);
    const readRes = await readRegularFileNoFollowBounded(fullPath, maxBytesPerFile);
    if (!readRes.ok) continue;
    const parsed = parseTrailLearningDoc(readRes.text, fullPath);
    if (parsed) docs.push(parsed);
  }
  return docs;
}

/**
 * Atomically persists the active Grill session checkpoint (`<ctx.cwd>/.pi/grill-session.json`)
 * with monotonic CAS `revision` checking and appends an optional event to
 * `<ctx.cwd>/.pi/grill-events.jsonl` (`O_NOFOLLOW`, `0o600`).
 * Strictly NO-OPs when `ctx?.cwd` is absent/empty so unit tests never dirty the repo working tree.
 */
export async function persistGrillSession(
  state: GrillSessionState,
  ctx: any,
  event?: GrillEventInput,
  opts?: { expectedRevision?: number },
): Promise<{
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  code?: string;
  revision?: number;
  checkpointPath?: string;
  walPath?: string;
}> {
  const cwd = resolveExplicitGrillCwd(ctx);
  if (!cwd || !state.session) {
    return { ok: true, skipped: true, reason: !cwd ? "no_cwd" : "no_session" };
  }

  const dirCheck = inspectPiDirNoFollow(cwd, true);
  if (!dirCheck.ok) {
    return { ok: false, code: dirCheck.code, reason: dirCheck.error };
  }

  const core: GrillCoreModule = await loadGrillCore();
  const checkpointPath = path.join(dirCheck.dir, GRILL_CHECKPOINT_FILENAME);
  const walPath = path.join(dirCheck.dir, GRILL_WAL_FILENAME);

  let nextRevision = Math.max(1, (state.revision ?? state.session.revision ?? 0) + 1);
  let resetWalForNewSession = false;

  const existingRead = await readRegularFileNoFollowBounded(checkpointPath, MAX_GRILL_CHECKPOINT_BYTES);
  if (!existingRead.ok) {
    if (existingRead.reason === "symlink") {
      return { ok: false, code: "ELOOP", reason: "refusing symlinked grill checkpoint" };
    }
    if (existingRead.reason !== "enoent" && existingRead.reason !== "too_large") {
      return { ok: false, reason: existingRead.error || existingRead.reason };
    }
  } else {
    const existingDeser = core.deserializeInterviewCheckpoint(existingRead.text);
    if (existingDeser.ok) {
      const diskRev = existingDeser.checkpoint.revision;
      const sameSession = existingDeser.checkpoint.sessionKey === state.session.id;
      const expectedRev =
        opts?.expectedRevision !== undefined
          ? opts.expectedRevision
          : sameSession
            ? state.lastPersistedRevision ?? state.revision ?? state.session.revision
            : undefined;
      if (expectedRev !== undefined && expectedRev < diskRev) {
        return {
          ok: false,
          code: "CAS_CONFLICT",
          reason: `CAS revision conflict: expected ${expectedRev} < on-disk ${diskRev}`,
          revision: diskRev,
        };
      }
      if (sameSession) {
        nextRevision = Math.max(diskRev, expectedRev ?? 0, state.revision ?? 0, state.session.revision ?? 0) + 1;
      } else {
        nextRevision = 1;
        resetWalForNewSession = true;
      }
    }
  }

  const compactionCount = state.compactionCount ?? state.session.compactionCount ?? 0;
  state.revision = nextRevision;
  state.compactionCount = compactionCount;
  state.session.revision = nextRevision;
  state.session.compactionCount = compactionCount;

  const serialized = core.serializeInterviewCheckpoint(state.session, {
    revision: nextRevision,
    sessionKey: state.session.id,
    compactionCount,
  });

  try {
    writeFileAtomic(checkpointPath, serialized, {
      durable: true,
      followSymlinks: false,
      mode: 0o600,
    });
  } catch (err: any) {
    return { ok: false, code: err?.code, reason: err?.message || String(err) };
  }

  state.lastPersistedRevision = nextRevision;

  if (resetWalForNewSession) {
    try {
      const walLst = fs.lstatSync(walPath);
      if (walLst.isSymbolicLink()) {
        return { ok: false, code: "ELOOP", reason: `refusing symlinked grill WAL: ${walPath}` };
      }
      if (walLst.isFile()) {
        truncateWalNoFollow(walPath, 0);
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        return { ok: false, code: err?.code, reason: err?.message || String(err) };
      }
    }
  }

  if (event) {
    const fullEvent: import("./grill-elicitation-core").GrillEvent = {
      ...event,
      revision: nextRevision,
      timestamp: event.timestamp || new Date().toISOString(),
      sessionKey: state.session.id,
    } as import("./grill-elicitation-core").GrillEvent;
    const walRes = appendWalLineNoFollow(walPath, core.canonicalizeJson(fullEvent));
    if (!walRes.ok) {
      return { ok: false, code: walRes.code, reason: walRes.error, revision: nextRevision, checkpointPath, walPath };
    }
  }

  if (state.session.status === "completed") {
    pruneOldGrillArchives(dirCheck.dir);
  }

  return { ok: true, revision: nextRevision, checkpointPath, walPath };
}

/**
 * Hydrates a persisted Grill session from `<ctx.cwd>/.pi/grill-session.json` and replays any
 * newer tail WAL events from `<ctx.cwd>/.pi/grill-events.jsonl` after safely truncating torn
 * trailing bytes via `Bun.JSONL.parseChunk`.
 * Strictly NO-OPs when `ctx?.cwd` is absent/empty.
 */
export async function hydrateGrillSession(
  state: GrillSessionState,
  ctx: any,
  opts?: { countCompaction?: boolean },
): Promise<{
  ok: boolean;
  hydrated: boolean;
  replayedEvents?: number;
  truncatedWalBytes?: number;
  migratedFrom?: number;
  brief?: string;
  checkpoint?: import("./grill-elicitation-core").GrillSessionCheckpoint;
  reason?: string;
  code?: string;
}> {
  const cwd = resolveExplicitGrillCwd(ctx);
  if (!cwd) {
    return { ok: true, hydrated: false, reason: "no_cwd" };
  }

  const dirCheck = inspectPiDirNoFollow(cwd, false);
  if (!dirCheck.ok) {
    if (dirCheck.reason === "enoent") {
      return { ok: true, hydrated: false, reason: "enoent" };
    }
    return { ok: false, hydrated: false, code: dirCheck.code, reason: dirCheck.error };
  }

  const checkpointPath = path.join(dirCheck.dir, GRILL_CHECKPOINT_FILENAME);
  const walPath = path.join(dirCheck.dir, GRILL_WAL_FILENAME);

  const cpRead = await readRegularFileNoFollowBounded(checkpointPath, MAX_GRILL_CHECKPOINT_BYTES);
  if (!cpRead.ok) {
    if (cpRead.reason === "enoent") {
      return { ok: true, hydrated: false, reason: "enoent" };
    }
    return {
      ok: false,
      hydrated: false,
      code: cpRead.reason === "symlink" ? "ELOOP" : undefined,
      reason: cpRead.error || cpRead.reason,
    };
  }

  const core: GrillCoreModule = await loadGrillCore();
  const deser = core.deserializeInterviewCheckpoint(cpRead.text);
  if (!deser.ok) {
    return { ok: false, hydrated: false, reason: deser.error };
  }

  const checkpoint = deser.checkpoint;
  let session: InterviewSession = checkpoint.session;
  let currentRevision = checkpoint.revision;
  let compactionCount = checkpoint.compactionCount;
  let replayedEvents = 0;
  let truncatedWalBytes = 0;

  const walRead = await readRegularFileNoFollowBounded(walPath, MAX_GRILL_WAL_BYTES);
  if (!walRead.ok && walRead.reason !== "enoent") {
    return {
      ok: false,
      hydrated: false,
      code: walRead.reason === "symlink" ? "ELOOP" : undefined,
      reason: walRead.error || walRead.reason,
    };
  }
  if (walRead.ok && walRead.text.length > 0) {
    const walBuf = Buffer.from(walRead.text, "utf8");
    const parsedWal = parseJsonlBufferSafe(walBuf);
    if (parsedWal.truncatedBytes > 0) {
      truncatedWalBytes = parsedWal.truncatedBytes;
      truncateWalNoFollow(walPath, parsedWal.read);
    }
    for (const rawEv of parsedWal.values) {
      const evCheck = core.validateGrillEvent(rawEv);
      if (!evCheck.ok) continue;
      const ev = evCheck.event;
      if (ev.sessionKey && ev.sessionKey !== checkpoint.sessionKey && ev.type !== "SessionStarted") {
        continue;
      }
      if (ev.revision > currentRevision) {
        const applied = core.applyGrillEvent(session, ev);
        if (applied) {
          session = applied;
          currentRevision = ev.revision;
          if (typeof applied.compactionCount === "number" && applied.compactionCount > compactionCount) {
            compactionCount = applied.compactionCount;
          }
          replayedEvents++;
        }
      }
    }
  }

  if (opts?.countCompaction !== false) {
    compactionCount = compactionCount + 1;
  }

  session.revision = currentRevision;
  session.compactionCount = compactionCount;
  state.session = session;
  state.revision = currentRevision;
  state.compactionCount = compactionCount;
  state.lastPersistedRevision = checkpoint.revision;

  const brief = core.buildCompactionRehydrationBrief(session, {
    revision: currentRevision,
    compactionCount,
  });

  return {
    ok: true,
    hydrated: true,
    replayedEvents,
    truncatedWalBytes,
    migratedFrom: deser.migratedFrom,
    brief,
    checkpoint: {
      ...checkpoint,
      revision: currentRevision,
      compactionCount,
      session,
    },
  };
}

/**
 * Prepares a compaction-safe checkpoint snapshot and deterministic rehydration brief
 * suitable for `pi.appendEntry("grill-checkpoint", checkpoint)` and compaction handoff.
 */
export async function prepareGrillCompactionHandoff(
  state: GrillSessionState,
  ctx: any,
): Promise<{
  ok: boolean;
  checkpoint: import("./grill-elicitation-core").GrillSessionCheckpoint | null;
  brief: string;
  entryType: "grill-checkpoint";
  persisted?: boolean;
  error?: string;
}> {
  if (!state.session && resolveExplicitGrillCwd(ctx)) {
    await hydrateGrillSession(state, ctx, { countCompaction: false });
  }
  if (!state.session) {
    return {
      ok: false,
      checkpoint: null,
      brief: "",
      entryType: "grill-checkpoint",
      error: "No active grill session available for compaction handoff.",
    };
  }

  const core: GrillCoreModule = await loadGrillCore();
  const nextCompactions = (state.compactionCount ?? state.session.compactionCount ?? 0) + 1;
  state.compactionCount = nextCompactions;
  state.session.compactionCount = nextCompactions;

  const persistRes = await persistGrillSession(state, ctx, {
    type: "SessionCompacted",
    compactionCount: nextCompactions,
  });

  const revision = state.revision ?? state.session.revision ?? 1;
  const serialized = core.serializeInterviewCheckpoint(state.session, {
    revision,
    sessionKey: state.session.id,
    compactionCount: nextCompactions,
  });
  const deser = core.deserializeInterviewCheckpoint(serialized);
  const checkpoint = deser.ok ? deser.checkpoint : null;
  const brief = core.buildCompactionRehydrationBrief(state.session, {
    revision,
    compactionCount: nextCompactions,
  });

  return {
    ok: Boolean(checkpoint),
    checkpoint,
    brief,
    entryType: "grill-checkpoint",
    persisted: persistRes.ok && !persistRes.skipped,
    ...(persistRes.ok ? {} : { error: persistRes.reason }),
  };
}

function mergePreResolvedFacts(
  primary: import("./grill-elicitation-core").PreResolvedFact[],
  secondary: import("./grill-elicitation-core").PreResolvedFact[],
): import("./grill-elicitation-core").PreResolvedFact[] {
  const out: import("./grill-elicitation-core").PreResolvedFact[] = [];
  const seen = new Set<string>();
  for (const f of [...primary, ...secondary]) {
    const key = `${f.slot.trim().toLowerCase()}|${f.value.trim().toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

function mergePreMortemRisks(
  primary: import("./grill-elicitation-core").PreMortemRisk[],
  secondary: import("./grill-elicitation-core").PreMortemRisk[],
): import("./grill-elicitation-core").PreMortemRisk[] {
  const out: import("./grill-elicitation-core").PreMortemRisk[] = [];
  const seen = new Set<string>();
  for (const r of [...primary, ...secondary]) {
    const key = r.failureMode.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

export async function handleGrillInterviewAction(
  state: GrillSessionState,
  args: any,
  ctx: any,
): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown> }> {
  const {
    createInterviewSession,
    addQuestionNode,
    recordAnswer,
    reviseAnswer,
    acceptRemainingType2Defaults,
    analyzePromptAmbiguity,
    computeClarityScore,
    lintQuestionNode,
    compileExpandedPrompt,
    detectDecisionConflicts,
    getNextPendingQuestion,
    generateDefaultInterviewTree,
    buildAdaptiveInterviewTree,
    extractFailureSignatures,
    synthesizeFailureBank,
    resolveSelectedOptionIndex,
    formatQuestionPrompt,
    synthesizeContext,
    formatStatusReport,
  } = await loadGrillCore();
  const action = args.action || "status";
  const topic = args.topic || args.goal || "System Architecture & Design";
  const explicitCwd = resolveExplicitGrillCwd(ctx);
  const repoRoot = explicitCwd || process.cwd();

  const applyOptionalSessionMetadata = (session: InterviewSession) => {
    if (typeof args.goal === "string" && args.goal.trim()) session.goal = args.goal.trim();
    if (Array.isArray(args.facts) && args.facts.length > 0) {
      session.preResolvedFacts = mergePreResolvedFacts(session.preResolvedFacts ?? [], args.facts);
    }
    if (Array.isArray(args.nonGoals) && args.nonGoals.length > 0) session.nonGoals = args.nonGoals;
    if (Array.isArray(args.preMortem) && args.preMortem.length > 0) {
      session.preMortemRisks = mergePreMortemRisks(session.preMortemRisks ?? [], args.preMortem);
    }
  };

  const synthesizeLearningsForGoal = async (
    goalText: string,
    baseFacts: import("./grill-elicitation-core").PreResolvedFact[],
  ) => {
    if (!explicitCwd) {
      return {
        facts: baseFacts,
        preMortemRisks: [] as import("./grill-elicitation-core").PreMortemRisk[],
        preflightNodes: [] as Omit<DesignTreeNode, "id">[],
        learningCount: 0,
        signatureCount: 0,
      };
    }
    const learnings = await loadActiveTrailLearnings(explicitCwd);
    const touchedFiles = Array.isArray(args.touchedFiles)
      ? args.touchedFiles.filter((f: unknown): f is string => typeof f === "string")
      : [];
    const signatures = extractFailureSignatures(learnings, goalText, touchedFiles);
    const bank = synthesizeFailureBank(signatures, baseFacts);
    return {
      facts: mergePreResolvedFacts(baseFacts, bank.facts),
      preMortemRisks: bank.preMortemRisks,
      preflightNodes: bank.preflightNodes,
      learningCount: learnings.length,
      signatureCount: signatures.length,
    };
  };

  if (action === "analyze") {
    const goalText = typeof args.goal === "string" && args.goal.trim() ? args.goal : topic;
    const baseFacts = Array.isArray(args.facts) ? args.facts : [];
    const synth = await synthesizeLearningsForGoal(goalText, baseFacts);
    const report = analyzePromptAmbiguity(goalText, synth.facts);
    if (!state.session) {
      state.session = createInterviewSession(topic, []);
    }
    state.session.goal = report.goal;
    state.session.depth = report.recommendedDepth;
    state.session.preResolvedFacts = synth.facts;
    state.session.clarity = report.initialClarity;
    if (Array.isArray(args.nonGoals) && args.nonGoals.length > 0) state.session.nonGoals = args.nonGoals;
    const baseRisks = Array.isArray(args.preMortem) ? args.preMortem : state.session.preMortemRisks ?? [];
    const mergedRisks = mergePreMortemRisks(baseRisks, synth.preMortemRisks);
    if (mergedRisks.length > 0) state.session.preMortemRisks = mergedRisks;

    await persistGrillSession(state, ctx);

    const gapLines = report.detectedGaps.map((g) => `- [${g.priority}] (${g.category}) ${g.signal}`);
    return {
      content: [
        {
          type: "text",
          text:
            `🔍 **Grill Ambiguity & Clarity Pre-Check**\n` +
            `• Clarity Score: **${report.initialClarity.score}/100** | Recommended Depth: \`${report.recommendedDepth}\` | Fast-Confirm: \`${report.fastConfirmEligible}\`\n` +
            `• Pre-Resolved Facts: ${report.preResolvedCount} | XY Probe Needed: \`${report.xyProbeRecommended}\`\n` +
            (gapLines.length > 0 ? `\nDetected Gaps:\n${gapLines.join("\n")}` : "\nNo unresolved gaps detected."),
        },
      ],
      details: {
        ...report,
        trailLearningsLoaded: synth.learningCount,
        failureSignaturesMatched: synth.signatureCount,
        preflightCandidates: synth.preflightNodes.length,
      },
    };
  }

  if (action === "start") {
    const goalText = typeof args.goal === "string" && args.goal.trim() ? args.goal.trim() : topic;
    const baseFacts = Array.isArray(args.facts) ? args.facts : [];
    const synth = await synthesizeLearningsForGoal(goalText, baseFacts);
    const adaptiveTree = buildAdaptiveInterviewTree(goalText, synth.facts);
    const initialTree = adaptiveTree.length > 0 ? adaptiveTree : generateDefaultInterviewTree(topic);

    state.session = createInterviewSession(topic, initialTree);
    state.revision = 0;
    state.compactionCount = 0;
    state.lastPersistedRevision = undefined;
    state.session.goal = goalText;
    if (synth.facts.length > 0) state.session.preResolvedFacts = synth.facts;
    applyOptionalSessionMetadata(state.session);
    const mergedRisks = mergePreMortemRisks(state.session.preMortemRisks ?? [], synth.preMortemRisks);
    if (mergedRisks.length > 0) state.session.preMortemRisks = mergedRisks;

    for (const pfNode of synth.preflightNodes) {
      const issues = lintQuestionNode(pfNode, state.session);
      if (!issues.some((i) => i.severity === "error")) {
        addQuestionNode(state.session, pfNode);
      }
    }

    const analysis = analyzePromptAmbiguity(
      state.session.goal || topic,
      state.session.preResolvedFacts ?? [],
    );
    state.session.depth = analysis.recommendedDepth;
    state.session.clarity = computeClarityScore(state.session);

    await persistGrillSession(state, ctx, {
      type: "SessionStarted",
      session: state.session,
    });

    const nextQ = getNextPendingQuestion(state.session);
    const headlessNotice = !ctx?.hasUI
      ? "\n*(Headless mode active: recommended choices will be auto-selected if not explicitly provided)*"
      : "";
    return {
      content: [
        {
          type: "text",
          text:
            `🎯 Started Grill Interview Session for "${topic}" (ID: ${state.session.id})\n` +
            `Total design decisions to clarify: ${state.session.nodes.length} | Depth: \`${analysis.recommendedDepth}\` | Clarity: **${state.session.clarity.score}/100**${headlessNotice}\n\n` +
            (nextQ ? formatQuestionPrompt(nextQ) : "No questions pending."),
        },
      ],
      details: {
        sessionId: state.session.id,
        topic: state.session.topic,
        status: state.session.status,
        depth: analysis.recommendedDepth,
        clarity: state.session.clarity,
        nextQuestionId: nextQ?.id,
        trailLearningsLoaded: synth.learningCount,
        failureSignaturesMatched: synth.signatureCount,
      },
    };
  }

  let rehydrated = false;
  let rehydrationBrief: string | undefined;
  if (!state.session && explicitCwd) {
    const hyd = await hydrateGrillSession(state, ctx);
    if (hyd.ok && hyd.hydrated) {
      rehydrated = true;
      rehydrationBrief = hyd.brief;
    }
  }
  if (!state.session) {
    state.session = createInterviewSession(topic, generateDefaultInterviewTree(topic));
  }
  applyOptionalSessionMetadata(state.session);
  const rehydrationDetails: Record<string, unknown> = rehydrated
    ? { rehydrated: true, rehydrationBrief }
    : {};

  if (action === "ask") {
    if (args.question) {
      const optionsList =
        Array.isArray(args.options) && args.options.length > 0
          ? args.options.map((opt: any, idx: number) =>
              typeof opt === "string"
                ? {
                    label: opt,
                    description: `Option: ${opt}`,
                    recommended: idx === (args.recommendedIndex ?? 0),
                  }
                : opt,
            )
          : [
              { label: "Option A", description: "Default proposed path", recommended: true },
              { label: "Option B", description: "Alternative path", recommended: false },
            ];
      const candidateNode = {
        level: (args.level as 1 | 2 | 3 | 4) ?? 2,
        category: args.category || "Behavior & Edge Cases",
        question: args.question,
        options: optionsList,
        recommendedIndex: args.recommendedIndex ?? 0,
        parentId: args.parentId,
        triggerOption: args.triggerOption,
        decisionType: args.decisionType,
        evidenceRefs: args.evidenceRefs,
      };
      const lintIssues = lintQuestionNode(candidateNode, state.session);
      const node = addQuestionNode(state.session, candidateNode);
      state.session.clarity = computeClarityScore(state.session);
      await persistGrillSession(state, ctx, { type: "NodeAdded", node });
      const lintNote =
        lintIssues.length > 0
          ? `\n\n*(Pre-ask lint notes: ${lintIssues.map((i) => `${i.code}: ${i.message}`).join("; ")})*`
          : "";
      return {
        content: [{ type: "text", text: `Added question node ${node.id}:\n\n` + formatQuestionPrompt(node) + lintNote }],
        details: { nodeId: node.id, lintIssues, clarity: state.session.clarity, ...rehydrationDetails },
      };
    }

    const pending = getNextPendingQuestion(state.session);
    if (!pending) {
      return {
        content: [
          {
            type: "text",
            text: `All ${state.session.nodes.length} questions in session "${state.session.topic}" have already been answered. Ready for CONTEXT.md / expand_prompt synthesis.`,
          },
        ],
        details: { completed: true, clarity: computeClarityScore(state.session), ...rehydrationDetails },
      };
    }
    return {
      content: [{ type: "text", text: formatQuestionPrompt(pending) }],
      details: { pendingNodeId: pending.id, clarity: computeClarityScore(state.session), ...rehydrationDetails },
    };
  }

  if (action === "answer") {
    const targetNode: DesignTreeNode | null = args.nodeId
      ? state.session.nodes.find((n) => n.id === args.nodeId) || null
      : getNextPendingQuestion(state.session);

    if (!targetNode) {
      return {
        content: [{ type: "text", text: `No pending question found to answer in session "${state.session.topic}".` }],
        details: { status: state.session.status, ...rehydrationDetails },
      };
    }

    let chosen = args.selectedOption;
    if (!chosen && ctx?.hasUI && ctx?.ui?.select) {
      try {
        const optLabels = targetNode.options.map(
          (o, i) => `${o.label}${i === targetNode.recommendedIndex ? " [Recommended]" : ""}: ${o.description}`,
        );
        const sel = await ctx.ui.select(`[Grill] ${targetNode.question}`, optLabels);
        if (sel) {
          const exactUiIdx = optLabels.indexOf(sel);
          if (exactUiIdx !== -1) {
            chosen = targetNode.options[exactUiIdx].label;
          } else {
            const selHead = String(sel).replace(UI_SELECT_SUFFIX_RE, "").trim() || String(sel);
            const matchedIdx = resolveSelectedOptionIndex(targetNode.options, selHead);
            chosen = matchedIdx !== -1 ? targetNode.options[matchedIdx].label : sel;
          }
        }
      } catch {
        // Fall back to recommended
      }
    }

    if (!chosen) {
      const rec = targetNode.options[targetNode.recommendedIndex] || targetNode.options[0];
      chosen = rec?.label || "Default Choice";
    }

    recordAnswer(state.session, targetNode.id, chosen, args.rationale);
    await persistGrillSession(state, ctx, {
      type: "AnswerRecorded",
      nodeId: targetNode.id,
      selectedOption: chosen,
      rationale: args.rationale,
    });
    const nextPending = getNextPendingQuestion(state.session);
    const clarity = computeClarityScore(state.session);
    const conflicts = detectDecisionConflicts(state.session);
    let responseText = `✅ Recorded answer for **${targetNode.id}** (${targetNode.category}): **${chosen}** (Clarity: **${clarity.score}/100**)\n\n`;
    if (conflicts.length > 0) {
      responseText += `⚠️ Conflict detected: ${conflicts.map((c) => `${c.nodeA} vs ${c.nodeB}: ${c.description}`).join("; ")}\n\n`;
    }
    responseText += nextPending
      ? `Proceeding to next question:\n\n` + formatQuestionPrompt(nextPending)
      : `🎉 All design questions have been resolved! Session status: **COMPLETED**.\n` +
        `Run action: 'expand_prompt' or 'synthesize_context' to persist the architectural contract.`;

    return {
      content: [{ type: "text", text: responseText }],
      details: {
        answeredNodeId: targetNode.id,
        selected: chosen,
        isCompleted: state.session.status === "completed",
        clarity,
        conflicts,
        ...rehydrationDetails,
      },
    };
  }

  if (action === "revise") {
    const nodeId = args.nodeId || state.session.nodes[0]?.id;
    const nextChoice = args.selectedOption || "";
    if (!nodeId || !nextChoice) {
      return {
        content: [{ type: "text", text: "revise requires both nodeId and selectedOption." }],
        details: { error: "missing nodeId or selectedOption", ...rehydrationDetails },
      };
    }
    const previousOption = state.session.nodes.find((n) => n.id === nodeId)?.selectedOption;
    const res = reviseAnswer(state.session, nodeId, nextChoice, args.rationale);
    if (res.updated) {
      await persistGrillSession(state, ctx, {
        type: "AnswerRevised",
        nodeId,
        newOption: nextChoice,
        rationale: args.rationale,
        previousOption,
      });
    }
    const nextPending = getNextPendingQuestion(state.session);
    return {
      content: [
        {
          type: "text",
          text: res.updated
            ? `🔄 Revised **${nodeId}** -> **${nextChoice}** (reset dependents: ${res.resetNodeIds.join(", ") || "none"}).\n` +
              (nextPending ? `\nNext question:\n\n${formatQuestionPrompt(nextPending)}` : "")
            : `Failed to revise node ${nodeId}.`,
        },
      ],
      details: { ...res, clarity: computeClarityScore(state.session), ...rehydrationDetails },
    };
  }

  if (action === "accept_defaults") {
    const res = acceptRemainingType2Defaults(state.session);
    if (res.acceptedIds.length > 0) {
      await persistGrillSession(state, ctx, {
        type: "Type2DefaultsAccepted",
        acceptedIds: res.acceptedIds,
      });
    }
    const clarity = computeClarityScore(state.session);
    const nextPending = getNextPendingQuestion(state.session);
    return {
      content: [
        {
          type: "text",
          text:
            `⚡ Auto-accepted Type-2 [Recommended] defaults for: ${res.acceptedIds.join(", ") || "none"}.\n` +
            `• Remaining irreversible Type-1 doors: ${res.remainingType1Ids.length} (${res.remainingType1Ids.join(", ") || "none"}) | Clarity: **${clarity.score}/100**\n` +
            (nextPending ? `\nNext Type-1 question:\n\n${formatQuestionPrompt(nextPending)}` : "\nReady for `expand_prompt` / `synthesize_context`."),
        },
      ],
      details: { ...res, clarity, ...rehydrationDetails },
    };
  }

  if (action === "expand_prompt") {
    const spec = compileExpandedPrompt(state.session);
    return {
      content: [{ type: "text", text: spec.markdown }],
      details: { ...spec, ...rehydrationDetails },
    };
  }

  if (action === "synthesize_context") {
    const contextPath = path.join(repoRoot, "CONTEXT.md");
    let existingContext: string | undefined;
    const readRes = await readRegularFileNoFollowBounded(contextPath, MAX_CONTEXT_BYTES);
    if (readRes.ok) {
      existingContext = readRes.text;
    } else if (readRes.reason !== "enoent") {
      const synthesized = synthesizeContext(state.session);
      const msg =
        readRes.reason === "symlink"
          ? "refusing to overwrite symbolic link"
          : readRes.error || "failed to inspect existing CONTEXT.md";
      return {
        content: [
          {
            type: "text",
            text: `Synthesized CONTEXT.md (failed to write to ${contextPath}: ${msg}):\n\n${synthesized}`,
          },
        ],
        details: { error: msg, content: synthesized, ...rehydrationDetails },
      };
    }

    const synthesized = synthesizeContext(state.session, existingContext);
    try {
      writeFileAtomic(contextPath, synthesized, { durable: true, followSymlinks: false });
    } catch (err: any) {
      return {
        content: [
          {
            type: "text",
            text: `Synthesized CONTEXT.md (failed to write to ${contextPath}: ${err?.message || err}):\n\n${synthesized}`,
          },
        ],
        details: { error: String(err), content: synthesized, ...rehydrationDetails },
      };
    }
    await persistGrillSession(state, ctx, {
      type: "ContextSynthesized",
      contextPath,
    });
    return {
      content: [{ type: "text", text: `📘 Successfully synthesized Domain Invariants into \`CONTEXT.md\`:\n\n${synthesized}` }],
      details: { path: "CONTEXT.md", fullPath: contextPath, ...rehydrationDetails },
    };
  }

  return {
    content: [{ type: "text", text: formatStatusReport(state.session) }],
    details: {
      sessionId: state.session.id,
      status: state.session.status,
      nodesCount: state.session.nodes.length,
      clarity: computeClarityScore(state.session),
      ...rehydrationDetails,
    },
  };
}

export async function handleGrillCommand(state: GrillSessionState, args: string | undefined, ctx: any): Promise<void> {
  const trimmed = (args || "").trim();
  const [rawSub, ...rest] = trimmed.split(/\s+/);
  const subCommand = rawSub?.toLowerCase();
  const tail = rest.join(" ").trim();

  if (subCommand === "status") {
    const res = await handleGrillInterviewAction(state, { action: "status" }, ctx);
    ctx?.ui?.notify?.(res.content?.[0]?.text || "No status", "info");
    return;
  }
  if (subCommand === "analyze") {
    const res = await handleGrillInterviewAction(state, { action: "analyze", goal: tail || "Current Task" }, ctx);
    ctx?.ui?.notify?.(res.content?.[0]?.text || "Analysis complete", "info");
    return;
  }
  if (subCommand === "expand") {
    const res = await handleGrillInterviewAction(state, { action: "expand_prompt" }, ctx);
    ctx?.ui?.notify?.(res.content?.[0]?.text || "Expanded prompt", "info");
    return;
  }
  if (subCommand === "accept-defaults") {
    const res = await handleGrillInterviewAction(state, { action: "accept_defaults" }, ctx);
    ctx?.ui?.notify?.(res.content?.[0]?.text || "Accepted Type-2 defaults", "info");
    return;
  }
  if (subCommand === "revise" && rest.length >= 2) {
    const res = await handleGrillInterviewAction(
      state,
      { action: "revise", nodeId: rest[0], selectedOption: rest.slice(1).join(" ") },
      ctx,
    );
    ctx?.ui?.notify?.(res.content?.[0]?.text || "Revised node", "info");
    return;
  }
  if (subCommand === "synthesize") {
    const res = await handleGrillInterviewAction(state, { action: "synthesize_context" }, ctx);
    ctx?.ui?.notify?.(res.content?.[0]?.text || "CONTEXT.md synthesized", "info");
    return;
  }
  if (subCommand === "handoff") {
    const res = await prepareGrillCompactionHandoff(state, ctx);
    ctx?.ui?.notify?.(
      res.ok ? res.brief : res.error || "No active grill session for handoff",
      res.ok ? "info" : "warning",
    );
    return;
  }
  if (subCommand === "resume") {
    const res = await hydrateGrillSession(state, ctx);
    ctx?.ui?.notify?.(
      res.hydrated && res.brief
        ? res.brief
        : res.reason || "No persisted grill session found to resume",
      res.hydrated ? "info" : "warning",
    );
    return;
  }
  const topic = trimmed || "System Design & Boundaries";
  const res = await handleGrillInterviewAction(state, { action: state.session ? "ask" : "start", topic }, ctx);
  ctx?.ui?.notify?.(res.content?.[0]?.text || "Interview updated", "info");
}
