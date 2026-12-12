/**
 * Tests for Ponytail Guard Core Library
 *
 * Verifies the 7-step anti-overengineering logic ladder, code bloat auditing,
 * safety invariant enforcement (error suppression, shell injection), diff auditing,
 * and report formatting.
 */

import {
  getLadderSteps,
  auditCode,
  auditDiff,
  formatAuditReport,
} from "./ponytail-guard-core";
import { executePonytailAudit } from "./quality-hub-runtime";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, msg?: string) {
  if (ok) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}: ${msg || ""}`);
    fail++;
  }
}

console.log("=== Running Ponytail Guard Core Tests ===\n");

// --------------------------------------------------------------------------
// Test 1: 7-Step Logic Ladder Structure
// --------------------------------------------------------------------------
const steps = getLadderSteps();
check("getLadderSteps returns exactly 7 steps", steps.length === 7);

const expectedStepNames = [
  "YAGNI",
  "Codebase reuse",
  "Stdlib first",
  "Platform native",
  "Minimal dependency",
  "Minimal expression",
  "Surgical minimal diff",
];

steps.forEach((s, idx) => {
  check(`Step ${idx + 1} has correct index`, s.step === idx + 1);
  check(`Step ${idx + 1} name is ${expectedStepNames[idx]}`, s.name === expectedStepNames[idx]);
  check(`Step ${idx + 1} has non-empty question`, typeof s.question === "string" && s.question.length > 0);
  check(`Step ${idx + 1} has non-empty rule`, typeof s.rule === "string" && s.rule.length > 0);
});

// --------------------------------------------------------------------------
// Test 2: Clean Minimal Code Audit (Should PASS with 0 Bloat)
// --------------------------------------------------------------------------
const cleanTsCode = `
export function filterActiveUsers(users: Array<{ id: string; active: boolean }>): string[] {
  if (!Array.isArray(users)) {
    throw new TypeError("users must be an array");
  }
  return users.filter((u) => u.active).map((u) => u.id);
}
`;

const cleanResult = auditCode(cleanTsCode, "typescript", "users.ts");
check("Clean code passes audit", cleanResult.passed === true);
check("Clean code has bloatScore 0", cleanResult.bloatScore === 0);
check("Clean code has 0 bloat findings", cleanResult.bloatFindings.length === 0);
check("Clean code has 0 safety findings", cleanResult.safetyFindings.length === 0);

// --------------------------------------------------------------------------
// Test 3: Bloated Code Audit (Speculative Builders, Heavy Deps, Utils Class)
// --------------------------------------------------------------------------
const bloatedTsCode = `
import _ from "lodash";
import moment from "moment";
import axios from "axios";

export class UserQueryBuilder {
  private query: any = {};
  public withId(id: string): this {
    this.query.id = id;
    return this;
  }
  public build(): any {
    return this.query;
  }
}

export class StringUtils {
  public static capitalize(s: string): string {
    return s.toUpperCase();
  }
}
`;

const bloatedResult = auditCode(bloatedTsCode, "typescript", "bloated.ts");
check("Bloated code fails or has bloatScore > 20", bloatedResult.bloatScore > 20);
check("Bloated code flags lodash import", bloatedResult.bloatFindings.some((f) => f.ruleName.includes("Stdlib First") && f.message.includes("lodash")));
check("Bloated code flags moment import", bloatedResult.bloatFindings.some((f) => f.ruleName.includes("Stdlib First") && f.message.includes("moment")));
check("Bloated code flags axios import", bloatedResult.bloatFindings.some((f) => f.ruleName.includes("Stdlib First") && f.message.includes("axios")));
check("Bloated code flags Builder pattern", bloatedResult.bloatFindings.some((f) => f.step === 1 && f.message.includes("Builder")));
check("Bloated code flags static utility class", bloatedResult.bloatFindings.some((f) => f.step === 6 && f.message.includes("utility class")));

// --------------------------------------------------------------------------
// Test 4: Safety Guard — Error Discarding (Vald Law 5 & Ponytail Invariants)
// --------------------------------------------------------------------------
// Go: _ = err
const goCodeWithIgnoredError = `
package main

import "os"

