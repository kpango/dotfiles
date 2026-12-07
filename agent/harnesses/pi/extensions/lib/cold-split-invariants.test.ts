/**
 * Regression invariants for Cycle 1, Cycle 11, Cycle 20, Cycle 40, and Cycle 50 cold-start lazy-splitting across Pi hubs.
 *
 * Verifies:
 * 1. Zero top-level static `node:child_process` imports across all 19 Pi entrypoints.
 * 2. Zero top-level static `node:crypto` imports in guard-hub.ts and evolution-hub.ts.
 * 3. model-roles.ts factory does not trigger refreshOllamaHealthInBackground() synchronously
 *    outside `session_start` and `route()`.
 * 4. Coupling/KV-cache invariants on guard-hub.ts and swarm-hub.ts.
 * 5. Phase-2, Wave-2, and Cycle-50 cold-split AST invariants via `Bun.Transpiler.scanImports`:
 *    zero direct or transitive static ESM `import-statement` edges to lazy runtime modules
 *    (`-runtime`, `-commands`, `-exec`, `-runner`, `sol-pi-core`, `ttsr-core`),
 *    zero top-level static runtime/require calls (while allowing top-level `createRequire`),
 *    ratcheted entrypoint byte / closure byte / visited-file / `child_process` / `crypto` ceilings,
 *    and fast-path guard-before-`loadRuntime()`/`loadCore()` checks for
 *    `vald-guard.ts`, `auto-memory.ts`, `subagents.ts`, `rtk-optimizer.ts`, `security-gate.ts`, and `ttsr-guard.ts`.
 */

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import registerModelRoles, { setOllamaHealthSnapshotForTest } from "../model-roles";
import registerValdGuard from "../vald-guard";

let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
    fail++;
  }
}

