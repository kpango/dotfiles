import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import contextHubDefault, { appendPreCompactMarker, registerLcmContext as lcmContext } from "../context-hub";
import {
  ImmutableLcmStore,
  SubtaskStackMachine,
  escalateCompact,
  utf8SafeTruncate,
} from "./lcm-core";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) pass++;
  else {
    fail++;
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lcm-core-test-"));
try {
  const store = new ImmutableLcmStore("test-sess", tmp);
  const r1 = store.append("diag-log", "ERROR pkg/a.go:42: undefined foo\nnoise line 1\nnoise line 2");
  check("ImmutableLcmStore assigns lcm-<hex> id", /^lcm-[0-9a-f]{10}$/.test(r1.id));

  const dirMode = fs.statSync(store.storeDir).mode & 0o777;
  const fileMode = fs.statSync(store.storeFile).mode & 0o777;
  check("ImmutableLcmStore uses 0700 dir and 0600 file permissions", dirMode === 0o700 && fileMode === 0o600);

  const got = store.getById(r1.id);
  check("getById returns exact verbatim content", got?.content === r1.content);

  const hits = store.search("undefined foo", 5);
  check("search locates archived record cleanly", hits.length === 1 && hits[0].id === r1.id);

  const idx = store.index(10);
  check("index lists archived metadata without loading bodies", idx.length === 1 && idx[0].id === r1.id && idx[0].bytes === r1.bytes);
  const page1 = store.expand(r1.id, 0, 20);
  const page2 = store.expand(r1.id, page1?.nextOffsetBytes ?? 0, 200);
  check("expand pages UTF-8 safely across offsets", Boolean(page1 && page1.hasMore && page2 && (page1.text + page2.text) === r1.content));

  // Escalating convergence levels 1 -> 2 -> 3
  const lv1 = escalateCompact("short line", 100, r1.id);
  check("escalateCompact level 1 keeps short text untouched", lv1.level === 1 && lv1.text === "short line");

  const big = [
    "# Summary",
    "ERROR main.go:10: failure A",
    ...Array.from({ length: 20 }, (_, i) => `filler debug line number ${i} without signal`),
  ].join("\n");
  const lv2 = escalateCompact(big, 220, r1.id);
  check("escalateCompact level 2 keeps structural lines and pointer", lv2.level === 2 && lv2.text.includes("ERROR main.go:10") && lv2.text.includes(r1.id));

  const huge = "日本語テスト文字列".repeat(80);
  const lv3 = escalateCompact(huge, 140, r1.id);
  check("escalateCompact level 3 fits within budget + has no U+FFFD", lv3.level === 3 && Buffer.byteLength(lv3.text, "utf-8") <= 140 && !lv3.text.includes("\uFFFD"));
  check("utf8SafeTruncate avoids splitting multi-byte codepoints", !utf8SafeTruncate("あいうえお", 5).includes("\uFFFD"));

  // Subtask Stack Machine push / nested pop / collapse
  const stack = new SubtaskStackMachine(store);
  stack.push("outer-task", 1);
  stack.push("inner-probe", 2);
  const innerPop = stack.pop(4, "inner ok", "raw inner transcript");
  check("inner pop creates CollapsedSpan [2..4]", Boolean(innerPop && innerPop.startIndex === 2 && innerPop.endIndex === 4));

  const messages = ["sys", "m1", "inner1", "inner2", "m4-active"];
  const afterInner = stack.applyCollapsedSpans(messages, (s) => `COLLAPSED(${s.name}:${s.pointerId})`);
  check(
    "applyCollapsedSpans replaces finalized span while keeping active tail",
    afterInner.length === 4 && afterInner[0] === "sys" && afterInner[1] === "m1" && afterInner[2].startsWith("COLLAPSED(inner-probe:") && afterInner[3] === "m4-active",
    JSON.stringify(afterInner),
  );

  const outerPop = stack.pop(5, "outer summary");
  check("outer pop subsumes inner span", Boolean(outerPop && stack.getCollapsedSpans().length === 1));
  const afterOuter = stack.applyCollapsedSpans(messages, (s) => `COLLAPSED(${s.name})`);
  check("outer collapsed span cleanly replaces [1..5]", afterOuter.length === 2 && afterOuter[0] === "sys" && afterOuter[1] === "COLLAPSED(outer-task)");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// Extension tool execute() contract returns { content, details }
{
  const tools: Record<string, any> = {};
  lcmContext({
    on: () => void 0,
    registerTool: (t: any) => void (tools[t.name] = t),
    registerCommand: () => void 0,
  } as any);
  const pushRes = await tools["subtask_frame"].execute("tc1", { action: "push", name: "probe" });
  check("subtask_frame returns details object", pushRes && typeof pushRes.details === "object" && Array.isArray(pushRes.content));
  const recallErr = await tools["lcm_recall"].execute("tc2", {});
  check("lcm_recall error returns details object", recallErr && typeof recallErr.details === "object" && recallErr.isError === true);
  const expandIdx = await tools["lcm_expand"].execute("tc3", {});
  check("lcm_expand is registered and returns details object", expandIdx && typeof expandIdx.details === "object" && Array.isArray(expandIdx.content));

  // KV-Cache invariance: collapsed span messages retain deterministic timestamp across context calls
  let contextHandler: any;
  const tools2: Record<string, any> = {};
  lcmContext({
    on: (ev: string, fn: any) => { if (ev === "context") contextHandler = fn; },
    registerTool: (t: any) => void (tools2[t.name] = t),
    registerCommand: () => void 0,
  } as any);
  await contextHandler({ messages: ["sys", "m1", "m2"] });
  await tools2["subtask_frame"].execute("p1", { action: "push", name: "kv-test" });
  await contextHandler({ messages: ["sys", "m1", "m2", "m3", "m4"] });
  await tools2["subtask_frame"].execute("p2", { action: "pop", summary: "done" });
  const c1 = await contextHandler({ messages: ["sys", "m1", "m2", "m3", "m4", "m5"] });
  await new Promise((r) => setTimeout(r, 15));
  const c2 = await contextHandler({ messages: ["sys", "m1", "m2", "m3", "m4", "m5", "m6"] });
  check(
    "registerLcmContext emits deterministic timestamp (no Date.now() prefix churn)",
    Boolean(c1?.messages?.[3] && c2?.messages?.[3] && c1.messages[3].timestamp === c2.messages[3].timestamp && c1.messages[3] === c2.messages[3]),
  );
}

// ImmutableLcmStore mtime/size cache invalidates when external writer appends
{
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "lcm-cache-test-"));
  try {
    const s1 = new ImmutableLcmStore("s-cache", cacheDir);
    const s2 = new ImmutableLcmStore("s-cache", cacheDir);
    const r1 = s1.append("a", "alpha");
    check("ImmutableLcmStore reads own cached append", s1.getById(r1.id)?.content === "alpha");
    const r2 = s2.append("b", "beta");
    check("ImmutableLcmStore invalidates mtime/size cache on external append", s1.getById(r2.id)?.content === "beta" && s1.index(10).length === 2);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
}

// Cycle 3: shared appendPreCompactMarker helper + both session_before_compact handlers stay bounded (<= 8192B compact JSON)
{
  const compactDir = fs.mkdtempSync(path.join(os.tmpdir(), "lcm-precompact-test-"));
  try {
    const s = new ImmutableLcmStore("s-compact", compactDir);
    appendPreCompactMarker(s, { reason: "manual" }); // missing preparation -> no-op
    check("appendPreCompactMarker skips events without preparation", s.readAll().length === 0);

    const hugePrep = { summary: "日本語".repeat(3000), nested: { ok: true } };
    appendPreCompactMarker(s, { reason: "auto", customInstructions: "keep brief", preparation: hugePrep });
    const recs = s.readAll();
    check("appendPreCompactMarker writes pre-compact:auto record", recs.length === 1 && recs[0].label === "pre-compact:auto");
    check(
      "appendPreCompactMarker bounds content to <= 8192 UTF-8 bytes without U+FFFD or pretty indentation",
      recs.length === 1 &&
        Buffer.byteLength(recs[0].content, "utf-8") <= 8192 &&
        !recs[0].content.includes("\uFFFD") &&
        !recs[0].content.includes("\n  "),
    );
  } finally {
    fs.rmSync(compactDir, { recursive: true, force: true });
  }

  // Verify both registerLcmContext and contextHubDefault session_before_compact handlers produce bounded markers
  const origHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lcm-home-test-"));
  try {
    process.env.HOME = tmpHome;
    if (os.homedir() === tmpHome) {
      const registerAndCompact = async (reg: (pi: any) => void) => {
        const handlers: Record<string, ((...a: any[]) => Promise<any>)[]> = {};
        const tools: Record<string, any> = {};
        reg({
          on: (ev: string, fn: any) => void (handlers[ev] ??= []).push(fn),
          registerTool: (t: any) => void (tools[t.name] = t),
          registerCommand: () => void 0,
          getActiveTools: () => [],
        });
        for (const fn of handlers["session_before_compact"] ?? []) {
          await fn({ reason: "threshold", preparation: { messages: ["あ".repeat(6000)] } }, {});
        }
        return await tools["lcm_expand"].execute("idx", {});
      };

      const lcmRes = await registerAndCompact(lcmContext);
      const hubRes = await registerAndCompact(contextHubDefault);
      const lcmText = lcmRes?.content?.[0]?.text ?? "";
      const hubText = hubRes?.content?.[0]?.text ?? "";
      check(
        "registerLcmContext session_before_compact writes bounded pre-compact marker",
        lcmText.includes("pre-compact:threshold") && /\((\d+)B @/.test(lcmText) && Number(lcmText.match(/\((\d+)B @/)?.[1] ?? 99999) <= 8192,
        lcmText,
      );
      check(
        "contextHubDefault session_before_compact writes bounded pre-compact marker",
        hubText.includes("pre-compact:threshold") && /\((\d+)B @/.test(hubText) && Number(hubText.match(/\((\d+)B @/)?.[1] ?? 99999) <= 8192,
        hubText,
      );
    }
  } finally {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

// Cycle 14 Lane A: symlink refusal, external truncation/deletion seenIds reset, partial Level-2 preservation
{
  const c14Dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcm-c14-test-"));
  try {
    // 1a. storeDir symlink (live & dangling) refused on write and read
    const realTargetDir = path.join(c14Dir, "real-target-dir");
    fs.mkdirSync(realTargetDir, { recursive: true });
    const symDirRoot = path.join(c14Dir, "sym-dir-root");
    fs.mkdirSync(symDirRoot, { recursive: true });
    fs.symlinkSync(realTargetDir, path.join(symDirRoot, "sym-sess"));
    fs.symlinkSync(path.join(c14Dir, "nonexistent-dir"), path.join(symDirRoot, "dangling-sess"));

    const symDirStore = new ImmutableLcmStore("sym-sess", symDirRoot);
    let threwSymDirWrite = false;
    try { symDirStore.append("k", "v"); } catch { threwSymDirWrite = true; }
    let threwSymDirRead = false;
    try { symDirStore.readAll(); } catch { threwSymDirRead = true; }
    check(
      "ImmutableLcmStore refuses symlinked storeDir on append and readAll without writing target",
      threwSymDirWrite && threwSymDirRead && !fs.existsSync(path.join(realTargetDir, "store.jsonl")),
    );

    const danglingDirStore = new ImmutableLcmStore("dangling-sess", symDirRoot);
    let threwDanglingDirWrite = false;
    try { danglingDirStore.append("k", "v"); } catch { threwDanglingDirWrite = true; }
    let threwDanglingDirRead = false;
    try { danglingDirStore.readAll(); } catch { threwDanglingDirRead = true; }
    check(
      "ImmutableLcmStore refuses dangling symlink storeDir on append and readAll",
      threwDanglingDirWrite && threwDanglingDirRead,
    );

    // 1b. storeFile symlink (live & dangling) refused with O_NOFOLLOW + lstatSync
    const symFileRoot = path.join(c14Dir, "sym-file-root");
    const symFileStore = new ImmutableLcmStore("sym-file", symFileRoot);
    fs.mkdirSync(symFileStore.storeDir, { recursive: true, mode: 0o700 });
    const victimFile = path.join(c14Dir, "victim.txt");
    fs.writeFileSync(victimFile, "do-not-overwrite", "utf-8");
    fs.symlinkSync(victimFile, symFileStore.storeFile);

    let threwSymFileWrite = false;
    try { symFileStore.append("k", "overwrite"); } catch { threwSymFileWrite = true; }
    let threwSymFileRead = false;
    try { symFileStore.readAll(); } catch { threwSymFileRead = true; }
    check(
      "ImmutableLcmStore refuses symlinked storeFile on append and readAll without touching target",
      threwSymFileWrite && threwSymFileRead && fs.readFileSync(victimFile, "utf-8") === "do-not-overwrite",
    );

    const danglingFileStore = new ImmutableLcmStore("dangling-file", symFileRoot);
    fs.mkdirSync(danglingFileStore.storeDir, { recursive: true, mode: 0o700 });
    const missingTarget = path.join(c14Dir, "missing-target.jsonl");
    fs.symlinkSync(missingTarget, danglingFileStore.storeFile);
    let threwDanglingFileWrite = false;
    try { danglingFileStore.append("k", "payload"); } catch { threwDanglingFileWrite = true; }
    let threwDanglingFileRead = false;
    try { danglingFileStore.readAll(); } catch { threwDanglingFileRead = true; }
    check(
      "ImmutableLcmStore refuses dangling symlink storeFile without creating target",
      threwDanglingFileWrite && threwDanglingFileRead && !fs.existsSync(missingTarget),
    );

    // 1c. rootDir symlink refused
    const realRoot = path.join(c14Dir, "real-root");
    fs.mkdirSync(realRoot, { recursive: true });
    const symRoot = path.join(c14Dir, "sym-root");
    fs.symlinkSync(realRoot, symRoot);
    const symRootStore = new ImmutableLcmStore("sess", symRoot);
    let threwSymRoot = false;
    try { symRootStore.append("k", "v"); } catch { threwSymRoot = true; }
    check("ImmutableLcmStore refuses symlinked rootDir", threwSymRoot);

    // 2. External truncation / deletion resets seenIds and allows re-append
    const truncStore = new ImmutableLcmStore("trunc-sess", c14Dir);
    const orig = truncStore.append("diag", "same-content");
    fs.truncateSync(truncStore.storeFile, 0);
    // Direct append() without intermediate readAll() must still detect truncation via loadRecords()
    const reappended = truncStore.append("diag", "same-content");
    const afterTrunc = truncStore.readAll();
    check(
      "ImmutableLcmStore re-appends after external truncate without silent drop",
      reappended.id === orig.id && afterTrunc.length === 1 && afterTrunc[0].content === "same-content",
      JSON.stringify(afterTrunc),
    );

    // Partial truncation (st.size < cachedSize) clears stale seenIds and allows re-appending dropped tail record
    const tailRec = truncStore.append("diag2", "second-content");
    const twoRecs = truncStore.readAll();
    const firstLineOnly = JSON.stringify(twoRecs[0]) + "\n";
    fs.writeFileSync(truncStore.storeFile, firstLineOnly, "utf-8");
    truncStore.append("diag2", "second-content");
    const restoredRecs = truncStore.readAll();
    check(
      "ImmutableLcmStore resets seenIds on partial truncation (st.size < cachedSize) and re-appends tail",
      restoredRecs.length === 2 && restoredRecs[1].id === tailRec.id && restoredRecs[1].content === "second-content",
      JSON.stringify(restoredRecs),
    );

    // External unlink resets seenIds on direct append()
    fs.unlinkSync(truncStore.storeFile);
    truncStore.append("diag", "same-content");
    const afterUnlink = truncStore.readAll();
    check(
      "ImmutableLcmStore resets seenIds on ENOENT after external unlink and re-appends",
      afterUnlink.length === 1 && afterUnlink[0].id === orig.id,
      JSON.stringify(afterUnlink),
    );

    // 3. Partial Level-2 structural preservation + UTF-8/joiner byte accuracy
    const pointerId = "lcm-0123456789";
    const suffix = `\n[lcm: archived verbatim at ${pointerId}]`;
    const suffixBytes = Buffer.byteLength(suffix, "utf-8");
    const l1 = "# 見出し1: 概要";
    const l2 = "ERROR pkg/core.ts:12: 検証エラー";
    const l3 = "WARN pkg/core.ts:99: 末尾ラインは除外されるべき";
    const noise = "plain noise line that is not structural";
    const multiStruct = [l1, noise, l2, noise, l3].join("\n");
    // Exact budget allowing l1 + "\n" + l2 + suffix, but NOT + "\n" + l3
    const exactTwoBudget = Buffer.byteLength(`${l1}\n${l2}`, "utf-8") + suffixBytes;
    const partialLv2 = escalateCompact(multiStruct, exactTwoBudget, pointerId);
    check(
      "escalateCompact partial Level 2 retains fitting leading structural lines within exact UTF-8 budget",
      partialLv2.level === 2 &&
        Buffer.byteLength(partialLv2.text, "utf-8") <= exactTwoBudget &&
        partialLv2.text.includes(l1) &&
        partialLv2.text.includes(l2) &&
        !partialLv2.text.includes(l3) &&
        partialLv2.text.includes(pointerId),
      `level=${partialLv2.level}, bytes=${Buffer.byteLength(partialLv2.text, "utf-8")}/${exactTwoBudget}`,
    );

    // Tighter budget by 1 byte excludes l2 because l1 + "\n" + l2 overflows by 1 byte, keeping l1 only
    const oneLineBudget = Buffer.byteLength(`${l1}\n${l2}`, "utf-8") + suffixBytes - 1;
    const singleStructLv2 = escalateCompact(multiStruct, oneLineBudget, pointerId);
    check(
      "escalateCompact partial Level 2 accounts for newline joiner bytes accurately",
      singleStructLv2.level === 2 &&
        Buffer.byteLength(singleStructLv2.text, "utf-8") <= oneLineBudget &&
        singleStructLv2.text.includes(l1) &&
        !singleStructLv2.text.includes(l2),
      `level=${singleStructLv2.level}, bytes=${Buffer.byteLength(singleStructLv2.text, "utf-8")}/${oneLineBudget}`,
    );

    // Fall through to Level 3 when 0 structural lines fit in budget - suffixBytes
    const oversizedStruct = `ERROR ${"あ".repeat(60)}\nWARN short`;
    const fallthroughLv3 = escalateCompact(oversizedStruct, 100, pointerId);
    check(
      "escalateCompact falls through to Level 3 when 0 structural lines fit",
      fallthroughLv3.level === 3 &&
        Buffer.byteLength(fallthroughLv3.text, "utf-8") <= 100 &&
        !fallthroughLv3.text.includes("\uFFFD"),
      `level=${fallthroughLv3.level}, bytes=${Buffer.byteLength(fallthroughLv3.text, "utf-8")}`,
    );
  } finally {
    fs.rmSync(c14Dir, { recursive: true, force: true });
  }
}

// Cycle 42 Lane B: inode-swap invalidation, zero-body index, LRU cache, content-collision probe, DAG metadata, opt-in head-tail & checkpoint
{
  const c42Dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcm-c42-test-"));
  try {
    // 1. Same-size & same-mtime atomic rename inode-swap invalidation
    const swapStore = new ImmutableLcmStore("swap-sess", c42Dir);
    const origRec = swapStore.append("swap-lbl", "payload-AAAA");
    const origStat = fs.statSync(swapStore.storeFile);
    const origRaw = fs.readFileSync(swapStore.storeFile, "utf-8");
    const swappedRaw = origRaw.replace("payload-AAAA", "payload-BBBB");
    check("same-size swap payload has exact byte length", Buffer.byteLength(swappedRaw) === Buffer.byteLength(origRaw));

    const tmpSwap = path.join(swapStore.storeDir, "store.jsonl.swap");
    fs.writeFileSync(tmpSwap, swappedRaw, { mode: 0o600 });
    fs.utimesSync(tmpSwap, origStat.atime, origStat.mtime);
    fs.renameSync(tmpSwap, swapStore.storeFile);
    const swappedStat = fs.statSync(swapStore.storeFile);
    const afterSwap = swapStore.getById(origRec.id);
    check(
      "ImmutableLcmStore invalidates cache on same-size/same-mtime inode-swap rename",
      swappedStat.size === origStat.size &&
        swappedStat.ino !== origStat.ino &&
        afterSwap?.content === "payload-BBBB",
      `content=${afterSwap?.content}`,
    );

    // 2. Zero-body index() + offset-seeked expand() + byte-bounded LRU body cache
    const writer = new ImmutableLcmStore("lru-sess", c42Dir);
    const a = writer.append("alpha", "A".repeat(250));
    const b = writer.append("beta", "B".repeat(250));
    const c = writer.append("gamma", "C".repeat(250));

    const reader = new ImmutableLcmStore("lru-sess", c42Dir, { maxBodyCacheBytes: 420 });
    const metaList = reader.index(10);
    const statsAfterIndex = reader.getBodyCacheStats();
    check(
      "index() loads metadata without populating body cache (zero-body)",
      metaList.length === 3 &&
        metaList.map((m) => m.id).join(",") === `${a.id},${b.id},${c.id}` &&
        statsAfterIndex.entries === 0 &&
        statsAfterIndex.bytes === 0,
      JSON.stringify(statsAfterIndex),
    );

    const expB = reader.expand(b.id, 10, 40);
    const statsAfterExpand = reader.getBodyCacheStats();
    check(
      "offset-seeked expand() returns exact slice and caches only accessed body within byte cap",
      Boolean(expB && expB.text === "B".repeat(40) && expB.offsetBytes === 10 && expB.hasMore) &&
        statsAfterExpand.entries === 1 &&
        statsAfterExpand.bytes <= 420,
      JSON.stringify(statsAfterExpand),
    );

    // Reading c evicts b because 250+64+5 (~319B) * 2 > 420B
    const gotC = reader.getById(c.id);
    const statsAfterC = reader.getBodyCacheStats();
    check(
      "LRU body cache stays strictly within maxBodyCacheBytes cap",
      gotC?.content === "C".repeat(250) && statsAfterC.entries === 1 && statsAfterC.bytes <= 420,
      JSON.stringify(statsAfterC),
    );

    // 3. Content-collision check: same 10-hex ID with different body triggers linear suffix probe
    const colStore = new ImmutableLcmStore("col-sess", c42Dir);
    const targetRec = colStore.append("col-lbl", "real-content-v1");
    // Overwrite stored line with the same ID but different content to simulate a 10-hex hash collision
    const forgedLine =
      JSON.stringify({
        id: targetRec.id,
        ts: targetRec.ts,
        label: "col-lbl",
        bytes: Buffer.byteLength("forged-other-body", "utf-8"),
        content: "forged-other-body",
      }) + "\n";
    const tmpForge = path.join(colStore.storeDir, "forge.jsonl");
    fs.writeFileSync(tmpForge, forgedLine, { mode: 0o600 });
    fs.renameSync(tmpForge, colStore.storeFile);

    const probed = colStore.append("col-lbl", "real-content-v1");
    const dedupProbed = colStore.append("col-lbl", "real-content-v1");
    check(
      "append() probes suffixed ID on content mismatch and deduplicates on exact match",
      probed.id === `${targetRec.id}-1` &&
        dedupProbed.id === probed.id &&
        colStore.getById(targetRec.id)?.content === "forged-other-body" &&
        colStore.getById(probed.id)?.content === "real-content-v1" &&
        colStore.index(10).length === 2,
      `probed=${probed.id}, dedup=${dedupProbed.id}`,
    );

    // 4. Optional DAG fields omitted when unset, persisted when provided
    const dagStore = new ImmutableLcmStore("dag-sess", c42Dir);
    const plain = dagStore.append("plain", "raw body");
    const condensed = dagStore.append("condensed", "summary body", {
      kind: "condensed",
      depth: 2,
      parentIds: [plain.id],
      tokenEstimate: 128,
    });
    const rawLines = fs.readFileSync(dagStore.storeFile, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    const dagIdx = dagStore.index(10);
    check(
      "LcmRecord omits optional DAG fields when unset and persists them when provided",
      !("kind" in rawLines[0]) &&
        !("depth" in rawLines[0]) &&
        !("parentIds" in rawLines[0]) &&
        !("tokenEstimate" in rawLines[0]) &&
        rawLines[1].kind === "condensed" &&
        rawLines[1].depth === 2 &&
        rawLines[1].parentIds?.[0] === plain.id &&
        rawLines[1].tokenEstimate === 128 &&
        dagIdx[1].kind === "condensed" &&
        dagIdx[1].depth === 2 &&
        condensed.tokenEstimate === 128,
    );

    // 5. Opt-in Level-2 head-tail structural budgeting keeps both head and tail within budget
    const pointerId = "lcm-abcdef0123";
    const suffix = `\n[lcm: archived verbatim at ${pointerId}]`;
    const s1 = "# Header: Build Run";
    const s2 = "WARN pkg/mid1.ts:10: intermediate warning one";
    const s3 = "WARN pkg/mid2.ts:20: intermediate warning two";
    const s4 = "ERROR pkg/end.ts:99: fatal root cause";
    const doc = [s1, "noise a", s2, "noise b", s3, "noise c", s4].join("\n");
    const htBudget = Buffer.byteLength(`${s1}\n...\n${s4}`, "utf-8") + Buffer.byteLength(suffix, "utf-8");
    const htRes = escalateCompact(doc, htBudget, pointerId, { level2Mode: "head-tail" });
    const leadRes = escalateCompact(doc, htBudget, pointerId);
    check(
      "opt-in head-tail Level-2 preserves leading context and trailing error within exact UTF-8 budget",
      htRes.level === 2 &&
        Buffer.byteLength(htRes.text, "utf-8") <= htBudget &&
        htRes.text.includes(s1) &&
        htRes.text.includes("...") &&
        htRes.text.includes(s4) &&
        !htRes.text.includes(s3) &&
        leadRes.level === 2 &&
        leadRes.text.includes(s1) &&
        !leadRes.text.includes(s4),
      `ht=${JSON.stringify(htRes.text)}`,
    );

    // 6. SubtaskStackMachine push stays in-memory without polluting store.jsonl; opt-in checkpoint restores state
    const ckStore = new ImmutableLcmStore("ck-sess", c42Dir);
    const sm1 = new SubtaskStackMachine(ckStore);
    sm1.push("probe-only", 3);
    check("SubtaskStackMachine.push does not pollute store.jsonl", ckStore.index(10).length === 0);
    const ckRec = sm1.checkpoint();
    const sm2 = new SubtaskStackMachine(ckStore);
    const restored = sm2.restoreCheckpoint(ckRec.id);
    check(
      "SubtaskStackMachine opt-in checkpoint/restore round-trips active frames",
      restored &&
        ckRec.kind === "checkpoint" &&
        sm2.getActiveFrames().length === 1 &&
        sm2.getActiveFrames()[0].name === "probe-only" &&
        sm2.getActiveFrames()[0].startIndex === 3,
    );
  } finally {
    fs.rmSync(c42Dir, { recursive: true, force: true });
  }
}

console.log(`lcm-core: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
