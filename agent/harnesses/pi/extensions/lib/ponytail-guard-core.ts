/**
 * Ponytail Guard Core Library for Pi Coding Agent
 *
 * Implements the 7-step anti-overengineering logic ladder and safety guard
 * to eliminate speculative abstractions, dependency bloat, and gratuitous churn
 * while strictly enforcing error propagation, bounds checks, and security invariants.
 */

export interface LadderStep {
  step: number;
  name: string;
  question: string;
  rule: string;
}

export interface BloatFinding {
  step: number;
  ruleName: string;
  severity: "info" | "warning" | "error";
  message: string;
  location?: { line?: number; file?: string };
  suggestion: string;
}

export interface SafetyFinding {
  type: "error_suppression" | "missing_bounds_check" | "security_violation" | "type_safety";
  severity: "warning" | "error";
  message: string;
  location?: { line?: number; file?: string };
  remedy: string;
}

export interface AuditResult {
  passed: boolean;
  bloatScore: number; // 0 to 100 (0 = pure minimal, >20 = flagged bloat)
  bloatFindings: BloatFinding[];
  safetyFindings: SafetyFinding[];
  suggestions: string[];
  metrics: {
    linesOfCode: number;
    cyclomaticComplexityEstimate?: number;
    dependencyCount?: number;
  };
}

/**
 * Returns the canonical 7-step Ponytail anti-overengineering logic ladder.
 */
export function getLadderSteps(): LadderStep[] {
  return [
    {
      step: 1,
      name: "YAGNI",
      question: "Is this abstraction, interface, parameter, or future hook strictly necessary right now?",
      rule: "Delete speculative features, premature abstractions, and unused config parameters. Solve only the concrete case at hand.",
    },
    {
      step: 2,
      name: "Codebase reuse",
      question: "Is there already a helper, utility, type, or regex in the codebase that does this?",
      rule: "Reuse existing, tested repository components before authoring new ones. Avoid wheel reinvention.",
    },
    {
      step: 3,
      name: "Stdlib first",
      question: "Can the language standard library solve this without third-party dependencies?",
      rule: "Prefer Go stdlib, Rust std, Python standard library, Node/Bun built-ins over external packages.",
    },
    {
      step: 4,
      name: "Platform native",
      question: "Can the host platform (Linux / POSIX / Bun) handle this natively?",
      rule: "Leverage native filesystem primitives, pipes, environment variables, coreutils rather than reinventing in app layer.",
    },
    {
      step: 5,
      name: "Minimal dependency",
      question: "If an external dependency is indispensable, is it minimal without heavy transitive trees?",
      rule: "Evaluate transitive dependency trees, binary size impact, and maintenance health strictly.",
    },
    {
      step: 6,
      name: "Minimal expression",
      question: "Can this be written in 1-5 direct, idiomatic lines instead of a complex pattern?",
      rule: "Write linear, readable code with minimal cognitive jumps; reject 50-line design patterns for trivial tasks.",
    },
    {
      step: 7,
      name: "Surgical minimal diff",
      question: "Does the diff contain only minimal changes with zero gratuitous churn?",
      rule: "Zero unsolicited refactoring, zero gratuitous renaming, zero whitespace churn. Keep diffs reviewable and focused.",
    },
  ];
}

const LANG_ALIASES = new Map<string, string>([
  ["go", "go"], ["golang", "go"], ["ts", "typescript"], ["typescript", "typescript"], ["tsx", "typescript"],
  ["js", "javascript"], ["javascript", "javascript"], ["jsx", "javascript"], ["py", "python"], ["python", "python"],
  ["rs", "rust"], ["rust", "rust"], ["sh", "shell"], ["bash", "shell"], ["zsh", "shell"], ["shell", "shell"],
  ["c", "cpp"], ["cpp", "cpp"], ["c++", "cpp"], ["h", "cpp"], ["hpp", "cpp"],
]);

const EXT_TO_LANG = new Map<string, string>([
  ["go", "go"], ["ts", "typescript"], ["tsx", "typescript"], ["js", "javascript"], ["jsx", "javascript"],
  ["py", "python"], ["rs", "rust"], ["sh", "shell"], ["zsh", "shell"],
  ["c", "cpp"], ["cpp", "cpp"], ["cc", "cpp"], ["h", "cpp"], ["hpp", "cpp"],
]);

export interface DiffScopeSpec {
  allowedPaths?: string[];
  maxFiles?: number;
}

const CRLF_RE = /\r\n?/g;
// Linear: `/` comment starters and `\s` are disjoint (zero ReDoS backtracking).
const EMPTY_CATCH_GLOBAL_RE =
  /catch[ \t]*(?:\([^)\n]*\))?\s*\{\s*(?:(?:\/\/[^\n]*\n|\/\*[^*]*(?:\*(?!\/)[^*]*)*\*\/)\s*)*\}/g;
const SILENT_PROMISE_CATCH_GLOBAL_RE =
  /\.catch[ \t]*\(\s*(?:\([^)\n]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\{\s*(?:(?:\/\/[^\n]*\n|\/\*[^*]*(?:\*(?!\/)[^*]*)*\*\/)\s*)*\}|null\b|undefined\b)\s*\)/g;