func writeData(data []byte) error {
  f, err := os.Create("out.txt")
  if err != nil {
    return err
  }
  defer f.Close()
  _, err = f.Write(data)
  _ = err // Discarding error
  return nil
}
`;

const goResult = auditCode(goCodeWithIgnoredError, "go", "main.go");
check("Go code with _ = err FAILS audit", goResult.passed === false);
check("Flags error_suppression for Go _ = err", goResult.safetyFindings.some((f) => f.type === "error_suppression" && f.message.includes("_ = err")));

// TypeScript: Empty catch block
const tsEmptyCatch = `
export function loadConfig(path: string): any {
  try {
    return JSON.parse(path);
  } catch (err) {
  }
  return null;
}
`;

const tsCatchResult = auditCode(tsEmptyCatch, "typescript", "config.ts");
check("TS code with empty catch FAILS audit", tsCatchResult.passed === false);
check("Flags error_suppression for empty catch", tsCatchResult.safetyFindings.some((f) => f.type === "error_suppression" && f.message.includes("Empty catch")));

// Python: except: pass
const pyPass = `
def parse():
    try:
        do_something()
    except Exception:
        pass
`;
const pyResult = auditCode(pyPass, "python", "script.py");
check("Python code with except: pass flags safety error", pyResult.safetyFindings.some((f) => f.type === "error_suppression" && f.message.includes("pass")));

// --------------------------------------------------------------------------
// Test 5: Safety Guard — Shell Injection Detection
// --------------------------------------------------------------------------
const tsInjectionCode = `
import { execSync } from "child_process";

