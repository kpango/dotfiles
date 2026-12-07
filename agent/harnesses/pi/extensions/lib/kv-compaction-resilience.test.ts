/**
 * KV-cache & compaction resilience tests (HEAD-invariant + Lane C).
 *
 * Verifies:
 * 1. `before_agent_start` handlers across extensions never mutate `systemPrompt`
 *    (preserving prefix KV-cache invariance).
 * 2. `auto-memory` enforces `MAX_MEMORY_SECTION_BYTES = 4096` in UTF-8 bytes
 *    without splitting multi-byte chars and skips `- (No memories recorded yet)` placeholders.
 * 3. `guard-hub` deduplicates consecutive identical advisories in `pendingTurnAdvisories`
 *    on both push and drain.
 * 4. `session-journal` locates line boundaries on `Buffer` (`0x0a`) so corrupt UTF-8
 *    or incomplete trailing lines never overshoot `stat.size`.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import autoMemory, { MAX_MEMORY_SECTION_BYTES, MEMORY_CONTEXT_NOTICE } from "../../../../hooks/pi/auto-memory";
import guardHub, { drainTurnAdvisories, pushTurnAdvisory } from "../guard-hub";
import contextHub from "../context-hub";
import evolutionHub from "../evolution-hub";
import modelHub from "../model-hub";
import solPi from "../sol-pi";
import { ImmutableLcmStore, type LcmRecord, type LcmSearchHit } from "./lcm-core";
import { computeIdempotencyKey, computeParamsHash, SessionJournal } from "./session-journal-core";

function createPiHarness() {
  const handlers: Record<string, Array<(...args: any[]) => Promise<any>>> = {};
  const pi: any = {
    on(event: string, fn: (...args: any[]) => Promise<any>) {
      (handlers[event] ??= []).push(fn);
    },
    registerTool() {},
    registerCommand() {},
    registerShortcut() {},
    registerFlag() {},
    getFlag() {
      return false;
    },
    getActiveTools() {
      return ["read", "edit", "write", "bash"];
    },
    appendEntry() {},
    registerVirtualModel() {},
    sendMessage() {},
    sendUserMessage() {},
    setThinkingLevel() {},
    getThinkingLevel() {
      return "medium";
    },
  };
  return { pi, handlers };
}

function createCtx(cwd: string) {
  return {
    cwd,
    hasUI: false,
    model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 180_000 },
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
      theme: { fg: (_c: string, t: string) => t, strikethrough: (t: string) => t },
    },
    sessionManager: {
      getEntries: () => [],
      getBranch: () => [],
      getSessionDir: () => undefined,
    },
  };
}

describe("KV-cache & compaction resilience (HEAD + Lane C)", () => {
  test("before_agent_start never mutates systemPrompt across extensions", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kv-resilience-ext-"));
    const memDir = path.join(tmp, "memory");
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, "global-memory.md"), "- keep prefix stable\n", "utf-8");

    const origSubagent = process.env.PI_SUBAGENT;
    const origSuper = process.env.SUPERMEMORY_API_URL;
    delete process.env.PI_SUBAGENT;
    delete process.env.SUPERMEMORY_API_URL;

    try {
      const extensions: Array<{ name: string; register: (pi: any) => void }> = [
        { name: "guard-hub", register: (pi) => guardHub(pi) },
        { name: "context-hub", register: (pi) => contextHub(pi) },
        { name: "evolution-hub", register: (pi) => evolutionHub(pi) },
        { name: "model-hub", register: (pi) => modelHub(pi) },
        { name: "sol-pi", register: (pi) => solPi(pi) },
        { name: "auto-memory", register: (pi) => autoMemory(pi, { memoryDir: memDir }) },
      ];

      for (const ext of extensions) {
        const { pi, handlers } = createPiHarness();
        const ctx = createCtx(tmp);
        ext.register(pi);
        for (const fn of handlers["session_start"] ?? []) {
          await fn({}, ctx);
        }
        const event = { prompt: "verify kv prefix", systemPrompt: "IMMUTABLE_SYSTEM_PREFIX" };
        for (const fn of handlers["before_agent_start"] ?? []) {
          const out = await fn(event, ctx);
          expect(event.systemPrompt).toBe("IMMUTABLE_SYSTEM_PREFIX");
          if (out !== undefined && out !== null && typeof out === "object") {
            expect((out as { systemPrompt?: unknown }).systemPrompt).toBeUndefined();
          }
        }
      }
    } finally {
      if (origSubagent === undefined) delete process.env.PI_SUBAGENT;
      else process.env.PI_SUBAGENT = origSubagent;
      if (origSuper === undefined) delete process.env.SUPERMEMORY_API_URL;
      else process.env.SUPERMEMORY_API_URL = origSuper;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("auto-memory enforces 4096B UTF-8 cap without splitting multi-byte chars and skips placeholder", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kv-resilience-mem-"));
    const memDir = path.join(tmp, "memory");
    fs.mkdirSync(memDir, { recursive: true });
    const origSubagent = process.env.PI_SUBAGENT;
    const origSuper = process.env.SUPERMEMORY_API_URL;
    delete process.env.PI_SUBAGENT;
    delete process.env.SUPERMEMORY_API_URL;

    try {
      const { pi, handlers } = createPiHarness();
      autoMemory(pi, { memoryDir: memDir });
      const ctx = createCtx(tmp);
      const runStart = async () => {
        let out: any;
        for (const fn of handlers["before_agent_start"] ?? []) out = await fn({}, ctx);
        return out;
      };

      fs.writeFileSync(path.join(memDir, "global-memory.md"), "# Global Memory\n\n- (No memories recorded yet)\n", "utf-8");
      expect(await runStart()).toBeUndefined();

      const lines = ["# Global Memory", ""];
      for (let i = 0; i < 64; i++) {
        lines.push(`- [${i}] ${"語".repeat(40)}`);
      }
      fs.writeFileSync(path.join(memDir, "global-memory.md"), lines.join("\n"), "utf-8");
      for (const fn of handlers["session_start"] ?? []) await fn({}, ctx);
      const res = await runStart();
      const content = String(res?.message?.content ?? "");
      expect(content.startsWith(`${MEMORY_CONTEXT_NOTICE}\n<auto_memory_context>\n`)).toBe(true);
      expect(content.endsWith("\n</auto_memory_context>")).toBe(true);
      const sectionMatch = content.match(/<auto_memory_context>\n([\s\S]*)\n<\/auto_memory_context>/);
      const section = sectionMatch ? sectionMatch[1] : "";
      expect(MAX_MEMORY_SECTION_BYTES).toBe(4096);
      expect(Buffer.byteLength(section, "utf8")).toBeGreaterThan(0);
      expect(Buffer.byteLength(section, "utf8")).toBeLessThanOrEqual(4096);
      expect(section).toContain("# Global Memory");
      expect(section).toContain("- [63] ");
      expect(section).not.toContain("- [0] ");
      expect(section).not.toContain("\uFFFD");
    } finally {
      if (origSubagent === undefined) delete process.env.PI_SUBAGENT;
      else process.env.PI_SUBAGENT = origSubagent;
      if (origSuper === undefined) delete process.env.SUPERMEMORY_API_URL;
      else process.env.SUPERMEMORY_API_URL = origSuper;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("repeated-session auto-memory injection is deterministic and never overrides systemPrompt", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kv-resilience-repeat-"));
    const memDir = path.join(tmp, "memory");
    fs.mkdirSync(memDir, { recursive: true });
    const origSubagent = process.env.PI_SUBAGENT;
    const origSuper = process.env.SUPERMEMORY_API_URL;
    delete process.env.PI_SUBAGENT;
    delete process.env.SUPERMEMORY_API_URL;

    try {
      const projName = path.basename(tmp).replace(/[^\w.-]+/g, "_");
      fs.writeFileSync(
        path.join(memDir, "global-memory.md"),
        "# Global Memory\n\n- (No memories recorded yet)\n- keep kv prefix stable\n",
        "utf-8",
      );
      fs.writeFileSync(
        path.join(memDir, `${projName}-memory.md`),
        "# Project Memory\n\n  -   keep\t  kv   prefix   stable  \n- project invariant rule\n",
        "utf-8",
      );

      const { pi, handlers } = createPiHarness();
      autoMemory(pi, { memoryDir: memDir });
      const ctx = createCtx(tmp);

      const runTurn = async () => {
        const event = { prompt: "session turn", systemPrompt: "IMMUTABLE_SYSTEM_PREFIX" };
        let out: any;
        for (const fn of handlers["before_agent_start"] ?? []) {
          out = await fn(event, ctx);
          expect(event.systemPrompt).toBe("IMMUTABLE_SYSTEM_PREFIX");
          if (out !== undefined && out !== null && typeof out === "object") {
            expect((out as { systemPrompt?: unknown }).systemPrompt).toBeUndefined();
          }
        }
        return out;
      };

      const outputs: string[] = [];
      for (const resetEv of ["session_start", "session_before_switch", "session_tree"] as const) {
        for (const fn of handlers[resetEv] ?? []) await fn({}, ctx);
        const firstTurn = await runTurn();
        expect(firstTurn?.message?.customType).toBe("memory-context");
        expect(firstTurn?.message?.display).toBe(false);
        const secondTurn = await runTurn();
        expect(secondTurn).toBeUndefined();
        outputs.push(String(firstTurn?.message?.content ?? ""));
      }

      expect(outputs[0]).toBe(outputs[1]);
      expect(outputs[1]).toBe(outputs[2]);
      expect(outputs[0]).toContain("project invariant rule");
      expect(outputs[0]).not.toContain("(No memories recorded yet)");
      expect(outputs[0].split(/keep\s+kv\s+prefix\s+stable/).length).toBe(2);
    } finally {
      if (origSubagent === undefined) delete process.env.PI_SUBAGENT;
      else process.env.PI_SUBAGENT = origSubagent;
      if (origSuper === undefined) delete process.env.SUPERMEMORY_API_URL;
      else process.env.SUPERMEMORY_API_URL = origSuper;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("guard-hub deduplicates consecutive identical advisories on push and drain", async () => {
    const queue: string[] = [];
    expect(pushTurnAdvisory(queue, "adv-1")).toBe(true);
    expect(pushTurnAdvisory(queue, "adv-1")).toBe(false);
    expect(pushTurnAdvisory(queue, "adv-2")).toBe(true);
    expect(pushTurnAdvisory(queue, "adv-1")).toBe(true);
    expect(queue).toEqual(["adv-1", "adv-2", "adv-1"]);

    const manualQueue = ["dup", "dup", "other", "other", "dup"];
    expect(drainTurnAdvisories(manualQueue)).toEqual(["dup", "other", "dup"]);
    expect(manualQueue).toEqual([]);

    const prevBudget = process.env.PI_TURN_BUDGET;
    process.env.PI_TURN_BUDGET = "5";
    try {
      const { pi: pi2, handlers: h2 } = createPiHarness();
      guardHub(pi2);
      const ctx2 = createCtx(os.tmpdir());
      for (const fn of h2["session_start"] ?? []) await fn({}, ctx2);
      for (const fn of h2["tool_result"] ?? []) {
        await fn({ toolName: "edit", input: { path: "b.ts" }, isError: false }, ctx2);
      }
      for (const fn of h2["turn_end"] ?? []) {
        await fn({ message: { usage: { input: 150_000, cacheRead: 0, cacheWrite: 0 } } }, ctx2);
      }
      let msg: any;
      for (const fn of h2["before_agent_start"] ?? []) msg = await fn({}, ctx2);
      expect(msg?.message?.customType).toBe("loop-guard-advisory");
      const lines = String(msg?.message?.content ?? "").split("\n").filter(Boolean);
      for (let i = 1; i < lines.length; i++) {
        expect(lines[i]).not.toBe(lines[i - 1]);
      }
      let secondMsg: any;
      for (const fn of h2["before_agent_start"] ?? []) secondMsg = await fn({}, ctx2);
      expect(secondMsg).toBeUndefined();
    } finally {
      if (prevBudget === undefined) delete process.env.PI_TURN_BUDGET;
      else process.env.PI_TURN_BUDGET = prevBudget;
    }
  });

  test("session-journal uses Buffer.lastIndexOf(0x0a) so corrupt UTF-8 tail never overshoots stat.size", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kv-resilience-journal-"));
    try {
      const jPath = path.join(dir, "journal.jsonl");
      const journal = new SessionJournal(jPath);
      const k1 = computeIdempotencyKey("read", { path: "a" }, "/w");
      const k2 = computeIdempotencyKey("read", { path: "b" }, "/w");
      const makeLine = (key: string, val: string) =>
        JSON.stringify({
          idempotencyKey: key,
          sessionId: "s",
          toolName: "read",
          canonicalParamsHash: computeParamsHash({ path: val }),
          params: { path: val },
          cwd: "/w",
          status: "COMPLETED",
          startedAt: 1,
          completedAt: Date.now(),
          exitCode: 0,
          result: val,
        }) + "\n";

      const valid1 = Buffer.from(makeLine(k1, "first"), "utf8");
      const corrupt = Buffer.from([0x7b, 0xff, 0xfe, 0x80, 0x0a]); // "{<invalid utf8>\n"
      const valid2Full = Buffer.from(makeLine(k2, "日本語テスト"), "utf8");
      const partial2 = valid2Full.subarray(0, valid2Full.length - 5);

      fs.writeFileSync(jPath, Buffer.concat([valid1, corrupt, partial2]));
      expect(journal.checkReplay(k1).replayed).toBe(true);
      expect(journal.checkReplay(k2).replayed).toBe(false);

      fs.appendFileSync(jPath, valid2Full.subarray(partial2.length));
      expect(journal.checkReplay(k2).replayed).toBe(true);
      expect(journal.getHistory().length).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ImmutableLcmStore.search preserves snippet parity across label, content, and boundary newline matches without mutating cache", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kv-resilience-lcm-search-"));
    try {
      const store = new ImmutableLcmStore("lane-c-search", dir);
      store.append("diag-label-alpha", "plain body without special words");
      store.append(
        "long-prefix-section-header-label-tail",
        `ERROR boundary payload\nsecond line with DeepNeedle token after ${"x".repeat(80)} tail-marker`,
      );
      store.append("short", "first line\nsecond line\nthird line");
      store.append("unrelated-noise", "nothing interesting here at all");

      const refSearch = (records: LcmRecord[], query: string, limit = 10): LcmSearchHit[] => {
        const needle = query.trim().toLowerCase();
        if (!needle) return [];
        const out: LcmSearchHit[] = [];
        for (const rec of records) {
          const hay = `${rec.label}\n${rec.content}`;
          const idx = hay.toLowerCase().indexOf(needle);
          if (idx === -1) continue;
          const start = Math.max(0, idx - 60);
          out.push({
            id: rec.id,
            ts: rec.ts,
            label: rec.label,
            bytes: rec.bytes,
            snippet: hay.slice(start, start + 220).replace(/\s+/g, " ").trim(),
          });
          if (out.length >= Math.max(1, limit)) break;
        }
        return out;
      };

      const snapshot = store.readAll().map((r) => ({ ...r }));
      const cases: Array<[string, number | undefined]> = [
        ["   \n\t  ", undefined],
        ["LABEL-ALPHA", undefined],
        ["deepneedle", undefined],
        ["tail-marker", undefined],
        ["label-tail\nerror boundary", undefined],
        ["short\nfirst line\nsecond", undefined],
        ["first line\nsecond line", undefined],
        ["nonexistent-needle", undefined],
        ["missing\nboundary", undefined],
        ["line", 1],
      ];

      for (const [query, limit] of cases) {
        const expected = refSearch(snapshot, query, limit);
        const actual = store.search(query, limit);
        expect(actual).toEqual(expected);
      }

      // Specific sanity checks for hit counts & non-mutation of cached records
      expect(store.search("LABEL-ALPHA").length).toBe(1);
      expect(store.search("label-tail\nerror boundary").length).toBe(1);
      expect(store.search("short\nfirst line\nsecond").length).toBe(1);
      expect(store.search("line", 1).length).toBe(1);
      expect(store.readAll()).toEqual(snapshot);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
