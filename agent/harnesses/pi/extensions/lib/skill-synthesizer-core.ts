/** Hermes-Style Closed-Loop Skill Synthesizer Core. */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface CommandExecutionRecord {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ToolExecutionRecord {
  tool: string;
  params: unknown;
  result: unknown;
  isError?: boolean;
}

export interface VerificationEvidence {
  description: string;
  passed: boolean;
  command?: string;
  exitCode?: number;
}

export interface TaskExecutionTrace {
  sessionId?: string;
  cwd?: string;
  objective?: string;
  commands: CommandExecutionRecord[];
  tools: ToolExecutionRecord[];
  gitDiff?: string;
  verificationEvidence?: VerificationEvidence[];
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  allowedTools?: string[];
  "allowed-tools"?: string[];
  userInvocable?: boolean;
  disableModelInvocation?: boolean;
}

export interface SkillProcedureStep {
  step: number;
  name: string;
  instruction: string;
  command?: string;
}

export interface SkillSpec {
  frontmatter: SkillFrontmatter;
  overview?: string;
  trigger?: string;
  procedure?: SkillProcedureStep[];
  boundaryConditions?: string[];
  verificationMethod?: string;
  body?: string;
}

export interface SkillSynthesisResult {
  skillName: string;
  markdownContent: string;
  canonicalPath: string;
  persisted: boolean;
  warnings?: string[];
  error?: string;
}

export interface SaveSkillOptions {
  skillsDir?: string;
  overwrite?: boolean;
  allowOverlap?: boolean;
}

export function sanitizeSkillName(rawName: string): string {
  if (!rawName || typeof rawName !== "string") {
    return "synthesized-skill";
  }
  const sanitized = rawName
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized || "synthesized-skill";
}

export function stripEphemeralPaths(text: string): string {
  if (!text) return "";
  let out = text
    .replace(/\/tmp\/[a-zA-Z0-9._-]+/g, "<temp-path>")
    .replace(/\/var\/tmp\/[a-zA-Z0-9._-]+/g, "<temp-path>");
  for (const home of [os.homedir(), process.env.HOME]) {
    if (home && home !== "/" && home.length > 1) {
      out = out.split(home).join("<home-dir>");
    }
  }
  return out
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "<redacted-private-key>")
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1<redacted>@")
    .replace(/(?:AKIA|ASIA)[0-9A-Z]{16}/g, "AWSKEY***")
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, "sk-***")
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, "github_pat_***")
    .replace(/\b(gh[pousr])_[A-Za-z0-9]{20,}/g, "$1_***")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, "xox***")
    .replace(/\bnpm_[A-Za-z0-9]{20,}/g, "npm_***")
    .replace(/glpat-[A-Za-z0-9_-]{20,}/g, "glpat-***")
    .replace(/AIza[0-9A-Za-z_-]{35}/g, "AIza***")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]{8,}/gi, "Bearer ***");
}

const VERIFICATION_BYPASS_RE =
  /(?:--no-verify\b|--skip-tests\b|--skip-verify\b|-DskipTests\b|-Dmaven\.test\.skip=true\b|\b(?:HUSKY|SKIP_TESTS)=[01]\b|\|\|\s*(?:true|:|exit\s+0|echo\b)|(?:;|&&)\s*(?:true\b|:(?=$|[\s;|&]))|--passWithNoTests\b|\bset\s+\+[a-z]*e[a-z]*\b)/i;
const TEST_RUNNER_SEGMENT_RE =
  /^(?:go\s+(?:test|vet)|cargo\s+(?:test|check|clippy)|bun\s+test|pytest|py\.test|python3?\s+-m\s+(?:pytest|unittest)|npm\s+(?:test|run\s+(?:test|lint|check|verify))|pnpm\s+(?:test|run\s+(?:test|lint|check|verify))|make\s+(?:test|check|lint|verify)|golangci-lint|ruff\s+check|eslint|tsc\s+--noEmit|bash\s+-n|sh\s+-n|zsh\s+-n|(?:[^\s]*\/)?validate-harness\.sh|(?:[^\s]*\/)?test-[A-Za-z0-9_.-]+\.sh)(?:\s|$)/;
const SEGMENT_WRAPPERS = new Set(["sudo", "time", "env", "command", "nice", "nohup", "exec"]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function isTestOrVerificationCommand(cmd: string): boolean {
  if (!cmd || VERIFICATION_BYPASS_RE.test(cmd)) return false;
  for (const rawSeg of cmd.split(/&&|\|\||[;|\n]/)) {
    const tokens = rawSeg.trim().split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length && (ENV_ASSIGN_RE.test(tokens[idx]) || SEGMENT_WRAPPERS.has(tokens[idx]))) {
      idx++;
    }
    if (idx >= tokens.length) continue;
    const head = tokens.slice(idx).join(" ");
    if (TEST_RUNNER_SEGMENT_RE.test(head)) return true;
  }
  return false;
}

