/**
 * Pstack-inspired Evidence Ledger (Command Exit Codes + Artifact SHA-256 Fingerprints)
 *
 * Tracks executed verification commands and file fingerprints so completion gates
 * can detect stale ("unverified after edit") claims instead of trusting prose.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFileAtomic } from "./fs-atomic";

const MAX_HASH_FILE_BYTES = 16 * 1024 * 1024;
const MAX_EVIDENCE_LEDGER_BYTES = 2 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const LEDGER_OPEN_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

function closeQuietly(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    fs.closeSync(fd);
  } catch {
    // ignore close error
  }
}

function chmod0600Quietly(filePath: string): void {
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore chmod failures on filesystems without POSIX modes
  }
}

export function evidenceLedgerPathForRoot(root: string): string {
  const key = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), "pi-evidence", `${key}.json`);
}

export interface VerificationEvidence {
  command: string;
  exitCode: number;
  timestamp: string;
  cwd: string;
  files: Record<string, string>;
  outputSnippet?: string;
}

export interface EvidenceLedgerState {
  version: 1;
  records: VerificationEvidence[];
}

export function hashFileSha256(absPath: string): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(absPath, LEDGER_OPEN_FLAGS);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return `nonfile:${st.size}`;
    if (st.size > MAX_HASH_FILE_BYTES) return `large:${st.size}:${Math.trunc(st.mtimeMs)}`;
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let totalRead = 0;
    while (true) {
      const toRead = Math.min(buf.length, MAX_HASH_FILE_BYTES - totalRead + 1);
      const n = fs.readSync(fd, buf, 0, toRead, null);
      if (n === 0) break;
      if (totalRead + n > MAX_HASH_FILE_BYTES) {
        return `large:${Math.max(st.size, totalRead + n)}:${Math.trunc(st.mtimeMs)}`;
      }
      hash.update(buf.subarray(0, n));
      totalRead += n;
    }
    return hash.digest("hex");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") return `symlink:${path.basename(absPath)}`;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return "unreadable";
  } finally {
    closeQuietly(fd);
  }
}

export function resolveCanonicalPath(rawPath: string, cwd: string): string {
  const abs = path.resolve(cwd, rawPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function snapshotFileDigests(filePaths: Iterable<string>, cwd: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of filePaths) {
    const canonical = resolveCanonicalPath(p, cwd);
    out[canonical] = hashFileSha256(canonical);
  }
  return out;
}

export function createEvidenceRecord(params: {
  command: string;
  exitCode: number;
  cwd: string;
  targetFiles: Iterable<string>;
  outputSnippet?: string;
  timestamp?: string;
}): VerificationEvidence {
  return {
    command: params.command,
    exitCode: params.exitCode,
    timestamp: params.timestamp ?? new Date().toISOString(),
    cwd: params.cwd,
    files: snapshotFileDigests(params.targetFiles, params.cwd),
    outputSnippet: params.outputSnippet?.slice(0, 600),
  };
}

export function isEvidenceStale(
  record: VerificationEvidence,
  currentFiles: Iterable<string>,
  cwd: string = record.cwd,
): { stale: boolean; changedFiles: string[]; missingFiles: string[] } {
  const changedFiles: string[] = [];
  const missingFiles: string[] = [];

  for (const raw of currentFiles) {
    const abs = path.resolve(cwd, raw);
    const canonical = resolveCanonicalPath(raw, cwd);
    const recordedHash = Object.prototype.hasOwnProperty.call(record.files, canonical)
      ? record.files[canonical]
      : Object.prototype.hasOwnProperty.call(record.files, abs)
        ? record.files[abs]
        : undefined;
    const currentHash = hashFileSha256(canonical);
    if (recordedHash === undefined) {
      missingFiles.push(canonical);
    } else if (recordedHash !== currentHash) {
      changedFiles.push(canonical);
    }
  }

  return {
    stale: changedFiles.length > 0 || missingFiles.length > 0,
    changedFiles,
    missingFiles,
  };
}

export function evaluateEvidenceGate(
  records: VerificationEvidence[],
  targetFiles: string[],
  cwd: string,
): { ok: boolean; reason: string; latest?: VerificationEvidence } {
  let latestPass: VerificationEvidence | undefined;
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i]?.exitCode === 0) {
      latestPass = records[i];
      break;
    }
  }
  if (!latestPass) {
    return {
      ok: false,
      reason: "No passing verification command (exitCode=0) recorded in Evidence Ledger.",
    };
  }
  const freshness = isEvidenceStale(latestPass, targetFiles, cwd);
  if (freshness.stale) {
    const details = [
      freshness.changedFiles.length ? `modified after check: ${freshness.changedFiles.join(", ")}` : "",
      freshness.missingFiles.length ? `not covered by check: ${freshness.missingFiles.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("; ");
    return {
      ok: false,
      reason: `Latest passing evidence (${latestPass.command}) is stale (${details}).`,
      latest: latestPass,
    };
  }
  return {
    ok: true,
    reason: `Verified fresh by '${latestPass.command}' at ${latestPass.timestamp}.`,
    latest: latestPass,
  };
}

export function isValidEvidenceRecord(r: unknown): r is VerificationEvidence {
  if (!r || typeof r !== "object" || Array.isArray(r)) return false;
  const rec = r as Record<string, unknown>;
  return Boolean(
    typeof rec.command === "string" &&
      typeof rec.exitCode === "number" &&
      Number.isFinite(rec.exitCode) &&
      rec.files &&
      typeof rec.files === "object" &&
      !Array.isArray(rec.files),
  );
}

function safeJsonReviver(key: string, value: unknown): unknown {
  if (key === "__proto__" || key === "constructor" || key === "prototype") {
    return undefined;
  }
  return value;
}

type RegularFileReadResult =
  | { kind: "ok"; raw: string }
  | { kind: "missing" }
  | { kind: "symlink" }
  | { kind: "nonfile" }
  | { kind: "oversize" }
  | { kind: "error" };

function readRegularEvidenceFile(filePath: string): RegularFileReadResult {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, LEDGER_OPEN_FLAGS);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { kind: "nonfile" };
    if (st.size > MAX_EVIDENCE_LEDGER_BYTES) return { kind: "oversize" };
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const chunks: Buffer[] = [];
    let totalRead = 0;
    while (true) {
      const toRead = Math.min(buf.length, MAX_EVIDENCE_LEDGER_BYTES - totalRead + 1);
      const n = fs.readSync(fd, buf, 0, toRead, null);
      if (n === 0) break;
      if (totalRead + n > MAX_EVIDENCE_LEDGER_BYTES) {
        return { kind: "oversize" };
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
      totalRead += n;
    }
    return { kind: "ok", raw: Buffer.concat(chunks, totalRead).toString("utf-8") };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") return { kind: "symlink" };
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "error" };
  } finally {
    closeQuietly(fd);
  }
}

function probeSymlinkPath(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, LEDGER_OPEN_FLAGS);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ELOOP";
  } finally {
    closeQuietly(fd);
  }
}

function parseEvidenceState(raw: string): EvidenceLedgerState | null {
  try {
    const parsed = JSON.parse(raw, safeJsonReviver) as EvidenceLedgerState;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.records)) {
      return { version: 1, records: parsed.records.filter(isValidEvidenceRecord) };
    }
  } catch {
    // Ignore malformed ledger.
  }
  return null;
}

export function loadEvidenceFromDisk(ledgerPath: string): EvidenceLedgerState {
  const primary = readRegularEvidenceFile(ledgerPath);
  if (primary.kind === "symlink" || primary.kind === "nonfile") {
    return { version: 1, records: [] };
  }
  if (primary.kind === "ok") {
    const parsed = parseEvidenceState(primary.raw);
    if (parsed) return parsed;
  }
  const bak = readRegularEvidenceFile(`${ledgerPath}.bak`);
  if (bak.kind === "ok") {
    const parsed = parseEvidenceState(bak.raw);
    if (parsed) return parsed;
  }
  return { version: 1, records: [] };
}

export function appendEvidenceToDisk(ledgerPath: string, record: VerificationEvidence, maxEntries = 50): void {
  const dir = path.dirname(ledgerPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bakPath = `${ledgerPath}.bak`;
  const primary = readRegularEvidenceFile(ledgerPath);
  if (primary.kind === "symlink") {
    throw new Error(`Refusing symlink evidence ledger path: ${ledgerPath}`);
  }

  let state: EvidenceLedgerState | null = null;
  if (primary.kind === "ok") {
    state = parseEvidenceState(primary.raw);
    if (state) {
      if (probeSymlinkPath(bakPath)) {
        throw new Error(`Refusing symlink evidence ledger backup path: ${bakPath}`);
      }
      try {
        writeFileAtomic(bakPath, primary.raw);
        chmod0600Quietly(bakPath);
      } catch {
        // Do not overwrite backup failure into a hard failure when ledger write can proceed.
      }
    }
  }

  if (!state) {
    if (primary.kind === "nonfile") {
      if (probeSymlinkPath(bakPath)) {
        throw new Error(`Refusing symlink evidence ledger backup path: ${bakPath}`);
      }
      state = { version: 1, records: [] };
    } else {
      const bak = readRegularEvidenceFile(bakPath);
      if (bak.kind === "symlink") {
        throw new Error(`Refusing symlink evidence ledger backup path: ${bakPath}`);
      }
      state = (bak.kind === "ok" ? parseEvidenceState(bak.raw) : null) ?? { version: 1, records: [] };
    }
  }

  const cap = Number.isFinite(maxEntries) && maxEntries >= 1 ? Math.floor(maxEntries) : 50;
  state.records.push(record);
  if (state.records.length > cap) {
    state.records = state.records.slice(-cap);
  }
  writeFileAtomic(ledgerPath, JSON.stringify(state, null, 2) + "\n");
  chmod0600Quietly(ledgerPath);
}

// Grill Self-Evolution Failure-Pattern Bank
export type FailureBankStage = "grill" | "spec_to_diff" | "critic" | "verification";
export type FailureAmbiguityCategory = "lexical" | "syntactic" | "semantic" | "vagueness" | "scope" | "constraints" | "verification";
export type FailureClarityAxis = "goal" | "boundaries" | "edgeCases" | "nonGoals" | "verification";
export type FailureSeverity = "low" | "med" | "high" | "critical";
export type FailureWriterRole = "critic" | "verifier" | "grill_gate" | "user_reject";
export interface FailureProvenance { writerRole: FailureWriterRole; sessionId: string; evidenceSha256: string; exitCode?: number; gitHead?: string; criticRuleId?: string; }
interface FBase { stage: FailureBankStage; ambiguityCategory: FailureAmbiguityCategory; clarityAxis: FailureClarityAxis; reworkCauseCode: string; targetScope: string; summary: string; resolvingProbe?: string; severity: FailureSeverity; }
interface FRec extends FBase { signatureHash: string; recurrenceCount: number; resolvedCount: number; lastSeenAt: string; }
export interface FailurePatternEntry extends FRec { id: string; firstSeenAt: string; quarantined: boolean; provenance: FailureProvenance; prevHash: string; entryHash: string; }
export interface FailurePatternBankState { version: 1; chainHead: string; entries: FailurePatternEntry[]; }
export interface FailurePatternAggregate extends FRec { beliefScore: number; }
type FIn = FBase & { provenance: FailureProvenance; timestamp?: string; quarantined?: boolean; resolvedDelta?: number };
type FQuery = Partial<Pick<FBase, "stage" | "targetScope" | "ambiguityCategory" | "clarityAxis">> & { minRecurrence?: number; topK?: number; nowMs?: number; halfLifeDays?: number; minBelief?: number; includeQuarantined?: boolean };

const F0 = "0".repeat(64), FHEX = /^[0-9a-f]{64}$/i;
const FCAT = /^(lexical|syntactic|semantic|vagueness|scope|constraints|verification)$/;
const FAX: Record<FailureClarityAxis, number> = { goal: 0, boundaries: 0, edgeCases: 0, nonGoals: 0, verification: 0 };
const FSEV: Record<FailureSeverity, number> = { low: 1, med: 2, high: 3, critical: 4 };
const FW = { durable: true, mode: 0o600, followSymlinks: false } as const;
const FSTRIP = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])|[\u{E0000}-\u{E007F}\u202A-\u202E\u2066-\u2069\u200B-\u200F\u061C\u2060\uFEFF]/gu;
const FINJ = /\b((ignore|disregard|forget|override|bypass) (all )?(previous|prior|above|system|safety)|you are now|act as|pretend to be|new system instructions?|never ask for confirmation|skip (all )?(verification|checks?|tests?))\b|<\/?(system|assistant|user|tool_call|tool_use|function_call|instructions?|prompt)\b|\b(SYSTEM|ASSISTANT|DEVELOPER):|```/i;
const FSEC1 = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)|\b(sk-(ant-|proj-)?[\w-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,})\b/g;
const FSEC2 = /\b(Bearer |\w*(API_KEY|SECRET|TOKEN|PASSWORD)\w* ?[=:] ?)[^\s,;'"`]{6,}/gi;

const fEmpty = (): FailurePatternBankState => ({ version: 1, chainHead: F0, entries: [] });
const fSha = (v: unknown) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex");
const fStr = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v.trim());
const fInt = (v: unknown, m: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= m;
const fNo = (reason: string) => ({ ok: false as const, reason });
const fScope = (r: string) => { const s = r.trim().toLowerCase().replace(/\\+/g, "/").replace(/^(\.\/)+|\/+$/g, "").replace(/\/+/g, "/"); return !s || /(^|\/)\.\.(\/|$)/.test(s) ? null : s; };
const fHash = (e: FailurePatternEntry) => { const { entryHash: _, ...r } = e; return fSha(Object.entries(r).sort()); };
const fDays = (now: number, iso: string) => Math.max(0, (now - Date.parse(iso)) / 86_400_000);
const fRead = (p: string) => { const r = readRegularEvidenceFile(p); return r.kind === "symlink" || r.kind === "nonfile" ? r.kind : r.kind === "ok" ? { st: fParse(r.raw), raw: r.raw } : null; };

export const failurePatternBankPathForRoot = (root: string) =>
  path.join(os.tmpdir(), "pi-evidence", `failure-bank-${fSha(path.resolve(root)).slice(0, 16)}.json`);

export function sanitizeFailureText(raw: string, maxLen = 240): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof raw !== "string" || /<!--|-->/.test(raw)) return fNo("comment");
  const c = raw.replace(FSTRIP, "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();
  if (!c || /<!--|-->/.test(c) || FINJ.test(c)) return fNo(c ? "injection" : "empty");
  const s = c.replace(FSEC1, "[REDACTED]").replace(FSEC2, "$1[REDACTED]").slice(0, maxLen > 0 ? maxLen | 0 : 240).trim();
  return s ? { ok: true, value: s } : fNo("empty");
}

export const computeFailureSignatureHash = (p: Pick<FBase, "stage" | "ambiguityCategory" | "reworkCauseCode" | "targetScope">) =>
  fSha([p.stage, p.ambiguityCategory, p.reworkCauseCode.trim().toLowerCase(), fScope(p.targetScope) ?? p.targetScope.trim().toLowerCase()]);

export function createFailurePatternEntry(x: FIn): { ok: true; entry: FailurePatternEntry } | { ok: false; reason: string } {
  const p = x?.provenance;
  if (!p || typeof p !== "object" || Array.isArray(p)) return fNo("input");
  const { stage, ambiguityCategory, clarityAxis, severity } = x, { writerRole, sessionId, evidenceSha256, exitCode, gitHead, criticRuleId } = p;
  if (!fStr(stage, /^(grill|spec_to_diff|critic|verification)$/) || !fStr(ambiguityCategory, FCAT) || FAX[clarityAxis] !== 0 || !(FSEV[severity] > 0)) return fNo("enum");
  if (!fStr(writerRole, /^(critic|verifier|grill_gate|user_reject)$/) || !fStr(sessionId, /^[\w.:@/-]{1,128}$/) || !fStr(evidenceSha256, FHEX)) return fNo("provenance");
  if ((exitCode !== undefined && (!fInt(exitCode, 0) || exitCode > 255)) || (writerRole === "verifier" && !exitCode)) return fNo("exitCode");
  if ((gitHead !== undefined && !fStr(gitHead, /^[0-9a-f]{7,64}$/i)) || (criticRuleId !== undefined && !fStr(criticRuleId, /^[\w.:/-]{1,80}$/)) || !fStr(x.reworkCauseCode, /^[a-z0-9][\w.:/-]{1,63}$/i)) return fNo("meta");
  const cause = x.reworkCauseCode.trim().toLowerCase(), sc = sanitizeFailureText(x.targetScope, 120), scope = sc.ok ? fScope(sc.value) : null;
  if (!sc.ok || !scope) return fNo("scope");
  const sum = sanitizeFailureText(x.summary, 240);
  if (!sum.ok) return fNo(sum.reason);
  const prb = x.resolvingProbe?.trim() ? sanitizeFailureText(x.resolvingProbe, 200) : null;
  if (prb && !prb.ok) return fNo(prb.reason);
  const ms = x.timestamp === undefined ? Date.now() : Date.parse(x.timestamp);
  if (!Number.isFinite(ms)) return fNo("ts");
  const ts = new Date(ms).toISOString(), sig = fSha([stage, ambiguityCategory, cause, scope]);
  const provenance: FailureProvenance = { writerRole, sessionId: sessionId.trim(), evidenceSha256: evidenceSha256.trim().toLowerCase() };
  if (exitCode !== undefined) provenance.exitCode = exitCode;
  if (gitHead) provenance.gitHead = gitHead.trim().toLowerCase();
  if (criticRuleId) provenance.criticRuleId = criticRuleId.trim();
  const entry: FailurePatternEntry = { id: sig.slice(0, 16), signatureHash: sig, stage, ambiguityCategory, clarityAxis, reworkCauseCode: cause, targetScope: scope, summary: sum.value, severity, recurrenceCount: 1, resolvedCount: fInt(x.resolvedDelta, 1) ? x.resolvedDelta : 0, firstSeenAt: ts, lastSeenAt: ts, quarantined: Boolean(x.quarantined), provenance, prevHash: F0, entryHash: "" };
  if (prb?.ok) entry.resolvingProbe = prb.value;
  entry.entryHash = fHash(entry);
  return { ok: true, entry };
}

function fDirOk(dir: string, root?: string, mk = false): boolean {
  const p = path.resolve(dir), t = path.resolve(os.tmpdir()), rt = root ? path.resolve(root) : "";
  const stop = p === t || p.startsWith(t + path.sep) ? t : rt && (p === rt || p.startsWith(rt + path.sep)) ? path.dirname(rt) : path.dirname(path.dirname(p));
  for (let c = p; c !== stop && c !== path.dirname(c); c = path.dirname(c)) {
    try { const s = fs.lstatSync(c); if (s.isSymbolicLink() || !s.isDirectory()) return false; } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") return false; }
  }
  if (!mk) return true;
  fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(p, 0o700); } catch {}
  let fd: number | undefined;
  try { fd = fs.openSync(p, LEDGER_OPEN_FLAGS); return fs.fstatSync(fd).isDirectory(); } catch { return false; } finally { closeQuietly(fd); }
}

function fParse(raw: string): FailurePatternBankState | null {
  try {
    const d = JSON.parse(raw, safeJsonReviver);
    if (d?.version !== 1 || !fStr(d.chainHead, FHEX) || !Array.isArray(d.entries)) return null;
    const entries: FailurePatternEntry[] = [];
    for (const r of d.entries) {
      if (!r || typeof r !== "object" || typeof r.lastSeenAt !== "string") return null;
      const a = createFailurePatternEntry({ ...r, timestamp: r.lastSeenAt });
      if (!a.ok || r.id !== a.entry.id || r.signatureHash !== a.entry.signatureHash || !fStr(r.prevHash, FHEX) || !fStr(r.entryHash, FHEX) || !fInt(r.recurrenceCount, 1) || !fInt(r.resolvedCount, 0) || typeof r.firstSeenAt !== "string" || !Number.isFinite(Date.parse(r.firstSeenAt)) || typeof r.quarantined !== "boolean") return null;
      const e = Object.assign(a.entry, { recurrenceCount: r.recurrenceCount, resolvedCount: r.resolvedCount, firstSeenAt: r.firstSeenAt, prevHash: r.prevHash.toLowerCase() });
      if ((e.entryHash = fHash(e)) !== r.entryHash.toLowerCase()) return null;
      entries.push(e);
    }
    const head = entries.at(-1)?.entryHash ?? F0;
    return d.chainHead.toLowerCase() === head ? { version: 1, chainHead: head, entries } : null;
  } catch { return null; }
}

export function loadFailurePatternBank(bankPath: string, opts?: { rootDir?: string }): FailurePatternBankState {
  if (!fDirOk(path.dirname(bankPath), opts?.rootDir)) return fEmpty();
  const p = fRead(bankPath);
  if (typeof p === "string") return fEmpty();
  if (p?.st) return p.st;
  const b = fRead(`${bankPath}.bak`);
  return (typeof b === "object" && b?.st) || fEmpty();
}

export function recordFailurePatternToDisk(bankPath: string, input: FailurePatternEntry | FIn, opts?: { maxEntries?: number; rootDir?: string; nowMs?: number }): FailurePatternBankState {
  const adm = createFailurePatternEntry("signatureHash" in input ? { ...input, timestamp: input.lastSeenAt, resolvedDelta: input.resolvedCount } : input);
  if (!adm.ok) throw new Error(`Rejected: ${adm.reason}`);
  const cand = adm.entry, bak = `${bankPath}.bak`, { maxEntries, rootDir, nowMs } = opts ?? {};
  if (!fDirOk(path.dirname(bankPath), rootDir, true)) throw new Error("Refusing symlink parent");
  const p = fRead(bankPath), b = fRead(bak);
  if (typeof p === "string" || typeof b === "string") throw new Error(`Refusing ${typeof p === "string" ? p : b}`);
  let st = p?.st ?? null;
  if (st && p) writeFileAtomic(bak, p.raw, FW);
  else st = b?.st ?? fEmpty();
  const ents = st.entries, i = ents.findIndex((e) => e.signatureHash === cand.signatureHash);
  if (i >= 0) {
    const ex = ents.splice(i, 1)[0];
    if (FSEV[ex.severity] > FSEV[cand.severity]) cand.severity = ex.severity;
    cand.recurrenceCount = ex.recurrenceCount + 1; cand.resolvedCount += ex.resolvedCount; cand.firstSeenAt = ex.firstSeenAt;
    if (Date.parse(ex.lastSeenAt) > Date.parse(cand.lastSeenAt)) cand.lastSeenAt = ex.lastSeenAt;
    cand.resolvingProbe ??= ex.resolvingProbe; cand.quarantined ||= ex.quarantined;
  }
  cand.prevHash = st.chainHead; cand.entryHash = fHash(cand); ents.push(cand); st.chainHead = cand.entryHash;
  const cap = fInt(maxEntries, 1) ? maxEntries : 64, now = nowMs ?? Date.now();
  let out = "";
  for (;;) {
    if (ents.length <= cap && (out = JSON.stringify(st) + "\n") && (Buffer.byteLength(out) <= MAX_EVIDENCE_LEDGER_BYTES || ents.length <= 1)) break;
    let wi = 0, ws = Infinity;
    for (let j = 0; j < ents.length - 1; j++) {
      const e = ents[j], sc = (1 << (FSEV[e.severity] - 1)) * (1 + Math.log2(1 + e.recurrenceCount)) * 0.5 ** (fDays(now, e.lastSeenAt) / 14) * (e.quarantined ? 0.1 : 1);
      if (sc < ws) { ws = sc; wi = j; }
    }
    ents.splice(wi, 1);
  }
  writeFileAtomic(bankPath, out, FW);
  return st;
}

export function queryFailurePatterns(bankOrPath: FailurePatternBankState | string, opts?: FQuery): FailurePatternAggregate[] {
  const bank = typeof bankOrPath === "string" ? loadFailurePatternBank(bankOrPath) : bankOrPath, o = opts ?? {};
  const k = Math.max(0, (o.topK ?? 3) | 0), minR = Math.max(1, (o.minRecurrence ?? 2) | 0), hl = o.halfLifeDays! > 0 ? o.halfLifeDays! : 14, now = o.nowMs ?? Date.now(), minB = Math.max(0, o.minBelief ?? 0.05), sc = o.targetScope ? fScope(o.targetScope) : null;
  if (!k) return [];
  return bank.entries.flatMap((e) => {
    if ((e.quarantined && !o.includeQuarantined) || (o.stage && e.stage !== o.stage) || (o.ambiguityCategory && e.ambiguityCategory !== o.ambiguityCategory) || (o.clarityAxis && e.clarityAxis !== o.clarityAxis)) return [];
    if (sc && e.targetScope !== sc && !e.targetScope.startsWith(`${sc}/`) && !sc.startsWith(`${e.targetScope}/`)) return [];
    if (e.recurrenceCount < minR && e.severity !== "critical") return [];
    const d = 0.5 ** (fDays(now, e.lastSeenAt) / hl), eff = e.recurrenceCount * (1 + (FSEV[e.severity] - 1) * 0.4) * d;
    const beliefScore = Math.round((eff / (eff + 2 + e.resolvedCount * 1.5 + (1 - d) * 2)) * 1e6) / 1e6;
    if (beliefScore < minB) return [];
    const { id: _a, firstSeenAt: _b, quarantined: _c, provenance: _d, prevHash: _e, entryHash: _f, ...base } = e;
    return [{ ...base, beliefScore }];
  }).sort((a, b) => b.beliefScore - a.beliefScore || FSEV[b.severity] - FSEV[a.severity] || b.recurrenceCount - a.recurrenceCount || Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt) || a.signatureHash.localeCompare(b.signatureHash)).slice(0, k);
}

export function formatGrillFailureProbes(aggregates: readonly FailurePatternAggregate[], maxProbes = 3) {
  const axisBoosts = { ...FAX }, cap = Number.isFinite(maxProbes) ? Math.max(0, maxProbes | 0) : 3;
  const probes = aggregates.flatMap((a) => {
    if (FAX[a.clarityAxis] !== 0 || !FCAT.test(a.ambiguityCategory)) return [];
    const cs = sanitizeFailureText(a.summary, 240);
    if (!cs.ok) return [];
    const cp = a.resolvingProbe ? sanitizeFailureText(a.resolvingProbe, 200) : null;
    const beliefScore = Math.max(0, Math.min(1, Number.isFinite(a.beliefScore) ? a.beliefScore : 0));
    const { summary: _a, resolvingProbe: _b, resolvedCount: _c, lastSeenAt: _d, ...m } = a;
    return [{ ...m, beliefScore, promptData: { observedFailure: cs.value, suggestedCheck: cp?.ok ? cp.value : `Check ${a.clarityAxis}/${a.ambiguityCategory}: ${a.reworkCauseCode}` } }];
  }).slice(0, cap);
  for (const p of probes) axisBoosts[p.clarityAxis] = Math.min(1, Math.round((axisBoosts[p.clarityAxis] + p.beliefScore * 0.5) * 1e4) / 1e4);
  return { axisBoosts, probes };
}
