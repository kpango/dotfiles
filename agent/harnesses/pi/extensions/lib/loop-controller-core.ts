/**
 * Hermes-Style Loop Controller Core
 */

export const MAX_ITERATIONS_HARD_CAP = 10;
export const CONSECUTIVE_FAILURES_ABORT_THRESHOLD = 5;

const MAX_REGEX_PATTERN_LENGTH = 512;
const MAX_EVAL_CACHE_SIZE = 64;

const INTERVAL_MS_RE = /^(\d+)\s*ms$/;
const INTERVAL_S_RE = /^(\d+)\s*s(?:ec(?:ond)?s?)?$/;
const INTERVAL_M_RE = /^(\d+)\s*m(?:in(?:ute)?s?)?$/;
const INTERVAL_H_RE = /^(\d+)\s*h(?:our?s?)?$/;
const DIGITS_ONLY_RE = /^\d+$/;

const PREFIX_EXIT_RE = /^exit:/i;
const PREFIX_CONTAINS_RE = /^contains:/i;
const PREFIX_REGEX_RE = /^regex:/i;
const PREFIX_EVAL_RE = /^eval:/i;
const PREFIX_JUDGE_RE = /^judge:/i;

const NESTED_QUANTIFIER_RE = /\((?:[^()\\+*]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/;

const JUDGE_SUCCESS_RE = /\b(?:pass|success|ok|complet)/i;
const JUDGE_NEGATED_SUCCESS_RE = /\b(?:not|no|never|did\s+not|didn'?t|failed\s+to)\s+(?:pass|succeed|success|ok|complet)/i;
const JUDGE_ZERO_PASSED_RE = /\b0\s+passed\b/i;
const JUDGE_NEGATIVE_PREFIX_RE = /\b(?:incomplet|unsuccessful)\w*/i;
const JUDGE_UNNEGATED_FAILURE_RE = /(?<!\b(?:0|no|zero)\s+)\bfailed\b/i;

type EvalPredicateFn = (output: string, exitCode: number) => boolean;
const evalPredicateCache = new Map<string, EvalPredicateFn>();

function validateRegexPattern(pattern: string): string | null {
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    return `Regex pattern exceeds max length (${MAX_REGEX_PATTERN_LENGTH})`;
  }
  if (NESTED_QUANTIFIER_RE.test(pattern)) {
    return "Regex pattern contains disallowed nested quantifiers";
  }
  return null;
}

function getCompiledEvalPredicate(expr: string): EvalPredicateFn {
  const cached = evalPredicateCache.get(expr);
  if (cached) {
    evalPredicateCache.delete(expr);
    evalPredicateCache.set(expr, cached);
    return cached;
  }
  const fn = new Function("output", "exitCode", "return Boolean(" + expr + ");") as EvalPredicateFn;
  if (evalPredicateCache.size >= MAX_EVAL_CACHE_SIZE) {
    const oldestKey = evalPredicateCache.keys().next().value;
    if (oldestKey !== undefined) {
      evalPredicateCache.delete(oldestKey);
    }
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

  const msMatch = INTERVAL_MS_RE.exec(trimmed);
  if (msMatch && msMatch[1]) {
    const val = parseInt(msMatch[1], 10);
    return val > 0 ? val : null;
  }

  const sMatch = INTERVAL_S_RE.exec(trimmed);
  if (sMatch && sMatch[1]) {
    const val = parseInt(sMatch[1], 10);
    return val > 0 ? val * 1000 : null;
  }

  const mMatch = INTERVAL_M_RE.exec(trimmed);
  if (mMatch && mMatch[1]) {
    const val = parseInt(mMatch[1], 10);
    return val > 0 ? val * 60 * 1000 : null;
  }

  const hMatch = INTERVAL_H_RE.exec(trimmed);
  if (hMatch && hMatch[1]) {
    const val = parseInt(hMatch[1], 10);
    return val > 0 ? val * 3600 * 1000 : null;
  }

  if (DIGITS_ONLY_RE.test(trimmed)) {
    const val = parseInt(trimmed, 10);
    return val > 0 ? val : null;
  }

  return null;
}

export const parseIntervalMs = parseInterval;

export function parseGoalCondition(raw: string): GoalCondition {
  if (!raw || typeof raw !== "string") {
    throw new Error("Goal condition string cannot be empty");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Goal condition string cannot be empty");
  }

  if (PREFIX_EXIT_RE.test(trimmed)) {
    const codeStr = trimmed.slice("exit:".length).trim();
    if (!DIGITS_ONLY_RE.test(codeStr)) {
      throw new Error(`Invalid exit condition "${trimmed}"; expected exit:<non-negative integer>`);
    }
    return { type: "exit", raw: trimmed, targetCode: parseInt(codeStr, 10) };
  }

  if (PREFIX_CONTAINS_RE.test(trimmed)) {
    const val = trimmed.slice("contains:".length).trim();
    if (!val) throw new Error("contains: condition requires a non-empty pattern");
    return { type: "contains", raw: trimmed, pattern: val };
  }

  if (PREFIX_REGEX_RE.test(trimmed)) {
    const val = trimmed.slice("regex:".length).trim();
    if (!val) throw new Error("regex: condition requires a non-empty pattern");
    const validationErr = validateRegexPattern(val);
    if (validationErr) throw new Error(validationErr);
    try {
      const reg = new RegExp(val);
      return { type: "regex", raw: trimmed, pattern: reg };
    } catch (e: any) {
      throw new Error("Invalid regex in goal condition: " + e.message);
    }
  }

  if (PREFIX_EVAL_RE.test(trimmed)) {
    const expr = trimmed.slice("eval:".length).trim();
    if (!expr) throw new Error("eval: condition requires a non-empty expression");
    return { type: "eval", raw: trimmed, expr };
  }

  if (PREFIX_JUDGE_RE.test(trimmed)) {
    const prompt = trimmed.slice("judge:".length).trim();
    if (!prompt) throw new Error("judge: condition requires a non-empty prompt");
    return { type: "judge", raw: trimmed, judgePrompt: prompt };
  }

  return { type: "contains", raw: trimmed, pattern: trimmed };
}

export function evaluateGoalPredicate(
  predicate: string | GoalCondition,
  result: { output?: string; exitCode?: number } | string,
  exitCode?: number
): boolean {
  let condition: GoalCondition;
  if (typeof predicate === "string") {
    condition = parseGoalCondition(predicate);
  } else {
    condition = predicate;
  }

  let outputText = "";
  let actualExitCode = exitCode !== undefined ? exitCode : 0;

  if (typeof result === "string") {
    outputText = result;
  } else if (result && typeof result === "object") {
    outputText = result.output || "";
    if (result.exitCode !== undefined) {
      actualExitCode = result.exitCode;
    }
  }

  switch (condition.type) {
    case "exit":
      return actualExitCode === condition.targetCode;
    case "contains":
      if (!condition.pattern) return false;
      return outputText.includes(String(condition.pattern));
    case "regex": {
      if (!condition.pattern) return false;
      // A GoalCondition can be constructed directly (not via parseGoalCondition,
      // which already validates), so an invalid or unsafe pattern string must not
      // crash the loop tick. Match the `eval` case: treat as unsatisfied.
      let reg: RegExp;
      if (typeof condition.pattern === "string") {
        if (validateRegexPattern(condition.pattern) !== null) return false;
        try {
          reg = new RegExp(condition.pattern);
        } catch {
          return false;
        }
      } else {
        reg = condition.pattern;
      }
      if (reg.global || reg.sticky) {
        reg.lastIndex = 0;
      }
      return reg.test(outputText);
    }
    case "eval":
      if (!condition.expr) return false;
      try {
        const fn = getCompiledEvalPredicate(condition.expr);
        return fn(outputText, actualExitCode);
      } catch {
        return false;
      }
    case "judge": {
      // Negation-aware, word-boundary-anchored success detection. Rejects
      // negated success ("not passed", "0 passed", "incomplete") and unnegated
      // failures ("tests failed, step 1 complete") while allowing zero-failure
      // summaries like "15 passed, 0 failed".
      if (
        JUDGE_NEGATED_SUCCESS_RE.test(outputText) ||
        JUDGE_ZERO_PASSED_RE.test(outputText) ||
        JUDGE_NEGATIVE_PREFIX_RE.test(outputText) ||
        JUDGE_UNNEGATED_FAILURE_RE.test(outputText)
      ) {
        return false;
      }
      return JUDGE_SUCCESS_RE.test(outputText);
    }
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

/**
 * LoopController manages interval loops and goal iterations.
 */
export class LoopController {
  private state: LoopState | null = null;
  private timerHandle: any = null;

  getState(): LoopState | null {
    return this.state ? { ...this.state } : null;
  }

  getStatus(): LoopStatus | null {
    return this.state ? this.state.status : null;
  }

  getId(): string | null {
    return this.state ? this.state.id : null;
  }

  startIntervalLoop(options: {
    id?: string;
    prompt: string;
    intervalMs: number;
    maxIterations?: number;
  }): LoopState {
    this.stop();

    const maxIterations = clampMaxIterations(options.maxIterations, MAX_ITERATIONS_HARD_CAP);
    this.state = {
      id: options.id || nextLoopId("loop"),
      mode: "interval",
      prompt: options.prompt,
      intervalMs: options.intervalMs,
      iteration: 0,
      maxIterations,
      consecutiveFailures: 0,
      status: "RUNNING",
      startedAt: Date.now(),
    };

    return { ...this.state };
  }

  startGoalLoop(options: {
    id?: string;
    prompt: string;
    condition: string | GoalCondition;
    maxIterations?: number;
    fresh?: boolean;
  }): LoopState {
    this.stop();

    const condition =
      typeof options.condition === "string"
        ? parseGoalCondition(options.condition)
        : options.condition;

    const maxIterations = clampMaxIterations(options.maxIterations, 5);

    this.state = {
      id: options.id || nextLoopId("goal"),
      mode: "goal",
      prompt: options.prompt,
      condition,
      ...(options.fresh ? { fresh: true } : {}),
      iteration: 0,
      maxIterations,
      consecutiveFailures: 0,
      status: "RUNNING",
      startedAt: Date.now(),
    };

    return { ...this.state };
  }

  recordGoalAttempt(result: { output: string; exitCode?: number }): {
    satisfied: boolean;
    continueLoop: boolean;
    state: LoopState;
  } {
    if (!this.state || this.state.mode !== "goal" || this.state.status !== "RUNNING") {
      throw new Error("No active goal loop running");
    }

    this.state.iteration++;
    this.state.lastOutput = result.output;
    this.state.lastExitCode = result.exitCode;

    const satisfied = evaluateGoalPredicate(this.state.condition!, result);

    if (satisfied) {
      this.state.status = "SATISFIED";
      this.state.consecutiveFailures = 0;
      this.state.completedAt = Date.now();
      return { satisfied: true, continueLoop: false, state: { ...this.state } };
    }

    this.state.consecutiveFailures++;

    if (this.state.consecutiveFailures >= CONSECUTIVE_FAILURES_ABORT_THRESHOLD) {
      this.state.status = "FAILED";
      this.state.failureReason = "Auto-aborted: " + this.state.consecutiveFailures + " consecutive failures";
      this.state.completedAt = Date.now();
      return { satisfied: false, continueLoop: false, state: { ...this.state } };
    }

    if (this.state.iteration >= this.state.maxIterations) {
      this.state.status = "EXHAUSTED";
      this.state.failureReason = "Max iterations (" + this.state.maxIterations + ") exceeded without satisfying goal";
      this.state.completedAt = Date.now();
      return { satisfied: false, continueLoop: false, state: { ...this.state } };
    }

    return { satisfied: false, continueLoop: true, state: { ...this.state } };
  }

  recordFailure(reason?: string): { autoAborted: boolean; state: LoopState } {
    if (!this.state || this.state.status !== "RUNNING") {
      throw new Error("No active loop running");
    }

    this.state.consecutiveFailures++;
    if (this.state.consecutiveFailures >= CONSECUTIVE_FAILURES_ABORT_THRESHOLD) {
      this.state.status = "FAILED";
      this.state.failureReason = reason || "Auto-aborted: " + this.state.consecutiveFailures + " consecutive failures";
      this.state.completedAt = Date.now();
      this.clearTimer();
      return { autoAborted: true, state: { ...this.state } };
    }

    return { autoAborted: false, state: { ...this.state } };
  }

  recordSuccess(): void {
    if (this.state) {
      this.state.consecutiveFailures = 0;
    }
  }

  stop(): LoopState | null {
    this.clearTimer();
    if (this.state && this.state.status === "RUNNING") {
      this.state.status = "STOPPED";
      this.state.completedAt = Date.now();
      return { ...this.state };
    }
    return this.state ? { ...this.state } : null;
  }

  private clearTimer(): void {
    if (this.timerHandle) {
      clearInterval(this.timerHandle);
      clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
  }
}

export class LoopControllerRegistry {
  private loops = new Map<string, LoopController>();

  /** `/loop` status keeps the newest stopped entries; older ones are dropped on register. */
  private static readonly MAX_STOPPED_LOOPS = 8;

  private pruneStoppedLoops(keep: number = LoopControllerRegistry.MAX_STOPPED_LOOPS): void {
    const stopped: string[] = [];
    for (const [id, ctrl] of this.loops) {
      if (ctrl.getStatus() !== "RUNNING") stopped.push(id);
    }
    for (let i = 0; i < stopped.length - keep; i++) {
      this.loops.delete(stopped[i]);
    }
  }

  registerLoop(stateOrCtrl: LoopController | LoopState): LoopController {
    this.pruneStoppedLoops();
    if (stateOrCtrl instanceof LoopController) {
      const id = stateOrCtrl.getId() || "loop-" + Date.now();
      this.loops.set(id, stateOrCtrl);
      return stateOrCtrl;
    } else {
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
  }

  getLoop(id: string): LoopState | undefined {
    return this.loops.get(id)?.getState() || undefined;
  }

  getController(id: string): LoopController | undefined {
    return this.loops.get(id);
  }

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
    if (ctrl) {
      ctrl.stop();
      return true;
    }
    return false;
  }

  stopAll(): number {
    let count = 0;
    for (const ctrl of this.loops.values()) {
      if (ctrl.getStatus() === "RUNNING") {
        ctrl.stop();
        count++;
      }
    }
    return count;
  }
}