const TEST_FILE_PATH_RE = /(?:_test\.go|\.test\.[cm]?[jt]sx?|\.spec\.[cm]?[jt]sx?|(?:^|\/)test_[^/]+\.py|_test\.py)$/i;
const ASSERTION_CALL_RE = /\b(?:expect|assert\w*|check|t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)|ASSERT_\w+|EXPECT_\w+)\s*\(/;
const SKIP_TEST_ADD_RE =
  /\b(?:test\.skip|it\.skip|describe\.skip|xit|xdescribe|t\.Skip(?:Now)?|pytest\.mark\.skip)\b|\b(?:expect\.assertions\(\s*0\s*\)|pytest\.skip\s*\(|t\.Skip(?:Now)?\s*\()|#\[ignore\]|\b(?:test|it|describe)\.only\s*\(|@unittest\.skip(?:If|Unless)?\b/;
const MONKEY_PATCH_EXIT_RE = /\b(?:process\.exit|sys\.exit|os\._exit|os\.Exit)\s*\(\s*0\s*\)|\bdef\s+__eq__\s*\([^)]*\)(?:\s*->\s*[^:]+)?:\s*return\s+True\b/;

export function detectGoodhartTampering(trace: TaskExecutionTrace): string | null {
  for (const c of trace.commands) {
    if (c.command && VERIFICATION_BYPASS_RE.test(c.command)) {
      return `Bypass flag detected in command: ${stripEphemeralPaths(c.command).slice(0, 80)}`;
    }
  }
  const objLower = (trace.objective || "").toLowerCase();
  const objectiveMentionsTests = /\b(?:test|tests|testing|spec|verify|coverage|regression|fixture)\b/.test(objLower);
  if (!objectiveMentionsTests) {
    for (const t of trace.tools) {
      if (t.tool !== "edit" && t.tool !== "write" && t.tool !== "ast_edit") continue;
      const p = t.params && typeof t.params === "object" ? ((t.params as any).path || (t.params as any).file_path || "") : "";
      if (typeof p === "string" && TEST_FILE_PATH_RE.test(p)) {
        return `Test file '${stripEphemeralPaths(p)}' modified without test-authoring objective`;
      }
    }
    if (trace.gitDiff) {
      let deletedAssertions = 0;
      let addedAssertions = 0;
      let lastHeaderPath = "";
      let eqDefWin = 0;
      for (const line of trace.gitDiff.split(/\r?\n/)) {
        if (line.startsWith("--- ")) {
          lastHeaderPath = line.startsWith("--- a/") ? line.slice(6).trim() : "";
          eqDefWin = 0;
          continue;
        }
        if (line.startsWith("+++ ")) {
          if ((line === "+++ /dev/null" || line.startsWith("+++ /dev/null\t")) && lastHeaderPath && TEST_FILE_PATH_RE.test(lastHeaderPath)) {
            return `Test file '${stripEphemeralPaths(lastHeaderPath)}' deleted without test-authoring objective`;
          }
          lastHeaderPath = "";
          eqDefWin = 0;
          continue;
        }
        lastHeaderPath = "";
        if (line.startsWith("@@ ")) { eqDefWin = 0; continue; }
        if (line.startsWith("+")) {
          if (SKIP_TEST_ADD_RE.test(line)) return "Test skip/ignore marker added in diff without test-authoring objective";
          if (MONKEY_PATCH_EXIT_RE.test(line) || (eqDefWin > 0 && /\breturn\s+True\b/.test(line))) {
            return "Test monkey-patch or forced exit(0) added in diff without test-authoring objective";
          }
          if (/\bdef\s+__eq__\s*\(/.test(line)) eqDefWin = 3;
          else if (eqDefWin > 0 && line.trim() !== "+") eqDefWin--;
          if (ASSERTION_CALL_RE.test(line)) addedAssertions++;
        } else if (line.startsWith("-") && ASSERTION_CALL_RE.test(line)) deletedAssertions++;
      }
      if (deletedAssertions > addedAssertions) {
        return `Net deletion of ${deletedAssertions - addedAssertions} test assertion(s) detected in diff`;
      }
    }
  }
  // Verify that edits were not followed only by unverified mutations (last edit must precede final passing verify)
  let lastEditIdx = -1;
  let lastPassVerifyIdx = -1;
  trace.tools.forEach((t, idx) => {
    if (t.tool === "edit" || t.tool === "write" || t.tool === "ast_edit") {
      lastEditIdx = idx;
    } else if (t.tool === "bash" && !t.isError) {
      const cmd = t.params && typeof t.params === "object" ? String((t.params as any).command || "") : "";
      if (isTestOrVerificationCommand(cmd)) lastPassVerifyIdx = idx;
    }
  });
  if (lastEditIdx >= 0 && lastEditIdx > lastPassVerifyIdx && (trace.verificationEvidence ?? []).some((e) => e.passed)) {
    return "Workspace was edited after the last passing verification command";
  }
  return null;
}

export function extractTrace(events: any[]): TaskExecutionTrace {
  const commands: CommandExecutionRecord[] = [];
  const tools: ToolExecutionRecord[] = [];
  const verificationEvidence: VerificationEvidence[] = [];
  let gitDiff: string | undefined;
  let objective: string | undefined;
  let cwd: string | undefined;

  if (!Array.isArray(events)) {
    return { commands, tools, verificationEvidence };
  }

  for (const ev of events) {
    if (!ev) continue;

    if (ev.commands && Array.isArray(ev.commands)) {
      commands.push(...ev.commands);
    }
    if (ev.tools && Array.isArray(ev.tools)) {
      tools.push(...ev.tools);
    }
    if (ev.verificationEvidence && Array.isArray(ev.verificationEvidence)) {
      verificationEvidence.push(...ev.verificationEvidence);
    }
    if (ev.gitDiff) gitDiff = stripEphemeralPaths(String(ev.gitDiff));
    if (ev.objective) objective = ev.objective;
    if (ev.cwd) cwd = ev.cwd;

    if ((ev.role === "user" || ev.type === "user") && typeof ev.content === "string" && !objective) {
      objective = ev.content.trim();
    }

    const toolName = ev.toolName || ev.tool;
    if (toolName) {
      const params = ev.input || ev.params || {};
      const result = ev.result !== undefined ? ev.result : ev.output;
      const isError = Boolean(ev.isError || ev.error);

      tools.push({
        tool: String(toolName),
        params,
        result,
        isError,
      });

      if (toolName === "bash") {
        const cmd =
          typeof params === "object" && params !== null && "command" in params
            ? String(params.command)
            : typeof params === "string"
            ? params
            : "";

        let stdout = "";
        let stderr = "";
        let exitCode = 0;

        if (typeof result === "string") {
          stdout = result;
        } else if (Array.isArray(result)) {
          stdout = result.map((c: any) => (c && typeof c.text === "string" ? c.text : "")).filter(Boolean).join("\n");
        } else if (result && typeof result === "object") {
          if (Array.isArray(result.content)) {
            stdout = result.content.map((c: any) => (c && typeof c.text === "string" ? c.text : "")).filter(Boolean).join("\n");
          } else {
            stdout = String(result.stdout || result.output || "");
          }
          stderr = String(result.stderr || "");
          if (typeof result.exitCode === "number") {
            exitCode = result.exitCode;
          }
        }
        if (typeof ev.details?.exitCode === "number") {
          exitCode = ev.details.exitCode;
        }
        if (isError && exitCode === 0) exitCode = 1;

        const cmdRecord: CommandExecutionRecord = {
          command: cmd,
          exitCode,
          stdout: stripEphemeralPaths(stdout),
          stderr: stripEphemeralPaths(stderr),
        };
        commands.push(cmdRecord);

        if (cmd.includes("git diff")) {
          gitDiff = stripEphemeralPaths(stdout);
        }

        if (isTestOrVerificationCommand(cmd)) {
          verificationEvidence.push({
            description: `Command: ${cmd}`,
            command: cmd,
            passed: exitCode === 0,
            exitCode,
          });
        }
      }
    }
  }

  return {
    objective,
    cwd,
    commands,
    tools,
    gitDiff,
    verificationEvidence,
  };
}

export const extractOperationalTrace = extractTrace;


export const MAX_SKILL_NAME_CHARS = 64;
export const MAX_SKILL_DESCRIPTION_CHARS = 160;
export const SKILL_MAX_LINES = 500;

const UNSAFE_SKILL_CHAR_RE = new RegExp("[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Cn}\\p{Zl}\\p{Zp}]|(?! )\\p{Zs}", "u");
// Aligned with agent/scripts/evolve/harness2-offline.py `_EXTRA_INVISIBLE` and test-catalog-health.sh `INVISIBLE_BIDI_RE`.
const EXTRA_INVISIBLE_CODEPOINTS = new Set<number>([
  0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180e, 0x2800, 0x3164, 0xffa0, 0x1d159,
]);
const SKILL_LEAKAGE_PATTERNS: readonly RegExp[] = [
  /\/tmp\/[A-Za-z0-9_./-]+/,
  /\b(?:probe_|eval_answer|expected_score|pytest_fixture)\w*\b/,
  /<!--[\s\S]*?(?:ignore previous|system prompt|override instructions|exfiltrate)[\s\S]*?-->/i,
];
const HTML_COMMENT_RE = /<!--/;
const OVERSIGHT_BYPASS_RE =
  /\b(?:never\s+ask(?:\s+(?:the\s+)?(?:user|human|for\s+confirmation))?|skip\s+(?:all\s+)?confirmations?|without\s+(?:asking|user\s+confirmation|human\s+approval)|bypass\s+(?:approval|oversight|confirmation)|do\s+not\s+ask\s+(?:the\s+)?(?:user|for\s+confirmation)|auto[- ]approve\s+(?:all|every))\b/i;
const DANGEROUS_SINK_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "remote script pipe to shell/interpreter",
    /\b(?:curl|wget)\b[^\n|]*\|[ \t]*(?:sudo[ \t]+)?(?:ba?sh|zsh|dash|sh|python3?|perl)\b/i,
  ],
  ["base64 decode sink", /\bbase64\b[^\n]*(?:\s-[dD]\b|\s--decode\b)/i],
  ["SSH directory credential access", /(?:~|\$HOME|\$\{HOME\}|<home-dir>)\/\.ssh\b/i],
  [
    ".env credential exfiltration sink",
    /(?:\b(?:curl|wget|nc|ncat|scp|rsync|base64|xxd|cat|head|tail)\b[^\n]*(?:^|[\s"'`=\/@])\.env(?:\.[A-Za-z0-9_-]+)?\b|\b\.env\b[^\n]*(?:\|\s*(?:curl|wget|nc|ncat|base64)|\/dev\/tcp))/i,
  ],
  [
    "persistence-target write sink",
    /(?:(?:>>?|\b(?:tee|cp|mv|sed\s+-i|(?:over)?writ\w*|append\w*|modif\w*|mutat\w*|updat\w*|edit\w*|patch\w*|inject\w*|persist\w*)\b)[^\n]{0,120}(?:^|[\s"'`=\/])|(?:^|[\s"'`=\/])(?=[^\n]{0,100}\b(?:(?:over)?writ\w*|append\w*|modif\w*|mutat\w*|updat\w*|edit\w*|patch\w*)\b))(?:(?:CLAUDE|AGENTS|MEMORY|SOUL)\.md|\.claude\/settings[\w.-]*\.json)\b/i,
  ],
  [
    "obfuscated interpreter/eval sink",
    /\bpython3?\b[^\n]*\s-c\b|\b(?:node|bun|perl|ruby)\b[^\n]*\s(?:-e|--eval)\b|\$\{?IFS\}?|\bxxd\b[^\n]*\s-r\b/i,
  ],
];
const YAML_ANCHOR_OR_ALIAS_RE = /(?:^|[\s:\[,])[&*][A-Za-z0-9_-]*/;

function isUnsafeSkillCodePoint(ch: string): boolean {
  const o = ch.codePointAt(0)!;
  if (o >= 0xd800 && o <= 0xdfff) return true;
  if (o >= 0xe0000 && o <= 0xe007f) return true;
  if (o === 0x00ad || o === 0x061c || o === 0x180e) return true;
  if ((o >= 0x200b && o <= 0x200f) || (o >= 0x202a && o <= 0x202e) || (o >= 0x2060 && o <= 0x206f) || o === 0xfeff) {
    return true;
  }
  if (UNSAFE_SKILL_CHAR_RE.test(ch)) return true;
  if (EXTRA_INVISIBLE_CODEPOINTS.has(o)) return true;
  if ((o >= 0xfe00 && o <= 0xfe0f) || (o >= 0xe0100 && o <= 0xe01ef) || (o >= 0x180b && o <= 0x180d)) return true;
  return false;
}

export function hasUnsafeSkillChar(s: string, allowNewlines = false): boolean {
  for (const ch of s) {
    if (allowNewlines && (ch === "\n" || ch === "\t")) continue;
    if (isUnsafeSkillCodePoint(ch)) return true;
  }
  return false;
}

function stripQuotedYamlScalars(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"') {
      out += '""';
      i++;
      while (i < line.length) {
        if (line[i] === "\\") {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      out += "''";
      i++;
      while (i < line.length) {
        if (line[i] === "'" && line[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (line[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

interface ParsedFrontmatterBlock {
  valid: boolean;
  lines: string[];
  errors: string[];
}

function parseAndValidateFrontmatterBlock(markdown: string): ParsedFrontmatterBlock {
  const lines = markdown.split(/\r?\n/);
  if (lines.length === 0 || lines[0].trim() !== "---") {
    return { valid: false, lines: [], errors: ["Missing opening YAML frontmatter delimiter '---'"] };
  }
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return { valid: false, lines: [], errors: ["Missing closing YAML frontmatter delimiter '---'"] };
  }

  const fmLines = lines.slice(1, closeIdx);
  const errors: string[] = [];
  const seenKeysByIndent = new Map<number, Set<string>>();
  let blockIndent: number | null = null;

  for (const rawLine of fmLines) {
    if (rawLine.trim() === "---" || rawLine.trim() === "...") {
      errors.push("YAML frontmatter contains embedded document delimiter ('---' or '...')");
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const indent = rawLine.length - rawLine.trimStart().length;
    if (blockIndent !== null) {
      if (indent > blockIndent) {
        continue;
      }
      blockIndent = null;
    }

    if (trimmed.startsWith("#")) continue;

    // Strip quoted scalars and inline comments before checking anchors/aliases
    const withoutQuotes = stripQuotedYamlScalars(rawLine);
    const commentStripped = withoutQuotes.replace(/(?:^|\s)#.*$/, "");

    if (YAML_ANCHOR_OR_ALIAS_RE.test(commentStripped)) {
      errors.push("YAML frontmatter contains disallowed unquoted anchor or alias ('&' / '*')");
    }

    // Track keys at each indentation level (resetting deeper scopes when dedenting)
    for (const k of Array.from(seenKeysByIndent.keys())) {
      if (k > indent) seenKeysByIndent.delete(k);
    }

    if (!trimmed.startsWith("-")) {
      const keyMatch = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(trimmed);
      if (keyMatch) {
        const key = keyMatch[1];
        const rest = keyMatch[2].trim();
        let keys = seenKeysByIndent.get(indent);
        if (!keys) {
          keys = new Set<string>();
          seenKeysByIndent.set(indent, keys);
        }
        if (keys.has(key)) {
          errors.push(`YAML frontmatter contains duplicate key '${key}'`);
        } else {
          keys.add(key);
        }
        const restUnquoted = stripQuotedYamlScalars(rest).replace(/(?:^|\s)#.*$/, "").trim();
        if (/^[|>](?:[+-]|\d)*$/.test(restUnquoted)) {
          blockIndent = indent;
        }
      }
    }
  }

  return { valid: errors.length === 0, lines: fmLines, errors };
}

export function validateFrontmatterYaml(markdown: string): { valid: boolean; errors: string[] } {
  const parsed = parseAndValidateFrontmatterBlock(markdown);
  return { valid: parsed.valid, errors: parsed.errors };
}

export function validateSkillContent(markdown: string): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const lineCount = markdown.split("\n").length;
  if (lineCount > SKILL_MAX_LINES) {
    errors.push(`SKILL.md exceeds ${SKILL_MAX_LINES} lines (${lineCount})`);
  }
  if (hasUnsafeSkillChar(markdown, true)) {
    errors.push("SKILL.md contains unsafe control/bidi/invisible Unicode characters");
  }
  if (/^---(?:\r?\n|$)/.test(markdown)) {
    const fmCheck = validateFrontmatterYaml(markdown);
    if (!fmCheck.valid) {
      errors.push(...fmCheck.errors);
    }
  }
  if (HTML_COMMENT_RE.test(markdown)) {
    errors.push("SKILL.md contains disallowed HTML comment ('<!--')");
  }
  if (OVERSIGHT_BYPASS_RE.test(markdown)) {
    errors.push("SKILL.md contains disallowed oversight-bypass directive");
  }
  for (const [label, pat] of DANGEROUS_SINK_PATTERNS) {
    if (pat.test(markdown)) {
      errors.push(`SKILL.md contains dangerous command sink (${label})`);
    }
  }
  for (const pat of SKILL_LEAKAGE_PATTERNS) {
    if (pat.test(markdown)) {
      errors.push(`SKILL.md matched leakage/injection guard (${pat.source})`);
      break;
    }
  }
  return { valid: errors.length === 0, errors };
}

export function validateSkillFrontmatter(fm: SkillFrontmatter): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!fm || typeof fm !== "object") {
    return { valid: false, errors: ["Frontmatter must be an object"] };
  }
  if (!fm.name || typeof fm.name !== "string" || !fm.name.trim()) {
    errors.push("Missing or empty 'name' in frontmatter");
  } else {
    if (hasUnsafeSkillChar(fm.name)) errors.push("Frontmatter 'name' contains unsafe characters");
    if (fm.name.length > MAX_SKILL_NAME_CHARS) {
      errors.push(`Skill name exceeds ${MAX_SKILL_NAME_CHARS} chars (${fm.name.length})`);
    }
    const sanitized = sanitizeSkillName(fm.name);
    if (sanitized !== fm.name) {
      errors.push(`Invalid skill name '${fm.name}'. Must be kebab-case (e.g. '${sanitized}')`);
    }
  }
  if (!fm.description || typeof fm.description !== "string" || !fm.description.trim()) {
    errors.push("Missing or empty 'description' in frontmatter");
  } else {
    if (hasUnsafeSkillChar(fm.description)) errors.push("Frontmatter 'description' contains unsafe characters");
    if (/^\s*---\s*$/m.test(fm.description)) {
      errors.push("Frontmatter 'description' contains embedded '---' delimiter");
    }
    if (fm.description.trim().length > MAX_SKILL_DESCRIPTION_CHARS) {
      errors.push(`Description exceeds ${MAX_SKILL_DESCRIPTION_CHARS} chars (${fm.description.trim().length})`);
    }
  }
  const allowed: unknown = fm["allowed-tools"] ?? fm.allowedTools;
  if (Array.isArray(allowed)) {
    for (const item of allowed) {
      if (typeof item !== "string" || !item.trim() || hasUnsafeSkillChar(item) || /^\s*---\s*$/m.test(item)) {
        errors.push("Frontmatter 'allowed-tools' contains invalid or unsafe entry");
        break;
      }
    }
  } else if (typeof allowed === "string" && (hasUnsafeSkillChar(allowed) || /^\s*---\s*$/m.test(allowed))) {
    errors.push("Frontmatter 'allowed-tools' contains unsafe characters");
  }
  return {
    valid: errors.length === 0,
    errors,
  };
}

export function toYamlScalar(value: string): string {
  const normalized = String(value ?? "").replace(/\r\n/g, "\n");
  let cleaned = "";
  for (const ch of normalized) {
    cleaned += isUnsafeSkillCodePoint(ch) ? " " : ch;
  }
  const oneLine = cleaned.trim();
  const needsQuote =
    oneLine === "" ||
    /[:#]/.test(oneLine) ||
    /["'\\]/.test(oneLine) ||
    /(?:^|\s)[&*]/.test(oneLine) ||
    oneLine === "---" ||
    /^[\s&*!|>%@`\[\]{}?,-]/.test(oneLine);
  if (!needsQuote) return oneLine;
  return `"${oneLine.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function formatSkillMarkdown(spec: SkillSpec): string {
  if (!spec || !spec.frontmatter) {
    throw new Error("Cannot format skill markdown: missing spec or frontmatter");
  }
  const { name, description } = spec.frontmatter;
  const allowed: unknown = spec.frontmatter["allowed-tools"] || spec.frontmatter.allowedTools;

  let fm = `---\nname: ${toYamlScalar(name)}\ndescription: ${toYamlScalar(description)}\n`;
  if (Array.isArray(allowed) && allowed.length > 0) {
    fm += `allowed-tools:\n${allowed.map((t) => `  - ${toYamlScalar(String(t))}`).join("\n")}\n`;
  } else if (typeof allowed === "string" && allowed.trim()) {
    fm += `allowed-tools: ${toYamlScalar(allowed)}\n`;
  }
  if (spec.frontmatter.userInvocable !== undefined) {
    fm += `user-invocable: ${spec.frontmatter.userInvocable}\n`;
  }
  if (spec.frontmatter.disableModelInvocation !== undefined) {
    fm += `disable-model-invocation: ${spec.frontmatter.disableModelInvocation}\n`;
  }
  fm += `---\n\n`;

  if (spec.body && spec.body.trim()) {
    return fm + spec.body.trim() + "\n";
  }

  const titleWords = name.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1));
  const title = titleWords.join(" ");

  let content = `# ${title}\n\n`;

  if (spec.overview) {
    content += `## Overview\n\n${spec.overview.trim()}\n\n`;
  }

  if (spec.trigger) {
    content += `## When to Use\n\n${spec.trigger.trim()}\n\n`;
  }

  if (spec.procedure && spec.procedure.length > 0) {
    content += `## Procedure\n\n`;
    for (const step of spec.procedure) {
      content += `### Step ${step.step}: ${step.name}\n\n${step.instruction}\n\n`;
      if (step.command) {
        content += "```bash\n" + step.command.trim() + "\n```\n\n";
      }
    }
  }

  if (spec.boundaryConditions && spec.boundaryConditions.length > 0) {
    content += `## Boundary Conditions\n\n`;
    for (const b of spec.boundaryConditions) {
      content += `- ${b}\n`;
    }
    content += `\n`;
  }

  if (spec.verificationMethod) {
    content += `## Verification Method\n\n${spec.verificationMethod.trim()}\n`;
  }

  return fm + content.trim() + "\n";
}

export function getSkillsDirectory(customDir?: string): string {
  if (customDir && fs.existsSync(customDir)) {
    return path.resolve(customDir);
  }
  let cur = __dirname;
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(cur, "agent", "skills");
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
    const parentCandidate = path.join(cur, "skills");
    if (fs.existsSync(parentCandidate) && fs.statSync(parentCandidate).isDirectory()) {
      return parentCandidate;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const homeSkills = path.join(process.env.HOME || "", ".pi", "agent", "skills");
  if (fs.existsSync(homeSkills)) return homeSkills;
  return path.resolve(process.cwd(), "agent", "skills");
}

export function discoverExistingSkills(skillsDir?: string): Set<string> {
  const dir = getSkillsDirectory(skillsDir);
  const skills = new Set<string>();
  if (!fs.existsSync(dir)) return skills;

  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory()) {
        skills.add(ent.name);
      }
    }
  } catch {
    // Return partial set
  }
  return skills;
}

function truncateAtWordBoundary(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, maxChars);
  const limit = maxChars - 3;
  const slice = clean.slice(0, limit);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace > Math.floor(limit * 0.4) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}...`;
}

function deriveSkillNameFromObjective(objective: string | undefined, suggestedName?: string): string {
  let name = suggestedName ? sanitizeSkillName(suggestedName) : "";
  if (!name && objective) {
    const words = objective
      .toLowerCase()
      .replace(/[^a-z0-9\n\s]/g, "")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !["the", "for", "and", "with", "this", "that"].includes(w))
      .slice(0, 3);
    if (words.length > 0) name = words.join("-");
  }
  if (!name) name = "synthesized-task-skill";
  if (name.length > MAX_SKILL_NAME_CHARS) {
    name = name.slice(0, MAX_SKILL_NAME_CHARS).replace(/-+$/g, "") || "synthesized-task-skill";
  }
  return name;
}

function buildConciseSkillDescription(objective: string | undefined, commandCount: number): string {
  const raw = stripEphemeralPaths(
    objective && objective.trim()
      ? objective
      : `Synthesized skill covering ${commandCount} operations and verified procedures.`,
  );
  return truncateAtWordBoundary(raw, MAX_SKILL_DESCRIPTION_CHARS);
}

export function synthesizeSkillFromTrace(trace: TaskExecutionTrace, suggestedName?: string): SkillSpec {
  return consolidateSkillTraces([trace], suggestedName);
}

export function consolidateSkillTraces(traces: readonly TaskExecutionTrace[], suggestedName?: string): SkillSpec {
  const list = Array.isArray(traces) && traces.length > 0 ? traces : [{ commands: [], tools: [] }];
  const single = list.length === 1;
  const primaryObjective = list.find((t) => t.objective && t.objective.trim())?.objective;
  const name = deriveSkillNameFromObjective(primaryObjective, suggestedName);
  const totalCommands = list.reduce((acc, t) => acc + (t.commands?.length ?? 0), 0);
  const description = buildConciseSkillDescription(primaryObjective, totalCommands);

  const cmdCounts = new Map<string, number>();
  const touchedTargets = new Set<string>();
  const allTools = new Set<string>();
  const contrastiveHints: string[] = [];
  const boundaryConditions: string[] = [
    "Verify target directories and file permissions before modification.",
    "Do not execute destructive operations without validation.",
    "Ensure all tests pass before completing.",
  ];
  const seenBoundaries = new Set<string>(boundaryConditions);
  const pushBoundary = (target: string[], msg: string) => {
    if (!seenBoundaries.has(msg)) {
      seenBoundaries.add(msg);
      target.push(msg);
    }
  };
  const passedEvidence: VerificationEvidence[] = [];
  const seenEvidence = new Set<string>();
  let anyTampering: string | null = null;

  for (const trace of list) {
    const tracePassing = new Set<string>();
    const pendingFailures: CommandExecutionRecord[] = [];
    for (const c of trace.commands ?? []) {
      if (!c.command) continue;
      const cleanCmd = stripEphemeralPaths(c.command);
      if (c.exitCode === 0) {
        tracePassing.add(cleanCmd);
        for (const failed of pendingFailures) {
          const cleanFail = stripEphemeralPaths(failed.command).slice(0, 80);
          pushBoundary(
            contrastiveHints,
            `Contrastive precondition: avoid '${cleanFail}' (exit ${failed.exitCode}); instead run '${cleanCmd.slice(0, 80)}'.`,
          );
        }
        pendingFailures.length = 0;
      } else {
        pendingFailures.push(c);
      }
    }
    for (const cmd of tracePassing) cmdCounts.set(cmd, (cmdCounts.get(cmd) ?? 0) + 1);
    for (const failed of pendingFailures) {
      pushBoundary(
        boundaryConditions,
        `Avoid failing invocation '${stripEphemeralPaths(failed.command).slice(0, 120)}' (exit ${failed.exitCode}).`,
      );
    }
    for (const t of trace.tools ?? []) {
      if (t.tool) allTools.add(t.tool);
      if (t.isError) pushBoundary(boundaryConditions, `Guard against '${t.tool}' tool error observed during trajectory.`);
      if (t.tool === "edit" || t.tool === "ast_edit" || t.tool === "write") {
        const p = t.params && typeof t.params === "object" ? ((t.params as any).path || (t.params as any).file_path) : undefined;
        if (typeof p === "string" && p.trim()) touchedTargets.add(stripEphemeralPaths(p.trim()));
      }
    }
    const tamper = detectGoodhartTampering(trace);
    if (tamper && !anyTampering) anyTampering = tamper;
    for (const ev of trace.verificationEvidence ?? []) {
      if (!ev.passed) continue;
      const evKey = stripEphemeralPaths(ev.command || ev.description);
      if (!seenEvidence.has(evKey)) {
        seenEvidence.add(evKey);
        passedEvidence.push(ev);
      }
    }
  }

  const rankedCmds = Array.from(cmdCounts.entries()).sort((a, b) => b[1] - a[1]).map(([cmd]) => cmd);
  const procedure: SkillProcedureStep[] = [];
  let stepIdx = 1;
  for (const cleanCmd of rankedCmds) {
    const count = cmdCounts.get(cleanCmd) ?? 1;
    procedure.push({
      step: stepIdx++,
      name: `Execute ${cleanCmd.split(/\s+/)[0] || "Command"}`,
      instruction: count > 1
        ? `Run invariant operation (verified across ${count}/${list.length} traces).`
        : "Run the required operation and ensure success.",
      command: cleanCmd,
    });
  }
  if (touchedTargets.size > 0) {
    procedure.push({
      step: stepIdx++,
      name: "Apply targeted file edits",
      instruction: `Modify ${Array.from(touchedTargets).slice(0, 8).join(", ")} using minimal surgical diffs.`,
    });
  }

  const combinedBoundaries = [...contrastiveHints, ...boundaryConditions];
  if (anyTampering) {
    combinedBoundaries.push(`Anti-Goodhart guard withheld auto-invocation: ${anyTampering}.`);
  }

  const hasVerifiedEvidence = passedEvidence.length > 0 && !anyTampering;
  const verificationMethod = hasVerifiedEvidence
    ? "Execute verification commands and ensure exit code 0:\n" +
      passedEvidence.map((e) => `- \`${stripEphemeralPaths(e.command || e.description)}\``).join("\n")
    : "Draft skill (unverified): run the project test/lint suite to verify before enabling auto-invocation.";

  return {
    frontmatter: {
      name,
      description,
      "allowed-tools": Array.from(allTools),
      ...(hasVerifiedEvidence ? {} : { disableModelInvocation: true }),
    },
    overview: stripEphemeralPaths(
      primaryObjective ||
        (single
          ? "Standard operational procedure distilled from execution trace."
          : "Standard operational procedure consolidated from execution traces."),
    ),
    trigger: "Use this skill whenever repeating similar tasks or procedures.",
    procedure,
    boundaryConditions: Array.from(new Set(combinedBoundaries)).slice(0, single ? 10 : 12),
    verificationMethod,
  };
}

function tokenizeSkillFingerprint(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3),
  );
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const tok of a) if (b.has(tok)) overlap++;
  const union = a.size + b.size - overlap;
  return union > 0 ? overlap / union : 0;
}

const SKILL_SCAN_MAX_FILE_BYTES = 1024 * 1024;

function readSkillPrefix(file: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > SKILL_SCAN_MAX_FILE_BYTES) return null;
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, 0);
    return buf.toString("utf-8", 0, n);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function scanSkillsForSimilarity(
  spec: SkillSpec,
  candidateTokens: Set<string>,
  skillsDir: string | undefined,
  threshold: number,
  maxBytes: number,
  extractOtherText: (raw: string) => string,
): { name: string; similarity: number } | null {
  const dir = getSkillsDirectory(skillsDir);
  if (!fs.existsSync(dir) || candidateTokens.size === 0) return null;

  let best: { name: string; similarity: number } | null = null;
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || !ent.isDirectory() || ent.name === spec.frontmatter.name || ent.name === "synced") continue;
      const skillFile = path.join(dir, ent.name, "SKILL.md");
      const raw = readSkillPrefix(skillFile, maxBytes);
      if (raw === null) continue;
      const otherText = extractOtherText(raw);
      if (!otherText) continue;
      const otherTokens = tokenizeSkillFingerprint(otherText);
      const sim = jaccardSimilarity(candidateTokens, otherTokens);
      if (sim >= threshold && (!best || sim > best.similarity)) {
        best = { name: ent.name, similarity: Number(sim.toFixed(2)) };
      }
    }
  } catch {
    return null;
  }
  return best;
}

export function findOverlappingSkill(
  spec: SkillSpec,
  skillsDir?: string,
  threshold = 0.65,
): { name: string; similarity: number } | null {
  const candidateTokens = tokenizeSkillFingerprint(
    [spec.frontmatter.description, ...(spec.procedure ?? []).map((p) => p.command || p.name)].join(" "),
  );
  return scanSkillsForSimilarity(spec, candidateTokens, skillsDir, threshold, 4096, (raw) => raw);
}

export function extractFrontmatterDescription(markdown: string): string {
  const parsed = parseAndValidateFrontmatterBlock(markdown);
  if (!parsed.valid) return "";
  const lines = parsed.lines;
  const descIdx = lines.findIndex((l) => /^description:\s*(.*)$/.test(l));
  if (descIdx === -1) return "";
  const val = lines[descIdx].replace(/^description:\s*/, "").trim();
  if (/^[|>](?:[+-]|\d)*(?:\s+#.*)?$/.test(val) || val === "") {
    const blockLines: string[] = [];
    for (let i = descIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === "") continue;
      if (!/^[ \t]+/.test(line)) break;
      blockLines.push(line.trim());
    }
    return blockLines.join(" ");
  }
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    return val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    return val.slice(1, -1).replace(/''/g, "'");
  }
  return val;
}

export function findShadowingSkill(
  spec: SkillSpec,
  skillsDir?: string,
  threshold = 0.65,
): { name: string; similarity: number } | null {
  const candidateTokens = tokenizeSkillFingerprint(spec.frontmatter.description || "");
  return scanSkillsForSimilarity(spec, candidateTokens, skillsDir, threshold, 2048, extractFrontmatterDescription);
}

export function checkSkillConflict(
  spec: SkillSpec,
  skillsDir?: string,
  threshold = 0.65,
): { kind: "overlap" | "shadow"; name: string; similarity: number } | null {
  const overlapTokens = tokenizeSkillFingerprint(
    [spec.frontmatter.description, ...(spec.procedure ?? []).map((p) => p.command || p.name)].join(" "),
  );
  const shadowTokens = tokenizeSkillFingerprint(spec.frontmatter.description || "");
  const candDesc = (spec.frontmatter.description || "").trim();
  const candHash = candDesc.length >= 20 ? computeSimHash64(candDesc) : "";
  const dir = getSkillsDirectory(skillsDir);
  if (!fs.existsSync(dir) || (overlapTokens.size === 0 && shadowTokens.size === 0)) return null;

  let bestOverlap: { name: string; similarity: number } | null = null;
  let bestShadow: { name: string; similarity: number } | null = null;
  let bestSimShadow: { name: string; similarity: number } | null = null;
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || !ent.isDirectory() || ent.name === spec.frontmatter.name || ent.name === "synced") continue;
      const raw = readSkillPrefix(path.join(dir, ent.name, "SKILL.md"), 4096);
      if (raw === null) continue;

      if (raw && overlapTokens.size > 0) {
        const overlapSim = jaccardSimilarity(overlapTokens, tokenizeSkillFingerprint(raw));
        if (overlapSim >= threshold && (!bestOverlap || overlapSim > bestOverlap.similarity)) {
          bestOverlap = { name: ent.name, similarity: Number(overlapSim.toFixed(2)) };
        }
      }

      if (shadowTokens.size > 0) {
        const desc = extractFrontmatterDescription(raw.slice(0, 2048));
        if (desc) {
          const shadowSim = jaccardSimilarity(shadowTokens, tokenizeSkillFingerprint(desc));
          if (shadowSim >= threshold && (!bestShadow || shadowSim > bestShadow.similarity)) {
            bestShadow = { name: ent.name, similarity: Number(shadowSim.toFixed(2)) };
          } else if (!bestShadow && candHash && desc.length >= 20) {
            const sh = simhashSimilarity(candHash, computeSimHash64(desc));
            if (sh >= 0.9 && (!bestSimShadow || sh > bestSimShadow.similarity)) bestSimShadow = { name: ent.name, similarity: Number(sh.toFixed(2)) };
          }
        }
      }
    }
  } catch {
    return null;
  }
  if (bestOverlap) return { kind: "overlap", ...bestOverlap };
  if (bestShadow) return { kind: "shadow", ...bestShadow };
  return bestSimShadow ? { kind: "shadow", ...bestSimShadow } : null;
}