export function runUserCommand(input: string) {
  execSync(\`git checkout \${input}\`);
}
`;

const injectionResult = auditCode(tsInjectionCode, "typescript", "git.ts");
check("Shell interpolation flags security_violation", injectionResult.safetyFindings.some((f) => f.type === "security_violation"));

// --------------------------------------------------------------------------
// Test 6: Diff Auditing (`auditDiff`)
// --------------------------------------------------------------------------
// Clean surgical minimal diff
const cleanDiff = `
diff --git a/src/math.ts b/src/math.ts
index e69de29..b857438 100644
--- a/src/math.ts
+++ b/src/math.ts
@@ -1,3 +1,3 @@
-export function add(a: number, b: number) { return a - b; }
+export function add(a: number, b: number) { return a + b; }
`;

const cleanDiffResult = auditDiff(cleanDiff);
check("Clean surgical diff passes", cleanDiffResult.passed === true);
check("Clean surgical diff has bloatScore 0", cleanDiffResult.bloatScore === 0);

// Diff introducing error suppression
const dirtyDiff = `
diff --git a/pkg/service.go b/pkg/service.go
--- a/pkg/service.go
+++ b/pkg/service.go
@@ -10,3 +10,4 @@ func Run() {
+    _ = err
`;

const dirtyDiffResult = auditDiff(dirtyDiff);
check("Diff introducing _ = err FAILS", dirtyDiffResult.passed === false);
check("Flags error_suppression in diff", dirtyDiffResult.safetyFindings.some((f) => f.type === "error_suppression"));

// Diff introducing heavy dependencies
const depDiff = `
diff --git a/index.ts b/index.ts
--- a/index.ts
+++ b/index.ts
@@ -1,1 +1,2 @@
+import _ from "lodash";
`;
const depDiffResult = auditDiff(depDiff);
check("Diff adding lodash flags Step 3", depDiffResult.bloatFindings.some((f) => f.step === 3));

// --------------------------------------------------------------------------
// Test 7: Report Formatting (`formatAuditReport`)
// --------------------------------------------------------------------------
const reportPass = formatAuditReport(cleanResult, "clean-module");
check("ReportPass contains PASSED", reportPass.includes("PASSED"));
check("ReportPass contains Bloat Score 0 / 100", reportPass.includes("0 / 100"));
check("ReportPass contains Suggestions section", reportPass.includes("Actionable Ponytail Suggestions"));

const reportFail = formatAuditReport(bloatedResult, "bloated-module");
check("ReportFail contains Overengineering & Bloat Findings", reportFail.includes("Overengineering & Bloat Findings"));
check("ReportFail includes Step 1 YAGNI", reportFail.includes("Step 1:"));

const reportSafety = formatAuditReport(goResult, "go-service");
check("ReportSafety includes Safety & Invariant Violations", reportSafety.includes("Safety & Invariant Violations"));

// --------------------------------------------------------------------------
// L1 regression: auditDiff must detect a two-line empty catch added in a diff
// (the closing brace line is "+}"; its diff prefix must be stripped first).
check("L1: auditDiff detects a two-line empty catch block",
  auditDiff("+++ b/x.ts\n@@\n+try { foo(); } catch (e) {\n+}\n+bar();").safetyFindings.some((f) => f.message.includes("empty catch")));
check("L1: auditDiff does NOT flag a non-empty catch",
  !auditDiff("+++ b/x.ts\n+try{f()}catch(e){\n+  log(e);\n+}").safetyFindings.some((f) => f.message.includes("empty catch")));
check("L1: auditDiff does NOT falsely flag single-line non-empty catch followed by outer '}'",
  !auditDiff("+++ b/x.ts\r\n+function g() {\r\n+  try { f(); } catch (e) { log(e); }\r\n+}\r\n").safetyFindings.some((f) => f.message.includes("empty catch")));

// Context (" }") and deleted ("-}") closing braces must not make an added open catch look empty.
check("auditDiff does NOT flag open catch followed by context closing brace",
  !auditDiff("+++ b/x.ts\n@@\n+try { f(); } catch (e) {\n }\n").safetyFindings.some((f) => f.message.includes("empty catch")));
check("auditDiff does NOT flag open catch followed by deleted closing brace",
  !auditDiff("+++ b/x.ts\n@@\n+try { f(); } catch (e) {\n-}\n+log(e);").safetyFindings.some((f) => f.message.includes("empty catch")));

// L2 regression: auditDiff must flag require()-style bloat imports, not just
// `import ... from`.
check("L2: auditDiff flags require('lodash')",
  auditDiff('+++ b/x.js\n+const _ = require("lodash");').bloatFindings.some((f) => f.message.includes("external dependency")));
check("L2: auditDiff still flags import from 'lodash'",
  auditDiff('+++ b/x.ts\n+import _ from "lodash";').bloatFindings.some((f) => f.message.includes("external dependency")));
check("L2: auditDiff does NOT flag an allowed require('fs')",
  !auditDiff('+++ b/x.js\n+const fs = require("fs");').bloatFindings.some((f) => f.message.includes("external dependency")));

// L2 regression: the python empty-except detector must stay linear (no ReDoS)
// and still flag `except: pass`.
check("L2: auditCode still flags an empty except: pass",
  auditCode("try:\n    x()\nexcept:\n    pass\n", "python").safetyFindings.some((f) => f.type === "error_suppression"));
check("L2: auditCode does NOT flag 'exceptional:' (word boundary preserved)",
  !auditCode("exceptional: pass\n", "python").safetyFindings.some((f) => f.type === "error_suppression"));
{
  const t0 = performance.now();
  auditCode("except:\n" + "\n".repeat(100000), "python");
  const elapsed = performance.now() - t0;
  check("L2: pathological 'except:' + 100k newlines audits in < 500ms (no ReDoS)", elapsed < 500, `${elapsed.toFixed(1)}ms`);
}

{
  const unslopCompat = auditDiff("+++ b/x.ts\n+export function wrapOldApiCompat() { return 1; }");
  check("Unslop flags speculative Compat wrapper in diff", unslopCompat.bloatFindings.some((f) => f.message.includes("compatibility wrapper")));
  const pureAddLines = Array.from({ length: 85 }, (_, i) => `+export const x${i} = ${i};`).join("\n");
  const pureAddRes = auditDiff(`+++ b/big.ts\n${pureAddLines}`);
  check("Subtract Before Add flags large +85/-0 diff", pureAddRes.bloatFindings.some((f) => f.ruleName === "Subtract Before Add"));
}

// audit_code path hardening: repo-root containment, regular file, size cap.
{
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ponytail-audit-")));
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "ok.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(tmp, "outside.ts"), "export const b = 2;\n");
  fs.symlinkSync(path.join(tmp, "outside.ts"), path.join(repo, "link.ts"));
  fs.writeFileSync(path.join(repo, "big.ts"), "a".repeat(1024 * 1024 + 1));
  fs.mkdirSync(path.join(repo, "dir"));
  const ctx = { cwd: repo };
  const text = (r: { content: { text: string }[] }) => r.content[0].text;

  const ok = await executePonytailAudit({ action: "audit_code", path: "ok.ts" }, ctx);
  check("audit_code audits an in-repo file", ok.details.passed !== undefined && !ok.details.error);
  const esc = await executePonytailAudit({ action: "audit_code", path: "../outside.ts" }, ctx);
  check("audit_code rejects ../ path escape", esc.details.pathEscape === "../outside.ts", text(esc));
  const abs = await executePonytailAudit({ action: "audit_code", path: path.join(tmp, "outside.ts") }, ctx);
  check("audit_code rejects absolute out-of-repo path", Boolean(abs.details.pathEscape), text(abs));
  const link = await executePonytailAudit({ action: "audit_code", path: "link.ts" }, ctx);
  check("audit_code rejects symlink escaping repo", Boolean(link.details.pathEscape), text(link));
  const big = await executePonytailAudit({ action: "audit_code", path: "big.ts" }, ctx);
  check("audit_code rejects oversize file before reading", Boolean(big.details.tooLarge), text(big));
  const dir = await executePonytailAudit({ action: "audit_code", path: "dir" }, ctx);
  check("audit_code rejects non-regular file (directory)", Boolean(dir.details.notRegularFile), text(dir));
  try {
    execFileSync("mkfifo", [path.join(repo, "pipe.ts")]);
    const fifo = await executePonytailAudit({ action: "audit_code", path: "pipe.ts" }, ctx);
    check("audit_code rejects FIFO without hanging", Boolean(fifo.details.notRegularFile), text(fifo));
  } catch {
    console.log("skip: mkfifo unavailable");
  }
  const missing = await executePonytailAudit({ action: "audit_code", path: "nope.ts" }, ctx);
  check("audit_code reports missing file", Boolean(missing.details.notFound), text(missing));
  const inline = await executePonytailAudit({ action: "audit_code", code: "export const c = 3;\n", path: "../outside.ts" }, ctx);
  check("audit_code inline code path is unchanged", inline.details.passed !== undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// Non-string / CRLF defenses
// --------------------------------------------------------------------------
{
  const noCode = auditCode(undefined as any);
  check("auditCode(undefined) returns a valid AuditResult", noCode.passed === true && Array.isArray(noCode.safetyFindings) && noCode.metrics.linesOfCode === 0);
  const numCode = auditCode(42 as any, "typescript");
  check("auditCode(non-string) does not crash", numCode.bloatFindings.length === 0 && numCode.safetyFindings.length === 0);
  const noDiff = auditDiff(null as any);
  check("auditDiff(null) returns a valid AuditResult", noDiff.passed === true && Array.isArray(noDiff.bloatFindings));
  const crlfGo = auditCode("func f() error {\r\n\t_, err := g()\r\n\t_ = err\r\n\treturn nil\r\n}\r\n", "go");
  check("CRLF Go `_ = err` still flags Law 5", crlfGo.safetyFindings.some((f) => f.type === "error_suppression" && f.location?.line === 3), JSON.stringify(crlfGo.safetyFindings));
  const multiCatch = auditCode("a();\ntry { x(); } catch (e) {}\nb();\ntry { y(); } catch {}\n", "typescript");
  const catchLines = multiCatch.safetyFindings.filter((f) => f.type === "error_suppression").map((f) => f.location?.line);
  check("empty-catch line numbers stay correct with running cursor", JSON.stringify(catchLines) === "[2,4]", JSON.stringify(catchLines));
  const pyMulti = auditCode("x = 1\ntry:\n  f()\nexcept:\n  pass\ny = 2\ntry:\n  g()\nexcept ValueError:\n  pass\n", "python");
  const pyLines = pyMulti.safetyFindings.map((f) => f.location?.line);
  check("python except-pass line numbers stay correct", JSON.stringify(pyLines) === "[4,10]" || JSON.stringify(pyLines) === "[4,9]", JSON.stringify(pyLines));
}

// --------------------------------------------------------------------------
// Cycle 36 regressions: Static Utils non-break, prototype-safe detectLanguage,
// cyclomaticComplexityEstimate, auditDiff lookahead/CRLF line-number parity
// --------------------------------------------------------------------------
{
  // Static Utils must NOT break out of the line loop; lines after it must still be counted & audited.
  const afterUtilsCode = [
    "export class StringUtils {",
    "  public static upper(s: string) { return s.toUpperCase(); }",
    "  public static lower(s: string) { return s.toLowerCase(); }",
    "}",
    'import _ from "lodash";',
    "export class PostBuilder {}",
    "export function run(x: string) {",
    "  execSync(`echo ${x}`);",
    "}",
  ].join("\n");
  const afterUtilsRes = auditCode(afterUtilsCode, "typescript", "utils-after.ts");
  check("Static Utils reports utility class once",
    afterUtilsRes.bloatFindings.filter((f) => f.message.includes("utility class")).length === 1);
  check("Static Utils does NOT skip linesOfCode after class",
    afterUtilsRes.metrics.linesOfCode === 9, `got ${afterUtilsRes.metrics.linesOfCode}`);
  check("Static Utils does NOT skip lodash check after class",
    afterUtilsRes.bloatFindings.some((f) => f.message.includes("lodash")));
  check("Static Utils does NOT skip Builder check after class",
    afterUtilsRes.bloatFindings.some((f) => f.message.includes("Builder")));
  check("Static Utils does NOT skip security check after class",
    afterUtilsRes.safetyFindings.some((f) => f.type === "security_violation"));

  // Prototype-safe detectLanguage for Object.prototype property names and dotless filenames
  const protoLang = auditCode("try { x(); } catch (e) {}", "toString");
  check("detectLanguage('toString') does not crash or throw", protoLang.passed === true);
  const protoCtorFile = auditCode("try { x(); } catch (e) {}", undefined, "constructor");
  check("detectLanguage(undefined, 'constructor') falls back safely to typescript",
    protoCtorFile.safetyFindings.some((f) => f.type === "error_suppression"));
  const protoExtFile = auditCode("try { x(); } catch (e) {}", undefined, "foo.toString");
  check("detectLanguage(undefined, 'foo.toString') falls back safely to typescript",
    protoExtFile.safetyFindings.some((f) => f.type === "error_suppression"));
  const dotlessGo = auditCode("func f() {\n\t_ = err\n}\n", undefined, "go");
  check("dotless filename 'go' preserves Go detection parity",
    dotlessGo.safetyFindings.some((f) => f.type === "error_suppression" && f.message.includes("_ = err")));

  // metrics.cyclomaticComplexityEstimate
  check("empty code has cyclomaticComplexityEstimate === 0",
    auditCode("", "typescript").metrics.cyclomaticComplexityEstimate === 0);
  check("comment-only code has cyclomaticComplexityEstimate === 0",
    auditCode("// if (a && b)\n# elif c\n   \n", "typescript").metrics.cyclomaticComplexityEstimate === 0);
  check("straight-line code has cyclomaticComplexityEstimate === 1",
    auditCode("export const x = 1;\n", "typescript").metrics.cyclomaticComplexityEstimate === 1);
  const branchCode = [
    "// if (ignored && ignored || ignored ?? ignored)",
    "export function evalBranches(a: number, b?: number) {",
    "  if (a > 0 && b !== undefined) {",
    "    for (let i = 0; i < a; i++) {",
    "      while (i < 1 || b ?? 0) { break; }",
    "    }",
    "  }",
    "  try { return 1; } catch (e) { return 0; }",
    "}",
  ].join("\n");
  // Tokens on non-comment lines: if(1) + &&(1) + for(1) + while(1) + ||(1) + ??(1) + catch(1) = 7 branches => 1 + 7 = 8
  const branchRes = auditCode(branchCode, "typescript");
  check("cyclomaticComplexityEstimate counts branches on non-comment lines only",
    branchRes.metrics.cyclomaticComplexityEstimate === 8,
    `got ${branchRes.metrics.cyclomaticComplexityEstimate}`);

  // auditDiff lookahead & CRLF line-number parity
  const eofTwoLineCatch = auditDiff("+++ b/x.ts\n+try { f(); } catch (e) {\n+}");
  check("auditDiff detects two-line empty catch at EOF without trailing newline",
    eofTwoLineCatch.safetyFindings.some((f) => f.type === "error_suppression" && f.location?.line === 2),
    JSON.stringify(eofTwoLineCatch.safetyFindings));
  const eofOpenCatch = auditDiff("+++ b/x.ts\n+try { f(); } catch (e) {");
  check("auditDiff does NOT flag open catch at EOF with no closing line",
    !eofOpenCatch.safetyFindings.some((f) => f.message.includes("empty catch")));
  const crlfDiffCatch = auditDiff("+++ b/x.ts\r\n@@\r\n+try { a(); } catch (e) {\r\n+}\r\n");
  check("auditDiff preserves 1-based lineNum on CRLF two-line catch",
    crlfDiffCatch.safetyFindings.some((f) => f.message.includes("empty catch") && f.location?.line === 3),
    JSON.stringify(crlfDiffCatch.safetyFindings));
  const crlfDiffGo = auditDiff("+++ b/x.go\r\n@@\r\n+\t_ = err\r\n");
  check("auditDiff preserves 1-based lineNum on CRLF Go _ = err",
    crlfDiffGo.safetyFindings.some((f) => f.type === "error_suppression" && f.location?.line === 3),
    JSON.stringify(crlfDiffGo.safetyFindings));
  const multiFileDiff = Array.from({ length: 9 }, (_, i) => `diff --git a/f${i}.ts b/f${i}.ts\n+const x${i} = ${i};`).join("\n");
  const multiFileRes = auditDiff(multiFileDiff);
  check("auditDiff counts unique modifiedFiles via Set (> 8 triggers scope creep)",
    multiFileRes.bloatFindings.some((f) => f.message.includes("9 files")));
}

// Summary
// --------------------------------------------------------------------------
console.log(`\nponytail-guard-core: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
