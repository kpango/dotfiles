/**
 * Reasoning Token Preservation & Overthinking Prevention Core
 *
 * Provides DeepSeekHarness-style thinking token preservation across multi-turn
 * tool execution loops, token budget compaction, and circular reasoning loop detection.
 */

export interface ReasoningPreservationConfig {
  maxReasoningTokens: number;
  loopDetectionWindow: number;
  compressionThreshold: number;
  targetSummaryTokens?: number;
  maxTurns?: number;
  maxTotalBytes?: number;
}

export const DEFAULT_REASONING_CONFIG: ReasoningPreservationConfig = {
  maxReasoningTokens: 16384,
  loopDetectionWindow: 3,
  compressionThreshold: 12288,
  targetSummaryTokens: 1024,
  maxTurns: 64,
  maxTotalBytes: 256 * 1024,
};

export type ReasoningEnvelopeProvider =
  | "anthropic"
  | "gemini"
  | "openai-responses"
  | "deepseek"
  | "openrouter";

export interface OpaqueReasoningEnvelope {
  readonly provider: ReasoningEnvelopeProvider;
  readonly originModel?: string;
  readonly blocks: readonly unknown[];
}

export interface ExtractedThinking {
  thinking: string;
  visibleText: string;
  answer: string; // alias for visibleText for backward/spec compatibility
  hasUnclosedTag: boolean;
}

export interface PreservedTurnContext {
  turnId: string;
  rawReasoningText: string;
  preservedText: string;
  tokenEstimate: number;
  isLoopDetected: boolean;
  isCompressed: boolean;
  hasToolCall: boolean;
  timestamp: number;
  readonly opaqueEnvelope?: OpaqueReasoningEnvelope;
}

/**
 * Estimate token count using standard heuristic (~4 chars/token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Collapse 3+ consecutive newlines (including whitespace-only blank lines) into a single blank line.
 */
function collapseExcessBlankLines(text: string): string {
  return text.replace(/(?:\r?\n[ \t]*){3,}/g, "\n\n");
}

function isThinkWordAt(text: string, start: number): boolean {
  return (
    (text.charCodeAt(start) | 32) === 116 && // t
    (text.charCodeAt(start + 1) | 32) === 104 && // h
    (text.charCodeAt(start + 2) | 32) === 105 && // i
    (text.charCodeAt(start + 3) | 32) === 110 && // n
    (text.charCodeAt(start + 4) | 32) === 107 // k
  );
}

function isOpenThinkTagAt(text: string, idx: number): boolean {
  return idx + 7 <= text.length && text.charCodeAt(idx + 6) === 62 && isThinkWordAt(text, idx + 1);
}

function isCloseThinkTagAt(text: string, idx: number): boolean {
  return (
    idx + 8 <= text.length &&
    text.charCodeAt(idx + 1) === 47 &&
    text.charCodeAt(idx + 7) === 62 &&
    isThinkWordAt(text, idx + 2)
  );
}

/**
 * Extract <think>...</think> blocks from message content using single-pass indexOf scanning.
 * Handles case-insensitive <THINK> and unclosed <think> tags without matching <thinking>.
 */