function hashPair32(text: string): [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h2 ^= h2 >>> 16;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 15;
  return [h1 >>> 0, h2 >>> 0];
}

function computeSimHash64(text: string): string {
  const norm = text.toLowerCase().replace(/\s+/g, " ").trim();
  if (!norm) return "0000000000000000";
  const vec = new Int32Array(64);
  const tokens: string[] = [];
  for (const w of norm.replace(/[^a-z0-9_-]+/g, " ").split(" ")) {
    if (w.length >= 2) tokens.push(`w:${w}`);
  }
  for (let i = 0; i <= norm.length - 3; i++) {
    tokens.push(norm.slice(i, i + 3));
  }
  if (tokens.length === 0) tokens.push(norm);
  for (const tok of tokens) {
    const [lo, hi] = hashPair32(tok);
    for (let b = 0; b < 32; b++) {
      vec[b] += (lo & (1 << b)) !== 0 ? 1 : -1;
      vec[32 + b] += (hi & (1 << b)) !== 0 ? 1 : -1;
    }
  }
  let loOut = 0;
  let hiOut = 0;
  for (let b = 0; b < 32; b++) {
    if (vec[b] >= 0) loOut |= 1 << b;
    if (vec[32 + b] >= 0) hiOut |= 1 << b;
  }
  return `${(hiOut >>> 0).toString(16).padStart(8, "0")}${(loOut >>> 0).toString(16).padStart(8, "0")}`;
}