const PY_EXCEPT_PASS_GLOBAL_RE = /except\b[^:\n]*:\s*(?:#[^\n]*\n\s*)*(?:pass\b|\.\.\.)/g;
const GO_DISCARD_ERR_RE = /\b_\s*=\s*err\b/;
const GO_BLANK_ERR_ASSIGN_RE = /\b_,\s*err\s*:=/;
const GO_BLANK_DOUBLE_RE = /\b_,\s*_\s*:?=/;
const GO_HAS_DISCARD_ERR_RE = /_\s*=\s*err/;
const GO_FUNC_DECL_RE = /^\s*func\s+/;
const GO_FUNC_MAIN_RE = /^\s*func\s+main\s*\(\s*\)/;
const GO_PANIC_RE = /\bpanic\s*\(/;
const GO_LOG_FATAL_RE = /\blog\.Fatal(?:f|ln)?\s*\(/;
const RUST_UNWRAP_RE = /\.\s*unwrap\s*\(\s*\)/;
const RUST_PANIC_RE = /\bpanic!\s*\(/;
const RUST_CFG_TEST_RE = /^#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/;
const TS_ANY_GLOBAL_RE = /:\s*any\b/g;
const JS_EXEC_TEMPLATE_RE = /(?:exec|execSync)\s*\(\s*`[^`]*\$\{/;
const JS_EXEC_CONCAT_RE = /(?:exec|execSync)\s*\([^)]*\+\s*\w+/;
const JS_IMPORT_LODASH_RE = /(?:import|from|require\s*\()\s*["']lodash(?:\/.*)?["']/;
const JS_IMPORT_MOMENT_RE = /(?:import|from|require\s*\()\s*["']moment["']/;
const JS_IMPORT_HTTP_RE = /(?:import|from|require\s*\()\s*["'](?:axios|request)["']/;
const PY_OS_SYSTEM_RE = /os\.system\s*\(\s*f?["'].*\{/;
const PY_SUBPROCESS_SHELL_RE = /subprocess\.(?:Popen|run|call|check_call|check_output)\s*\([^)]*shell\s*=\s*True/;
const BUILDER_PATTERN_RE = /(?:class|interface)\s+\w+Builder\b/;
const FACTORY_PATTERN_RE = /(?:class|interface)\s+\w+Factory\b/;
const STATIC_METHOD_RE = /(?:public\s+|private\s+)?static\s+\w+\s*\(/;
const STATIC_UTILS_CLASS_RE = /class\s+\w+Utils\b|class\s+\w+Helper\b/;
const COMPLEXITY_BRANCH_RE = /\b(?:if|for|while|case|catch|elif)\b|&&|\|\||\?\?/g;
const TEST_FILE_RE =
  /(?:^|[\\/])(?:__tests__|tests?)[\\/]|(?:_test\.(?:go|rs|py)|(?:^|[\\/])test_[^\\/]+\.py|\.(?:test|spec)\.[cm]?[jt]sx?)$/i;
const PASS_THROUGH_FN_RE =
  /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)\n]{1,120})\)(?:\s*:\s*[^{;\n]{1,80})?\s*\{\s*return\s+(?:await\s+)?([A-Za-z_$][\w$.]*)\s*\(([^)\n]{1,120})\)\s*;?\s*\}/g;
const TS_INTERFACE_DECL_RE = /\binterface\s+([A-Z][\w$]*)\b/g;
const TS_IMPLEMENTS_RE = /\bimplements\s+([^{;\n]+)/g;
const DIFF_GIT_HEADER_RE = /^diff --git "?a\/.+"? "?b\/([^"]+)"?$/;
const DIFF_B_PREFIX_RE = /^b\//;
const DIFF_HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;
const OPEN_CATCH_RE = /catch[ \t]*(?:\([^)\n]*\))?\s*\{\s*(?:(?:\/\/[^\n]*|\/\*[^*]*(?:\*(?!\/)[^*]*)*\*\/)\s*)?$/;
const PY_DIFF_EXCEPT_INLINE_RE = /\bexcept\b[^:\n]*:\s*(?:pass\b|\.\.\.)/;
const PY_DIFF_EXCEPT_OPEN_RE = /\bexcept\b[^:\n]*:\s*(?:#.*)?$/;
const DIFF_BLOAT_IMPORT_RE = /(?:import|from|require)\s*\(?\s*["'](?:lodash|moment|axios)["']/;
const DIFF_UNSLOP_DOCSTRING_RE = /^(?:\/\*\*\s*@?(?:description|summary)\b|\s*\*\s*(?:Helper|Wrapper|Utility)\s+function\s+(?:to|that)\s+)/i;
const DIFF_COMPAT_WRAPPER_RE = /^(?:export\s+)?(?:function|const)\s+(?:safe|try|wrap)[A-Z]\w*Compat\b/;
const DIFF_CLONE_WINDOW = 6;
const DIFF_TRIVIAL_LINE_RE = /^[{}()[\];,.]+$|^(?:import|export\s*\{|from\s+)/;

function testGlobalRe(re: RegExp, text: string): boolean {
  re.lastIndex = 0;
  try { return re.test(text); } finally { re.lastIndex = 0; }
}

/**
 * Normalizes language name from explicit parameter or filename extension.
 */
function detectLanguage(language?: string, filename?: string): string {
  if (language && language.trim().length > 0) {
    const l = language.toLowerCase().trim();
    return LANG_ALIASES.get(l) ?? l;
  }

  if (filename) {
    const dot = filename.lastIndexOf(".");
    const ext = (dot >= 0 ? filename.slice(dot + 1) : filename).toLowerCase();
    const mapped = EXT_TO_LANG.get(ext);
    if (mapped !== undefined) return mapped;
  }

  return "typescript";
}

function isTestFile(filename?: string): boolean {
  return Boolean(filename && TEST_FILE_RE.test(filename));
}

function normalizeNewlines(raw: string): string {
  return raw.includes("\r") ? raw.replace(CRLF_RE, "\n") : raw;
}

function addSafety(
  out: SafetyFinding[], type: SafetyFinding["type"], severity: SafetyFinding["severity"],
  message: string, remedy: string, file?: string, line?: number
): void {
  out.push({ type, severity, message, location: { line, file }, remedy });
}

function addBloat(
  out: BloatFinding[], step: number, ruleName: string, severity: BloatFinding["severity"],
  message: string, suggestion: string, file?: string, line?: number
): void {
  out.push({ step, ruleName, severity, message, location: { line, file }, suggestion });
}

/** Strips line/block comments and string literals linearly for complexity & safety scans. */
function stripCommentsAndStrings(line: string, inBlock: boolean, lang: string): { code: string; inBlockComment: boolean } {
  const cLike = lang !== "python" && lang !== "shell";
  const hash = lang === "python" || lang === "shell";
  const isRust = lang === "rust";
  let out = "";
  let block = inBlock;
  for (let i = 0, n = line.length; i < n; ) {
    const ch = line[i];
    const next = i + 1 < n ? line[i + 1] : "";
    if (block) {
      if (ch === "*" && next === "/") { block = false; i += 2; } else i++;
      continue;
    }
    if (cLike && ch === "/" && next === "/") break;
    if (cLike && ch === "/" && next === "*") { block = true; i += 2; continue; }
    if (hash && ch === "#") break;
    if (ch === '"' || ch === "`" || (ch === "'" && !isRust)) {
      const q = ch;
      out += " ";
      for (i++; i < n; ) {
        if (line[i] === "\\" && !(q === "`" && lang === "go")) { i += 2; continue; }
        if (line[i] === q) { i++; break; }
        i++;
      }
      continue;
    }
    if (isRust && ch === "'") {
      if (next === "\\" && i + 3 < n && line[i + 3] === "'") { out += " "; i += 4; continue; }
      if (i + 2 < n && line[i + 2] === "'") { out += " "; i += 3; continue; }
    }
    out += ch;
    i++;
  }
  return { code: out, inBlockComment: block };
}

function braceDelta(code: string): { delta: number; opened: boolean } {
  let delta = 0;
  let opened = false;
  for (let i = 0; i < code.length; i++) {
    const c = code.charCodeAt(i);
    if (c === 123) { delta++; opened = true; } else if (c === 125) delta--;
  }
  return { delta, opened };
}

function checkLangLineSafety(
  lang: string, rawLine: string, sTrim: string,
  o: { file?: string; line: number; isTest: boolean; inGoMain: boolean; inRustTest: boolean; hasGoDiscard?: boolean; fallbackGo?: boolean },
  out: SafetyFinding[]
): void {
  const { file, line, isTest, inGoMain, inRustTest, hasGoDiscard, fallbackGo } = o;
  if (lang === "go" || fallbackGo) {
    if (GO_DISCARD_ERR_RE.test(sTrim) || (hasGoDiscard && GO_BLANK_ERR_ASSIGN_RE.test(sTrim))) {
      addSafety(out, "error_suppression", "error", "Discarded error '_ = err' violates Vald Law 5.", "Handle or return the error explicitly.", file, line);
    }
  }
  if (lang === "go") {
    if (GO_BLANK_DOUBLE_RE.test(sTrim)) {
      addSafety(out, "error_suppression", "error", "Blank multi-return discard ('_, _ =') violates Vald Law 5.", "Capture and handle or return the error.", file, line);
    }
    if (!isTest && GO_PANIC_RE.test(sTrim)) {
      addSafety(out, "error_suppression", "error", "Bare panic() in production Go violates Vald Law 3.", "Return an error instead of panicking.", file, line);
    }
    if (!isTest && !inGoMain && GO_LOG_FATAL_RE.test(sTrim)) {
      addSafety(out, "error_suppression", "error", "log.Fatal*() outside main() violates Vald Law 4.", "Return the error to main() instead of log.Fatal().", file, line);
    }
  } else if (lang === "rust" && !isTest && !inRustTest) {
    if (RUST_UNWRAP_RE.test(sTrim)) {
      addSafety(out, "error_suppression", "error", "Bare .unwrap() in non-test Rust can panic on None/Err.", "Propagate with '?' or handle explicitly.", file, line);
    }
    if (RUST_PANIC_RE.test(sTrim)) {
      addSafety(out, "error_suppression", "error", "Bare panic!() in non-test Rust aborts execution.", "Return Result<T, E> instead of panic!().", file, line);
    }
  } else if (lang === "typescript" || lang === "javascript") {
    if (JS_EXEC_TEMPLATE_RE.test(rawLine) || JS_EXEC_CONCAT_RE.test(rawLine)) {
      addSafety(out, "security_violation", "error", "Dynamic shell command interpolation risks command injection.", "Use execFile/spawn with an argument array.", file, line);
    }
  } else if (lang === "python") {
    if (PY_OS_SYSTEM_RE.test(rawLine) || PY_SUBPROCESS_SHELL_RE.test(rawLine)) {
      addSafety(out, "security_violation", "error", "shell=True or os.system formatting risks command injection.", "Use subprocess.run(['cmd', arg], shell=False).", file, line);
    }
  }
}

function lookaheadAdded(
  diff: string, nl: number, maxSteps: number,
  isTarget: (t: string) => boolean, isSkippable: (t: string) => boolean
): boolean {
  if (nl === -1) return false;
  for (let probe = nl + 1, step = 0; step < maxSteps && probe <= diff.length; step++) {
    const pNl = diff.indexOf("\n", probe);
    const pRaw = diff.slice(probe, pNl === -1 ? diff.length : pNl);
    if (!pRaw.startsWith("+")) return false;
    const pTrim = pRaw.slice(1).trim();
    if (isTarget(pTrim)) return true;
    if (pTrim.length > 0 && !isSkippable(pTrim)) return false;
    if (pNl === -1) return false;
    probe = pNl + 1;
  }
  return false;
}

function detectPassThroughWrappers(code: string, file: string | undefined, out: BloatFinding[]): void {
  PASS_THROUGH_FN_RE.lastIndex = 0;
  try {
    const cursor = lineCursor(code);
    for (let m: RegExpExecArray | null; (m = PASS_THROUGH_FN_RE.exec(code)) !== null; ) {
      if (m[3] === m[1]) continue;
      const ps = m[2].split(",").map((p) => p.trim().replace(/^\.\.\./, "").split(/[:=?]/)[0].trim()).filter(Boolean);
      const as = m[4].split(",").map((a) => a.trim().replace(/^\.\.\./, "")).filter(Boolean);
      if (ps.length > 0 && ps.length === as.length && ps.every((p, i) => p === as[i])) {
        addBloat(out, 1, "YAGNI / Pass-Through Wrapper", "info", `Pass-through wrapper '${m[1]}' forwards args verbatim to '${m[3]}'.`, `Call '${m[3]}' directly.`, file, cursor(m.index));
      }
    }
  } finally { PASS_THROUGH_FN_RE.lastIndex = 0; }
}

function detectSingleImplInterfaces(code: string, file: string | undefined, out: BloatFinding[]): void {
  if (!code.includes("implements ")) return;
  const counts = new Map<string, number>();
  TS_IMPLEMENTS_RE.lastIndex = 0;
  try {
    for (let im: RegExpExecArray | null; (im = TS_IMPLEMENTS_RE.exec(code)) !== null; ) {
      for (const raw of im[1].split(",")) {
        const name = raw.trim().replace(/<.*$/, "").trim();
        if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
  } finally { TS_IMPLEMENTS_RE.lastIndex = 0; }
  if (counts.size === 0) return;
  TS_INTERFACE_DECL_RE.lastIndex = 0;
  try {
    const cursor = lineCursor(code);
    for (let dm: RegExpExecArray | null; (dm = TS_INTERFACE_DECL_RE.exec(code)) !== null; ) {
      if (counts.get(dm[1]) === 1) {
        addBloat(out, 1, "YAGNI / Single-Impl Interface", "info", `Interface '${dm[1]}' has only a single implementation in this file.`, "Use the concrete type until a second implementation exists.", file, cursor(dm.index));
      }
    }
  } finally { TS_INTERFACE_DECL_RE.lastIndex = 0; }
}

function matchesScopePath(filePath: string, pattern: string): boolean {
  const f = filePath.replace(/^\.\//, "");
  const p = pattern.replace(/^\.\//, "");
  if (!p) return false;
  if (f === p) return true;
  if (p.endsWith("/")) return f.startsWith(p);
  if (!p.includes("*")) return f.startsWith(`${p}/`);
  const re = p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\0/g, ".*");
  return new RegExp(`^${re}$`).test(f);
}

/** 1-based line lookup for monotonically increasing offsets (single forward scan). */
function lineCursor(text: string): (index: number) => number {
  let pos = 0;
  let line = 1;
  return (index: number) => {
    for (; pos < index; pos++) {
      if (text.charCodeAt(pos) === 10) line++;
    }
    return line;
  };
}

function countRegexMatches(re: RegExp, text: string): number {
  let count = 0;
  re.lastIndex = 0;
  try {
    while (re.exec(text) !== null) {
      count++;
    }
  } finally {
    re.lastIndex = 0;
  }
  return count;
}

function scanGlobalErrorSuppression(
  re: RegExp,
  normalizedCode: string,
  filename: string | undefined,
  message: string,
  remedy: string,
  out: SafetyFinding[]
): void {
  re.lastIndex = 0;
  try {
    const cursor = lineCursor(normalizedCode);
    let match: RegExpExecArray | null;
    while ((match = re.exec(normalizedCode)) !== null) {
      out.push({
        type: "error_suppression",
        severity: "error",
        message,
        location: { line: cursor(match.index), file: filename },
        remedy,
      });
    }
  } finally {
    re.lastIndex = 0;
  }
}

function computeBloatSummary(
  bloatFindings: BloatFinding[],
  safetyFindings: SafetyFinding[],
  fallbackSuggestion: string
): { passed: boolean; bloatScore: number; suggestions: string[] } {
  let score = 0;
  const suggestionSet = new Set<string>();
  for (const b of bloatFindings) {
    if (b.severity === "error") score += 30;
    else if (b.severity === "warning") score += 15;
    else score += 5;
    suggestionSet.add(b.suggestion);
  }
  let errorSafetyCount = 0;
  for (const s of safetyFindings) {
    if (s.severity === "error") {
      score += 25;
      errorSafetyCount++;
    } else {
      score += 10;
    }
    suggestionSet.add(s.remedy);
  }
  if (suggestionSet.size === 0) {
    suggestionSet.add(fallbackSuggestion);
  }
  const bloatScore = Math.min(100, score);
  return {
    passed: bloatScore <= 20 && errorSafetyCount === 0,
    bloatScore,
    suggestions: [...suggestionSet],
  };
}

/**
 * Audits source code against the Ponytail 7-step ladder and safety invariants.
 */
export function auditCode(code: string, language?: string, filename?: string): AuditResult {
  const normalizedCode = normalizeNewlines(typeof code === "string" ? code : "");
  const lang = detectLanguage(language, filename);
  const testFile = isTestFile(filename);
  const bloatFindings: BloatFinding[] = [];
  const safetyFindings: SafetyFinding[] = [];

  let loc = 0, branches = 0, anyCount = 0;

  if (lang === "typescript" || lang === "javascript") {
    scanGlobalErrorSuppression(EMPTY_CATCH_GLOBAL_RE, normalizedCode, filename, "Empty catch block silently suppresses exceptions.", "Log or rethrow caught errors.", safetyFindings);
    scanGlobalErrorSuppression(SILENT_PROMISE_CATCH_GLOBAL_RE, normalizedCode, filename, "Promise .catch() silently swallows rejections.", "Log or propagate rejected promises.", safetyFindings);
    detectPassThroughWrappers(normalizedCode, filename, bloatFindings);
    if (lang === "typescript") detectSingleImplInterfaces(normalizedCode, filename, bloatFindings);
  } else if (lang === "python") {
    scanGlobalErrorSuppression(PY_EXCEPT_PASS_GLOBAL_RE, normalizedCode, filename, "Silent exception suppression ('except: pass' / 'except: ...') masks failures.", "Catch specific exceptions and log or re-raise.", safetyFindings);
  }

  const hasGoDiscard = lang === "go" && GO_HAS_DISCARD_ERR_RE.test(normalizedCode);
  const hasStaticUtilsClass = STATIC_UTILS_CLASS_RE.test(normalizedCode);
  let reportedStaticUtils = false, inBlockComment = false;
  let inGoMain = false, goMainDepth = 0, goMainOpened = false;
  let rustCfgPending = false, inRustTest = false, rustTestDepth = 0, rustTestOpened = false;

  for (let lineStart = 0, lineNum = 1; lineStart <= normalizedCode.length; lineNum++) {
    const nl = normalizedCode.indexOf("\n", lineStart);
    const line = normalizedCode.slice(lineStart, nl === -1 ? normalizedCode.length : nl);
    const trimmed = line.trim();

    const startedInBlock = inBlockComment;
    const lex = stripCommentsAndStrings(line, inBlockComment, lang);
    const stripped = lex.code;
    const sTrim = stripped.trim();
    inBlockComment = lex.inBlockComment;

    const pureBlock = (startedInBlock || trimmed.startsWith("/*")) && sTrim.length === 0;
    if (trimmed.length > 0 && !trimmed.startsWith("//") && !trimmed.startsWith("#") && !pureBlock) {
      loc++;
      branches += countRegexMatches(COMPLEXITY_BRANCH_RE, stripped);
    }

    if (lang === "go") {
      if (!inGoMain && GO_FUNC_MAIN_RE.test(stripped)) { inGoMain = true; goMainDepth = 0; goMainOpened = false; }
      if (inGoMain) {
        const b = braceDelta(stripped);
        if (b.opened) goMainOpened = true;
        goMainDepth += b.delta;
      }
    } else if (lang === "rust") {
      if (!inRustTest && RUST_CFG_TEST_RE.test(sTrim)) {
        rustCfgPending = true;
      } else if (rustCfgPending) {
        const b = braceDelta(stripped);
        if (b.opened) { inRustTest = true; rustCfgPending = false; rustTestOpened = true; rustTestDepth = b.delta; }
        else if (sTrim.endsWith(";")) rustCfgPending = false;
      } else if (inRustTest) {
        const b = braceDelta(stripped);
        if (b.opened) rustTestOpened = true;
        rustTestDepth += b.delta;
      }
    }

    checkLangLineSafety(lang, line, sTrim, {
      file: filename, line: lineNum, isTest: testFile, inGoMain, inRustTest, hasGoDiscard,
    }, safetyFindings);

    if (lang === "go" && inGoMain && goMainOpened && goMainDepth <= 0) inGoMain = false;
    if (lang === "rust" && inRustTest && rustTestOpened && rustTestDepth <= 0) inRustTest = false;

    if (lang === "typescript" || lang === "javascript") {
      if (trimmed.includes("any")) anyCount += countRegexMatches(TS_ANY_GLOBAL_RE, trimmed);
      if (JS_IMPORT_LODASH_RE.test(trimmed)) addBloat(bloatFindings, 3, "Stdlib First (JS/TS)", "warning", "Importing 'lodash' adds bloat when native Array/Object methods suffice.", "Use native Array.prototype and Object helpers.", filename, lineNum);
      if (JS_IMPORT_MOMENT_RE.test(trimmed)) addBloat(bloatFindings, 3, "Stdlib First (JS/TS)", "warning", "Importing 'moment' adds a heavy legacy dependency.", "Use Date or Intl.DateTimeFormat.", filename, lineNum);
      if (JS_IMPORT_HTTP_RE.test(trimmed)) addBloat(bloatFindings, 3, "Stdlib First (JS/TS)", "warning", "External HTTP client ('axios'/'request') is redundant with native 'fetch'.", "Use global fetch().", filename, lineNum);
    }

    if (BUILDER_PATTERN_RE.test(trimmed)) addBloat(bloatFindings, 1, "YAGNI / Anti-Overengineering", "warning", "Builder pattern detected.", "Use a typed options object instead of a Builder class.", filename, lineNum);
    if (FACTORY_PATTERN_RE.test(trimmed)) addBloat(bloatFindings, 1, "YAGNI / Anti-Overengineering", "warning", "Factory class detected.", "Use a plain createX() function or direct constructor.", filename, lineNum);
    if (!reportedStaticUtils && hasStaticUtilsClass && trimmed.includes("static") && STATIC_METHOD_RE.test(trimmed)) {
      addBloat(bloatFindings, 6, "Minimal Expression", "info", "Static utility class container detected ('Utils'/'Helper').", "Prefer standalone exported functions.", filename, lineNum);
      reportedStaticUtils = true;
    }

    if (nl === -1) break;
    lineStart = nl + 1;
  }

  if (anyCount >= 5) {
    addSafety(safetyFindings, "type_safety", "warning", `Excessive ': any' (${anyCount} occurrences) degrades type safety.`, "Replace 'any' with 'unknown', generics, or explicit types.", filename);
  }

  const { passed, bloatScore, suggestions } = computeBloatSummary(
    bloatFindings, safetyFindings, "Code adheres to Ponytail 7-step logic ladder and safe minimal code standards."
  );
  return {
    passed, bloatScore, bloatFindings, safetyFindings, suggestions,
    metrics: {
      linesOfCode: loc,
      cyclomaticComplexityEstimate: loc === 0 ? 0 : 1 + branches,
      dependencyCount: bloatFindings.filter((b) => b.step === 3 || b.step === 5).length,
    },
  };
}

/** Audits a unified git diff against Step 7: Surgical Minimal Diff and safety rules. */
export function auditDiff(diffText: string, scopeSpec?: DiffScopeSpec): AuditResult {
  const bloatFindings: BloatFinding[] = [];
  const safetyFindings: SafetyFinding[] = [];
  const normalizedDiff = normalizeNewlines(typeof diffText === "string" ? diffText : "");
  let addedLines = 0, deletedLines = 0, whitespaceOnlyCount = 0;
  const modifiedFiles = new Set<string>();
  let currentFile = "", fileLang = "typescript", currentIsTest = false;
  let hasNumericHunk = false, targetLine = 0, inGoMain = false, inBlockComment = false;
  const seenCloneBlocks = new Map<string, { file: string; line: number }>();
  let recentAdded: Array<{ norm: string; line: number }> = [];
  let cloneCooldown = 0, cloneReports = 0;

  const setCurrentFile = (rawPath: string) => {
    const clean = rawPath.replace(/^"|"$/g, "").replace(DIFF_B_PREFIX_RE, "");
    currentFile = clean;
    if (clean) modifiedFiles.add(clean);
    fileLang = clean ? detectLanguage(undefined, clean) : "typescript";
    currentIsTest = isTestFile(clean);
    hasNumericHunk = false; targetLine = 0; inGoMain = false; inBlockComment = false;
    recentAdded = []; cloneCooldown = 0;
  };

  for (let lineStart = 0, lineNum = 1; lineStart <= normalizedDiff.length; lineNum++) {
    const nl = normalizedDiff.indexOf("\n", lineStart);
    const line = normalizedDiff.slice(lineStart, nl === -1 ? normalizedDiff.length : nl);

    if (line.startsWith("diff --git ")) {
      setCurrentFile(DIFF_GIT_HEADER_RE.exec(line)?.[1] || "");
    } else if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      if (p && p !== "/dev/null") setCurrentFile(p);
    } else if (line.startsWith("@@")) {
      const hm = DIFF_HUNK_HEADER_RE.exec(line);
      if (hm) {
        hasNumericHunk = true;
        targetLine = Number.parseInt(hm[1], 10);
        inGoMain = fileLang === "go" && /\bfunc\s+main\s*\(/.test(hm[2]);
      } else {
        hasNumericHunk = false; targetLine = 0; inGoMain = false;
      }
      inBlockComment = false;
    } else if (line.startsWith("---") || line.startsWith("\\")) {
      // Skip diff metadata and "\ No newline at end of file" without advancing targetLine
    } else if (line.startsWith(" ")) {
      if (hasNumericHunk) targetLine++;
    } else if (line.startsWith("+")) {
      addedLines++;
      const reportLine = hasNumericHunk ? targetLine : lineNum;
      if (hasNumericHunk) targetLine++;
      const content = line.slice(1);
      const trimmed = content.trim();
      const lex = stripCommentsAndStrings(content, inBlockComment, fileLang);
      const sTrim = lex.code.trim();
      inBlockComment = lex.inBlockComment;

      if (fileLang === "go" && GO_FUNC_DECL_RE.test(lex.code)) inGoMain = GO_FUNC_MAIN_RE.test(lex.code);
      checkLangLineSafety(fileLang, content, sTrim, {
        file: currentFile, line: reportLine, isTest: currentIsTest, inGoMain, inRustTest: false, fallbackGo: currentFile === "",
      }, safetyFindings);

      if (fileLang === "typescript" || fileLang === "javascript") {
        const emptyCatch = testGlobalRe(EMPTY_CATCH_GLOBAL_RE, trimmed) || (
          OPEN_CATCH_RE.test(trimmed) && lookaheadAdded(
            normalizedDiff, nl, 12,
            (t) => t.startsWith("}"),
            (t) => t.startsWith("//") || /^\/\*[^*]*(?:\*(?!\/)[^*]*)*\*\/$/.test(t)
          )
        );
        if (emptyCatch) addSafety(safetyFindings, "error_suppression", "error", "Introduced empty catch block in diff.", "Log or rethrow the exception.", currentFile, reportLine);
        if (testGlobalRe(SILENT_PROMISE_CATCH_GLOBAL_RE, trimmed)) addSafety(safetyFindings, "error_suppression", "error", "Introduced silent promise .catch() handler in diff.", "Log or propagate rejections.", currentFile, reportLine);
      } else if (fileLang === "python") {
        const pyEmpty = PY_DIFF_EXCEPT_INLINE_RE.test(trimmed) || (
          PY_DIFF_EXCEPT_OPEN_RE.test(trimmed) && lookaheadAdded(normalizedDiff, nl, 8, (t) => t === "pass" || t === "...", (t) => t.startsWith("#"))
        );
        if (pyEmpty) addSafety(safetyFindings, "error_suppression", "error", "Introduced silent Python except: pass/... in diff.", "Log or re-raise specific exceptions.", currentFile, reportLine);
      }

      if (DIFF_BLOAT_IMPORT_RE.test(trimmed)) addBloat(bloatFindings, 3, "Stdlib First", "warning", "Introduced external dependency import in diff.", "Use stdlib or native runtime APIs.", currentFile, reportLine);
      if (DIFF_UNSLOP_DOCSTRING_RE.test(trimmed)) addBloat(bloatFindings, 6, "Minimal Expression", "info", "Introduced boilerplate docstring narration in diff.", "Focus comments on non-obvious invariants.", currentFile, reportLine);
      if (DIFF_COMPAT_WRAPPER_RE.test(trimmed)) addBloat(bloatFindings, 1, "YAGNI", "warning", "Introduced speculative compatibility wrapper in diff.", "Update direct call sites instead of shims.", currentFile, reportLine);

      const normLine = sTrim.replace(/\s+/g, " ");
      if (normLine.length >= 8 && !DIFF_TRIVIAL_LINE_RE.test(normLine)) {
        recentAdded.push({ norm: normLine, line: reportLine });
        if (recentAdded.length > DIFF_CLONE_WINDOW) recentAdded.shift();
        if (cloneCooldown > 0) cloneCooldown--;
        if (recentAdded.length === DIFF_CLONE_WINDOW) {
          const key = recentAdded.map((r) => r.norm).join("\n");
          const winStart = recentAdded[0].line;
          const prev = seenCloneBlocks.get(key);
          if (prev) {
            if ((prev.file !== currentFile || winStart >= prev.line + DIFF_CLONE_WINDOW) && cloneCooldown === 0 && cloneReports < 3) {
              addBloat(bloatFindings, 2, "Codebase Reuse", "warning", `Duplicated ${DIFF_CLONE_WINDOW}+ line block in diff (matches ${prev.file || "diff"}:${prev.line}).`, "Extract repeated logic into a shared helper.", currentFile, winStart);
              cloneCooldown = DIFF_CLONE_WINDOW;
              cloneReports++;
            }
          } else {
            seenCloneBlocks.set(key, { file: currentFile, line: winStart });
          }
        }
      }
      if (trimmed.length === 0) whitespaceOnlyCount++;
    } else if (line.startsWith("-")) {
      deletedLines++;
      if (line.slice(1).trim().length === 0) whitespaceOnlyCount++;
    }

    if (nl === -1) break;
    lineStart = nl + 1;
  }

  if (scopeSpec?.allowedPaths && scopeSpec.allowedPaths.length > 0) {
    for (const file of modifiedFiles) {
      if (!scopeSpec.allowedPaths.some((pat) => matchesScopePath(file, pat))) {
        addBloat(bloatFindings, 7, "Surgical Minimal Diff", "warning", `Modified out-of-scope file '${file}' outside allowed paths.`, "Keep edits strictly within the declared task scope.", file);
      }
    }
  }
  const totalChurn = addedLines + deletedLines;
  if (totalChurn > 30 && whitespaceOnlyCount / totalChurn > 0.4) {
    addBloat(bloatFindings, 7, "Surgical Minimal Diff", "warning", `Diff contains excessive whitespace or formatting churn (${whitespaceOnlyCount} blank line changes).`, "Revert formatting-only changes and keep only functional edits.");
  }
  if (addedLines > 80 && deletedLines === 0) {
    addBloat(bloatFindings, 7, "Subtract Before Add", "info", `Purely additive diff (+${addedLines}/-0). Check if dead code or obsolete helpers can be deleted first.`, "Prefer replacing/deleting obsolete paths before adding new ones.");
  }
  if (modifiedFiles.size > (scopeSpec?.maxFiles ?? 8)) {
    addBloat(bloatFindings, 7, "Surgical Minimal Diff", "info", `Diff modifies ${modifiedFiles.size} files. Verify that this does not constitute scope creep.`, "Decompose into smaller surgical commits.");
  }
  const { passed, bloatScore, suggestions } = computeBloatSummary(
    bloatFindings, safetyFindings, "Diff is surgical, focused, and satisfies Ponytail minimal diff principles."
  );
  return { passed, bloatScore, bloatFindings, safetyFindings, suggestions, metrics: { linesOfCode: totalChurn } };
}

/**
 * Formats a comprehensive Markdown audit report.
 */
export function formatAuditReport(result: AuditResult, targetLabel?: string): string {
  const statusBadge = result.passed ? "✅ PASSED (Safe Minimal Code)" : "❌ FAILED (Bloat / Invariant Violation)";
  const label = targetLabel ? ` for "${targetLabel}"` : "";

  const lines: string[] = [
    `# ✂️ Ponytail Code Audit Report${label}`,
    "",
    `**Status**: ${statusBadge}`,
    `**Bloat Score**: **${result.bloatScore} / 100** ${result.bloatScore <= 20 ? "(Clean)" : result.bloatScore <= 50 ? "(Moderate Bloat)" : "(Severe Bloat)"}`,
    `**Analyzed Lines**: ${result.metrics.linesOfCode}`,
    "",
  ];

  // Safety Findings Section
  if (result.safetyFindings.length > 0) {
    lines.push("## 🚨 Safety & Invariant Violations (Non-Negotiable)");
    for (const sf of result.safetyFindings) {
      const icon = sf.severity === "error" ? "🛑" : "⚠️";
      const loc = sf.location?.line ? ` (line ${sf.location.line})` : "";
      lines.push(`${icon} **[${sf.type.toUpperCase()}]**${loc}: ${sf.message}`);
      lines.push(`   *Remedy*: ${sf.remedy}`);
    }
    lines.push("");
  }

  // Bloat Findings Section
  if (result.bloatFindings.length > 0) {
    lines.push("## 📦 Overengineering & Bloat Findings");
    for (const bf of result.bloatFindings) {
      const icon = bf.severity === "error" ? "🛑" : bf.severity === "warning" ? "⚠️" : "ℹ️";
      const loc = bf.location?.line ? ` (line ${bf.location.line})` : "";
      lines.push(`${icon} **Step ${bf.step}: ${bf.ruleName}**${loc}: ${bf.message}`);
      lines.push(`   *Suggestion*: ${bf.suggestion}`);
    }
    lines.push("");
  }

  // Actionable Suggestions
  lines.push("## 💡 Actionable Ponytail Suggestions");
  for (const sug of result.suggestions) {
    lines.push(`- ${sug}`);
  }
  lines.push("");

  return lines.join("\n");
}
