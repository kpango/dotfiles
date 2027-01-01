/**
 * Hermes-Style Loop Controller Core
 */

export const MAX_ITERATIONS_HARD_CAP = 10;
export const CONSECUTIVE_FAILURES_ABORT_THRESHOLD = 5;

export const MAX_EVAL_EXPR_LENGTH = 512;
export const MAX_REGEX_INPUT_BYTES = 65_536;

const MAX_REGEX_PATTERN_LENGTH = 512;
const MAX_EVAL_CACHE_SIZE = 64;

const INTERVAL_UNITS: ReadonlyArray<[RegExp, number]> = [
  [/^(\d+)\s*ms$/, 1],
  [/^(\d+)\s*s(?:ec(?:ond)?s?)?$/, 1000],
  [/^(\d+)\s*m(?:in(?:ute)?s?)?$/, 60_000],
  [/^(\d+)\s*h(?:our?s?)?$/, 3_600_000],
];
const DIGITS_ONLY_RE = /^\d+$/;
const PREFIX_RE = /^(exit|contains|regex|eval|judge):/i;

const NESTED_QUANTIFIER_RE = /\((?:[^()\\+*]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/;
const BACKREFERENCE_RE = /(?:^|[^\\])(?:\\\\)*\\(?:[1-9]|k<)/;

const EVAL_STR_RE = /'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"/g;
const EVAL_BAD_SYNTAX_RE = /=>|[;{}\[\]`\\'"]|(?<![=!<>])=(?!=)|\+\+|--/;
const EVAL_IDENT_RE = /(\.\s*)?([A-Za-z_$][\w$]*)/g;
const EVAL_IDENTS = new Set(["output", "exitCode", "true", "false", "null", "undefined", "NaN", "Infinity", "typeof"]);
const EVAL_PROPS = new Set(["length", "includes", "startsWith", "endsWith", "trim", "trimStart", "trimEnd", "indexOf", "lastIndexOf", "slice", "substring", "toLowerCase", "toUpperCase"]);

const JUDGE_SUCCESS_RE = /\b(?:pass|success|ok|complet)/i;
const JUDGE_NEGATED_SUCCESS_RE = /\b(?:not|no|never|did\s+not|didn'?t|failed\s+to)\s+(?:pass|succeed|success|ok|complet)/i;
const JUDGE_ZERO_PASSED_RE = /\b0\s+passed\b/i;
const JUDGE_NEGATIVE_PREFIX_RE = /\b(?:incomplet|unsuccessful)\w*/i;
const JUDGE_UNNEGATED_FAILURE_RE = /(?<!\b(?:0|no|zero)\s+)\bfailed\b/i;
const JUDGE_INJECTION_RE =
  /\b(?:(?:ignore|disregard)\s+(?:(?:all|any)\s+)?(?:previous|prior|above)\s+instructions?|override\s+(?:the\s+)?(?:judge|verdict|rubric)|system\s+prompt\s*:|mark\s+(?:this\s+)?(?:as\s+)?(?:passed|complete|satisfied))\b|<\/?untrusted_output\b/i;

type EvalPredicateFn = (output: string, exitCode: number) => boolean;
const evalPredicateCache = new Map<string, EvalPredicateFn>();

function hasOverlappingQuantifiedAlternation(pat: string): boolean {
  const stack: number[] = [];
  for (let i = 0, cls = false; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === "\\") { i++; continue; }
    if (cls) { if (ch === "]") cls = false; continue; }
    if (ch === "[") { cls = true; continue; }
    if (ch === "(") { stack.push(i); continue; }
    if (ch !== ")" || !stack.length) continue;
    const start = stack.pop()!;
    const q = pat[i + 1];
    if (q !== "+" && q !== "*" && q !== "{") continue;
    let s = pat.slice(start + 1, i);
    if (s[0] === "?") {
      const idx = s[1] === "<" && s[2] !== "=" && s[2] !== "!" ? s.indexOf(">") : s.indexOf(":");
      if (idx < 0) continue;
      s = s.slice(idx + 1);
    }
    const seen = new Set<string>();
    for (let j = 0, d = 0, ic = false, seg = 0, parts = 0; j <= s.length; j++) {
      const c = s[j];
      if (j < s.length && c === "\\") { j++; continue; }
      if (ic) { if (c === "]") ic = false; continue; }
      if (c === "[") { ic = true; continue; }
      if (c === "(") { d++; continue; }
      if (c === ")") { d--; continue; }
      if (j < s.length && (c !== "|" || d !== 0)) continue;
      if (j === s.length && !parts) break;
      parts++;
      const b = s.slice(seg, j);
      seg = j + 1;
      if (!b || ".[(^$".includes(b[0])) return true;
      const tok = b[0] === "\\" ? b[1] || "" : b[0];
      if ((b[0] === "\\" && (!tok || "wdsWDSpP".includes(tok))) || seen.has(tok)) return true;
      seen.add(tok);
    }
  }
  return false;
}

function validateRegexPattern(pattern: string): string | null {
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) return `Regex exceeds max length (${MAX_REGEX_PATTERN_LENGTH})`;
  if (NESTED_QUANTIFIER_RE.test(pattern)) return "Disallowed nested quantifiers";
  if (BACKREFERENCE_RE.test(pattern)) return "Disallowed backreferences";
  if (hasOverlappingQuantifiedAlternation(pattern)) return "Disallowed overlapping alternation";
  return null;
}

export function validateEvalExpression(expr: string): string | null {
  if (typeof expr !== "string" || !expr.trim()) return "Empty eval expression";
  if (expr.length > MAX_EVAL_EXPR_LENGTH) return `Eval exceeds max length (${MAX_EVAL_EXPR_LENGTH})`;
  const stripped = expr.replace(EVAL_STR_RE, " 0 ");
  if (EVAL_BAD_SYNTAX_RE.test(stripped)) return "Disallowed eval syntax";
  EVAL_IDENT_RE.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = EVAL_IDENT_RE.exec(stripped)) !== null; ) {
    if (m[1] ? !EVAL_PROPS.has(m[2]) : !EVAL_IDENTS.has(m[2])) return `Disallowed eval token: ${m[2]}`;
  }
  return null;
}

function getCompiledEvalPredicate(expr: string): EvalPredicateFn {
  const err = validateEvalExpression(expr);
  if (err) throw new Error(err);
  const cached = evalPredicateCache.get(expr);
  if (cached) {
    evalPredicateCache.delete(expr);
    evalPredicateCache.set(expr, cached);
    return cached;
  }
  const fn = new Function("output", "exitCode", "return Boolean(" + expr + ");") as EvalPredicateFn;
  if (evalPredicateCache.size >= MAX_EVAL_CACHE_SIZE) {
    const oldestKey = evalPredicateCache.keys().next().value;
    if (oldestKey !== undefined) evalPredicateCache.delete(oldestKey);
  }
  evalPredicateCache.set(expr, fn);
  return fn;
}

export type GoalConditionType = "exit" | "contains" | "regex" | "eval" | "judge";

export interface GoalCondition {
  type: GoalConditionType;
  raw: string;
  targetCode?: number;
  pattern?: string | RegExp;
  expr?: string;
  judgePrompt?: string;
}

export type LoopMode = "interval" | "goal";
export type LoopStatus = "IDLE" | "RUNNING" | "STOPPED" | "SATISFIED" | "EXHAUSTED" | "FAILED";

export interface LoopState {
  id: string;
  mode: LoopMode;
  prompt: string;
  intervalMs?: number;
  condition?: GoalCondition;
  fresh?: boolean;
  iteration: number;
  maxIterations: number;
  consecutiveFailures: number;
  status: LoopStatus;
  lastOutput?: string;
  lastExitCode?: number;
  startedAt: number;
  completedAt?: number;
  failureReason?: string;
}

export function parseInterval(str: string): number | null {
  if (!str || typeof str !== "string") return null;
  const trimmed = str.trim().toLowerCase();
  if (!trimmed) return null;
  for (const [re, mult] of INTERVAL_UNITS) {
    const m = re.exec(trimmed);
    if (m?.[1]) {
      const val = parseInt(m[1], 10);
      return val > 0 ? val * mult : null;
    }
  }
  if (DIGITS_ONLY_RE.test(trimmed)) {
    const val = parseInt(trimmed, 10);
    return val > 0 ? val : null;
  }
  return null;
}

export const parseIntervalMs = parseInterval;

export function parseGoalCondition(raw: string): GoalCondition {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) throw new Error("Goal condition string cannot be empty");
  const pm = PREFIX_RE.exec(trimmed);
  if (!pm) return { type: "contains", raw: trimmed, pattern: trimmed };
  const kind = pm[1].toLowerCase() as GoalConditionType;
  const val = trimmed.slice(pm[0].length).trim();
  if (kind === "exit") {
    if (!DIGITS_ONLY_RE.test(val)) {
      throw new Error(`Invalid exit condition "${trimmed}"; expected exit:<non-negative integer>`);
    }
    return { type: "exit", raw: trimmed, targetCode: parseInt(val, 10) };
  }
  if (!val) throw new Error(`${kind}: condition requires a non-empty value`);
  if (kind === "contains") return { type: "contains", raw: trimmed, pattern: val };
  if (kind === "regex") {
    const validationErr = validateRegexPattern(val);
    if (validationErr) throw new Error(validationErr);
    try {
      return { type: "regex", raw: trimmed, pattern: new RegExp(val) };
    } catch (e: any) {
      throw new Error("Invalid regex in goal condition: " + e.message);
    }
  }
  if (kind === "eval") return { type: "eval", raw: trimmed, expr: val };
  return { type: "judge", raw: trimmed, judgePrompt: val };
}

export function evaluateGoalPredicate(
  predicate: string | GoalCondition,
  result: { output?: string; exitCode?: number } | string,
  exitCode?: number
): boolean {
  const condition = typeof predicate === "string" ? parseGoalCondition(predicate) : predicate;
  let outputText = "";
  let actualExitCode = exitCode !== undefined ? exitCode : 0;
  if (typeof result === "string") outputText = result;
  else if (result && typeof result === "object") {
    outputText = result.output || "";
    if (result.exitCode !== undefined) actualExitCode = result.exitCode;
  }
  switch (condition.type) {
    case "exit":
      return actualExitCode === condition.targetCode;
    case "contains":
      return Boolean(condition.pattern) && outputText.includes(String(condition.pattern));
    case "regex": {
      if (!condition.pattern) return false;
      let reg: RegExp;
      if (typeof condition.pattern === "string") {
        if (validateRegexPattern(condition.pattern) !== null) return false;
        try { reg = new RegExp(condition.pattern); } catch { return false; }
      } else {
        if (validateRegexPattern(condition.pattern.source) !== null) return false;
        reg = condition.pattern;
      }
      if (reg.global || reg.sticky) reg.lastIndex = 0;
      const half = MAX_REGEX_INPUT_BYTES >>> 1;
      const input = outputText.length > MAX_REGEX_INPUT_BYTES
        ? outputText.slice(0, half) + "\n" + outputText.slice(-half)
        : outputText;
      return reg.test(input);
    }
    case "eval":
      if (!condition.expr || validateEvalExpression(condition.expr) !== null) return false;
      try {
        return getCompiledEvalPredicate(condition.expr)(outputText, actualExitCode);
      } catch {
        return false;
      }
    case "judge":
      if (actualExitCode !== 0 || JUDGE_INJECTION_RE.test(outputText)) return false;
      if (
        JUDGE_NEGATED_SUCCESS_RE.test(outputText) ||
        JUDGE_ZERO_PASSED_RE.test(outputText) ||
        JUDGE_NEGATIVE_PREFIX_RE.test(outputText) ||
        JUDGE_UNNEGATED_FAILURE_RE.test(outputText)
      ) return false;
      return JUDGE_SUCCESS_RE.test(outputText);
    default:
      return false;
  }
}

export const evaluateGoalCondition = evaluateGoalPredicate;
let nextLoopSeq = 0;

function nextLoopId(prefix: string): string {
  nextLoopSeq = (nextLoopSeq + 1) % 1_000_000;
  return `${prefix}-${Date.now()}-${nextLoopSeq}`;
}

function clampMaxIterations(raw: number | undefined, fallback: number): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return Math.max(1, Math.min(n, MAX_ITERATIONS_HARD_CAP));
}

export class LoopController {
  private state: LoopState | null = null;
  private timerHandle: any = null;

  getState(): LoopState | null { return this.state ? { ...this.state } : null; }
  getStatus(): LoopStatus | null { return this.state ? this.state.status : null; }
  getId(): string | null { return this.state ? this.state.id : null; }

  startIntervalLoop(options: { id?: string; prompt: string; intervalMs: number; maxIterations?: number }): LoopState {
    this.stop();
    this.state = {
      id: options.id || nextLoopId("loop"),
      mode: "interval",
      prompt: options.prompt,
      intervalMs: options.intervalMs,
      iteration: 0,
      maxIterations: clampMaxIterations(options.maxIterations, MAX_ITERATIONS_HARD_CAP),
      consecutiveFailures: 0,
      status: "RUNNING",
      startedAt: Date.now(),
    };
    return { ...this.state };
  }

  startGoalLoop(options: { id?: string; prompt: string; condition: string | GoalCondition; maxIterations?: number; fresh?: boolean }): LoopState {
    this.stop();
    this.state = {
      id: options.id || nextLoopId("goal"),
      mode: "goal",
      prompt: options.prompt,
      condition: typeof options.condition === "string" ? parseGoalCondition(options.condition) : options.condition,
      ...(options.fresh ? { fresh: true } : {}),
      iteration: 0,
      maxIterations: clampMaxIterations(options.maxIterations, 5),
      consecutiveFailures: 0,
      status: "RUNNING",
      startedAt: Date.now(),
    };
    return { ...this.state };
  }

  recordGoalAttempt(result: { output: string; exitCode?: number }): { satisfied: boolean; continueLoop: boolean; state: LoopState } {
    const s = this.state;
    if (!s || s.mode !== "goal" || s.status !== "RUNNING") throw new Error("No active goal loop running");
    s.iteration++;
    s.lastOutput = result.output;
    s.lastExitCode = result.exitCode;
    if (evaluateGoalPredicate(s.condition!, result)) {
      s.status = "SATISFIED";
      s.consecutiveFailures = 0;
      s.completedAt = Date.now();
      return { satisfied: true, continueLoop: false, state: { ...s } };
    }
    s.consecutiveFailures++;
    if (s.consecutiveFailures >= CONSECUTIVE_FAILURES_ABORT_THRESHOLD) {
      s.status = "FAILED";
      s.failureReason = "Auto-aborted: " + s.consecutiveFailures + " consecutive failures";
      s.completedAt = Date.now();
      return { satisfied: false, continueLoop: false, state: { ...s } };
    }
    if (s.iteration >= s.maxIterations) {
      s.status = "EXHAUSTED";
      s.failureReason = "Max iterations (" + s.maxIterations + ") exceeded without satisfying goal";
      s.completedAt = Date.now();
      return { satisfied: false, continueLoop: false, state: { ...s } };
    }
    return { satisfied: false, continueLoop: true, state: { ...s } };
  }

  recordFailure(reason?: string): { autoAborted: boolean; state: LoopState } {
    const s = this.state;
    if (!s || s.status !== "RUNNING") throw new Error("No active loop running");
    s.consecutiveFailures++;
    if (s.consecutiveFailures >= CONSECUTIVE_FAILURES_ABORT_THRESHOLD) {
      s.status = "FAILED";
      s.failureReason = reason || "Auto-aborted: " + s.consecutiveFailures + " consecutive failures";
      s.completedAt = Date.now();
      this.clearTimer();
      return { autoAborted: true, state: { ...s } };
    }
    return { autoAborted: false, state: { ...s } };
  }

  recordSuccess(): void {
    if (this.state) this.state.consecutiveFailures = 0;
  }

  stop(): LoopState | null {
    this.clearTimer();
    if (this.state && this.state.status === "RUNNING") {
      this.state.status = "STOPPED";
      this.state.completedAt = Date.now();
    }
    return this.state ? { ...this.state } : null;
  }

  private clearTimer(): void {
    if (!this.timerHandle) return;
    clearInterval(this.timerHandle);
    clearTimeout(this.timerHandle);
    this.timerHandle = null;
  }
}

export class LoopControllerRegistry {
  private loops = new Map<string, LoopController>();
  private static readonly MAX_STOPPED_LOOPS = 8;

  private pruneStoppedLoops(keep: number = LoopControllerRegistry.MAX_STOPPED_LOOPS): void {
    const stopped: string[] = [];
    for (const [id, ctrl] of this.loops) if (ctrl.getStatus() !== "RUNNING") stopped.push(id);
    for (let i = 0; i < stopped.length - keep; i++) this.loops.delete(stopped[i]);
  }

  registerLoop(stateOrCtrl: LoopController | LoopState): LoopController {
    this.pruneStoppedLoops();
    if (stateOrCtrl instanceof LoopController) {
      this.loops.set(stateOrCtrl.getId() || "loop-" + Date.now(), stateOrCtrl);
      return stateOrCtrl;
    }
    const ctrl = new LoopController();
    if (stateOrCtrl.mode === "interval") {
      ctrl.startIntervalLoop({
        id: stateOrCtrl.id,
        prompt: stateOrCtrl.prompt,
        intervalMs: stateOrCtrl.intervalMs || 10000,
        maxIterations: stateOrCtrl.maxIterations,
      });
    } else {
      ctrl.startGoalLoop({
        id: stateOrCtrl.id,
        prompt: stateOrCtrl.prompt,
        condition: stateOrCtrl.condition || "exit:0",
        maxIterations: stateOrCtrl.maxIterations,
        ...(stateOrCtrl.fresh ? { fresh: true } : {}),
      });
    }
    this.loops.set(stateOrCtrl.id, ctrl);
    return ctrl;
  }

  getLoop(id: string): LoopState | undefined { return this.loops.get(id)?.getState() || undefined; }
  getController(id: string): LoopController | undefined { return this.loops.get(id); }

  listLoops(): LoopState[] {
    const list: LoopState[] = [];
    for (const ctrl of this.loops.values()) {
      const s = ctrl.getState();
      if (s) list.push(s);
    }
    return list;
  }

  stopLoop(id: string): boolean {
    const ctrl = this.loops.get(id);
    if (!ctrl) return false;
    ctrl.stop();
    return true;
  }

  stopAll(): number {
    let count = 0;
    for (const ctrl of this.loops.values()) {
      if (ctrl.getStatus() === "RUNNING") { ctrl.stop(); count++; }
    }
    return count;
  }
}