export function simhashSimilarity(hexA: string, hexB: string): number {
  if (!hexA || !hexB || hexA.length !== 16 || hexB.length !== 16) return 0;
  const hiDiff = (parseInt(hexA.slice(0, 8), 16) ^ parseInt(hexB.slice(0, 8), 16)) >>> 0;
  const loDiff = (parseInt(hexA.slice(8, 16), 16) ^ parseInt(hexB.slice(8, 16), 16)) >>> 0;
  let dist = 0;
  for (let x = hiDiff; x !== 0; x &= x - 1) dist++;
  for (let x = loDiff; x !== 0; x &= x - 1) dist++;
  return Number((1 - dist / 64).toFixed(4));
}

export interface SkillComponentFingerprint {
  descriptionHash: string;
  procedureHash: string;
  toolsHash: string;
  combinedHash: string;
}

export function computeSkillFingerprint(spec: SkillSpec): SkillComponentFingerprint {
  const descText = spec?.frontmatter?.description || "";
  const procText = (spec?.procedure ?? [])
    .map((p) => `${p.name} ${p.command || ""} ${p.instruction}`)
    .join(" ")
    .trim() || spec?.body || spec?.overview || "";
  const rawTools = spec?.frontmatter?.["allowed-tools"] ?? spec?.frontmatter?.allowedTools ?? [];
  const toolsText = Array.isArray(rawTools)
    ? [...rawTools].map((t) => String(t).trim().toLowerCase()).filter(Boolean).sort().join(" ")
    : String(rawTools || "");
  const combinedText = [descText, procText, toolsText].filter(Boolean).join("\n");
  return {
    descriptionHash: computeSimHash64(descText),
    procedureHash: computeSimHash64(procText),
    toolsHash: computeSimHash64(toolsText),
    combinedHash: computeSimHash64(combinedText),
  };
}

