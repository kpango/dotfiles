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
 * 5. Cache prefix floors (`agent/AGENTS.md >= 3500`, `agent/harnesses/pi/AGENTS.md >= 3500`,
 *    `agent/harnesses/pi/SYSTEM.md >= 2000` bytes) and absence of volatile timestamp/UUID/$RANDOM tokens.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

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
  let enumValues = 0;
  let enumNodes = 0;
  let maxSingleEnum = 0;
  const bannedKeywords: string[] = [];

  const rootIsObject =
    Boolean(schema) &&
    typeof schema === "object" &&
    !Array.isArray(schema) &&
    (schema as Record<string, unknown>).type === "object";

  function walk(node: unknown, unionDepth: number, jsonPath: string) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i], unionDepth, `${jsonPath}[${i}]`);
      return;
    }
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
        for (let i = 0; i < branches.length; i++) walk(branches[i], nextDepth, `${jsonPath}.${unionKey}[${i}]`);
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === "anyOf" || k === "oneOf") continue;
      walk(v, unionDepth, `${jsonPath}.${k}`);
    }
  }

  walk(schema, 0, "");
  return {
    chars,
    emptyCount,
    stringAnyOfCount,
    maxUnionDepth,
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

function extractFunctionBody(src: string, fnName: string): string | null {
  const clean = stripComments(src);
  const re = new RegExp(`function\\s+${fnName}\\b`);
  const match = re.exec(clean);
  if (!match) return null;
  let i = clean.indexOf("{", match.index);
  if (i < 0) return null;
  const start = i;
  let depth = 0;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < clean.length) {
        if (clean[i] === "\\") {
          i += 2;
          continue;
        }
        if (clean[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return clean.slice(start, i + 1);
    }
    i++;
  }
  return null;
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
const MAX_DIRECT_TOOLS = 5;
const MAX_TOTAL_TOOLS = 48;
const MAX_TOTAL_ENUMS = 120;
const MAX_SINGLE_ENUM = 20;
const MAX_PROMPT_SNIPPET_CHARS = 160;
const DIRECT_JSON_MIN = 1500;
const DIRECT_JSON_MAX = 3550;
const DIRECT_TOKENS_MAX = 920;
const DEFERRED_JSON_MIN = 8000;
const DEFERRED_JSON_MAX = 14100;
const DEFERRED_TOKENS_MAX = 3600;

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
    on(ev: string) {
      events.add(ev);
    },
    getActiveTools() {
      return [];
    },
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
      allowedPatternPropsAndMetaAnyOf.bannedKeywords.length === 0,
    `mixed=${mixedLit.stringAnyOfCount}, oneOf=${oneOfLit.stringAnyOfCount}, depth=${deepNested.maxUnionDepth}, badKw=${badRefAndCond.bannedKeywords.length}, allowedKw=${allowedPatternPropsAndMetaAnyOf.bannedKeywords.length}`,
  );

  // Pure-TS deterministic property check over estimateUtf8Tokens (no external property-test libs)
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
    for (let iter = 0; iter < 64 && propOk; iter++) {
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
    }
    check(
      "estimateUtf8Tokens satisfies deterministic pure-TS monotonicity, positivity, and UTF-8 weighting properties",
      propOk,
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

  const trailDesc = extractFrontmatterDescription(path.join(agentDir, "skills", "trail", "SKILL.md"));
  const trailLen = trailDesc?.length ?? 0;
  check(
    "skill trail description within 1..160 chars",
    trailDesc !== null && trailLen >= 1 && trailLen <= 160,
    `len=${trailLen}`,
  );

  let totalTools = 0;
  let totalDirectJsonChars = 0;
  let totalDeferredJsonChars = 0;
  let totalDirectTokens = 0;
  let totalDeferredTokens = 0;
  let maxSingleToolChars = 0;
  let maxSingleToolName = "";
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
      const td = typeof t.description === "string" ? t.description : "";
      if (td.trim().length === 0) emptyToolDesc++;
      descChars += td.length;
      const p = inspectToolSchema(t.parameters);
      descChars += p.chars;
      emptyParamDesc += p.emptyCount;
      stringAnyOfCount += p.stringAnyOfCount;
      if (p.maxUnionDepth > maxHubUnionDepth) maxHubUnionDepth = p.maxUnionDepth;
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
      if (!t2 || serializeToolSchema(t2) !== serialized || JSON.stringify(JSON.parse(serialized)) !== serialized) {
        allToolsDeterminismMismatches++;
        if (t.exposure !== "deferred") directDeterminismMismatches++;
      }

      const estTok = estimateUtf8Tokens(serialized);
      if (t.exposure === "deferred") {
        totalDeferredJsonChars += serializedLen;
        totalDeferredTokens += estTok;
        deferredChecked++;
        if (td.trim().length === 0 || td.length > 120) {
          deferredBadDesc++;
        }
      } else {
        totalDirectJsonChars += serializedLen;
        totalDirectTokens += estTok;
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

  // Static + frozen-sentinel runtime before_agent_start non-mutating systemPrompt invariant across all 6 hooks
  {
    const BEFORE_AGENT_START_HOOKS = [
      { name: "context-hub.ts", filePath: path.join(extDir, "context-hub.ts"), runtimeCheck: null },
      {
        name: "evolution-hub.ts",
        filePath: path.join(extDir, "evolution-hub.ts"),
        runtimeCheck: { filePath: path.join(extDir, "lib", "evolution-hub-runtime.ts"), fnName: "resolveSkillStateBeforeStart" },
      },
      {
        name: "guard-hub.ts",
        filePath: path.join(extDir, "guard-hub.ts"),
        runtimeCheck: { filePath: path.join(extDir, "lib", "guard-hub-runtime.ts"), fnName: "handleBeforeAgentStart" },
      },
      {
        name: "sol-pi.ts",
        filePath: path.join(extDir, "sol-pi.ts"),
        runtimeCheck: { filePath: path.join(extDir, "lib", "sol-pi-runtime.ts"), fnName: "handleBeforeAgentStart" },
      },
      {
        name: "auto-memory.ts",
        filePath: path.resolve(agentDir, "hooks/pi/auto-memory.ts"),
        runtimeCheck: { filePath: path.resolve(agentDir, "hooks/pi/lib/auto-memory-runtime.ts"), fnName: "handleBeforeAgentStart" },
      },
      { name: "security-gate.ts", filePath: path.resolve(agentDir, "hooks/pi/security-gate.ts"), runtimeCheck: null },
    ] as const;

    const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-token0-before-start-"));
    const origSubagent = process.env.PI_SUBAGENT;
    const SENTINEL_SYSTEM_PROMPT = "SENTINEL_FROZEN_SYSTEM_PROMPT_V1";
    try {
      for (const hook of BEFORE_AGENT_START_HOOKS) {
        const entrySrc = stripComments(fs.readFileSync(hook.filePath, "utf-8"));
        const entryHasSystemPrompt = /\bsystemPrompt\b/.test(entrySrc);
        let runtimeBodyHasSystemPrompt = false;
        let runtimeBodyFound = true;
        if (hook.runtimeCheck) {
          const rtSrc = fs.readFileSync(hook.runtimeCheck.filePath, "utf-8");
          const body = extractFunctionBody(rtSrc, hook.runtimeCheck.fnName);
          if (body === null) runtimeBodyFound = false;
          else runtimeBodyHasSystemPrompt = /\bsystemPrompt\b/.test(body);
        }
        check(
          `static before_agent_start non-mutating systemPrompt invariant on ${hook.name}`,
          !entryHasSystemPrompt && runtimeBodyFound && !runtimeBodyHasSystemPrompt,
          `entry=${entryHasSystemPrompt}, rtFound=${runtimeBodyFound}, rtMut=${runtimeBodyHasSystemPrompt}`,
        );

        const handlers = new Map<string, Array<(...args: any[]) => any>>();
        const fakePi = {
          registerTool() {},
          registerCommand() {},
          registerShortcut() {},
          registerFlag() {},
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
        } else if (origSubagent === undefined) {
          delete process.env.PI_SUBAGENT;
        } else {
          process.env.PI_SUBAGENT = origSubagent;
        }

        const beforeStartHandlers = handlers.get("before_agent_start") ?? [];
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
          for (const shutdownHandler of handlers.get("session_shutdown") ?? []) {
            await shutdownHandler({}, { cwd: tmpCwd });
          }
        }

        check(
          `runtime frozen-sentinel before_agent_start leaves systemPrompt untouched on ${hook.name}`,
          threw === null && !hasSystemPrompt,
          `handlers=${beforeStartHandlers.length}, hasSystemPrompt=${hasSystemPrompt}${threw ? `, err=${String(threw)}` : ""}`,
        );
      }
    } finally {
      if (origSubagent === undefined) delete process.env.PI_SUBAGENT;
      else process.env.PI_SUBAGENT = origSubagent;
      fs.rmSync(tmpCwd, { recursive: true, force: true });
    }
  }

  const guardSrc = stripComments(fs.readFileSync(path.join(extDir, "guard-hub.ts"), "utf-8"));
  const swarmSrc = stripComments(fs.readFileSync(path.join(extDir, "swarm-hub.ts"), "utf-8"));
  check("guard-hub.ts has zero setActiveTools", !/\bsetActiveTools\b/.test(guardSrc));
  check("swarm-hub.ts has zero ./guard-hub import", !/["']\.\/guard-hub["']/.test(swarmSrc));

  const prefixTargets = [
    { label: "agent/AGENTS.md", relPath: "AGENTS.md", minBytes: 3500 },
    { label: "agent/harnesses/pi/AGENTS.md", relPath: "harnesses/pi/AGENTS.md", minBytes: 3500 },
    { label: "agent/harnesses/pi/SYSTEM.md", relPath: "harnesses/pi/SYSTEM.md", minBytes: 2000 },
  ] as const;

  const volatilePatterns = [
    { kind: "iso_timestamp", re: /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}/ },
    { kind: "uuid", re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
    { kind: "dynamic_shell", re: /\$(?:RANDOM|EPOCHSECONDS)\b|\$\(date\b/ },
  ] as const;

  for (const target of prefixTargets) {
    const content = fs.readFileSync(path.join(agentDir, target.relPath), "utf-8");
    const size = Buffer.byteLength(content, "utf-8");
    const estTokens = estimateUtf8Tokens(content);
    const hits = volatilePatterns.filter((p) => p.re.test(content)).map((p) => p.kind);
    check(
      `${target.label} meets >= ${target.minBytes}B cache floor and zero volatile prefix tokens`,
      size >= target.minBytes && estTokens >= 400 && hits.length === 0,
      `bytes=${size}, estTokens=${estTokens}, volatile=${hits.length}`,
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

  console.log(`\ntoken0-budget: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
