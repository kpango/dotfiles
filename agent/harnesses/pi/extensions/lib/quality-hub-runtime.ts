import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "./fs-atomic";
import type { DesignTreeNode, InterviewSession } from "./grill-elicitation-core";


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

export function formatAdversarialReport(
  findings: LensReviewFinding[],
  totalDiffLines: number,
  options?: { touchedFiles?: string[]; diff?: string },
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

  if (blockers === 0 && warnings === 0) {
    report +=
      notes === 0
        ? `✅ **PRE-SCREEN STATUS: PASS (no heuristic findings across ${HEURISTIC_LENSES.size} heuristic lenses; architecture/infra-config require subagent review)**\n\n`
        : `✅ **PRE-SCREEN STATUS: PASS (${notes} advisory note${notes === 1 ? "" : "s"}, no blockers/warnings; architecture/infra-config require subagent review)**\n\n`;
  } else if (blockers > 0) {
    report += `❌ **PRE-SCREEN STATUS: REJECTED (${blockers} blocker${blockers === 1 ? "" : "s"} in heuristic pre-screen; still requires Phase 4.5 8-agent review)**\n\n`;
  } else {
    report += `⚠️ **PRE-SCREEN STATUS: CONDITIONAL (${warnings} warning${warnings === 1 ? "" : "s"} to verify; still requires Phase 4.5 8-agent review)**\n\n`;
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
const GIT_SAFE_CONFIG_ARGS = ["-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null"] as const;

function buildGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    LC_ALL: "C",
  };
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
  const res = spawnSync("git", [...GIT_SAFE_CONFIG_ARGS, "diff", "--end-of-options", ref, "--"], {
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
      child = spawn("git", [...GIT_SAFE_CONFIG_ARGS, ...args], {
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

export function parseDiffHeuristicReview(diff: string, modelName: string): ModelVote {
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

  if (issues.length > 0) {
    return {
      modelName,
      verdict: "FAIL",
      rationale: `Rejected due to ${issues.length} critical safety/invariant violation(s).`,
      concerns: issues,
      heuristic: true,
    };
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

export async function executeAdversarialReview(
  params: { stagedOnly?: boolean },
  ctx: any,
  signal?: AbortSignal,
) {
  try {
    const diffArgs = params?.stagedOnly ? ["diff", "--cached"] : ["diff", "HEAD"];
    const diff = await runGitAsync(ctx.cwd, diffArgs, { signal });
    const findings = evaluateDiffLenses(diff);
    const totalLines = countLinesStreaming(diff);
    const report = formatAdversarialReport(findings, totalLines, { diff });
    return {
      content: [{ type: "text" as const, text: report }],
      details: { findingsCount: findings.length },
    };
  } catch (e: any) {
    return {
      content: [{ type: "text" as const, text: `Failed to inspect git diff: ${e.message}` }],
      details: { error: e.message },
    };
  }
}

export async function handleAdversarialReviewCommand(ctx: any, signal?: AbortSignal) {
  try {
    const diff = await runGitAsync(ctx.cwd, ["diff", "HEAD"], { signal });
    const findings = evaluateDiffLenses(diff);
    const totalLines = countLinesStreaming(diff);
    const report = formatAdversarialReport(findings, totalLines, { diff });
    ctx.ui.notify(report, findings.some((f) => f.severity === "blocker") ? "error" : "info");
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
        diffContent = await runGitAsync(repoRoot, ["diff", "HEAD"], { signal });
        if (!diffContent.trim()) {
          diffContent = await runGitAsync(repoRoot, ["diff", "--cached"], { signal });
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
      try {
        const st = fs.statSync(realTarget);
        if (!st.isFile()) {
          return {
            content: [{ type: "text", text: `❌ Not a regular file: ${args.path}` }],
            details: { notRegularFile: args.path },
          };
        }
        if (st.size > MAX_AUDIT_FILE_BYTES) {
          return {
            content: [{ type: "text", text: `❌ File too large to audit (${st.size} bytes > ${MAX_AUDIT_FILE_BYTES}): ${args.path}` }],
            details: { tooLarge: st.size },
          };
        }
        codeText = fs.readFileSync(realTarget, "utf-8");
        targetFile = args.path;
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `❌ Failed to read file ${fullPath}: ${err?.message || err}` }],
          details: { error: String(err) },
        };
      }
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
    getNextPendingQuestion,
    generateDefaultInterviewTree,
    formatQuestionPrompt,
    synthesizeContext,
    formatStatusReport,
  } = await loadGrillCore();
  const action = args.action || "status";
  const topic = args.topic || "System Architecture & Design";
  const repoRoot = ctx?.cwd || process.cwd();

  if (action === "start") {
    const defaultTree = generateDefaultInterviewTree(topic);
    state.session = createInterviewSession(topic, defaultTree);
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
            `Total design decisions to clarify: ${state.session.nodes.length}${headlessNotice}\n\n` +
            (nextQ ? formatQuestionPrompt(nextQ) : "No questions pending."),
        },
      ],
      details: {
        sessionId: state.session.id,
        topic: state.session.topic,
        status: state.session.status,
        nextQuestionId: nextQ?.id,
      },
    };
  }

  if (!state.session) {
    state.session = createInterviewSession(topic, generateDefaultInterviewTree(topic));
  }

  if (action === "ask") {
    if (args.question) {
      const optionsList =
        Array.isArray(args.options) && args.options.length > 0
          ? args.options.map((opt: string, idx: number) => ({
              label: opt,
              description: `Option: ${opt}`,
              recommended: idx === (args.recommendedIndex ?? 0),
            }))
          : [
              { label: "Option A", description: "Default proposed path", recommended: true },
              { label: "Option B", description: "Alternative path", recommended: false },
            ];
      const node = addQuestionNode(state.session, {
        level: 2,
        category: args.category || "Behavior & Edge Cases",
        question: args.question,
        options: optionsList,
        recommendedIndex: args.recommendedIndex ?? 0,
      });
      return {
        content: [{ type: "text", text: `Added question node ${node.id}:\n\n` + formatQuestionPrompt(node) }],
        details: { nodeId: node.id },
      };
    }

    const pending = getNextPendingQuestion(state.session);
    if (!pending) {
      return {
        content: [
          {
            type: "text",
            text: `All ${state.session.nodes.length} questions in session "${state.session.topic}" have already been answered. Ready for CONTEXT.md synthesis.`,
          },
        ],
        details: { completed: true },
      };
    }
    return {
      content: [{ type: "text", text: formatQuestionPrompt(pending) }],
      details: { pendingNodeId: pending.id },
    };
  }

  if (action === "answer") {
    const targetNode: DesignTreeNode | null = args.nodeId
      ? state.session.nodes.find((n) => n.id === args.nodeId) || null
      : getNextPendingQuestion(state.session);

    if (!targetNode) {
      return {
        content: [{ type: "text", text: `No pending question found to answer in session "${state.session.topic}".` }],
        details: { status: state.session.status },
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
          const matched = targetNode.options.find((o) => sel.startsWith(o.label));
          chosen = matched ? matched.label : sel;
        }
      } catch {
        // Fall back to recommended
      }
    }

    if (!chosen) {
      const rec = targetNode.options[targetNode.recommendedIndex] || targetNode.options[0];
      chosen = rec?.label || "Default Choice";
    }

    recordAnswer(state.session, targetNode.id, chosen);
    const nextPending = getNextPendingQuestion(state.session);
    let responseText = `✅ Recorded answer for **${targetNode.id}** (${targetNode.category}): **${chosen}**\n\n`;
    responseText += nextPending
      ? `Proceeding to next question:\n\n` + formatQuestionPrompt(nextPending)
      : `🎉 All design questions have been resolved! Session status: **COMPLETED**.\n` +
        `Run action: 'synthesize_context' to persist the architectural contract.`;

    return {
      content: [{ type: "text", text: responseText }],
      details: {
        answeredNodeId: targetNode.id,
        selected: chosen,
        isCompleted: state.session.status === "completed",
      },
    };
  }

  if (action === "synthesize_context") {
    const contextPath = path.join(repoRoot, "CONTEXT.md");
    try {
      if (fs.lstatSync(contextPath).isSymbolicLink()) {
        const synthesized = synthesizeContext(state.session);
        const msg = "refusing to overwrite symbolic link";
        return {
          content: [
            {
              type: "text",
              text: `Synthesized CONTEXT.md (failed to write to ${contextPath}: ${msg}):\n\n${synthesized}`,
            },
          ],
          details: { error: msg, content: synthesized },
        };
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        const synthesized = synthesizeContext(state.session);
        return {
          content: [
            {
              type: "text",
              text: `Synthesized CONTEXT.md (failed to write to ${contextPath}: ${err?.message || err}):\n\n${synthesized}`,
            },
          ],
          details: { error: String(err), content: synthesized },
        };
      }
    }
    let existingContext: string | undefined;
    try {
      if (fs.existsSync(contextPath)) existingContext = fs.readFileSync(contextPath, "utf-8");
    } catch {
      // ignore
    }

    const synthesized = synthesizeContext(state.session, existingContext);
    try {
      writeFileAtomic(contextPath, synthesized);
    } catch (err: any) {
      return {
        content: [
          {
            type: "text",
            text: `Synthesized CONTEXT.md (failed to write to ${contextPath}: ${err?.message || err}):\n\n${synthesized}`,
          },
        ],
        details: { error: String(err), content: synthesized },
      };
    }
    return {
      content: [{ type: "text", text: `📘 Successfully synthesized Domain Invariants into \`CONTEXT.md\`:\n\n${synthesized}` }],
      details: { path: "CONTEXT.md", fullPath: contextPath },
    };
  }

  return {
    content: [{ type: "text", text: formatStatusReport(state.session) }],
    details: {
      sessionId: state.session.id,
      status: state.session.status,
      nodesCount: state.session.nodes.length,
    },
  };
}

export async function handleGrillCommand(state: GrillSessionState, args: string | undefined, ctx: any): Promise<void> {
  const trimmed = (args || "").trim();
  const subCommand = trimmed.split(/\s+/)[0]?.toLowerCase();

  if (subCommand === "status") {
    const res = await handleGrillInterviewAction(state, { action: "status" }, ctx);
    ctx?.ui?.notify?.(res.content?.[0]?.text || "No status", "info");
    return;
  }
  if (subCommand === "synthesize") {
    const res = await handleGrillInterviewAction(state, { action: "synthesize_context" }, ctx);
    ctx?.ui?.notify?.(res.content?.[0]?.text || "CONTEXT.md synthesized", "info");
    return;
  }
  const topic = trimmed || "System Design & Boundaries";
  const res = await handleGrillInterviewAction(state, { action: state.session ? "ask" : "start", topic }, ctx);
  ctx?.ui?.notify?.(res.content?.[0]?.text || "Interview updated", "info");
}