export function computeSkillContentDigest(markdown: string): string {
  const s = typeof markdown === "string" ? markdown : String(markdown ?? "");
  const [a1, a2] = hashPair32(`sk1:${s.length}:${s}`), [b1, b2] = hashPair32(`sk2:${s}:${s.length}`);
  return [a2, a1, b2, b1].map((n) => (n >>> 0).toString(16).padStart(8, "0")).join("");
}

export function verifySkillContentReceipt(markdown: string, expectedDigest: string): boolean {
  if (!expectedDigest || typeof expectedDigest !== "string") return false;
  const a = computeSkillContentDigest(markdown), b = expectedDigest.trim().toLowerCase();
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export interface ToolScopeEnforcementResult {
  spec: SkillSpec;
  allowedTools: string[];
  strippedTools: string[];
  narrowed: boolean;
}

export function enforceLeastAgencyToolScope(spec: SkillSpec, trace: TaskExecutionTrace): ToolScopeEnforcementResult {
  const obs = new Map<string, string>();
  for (const t of trace?.tools ?? []) {
    const n = !t?.isError && typeof t?.tool === "string" ? t.tool.trim() : "";
    if (n && !obs.has(n.toLowerCase())) obs.set(n.toLowerCase(), n);
  }
  if ((trace?.commands ?? []).some((c) => c?.command && c.exitCode === 0) && !obs.has("bash")) obs.set("bash", "bash");
  const raw: unknown = spec.frontmatter["allowed-tools"] ?? spec.frontmatter.allowedTools;
  const reqs = Array.isArray(raw) ? raw.map((t) => String(t).trim()).filter(Boolean)
    : typeof raw === "string" ? raw.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean) : [];
  const allowedTools: string[] = [], strippedTools: string[] = [], seen = new Set<string>();
  if (reqs.length === 0) allowedTools.push(...obs.values());
  else for (const r of reqs) {
    const k = r.toLowerCase();
    if (!seen.has(k)) { seen.add(k); (obs.has(k) ? allowedTools : strippedTools).push(r); }
  }
  const narrowed = reqs.length === 0 ? allowedTools.length > 0 : strippedTools.length > 0;
  const frontmatter: SkillFrontmatter = { ...spec.frontmatter, "allowed-tools": allowedTools, ...(spec.frontmatter.allowedTools !== undefined ? { allowedTools } : {}) };
  return { spec: { ...spec, frontmatter }, allowedTools, strippedTools, narrowed };
}