export function extractThinkingBlocks(text: string): ExtractedThinking {
  if (!text) {
    return { thinking: "", visibleText: "", answer: "", hasUnclosedTag: false };
  }

  let searchFrom = 0;
  let openIdx = -1;
  while (searchFrom < text.length) {
    const lt = text.indexOf("<", searchFrom);
    if (lt === -1) break;
    if (isOpenThinkTagAt(text, lt)) {
      openIdx = lt;
      break;
    }
    searchFrom = lt + 1;
  }

  if (openIdx === -1) {
    const cleaned = collapseExcessBlankLines(text).trim();
    return { thinking: "", visibleText: cleaned, answer: cleaned, hasUnclosedTag: false };
  }

  const thinkBlocks: string[] = [];
  const visibleParts: string[] = [];
  let cursor = 0;
  let hasUnclosedTag = false;

  while (openIdx !== -1) {
    if (openIdx > cursor) {
      visibleParts.push(text.slice(cursor, openIdx));
    }

    const contentStart = openIdx + 7;
    let closeSearch = contentStart;
    let closeIdx = -1;
    while (closeSearch < text.length) {
      const lt = text.indexOf("<", closeSearch);
      if (lt === -1) break;
      if (isCloseThinkTagAt(text, lt)) {
        closeIdx = lt;
        break;
      }
      closeSearch = lt + 1;
    }

    if (closeIdx === -1) {
      thinkBlocks.push(text.slice(contentStart).trim());
      hasUnclosedTag = true;
      cursor = text.length;
      break;
    }

    thinkBlocks.push(text.slice(contentStart, closeIdx).trim());
    cursor = closeIdx + 8;

    openIdx = -1;
    let nextSearch = cursor;
    while (nextSearch < text.length) {
      const lt = text.indexOf("<", nextSearch);
      if (lt === -1) break;
      if (isOpenThinkTagAt(text, lt)) {
        openIdx = lt;
        break;
      }
      nextSearch = lt + 1;
    }
  }

  if (cursor < text.length) {
    visibleParts.push(text.slice(cursor));
  }

  const thinking = collapseExcessBlankLines(thinkBlocks.filter(Boolean).join("\n\n")).trim();
  const cleanedVisible = collapseExcessBlankLines(visibleParts.join("")).trim();

  return {
    thinking,
    visibleText: cleanedVisible,
    answer: cleanedVisible,
    hasUnclosedTag,
  };
}

/**
 * Alias conforming to spec miner specification.
 */
export function extractReasoningBlocks(text: string): { thinking: string; answer: string } {
  const res = extractThinkingBlocks(text);
  return {
    thinking: res.thinking,
    answer: res.visibleText,
  };
}

const RECHECK_STALL_RE =
  /\b(?:double[- ]?check|re-?(?:check|verify|read|examine|inspect|evaluate|think|consider|confirm)|(?:check|verify|look|read|think)\s+(?:this|that|it|everything)?\s*again|once\s+more|one\s+more\s+time|on\s+second\s+thought|second[- ]?guess|(?:wait|hold\s+on)\b[^.!?\n]{0,40}\b(?:let\s+me|should\s+i|am\s+i|maybe|might|could|check|verify|sure|missed)|(?:might|may|could)\s+have\s+missed|just\s+to\s+be\s+(?:sure|certain)|let\s+me\s+(?:make\s+sure|be\s+sure|reconsider)|(?:not|never|hardly)\s+(?:totally\s+|completely\s+)?sure|(?:am\s+i|is\s+this|are\s+we)\s+(?:really\s+)?(?:sure|certain|missing))\b/i;

/**
 * Normalize a line for repetition and loop detection.
 */
