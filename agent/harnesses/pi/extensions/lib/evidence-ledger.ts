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