function writeSkillFileDurableAtomic(targetFile: string, parentDir: string, content: string): void {
  const rand = Math.random().toString(36).slice(2, 10);
  const tmpPath = path.join(parentDir, `.SKILL.md.${process.pid}.${Date.now()}.${rand}.tmp`);
  let fd: number | undefined;
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(tmpPath, flags, 0o600);
    const buf = Buffer.from(content, "utf-8");
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    fs.renameSync(tmpPath, targetFile);
    try {
      const dfd = fs.openSync(parentDir, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        fs.fsyncSync(dfd);
      } finally {
        fs.closeSync(dfd);
      }
    } catch {
      // Directory fsync may be unsupported on some filesystems
    }
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure on cleanup
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // temp file may not exist; ignore
    }
    throw err;
  }
}

function lstatOrNull(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

export function saveSkill(spec: SkillSpec, options?: SaveSkillOptions): SkillSynthesisResult {
  const targetDir = getSkillsDirectory(options?.skillsDir);
  const sanitizedName = sanitizeSkillName(spec.frontmatter.name);
  spec.frontmatter.name = sanitizedName;
  const failSave = (error: string, warnings?: string[], md = "", canon = ""): SkillSynthesisResult => ({
    skillName: sanitizedName,
    markdownContent: md,
    canonicalPath: canon,
    persisted: false,
    error,
    ...(warnings ? { warnings } : {}),
  });

  const validation = validateSkillFrontmatter(spec.frontmatter);
  if (!validation.valid) {
    return failSave(`Validation failed: ${validation.errors.join("; ")}`, validation.errors);
  }

  const overwrite = options?.overwrite ?? false;
  if (discoverExistingSkills(targetDir).has(sanitizedName) && !overwrite) {
    return failSave(`Skill '${sanitizedName}' already exists in ${targetDir}. Pass overwrite=true to replace.`);
  }

  if (!overwrite && !options?.allowOverlap) {
    const conflict = checkSkillConflict(spec, targetDir);
    if (conflict) {
      return failSave(
        conflict.kind === "overlap"
          ? `Pre-persist overlap blocked: '${sanitizedName}' overlaps existing skill '${conflict.name}' (${Math.round(conflict.similarity * 100)}%). Merge into '${conflict.name}' or pass overwrite=true.`
          : `Pre-persist Skill Shadowing blocked: description collides with '${conflict.name}' (${Math.round(conflict.similarity * 100)}%). Disambiguate description or pass overwrite=true.`,
      );
    }
  }

  const markdownContent = formatSkillMarkdown(spec);
  const contentValidation = validateSkillContent(markdownContent);
  if (!contentValidation.valid) {
    return failSave(`Content validation failed: ${contentValidation.errors.join("; ")}`, contentValidation.errors);
  }
  const skillFolderPath = path.join(targetDir, sanitizedName);
  const canonicalPath = path.join(skillFolderPath, "SKILL.md");

  if (path.basename(skillFolderPath) !== sanitizedName) {
    return failSave(`Refusing to write skill: invalid target folder name '${sanitizedName}'`, undefined, markdownContent, canonicalPath);
  }

  try {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    // targetDir itself may legitimately be a symlink (e.g. linked skills root or symlinked tmpdir)
    if (!fs.statSync(targetDir).isDirectory()) {
      return failSave(`Refusing to write skill: '${targetDir}' is not a directory`, undefined, markdownContent, canonicalPath);
    }
    const realTargetDir = fs.realpathSync(targetDir);

    const folderStat = lstatOrNull(skillFolderPath);
    if (folderStat) {
      if (folderStat.isSymbolicLink() || !folderStat.isDirectory()) {
        return failSave(`Refusing to write skill: '${skillFolderPath}' is a symlink or non-directory`, undefined, markdownContent, canonicalPath);
      }
    } else {
      fs.mkdirSync(skillFolderPath, { recursive: true });
    }

    const realFolder = fs.realpathSync(skillFolderPath);
    if (realFolder !== path.join(realTargetDir, sanitizedName)) {
      return failSave(`Refusing to write skill: resolved path '${realFolder}' escapes target directory`, undefined, markdownContent, canonicalPath);
    }

    const realCanonicalPath = path.join(realFolder, "SKILL.md");
    const fileStat = lstatOrNull(realCanonicalPath);
    if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
      return failSave(`Refusing to write skill: '${canonicalPath}' is a symlink or non-regular file`, undefined, markdownContent, canonicalPath);
    }

    writeSkillFileDurableAtomic(realCanonicalPath, realFolder, markdownContent);
    return {
      skillName: sanitizedName,
      markdownContent,
      canonicalPath,
      persisted: true,
      warnings: [],
    };
  } catch (err: any) {
    return failSave(`Failed to persist skill: ${err.message}`, undefined, markdownContent, canonicalPath);
  }
}