function normalizeReasoningLine(line: string): string {
  return line
    .toLowerCase()
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function collectFourGrams(normalized: string): Set<string> {
  const words = normalized.split(/\s+/).filter(Boolean);
  const ngrams = new Set<string>();
  for (let i = 0; i <= words.length - 4; i++) {
    ngrams.add(`${words[i]} ${words[i + 1]} ${words[i + 2]} ${words[i + 3]}`);
  }
  return ngrams;
}

/**
 * Detect circular reasoning loops across historical turns.
 * Checks for repeating lines, re-check/self-doubt stalls, or repeating 4-grams across turns.
 */
export function detectReasoningLoops(
  reasoningHistory: string[],
  windowSize = 3
): boolean {
  if (!reasoningHistory || windowSize < 1 || reasoningHistory.length < windowSize) {
    return false;
  }

  const start = reasoningHistory.length - windowSize;

  // 1. Check exact or near-exact identical reasoning across all turns in window
  const normalizedTurns: string[] = new Array(windowSize);
  let allSameOrContained = true;
  let firstTurn = "";
  for (let i = 0; i < windowSize; i++) {
    const norm = normalizeReasoningLine(reasoningHistory[start + i] ?? "");
    normalizedTurns[i] = norm;
    if (i === 0) {
      firstTurn = norm;
      if (firstTurn.length <= 20) allSameOrContained = false;
    } else if (allSameOrContained) {
      if (norm.length <= 20 || (norm !== firstTurn && !norm.includes(firstTurn) && !firstTurn.includes(norm))) {
        allSameOrContained = false;
      }
    }
  }
  if (firstTurn && allSameOrContained) {
    return true;
  }

  // 2. Line-level overlap across turns (indexOf scan avoids full split arrays)
  let commonLines: Set<string> | null = null;
  let lineOverlapPossible = true;
  for (let i = 0; i < windowSize; i++) {
    const raw = reasoningHistory[start + i] ?? "";
    const turnSet = new Set<string>();
    let lineStart = 0;
    while (lineStart <= raw.length) {
      const nl = raw.indexOf("\n", lineStart);
      const end = nl === -1 ? raw.length : nl;
      const norm = normalizeReasoningLine(raw.slice(lineStart, end));
      if (norm.length > 15) {
        if (commonLines === null || commonLines.has(norm)) {
          turnSet.add(norm);
        }
      }
      if (nl === -1) break;
      lineStart = nl + 1;
    }
    if (turnSet.size < 2) {
      lineOverlapPossible = false;
      break;
    }
    commonLines = turnSet;
  }
  if (lineOverlapPossible && commonLines !== null && commonLines.size >= 2) {
    return true;
  }

  // 3. Re-check / self-doubt stall detection across all turns in window
  if (windowSize >= 2) {
    let allRecheck = true;
    for (let i = 0; i < windowSize; i++) {
      if (!RECHECK_STALL_RE.test(reasoningHistory[start + i] ?? "")) {
        allRecheck = false;
        break;
      }
    }
    if (allRecheck) {
      return true;
    }
  }

  // 4. Repeating 4-grams across all turns in window (narrowing intersection turn-by-turn)
  let commonNgrams = collectFourGrams(normalizedTurns[0] ?? "");
  if (commonNgrams.size < 3) {
    return false;
  }
  for (let i = 1; i < windowSize; i++) {
    const words = (normalizedTurns[i] ?? "").split(/\s+/).filter(Boolean);
    if (words.length < 6) {
      return false;
    }
    const nextCommon = new Set<string>();
    for (let j = 0; j <= words.length - 4; j++) {
      const ng = `${words[j]} ${words[j + 1]} ${words[j + 2]} ${words[j + 3]}`;
      if (commonNgrams.has(ng)) {
        nextCommon.add(ng);
      }
    }
    if (nextCommon.size < 3) {
      return false;
    }
    commonNgrams = nextCommon;
  }

  return commonNgrams.size >= 3;
}

export const LOOP_BREAKER_DIRECTIVE =
  "[Loop Breaker: Reasoning loop detected. Take decisive action immediately]";

const DEDUCTION_PATTERN_RE =
  /^(?:therefore|because|conclusion|hypothesis|step|plan|need to|must|found|deduce|summary|note|key):/i;

/**
 * Compress reasoning trace into a compact <think-summary> block.
 */
export function compressReasoningTrace(fullTrace: string, targetTokenLimit = 1024): string {
  if (!fullTrace || !fullTrace.trim() || targetTokenLimit <= 0) return "";

  const lines: string[] = [];
  let lineStart = 0;
  while (lineStart <= fullTrace.length) {
    const nl = fullTrace.indexOf("\n", lineStart);
    const end = nl === -1 ? fullTrace.length : nl;
    const trimmed = fullTrace.slice(lineStart, end).trim();
    if (trimmed) lines.push(trimmed);
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  if (lines.length === 0) return "";

  // Filter and deduplicate key deduction points (deductions, hypotheses, plans, conclusions)
  const keyLines: string[] = [];
  const seenKeys = new Set<string>();
  for (const line of lines) {
    if (DEDUCTION_PATTERN_RE.test(line) || line.startsWith("-") || line.startsWith("*")) {
      if (!seenKeys.has(line)) {
        seenKeys.add(line);
        keyLines.push(line);
      }
    }
  }

  // If no patterned lines, select head and tail lines
  let summaryBody = "";
  if (keyLines.length >= 2) {
    summaryBody = keyLines.slice(0, 10).join("\n");
  } else if (lines.length > 6) {
    summaryBody = [...lines.slice(0, 3), "... [intermediate reasoning pruned] ...", ...lines.slice(-3)].join("\n");
  } else {
    summaryBody = lines.join("\n");
  }

  // Enforce the caller-supplied token budget strictly (body.length <= limit*4 & tokens <= limit).
  const maxChars = Math.floor(targetTokenLimit) * 4;
  if (maxChars <= 0) return "";
  if (summaryBody.length > maxChars) {
    const marker = "\n... [truncated to token budget] ...";
    if (maxChars > marker.length + 8) {
      const keep = maxChars - marker.length;
      summaryBody = summaryBody.slice(0, keep).trimEnd() + marker;
    } else {
      summaryBody = summaryBody.slice(0, maxChars).trimEnd();
    }
  }

  summaryBody = collapseExcessBlankLines(summaryBody).trim();
  if (summaryBody.length > maxChars) {
    summaryBody = summaryBody.slice(0, maxChars).trimEnd();
  }
  if (!summaryBody) return "";

  const approxTokens = estimateTokens(summaryBody);
  return `<think-summary tokens="${approxTokens}">\n${summaryBody}\n</think-summary>`;
}

function hasNonEmptyString(val: unknown): boolean {
  return typeof val === "string" && val.trim().length > 0;
}

function isValidProviderOpaqueBlock(block: unknown, provider: string): boolean {
  if (block === null || typeof block !== "object" || Array.isArray(block)) {
    return false;
  }
  const b = block as Record<string, unknown>;
  switch (provider) {
    case "anthropic": {
      if (b.type === "redacted_thinking") {
        return hasNonEmptyString(b.data);
      }
      return (
        hasNonEmptyString(b.signature) &&
        (hasNonEmptyString(b.thinking) || hasNonEmptyString(b.text) || hasNonEmptyString(b.data))
      );
    }
    case "gemini": {
      const hasSig = hasNonEmptyString(b.thoughtSignature) || hasNonEmptyString(b.signature);
      if (!hasSig) return false;
      if (typeof b.text === "string" && !hasNonEmptyString(b.text) && !hasNonEmptyString(b.data)) {
        return false;
      }
      if (typeof b.thinking === "string" && !hasNonEmptyString(b.thinking) && !hasNonEmptyString(b.data)) {
        return false;
      }
      return true;
    }
    case "openai-responses":
      return (
        hasNonEmptyString(b.encrypted_content) ||
        hasNonEmptyString(b.signature) ||
        hasNonEmptyString(b.data)
      );
    case "deepseek": {
      if ("signature" in b && b.signature !== undefined && !hasNonEmptyString(b.signature)) {
        return false;
      }
      return (
        hasNonEmptyString(b.reasoning_content) ||
        hasNonEmptyString(b.thinking) ||
        hasNonEmptyString(b.text) ||
        hasNonEmptyString(b.data)
      );
    }
    case "openrouter": {
      if (b.type === "thinking") {
        return hasNonEmptyString(b.signature) && (hasNonEmptyString(b.thinking) || hasNonEmptyString(b.text));
      }
      if (b.type === "redacted_thinking" || b.type === "reasoning.encrypted") {
        return hasNonEmptyString(b.data) || hasNonEmptyString(b.encrypted_content);
      }
      if ("signature" in b && b.signature !== undefined && !hasNonEmptyString(b.signature)) {
        return false;
      }
      if ("thoughtSignature" in b && b.thoughtSignature !== undefined && !hasNonEmptyString(b.thoughtSignature)) {
        return false;
      }
      return (
        hasNonEmptyString(b.data) ||
        hasNonEmptyString(b.encrypted_content) ||
        hasNonEmptyString(b.reasoning_content) ||
        hasNonEmptyString(b.reasoning) ||
        hasNonEmptyString(b.thinking) ||
        hasNonEmptyString(b.text)
      );
    }
    default:
      return false;
  }
}

/**
 * Sanitize preserved turns before sending to a target provider/model.
 * Drops foreign opaqueEnvelope on cross-provider failover while preserving
 * <think-summary> plaintext fallback and filtering empty/unsigned blocks.
 */
export function sanitizeReasoningForProvider(
  turns: readonly PreservedTurnContext[],
  targetProvider: ReasoningEnvelopeProvider | string,
  targetModel?: string,
): PreservedTurnContext[] {
  const normalizedTarget = String(targetProvider).trim().toLowerCase();
  const targetVendor =
    normalizedTarget === "openrouter" && targetModel && targetModel.includes("/")
      ? targetModel.split("/")[0]?.trim().toLowerCase() ?? ""
      : "";

  return turns.map((turn) => {
    const { opaqueEnvelope, ...base } = turn;
    if (!opaqueEnvelope) {
      return { ...base };
    }

    const envProvider = String(opaqueEnvelope.provider).trim().toLowerCase();
    if (envProvider !== normalizedTarget) {
      return { ...base };
    }

    if (
      normalizedTarget === "openrouter" &&
      targetVendor &&
      opaqueEnvelope.originModel &&
      opaqueEnvelope.originModel.includes("/")
    ) {
      const originVendor = opaqueEnvelope.originModel.split("/")[0]?.trim().toLowerCase() ?? "";
      if (originVendor && originVendor !== targetVendor) {
        return { ...base };
      }
    }

    const filteredBlocks = Array.isArray(opaqueEnvelope.blocks)
      ? opaqueEnvelope.blocks.filter((blk) => isValidProviderOpaqueBlock(blk, normalizedTarget))
      : [];

    if (filteredBlocks.length === 0) {
      return { ...base };
    }

    const nextEnvelope: OpaqueReasoningEnvelope = Object.freeze({
      provider: opaqueEnvelope.provider,
      ...(opaqueEnvelope.originModel !== undefined ? { originModel: opaqueEnvelope.originModel } : {}),
      blocks: Object.freeze([...filteredBlocks]),
    });

    return {
      ...base,
      opaqueEnvelope: nextEnvelope,
    };
  });
}

/**
 * Process single turn reasoning in context of prior turns.
 */
export function processTurnReasoning(
  turnInput: string,
  history: PreservedTurnContext[],
  config: Partial<ReasoningPreservationConfig> = {}
): PreservedTurnContext {
  const conf: ReasoningPreservationConfig = { ...DEFAULT_REASONING_CONFIG, ...config };
  const extracted = extractThinkingBlocks(turnInput);
  const reasoningText = extracted.thinking;
  const tokenEstimate = estimateTokens(reasoningText);

  // Check reasoning loop across recent turns without tool calls
  const recentNoToolTurns: string[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const turn = history[i];
    if (turn && !turn.hasToolCall && turn.rawReasoningText) {
      recentNoToolTurns.unshift(turn.rawReasoningText);
    } else {
      break;
    }
  }
  if (reasoningText) {
    recentNoToolTurns.push(reasoningText);
  }

  const isLoopDetected = detectReasoningLoops(recentNoToolTurns, conf.loopDetectionWindow);

  return {
    turnId: `turn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    rawReasoningText: reasoningText,
    preservedText: reasoningText,
    tokenEstimate,
    isLoopDetected,
    isCompressed: false,
    hasToolCall: false,
    timestamp: Date.now(),
  };
}

function estimateTurnBytes(turn: PreservedTurnContext): number {
  let bytes = Buffer.byteLength(turn.preservedText, "utf8");
  if (turn.opaqueEnvelope) {
    try {
      bytes += Buffer.byteLength(JSON.stringify(turn.opaqueEnvelope), "utf8");
    } catch {
      // ignore non-serializable opaque blocks
    }
  }
  return bytes;
}

/**
 * Ring buffer and context manager for multi-turn reasoning preservation.
 */
export class ReasoningPreserverRingBuffer {
  private turns: PreservedTurnContext[] = [];
  private readonly config: ReasoningPreservationConfig;

  constructor(config: Partial<ReasoningPreservationConfig> = {}) {
    this.config = { ...DEFAULT_REASONING_CONFIG, ...config };
  }

  /**
   * Record reasoning from a turn.
   */
  public recordTurn(turnContent: string, hasToolCall = false, turnId?: string): PreservedTurnContext {
    const context = processTurnReasoning(turnContent, this.turns, this.config);
    if (turnId) {
      context.turnId = turnId;
    }
    context.hasToolCall = hasToolCall;

    this.turns.push(context);
    this.compactIfNeeded();
    this.evictIfNeeded();
    return context;
  }

  private evictIfNeeded(): void {
    const maxTurns = this.config.maxTurns ?? DEFAULT_REASONING_CONFIG.maxTurns ?? 64;
    if (maxTurns > 0 && this.turns.length > maxTurns) {
      this.turns.splice(0, this.turns.length - maxTurns);
    }

    const maxTotalBytes = this.config.maxTotalBytes ?? DEFAULT_REASONING_CONFIG.maxTotalBytes ?? 256 * 1024;
    if (maxTotalBytes > 0 && this.turns.length > 1) {
      let totalBytes = this.getTotalBytes();
      while (this.turns.length > 1 && totalBytes > maxTotalBytes) {
        const evicted = this.turns.shift();
        if (!evicted) break;
        totalBytes -= estimateTurnBytes(evicted);
      }
    }
  }

  /**
   * Mark that the current active turn executed a tool call.
   */
  public markToolCallOnCurrentTurn(): void {
    const last = this.turns[this.turns.length - 1];
    if (last) {
      last.hasToolCall = true;
    }
  }

  /**
   * Check if accumulated tokens exceed budget and compact older turns into <think-summary>.
   */
  public compactIfNeeded(): boolean {
    const totalTokens = this.getTotalTokens();
    if (totalTokens <= this.config.maxReasoningTokens) {
      return false;
    }

    // Retain full reasoning for the most recent 1-2 turns, compact older turns
    let compactedAny = false;
    const turnsToKeep = Math.min(2, this.turns.length);
    const compactableEnd = this.turns.length - turnsToKeep;

    for (let i = 0; i < compactableEnd; i++) {
      const turn = this.turns[i];
      if (turn && !turn.isCompressed && turn.rawReasoningText) {
        const compressed = compressReasoningTrace(turn.rawReasoningText, this.config.targetSummaryTokens);
        turn.preservedText = compressed;
        turn.tokenEstimate = estimateTokens(compressed);
        turn.isCompressed = true;
        compactedAny = true;

        if (this.getTotalTokens() <= this.config.compressionThreshold) {
          break;
        }
      }
    }

    return compactedAny;
  }

  /**
   * Get total estimated tokens across all preserved turns.
   */
  public getTotalTokens(): number {
    return this.turns.reduce((sum, t) => sum + t.tokenEstimate, 0);
  }

  /**
   * Get total preserved bytes across all turns in the ring buffer.
   */
  public getTotalBytes(): number {
    return this.turns.reduce((sum, t) => sum + estimateTurnBytes(t), 0);
  }

  /**
   * Returns whether any reasoning loop is currently detected in recent turns.
   */
  public isLoopActive(): boolean {
    const last = this.turns[this.turns.length - 1];
    return Boolean(last?.isLoopDetected);
  }

  /**
   * Check if there is any preserved context available.
   */
  public hasPreservedContext(): boolean {
    return this.turns.some((t) => Boolean(t.preservedText));
  }

  /**
   * Format all preserved reasoning into an injection block for next model turn.
   */
  public formatContextForPrompt(): string {
    if (this.turns.length === 0) return "";

    const blocks: string[] = [];

    // Loop breaker warning if circular reasoning detected
    if (this.isLoopActive()) {
      blocks.push(LOOP_BREAKER_DIRECTIVE);
    }

    const preservedTraces = this.turns
      .filter((t) => Boolean(t.preservedText && t.preservedText.trim()))
      .map((t, idx) => `[Turn ${idx + 1} Reasoning]\n${collapseExcessBlankLines(t.preservedText).trim()}`);

    if (preservedTraces.length > 0) {
      blocks.push(
        `[PRESERVED REASONING CONTEXT]\n${preservedTraces.join("\n\n")}\n[END REASONING CONTEXT]`
      );
    }

    return collapseExcessBlankLines(blocks.join("\n\n"));
  }

  /**
   * Get historical turn contexts.
   */
  public getTurns(): PreservedTurnContext[] {
    return [...this.turns];
  }

  /**
   * Clear all preserved context.
   */
  public clear(): void {
    this.turns = [];
  }

  /**
   * Count of recorded turns.
   */
  public size(): number {
    return this.turns.length;
  }
}
