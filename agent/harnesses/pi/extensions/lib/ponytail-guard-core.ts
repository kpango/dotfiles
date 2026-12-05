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
  ["go", "go"],
  ["golang", "go"],
  ["ts", "typescript"],
  ["typescript", "typescript"],
  ["tsx", "typescript"],
  ["js", "javascript"],
  ["javascript", "javascript"],
  ["jsx", "javascript"],
  ["py", "python"],
  ["python", "python"],
  ["rs", "rust"],
  ["rust", "rust"],
  ["sh", "shell"],
  ["bash", "shell"],
  ["zsh", "shell"],
  ["shell", "shell"],
  ["c", "cpp"],
  ["cpp", "cpp"],
  ["c++", "cpp"],
  ["h", "cpp"],
  ["hpp", "cpp"],
]);

const EXT_TO_LANG = new Map<string, string>([
  ["go", "go"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["js", "javascript"],
  ["jsx", "javascript"],
  ["py", "python"],
  ["rs", "rust"],
  ["sh", "shell"],
  ["zsh", "shell"],
  ["c", "cpp"],
  ["cpp", "cpp"],
  ["cc", "cpp"],
  ["h", "cpp"],
  ["hpp", "cpp"],
]);

const CRLF_RE = /\r\n/g;
const EMPTY_CATCH_GLOBAL_RE = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
// Linear form: a single unambiguous `[^:\n]*` for the exception clause and a
// comment-line repetition anchored by `#`. Overlapping whitespace matchers would
// backtrack catastrophically on `except:` + long runs of newlines/spaces.
const PY_EXCEPT_PASS_GLOBAL_RE = /except\b[^:\n]*:\s*(?:#[^\n]*\n\s*)*pass\b/g;
const GO_DISCARD_ERR_RE = /\b_\s*=\s*err\b/;
const GO_BLANK_ERR_ASSIGN_RE = /\b_,\s*err\s*:=/;
const GO_HAS_DISCARD_ERR_RE = /_\s*=\s*err/;
const TS_ANY_GLOBAL_RE = /:\s*any\b/g;
const JS_EXEC_TEMPLATE_RE = /(?:exec|execSync)\s*\(\s*`[^`]*\$\{/;
const JS_EXEC_CONCAT_RE = /(?:exec|execSync)\s*\([^)]*\+\s*\w+/;
const JS_IMPORT_LODASH_RE = /(?:import|from|require\s*\()\s*["']lodash(?:\/.*)?["']/;
const JS_IMPORT_MOMENT_RE = /(?:import|from|require\s*\()\s*["']moment["']/;
const JS_IMPORT_HTTP_RE = /(?:import|from|require\s*\()\s*["'](?:axios|request)["']/;
const PY_OS_SYSTEM_RE = /os\.system\s*\(\s*f?["'].*\{/;
const PY_SUBPROCESS_SHELL_RE = /subprocess\.Popen\s*\([^)]*shell\s*=\s*True/;
const BUILDER_PATTERN_RE = /(?:class|interface)\s+\w+Builder\b/;
const FACTORY_PATTERN_RE = /(?:class|interface)\s+\w+Factory\b/;
const STATIC_METHOD_RE = /(?:public\s+|private\s+)?static\s+\w+\s*\(/;
const STATIC_UTILS_CLASS_RE = /class\s+\w+Utils\b|class\s+\w+Helper\b/;
const COMPLEXITY_BRANCH_RE = /\b(?:if|for|while|case|catch|elif)\b|&&|\|\||\?\?/g;

const DIFF_GIT_HEADER_RE = /^diff --git a\/.+ b\/(.+)$/;
const DIFF_B_PREFIX_RE = /^b\//;
const SINGLE_LINE_EMPTY_CATCH_RE = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/;
const OPEN_CATCH_RE = /catch\s*(?:\([^)]*\))?\s*\{\s*$/;
const DIFF_BLOAT_IMPORT_RE = /(?:import|from|require)\s*\(?\s*["'](?:lodash|moment|axios)["']/;
const DIFF_UNSLOP_DOCSTRING_RE = /^(?:\/\*\*\s*@?(?:description|summary)\b|\s*\*\s*(?:Helper|Wrapper|Utility)\s+function\s+(?:to|that)\s+)/i;
const DIFF_COMPAT_WRAPPER_RE = /^(?:export\s+)?(?:function|const)\s+(?:safe|try|wrap)[A-Z]\w*Compat\b/;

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
  const rawCode = typeof code === "string" ? code : "";
  const normalizedCode = rawCode.includes("\r\n") ? rawCode.replace(CRLF_RE, "\n") : rawCode;
  const lang = detectLanguage(language, filename);
  const bloatFindings: BloatFinding[] = [];
  const safetyFindings: SafetyFinding[] = [];

  let loc = 0;
  let branches = 0;
  let anyCount = 0;

  // Global multiline error suppression checks
  if (lang === "typescript" || lang === "javascript") {
    scanGlobalErrorSuppression(
      EMPTY_CATCH_GLOBAL_RE,
      normalizedCode,
      filename,
      "Empty catch block silently suppresses exceptions without logging or propagation.",
      "Log the caught error or rethrow with structured context. Never swallow errors silently.",
      safetyFindings
    );
  }

  if (lang === "python") {
    scanGlobalErrorSuppression(
      PY_EXCEPT_PASS_GLOBAL_RE,
      normalizedCode,
      filename,
      "Silent exception suppression ('except: pass') masks critical failures.",
      "Catch specific exceptions and log or re-raise. Never pass silently.",
      safetyFindings
    );
  }

  const hasGoDiscardErr = lang === "go" && GO_HAS_DISCARD_ERR_RE.test(normalizedCode);
  const hasStaticUtilsClass = STATIC_UTILS_CLASS_RE.test(normalizedCode);
  let reportedStaticUtils = false;

  // Scan lines via indexOf cursor without splitting into an intermediate array
  let lineStart = 0;
  let lineNum = 1;
  while (lineStart <= normalizedCode.length) {
    const nl = normalizedCode.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? normalizedCode.length : nl;
    const line = normalizedCode.slice(lineStart, lineEnd);
    const trimmed = line.trim();

    if (trimmed.length > 0 && !trimmed.startsWith("//") && !trimmed.startsWith("#")) {
      loc++;
      branches += countRegexMatches(COMPLEXITY_BRANCH_RE, trimmed);
    }

    // ------------------------------------------------------------------------
    // Safety Invariant 1: Error Discarding / Suppression (Never Ignore Errors)
    // ------------------------------------------------------------------------
    // Go: _ = err or _, _ = ... err
    if (lang === "go") {
      if (GO_DISCARD_ERR_RE.test(trimmed) || (hasGoDiscardErr && GO_BLANK_ERR_ASSIGN_RE.test(trimmed))) {
        safetyFindings.push({
          type: "error_suppression",
          severity: "error",
          message: `Discarded error with '_ = err' violates Vald Law 5 and Ponytail Safety Invariants.`,
          location: { line: lineNum, file: filename },
          remedy: `Explicitly propagate the error ('if err != nil { return ..., err }') or handle it with appropriate context.`,
        });
      }
    }

    if (lang === "typescript" || lang === "javascript") {
      // Check for excessive 'any'
      if (trimmed.includes("any")) {
        anyCount += countRegexMatches(TS_ANY_GLOBAL_RE, trimmed);
      }
    }

    // ------------------------------------------------------------------------
    // Safety Invariant 2: Security Violations (Shell Injection / Path Traversal)
    // ------------------------------------------------------------------------
    // Shell execution with string concatenation
    if (lang === "typescript" || lang === "javascript") {
      if (JS_EXEC_TEMPLATE_RE.test(line) || JS_EXEC_CONCAT_RE.test(line)) {
        safetyFindings.push({
          type: "security_violation",
          severity: "error",
          message: `Command execution using dynamic string interpolation risks shell injection vulnerabilities.`,
          location: { line: lineNum, file: filename },
          remedy: `Use 'execFile', 'spawn', or array-argument execution primitives without shell interpolation.`,
        });
      }
    }

    if (lang === "python") {
      if (PY_OS_SYSTEM_RE.test(line) || PY_SUBPROCESS_SHELL_RE.test(line)) {
        safetyFindings.push({
          type: "security_violation",
          severity: "error",
          message: `Shell execution with shell=True or os.system string formatting invites command injection.`,
          location: { line: lineNum, file: filename },
          remedy: `Use subprocess.run(['cmd', arg1, arg2], shell=False).`,
        });
      }
    }

    // ------------------------------------------------------------------------
    // Step 3: Stdlib First (Non-stdlib imports when stdlib suffices)
    // ------------------------------------------------------------------------
    if (lang === "typescript" || lang === "javascript") {
      // Lodash when Array methods / Object methods suffice
      if (JS_IMPORT_LODASH_RE.test(trimmed)) {
        bloatFindings.push({
          step: 3,
          ruleName: "Stdlib First (JS/TS)",
          severity: "warning",
          message: `Importing 'lodash' introduces dependency bloat when built-in Array and Object methods suffice.`,
          location: { line: lineNum, file: filename },
          suggestion: `Replace lodash utilities with native Array.prototype (map, filter, reduce, some) and Object.entries/fromEntries.`,
        });
      }

      // Moment when Date / Intl suffices
      if (JS_IMPORT_MOMENT_RE.test(trimmed)) {
        bloatFindings.push({
          step: 3,
          ruleName: "Stdlib First (JS/TS)",
          severity: "warning",
          message: `Importing 'moment' adds a heavy legacy dependency.`,
          location: { line: lineNum, file: filename },
          suggestion: `Use standard JavaScript 'Date', 'Intl.DateTimeFormat', or lightweight native time calculations.`,
        });
      }

      // Axios or request when web-standard fetch suffices
      if (JS_IMPORT_HTTP_RE.test(trimmed)) {
        bloatFindings.push({
          step: 3,
          ruleName: "Stdlib First (JS/TS)",
          severity: "warning",
          message: `External HTTP client ('axios'/'request') is redundant with web-standard 'fetch' available natively in Node 18+ and Bun.`,
          location: { line: lineNum, file: filename },
          suggestion: `Use built-in global 'fetch()' with standard Request/Response APIs.`,
        });
      }
    }

    // ------------------------------------------------------------------------
    // Step 1: YAGNI (Speculative Abstractions & Builder / Factory Patterns)
    // ------------------------------------------------------------------------
    if (BUILDER_PATTERN_RE.test(trimmed)) {
      bloatFindings.push({
        step: 1,
        ruleName: "YAGNI / Anti-Overengineering",
        severity: "warning",
        message: `Builder pattern detected. In TypeScript/modern languages, typed object options replace builder classes.`,
        location: { line: lineNum, file: filename },
        suggestion: `Use a plain TypeScript interface/type with default parameter values instead of a multi-method Builder class.`,
      });
    }

    if (FACTORY_PATTERN_RE.test(trimmed)) {
      bloatFindings.push({
        step: 1,
        ruleName: "YAGNI / Anti-Overengineering",
        severity: "warning",
        message: `Factory class detected. Plain functions or direct constructor calls eliminate unnecessary cognitive jumps.`,
        location: { line: lineNum, file: filename },
        suggestion: `Export a simple factory function 'createX()' or instantiate directly rather than creating a Factory class.`,
      });
    }

    // ------------------------------------------------------------------------
    // Step 6: Minimal Expression (Unnecessary static-only wrapper classes)
    // ------------------------------------------------------------------------
    if (!reportedStaticUtils && hasStaticUtilsClass && trimmed.includes("static") && STATIC_METHOD_RE.test(trimmed)) {
      bloatFindings.push({
        step: 6,
        ruleName: "Minimal Expression",
        severity: "info",
        message: `Static utility class container detected ('Utils'/'Helper').`,
        location: { line: lineNum, file: filename },
        suggestion: `In modern TS/JS and Python, prefer standalone exported pure functions over static utility classes.`,
      });
      // Only report once per file without skipping remaining lines
      reportedStaticUtils = true;
    }

    if (nl === -1) break;
    lineStart = nl + 1;
    lineNum++;
  }

  // Check type safety: excessive any
  if (anyCount >= 5) {
    safetyFindings.push({
      type: "type_safety",
      severity: "warning",
      message: `Excessive usage of ': any' (${anyCount} occurrences) degrades type safety.`,
      location: { file: filename },
      remedy: `Replace 'any' with 'unknown', generic type parameters, or explicit interfaces.`,
    });
  }

  const { passed, bloatScore, suggestions } = computeBloatSummary(
    bloatFindings,
    safetyFindings,
    "Code adheres to Ponytail 7-step logic ladder and safe minimal code standards."
  );

  return {
    passed,
    bloatScore,
    bloatFindings,
    safetyFindings,
    suggestions,
    metrics: {
      linesOfCode: loc,
      cyclomaticComplexityEstimate: loc === 0 ? 0 : 1 + branches,
      dependencyCount: bloatFindings.filter((b) => b.step === 3 || b.step === 5).length,
    },
  };
}

/**
 * Audits a unified git diff against Step 7: Surgical Minimal Diff and safety rules.
 */
export function auditDiff(diffText: string): AuditResult {
  const bloatFindings: BloatFinding[] = [];
  const safetyFindings: SafetyFinding[] = [];

  const rawDiff = typeof diffText === "string" ? diffText : "";
  const normalizedDiff = rawDiff.includes("\r\n") ? rawDiff.replace(CRLF_RE, "\n") : rawDiff;
  let addedLines = 0;
  let deletedLines = 0;
  let whitespaceOnlyCount = 0;
  const modifiedFiles = new Set<string>();
  let currentFile = "";

  let lineStart = 0;
  let lineNum = 1;
  while (lineStart <= normalizedDiff.length) {
    const nl = normalizedDiff.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? normalizedDiff.length : nl;
    const line = normalizedDiff.slice(lineStart, lineEnd);

    if (line.startsWith("diff --git ")) {
      const m = DIFF_GIT_HEADER_RE.exec(line);
      currentFile = m?.[1] || "";
      if (currentFile) {
        modifiedFiles.add(currentFile);
      }
    } else if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      if (p && p !== "/dev/null") {
        currentFile = p.replace(DIFF_B_PREFIX_RE, "");
        if (currentFile) {
          modifiedFiles.add(currentFile);
        }
      }
    } else if (line.startsWith("---") || line.startsWith("@@")) {
      // Skip diff metadata lines
    } else if (line.startsWith("+")) {
      addedLines++;
      const content = line.slice(1);
      const trimmed = content.trim();

      // Check for error suppression introduced in diff
      if (GO_DISCARD_ERR_RE.test(trimmed)) {
        safetyFindings.push({
          type: "error_suppression",
          severity: "error",
          message: `Introduced '_ = err' in diff. Violates Vald Law 5.`,
          location: { file: currentFile, line: lineNum },
          remedy: `Handle or return the error explicitly in the diff.`,
        });
      }

      const isSingleLineEmptyCatch = SINGLE_LINE_EMPTY_CATCH_RE.test(trimmed);
      const isOpenCatch = OPEN_CATCH_RE.test(trimmed);
      let closesNextAdded = false;
      if (isOpenCatch && nl !== -1) {
        const nextStart = nl + 1;
        const nextNl = normalizedDiff.indexOf("\n", nextStart);
        const nextEnd = nextNl === -1 ? normalizedDiff.length : nextNl;
        const nextRaw = normalizedDiff.slice(nextStart, nextEnd);
        closesNextAdded = nextRaw.startsWith("+") && nextRaw.slice(1).trim().startsWith("}");
      }
      if (isSingleLineEmptyCatch || (isOpenCatch && closesNextAdded)) {
        safetyFindings.push({
          type: "error_suppression",
          severity: "error",
          message: `Introduced empty catch block in diff.`,
          location: { file: currentFile, line: lineNum },
          remedy: `Log or rethrow the exception.`,
        });
      }

      // Check for bloated dependency imports introduced in diff. Allow an
      // optional `(` after the keyword so `require("lodash")` (paren before the
      // quote) is flagged like `import ... from "lodash"`.
      if (DIFF_BLOAT_IMPORT_RE.test(trimmed)) {
        bloatFindings.push({
          step: 3,
          ruleName: "Stdlib First",
          severity: "warning",
          message: `Introduced external dependency import in diff.`,
          location: { file: currentFile, line: lineNum },
          suggestion: `Use language standard library or native runtime APIs instead.`,
        });
      }

      // Pstack Unslop: detect speculative "just in case" wrappers and redundant boilerplate docstrings
      if (DIFF_UNSLOP_DOCSTRING_RE.test(trimmed)) {
        bloatFindings.push({
          step: 6,
          ruleName: "Minimal Expression",
          severity: "info",
          message: `Introduced unslop boilerplate docstring/wrapper narration in diff.`,
          location: { file: currentFile, line: lineNum },
          suggestion: `Keep comments focused on non-obvious invariants ("why"), not restating function names.`,
        });
      }
      if (DIFF_COMPAT_WRAPPER_RE.test(trimmed)) {
        bloatFindings.push({
          step: 1,
          ruleName: "YAGNI",
          severity: "warning",
          message: `Introduced speculative compatibility wrapper in diff.`,
          location: { file: currentFile, line: lineNum },
          suggestion: `Subtract before adding: update direct call sites instead of keeping legacy shims.`,
        });
      }

      // Trivial whitespace change detection
      if (trimmed.length === 0) {
        whitespaceOnlyCount++;
      }
    } else if (line.startsWith("-")) {
      deletedLines++;
      const content = line.slice(1);
      if (content.trim().length === 0) {
        whitespaceOnlyCount++;
      }
    }

    if (nl === -1) break;
    lineStart = nl + 1;
    lineNum++;
  }

  // Gratuitous whitespace churn check
  const totalChurn = addedLines + deletedLines;
  if (totalChurn > 30 && whitespaceOnlyCount / totalChurn > 0.4) {
    bloatFindings.push({
      step: 7,
      ruleName: "Surgical Minimal Diff",
      severity: "warning",
      message: `Diff contains excessive whitespace or formatting churn (${whitespaceOnlyCount} blank line changes).`,
      suggestion: `Revert formatting-only changes and keep only functional edits in the pull request.`,
    });
  }

  // Pstack Subtract-Before-Add ratio notice on pure additive churn without deletions
  if (addedLines > 80 && deletedLines === 0) {
    bloatFindings.push({
      step: 7,
      ruleName: "Subtract Before Add",
      severity: "info",
      message: `Purely additive diff (+${addedLines}/-0). Check if dead code or obsolete helpers can be deleted first.`,
      suggestion: `Prefer replacing/deleting obsolete paths before adding new ones.`,
    });
  }

  // Broad file count check (scope creep)
  if (modifiedFiles.size > 8) {
    bloatFindings.push({
      step: 7,
      ruleName: "Surgical Minimal Diff",
      severity: "info",
      message: `Diff modifies ${modifiedFiles.size} files. Verify that this does not constitute scope creep.`,
      suggestion: `Decompose into smaller surgical commits if multiple independent concerns are being touched.`,
    });
  }

  const { passed, bloatScore, suggestions } = computeBloatSummary(
    bloatFindings,
    safetyFindings,
    "Diff is surgical, focused, and satisfies Ponytail minimal diff principles."
  );

  return {
    passed,
    bloatScore,
    bloatFindings,
    safetyFindings,
    suggestions,
    metrics: {
      linesOfCode: totalChurn,
    },
  };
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