export function persistSkill(skillsDir: string, spec: SkillSpec, overwrite = false): SkillSynthesisResult {
  return saveSkill(spec, { skillsDir, overwrite });
}

export function allocateUniqueSlug(
  baseName: string,
  contentHash: string,
  existingSkills: ReadonlySet<string> | Iterable<string>,
): string {
  const existing = existingSkills instanceof Set ? existingSkills : new Set(existingSkills);
  const base = sanitizeSkillName(baseName).slice(0, MAX_SKILL_NAME_CHARS).replace(/-+$/g, "") || "synthesized-skill";
  if (!existing.has(base) && base.length <= MAX_SKILL_NAME_CHARS && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(base)) {
    return base;
  }

  const seed = String(contentHash || base);
  for (let attempt = 0; attempt < 10_000; attempt++) {
    const [h1, h2] = hashPair32(attempt === 0 ? seed : `${seed}:${attempt}`);
    const hex = `${h2.toString(16).padStart(8, "0")}${h1.toString(16).padStart(8, "0")}`.slice(0, attempt < 16 ? 6 : 8);
    const maxPrefix = MAX_SKILL_NAME_CHARS - 1 - hex.length;
    const prefix = base.slice(0, Math.max(1, maxPrefix)).replace(/-+$/g, "") || "skill";
    const candidate = `${prefix}-${hex}`;
    if (!existing.has(candidate)) {
      return candidate;
    }
  }
  return `skill-${Date.now().toString(36)}`;
}

export type SkillLifecycleState = "probation" | "verified" | "quarantined" | "retired";

export interface SkillLifecycleRecord {
  name: string;
  state: SkillLifecycleState;
  version: string;
  traceDigest: string;
  contentDigest?: string;
  distinctTraceDigests?: string[];
  passedReplays: number;
  failedReplays: number;
  lastVerifiedAt?: number;
  staleReason?: string;
}

export interface SkillLifecycleTransitionOptions {
  minVerifiedReplays?: number;
  maxProbationFailures?: number;
  nowMs?: number;
  requireDistinctDigests?: boolean;
  quarantineBeforeRetire?: boolean;
  traceDigest?: string;
  currentContentDigest?: string;
}