const transpiler = new Bun.Transpiler({ loader: "ts" });

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function stripLeadingShebang(src: string): string {
  return src.startsWith("#!") ? src.replace(/^#![^\n]*\r?\n?/, "") : src;
}

function scanModuleImports(src: string) {
  return transpiler.scanImports(stripLeadingShebang(src));
}

function hasStaticEsmImport(src: string, specifier: string): boolean {
  return scanModuleImports(src).some((imp) => imp.kind === "import-statement" && imp.path === specifier);
}

const RUNTIME_MODULE_TARGET_RE =
  /(?:^|[\\/])lib[\\/](?:[^\\/]+-(?:runtime|commands|exec|runner)|sol-pi-core|ttsr-core)(?:\.[cm]?[jt]sx?)?$/;

function isRuntimeModuleTarget(specifier: string, resolvedPath: string | null): boolean {
  if (RUNTIME_MODULE_TARGET_RE.test(specifier)) return true;
  if (resolvedPath !== null && RUNTIME_MODULE_TARGET_RE.test(resolvedPath)) return true;
  return false;
}

/**
 * Detects top-level `require(...)` / `lazyRequire(...)` / aliased `createRequire(...)` calls
 * and top-level eager dynamic `import(...)` calls (excluding `typeof import(...)` types and
 * top-level `createRequire(import.meta.url)` declarations).
 */
function findTopLevelRequireCalls(src: string): string[] {
  const clean = stripLeadingShebang(src);
  const aliases = new Set<string>(["require", "lazyRequire"]);
  for (const m of stripComments(clean).matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*createRequire\s*\(/g)) {
    aliases.add(m[1]);
  }

  const hits: string[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let arrowExprParenDepth: number | null = null;
  let prevToken = "";
  let prevChar = "";
  const n = clean.length;
  let i = 0;

  const isIdentStart = (ch: string) => /[A-Za-z_$]/.test(ch);
  const isIdentChar = (ch: string) => /[\w$]/.test(ch);

  while (i < n) {
    const ch = clean[i];
    const next = i + 1 < n ? clean[i + 1] : "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && clean[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(clean[i] === "*" && clean[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    // String or template literal
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < n) {
        if (clean[i] === "\\") {
          i += 2;
          continue;
        }
        if (clean[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      prevToken = "<str>";
      prevChar = quote;
      continue;
    }
    // Arrow `=>`
    if (ch === "=" && next === ">") {
      i += 2;
      let j = i;
      while (j < n && (clean[j] === " " || clean[j] === "\t" || clean[j] === "\r" || clean[j] === "\n")) j++;
      if (braceDepth === 0 && arrowExprParenDepth === null && clean[j] !== "{") {
        arrowExprParenDepth = parenDepth;
      }
      prevToken = "=>";
      prevChar = ">";
      continue;
    }

    if (ch === "{") {
      braceDepth++;
      prevToken = "{";
      prevChar = "{";
      i++;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      prevToken = "}";
      prevChar = "}";
      i++;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      prevToken = "(";
      prevChar = "(";
      i++;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      if (arrowExprParenDepth !== null && braceDepth === 0 && parenDepth < arrowExprParenDepth) {
        arrowExprParenDepth = null;
      }
      prevToken = ")";
      prevChar = ")";
      i++;
      continue;
    }
    if (ch === ";") {
      if (arrowExprParenDepth !== null && braceDepth === 0 && parenDepth <= arrowExprParenDepth) {
        arrowExprParenDepth = null;
      }
      prevToken = ";";
      prevChar = ";";
      i++;
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isIdentChar(clean[i])) i++;
      const ident = clean.slice(start, i);
      let j = i;
      while (j < n && (clean[j] === " " || clean[j] === "\t" || clean[j] === "\r" || clean[j] === "\n")) j++;
      const isCall = clean[j] === "(";
      if (isCall && braceDepth === 0 && arrowExprParenDepth === null && prevChar !== ".") {
        if (aliases.has(ident)) {
          hits.push(`${ident}(...)`);
        } else if (ident === "import" && prevToken !== "typeof") {
          hits.push("import(...)");
        }
      }
      prevToken = ident;
      prevChar = ident[ident.length - 1] ?? "";
      continue;
    }

    prevToken = ch;
    prevChar = ch;
    i++;
  }

  return hits;
}

function resolveLocalImport(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const dir = path.dirname(fromFile);
  const rawBase = path.resolve(dir, specifier);
  const strippedExt = rawBase.replace(/\.[cm]?[jt]sx?$/, "");
  const candidates = [
    rawBase,
    `${rawBase}.ts`,
    `${rawBase}.tsx`,
    `${rawBase}.mts`,
    `${rawBase}.js`,
    `${strippedExt}.ts`,
    `${strippedExt}.tsx`,
    path.join(rawBase, "index.ts"),
    path.join(rawBase, "index.tsx"),
    path.join(rawBase, "index.js"),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return fs.realpathSync(cand);
    }
  }
  return null;
}

interface StaticClosureReport {
  visitedFiles: number;
  staticImportEdges: number;
  totalBytes: number;
  runtimeStaticHits: string[];
  childProcessImports: number;
  cryptoImports: number;
}

function inspectStaticEsmClosure(entryPath: string): StaticClosureReport {
  const realEntry = fs.realpathSync(entryPath);
  const visited = new Set<string>();
  const queue: string[] = [realEntry];
  let totalBytes = 0;
  let staticImportEdges = 0;
  let childProcessImports = 0;
  let cryptoImports = 0;
  const runtimeStaticHits: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);

    const src = fs.readFileSync(current, "utf-8");
    totalBytes += Buffer.byteLength(src, "utf-8");

    for (const imp of scanModuleImports(src)) {
      if (imp.kind !== "import-statement") continue;
      staticImportEdges++;
      if (imp.path === "node:child_process" || imp.path === "child_process") childProcessImports++;
      if (imp.path === "node:crypto" || imp.path === "crypto") cryptoImports++;
      const resolved = resolveLocalImport(current, imp.path);
      if (isRuntimeModuleTarget(imp.path, resolved)) {
        runtimeStaticHits.push(`${path.basename(current)} -> ${imp.path}`);
      }
      if (resolved && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  return {
    visitedFiles: visited.size,
    staticImportEdges,
    totalBytes,
    runtimeStaticHits,
    childProcessImports,
    cryptoImports,
  };
}

const extDir = path.resolve(import.meta.dir, "..");

const LAZY_SPLIT_HUBS = [
  "tooling-hub.ts",
  "subagents.ts",
  "quality-hub.ts",
  "sol-pi.ts",
  "context-hub.ts",
  "model-hub.ts",
  "model-roles.ts",
  "guard-hub.ts",
  "swarm-hub.ts",
  "evolution-hub.ts",
  "session-hub.ts",
] as const;

// Phase-2 cold-split invariants (Cycle 11 / ratcheted Cycle 50): lsp-client.ts, dap-client.ts, vald-guard.ts, security-gate.ts
const PHASE2_ENTRYPOINTS = [
  { name: "lsp-client.ts", filePath: path.join(extDir, "lsp-client.ts"), maxBytes: 8000, maxClosureBytes: 8500, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
  { name: "dap-client.ts", filePath: path.join(extDir, "dap-client.ts"), maxBytes: 5500, maxClosureBytes: 6000, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
  { name: "vald-guard.ts", filePath: path.join(extDir, "vald-guard.ts"), maxBytes: 4500, maxClosureBytes: 5000, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
  { name: "security-gate.ts", filePath: path.resolve(extDir, "../../../hooks/pi/security-gate.ts"), maxBytes: 6800, maxClosureBytes: 7500, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
] as const;

// Wave-2 entrypoint size ceilings & zero-eager-runtime invariants across all remaining Pi entrypoints (Cycle 20 / ratcheted Cycle 50)
const WAVE2_ENTRYPOINTS = [
  { name: "auto-memory.ts", filePath: path.resolve(extDir, "../../../hooks/pi/auto-memory.ts"), maxBytes: 4800, maxClosureBytes: 5200, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
  { name: "rtk-optimizer.ts", filePath: path.resolve(extDir, "../../../hooks/pi/rtk-optimizer.ts"), maxBytes: 4500, maxClosureBytes: 5000, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
  { name: "guard-hub.ts", filePath: path.join(extDir, "guard-hub.ts"), maxBytes: 14500, maxClosureBytes: 122000, maxVisitedFiles: 5, maxChildProcess: 1, maxCrypto: 0 },
  { name: "context-hub.ts", filePath: path.join(extDir, "context-hub.ts"), maxBytes: 14500, maxClosureBytes: 142000, maxVisitedFiles: 5, maxChildProcess: 1, maxCrypto: 2 },
  { name: "tooling-hub.ts", filePath: path.join(extDir, "tooling-hub.ts"), maxBytes: 12500, maxClosureBytes: 13500, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
  { name: "swarm-hub.ts", filePath: path.join(extDir, "swarm-hub.ts"), maxBytes: 12500, maxClosureBytes: 176000, maxVisitedFiles: 6, maxChildProcess: 2, maxCrypto: 3 },
  { name: "evolution-hub.ts", filePath: path.join(extDir, "evolution-hub.ts"), maxBytes: 12500, maxClosureBytes: 74000, maxVisitedFiles: 2, maxChildProcess: 0, maxCrypto: 0 },
  { name: "subagents.ts", filePath: path.join(extDir, "subagents.ts"), maxBytes: 11500, maxClosureBytes: 12500, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
  { name: "session-hub.ts", filePath: path.join(extDir, "session-hub.ts"), maxBytes: 10000, maxClosureBytes: 10900, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
  { name: "sol-pi.ts", filePath: path.join(extDir, "sol-pi.ts"), maxBytes: 9800, maxClosureBytes: 11000, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
  { name: "model-hub.ts", filePath: path.join(extDir, "model-hub.ts"), maxBytes: 9800, maxClosureBytes: 10500, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
  { name: "model-roles.ts", filePath: path.join(extDir, "model-roles.ts"), maxBytes: 8200, maxClosureBytes: 105000, maxVisitedFiles: 3, maxChildProcess: 0, maxCrypto: 0 },
  { name: "quality-hub.ts", filePath: path.join(extDir, "quality-hub.ts"), maxBytes: 8000, maxClosureBytes: 8500, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
  { name: "hashline-edit.ts", filePath: path.join(extDir, "hashline-edit.ts"), maxBytes: 6600, maxClosureBytes: 7000, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
  { name: "ttsr-guard.ts", filePath: path.join(extDir, "ttsr-guard.ts"), maxBytes: 6500, maxClosureBytes: 7200, maxVisitedFiles: 1, maxChildProcess: 0, maxCrypto: 0 },
] as const;

// Fail-closed selector & AST import-scanner self-assertions
check(
  "cold-split entrypoint selector lists are non-empty with expected counts",
  LAZY_SPLIT_HUBS.length === 11 && PHASE2_ENTRYPOINTS.length === 4 && WAVE2_ENTRYPOINTS.length === 15,
  `hubs=${LAZY_SPLIT_HUBS.length}, phase2=${PHASE2_ENTRYPOINTS.length}, wave2=${WAVE2_ENTRYPOINTS.length}`,
);

{
  const typeOnly = scanModuleImports('#!/usr/bin/env bun\nimport type { Foo } from "./lib/foo-runtime";\n');
  const lazyReq = scanModuleImports('function load() { return require("./lib/foo-runtime"); }');
  const staticImp = scanModuleImports('import { bar } from "./lib/foo-runtime";');
  check(
    "Bun.Transpiler.scanImports distinguishes import-statement from type-only and lazy require-call",
    typeOnly.length === 0 &&
      lazyReq.length === 1 &&
      lazyReq[0].kind === "require-call" &&
      staticImp.length === 1 &&
      staticImp[0].kind === "import-statement" &&
      isRuntimeModuleTarget(staticImp[0].path, null),
  );
  check(
    "isRuntimeModuleTarget catches -runtime/-commands/-exec/-runner/sol-pi-core/ttsr-core without false positives",
    isRuntimeModuleTarget("./lib/foo-runtime", null) &&
      isRuntimeModuleTarget("./lib/context-hub-commands", null) &&
      isRuntimeModuleTarget("./lib/tooling-hub-exec.ts", null) &&
      isRuntimeModuleTarget("./lib/subagents-runner", null) &&
      isRuntimeModuleTarget("./lib/sol-pi-core", null) &&
      isRuntimeModuleTarget("./lib/ttsr-core", null) &&
      !isRuntimeModuleTarget("./lib/sol-pi-pricing-core", null) &&
      !isRuntimeModuleTarget("./lib/lcm-core", null),
  );
  const allowedCreateReq = findTopLevelRequireCalls(
    'const lazyRequire = createRequire(import.meta.url);\nconst req = createRequire(import.meta.url);\ntype T = typeof import("./lib/foo-runtime");\nconst R = () => (cached ??= req("./lib/foo-runtime"));\nfunction load() { return lazyRequire("./lib/foo-runtime"); }\n',
  );
  const badTopRequire = findTopLevelRequireCalls('const x = require("./lib/foo-runtime");');
  const badTopLazy = findTopLevelRequireCalls('const lazyRequire = createRequire(import.meta.url); const x = lazyRequire("./lib/foo-runtime");');
  const badTopAlias = findTopLevelRequireCalls('const req = createRequire(import.meta.url); const x = req("./lib/foo-runtime");');
  const badTopDynImp = findTopLevelRequireCalls('const p = import("./lib/foo-runtime");');
  check(
    "findTopLevelRequireCalls allows createRequire/function-scoped lazy loaders and catches top-level calls",
    allowedCreateReq.length === 0 &&
      badTopRequire.length === 1 &&
      badTopLazy.length === 1 &&
      badTopAlias.length === 1 &&
      badTopDynImp.length === 1,
    `allowed=${allowedCreateReq.length}, req=${badTopRequire.length}, lazy=${badTopLazy.length}, alias=${badTopAlias.length}, dyn=${badTopDynImp.length}`,
  );
}

for (const file of LAZY_SPLIT_HUBS) {
  const fullPath = path.join(extDir, file);
  const exists = fs.existsSync(fullPath);
  check(`${file} exists`, exists);
  if (!exists) continue;
  const src = fs.readFileSync(fullPath, "utf-8");
  check(
    `${file} has zero top-level static import from "node:child_process"`,
    !hasStaticEsmImport(src, "node:child_process"),
  );
}

for (const file of ["guard-hub.ts", "evolution-hub.ts"]) {
  const src = fs.readFileSync(path.join(extDir, file), "utf-8");
  check(`${file} has zero top-level static import from "node:crypto"`, !hasStaticEsmImport(src, "node:crypto"));
}

// Guard & coupling invariants on Lane C entrypoints
{
  const guardSrc = fs.readFileSync(path.join(extDir, "guard-hub.ts"), "utf-8");
  const swarmSrc = fs.readFileSync(path.join(extDir, "swarm-hub.ts"), "utf-8");
  check("guard-hub.ts has zero setActiveTools calls", !/\bsetActiveTools\b/.test(stripComments(guardSrc)));
  check(
    "guard-hub.ts has zero static ./subagents or @earendil-works/pi-ai imports",
    !hasStaticEsmImport(guardSrc, "./subagents") &&
      !hasStaticEsmImport(guardSrc, "@earendil-works/pi-ai") &&
      !hasStaticEsmImport(guardSrc, "@earendil-works/pi-agent-core"),
  );
  check("swarm-hub.ts has zero static ./guard-hub import", !hasStaticEsmImport(swarmSrc, "./guard-hub"));
}

// model-roles.ts: refreshOllamaHealthInBackground must not run synchronously during factory registration
{
  const modelRolesSrc = stripComments(fs.readFileSync(path.join(extDir, "model-roles.ts"), "utf-8"));
  const factoryStart = modelRolesSrc.indexOf("export default function");
  const beforeVirtualLoop = factoryStart >= 0 ? modelRolesSrc.slice(factoryStart, modelRolesSrc.indexOf("for (const role")) : "";
  // Strip `pi.on?.("session_start", ...);` and `pi.on?.("after_provider_response", ...);` blocks
  const withoutLifecycleHooks = beforeVirtualLoop
    .replace(/pi\.on\?\.\(\s*["']session_start["'][\s\S]*?\n\s*\}\);/g, "")
    .replace(/pi\.on\?\.\(\s*["']after_provider_response["'][\s\S]*?\n\s*\}\);/g, "");
  check(
    "model-roles.ts factory contains no synchronous refreshOllamaHealthInBackground() outside session_start/route",
    !/\brefreshOllamaHealthInBackground\s*\(/.test(withoutLifecycleHooks),
  );

  setOllamaHealthSnapshotForTest(null);
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    return { ok: false, json: async () => ({}) } as any;
  }) as any;
  try {
    const virtualModels: any[] = [];
    const mockPi: any = {
      on: () => {},
      registerVirtualModel: (def: any) => {
        virtualModels.push(def);
      },
    };
    registerModelRoles(mockPi);
    check(
      "model-roles.ts factory performs zero synchronous Ollama health fetches at registration time",
      virtualModels.length > 0 && fetchCalls === 0,
      `virtualModels=${virtualModels.length}, fetchCalls=${fetchCalls}`,
    );
  } finally {
    globalThis.fetch = origFetch;
    setOllamaHealthSnapshotForTest(null);
  }
}

let totalScannedEdges = 0;

for (const entry of PHASE2_ENTRYPOINTS) {
  const exists = fs.existsSync(entry.filePath);
  check(`${entry.name} exists`, exists);
  if (!exists) continue;
  const src = fs.readFileSync(entry.filePath, "utf-8");
  const bytes = Buffer.byteLength(src, "utf-8");
  const closure = inspectStaticEsmClosure(entry.filePath);
  const topLevelReqs = findTopLevelRequireCalls(src);
  totalScannedEdges += closure.staticImportEdges;
  check(
    `${entry.name} has zero top-level static import from "node:child_process"`,
    !hasStaticEsmImport(src, "node:child_process") && !hasStaticEsmImport(src, "child_process"),
  );
  check(
    `${entry.name} has zero top-level static runtime/require calls`,
    topLevelReqs.length === 0,
    topLevelReqs.join(", "),
  );
  check(
    `${entry.name} has zero direct or transitive static lazy-runtime import`,
    closure.runtimeStaticHits.length === 0,
    closure.runtimeStaticHits.join(", "),
  );
  check(
    `${entry.name} entrypoint size <= ${entry.maxBytes} bytes`,
    bytes <= entry.maxBytes,
    `bytes=${bytes}`,
  );
  check(
    `${entry.name} transitive static-ESM closure <= ${entry.maxClosureBytes} bytes and files <= ${entry.maxVisitedFiles}`,
    closure.visitedFiles >= 1 &&
      closure.visitedFiles <= entry.maxVisitedFiles &&
      closure.totalBytes > 0 &&
      closure.totalBytes <= entry.maxClosureBytes,
    `files=${closure.visitedFiles}/${entry.maxVisitedFiles}, bytes=${closure.totalBytes}/${entry.maxClosureBytes}`,
  );
  check(
    `${entry.name} transitive static child_process <= ${entry.maxChildProcess} and crypto <= ${entry.maxCrypto}`,
    closure.childProcessImports <= entry.maxChildProcess && closure.cryptoImports <= entry.maxCrypto,
    `cp=${closure.childProcessImports}/${entry.maxChildProcess}, crypto=${closure.cryptoImports}/${entry.maxCrypto}`,
  );
}

for (const entry of WAVE2_ENTRYPOINTS) {
  const exists = fs.existsSync(entry.filePath);
  check(`wave2 ${entry.name} exists`, exists);
  if (!exists) continue;
  const src = fs.readFileSync(entry.filePath, "utf-8");
  const bytes = Buffer.byteLength(src, "utf-8");
  const closure = inspectStaticEsmClosure(entry.filePath);
  const topLevelReqs = findTopLevelRequireCalls(src);
  totalScannedEdges += closure.staticImportEdges;
  check(
    `wave2 ${entry.name} has zero top-level static import from "node:child_process"`,
    !hasStaticEsmImport(src, "node:child_process") && !hasStaticEsmImport(src, "child_process"),
  );
  check(
    `wave2 ${entry.name} has zero top-level static runtime/require calls`,
    topLevelReqs.length === 0,
    topLevelReqs.join(", "),
  );
  check(
    `wave2 ${entry.name} has zero direct or transitive static lazy-runtime import`,
    closure.runtimeStaticHits.length === 0,
    closure.runtimeStaticHits.join(", "),
  );
  check(
    `wave2 ${entry.name} entrypoint size <= ${entry.maxBytes} bytes`,
    bytes <= entry.maxBytes,
    `bytes=${bytes}`,
  );
  check(
    `wave2 ${entry.name} transitive static-ESM closure <= ${entry.maxClosureBytes} bytes and files <= ${entry.maxVisitedFiles}`,
    closure.visitedFiles >= 1 &&
      closure.visitedFiles <= entry.maxVisitedFiles &&
      closure.totalBytes > 0 &&
      closure.totalBytes <= entry.maxClosureBytes,
    `files=${closure.visitedFiles}/${entry.maxVisitedFiles}, bytes=${closure.totalBytes}/${entry.maxClosureBytes}`,
  );
  check(
    `wave2 ${entry.name} transitive static child_process <= ${entry.maxChildProcess} and crypto <= ${entry.maxCrypto}`,
    closure.childProcessImports <= entry.maxChildProcess && closure.cryptoImports <= entry.maxCrypto,
    `cp=${closure.childProcessImports}/${entry.maxChildProcess}, crypto=${closure.cryptoImports}/${entry.maxCrypto}`,
  );
}

check(
  "AST static-ESM closure scan observed non-empty import edges across entrypoints",
  totalScannedEdges >= 20,
  `edges=${totalScannedEdges}`,
);

// vald-guard.ts non-Vald tool_call fast-path invariant
{
  const vgSrc = stripComments(fs.readFileSync(path.join(extDir, "vald-guard.ts"), "utf-8"));
  const toolCallIdx = vgSrc.indexOf('pi.on("tool_call"');
  const tail = toolCallIdx >= 0 ? vgSrc.slice(toolCallIdx) : "";
  const valdCheckIdx = tail.indexOf("isValdRepo(");
  const writeCheckIdx = tail.indexOf("WRITE_TOOLS.has(");
  const loadRuntimeIdx = tail.indexOf("loadRuntime(");
  check(
    "vald-guard.ts tool_call checks isValdRepo and WRITE_TOOLS before loadRuntime()",
    toolCallIdx >= 0 &&
      valdCheckIdx > 0 &&
      writeCheckIdx > valdCheckIdx &&
      loadRuntimeIdx > writeCheckIdx,
    `vald=${valdCheckIdx}, write=${writeCheckIdx}, load=${loadRuntimeIdx}`,
  );

  let toolCallHandler: ((event: any, ctx: any) => Promise<any>) | undefined;
  let notifyCount = 0;
  registerValdGuard({
    on: (ev: string, fn: any) => {
      if (ev === "tool_call") toolCallHandler = fn;
    },
  } as any);
  check("vald-guard.ts registers tool_call handler", typeof toolCallHandler === "function");

  if (toolCallHandler) {
    const ctxNonVald = { cwd: "/tmp/other-project", ui: { notify: () => { notifyCount++; } } };
    const ctxVald = { cwd: "/tmp/vdaas/vald", ui: { notify: () => { notifyCount++; } } };
    let err: unknown = null;
    try {
      const r1 = await toolCallHandler({ toolName: "write", input: { path: "api.pb.go", content: "panic(1)" } }, ctxNonVald);
      const r2 = await toolCallHandler({ toolName: "bash", input: { command: "go build ./..." } }, ctxNonVald);
      const r3 = await toolCallHandler({ toolName: "read", input: { path: "pkg/a.go" } }, ctxVald);
      check(
        "vald-guard.ts non-Vald tool_call fast-path performs O(1) no-op without throwing or notifying",
        r1 === undefined && r2 === undefined && r3 === undefined && notifyCount === 0,
        `notifyCount=${notifyCount}`,
      );
    } catch (e) {
      err = e;
      check("vald-guard.ts non-Vald tool_call fast-path performs O(1) no-op without throwing or notifying", false, String(err));
    }
  }
}

// auto-memory.ts cold-split fast-path invariant (zero lazy runtime load at registration or PI_SUBAGENT=1)
{
  const amPath = path.resolve(extDir, "../../../hooks/pi/auto-memory.ts");
  const amRuntimePath = path.resolve(extDir, "../../../hooks/pi/lib/auto-memory-runtime.ts");
  const amSrc = stripComments(fs.readFileSync(amPath, "utf-8"));
  const beforeIdx = amSrc.indexOf('pi.on("before_agent_start"');
  const tail = beforeIdx >= 0 ? amSrc.slice(beforeIdx) : "";
  const subagentIdx = tail.indexOf("PI_SUBAGENT");
  const injectedIdx = tail.indexOf("injectedForSession");
  const loadIdx = tail.indexOf("loadRuntime(");
  check(
    "auto-memory.ts before_agent_start checks PI_SUBAGENT and injectedForSession before loadRuntime()",
    beforeIdx >= 0 && subagentIdx > 0 && injectedIdx > subagentIdx && loadIdx > injectedIdx,
    `subagent=${subagentIdx}, injected=${injectedIdx}, load=${loadIdx}`,
  );

  const req = createRequire(import.meta.url);
  const resolvedRuntime = req.resolve(amRuntimePath);
  const { default: registerAutoMemory } = await import(amPath);
  const loadedAfterImport = Boolean(req.cache[resolvedRuntime]);
  let beforeAgentHandler: ((event: any, ctx: any) => Promise<any>) | undefined;
  registerAutoMemory({
    on: (ev: string, fn: any) => {
      if (ev === "before_agent_start") beforeAgentHandler = fn;
    },
    registerCommand: () => {},
  } as any);
  const loadedAfterRegister = Boolean(req.cache[resolvedRuntime]);

  const origSub = process.env.PI_SUBAGENT;
  process.env.PI_SUBAGENT = "1";
  let subOut: unknown = "sentinel";
  try {
    if (beforeAgentHandler) {
      subOut = await beforeAgentHandler({}, { cwd: "/tmp" });
    }
  } finally {
    if (origSub === undefined) delete process.env.PI_SUBAGENT;
    else process.env.PI_SUBAGENT = origSub;
  }
  const loadedAfterSubagent = Boolean(req.cache[resolvedRuntime]);
  check(
    "auto-memory.ts performs zero runtime loads on import, registration, or PI_SUBAGENT=1 before_agent_start",
    !loadedAfterImport && !loadedAfterRegister && !loadedAfterSubagent && subOut === undefined,
    `import=${loadedAfterImport}, register=${loadedAfterRegister}, subagent=${loadedAfterSubagent}`,
  );
}

// subagents.ts cold-split invariant (zero static value import/re-export or eager load of agent-discovery-core)
{
  const subagentsPath = path.join(extDir, "subagents.ts");
  const discoveryCorePath = path.join(extDir, "lib", "agent-discovery-core.ts");
  const runnerPath = path.join(extDir, "lib", "subagents-runner.ts");
  const subagentsSrc = fs.readFileSync(subagentsPath, "utf-8");
  check(
    "subagents.ts has zero static value import/re-export from ./lib/agent-discovery-core",
    !hasStaticEsmImport(subagentsSrc, "./lib/agent-discovery-core"),
  );
  check(
    "subagents.ts has zero static value import/re-export from ./lib/model-roles-core",
    !hasStaticEsmImport(subagentsSrc, "./lib/model-roles-core"),
  );

  await import("./test-preload");
  const req = createRequire(import.meta.url);
  const resolvedDiscovery = req.resolve(discoveryCorePath);
  const resolvedRunner = req.resolve(runnerPath);
  const loadedDiscoveryBefore = Boolean(req.cache[resolvedDiscovery]);
  const { default: registerSubagents } = await import(subagentsPath);
  const loadedDiscoveryAfterImport = Boolean(req.cache[resolvedDiscovery]);
  const loadedRunnerAfterImport = Boolean(req.cache[resolvedRunner]);

  const tools: string[] = [];
  const cmds: string[] = [];
  registerSubagents({
    registerTool: (t: any) => tools.push(t.name),
    registerCommand: (n: string) => cmds.push(n),
  } as any);
  const loadedDiscoveryAfterRegister = Boolean(req.cache[resolvedDiscovery]);
  const loadedRunnerAfterRegister = Boolean(req.cache[resolvedRunner]);
  check(
    "subagents.ts performs zero eager loads of agent-discovery-core or subagents-runner on import/registration",
    !loadedDiscoveryBefore &&
      !loadedDiscoveryAfterImport &&
      !loadedDiscoveryAfterRegister &&
      !loadedRunnerAfterImport &&
      !loadedRunnerAfterRegister &&
      tools.includes("subagent") &&
      cmds.length === 3,
    `before=${loadedDiscoveryBefore}, importDisc=${loadedDiscoveryAfterImport}, regDisc=${loadedDiscoveryAfterRegister}, importRun=${loadedRunnerAfterImport}, regRun=${loadedRunnerAfterRegister}`,
  );
}

// Static fast-path guard-before-loadRuntime()/loadCore() invariants for rtk-optimizer.ts, security-gate.ts, ttsr-guard.ts
{
  const rtkSrc = stripComments(fs.readFileSync(path.resolve(extDir, "../../../hooks/pi/rtk-optimizer.ts"), "utf-8"));
  const rtkResultIdx = rtkSrc.indexOf('pi.on("tool_result"');
  const rtkCallIdx = rtkSrc.indexOf('pi.on("tool_call"');
  const rtkResultBody = rtkResultIdx >= 0 && rtkCallIdx > rtkResultIdx ? rtkSrc.slice(rtkResultIdx, rtkCallIdx) : "";
  const rtkCallBody = rtkCallIdx >= 0 ? rtkSrc.slice(rtkCallIdx) : "";

  const rtkResBash = rtkResultBody.indexOf('ev.toolName !== "bash"');
  const rtkResErr = rtkResultBody.indexOf("ev.isError");
  const rtkResMatch = rtkResultBody.indexOf("/\\brtk\\b/");
  const rtkResLoad = rtkResultBody.indexOf("loadRuntime(");
  check(
    "rtk-optimizer.ts tool_result guards bash, error/exitCode, and rtk token before loadRuntime()",
    rtkResBash > 0 && rtkResErr > rtkResBash && rtkResMatch > rtkResErr && rtkResLoad > rtkResMatch,
    `bash=${rtkResBash}, err=${rtkResErr}, rtk=${rtkResMatch}, load=${rtkResLoad}`,
  );

  const rtkCallDisabled = rtkCallBody.indexOf("RTK_DISABLED");
  const rtkCallBash = rtkCallBody.indexOf('ev.toolName !== "bash"');
  const rtkCallWl = rtkCallBody.indexOf("isWhitelistedForRtk(");
  const rtkCallHist = rtkCallBody.indexOf("!hasRtkHistory && !wl");
  const rtkCallLoad = rtkCallBody.indexOf("loadRuntime(");
  check(
    "rtk-optimizer.ts tool_call guards RTK_DISABLED, bash, whitelist, and history before loadRuntime()",
    rtkCallDisabled > 0 &&
      rtkCallBash > rtkCallDisabled &&
      rtkCallWl > rtkCallBash &&
      rtkCallHist > rtkCallWl &&
      rtkCallLoad > rtkCallHist,
    `disabled=${rtkCallDisabled}, bash=${rtkCallBash}, wl=${rtkCallWl}, hist=${rtkCallHist}, load=${rtkCallLoad}`,
  );
}

{
  const sgSrc = stripComments(fs.readFileSync(path.resolve(extDir, "../../../hooks/pi/security-gate.ts"), "utf-8"));
  const sgStartIdx = sgSrc.indexOf('pi.on("session_start"');
  const sgResultIdx = sgSrc.indexOf('pi.on("tool_result"');
  const sgCallIdx = sgSrc.indexOf('pi.on("tool_call"');
  const sgStartBody = sgStartIdx >= 0 && sgResultIdx > sgStartIdx ? sgSrc.slice(sgStartIdx, sgResultIdx) : "";
  const sgResultBody = sgResultIdx >= 0 && sgCallIdx > sgResultIdx ? sgSrc.slice(sgResultIdx, sgCallIdx) : "";
  const sgCallBody = sgCallIdx >= 0 ? sgSrc.slice(sgCallIdx) : "";

  const sgStartGuard = sgStartBody.indexOf("hasMcpTools(");
  const sgStartLoad = sgStartBody.indexOf("loadRuntime(");
  check(
    "security-gate.ts session_start guards mcpPins and hasMcpTools() before loadRuntime()",
    sgStartGuard > 0 && sgStartLoad > sgStartGuard,
    `guard=${sgStartGuard}, load=${sgStartLoad}`,
  );

  const sgResGuard = sgResultBody.indexOf("isExternalUntrustedTool(");
  const sgResLoad = sgResultBody.indexOf("loadRuntime(");
  check(
    "security-gate.ts tool_result guards isExternalUntrustedTool() before loadRuntime()",
    sgResGuard > 0 && sgResLoad > sgResGuard,
    `guard=${sgResGuard}, load=${sgResLoad}`,
  );

  const sgCallMcp = sgCallBody.indexOf('event.toolName.startsWith("mcp__")');
  const sgCallWrite = sgCallBody.indexOf("WRITE_TOOLS.has(");
  const sgCallLoad = sgCallBody.indexOf("loadRuntime(");
  check(
    "security-gate.ts tool_call guards mcp__/codemode/bash/WRITE_TOOLS before loadRuntime()",
    sgCallMcp > 0 && sgCallWrite > sgCallMcp && sgCallLoad > sgCallWrite,
    `mcp=${sgCallMcp}, write=${sgCallWrite}, load=${sgCallLoad}`,
  );
}

{
  const ttsrSrc = stripComments(fs.readFileSync(path.join(extDir, "ttsr-guard.ts"), "utf-8"));
  const ttsrMsgIdx = ttsrSrc.indexOf('pi.on("message_end"');
  const ttsrCallIdx = ttsrSrc.indexOf('pi.on("tool_call"');
  const ttsrMsgBody = ttsrMsgIdx >= 0 && ttsrCallIdx > ttsrMsgIdx ? ttsrSrc.slice(ttsrMsgIdx, ttsrCallIdx) : "";
  const ttsrCallBody = ttsrCallIdx >= 0 ? ttsrSrc.slice(ttsrCallIdx) : "";

  const ttsrMsgRole = ttsrMsgBody.indexOf('msg?.role !== "assistant"');
  const ttsrMsgLoad = ttsrMsgBody.indexOf("loadCore(");
  check(
    "ttsr-guard.ts message_end guards assistant role and content before loadCore()",
    ttsrMsgRole > 0 && ttsrMsgLoad > ttsrMsgRole,
    `role=${ttsrMsgRole}, load=${ttsrMsgLoad}`,
  );

  const ttsrCallTool = ttsrCallBody.indexOf('event.toolName !== "edit" && event.toolName !== "write"');
  const ttsrCallPath = ttsrCallBody.indexOf("if (!rawPath) return;");
  const ttsrCallLoad = ttsrCallBody.indexOf("loadCore(");
  check(
    "ttsr-guard.ts tool_call guards edit/write toolName and rawPath before loadCore()",
    ttsrCallTool > 0 && ttsrCallPath > ttsrCallTool && ttsrCallLoad > ttsrCallPath,
    `tool=${ttsrCallTool}, path=${ttsrCallPath}, load=${ttsrCallLoad}`,
  );
}

// Pi loads extensions through jiti: a native `createRequire(import.meta.url)` cannot resolve
// extensionless `.ts` paths or Pi's virtual modules, and jiti's sync require() rewrites only
// `import.meta.<prop>` (bare `import.meta` is a SyntaxError). Both pass under Bun, so guard statically.
{
  const hooksDir = path.resolve(extDir, "..", "..", "..", "hooks", "pi");
  const sources = [extDir, path.join(extDir, "lib"), hooksDir, path.join(hooksDir, "lib")].flatMap((d) =>
    fs.readdirSync(d)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "test-preload.ts")
      .map((f) => path.join(d, f)),
  );
  const nativeLocal: string[] = [];
  const bareMeta: string[] = [];
  for (const file of sources) {
    const src = stripComments(fs.readFileSync(file, "utf8"));
    if (/\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*createRequire\s*\(/.test(src)) {
      nativeLocal.push(path.relative(extDir, file));
    }
    if (/import\.meta(?!\s*\.\s*(?:url|dirname|filename|resolve)\b)/.test(src)) bareMeta.push(path.relative(extDir, file));
  }
  check("Pi sources use the loader-injected require() instead of a native createRequire() alias", nativeLocal.length === 0, nativeLocal.join(","));
  check("Pi sources never read bare import.meta (jiti sync-require SyntaxError)", bareMeta.length === 0, bareMeta.join(","));
}

console.log(`\ncold-split-invariants: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
