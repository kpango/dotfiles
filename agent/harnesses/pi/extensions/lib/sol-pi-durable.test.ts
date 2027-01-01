import { describe, expect, test } from "bun:test";
import {
  CHECKPOINT_ENTRY, buildResumeCommand, checkpointDue, durableCommandText, entriesSince,
  latestCheckpoint, recordCheckpoint, renderCheckpoint, type Checkpoint, type DurableSnapshot, type EntryLike,
} from "./sol-pi-durable";

const cp = (cursor: string, at: number): Checkpoint => ({ v: 1, at, sessionId: "s1", cursor, compactions: 2 });
const entry = (id: string, data?: unknown): EntryLike =>
  data ? { id, type: "custom", customType: CHECKPOINT_ENTRY, data } : { id, type: "message" };

describe("buildResumeCommand", () => {
  test("plain session", () => expect(buildResumeCommand("abc-1", {})).toBe("pi --session abc-1"));
  test("repeats non-default profile dirs before --session and quotes unsafe values", () => {
    expect(buildResumeCommand("abc", { PI_CODING_AGENT_DIR: "/w k/agent", PI_CODING_AGENT_SESSION_DIR: "/w/s" }))
      .toBe("pi --agent-dir '/w k/agent' --session-dir /w/s --session abc");
  });
});

describe("cursor helpers", () => {
  const entries = [entry("a"), entry("b", cp("a", 1)), entry("c"), entry("d")];
  test("latestCheckpoint picks the newest valid one and ignores malformed data", () => {
    expect(latestCheckpoint([...entries, entry("e", { v: 2 })])?.cursor).toBe("a");
    expect(latestCheckpoint([entry("x")])).toBeUndefined();
  });
  test("entriesSince is exclusive and falls back to everything for an unknown cursor", () => {
    expect(entriesSince(entries, "b").map((e) => e.id)).toEqual(["c", "d"]);
    expect(entriesSince(entries, "zzz")).toHaveLength(4);
    expect(entriesSince(entries, undefined)).toHaveLength(4);
  });
  test("checkpointDue needs a cursor, a moved leaf and the throttle interval", () => {
    expect(checkpointDue(undefined, "a", 0)).toBe(true);
    expect(checkpointDue(undefined, undefined, 0)).toBe(false);
    expect(checkpointDue(cp("a", 0), "a", 10 ** 9)).toBe(false);
    expect(checkpointDue(cp("a", 0), "b", 1000)).toBe(false);
    expect(checkpointDue(cp("a", 0), "b", 60_000)).toBe(true);
  });
});

describe("recordCheckpoint", () => {
  const setup = (name?: string) => {
    const appended: { type: string; data: any }[] = [];
    const names: string[] = [];
    const pi = {
      appendEntry: (type: string, data: any) => void appended.push({ type, data }),
      getSessionName: () => name,
      setSessionName: (n: string) => void names.push(n),
    } as never;
    return { pi, appended, names };
  };
  const ctx = (entries: EntryLike[] = []) => ({
    sessionManager: { getEntries: () => entries, getLeafId: () => "leaf1", getSessionId: () => "s1" },
  });

  test("checkpoints once, then names an unnamed session from the mission", () => {
    const t = setup();
    recordCheckpoint(t.pi, { compactions: 3, contextTokens: 900, missionSlug: "fix-docker" }, ctx());
    expect(t.appended).toHaveLength(1);
    expect(t.appended[0]!.data).toMatchObject({ v: 1, cursor: "leaf1", sessionId: "s1", compactions: 3, contextTokens: 900 });
    expect(t.names).toEqual(["fix-docker"]);
  });
  test("does not rename a named session and skips a checkpoint on the same leaf", () => {
    const t = setup("mine");
    recordCheckpoint(t.pi, { compactions: 0, missionSlug: "m" }, ctx([entry("p", cp("leaf1", Date.now()))]));
    expect(t.names).toEqual([]);
    expect(t.appended).toEqual([]);
  });
  test("no-op before the runtime is initialised", () => {
    const t = setup();
    recordCheckpoint(t.pi, undefined as DurableSnapshot | undefined, ctx());
    expect(t.appended).toEqual([]);
  });
  test("tolerates hosts without the session-name API or a refusing appendEntry", () => {
    const pi = { appendEntry() { throw new Error("refused"); } } as never;
    expect(() => recordCheckpoint(pi, { compactions: 0, missionSlug: "m" }, ctx())).not.toThrow();
  });
});

describe("renderCheckpoint", () => {
  const theme = { fg: (c: string, t: string) => `<${c}>${t}</${c}>` };
  test("renders without @earendil-works/pi-tui and fits the width", () => {
    const c = renderCheckpoint({ data: cp("abcdef0123", 1) }, theme)!;
    expect(c.render(200)).toEqual([" <dim>durable checkpoint @abcdef01 · 2 compaction(s)</dim>"]);
    expect(c.render(12)[0]).toBe(" <dim>durable ch</dim>");
    expect(() => c.invalidate()).not.toThrow();
  });
  test("malformed data renders nothing instead of throwing", () => {
    expect(renderCheckpoint({ data: { v: 2 } }, theme)).toBeUndefined();
    expect(renderCheckpoint({}, theme)).toBeUndefined();
  });
});

describe("durableCommandText", () => {
  const ctx1 = () => ({ sessionManager: { getSessionId: () => "s1" } });
  test("resume reports OSC 7577 awareness", () => {
    expect(durableCommandText("resume", ctx1(), { OSC7577_TOKEN: "t" })).toContain("pi --session s1");
    expect(durableCommandText("resume", ctx1(), {})).toContain("run it manually");
  });
  test("durable reports the cursor and entries after it; other actions are not handled", () => {
    const sm = { getEntries: () => [entry("a", cp("a", 1)), entry("b"), entry("c")] };
    const out = durableCommandText("durable", { sessionManager: sm })!;
    expect(out).toContain("2 entries after the checkpoint");
    expect(out).toContain("since=a");
    expect(durableCommandText("status", ctx1())).toBeUndefined();
    expect(durableCommandText("durable", { sessionManager: { getEntries: () => [] } })).toContain("No durable checkpoint");
  });
});