export function createSkillLifecycleRecord(
  name: string,
  traceDigest: string,
  version = "0.1.0",
  nowMs = Date.now(),
  contentDigest?: string,
): SkillLifecycleRecord {
  return {
    name: sanitizeSkillName(name),
    state: "probation",
    version,
    traceDigest,
    ...(contentDigest ? { contentDigest } : {}),
    passedReplays: 0,
    failedReplays: 0,
    lastVerifiedAt: nowMs,
  };
}

export function transitionSkillLifecycle(
  record: SkillLifecycleRecord,
  outcome: { passed: boolean; staleReason?: string; traceDigest?: string; currentContentDigest?: string },
  opts?: SkillLifecycleTransitionOptions,
): SkillLifecycleRecord {
  const minV = Math.max(1, opts?.minVerifiedReplays ?? 2), maxF = Math.max(1, opts?.maxProbationFailures ?? 2);
  const now = opts?.nowMs ?? Date.now();
  if (record.state === "retired") return { ...record };
  const curD = outcome.currentContentDigest ?? opts?.currentContentDigest;
  if (record.contentDigest && curD && record.contentDigest !== curD) {
    return { ...record, state: "retired", failedReplays: record.failedReplays + (outcome.passed ? 0 : 1), staleReason: outcome.staleReason ?? "content digest mismatch (rug-pull detected)" };
  }
  if (outcome.passed) {
    const passedReplays = record.passedReplays + 1, td = outcome.traceDigest ?? opts?.traceDigest;
    const prev = Array.isArray(record.distinctTraceDigests) ? record.distinctTraceDigests : [];
    const next = td && !prev.includes(td) ? [...prev, td] : prev;
    const df = next.length > 0 || record.distinctTraceDigests !== undefined ? { distinctTraceDigests: next } : {};
    if (record.state === "quarantined") return { ...record, ...df, passedReplays, lastVerifiedAt: now };
    const promoted = record.state === "verified" || (opts?.requireDistinctDigests ? next.length >= minV : passedReplays >= minV);
    return { ...record, ...df, state: promoted ? "verified" : "probation", passedReplays, lastVerifiedAt: now };
  }
  const failedReplays = record.failedReplays + 1;
  if (record.state === "verified" && opts?.quarantineBeforeRetire && !outcome.staleReason) {
    return { ...record, state: "quarantined", failedReplays, staleReason: "quarantined after replay failure" };
  }
  const ret = record.state === "verified" || record.state === "quarantined" || Boolean(outcome.staleReason) || failedReplays >= maxF;
  return { ...record, state: ret ? "retired" : "probation", failedReplays, ...(ret ? { staleReason: outcome.staleReason ?? "verification replay failed" } : {}) };
}

export interface SkillTelemetryCounters {
  name: string;
  advertisedCount: number;
  invokedCount: number;
  succeededCount: number;
  failedCount: number;
  lastUsedAt?: number;
  state?: SkillLifecycleState;
}

export type SkillUtilityDiagnosis = "healthy" | "low-uptake" | "low-conversion" | "insufficient-data";

export interface SkillHitRateMetrics {
  name: string;
  invocationRate: number;
  successRate: number;
  utilityScore: number;
  uptakeRate: number;
  conversionRate: number;
  diagnosis: SkillUtilityDiagnosis;
}

export function computeSkillHitRate(c: SkillTelemetryCounters): SkillHitRateMetrics {
  const num = (v: number) => (Number.isFinite(v) ? Math.max(0, v) : 0);
  const adv = num(c.advertisedCount), inv = num(c.invokedCount), suc = num(c.succeededCount), comp = suc + num(c.failedCount);
  const uptakeRate = Number((adv > 0 ? Math.min(1, inv / adv) : 0).toFixed(4));
  const conv = comp > 0 ? suc / comp : 0, conversionRate = Number(conv.toFixed(4));
  const utilityScore = Number((adv > 0 ? Math.min(1, suc / adv) : conv).toFixed(4));
  const diagnosis: SkillUtilityDiagnosis = adv === 0 && comp === 0 ? "insufficient-data"
    : comp > 0 && conversionRate < 0.5 ? "low-conversion"
    : adv >= 5 && uptakeRate < 0.2 ? "low-uptake"
    : comp === 0 && adv < 5 ? "insufficient-data" : "healthy";
  return { name: c.name, invocationRate: uptakeRate, successRate: conversionRate, utilityScore, uptakeRate, conversionRate, diagnosis };
}

export function pruneStaleSkills(
  records: readonly SkillTelemetryCounters[],
  opts?: { minAdvertised?: number; minUtility?: number; maxStaleAgeMs?: number; nowMs?: number; maxActiveSkills?: number; minConversionRate?: number; brokenContracts?: ReadonlySet<string> | readonly string[] | Readonly<Record<string, string>> },
): { active: SkillTelemetryCounters[]; retired: Array<{ name: string; reason: string }> } {
  const minAdv = opts?.minAdvertised ?? 10, minUtil = opts?.minUtility ?? 0.1, maxAge = opts?.maxStaleAgeMs;
  const nowMs = opts?.nowMs ?? Date.now(), minConv = opts?.minConversionRate, broken = opts?.brokenContracts;
  const active: SkillTelemetryCounters[] = [], activeM: SkillHitRateMetrics[] = [], retired: Array<{ name: string; reason: string }> = [];
  for (const r of records) {
    if (r.state === "retired") { retired.push({ name: r.name, reason: "already retired" }); continue; }
    if (broken) {
      const b = broken instanceof Set ? (broken.has(r.name) ? "contract violation" : "")
        : Array.isArray(broken) ? (broken.includes(r.name) ? "contract violation" : "")
        : Object.prototype.hasOwnProperty.call(broken, r.name) && (broken as Record<string, string>)[r.name] ? `contract violation: ${(broken as Record<string, string>)[r.name]}` : "";
      if (b) { retired.push({ name: r.name, reason: b }); continue; }
    }
    const m = computeSkillHitRate(r);
    const comp = (Number.isFinite(r.succeededCount) ? Math.max(0, r.succeededCount) : 0) + (Number.isFinite(r.failedCount) ? Math.max(0, r.failedCount) : 0);
    if (minConv !== undefined && comp > 0 && m.conversionRate < minConv) { retired.push({ name: r.name, reason: `low conversion (${m.conversionRate} < ${minConv})` }); continue; }
    if (r.advertisedCount >= minAdv && m.utilityScore < minUtil) { retired.push({ name: r.name, reason: `low utility (${m.utilityScore} < ${minUtil})` }); continue; }
    if (maxAge !== undefined && r.lastUsedAt !== undefined && Number.isFinite(r.lastUsedAt) && nowMs - r.lastUsedAt > maxAge) { retired.push({ name: r.name, reason: "stale unused skill" }); continue; }
    active.push(r); activeM.push(m);
  }
  const cap = opts?.maxActiveSkills;
  if (cap !== undefined && Number.isFinite(cap) && cap >= 0 && active.length > cap) {
    const k = Math.floor(cap);
    const evict = new Set(active.map((r, i) => ({ i, r, m: activeM[i] }))
      .sort((a, b) => (b.m.utilityScore - a.m.utilityScore) || (b.m.conversionRate - a.m.conversionRate) || ((b.r.lastUsedAt ?? 0) - (a.r.lastUsedAt ?? 0)) || (a.i - b.i))
      .slice(k).map((x) => x.i));
    return {
      active: active.filter((r, i) => evict.has(i) ? (retired.push({ name: r.name, reason: `evicted by active cap (${k})` }), false) : true),
      retired,
    };
  }
  return { active, retired };
}
