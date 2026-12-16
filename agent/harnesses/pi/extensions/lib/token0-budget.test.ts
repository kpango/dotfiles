/**
 * Token-0 startup budget & self-contained Lane C invariants (ratcheted Cycle 50).
 *
 * Verifies:
 * 1. The 33 Cycle-2 trimmed skills keep concise descriptions (1..78 chars)
 *    and `agent/skills/trail/SKILL.md` stays within 1..160 chars.
 * 2. All 12 Pi tool-registering extensions register <= 48 tools (<= 5 direct) with zero
 *    empty tool/parameter descriptions, root `type: "object"`, banned `oneOf`/`$ref`/
 *    `if`/`then`/`else` and `anyOf` with sibling constraints (permitting `patternProperties`),
 *    zero literal `anyOf`/`oneOf` inflation or deep (>2) nested unions, enum/promptSnippet
 *    ceilings, per-tool schema <= 1650 chars, direct/deferred JSON + token budgets, and
 *    deterministic pure-TS property/serialization checks.
 * 3. Static + frozen-sentinel runtime `before_agent_start` non-mutating `systemPrompt`
 *    invariant across all 6 hooks (`context-hub`, `evolution-hub`, `guard-hub`, `sol-pi`,
 *    `auto-memory`, `security-gate`).
 * 4. Lane C structural guards remain intact (`agent_before_settle` in `guard-hub.ts`,
 *    `session_before_fork` in `session-hub.ts`, zero `setActiveTools` in `guard-hub.ts`,
 *    zero `./guard-hub` in `swarm-hub.ts`).
 * 5. Cache prefix non-volatility (timestamp/UUID/$RANDOM); cumulative always-loaded
 *    instruction-prefix token floors are enforced by agent/scripts/verify-cache-alignment.sh.
 * 6. Wave 7 budget & hygiene ratchets: `agent/rules/grill-interview.md` (<= 2919B, NFC, LF,
 *    0 trailing ws, Section 2.5 Type-1 Security-Boundary Checklist), `sol-pi-pricing-core.ts`
 *    <= 48000B, `grill-elicitation-core.ts` <= 205000B, and zero `systemPrompt` inside
 *    `handleBeforeAgentStart` / `buildPlanBeforeAgentStart` in `auto-memory-runtime.ts` and
 *    `guard-hub-runtime.ts`.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Compile } from "typebox/compile";

let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`PASS: ${name}${detail ? ` (${detail})` : ""}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
    fail++;
  }
}

function estimateUtf8Tokens(text: string): number {
  if (text.length === 0) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii / 2.5));
}

function estimateJsonSchemaTokens(text: string): number {
  if (text.length === 0) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.max(1, Math.ceil(ascii / 3.2 + nonAscii / 2.2));
}

function extractFrontmatterDescription(mdPath: string): string | null {
  const text = fs.readFileSync(mdPath, "utf-8");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^description:\s*(.*)$/);
    if (!m) continue;
    let val = m[1].trim();
    if (val === "|" || val === "|-" || val === ">" || val === ">-") {
      const block: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (/^[ \t]+/.test(lines[j])) block.push(lines[j].trim());
        else if (lines[j].trim() === "") block.push("");
        else break;
      }
      return block.join(val.startsWith(">") ? " " : "\n").trim();
    }
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    return val.trim();
  }
  return null;
}

const ANYOF_ALLOWED_METADATA_KEYS = new Set(["anyOf", "description", "title", "default"]);

function isLiteralUnionBranch(branch: unknown): boolean {
  if (!branch || typeof branch !== "object") return false;
  const obj = branch as Record<string, unknown>;
  if ("const" in obj) return true;
  if (Array.isArray(obj.enum) && obj.enum.length === 1) return true;
  return false;
}

function inspectToolSchema(schema: unknown): {
  chars: number;
  emptyCount: number;
  stringAnyOfCount: number;
  maxUnionDepth: number;
  maxSchemaDepth: number;
  hasPatternProperties: boolean;
  rootIsObject: boolean;
  bannedKeywords: string[];
  enumValues: number;
  enumNodes: number;
  maxSingleEnum: number;
} {
  let chars = 0;
  let emptyCount = 0;
  let stringAnyOfCount = 0;
  let maxUnionDepth = 0;
  let maxSchemaDepth = 0;
  let hasPatternProperties = false;
  let enumValues = 0;
  let enumNodes = 0;
  let maxSingleEnum = 0;
  const bannedKeywords: string[] = [];

  const rootIsObject =
    Boolean(schema) &&
    typeof schema === "object" &&
    !Array.isArray(schema) &&
    (schema as Record<string, unknown>).type === "object";

  function walk(node: unknown, unionDepth: number, schemaDepth: number, jsonPath: string) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i], unionDepth, schemaDepth, `${jsonPath}[${i}]`);
      return;
    }
    if (schemaDepth > maxSchemaDepth) maxSchemaDepth = schemaDepth;
    const obj = node as Record<string, unknown>;
    if (typeof obj.description === "string") {
      if (obj.description.trim().length === 0) emptyCount++;
      chars += obj.description.length;
    }
    if (Array.isArray(obj.enum)) {
      enumNodes++;
      enumValues += obj.enum.length;
      if (obj.enum.length > maxSingleEnum) maxSingleEnum = obj.enum.length;
    }
    if ("patternProperties" in obj && obj.patternProperties && typeof obj.patternProperties === "object") {
      hasPatternProperties = true;
    }
    if ("oneOf" in obj) bannedKeywords.push(`${jsonPath || "$"}:oneOf`);
    if ("$ref" in obj) bannedKeywords.push(`${jsonPath || "$"}:$ref`);
    for (const kw of ["if", "then", "else"] as const) {
      if (kw in obj) bannedKeywords.push(`${jsonPath || "$"}:${kw}`);
    }
    if ("anyOf" in obj) {
      const siblingConstraints = Object.keys(obj).filter((k) => !ANYOF_ALLOWED_METADATA_KEYS.has(k));
      if (siblingConstraints.length > 0) {
        bannedKeywords.push(`${jsonPath || "$"}:anyOf+siblings(${siblingConstraints.join(",")})`);
      }
    }
    for (const unionKey of ["anyOf", "oneOf"] as const) {
      const branches = obj[unionKey];
      if (Array.isArray(branches) && branches.length > 0) {
        const nextDepth = unionDepth + 1;
        if (nextDepth > maxUnionDepth) maxUnionDepth = nextDepth;
        if (branches.every(isLiteralUnionBranch)) {
          stringAnyOfCount++;
        }
        for (let i = 0; i < branches.length; i++) {
          walk(branches[i], nextDepth, schemaDepth + 1, `${jsonPath}.${unionKey}[${i}]`);
        }
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === "anyOf" || k === "oneOf") continue;
      if (k === "properties" || k === "patternProperties") {
        if (v && typeof v === "object" && !Array.isArray(v)) {
          for (const [propKey, propSchema] of Object.entries(v as Record<string, unknown>)) {
            walk(propSchema, unionDepth, schemaDepth + 1, `${jsonPath}.${k}.${propKey}`);
          }
        }
        continue;
      }
      if (k === "items" || k === "additionalProperties" || k === "allOf") {
        if (Array.isArray(v)) {
          for (let i = 0; i < v.length; i++) walk(v[i], unionDepth, schemaDepth + 1, `${jsonPath}.${k}[${i}]`);
        } else if (v && typeof v === "object") {
          walk(v, unionDepth, schemaDepth + 1, `${jsonPath}.${k}`);
        }
        continue;
      }
      walk(v, unionDepth, schemaDepth, `${jsonPath}.${k}`);
    }
  }

  walk(schema, 0, 0, "");
  return {
    chars,
    emptyCount,
    stringAnyOfCount,
    maxUnionDepth,
    maxSchemaDepth,
    hasPatternProperties,
    rootIsObject,
    bannedKeywords,
    enumValues,
    enumNodes,
    maxSingleEnum,
  };
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function skipQuotedLiteral(src: string, start: number): number {
  const q = src[start];
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === "\\") {
      i += 2;
      continue;
    }
    if (src[i] === q) return i + 1;
    i++;
  }
  return i;
}

function skipBalanced(src: string, start: number, openCh: string, closeCh: string): number {
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedLiteral(src, i);
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return -1;
}

function extractFunctionBody(src: string, fnName: string): string | null {
  const clean = stripComments(src);
  const re = new RegExp(`function\\s+${fnName}\\b`);
  const match = re.exec(clean);
  if (!match) return null;
  let i = match.index + match[0].length;
  while (i < clean.length && /\s/.test(clean[i])) i++;
  // Skip optional generic type parameter list <...>
  if (clean[i] === "<") {
    i = skipBalanced(clean, i, "<", ">");
    if (i < 0) return null;
    while (i < clean.length && /\s/.test(clean[i])) i++;
  }
  // Skip parameter list (...)
  if (clean[i] !== "(") return null;
  i = skipBalanced(clean, i, "(", ")");
  if (i < 0) return null;
  while (i < clean.length && /\s/.test(clean[i])) i++;
  // Skip optional return type annotation (: ...) until the top-level body `{`
  if (clean[i] === ":") {
    i++;
    let pDepth = 0;
    let bDepth = 0;
    let aDepth = 0;
    let cDepth = 0;
    let prevNonWs = ":";
    let prevTwo = "";
    while (i < clean.length) {
      const ch = clean[i];
      if (ch === "'" || ch === '"' || ch === "`") {
        i = skipQuotedLiteral(clean, i);
        prevNonWs = ch;
        prevTwo = "";
        continue;
      }
      if (ch === "(") pDepth++;
      else if (ch === ")" && pDepth > 0) pDepth--;
      else if (ch === "[") bDepth++;
      else if (ch === "]" && bDepth > 0) bDepth--;
      else if (ch === "<") aDepth++;
      else if (ch === ">" && prevNonWs !== "=" && aDepth > 0) aDepth--;
      else if (ch === "{") {
        if (pDepth === 0 && bDepth === 0 && aDepth === 0 && cDepth === 0) {
          const isTypeLiteralStart = prevNonWs === ":" || prevNonWs === "|" || prevNonWs === "&" || prevTwo === "=>";
          if (!isTypeLiteralStart) break;
        }
        cDepth++;
      } else if (ch === "}" && cDepth > 0) {
        cDepth--;
      }
      if (!/\s/.test(ch)) {
        prevTwo = prevNonWs + ch;
        prevNonWs = ch;
      }
      i++;
    }
  }
  if (clean[i] !== "{") return null;
  const end = skipBalanced(clean, i, "{", "}");
  return end < 0 ? null : clean.slice(i, end);
}

const extDir = path.resolve(import.meta.dir, "..");
const agentDir = path.resolve(extDir, "../../..");

const TRIMMED_SKILLS = [
  "swarm",
  "claude-api-go",
  "python-testing",
  "ponytail-patterns",
  "security-scan",
  "ann-benchmark-patterns",
  "grill-interview",
  "golang-testing",
  "k8s-patterns",
  "golang-patterns",
  "benchmark",
  "cpp-patterns",
  "deployment-patterns",
  "github-actions-patterns",
  "nix-patterns",
  "protobuf-patterns",
  "python-patterns",
  "pytorch-patterns",
  "rlm-deep-audit",
  "rust-patterns",
  "rust-testing",
  "security-review",
  "swarm-architect",
  "swarm-evolve",
  "swarm-explore",
  "swarm-graph",
  "swarm-implement",
  "swarm-loop",
  "swarm-memory-sync",
  "swarm-meta",
  "swarm-relay",
  "swarm-release-gate",
  "unifi-api",
] as const;

const HUB_BUDGETS: ReadonlyArray<{ file: string; expectedTools: number; maxDescChars: number }> = [
  { file: "context-hub.ts", expectedTools: 5, maxDescChars: 475 },
  { file: "tooling-hub.ts", expectedTools: 9, maxDescChars: 515 },
  { file: "swarm-hub.ts", expectedTools: 6, maxDescChars: 380 },
  { file: "evolution-hub.ts", expectedTools: 5, maxDescChars: 348 },
  { file: "subagents.ts", expectedTools: 1, maxDescChars: 240 },
  { file: "quality-hub.ts", expectedTools: 4, maxDescChars: 235 },
  { file: "dap-client.ts", expectedTools: 1, maxDescChars: 112 },
  { file: "lsp-client.ts", expectedTools: 1, maxDescChars: 126 },
  { file: "guard-hub.ts", expectedTools: 2, maxDescChars: 127 },
  { file: "sol-pi.ts", expectedTools: 2, maxDescChars: 128 },
  { file: "hashline-edit.ts", expectedTools: 1, maxDescChars: 140 },
  { file: "session-hub.ts", expectedTools: 1, maxDescChars: 35 },
];

const MAX_SINGLE_TOOL_JSON_CHARS = 1650;
const MAX_UNION_DEPTH = 2;
const MAX_SCHEMA_DEPTH = 5;
const MAX_DIRECT_TOOLS = 5;
const MAX_TOTAL_TOOLS = 48;
const MAX_TOTAL_ENUMS = 120;
const MAX_SINGLE_ENUM = 20;
const MAX_PROMPT_SNIPPET_CHARS = 160;
const DIRECT_JSON_MIN = 1500;
const DIRECT_JSON_MAX = 3550;
const DIRECT_TOKENS_MAX = 920;
const DIRECT_JSON_TOKENS_MAX = 1150;
const DEFERRED_JSON_MIN = 8000;
const DEFERRED_JSON_MAX = 14100;
const DEFERRED_TOKENS_MAX = 3600;
const DEFERRED_JSON_TOKENS_MAX = 4600;
const MAX_TOTAL_COMPILE_MS = 500;
const MAX_SINGLE_COMPILE_MS = 100;
const CODE_MODE_META_TOOLS = new Set(["search", "execute"]);

type RegisteredTool = {
  name: string;
  exposure?: string;
  description?: string;
  promptSnippet?: string;
  parameters?: unknown;
};

function registerHubOnce(mod: { default: (pi: any) => void }): {
  tools: RegisteredTool[];
  events: Set<string>;
} {
  const tools: RegisteredTool[] = [];
  const events = new Set<string>();
  const fakePi = {
    registerTool(t: any) {
      tools.push(t);
    },
    registerCommand() {},
    registerShortcut() {},
    registerFlag() {},
    registerVirtualModel() {},
    registerProvider() {},
    getThinkingLevel() {
      return "high";
    },
    setThinkingLevel() {},
    getFlag() {
      return false;
    },
    on(ev: string) {
      events.add(ev);
      return () => {};
    },
    getActiveTools() {
      return [];
    },
    getAllTools() {
      return [];
    },
    appendEntry() {},
    sendMessage() {},
  };
  mod.default(fakePi);
  return { tools, events };
}

function serializeToolSchema(t: RegisteredTool): string {
  return JSON.stringify({
    name: t.name,
    desc: t.description,
    snip: t.promptSnippet,
    params: t.parameters,
  });
}

async function main() {
  // Self-check broadened schema/union validator (mixed literal anyOf, oneOf, $ref, if/then/else, anyOf+siblings, root type, patternProperties)
  const mixedLit = inspectToolSchema({
    type: "object",
    properties: {
      mode: {
        anyOf: [
          { type: "string", const: "fast" },
          { type: "number", const: 1 },
        ],
      },
    },
  });
  const oneOfLit = inspectToolSchema({
    type: "object",
    properties: {
      x: {
        oneOf: [
          { type: "string", const: "a" },
          { type: "string", const: "b" },
        ],
      },
    },
  });
  const deepNested = inspectToolSchema({
    type: "object",
    properties: {
      x: { anyOf: [{ oneOf: [{ anyOf: [{ type: "string" }] }] }] },
    },
  });
  const badRefAndCond = inspectToolSchema({
    type: "string",
    $ref: "#/defs/x",
    if: { type: "string" },
    then: { minLength: 1 },
    else: { maxLength: 2 },
    anyOf: [{ type: "string" }, { type: "number" }],
  });
  const allowedPatternPropsAndMetaAnyOf = inspectToolSchema({
    type: "object",
    properties: {
      fields: { type: "object", patternProperties: { "^.*$": { type: "string" } } },
      val: {
        description: "String or number",
        title: "Val",
        default: "a",
        anyOf: [{ type: "string" }, { type: "number" }],
      },
    },
  });
  check(
    "schema validator catches literal unions, oneOf, $ref, if/then/else, anyOf+siblings, non-object root, and allows patternProperties",
    mixedLit.stringAnyOfCount === 1 &&
      oneOfLit.stringAnyOfCount === 1 &&
      oneOfLit.bannedKeywords.some((k) => k.endsWith(":oneOf")) &&
      deepNested.maxUnionDepth === 3 &&
      !badRefAndCond.rootIsObject &&
      badRefAndCond.bannedKeywords.some((k) => k.endsWith(":$ref")) &&
      badRefAndCond.bannedKeywords.some((k) => k.endsWith(":if")) &&
      badRefAndCond.bannedKeywords.some((k) => k.endsWith(":then")) &&
      badRefAndCond.bannedKeywords.some((k) => k.endsWith(":else")) &&
      badRefAndCond.bannedKeywords.some((k) => k.includes("anyOf+siblings")) &&
      allowedPatternPropsAndMetaAnyOf.rootIsObject &&
      allowedPatternPropsAndMetaAnyOf.bannedKeywords.length === 0 &&
      allowedPatternPropsAndMetaAnyOf.hasPatternProperties &&
      !mixedLit.hasPatternProperties &&
      deepNested.maxSchemaDepth === 4,
    `mixed=${mixedLit.stringAnyOfCount}, oneOf=${oneOfLit.stringAnyOfCount}, depth=${deepNested.maxUnionDepth}, schemaDepth=${deepNested.maxSchemaDepth}, badKw=${badRefAndCond.bannedKeywords.length}, allowedKw=${allowedPatternPropsAndMetaAnyOf.bannedKeywords.length}`,
  );

  // Pure-TS deterministic property check over estimateUtf8Tokens & estimateJsonSchemaTokens (no external property-test libs)
  {
    let seed = 0x50c50a11;
    const nextU32 = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    const asciiAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789 _-:/{}[]\"";
    const utf8Alphabet = "あいうえお漢字日本語テスト🚀";
    let propOk = estimateUtf8Tokens("") === 0;
    let jsonPropOk = estimateJsonSchemaTokens("") === 0;
    for (let iter = 0; iter < 64 && (propOk || jsonPropOk); iter++) {
      const lenA = 1 + (nextU32() % 48);
      const lenB = 1 + (nextU32() % 48);
      let a = "";
      let b = "";
      for (let k = 0; k < lenA; k++) {
        a += (nextU32() & 3) === 0 ? utf8Alphabet[nextU32() % utf8Alphabet.length] : asciiAlphabet[nextU32() % asciiAlphabet.length];
      }
      for (let k = 0; k < lenB; k++) {
        b += (nextU32() & 3) === 0 ? utf8Alphabet[nextU32() % utf8Alphabet.length] : asciiAlphabet[nextU32() % asciiAlphabet.length];
      }
      const tA = estimateUtf8Tokens(a);
      const tAB = estimateUtf8Tokens(a + b);
      if (tA < 1 || tAB < tA || tA !== estimateUtf8Tokens(a)) propOk = false;
      const asciiOnly = "a".repeat(lenA);
      const nonAsciiOnly = "漢".repeat(lenA);
      if (estimateUtf8Tokens(nonAsciiOnly) < estimateUtf8Tokens(asciiOnly)) propOk = false;

      const jA = estimateJsonSchemaTokens(a);
      const jAB = estimateJsonSchemaTokens(a + b);
      if (
        jA < 1 ||
        jAB < jA ||
        jA !== estimateJsonSchemaTokens(a) ||
        jA < tA ||
        jAB < tAB ||
        estimateJsonSchemaTokens(nonAsciiOnly) < estimateJsonSchemaTokens(asciiOnly)
      ) {
        jsonPropOk = false;
      }
    }
    check(
      "estimateUtf8Tokens satisfies deterministic pure-TS monotonicity, positivity, and UTF-8 weighting properties",
      propOk,
      "iterations=64",
    );
    check(
      "estimateJsonSchemaTokens satisfies deterministic pure-TS monotonicity, positivity, UTF-8 weighting, and >= estimateUtf8Tokens",
      jsonPropOk,
      "iterations=64",
    );
  }

  for (const skill of TRIMMED_SKILLS) {
    const mdPath = path.join(agentDir, "skills", skill, "SKILL.md");
    const desc = extractFrontmatterDescription(mdPath);
    const len = desc?.length ?? 0;
    check(
      `skill ${skill} description within 1..78 chars`,
      desc !== null && len >= 1 && len <= 78,
      `len=${len}`,
    );
  }

  const trailMdPath = path.join(agentDir, "skills", "trail", "SKILL.md");
  const trailDesc = extractFrontmatterDescription(trailMdPath);
  const trailLen = trailDesc?.length ?? 0;
  check(
    "skill trail description within 1..160 chars",
    trailDesc !== null && trailLen >= 1 && trailLen <= 160,
    `len=${trailLen}`,
  );
  {
    const trailRaw = fs.readFileSync(trailMdPath, "utf-8");
    const trailBody = trailRaw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
    const requiredTrailCmds = ["trail ask", "trail note", "trail check"] as const;
    const missingTrailCmds = requiredTrailCmds.filter((cmd) => !trailBody.includes(cmd));
    check(
      "skill trail body retains trail ask, trail note, and trail check",
      trailDesc !== null && trailLen >= 1 && trailLen <= 160 && missingTrailCmds.length === 0,
      `len=${trailLen}, missing=${missingTrailCmds.join(",") || "none"}`,
    );
  }

  // Dynamic Wave 6 skill discovery: all grill-interview + swarm* skills (incl. swarm-secretary) within 1..78 chars
  {
    const skillsRoot = path.join(agentDir, "skills");
    const wave6Skills = fs
      .readdirSync(skillsRoot, { withFileTypes: true })
      .filter(
        (d) =>
          (d.isDirectory() || d.isSymbolicLink()) &&
          (d.name === "grill-interview" || d.name === "swarm" || d.name.startsWith("swarm-")) &&
          fs.existsSync(path.join(skillsRoot, d.name, "SKILL.md")),
      )
      .map((d) => d.name)
      .sort();
    check(
      "dynamic wave6 skill discovery finds >= 13 grill-interview/swarm* skills including swarm-secretary",
      wave6Skills.length >= 13 && wave6Skills.includes("grill-interview") && wave6Skills.includes("swarm-secretary"),
      `count=${wave6Skills.length}, skills=${wave6Skills.join(",")}`,
    );
    const badWave6Skills: string[] = [];
    let maxWave6DescLen = 0;
    for (const skill of wave6Skills) {
      const desc = extractFrontmatterDescription(path.join(skillsRoot, skill, "SKILL.md"));
      const len = desc?.length ?? 0;
      if (len > maxWave6DescLen) maxWave6DescLen = len;
      if (desc === null || len < 1 || len > 78) {
        badWave6Skills.push(`${skill}:${len}`);
      }
    }
    check(
      "all dynamically discovered grill-interview/swarm* skills have concise description 1..78 chars",
      wave6Skills.length >= 13 && badWave6Skills.length === 0,
      `count=${wave6Skills.length}, maxLen=${maxWave6DescLen}, bad=${badWave6Skills.join(",") || "none"}`,
    );
  }

  // Dynamic extensions/*.ts discovery (fail closed on unbudgeted tool-registering extensions)
  const budgetFileSet = new Set(HUB_BUDGETS.map((h) => h.file));
  const discoveredExtFiles = fs
    .readdirSync(extDir, { withFileTypes: true })
    .filter((d) => (d.isFile() || d.isSymbolicLink()) && d.name.endsWith(".ts") && !d.name.endsWith(".d.ts") && !d.name.endsWith(".test.ts"))
    .map((d) => d.name)
    .sort();
  const extImportErrors: string[] = [];
  const unbudgetedToolExts: string[] = [];
  const discoveredBeforeStartEntrypoints: Array<{ name: string; filePath: string }> = [];

  for (const file of discoveredExtFiles) {
    const fullPath = path.join(extDir, file);
    try {
      const mod = await import(fullPath);
      const { tools, events } = registerHubOnce(mod);
      if (tools.length > 0 && !budgetFileSet.has(file)) {
        unbudgetedToolExts.push(`${file}:${tools.length}`);
      }
      if (events.has("before_agent_start")) {
        discoveredBeforeStartEntrypoints.push({ name: file, filePath: fullPath });
      }
    } catch (err) {
      extImportErrors.push(`${file}:${String(err)}`);
    }
  }
  const missingBudgetExts = HUB_BUDGETS.map((h) => h.file).filter((f) => !discoveredExtFiles.includes(f));
  check(
    "dynamic extensions/*.ts discovery imports all extensions and fails closed on unbudgeted tool-registering extensions",
    discoveredExtFiles.length >= HUB_BUDGETS.length &&
      extImportErrors.length === 0 &&
      unbudgetedToolExts.length === 0 &&
      missingBudgetExts.length === 0,
    `scanned=${discoveredExtFiles.length}, errors=${extImportErrors.join(",") || "0"}, unbudgeted=${unbudgetedToolExts.join(",") || "0"}, missing=${missingBudgetExts.join(",") || "0"}`,
  );

  let totalTools = 0;
  let totalDirectJsonChars = 0;
  let totalDeferredJsonChars = 0;
  let totalDirectTokens = 0;
  let totalDeferredTokens = 0;
  let totalDirectJsonTokens = 0;
  let totalDeferredJsonTokens = 0;
  let maxSingleToolChars = 0;
  let maxSingleToolName = "";
  let maxSchemaDepth = 0;
  let maxSchemaDepthTool = "";
  let totalEnums = 0;
  let totalEnumNodes = 0;
  let maxSingleEnum = 0;
  let maxPromptSnippetChars = 0;
  let deferredChecked = 0;
  let deferredBadDesc = 0;
  let deferredBadSnippet = 0;
  let directDeterministicCount = 0;
  let allToolsDeterminismMismatches = 0;
  let directDeterminismMismatches = 0;
  const nonObjectRootTools: string[] = [];
  const bannedSchemaHits: string[] = [];
  const directPatternPropTools: string[] = [];
  const seenToolNames = new Map<string, string>();
  const duplicateToolNames: string[] = [];
  const codeModeCollisions: string[] = [];
  const registeredToolRecords: Array<{
    hub: string;
    name: string;
    serialized: string;
    secondSerialized: string;
    parameters: unknown;
  }> = [];

  for (const hub of HUB_BUDGETS) {
    const mod = await import(path.join(extDir, hub.file));
    const { tools, events } = registerHubOnce(mod);
    const second = registerHubOnce(mod);

    let descChars = 0;
    let emptyToolDesc = 0;
    let emptyParamDesc = 0;
    let stringAnyOfCount = 0;
    let maxHubUnionDepth = 0;
    let overMaxToolSchema = 0;

    for (let i = 0; i < tools.length; i++) {
      const t = tools[i];
      totalTools++;
      const prevOwner = seenToolNames.get(t.name);
      if (prevOwner !== undefined) {
        duplicateToolNames.push(`${t.name}(${prevOwner},${hub.file})`);
      } else {
        seenToolNames.set(t.name, hub.file);
      }
      if (CODE_MODE_META_TOOLS.has(t.name)) {
        codeModeCollisions.push(`${hub.file}:${t.name}`);
      }
      const td = typeof t.description === "string" ? t.description : "";
      if (td.trim().length === 0) emptyToolDesc++;
      descChars += td.length;
      const p = inspectToolSchema(t.parameters);
      descChars += p.chars;
      emptyParamDesc += p.emptyCount;
      stringAnyOfCount += p.stringAnyOfCount;
      if (p.maxUnionDepth > maxHubUnionDepth) maxHubUnionDepth = p.maxUnionDepth;
      if (p.maxSchemaDepth > maxSchemaDepth) {
        maxSchemaDepth = p.maxSchemaDepth;
        maxSchemaDepthTool = `${hub.file}:${t.name}`;
      }
      if (p.hasPatternProperties && t.exposure !== "deferred") {
        directPatternPropTools.push(`${hub.file}:${t.name}`);
      }
      totalEnums += p.enumValues;
      totalEnumNodes += p.enumNodes;
      if (p.maxSingleEnum > maxSingleEnum) maxSingleEnum = p.maxSingleEnum;
      if (!p.rootIsObject) nonObjectRootTools.push(`${hub.file}:${t.name}`);
      for (const hit of p.bannedKeywords) {
        bannedSchemaHits.push(`${hub.file}:${t.name}${hit}`);
      }

      if (t.promptSnippet !== undefined) {
        if (typeof t.promptSnippet !== "string" || t.promptSnippet.trim().length === 0 || t.promptSnippet.length > MAX_PROMPT_SNIPPET_CHARS) {
          deferredBadSnippet++;
        } else if (t.promptSnippet.length > maxPromptSnippetChars) {
          maxPromptSnippetChars = t.promptSnippet.length;
        }
      }

      const serialized = serializeToolSchema(t);
      const serializedLen = serialized.length;
      if (serializedLen > maxSingleToolChars) {
        maxSingleToolChars = serializedLen;
        maxSingleToolName = `${hub.file}:${t.name}`;
      }
      if (serializedLen > MAX_SINGLE_TOOL_JSON_CHARS) {
        overMaxToolSchema++;
      }

      const t2 = second.tools[i];
      const secondSerialized = t2 ? serializeToolSchema(t2) : "";
      if (!t2 || secondSerialized !== serialized || JSON.stringify(JSON.parse(serialized)) !== serialized) {
        allToolsDeterminismMismatches++;
        if (t.exposure !== "deferred") directDeterminismMismatches++;
      }
      registeredToolRecords.push({
        hub: hub.file,
        name: t.name,
        serialized,
        secondSerialized,
        parameters: t.parameters,
      });

      const estTok = estimateUtf8Tokens(serialized);
      const estJsonTok = estimateJsonSchemaTokens(serialized);
      if (t.exposure === "deferred") {
        totalDeferredJsonChars += serializedLen;
        totalDeferredTokens += estTok;
        totalDeferredJsonTokens += estJsonTok;
        deferredChecked++;
        if (td.trim().length === 0 || td.length > 120) {
          deferredBadDesc++;
        }
      } else {
        totalDirectJsonChars += serializedLen;
        totalDirectTokens += estTok;
        totalDirectJsonTokens += estJsonTok;
        directDeterministicCount++;
      }
    }

    check(
      `${hub.file} registers expected tool count`,
      tools.length === hub.expectedTools,
      `tools=${tools.length}/${hub.expectedTools}`,
    );
    check(
      `${hub.file} has zero empty tool/parameter descriptions`,
      emptyToolDesc === 0 && emptyParamDesc === 0,
      `emptyTool=${emptyToolDesc}, emptyParam=${emptyParamDesc}`,
    );
    check(
      `${hub.file} has zero verbose literal anyOf/oneOf unions or deep nesting (> ${MAX_UNION_DEPTH})`,
      stringAnyOfCount === 0 && maxHubUnionDepth <= MAX_UNION_DEPTH && overMaxToolSchema === 0,
      `literalUnions=${stringAnyOfCount}, maxDepth=${maxHubUnionDepth}, overMax=${overMaxToolSchema}`,
    );
    check(
      `${hub.file} descChars within budget <= ${hub.maxDescChars}`,
      descChars <= hub.maxDescChars,
      `descChars=${descChars}`,
    );

    if (hub.file === "quality-hub.ts") {
      const allDeferred = tools.length === 4 && tools.every((t) => t.exposure === "deferred");
      const allDeterministic =
        second.tools.length === tools.length &&
        tools.every((t, idx) => serializeToolSchema(t) === serializeToolSchema(second.tools[idx]));
      check(
        "quality-hub.ts registers all 4 tools as deferred with deterministic serialization",
        allDeferred && allDeterministic,
        `tools=${tools.map((t) => `${t.name}:${t.exposure ?? "direct"}`).join(",")}`,
      );
    }
    if (hub.file === "guard-hub.ts") {
      check("guard-hub.ts registers agent_before_settle", events.has("agent_before_settle"));
    }
    if (hub.file === "session-hub.ts") {
      check("session-hub.ts registers session_before_fork", events.has("session_before_fork"));
    }
  }

  check(
    `all registered tools have root type="object" and zero banned schema keywords (oneOf/$ref/if/then/else/anyOf+siblings)`,
    totalTools === 38 && nonObjectRootTools.length === 0 && bannedSchemaHits.length === 0,
    `tools=${totalTools}, badRoot=${nonObjectRootTools.length}, banned=${bannedSchemaHits.join(",") || "0"}`,
  );
  check(
    "all 38 registered tools have unique names and zero Code Mode meta-tool collisions (search/execute)",
    totalTools === 38 && seenToolNames.size === totalTools && duplicateToolNames.length === 0 && codeModeCollisions.length === 0,
    `unique=${seenToolNames.size}/${totalTools}, duplicates=${duplicateToolNames.join(",") || "0"}, collisions=${codeModeCollisions.join(",") || "0"}`,
  );
  check(
    `all 38 tool schemas satisfy constrained-decoding depth ratchet (maxSchemaDepth <= ${MAX_SCHEMA_DEPTH}) and zero direct patternProperties`,
    totalTools === 38 && maxSchemaDepth > 0 && maxSchemaDepth <= MAX_SCHEMA_DEPTH && directPatternPropTools.length === 0,
    `maxSchemaDepth=${maxSchemaDepth}/${MAX_SCHEMA_DEPTH} (${maxSchemaDepthTool}), directPatternProps=${directPatternPropTools.join(",") || "0"}`,
  );

  // TypeBox 1.x Compile() soundness + content-hashed sha256 cache + compile latency ratchet
  {
    const compileCache = new Map<string, ReturnType<typeof Compile>>();
    const compileErrors: string[] = [];
    const rootRejectFailures: string[] = [];
    let totalCompileMs = 0;
    let maxSingleCompileMs = 0;
    let slowestTool = "";

    for (const rec of registeredToolRecords) {
      const key = createHash("sha256").update(rec.serialized, "utf-8").digest("hex");
      try {
        const t0 = performance.now();
        const validator = Compile(rec.parameters as any);
        const dt = performance.now() - t0;
        totalCompileMs += dt;
        if (dt > maxSingleCompileMs) {
          maxSingleCompileMs = dt;
          slowestTool = `${rec.hub}:${rec.name}`;
        }
        compileCache.set(key, validator);
        if (validator.Check("not-an-object") !== false || validator.Check(null) !== false) {
          rootRejectFailures.push(`${rec.hub}:${rec.name}`);
        }
      } catch (err) {
        compileErrors.push(`${rec.hub}:${rec.name}:${String(err)}`);
      }
    }

    let pass2CacheHits = 0;
    let pass2RejectFailures = 0;
    for (const rec of registeredToolRecords) {
      const key2 = createHash("sha256").update(rec.secondSerialized, "utf-8").digest("hex");
      const cached = compileCache.get(key2);
      if (cached) {
        pass2CacheHits++;
        if (cached.Check("not-an-object") !== false || cached.Check(null) !== false) {
          pass2RejectFailures++;
        }
      }
    }

    check(
      "TypeBox 1.x Compile() succeeds on all 38 schemas and rejects non-object roots (string/null)",
      registeredToolRecords.length === 38 && compileErrors.length === 0 && rootRejectFailures.length === 0,
      `compiled=${compileCache.size}/${registeredToolRecords.length}, errors=${compileErrors.join(",") || "0"}, rootFailures=${rootRejectFailures.join(",") || "0"}`,
    );
    check(
      "content-hashed sha256(serialized) TypeBox compile cache achieves 100% pass-2 hit rate (38/38)",
      registeredToolRecords.length === 38 && pass2CacheHits === registeredToolRecords.length && pass2RejectFailures === 0,
      `hits=${pass2CacheHits}/${registeredToolRecords.length}, rejectFailures=${pass2RejectFailures}`,
    );
    check(
      `TypeBox 1.x Compile() latency within budgets (total < ${MAX_TOTAL_COMPILE_MS}ms, maxSingle < ${MAX_SINGLE_COMPILE_MS}ms)`,
      registeredToolRecords.length === 38 &&
        compileErrors.length === 0 &&
        totalCompileMs < MAX_TOTAL_COMPILE_MS &&
        maxSingleCompileMs < MAX_SINGLE_COMPILE_MS,
      `totalMs=${totalCompileMs.toFixed(2)}/${MAX_TOTAL_COMPILE_MS}, maxSingleMs=${maxSingleCompileMs.toFixed(2)}/${MAX_SINGLE_COMPILE_MS} (${slowestTool})`,
    );
  }
  check(
    `tool counts within ratchets (direct <= ${MAX_DIRECT_TOOLS}, total <= ${MAX_TOTAL_TOOLS})`,
    directDeterministicCount >= 4 && directDeterministicCount <= MAX_DIRECT_TOOLS && totalTools <= MAX_TOTAL_TOOLS,
    `direct=${directDeterministicCount}/${MAX_DIRECT_TOOLS}, total=${totalTools}/${MAX_TOTAL_TOOLS}`,
  );
  check(
    `enum budgets within ratchets (totalEnums <= ${MAX_TOTAL_ENUMS}, maxSingleEnum <= ${MAX_SINGLE_ENUM})`,
    totalEnums > 0 && totalEnums <= MAX_TOTAL_ENUMS && maxSingleEnum <= MAX_SINGLE_ENUM,
    `totalEnums=${totalEnums}/${MAX_TOTAL_ENUMS} across ${totalEnumNodes} nodes, maxSingleEnum=${maxSingleEnum}/${MAX_SINGLE_ENUM}`,
  );
  check(
    `per-tool schema size <= ${MAX_SINGLE_TOOL_JSON_CHARS} chars across all tools`,
    maxSingleToolChars > 0 && maxSingleToolChars <= MAX_SINGLE_TOOL_JSON_CHARS,
    `max=${maxSingleToolName}:${maxSingleToolChars}`,
  );
  check(
    "all tool schemas serialize deterministically across repeated registrations",
    directDeterministicCount >= 4 && directDeterminismMismatches === 0 && allToolsDeterminismMismatches === 0,
    `direct=${directDeterministicCount}, total=${totalTools}, mismatches=${allToolsDeterminismMismatches}`,
  );
  check(
    `deferred tools have concise non-empty description and valid optional promptSnippet <= ${MAX_PROMPT_SNIPPET_CHARS} chars`,
    deferredChecked >= 30 && deferredBadDesc === 0 && deferredBadSnippet === 0 && maxPromptSnippetChars <= MAX_PROMPT_SNIPPET_CHARS,
    `deferred=${deferredChecked}, badDesc=${deferredBadDesc}, badSnip=${deferredBadSnippet}, maxSnip=${maxPromptSnippetChars}`,
  );

  // Dynamic before_agent_start discovery across extensions/*.ts & hooks/pi/*.ts (closing model-hub.ts gap; retaining security-gate.ts)
  {
    const hooksDir = path.resolve(agentDir, "hooks/pi");
    const discoveredHookFiles = fs
      .readdirSync(hooksDir, { withFileTypes: true })
      .filter((d) => (d.isFile() || d.isSymbolicLink()) && d.name.endsWith(".ts") && !d.name.endsWith(".d.ts") && !d.name.endsWith(".test.ts"))
      .map((d) => d.name)
      .sort();
    const hookImportErrors: string[] = [];
    for (const file of discoveredHookFiles) {
      const fullPath = path.join(hooksDir, file);
      try {
        const mod = await import(fullPath);
        const { events } = registerHubOnce(mod);
        if (events.has("before_agent_start")) {
          discoveredBeforeStartEntrypoints.push({ name: file, filePath: fullPath });
        }
      } catch (err) {
        hookImportErrors.push(`${file}:${String(err)}`);
      }
    }

    const EXPECTED_BEFORE_START_NAMES = [
      "context-hub.ts",
      "evolution-hub.ts",
      "guard-hub.ts",
      "model-hub.ts",
      "sol-pi.ts",
      "auto-memory.ts",
    ] as const;
    const discoveredNames = discoveredBeforeStartEntrypoints.map((h) => h.name);
    const missingExpectedBeforeStart = EXPECTED_BEFORE_START_NAMES.filter((n) => !discoveredNames.includes(n));
    check(
      "dynamic before_agent_start discovery across extensions/*.ts & hooks/pi/*.ts finds all 6 entrypoints including model-hub.ts",
      hookImportErrors.length === 0 &&
        discoveredBeforeStartEntrypoints.length === EXPECTED_BEFORE_START_NAMES.length &&
        discoveredNames.includes("model-hub.ts") &&
        missingExpectedBeforeStart.length === 0,
      `discovered=${discoveredNames.join(",")}, errors=${hookImportErrors.join(",") || "0"}, missing=${missingExpectedBeforeStart.join(",") || "none"}`,
    );

    const RUNTIME_BEFORE_START_CHECKS: Record<string, ReadonlyArray<{ filePath: string; fnName: string }>> = {
      "context-hub.ts": [{ filePath: path.join(extDir, "lib", "context-hub-commands.ts"), fnName: "registerReasoningPreserver" }],
      "evolution-hub.ts": [{ filePath: path.join(extDir, "lib", "evolution-hub-runtime.ts"), fnName: "resolveSkillStateBeforeStart" }],
      "guard-hub.ts": [{ filePath: path.join(extDir, "lib", "guard-hub-runtime.ts"), fnName: "handleBeforeAgentStart" }],
      "model-hub.ts": [{ filePath: path.join(extDir, "lib", "model-hub-commands.ts"), fnName: "createThinkingController" }],
      "sol-pi.ts": [{ filePath: path.join(extDir, "lib", "sol-pi-runtime.ts"), fnName: "handleBeforeAgentStart" }],
      "auto-memory.ts": [{ filePath: path.resolve(agentDir, "hooks/pi/lib/auto-memory-runtime.ts"), fnName: "handleBeforeAgentStart" }],
      "security-gate.ts": [],
    };

    const beforeStartTargets: Array<{ name: string; filePath: string; expectHandler: boolean }> =
      discoveredBeforeStartEntrypoints.map((h) => ({ ...h, expectHandler: true }));
    if (!beforeStartTargets.some((h) => h.name === "security-gate.ts")) {
      beforeStartTargets.push({
        name: "security-gate.ts",
        filePath: path.resolve(agentDir, "hooks/pi/security-gate.ts"),
        expectHandler: false,
      });
    }

    const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-token0-before-start-"));
    const origSubagent = process.env.PI_SUBAGENT;
    const origSandwich = process.env.PI_REASONING_SANDWICH;
    const SENTINEL_SYSTEM_PROMPT = "SENTINEL_FROZEN_SYSTEM_PROMPT_V1";
    try {
      for (const hook of beforeStartTargets) {
        const entrySrc = stripComments(fs.readFileSync(hook.filePath, "utf-8"));
        const entryHasSystemPrompt = /\bsystemPrompt\b/.test(entrySrc);
        const runtimeChecks = RUNTIME_BEFORE_START_CHECKS[hook.name] ?? [];
        let runtimeBodyHasSystemPrompt = false;
        let runtimeBodyFound = true;
        const checkedFns: string[] = [];
        for (const rtCheck of runtimeChecks) {
          checkedFns.push(rtCheck.fnName);
          const rtSrc = fs.readFileSync(rtCheck.filePath, "utf-8");
          const body = extractFunctionBody(rtSrc, rtCheck.fnName);
          if (body === null) runtimeBodyFound = false;
          else if (/\bsystemPrompt\b/.test(body)) runtimeBodyHasSystemPrompt = true;
        }
        check(
          `static before_agent_start non-mutating systemPrompt invariant on ${hook.name}`,
          !entryHasSystemPrompt && runtimeBodyFound && !runtimeBodyHasSystemPrompt,
          `entry=${entryHasSystemPrompt}, rtFound=${runtimeBodyFound}, rtMut=${runtimeBodyHasSystemPrompt}${checkedFns.length ? `, fns=${checkedFns.join(",")}` : ""}`,
        );

        const handlers = new Map<string, Array<(...args: any[]) => any>>();
        let thinkingLevelReads = 0;
        let currentThinkingLevel = "high";
        const fakePi = {
          registerTool() {},
          registerCommand() {},
          registerShortcut() {},
          registerFlag() {},
          registerVirtualModel() {},
          registerProvider() {},
          getThinkingLevel: () => {
            thinkingLevelReads++;
            return currentThinkingLevel;
          },
          setThinkingLevel: (lvl: string) => {
            currentThinkingLevel = lvl;
          },
          getFlag: () => false,
          getActiveTools: () => [],
          getAllTools: () => [],
          appendEntry() {},
          sendMessage() {},
          on(ev: string, fn: (...args: any[]) => any) {
            const list = handlers.get(ev) ?? [];
            list.push(fn);
            handlers.set(ev, list);
            return () => {};
          },
        };

        const mod = await import(hook.filePath);
        mod.default(fakePi);

        if (hook.name === "auto-memory.ts") {
          process.env.PI_SUBAGENT = "1";
          if (origSandwich === undefined) delete process.env.PI_REASONING_SANDWICH;
          else process.env.PI_REASONING_SANDWICH = origSandwich;
        } else if (hook.name === "model-hub.ts") {
          delete process.env.PI_SUBAGENT;
          delete process.env.PI_REASONING_SANDWICH;
        } else {
          if (origSubagent === undefined) delete process.env.PI_SUBAGENT;
          else process.env.PI_SUBAGENT = origSubagent;
          if (origSandwich === undefined) delete process.env.PI_REASONING_SANDWICH;
          else process.env.PI_REASONING_SANDWICH = origSandwich;
        }

        const beforeStartHandlers = handlers.get("before_agent_start") ?? [];
        const shutdownHandlers = handlers.get("session_shutdown") ?? [];
        let hasSystemPrompt = false;
        let threw: unknown = null;
        try {
          for (const handler of beforeStartHandlers) {
            const frozenEvent = Object.freeze({
              type: "before_agent_start",
              prompt: "sentinel prompt",
              systemPrompt: SENTINEL_SYSTEM_PROMPT,
            });
            const frozenCtx = Object.freeze({
              cwd: tmpCwd,
              hasUI: false,
              ui: Object.freeze({ notify() {}, setStatus() {}, setWidget() {} }),
              sessionManager: Object.freeze({ getEntries: () => [], getSessionDir: () => tmpCwd }),
              getSystemPrompt: () => SENTINEL_SYSTEM_PROMPT,
            });
            const res = await handler(frozenEvent, frozenCtx);
            if (frozenEvent.systemPrompt !== SENTINEL_SYSTEM_PROMPT) hasSystemPrompt = true;
            if (res && typeof res === "object" && "systemPrompt" in res) hasSystemPrompt = true;
          }
        } catch (err) {
          threw = err;
        } finally {
          for (const shutdownHandler of shutdownHandlers) {
            await shutdownHandler({}, { cwd: tmpCwd });
          }
        }

        const handlerCountOk = hook.expectHandler ? beforeStartHandlers.length >= 1 : true;
        const modelHubExecutedOk = hook.name !== "model-hub.ts" || (thinkingLevelReads > 0 && shutdownHandlers.length >= 1);
        check(
          `runtime frozen-sentinel before_agent_start leaves systemPrompt untouched on ${hook.name}`,
          threw === null && !hasSystemPrompt && handlerCountOk && modelHubExecutedOk,
          `handlers=${beforeStartHandlers.length}, hasSystemPrompt=${hasSystemPrompt}${hook.name === "model-hub.ts" ? `, tcReads=${thinkingLevelReads}, shutdown=${shutdownHandlers.length}` : ""}${threw ? `, err=${String(threw)}` : ""}`,
        );
      }
    } finally {
      if (origSubagent === undefined) delete process.env.PI_SUBAGENT;
      else process.env.PI_SUBAGENT = origSubagent;
      if (origSandwich === undefined) delete process.env.PI_REASONING_SANDWICH;
      else process.env.PI_REASONING_SANDWICH = origSandwich;
      fs.rmSync(tmpCwd, { recursive: true, force: true });
    }
  }

  const guardSrc = stripComments(fs.readFileSync(path.join(extDir, "guard-hub.ts"), "utf-8"));
  const swarmSrc = stripComments(fs.readFileSync(path.join(extDir, "swarm-hub.ts"), "utf-8"));
  check("guard-hub.ts has zero setActiveTools", !/\bsetActiveTools\b/.test(guardSrc));
  check("swarm-hub.ts has zero ./guard-hub import", !/["']\.\/guard-hub["']/.test(swarmSrc));

  // Cacheability is decided by the whole prefix (tool schemas + system prompt), which exceeds the
  // provider minimum on its own; a per-file byte floor only rewarded padding. Check stability only.
  const prefixTargets = [
    { label: "agent/AGENTS.md", relPath: "AGENTS.md" },
    { label: "agent/harnesses/pi/AGENTS.md", relPath: "harnesses/pi/AGENTS.md" },
    { label: "agent/harnesses/pi/SYSTEM.md", relPath: "harnesses/pi/SYSTEM.md" },
  ] as const;

  const volatilePatterns = [
    { kind: "iso_timestamp", re: /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}/ },
    { kind: "uuid", re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
    { kind: "dynamic_shell", re: /\$(?:RANDOM|EPOCHSECONDS)\b|\$\(date\b/ },
  ] as const;

  for (const target of prefixTargets) {
    const content = fs.readFileSync(path.join(agentDir, target.relPath), "utf-8");
    const hits = volatilePatterns.filter((p) => p.re.test(content)).map((p) => p.kind);
    check(
      `${target.label} has zero volatile prefix tokens`,
      content.length > 0 && hits.length === 0,
      `volatile=${hits.join(",")}`,
    );
  }

  // Token-0 Prefix-Cache SHA-256 Byte-Identity Invariant across two independent canonical serialization passes
  {
    const buildCanonicalToken0PrefixDigest = async (): Promise<{ sha256: string; directCount: number; bytes: number }> => {
      const prefixBodies = prefixTargets.map((target) => ({
        label: target.label,
        content: fs.readFileSync(path.join(agentDir, target.relPath), "utf-8"),
      }));
      const directSchemas: Array<{ name: string; serialized: string }> = [];
      for (const hub of HUB_BUDGETS) {
        const mod = await import(path.join(extDir, hub.file));
        const { tools } = registerHubOnce(mod);
        for (const t of tools) {
          if (t.exposure !== "deferred") {
            directSchemas.push({ name: t.name, serialized: serializeToolSchema(t) });
          }
        }
      }
      directSchemas.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const canonicalPayload = JSON.stringify({
        prefixFiles: prefixBodies,
        directTools: directSchemas.map((d) => d.serialized),
      });
      const sha256 = createHash("sha256").update(canonicalPayload, "utf-8").digest("hex");
      return {
        sha256,
        directCount: directSchemas.length,
        bytes: Buffer.byteLength(canonicalPayload, "utf-8"),
      };
    };

    const pass1 = await buildCanonicalToken0PrefixDigest();
    const pass2 = await buildCanonicalToken0PrefixDigest();
    const isValidHex64 = /^[0-9a-f]{64}$/.test(pass1.sha256) && /^[0-9a-f]{64}$/.test(pass2.sha256);
    check(
      "Token-0 prefix-cache canonical payload (AGENTS/SYSTEM + sorted direct tools) has byte-identical 64-hex SHA-256 across 2 passes",
      isValidHex64 && pass1.sha256 === pass2.sha256 && pass1.directCount >= 4 && pass1.bytes > 0,
      `sha256=${pass1.sha256.slice(0, 16)}..., directTools=${pass1.directCount}, bytes=${pass1.bytes}`,
    );
  }

  // Pi prompts cache-prefix & frontmatter ratchets (architect, audit, review, claude, agy)
  {
    const PI_PROMPTS = ["architect.md", "audit.md", "review.md", "claude.md", "agy.md"] as const;
    const promptsDir = path.join(agentDir, "harnesses", "pi", "prompts");
    const missingPrompts = PI_PROMPTS.filter((f) => !fs.existsSync(path.join(promptsDir, f)));
    check(
      "Pi prompts selector has exact length === 5 and all prompt files exist",
      PI_PROMPTS.length === 5 && missingPrompts.length === 0,
      `count=${PI_PROMPTS.length}, missing=${missingPrompts.join(",") || "none"}`,
    );

    for (const file of PI_PROMPTS) {
      const promptPath = path.join(promptsDir, file);
      if (!fs.existsSync(promptPath)) continue;
      const content = fs.readFileSync(promptPath, "utf-8");
      const bytes = Buffer.byteLength(content, "utf-8");
      const volatileHits = volatilePatterns.filter((p) => p.re.test(content)).map((p) => p.kind);
      const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      const fmBlock = fmMatch?.[1] ?? "";
      const desc = extractFrontmatterDescription(promptPath);
      const descLen = desc?.length ?? 0;
      const hasArgHint = /^argument-hint:\s*\S+/m.test(fmBlock);
      const argMatches = content.match(/\$@/g) ?? [];
      const argIdx = content.indexOf("$@");
      const endsWithArg = content.trimEnd().endsWith("$@");
      const prefixRatio = content.length > 0 && argIdx >= 0 ? argIdx / content.length : 0;

      check(
        `Pi prompt ${file} has valid frontmatter (description 1..120 + argument-hint), <= 2500B, zero volatile tokens`,
        desc !== null &&
          descLen >= 1 &&
          descLen <= 120 &&
          hasArgHint &&
          bytes > 0 &&
          bytes <= 2500 &&
          volatileHits.length === 0,
        `descLen=${descLen}, argHint=${hasArgHint}, bytes=${bytes}/2500, volatile=${volatileHits.join(",") || "none"}`,
      );
      check(
        `Pi prompt ${file} preserves static prefix ending with single EOF $@ (index >= 90%)`,
        endsWithArg && argMatches.length === 1 && argIdx >= 0.9 * content.length,
        `endsWithArg=${endsWithArg}, count=${argMatches.length}, prefixRatio=${prefixRatio.toFixed(4)}`,
      );
    }
  }

  // Wave 7 budget & hygiene ratchets (grill-interview rule, core file ceilings, runtime before_agent_start)
  {
    // Self-check extractFunctionBody skips parameter/return-type object literals and inspects the true body
    const syntheticFn =
      'export async function handleBeforeAgentStart(ctx: { cwd?: string }): Promise<{ ok: boolean } | undefined> { const x = { systemPrompt: "mutated" }; return undefined; }';
    const syntheticBody = extractFunctionBody(syntheticFn, "handleBeforeAgentStart");
    check(
      "extractFunctionBody skips param/return type braces and inspects real function body",
      syntheticBody !== null && /\bsystemPrompt\b/.test(syntheticBody) && syntheticBody.includes("return undefined"),
      `len=${syntheticBody?.length ?? 0}`,
    );

    const GRILL_RULE_MAX_BYTES = 2919;
    const grillRulePath = path.join(agentDir, "rules", "grill-interview.md");
    const grillRuleExists = fs.existsSync(grillRulePath);
    const grillRuleContent = grillRuleExists ? fs.readFileSync(grillRulePath, "utf-8") : "";
    const grillRuleBytes = Buffer.byteLength(grillRuleContent, "utf-8");
    const grillRuleIsNfc = grillRuleContent.normalize("NFC") === grillRuleContent;
    const grillRuleSingleLf =
      grillRuleContent.endsWith("\n") && !grillRuleContent.endsWith("\n\n") && !grillRuleContent.includes("\r");
    const grillRuleTrailingWsLines = grillRuleContent
      .split("\n")
      .map((line, idx) => (/[ \t\r]+$/.test(line) ? idx + 1 : 0))
      .filter((n) => n > 0);
    check(
      `agent/rules/grill-interview.md within <= ${GRILL_RULE_MAX_BYTES} UTF-8 bytes with NFC, single trailing LF, 0 trailing whitespace`,
      grillRuleExists &&
        grillRuleBytes > 0 &&
        grillRuleBytes <= GRILL_RULE_MAX_BYTES &&
        grillRuleIsNfc &&
        grillRuleSingleLf &&
        grillRuleTrailingWsLines.length === 0,
      `bytes=${grillRuleBytes}/${GRILL_RULE_MAX_BYTES}, nfc=${grillRuleIsNfc}, singleLf=${grillRuleSingleLf}, trailingWsLines=${grillRuleTrailingWsLines.join(",") || "0"}`,
    );

    const REQUIRED_SECURITY_AXES = [
      "Auth/AuthZ",
      "Secrets",
      "SSRF",
      "Symlink",
      "TOCTOU",
      "Untrusted-Data/Spec-Boundary",
      "Least-Privilege/Sandbox",
    ] as const;
    const hasSection25 = grillRuleContent.includes("5. **Type-1 Security-Boundary Checklist**");
    const missingAxes = REQUIRED_SECURITY_AXES.filter((axis) => !grillRuleContent.includes(axis));
    check(
      "agent/rules/grill-interview.md contains Section 2.5 Type-1 Security-Boundary Checklist (Auth/AuthZ, Secrets, SSRF, Symlink, TOCTOU)",
      grillRuleExists && hasSection25 && missingAxes.length === 0,
      `section25=${hasSection25}, missing=${missingAxes.join(",") || "none"}`,
    );

    const CORE_BYTE_CAPS = [
      { label: "sol-pi-pricing-core.ts", filePath: path.join(extDir, "lib", "sol-pi-pricing-core.ts"), maxBytes: 48000 },
      { label: "grill-elicitation-core.ts", filePath: path.join(extDir, "lib", "grill-elicitation-core.ts"), maxBytes: 205000 },
    ] as const;
    for (const core of CORE_BYTE_CAPS) {
      const exists = fs.existsSync(core.filePath);
      const bytes = exists ? fs.statSync(core.filePath).size : 0;
      check(
        `${core.label} byte size within <= ${core.maxBytes}B`,
        exists && bytes > 0 && bytes <= core.maxBytes,
        `bytes=${bytes}/${core.maxBytes}`,
      );
    }

    const WAVE7_RUNTIME_CHECKS = [
      {
        label: "auto-memory-runtime.ts:handleBeforeAgentStart",
        filePath: path.resolve(agentDir, "hooks/pi/lib/auto-memory-runtime.ts"),
        fnName: "handleBeforeAgentStart",
      },
      {
        label: "guard-hub-runtime.ts:handleBeforeAgentStart",
        filePath: path.join(extDir, "lib", "guard-hub-runtime.ts"),
        fnName: "handleBeforeAgentStart",
      },
      {
        label: "guard-hub-runtime.ts:buildPlanBeforeAgentStart",
        filePath: path.join(extDir, "lib", "guard-hub-runtime.ts"),
        fnName: "buildPlanBeforeAgentStart",
      },
    ] as const;
    for (const target of WAVE7_RUNTIME_CHECKS) {
      const src = fs.readFileSync(target.filePath, "utf-8");
      const body = extractFunctionBody(src, target.fnName);
      const isRealBody = body !== null && body.includes("return");
      const hasSystemPrompt = body !== null && /\bsystemPrompt\b/.test(body);
      check(
        `Wave 7 ${target.label} has zero systemPrompt identifier`,
        isRealBody && !hasSystemPrompt,
        `bodyLen=${body?.length ?? 0}, hasSystemPrompt=${hasSystemPrompt}`,
      );
    }
  }

  // Pi MCP Token-0 ratchet (agent/harnesses/pi/mcp.json)
  {
    const mcpPath = path.join(agentDir, "harnesses", "pi", "mcp.json");
    const mcpRaw = fs.existsSync(mcpPath) ? fs.readFileSync(mcpPath, "utf-8") : "";
    let mcpServers: Record<string, { exposure?: unknown; enabled?: unknown; toolExposure?: Record<string, unknown> }> = {};
    let parseOk = false;
    try {
      const parsed = JSON.parse(mcpRaw) as { mcpServers?: Record<string, any> };
      if (parsed && typeof parsed === "object" && parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)) {
        mcpServers = parsed.mcpServers;
        parseOk = true;
      }
    } catch {
      parseOk = false;
    }

    const serverEntries = Object.entries(mcpServers);
    const nonCodemodeServers = serverEntries
      .filter(([, cfg]) => cfg?.exposure !== "codemode")
      .map(([name, cfg]) => `${name}:${String(cfg?.exposure)}`);
    check(
      "Pi mcp.json declares exposure=\"codemode\" across all 7 MCP servers",
      parseOk && serverEntries.length === 7 && nonCodemodeServers.length === 0,
      `servers=${serverEntries.length}/7, nonCodemode=${nonCodemodeServers.join(",") || "0"}`,
    );

    const defaultEnabledServers = serverEntries
      .filter(([, cfg]) => cfg?.enabled !== false)
      .map(([name]) => name);
    check(
      "Pi mcp.json default-enabled (enabled !== false) server count <= 2",
      parseOk && defaultEnabledServers.length >= 1 && defaultEnabledServers.length <= 2,
      `enabled=${defaultEnabledServers.length}/2 (${defaultEnabledServers.join(",")})`,
    );

    const REQUIRED_DESTRUCTIVE_HIDDEN_GLOBS: ReadonlyArray<{ server: string; globs: readonly string[] }> = [
      { server: "k8s-native", globs: ["*delete*", "*exec*"] },
      { server: "k8s-cli", globs: ["*delete*", "*exec*"] },
      { server: "github", globs: ["delete_*", "*_delete*"] },
      { server: "slack", globs: ["delete_*", "*_delete*"] },
    ];
    const missingHiddenGlobs: string[] = [];
    for (const rule of REQUIRED_DESTRUCTIVE_HIDDEN_GLOBS) {
      const cfg = mcpServers[rule.server];
      if (!cfg) {
        missingHiddenGlobs.push(`${rule.server}:missing-server`);
        continue;
      }
      const te = cfg.toolExposure;
      for (const glob of rule.globs) {
        if (!te || te[glob] !== "hidden") {
          missingHiddenGlobs.push(`${rule.server}:${glob}=${String(te?.[glob])}`);
        }
      }
    }
    check(
      "Pi mcp.json preserves destructive-tool \"hidden\" deny-globs on k8s-native, k8s-cli, github, and slack",
      parseOk && missingHiddenGlobs.length === 0,
      `missing=${missingHiddenGlobs.join(",") || "none"}`,
    );
  }

  check(
    `direct tool serialized schema within ${DIRECT_JSON_MIN}..${DIRECT_JSON_MAX} chars and <= ${DIRECT_TOKENS_MAX} tokens (real typebox, non-stubbed)`,
    totalDirectJsonChars >= DIRECT_JSON_MIN &&
      totalDirectJsonChars <= DIRECT_JSON_MAX &&
      totalDirectTokens <= DIRECT_TOKENS_MAX,
    `chars=${totalDirectJsonChars}, estTokens=${totalDirectTokens}`,
  );
  check(
    `deferred tool serialized schema within ${DEFERRED_JSON_MIN}..${DEFERRED_JSON_MAX} chars and <= ${DEFERRED_TOKENS_MAX} tokens (real typebox, non-stubbed)`,
    totalDeferredJsonChars >= DEFERRED_JSON_MIN &&
      totalDeferredJsonChars <= DEFERRED_JSON_MAX &&
      totalDeferredTokens <= DEFERRED_TOKENS_MAX,
    `chars=${totalDeferredJsonChars}, estTokens=${totalDeferredTokens}`,
  );
  check(
    `conservative JSON schema token ratchets (directJsonTokens <= ${DIRECT_JSON_TOKENS_MAX}, deferredJsonTokens <= ${DEFERRED_JSON_TOKENS_MAX})`,
    totalDirectJsonTokens > 0 &&
      totalDirectJsonTokens <= DIRECT_JSON_TOKENS_MAX &&
      totalDeferredJsonTokens > 0 &&
      totalDeferredJsonTokens <= DEFERRED_JSON_TOKENS_MAX,
    `directJsonTokens=${totalDirectJsonTokens}/${DIRECT_JSON_TOKENS_MAX}, deferredJsonTokens=${totalDeferredJsonTokens}/${DEFERRED_JSON_TOKENS_MAX}`,
  );

  console.log(`\ntoken0-budget: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
