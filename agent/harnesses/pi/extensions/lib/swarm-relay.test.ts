/**
 * Unit tests for swarm-relay cross-session messaging extension
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  formatRelayMessage,
  parseRelayMessage,
  registerActiveSession,
  unregisterActiveSession,
  findSiblingSessions,
  appendRelayEvent,
  readRecentRelayEvents,
} from "../swarm-hub";
import {
  BlackboardStream,
  CoordinatorEngine,
  createMeshMessage,
  StigmergyBoard,
  SubagentMesh,
} from "./subagent-mesh-core";
import {
  canonicalizeObjective,
  executeMeshPublish,
  executeMeshQuery,
  executeMeshStale,
  findRunningDaemonByObjective,
  getBoundedMap,
  getMeshAnalysisCacheStats,
  isSameOrRelatedRepo,
  type MeshRuntimeState,
  RELAY_LOG_MAX_BYTES,
  setBoundedMap,
  spawnOrReuseDaemon,
  startSwarmSession,
  stopSwarmSession,
  type SwarmSessionState,
  withAdvisoryLockSync,
} from "./swarm-hub-runtime";

let passed = 0;

function assert(condition: boolean, msg: string) {
  if (!condition) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  passed++;
  console.log(`ok: ${msg}`);
}

async function main() {
  console.log("=== Running swarm-relay tests ===");

  // 1. formatRelayMessage tests
  const msg1 = formatRelayMessage("init", { mission: "test-mission", repo: "/tmp/repo", scale: "quick" });
  assert(
    msg1 === "[swarm-relay:init] mission=test-mission repo=/tmp/repo scale=quick",
    "formatRelayMessage generates valid init message"
  );

  const msg2 = formatRelayMessage("precommit-check", { mission: "m1", repo: "/a/b", phase: "execute" });
  assert(
    msg2 === "[swarm-relay:precommit-check] mission=m1 repo=/a/b phase=execute",
    "formatRelayMessage generates valid precommit-check message"
  );

  let throwsDelimiter = false;
  try {
    formatRelayMessage("init", { invalid: "has space" });
  } catch {
    throwsDelimiter = true;
  }
  assert(throwsDelimiter, "formatRelayMessage throws on space in field value");

  let throwsUnknown = false;
  try {
    formatRelayMessage("invalid-event" as any, { k: "v" });
  } catch {
    throwsUnknown = true;
  }
  assert(throwsUnknown, "formatRelayMessage throws on invalid event type");

  // 2. parseRelayMessage tests
  const parsed1 = parseRelayMessage("[swarm-relay:init] mission=test-mission repo=/tmp/repo scale=quick");
  assert(parsed1 !== null, "parseRelayMessage parses valid message");
  assert(parsed1?.event === "init", "parseRelayMessage extracts event");
  assert(parsed1?.fields["mission"] === "test-mission", "parseRelayMessage extracts fields");
  assert(parsed1?.fields["scale"] === "quick", "parseRelayMessage extracts scale");

  const parsedInvalid = parseRelayMessage("random unstructured log");
  assert(parsedInvalid === null, "parseRelayMessage returns null on invalid line");

  // 3. registerActiveSession & findSiblingSessions tests
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-relay-test-"));
  try {
    const s1 = {
      sessionId: "s1",
      pid: 1001,
      repo: "/home/kpango/repo-a",
      mission: "mission-1",
      updatedAt: Date.now(),
    };
    const s2 = {
      sessionId: "s2",
      pid: 1002,
      repo: "/home/kpango/repo-a/.git/pi-worktrees/wt-1",
      mission: "mission-2",
      updatedAt: Date.now(),
    };
    const s3 = {
      sessionId: "s3",
      pid: 1003,
      repo: "/home/kpango/repo-b",
      mission: "mission-3",
      updatedAt: Date.now(),
    };

    registerActiveSession(tmpDir, s1);
    registerActiveSession(tmpDir, s2);
    registerActiveSession(tmpDir, s3);

    const siblings = findSiblingSessions(tmpDir, "/home/kpango/repo-a", "s1");
    assert(siblings.length === 1, "findSiblingSessions finds concurrent worktree session");
    assert(siblings[0].sessionId === "s2", "findSiblingSessions excludes current session");

    // 4. appendRelayEvent & readRecentRelayEvents
    appendRelayEvent(tmpDir, formatRelayMessage("init", { mission: "m1", repo: "/home/kpango/repo-a" }));
    appendRelayEvent(tmpDir, formatRelayMessage("precommit-check", { mission: "m1", repo: "/home/kpango/repo-a", phase: "gate" }));

    const events = readRecentRelayEvents(tmpDir, "/home/kpango/repo-a", 60000);
    assert(events.length === 2, "readRecentRelayEvents retrieves logged events for repo");
    assert(events[1].event === "precommit-check", "readRecentRelayEvents parses event correctly");

    // L2 regression: a sibling repo whose path is a string-prefix of the target
    // (`/home/kpango/repo-a2` vs target `/home/kpango/repo-a`) must NOT match
    // (path-component boundary, consistent with findSiblingSessions).
    const boundaryDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-bound-"));
    try {
      appendRelayEvent(boundaryDir, formatRelayMessage("precommit-check", { mission: "m", repo: "/x/repo-a2" }));
      appendRelayEvent(boundaryDir, formatRelayMessage("precommit-check", { mission: "m", repo: "/x/repo-a/sub" }));
      appendRelayEvent(boundaryDir, formatRelayMessage("precommit-check", { mission: "m", repo: "/x/repo-a" }));
      const be = readRecentRelayEvents(boundaryDir, "/x/repo-a", 60000);
      const repos = be.map((e) => e.fields.repo).sort();
      assert(!repos.includes("/x/repo-a2"), "unrelated prefix sibling /x/repo-a2 is NOT matched");
      assert(repos.includes("/x/repo-a") && repos.includes("/x/repo-a/sub"),
        "exact repo and child subdir ARE matched");
      assert(be.length === 2, "exactly the exact + child events match (not the prefix sibling)");
    } finally {
      fs.rmSync(boundaryDir, { recursive: true, force: true });
    }

    // 5. Atomic registry write: no stray temp files remain, file stays valid JSON,
    //    and sequential registrations preserve prior sessions (no clobber).
    const atomicDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-atomic-"));
    try {
      registerActiveSession(atomicDir, { sessionId: "a1", pid: 111, repo: "/home/kpango/repo-x", mission: "m", updatedAt: Date.now() });
      registerActiveSession(atomicDir, { sessionId: "a2", pid: 222, repo: "/home/kpango/repo-x", mission: "m", updatedAt: Date.now() });
      const regFile = path.join(atomicDir, "active-sessions.json");
      const parsed = JSON.parse(fs.readFileSync(regFile, "utf-8"));
      assert(Array.isArray(parsed) && parsed.length === 2, "atomic write preserves both sequential registrations");
      const ids = parsed.map((s: any) => s.sessionId).sort();
      assert(ids[0] === "a1" && ids[1] === "a2", "atomic write does not clobber prior session entry");
      const stray = fs.readdirSync(atomicDir).filter((f) => f.includes(".tmp"));
      assert(stray.length === 0, "atomic write leaves no stray .tmp files");

      // Dead-PID pruning removes nonexistent PIDs when pruneDeadPids=true, and unregister removes self
      registerActiveSession(atomicDir, { sessionId: "dead-pid", pid: 9999999, repo: "/home/kpango/repo-x", mission: "m", updatedAt: Date.now() }, 300, false);
      registerActiveSession(atomicDir, { sessionId: "self", pid: process.pid, repo: "/home/kpango/repo-x", mission: "m", updatedAt: Date.now() }, 300, true);
      const liveOnly = JSON.parse(fs.readFileSync(regFile, "utf-8"));
      assert(liveOnly.length === 1 && liveOnly[0].sessionId === "self", "pruneDeadPids removes nonexistent PIDs and preserves live PID");
      unregisterActiveSession(atomicDir, "self");
      const afterUnreg = JSON.parse(fs.readFileSync(regFile, "utf-8"));
      assert(afterUnreg.length === 0, "unregisterActiveSession removes current session");
    } finally {
      fs.rmSync(atomicDir, { recursive: true, force: true });
    }

    // 6. Bounded rotation: events.log is capped once it crosses the byte
    //    threshold, keeping a recent tail and still parsing after rotation.
    const rotDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-rot-"));
    try {
      // Write enough events to exceed the 1 MiB threshold (~71B/line -> need >14.7k).
      const rotCount = 20000;
      for (let i = 0; i < rotCount; i++) {
        appendRelayEvent(rotDir, formatRelayMessage("init", { mission: `m${i}`, repo: "/home/kpango/repo-rot" }));
      }
      const rotFile = path.join(rotDir, "events.log");
      const sizeAfter = fs.statSync(rotFile).size;
      assert(sizeAfter <= 1_048_576, "events.log stays within byte cap after rotation");
      const lineCount = fs.readFileSync(rotFile, "utf-8").split("\n").filter(Boolean).length;
      // The byte cap is the true bound; between rotations the tail regrows, so the
      // invariant is that rotation happened (far fewer than the 12000 appended)
      // and each rotation trims back to the keep-tail.
      assert(lineCount < rotCount && lineCount >= 2000, "rotation trims the log to a bounded recent tail");
      const stray = fs.readdirSync(rotDir).filter((f) => f.includes(".tmp") || f.endsWith(".lock"));
      assert(stray.length === 0, "rotation leaves no stray .tmp or .lock files");
      const recent = readRecentRelayEvents(rotDir, "/home/kpango/repo-rot", 600000);
      assert(recent.length > 0, "readRecentRelayEvents still parses rotated log");
    } finally {
      fs.rmSync(rotDir, { recursive: true, force: true });
    }

    // 7. Corrupt / non-array active-sessions.json recovery & schema bounds
    const badRegDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-corrupt-"));
    try {
      const regFile = path.join(badRegDir, "active-sessions.json");
      fs.writeFileSync(regFile, '{"not":"an-array"}');
      assert(findSiblingSessions(badRegDir, "/home/kpango/repo-x").length === 0, "findSiblingSessions recovers cleanly from non-array JSON");
      registerActiveSession(badRegDir, { sessionId: "ok-1", pid: process.pid, repo: "/home/kpango/repo-x", mission: "m", updatedAt: Date.now() });
      const parsed = JSON.parse(fs.readFileSync(regFile, "utf-8"));
      assert(Array.isArray(parsed) && parsed.length === 1 && parsed[0].sessionId === "ok-1", "registerActiveSession recovers from non-array active-sessions.json");
    } finally {
      fs.rmSync(badRegDir, { recursive: true, force: true });
    }

    // 8. "/"-safe repo prefix boundary matching (helper + findSiblingSessions + readRecentRelayEvents)
    assert(isSameOrRelatedRepo("/", "/home/kpango/repo-a"), "isSameOrRelatedRepo matches root '/' against child path");
    assert(isSameOrRelatedRepo("/home/kpango/repo-a", "/"), "isSameOrRelatedRepo matches child path against root '/'");
    assert(isSameOrRelatedRepo("/", "/"), "isSameOrRelatedRepo matches '/' against '/'");
    assert(isSameOrRelatedRepo("/x/repo-a/", "/x/repo-a"), "isSameOrRelatedRepo normalizes trailing slash");
    assert(isSameOrRelatedRepo("/x/repo-a", "/x/repo-a/wt"), "isSameOrRelatedRepo matches parent and nested child");
    assert(!isSameOrRelatedRepo("/x/repo-a", "/x/repo-a2"), "isSameOrRelatedRepo rejects prefix sibling /x/repo-a2");
    assert(!isSameOrRelatedRepo("/x/repo-a2", "/x/repo-a"), "isSameOrRelatedRepo rejects reverse prefix sibling");
    assert(!isSameOrRelatedRepo("", "/x/repo-a"), "isSameOrRelatedRepo rejects empty repo path");

    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-root-bound-"));
    try {
      registerActiveSession(rootDir, { sessionId: "r-root", pid: process.pid, repo: "/", mission: "root", updatedAt: Date.now() });
      registerActiveSession(rootDir, { sessionId: "r-a", pid: process.pid, repo: "/x/repo-a", mission: "a", updatedAt: Date.now() });
      registerActiveSession(rootDir, { sessionId: "r-a2", pid: process.pid, repo: "/x/repo-a2", mission: "a2", updatedAt: Date.now() });

      const fromRoot = findSiblingSessions(rootDir, "/", "r-root").map((s) => s.sessionId).sort();
      assert(fromRoot.length === 2 && fromRoot[0] === "r-a" && fromRoot[1] === "r-a2",
        "findSiblingSessions matches child repos when targetRepo is '/'");

      const fromRepoA = findSiblingSessions(rootDir, "/x/repo-a", "r-a").map((s) => s.sessionId);
      assert(fromRepoA.length === 1 && fromRepoA[0] === "r-root",
        "findSiblingSessions matches root '/' session and excludes prefix sibling /x/repo-a2");

      appendRelayEvent(rootDir, formatRelayMessage("handoff", { mission: "m-root", repo: "/" }));
      appendRelayEvent(rootDir, formatRelayMessage("handoff", { mission: "m-a", repo: "/x/repo-a" }));
      appendRelayEvent(rootDir, formatRelayMessage("handoff", { mission: "m-a2", repo: "/x/repo-a2" }));

      const evFromRoot = readRecentRelayEvents(rootDir, "/", 60000).map((e) => e.fields.mission).sort();
      assert(evFromRoot.length === 3, "readRecentRelayEvents matches all child events when targetRepo is '/'");

      const evFromRepoA = readRecentRelayEvents(rootDir, "/x/repo-a", 60000).map((e) => e.fields.mission).sort();
      assert(evFromRepoA.length === 2 && evFromRepoA[0] === "m-a" && evFromRepoA[1] === "m-root",
        "readRecentRelayEvents matches exact + '/' parent events and excludes /x/repo-a2");
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }

    // 9. Large/tail-bounded events.log parsing (offset > 0 drops partial leading line cleanly)
    const tailDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-tail-"));
    try {
      const logFile = path.join(tailDir, "events.log");
      const now = Date.now();
      const earlyLine = `${now}\t${formatRelayMessage("init", { mission: "early-dropped", repo: "/x/tail-repo", pad: "a".repeat(200) })}\n`;
      const tailPadLine = `${now - 3_600_000}\t${formatRelayMessage("init", { mission: "old-expired", repo: "/x/tail-repo", pad: "b".repeat(500) })}\n`;
      const straddleLine = `${now}\t${formatRelayMessage("handoff", { mission: "straddle-partial", repo: "/x/tail-repo", note: "日本語".repeat(300) })}\n`;
      const tail1 = `${now}\t${formatRelayMessage("precommit-check", { mission: "tail-1", repo: "/x/tail-repo" })}\n`;
      const tailOther = `${now}\t${formatRelayMessage("precommit-check", { mission: "tail-other", repo: "/x/tail-repo2" })}\n`;
      const tail2 = `${now}\t${formatRelayMessage("gate-done", { mission: "tail-2", repo: "/x/tail-repo/sub" })}\n`;

      // Construct file so `straddleLine` crosses the exact `size - RELAY_LOG_MAX_BYTES` cut boundary
      const straddleBytes = Buffer.byteLength(straddleLine, "utf-8");
      const tailFixedBytes = Buffer.byteLength(tail1 + tailOther + tail2, "utf-8");
      const padLineBytes = Buffer.byteLength(tailPadLine, "utf-8");
      const postStraddleCount = Math.floor((RELAY_LOG_MAX_BYTES - tailFixedBytes - Math.floor(straddleBytes / 2)) / padLineBytes);
      const postStraddle = tailPadLine.repeat(postStraddleCount) + tail1 + tailOther + tail2;
      const preStraddle = earlyLine.repeat(200);
      const fullContent = preStraddle + straddleLine + postStraddle;
      fs.writeFileSync(logFile, fullContent, "utf-8");

      const statSize = fs.statSync(logFile).size;
      const cutOffset = statSize - RELAY_LOG_MAX_BYTES;
      const straddleStart = Buffer.byteLength(preStraddle, "utf-8");
      const straddleEnd = straddleStart + straddleBytes;
      assert(statSize > RELAY_LOG_MAX_BYTES, "oversized events.log exceeds RELAY_LOG_MAX_BYTES");
      assert(cutOffset > straddleStart && cutOffset < straddleEnd,
        "tail cut offset lands strictly inside straddleLine (testing partial leading line drop)");

      const tailEvents = readRecentRelayEvents(tailDir, "/x/tail-repo", 60000);
      const missions = tailEvents.map((e) => e.fields.mission);
      assert(!missions.includes("early-dropped"), "tail-bounded read skips events before tail window");
      assert(!missions.includes("straddle-partial"), "tail-bounded read drops truncated partial leading line cleanly");
      assert(!missions.includes("old-expired"), "tail-bounded read filters expired timestamps");
      assert(!missions.includes("tail-other"), "tail-bounded read excludes sibling prefix /x/tail-repo2");
      assert(missions.length === 2 && missions[0] === "tail-1" && missions[1] === "tail-2",
        "tail-bounded read returns exact complete recent events in order");

      // Edge case: oversized single line without any newline inside tail window returns [] cleanly
      const noNlDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-nonl-"));
      try {
        fs.writeFileSync(path.join(noNlDir, "events.log"), "x".repeat(RELAY_LOG_MAX_BYTES + 1024), "utf-8");
        const emptyRes = readRecentRelayEvents(noNlDir, "/x/tail-repo", 60000);
        assert(emptyRes.length === 0, "oversized newline-free events.log returns [] cleanly");
      } finally {
        fs.rmSync(noNlDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tailDir, { recursive: true, force: true });
    }

    // 10. True LRU setBoundedMap / getBoundedMap
    {
      const lru = new Map<string, number>();
      setBoundedMap(lru, "a", 1, 3);
      setBoundedMap(lru, "b", 2, 3);
      setBoundedMap(lru, "c", 3, 3);
      assert(getBoundedMap(lru, "a") === 1, "getBoundedMap retrieves existing value and promotes recency");
      setBoundedMap(lru, "d", 4, 3);
      assert(lru.has("a") && !lru.has("b") && lru.has("c") && lru.has("d"),
        "LRU evicts least-recently-used 'b' instead of refreshed 'a'");
      setBoundedMap(lru, "c", 30, 3);
      setBoundedMap(lru, "e", 5, 3);
      assert(lru.has("c") && lru.get("c") === 30 && !lru.has("a") && lru.has("d") && lru.has("e"),
        "setBoundedMap refreshes recency on overwrite and evicts oldest 'a'");
    }

    // 11. executeMeshQuery: opt-in sinceMessageId / deltaOnly + memoized DAG/taint
    const meshDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-mesh-query-"));
    try {
      const runtimeState: MeshRuntimeState = {
        globalMesh: new SubagentMesh(),
        globalCoordinator: new CoordinatorEngine(),
        globalStigmergy: new StigmergyBoard(),
        activeControllers: new Map(),
        activeStreams: new Map(),
        activeSharedStates: new Map(),
      };
      const corr = "corr-lru-delta";
      runtimeState.activeStreams.set(corr, new BlackboardStream({ basePath: meshDir, correlationId: corr }));
      const p1 = await executeMeshPublish(runtimeState, {
        correlationId: corr,
        topic: "spec",
        sender: "coord",
        payload: { goal: "test" },
      });
      const rootId = p1.details.messageId as string;
      const p2 = await executeMeshPublish(runtimeState, {
        correlationId: corr,
        topic: "blocker",
        sender: "rev",
        parentMessageId: rootId,
        payload: { reason: "taint-branch" },
      });
      const blockerId = p2.details.messageId as string;
      const p3 = await executeMeshPublish(runtimeState, {
        correlationId: corr,
        topic: "draft",
        sender: "worker-1",
        parentMessageId: blockerId,
        payload: { taskSlug: "t1", filesModified: ["x.ts"] },
      });
      const taintedDraftId = p3.details.messageId as string;
      const p4 = await executeMeshPublish(runtimeState, {
        correlationId: corr,
        topic: "draft",
        sender: "worker-2",
        parentMessageId: rootId,
        payload: { taskSlug: "t2", filesModified: ["y.ts"] },
      });
      const healthyDraftId = p4.details.messageId as string;

      const statsBefore = getMeshAnalysisCacheStats();
      const qFull1 = await executeMeshQuery(runtimeState, { correlationId: corr });
      const statsAfterFirst = getMeshAnalysisCacheStats();
      const qFull2 = await executeMeshQuery(runtimeState, { correlationId: corr });
      const statsAfterSecond = getMeshAnalysisCacheStats();

      assert(statsAfterFirst.misses === statsBefore.misses + 1, "first executeMeshQuery computes and caches DAG/taint");
      assert(statsAfterSecond.hits === statsAfterFirst.hits + 1 && statsAfterSecond.misses === statsAfterFirst.misses,
        "repeated unchanged executeMeshQuery hits memoized DAG/taint cache");
      assert(
        qFull1.details.dagValid === true &&
          (qFull1.details.taintedMessageIds as string[]).includes(taintedDraftId) &&
          !(qFull1.details.taintedMessageIds as string[]).includes(healthyDraftId) &&
          qFull2.details.total === 4,
        "memoized executeMeshQuery preserves exact taint and DAG validity",
      );

      const qSince = await executeMeshQuery(runtimeState, { correlationId: corr, sinceMessageId: blockerId });
      const sinceIds = (qSince.details.messages as any[]).map((m) => m.id);
      assert(
        qSince.details.sinceMessageIdFound === true &&
          sinceIds.length === 2 &&
          sinceIds[0] === taintedDraftId &&
          sinceIds[1] === healthyDraftId,
        "executeMeshQuery sinceMessageId returns only messages after cursor",
      );

      const qDeltaIdle = await executeMeshQuery(runtimeState, {
        correlationId: corr,
        sinceMessageId: healthyDraftId,
        deltaOnly: true,
      });
      assert(
        qDeltaIdle.details.deltaOnly === true &&
          qDeltaIdle.details.returned === 0 &&
          qDeltaIdle.details.stateChanged === false &&
          (qDeltaIdle.details.stateDelta as any)?.unchanged === true &&
          qDeltaIdle.content[0].text.length < qFull1.content[0].text.length,
        "executeMeshQuery deltaOnly returns compact unchanged delta when caught up",
      );

      const qDeltaActive = await executeMeshQuery(runtimeState, {
        correlationId: corr,
        sinceMessageId: blockerId,
        deltaOnly: true,
      });
      assert(
        qDeltaActive.details.deltaOnly === true &&
          qDeltaActive.details.returned === 2 &&
          qDeltaActive.details.stateChanged === true &&
          (qDeltaActive.details.taintedCount as number) === 2,
        "executeMeshQuery deltaOnly returns incremental messages and compact state when new events exist",
      );
    } finally {
      fs.rmSync(meshDir, { recursive: true, force: true });
    }

    // 12. executeMeshStale: symlink skip, bounded tail active/terminal skip, and mtime cache
    const staleDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-mesh-stale-"));
    try {
      const runtimeState: MeshRuntimeState = {
        globalMesh: new SubagentMesh(),
        globalCoordinator: new CoordinatorEngine(),
        globalStigmergy: new StigmergyBoard(),
        activeControllers: new Map(),
        activeStreams: new Map(),
        activeSharedStates: new Map(),
      };
      const now = Date.now();
      const staleMsg = createMeshMessage({
        id: "st-1",
        topic: "draft",
        sender: "w1",
        correlationId: "corr-stalled",
        payload: {},
        timestamp: now - 600_000,
      });
      fs.writeFileSync(path.join(staleDir, "corr-stalled.jsonl"), JSON.stringify(staleMsg) + "\n", "utf-8");
      try {
        fs.symlinkSync(path.join(staleDir, "corr-stalled.jsonl"), path.join(staleDir, "corr-symlink.jsonl"));
      } catch {
        // Ignore on platforms disallowing symlinks
      }

      // Large (> 20 KiB) file whose head is stale but tail is fresh -> tail read avoids readAll and marks active
      const bigActiveLines: string[] = [];
      for (let i = 0; i < 120; i++) {
        bigActiveLines.push(JSON.stringify(createMeshMessage({
          id: `ba-${i}`,
          topic: "draft",
          sender: "w1",
          correlationId: "corr-big-active",
          payload: { pad: "x".repeat(160) },
          timestamp: now - 600_000,
        })));
      }
      bigActiveLines.push(JSON.stringify(createMeshMessage({
        id: "ba-fresh",
        topic: "draft",
        sender: "w1",
        correlationId: "corr-big-active",
        payload: {},
        timestamp: now - 1000,
      })));
      fs.writeFileSync(path.join(staleDir, "corr-big-active.jsonl"), bigActiveLines.join("\n") + "\n", "utf-8");

      // Large (> 20 KiB) file whose tail is terminal verification -> not stalled
      const bigTermLines = [...bigActiveLines.slice(0, 120)];
      bigTermLines.push(JSON.stringify(createMeshMessage({
        id: "bt-done",
        topic: "verification",
        sender: "rev-1",
        correlationId: "corr-big-terminal",
        payload: { verdict: "PASS" },
        timestamp: now - 600_000,
      })));
      fs.writeFileSync(path.join(staleDir, "corr-big-terminal.jsonl"), bigTermLines.join("\n") + "\n", "utf-8");

      const staleRes1 = await executeMeshStale(runtimeState, { basePath: staleDir, staleMs: 300_000 });
      const staleIds1 = (staleRes1.details.stalled as any[]).map((s) => s.correlationId);
      assert(
        staleIds1.length === 1 && staleIds1[0] === "corr-stalled",
        "executeMeshStale flags stalled file, skips symlink, and skips large active/terminal files via tail check",
      );
      const staleRes2 = await executeMeshStale(runtimeState, { basePath: staleDir, staleMs: 300_000 });
      const staleIds2 = (staleRes2.details.stalled as any[]).map((s) => s.correlationId);
      assert(
        staleIds2.length === 1 && staleIds2[0] === "corr-stalled",
        "executeMeshStale returns identical result on repeated mtime-cached scan",
      );
    } finally {
      fs.rmSync(staleDir, { recursive: true, force: true });
    }

    // 13. Advisory lock stale recovery (dead PID & expired age) + concurrent session registration
    const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-lock-"));
    try {
      const regFile = path.join(lockDir, "active-sessions.json");
      const lockFile = `${regFile}.lock`;
      fs.writeFileSync(lockFile, `9999999\n${Date.now()}\n`, "utf-8");
      registerActiveSession(lockDir, {
        sessionId: "dead-lock-recovered",
        pid: process.pid,
        repo: "/tmp/repo-lock",
        mission: "m",
        updatedAt: Date.now(),
      });
      const afterDeadLock = JSON.parse(fs.readFileSync(regFile, "utf-8"));
      assert(
        afterDeadLock.length === 1 && afterDeadLock[0].sessionId === "dead-lock-recovered" && !fs.existsSync(lockFile),
        "registerActiveSession recovers from dead-PID stale lock and removes lockfile",
      );

      // Expired-age stale lock (even with live PID)
      const ageLock = path.join(lockDir, "age-test.lock");
      fs.writeFileSync(ageLock, `${process.pid}\n${Date.now() - 60_000}\n`, "utf-8");
      const ageRan = withAdvisoryLockSync(ageLock, () => "ok", { staleMs: 500, timeoutMs: 1000 });
      assert(ageRan === "ok" && !fs.existsSync(ageLock), "withAdvisoryLockSync recovers expired-age stale lock");

      // Concurrent multi-process registration preserves both sessions with zero stray lock/tmp files
      const concDir = path.join(lockDir, "conc");
      const runtimePath = path.resolve(import.meta.dir, "swarm-hub-runtime.ts");
      const runChild = (sid: string) =>
        new Promise<number>((resolve, reject) => {
          const code = `import { registerActiveSession } from ${JSON.stringify(runtimePath)}; registerActiveSession(${JSON.stringify(concDir)}, { sessionId: ${JSON.stringify(sid)}, pid: process.pid, repo: "/tmp/repo-conc", mission: "m", updatedAt: Date.now() });`;
          const child = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
          child.on("error", reject);
          child.on("close", (c) => resolve(c ?? 1));
        });
      const codes = await Promise.all([runChild("conc-1"), runChild("conc-2")]);
      const concParsed = JSON.parse(fs.readFileSync(path.join(concDir, "active-sessions.json"), "utf-8"));
      const concIds = concParsed.map((s: any) => s.sessionId).sort();
      const strayConc = fs.readdirSync(concDir).filter((f) => f.includes(".tmp") || f.endsWith(".lock"));
      assert(
        codes[0] === 0 && codes[1] === 0 && concIds.length === 2 && concIds[0] === "conc-1" && concIds[1] === "conc-2" && strayConc.length === 0,
        "concurrent registerActiveSession processes preserve both sessions with zero stray .tmp/.lock files",
      );
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }

    // 14. Canonical objective + repo-scoped daemon reuse
    const daemonDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-daemon-"));
    try {
      assert(canonicalizeObjective("  Audit   Auth \n Flow  ") === "audit auth flow",
        "canonicalizeObjective collapses whitespace and normalizes case");
      const rec = {
        daemonId: "daemon-test-1",
        pid: process.pid,
        objective: "  Audit   Auth\n  Flow ",
        cwd: "/tmp/repo-alpha",
        status: "RUNNING",
        startedAt: Date.now(),
        logPath: path.join(daemonDir, "daemon-test-1.log"),
        statePath: path.join(daemonDir, "daemon-test-1.json"),
      };
      fs.writeFileSync(rec.statePath, JSON.stringify(rec, null, 2), "utf-8");

      const hitSame = findRunningDaemonByObjective("audit auth flow", "/tmp/repo-alpha", daemonDir);
      const hitSub = findRunningDaemonByObjective("AUDIT  auth flow", "/tmp/repo-alpha/packages/core", daemonDir);
      const missPrefix = findRunningDaemonByObjective("audit auth flow", "/tmp/repo-alpha2", daemonDir);
      const missOther = findRunningDaemonByObjective("audit auth flow", "/tmp/repo-beta", daemonDir);
      const reused = spawnOrReuseDaemon("audit   AUTH flow", undefined, "/tmp/repo-alpha/wt", daemonDir);

      assert(hitSame?.daemonId === "daemon-test-1", "findRunningDaemonByObjective matches canonical objective in same repo");
      assert(hitSub?.daemonId === "daemon-test-1", "findRunningDaemonByObjective matches related child worktree/subdir");
      assert(missPrefix === undefined, "findRunningDaemonByObjective rejects prefix-sibling repo /tmp/repo-alpha2");
      assert(missOther === undefined, "findRunningDaemonByObjective rejects unrelated repo /tmp/repo-beta");
      assert(reused.reused === true && reused.record.daemonId === "daemon-test-1",
        "spawnOrReuseDaemon reuses running daemon for canonical objective in related repo");
    } finally {
      fs.rmSync(daemonDir, { recursive: true, force: true });
    }

    // 15. startSwarmSession / stopSwarmSession double-stop idempotency
    const sessionRelayDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-session-stop-"));
    try {
      const meshState: MeshRuntimeState = {
        globalMesh: new SubagentMesh(),
        globalCoordinator: new CoordinatorEngine(),
        globalStigmergy: new StigmergyBoard(),
        activeControllers: new Map(),
        activeStreams: new Map(),
        activeSharedStates: new Map(),
      };
      meshState.activeStreams.set("s-corr", new BlackboardStream({ basePath: sessionRelayDir, correlationId: "s-corr" }));
      const sessState: SwarmSessionState = {
        sessionId: "sess-double-stop",
        heartbeatRegistered: false,
      };
      startSwarmSession(sessState, meshState, { cwd: "/tmp/repo-sess" }, sessionRelayDir);
      assert(
        sessState.heartbeatRegistered === true &&
          sessState.heartbeatInterval !== undefined &&
          sessState.pruneTimer !== undefined,
        "startSwarmSession registers heartbeat and timers",
      );
      stopSwarmSession(sessState, meshState.activeStreams);
      stopSwarmSession(sessState, meshState.activeStreams);
      const afterDoubleStop = JSON.parse(fs.readFileSync(path.join(sessionRelayDir, "active-sessions.json"), "utf-8"));
      assert(
        sessState.heartbeatRegistered === false &&
          sessState.heartbeatInterval === undefined &&
          sessState.pruneTimer === undefined &&
          meshState.activeStreams.size === 0 &&
          afterDoubleStop.length === 0,
        "double stopSwarmSession is idempotent and clears timers, streams, and session registration",
      );
    } finally {
      fs.rmSync(sessionRelayDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nswarm-relay: ${passed} passed, 0 failed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
