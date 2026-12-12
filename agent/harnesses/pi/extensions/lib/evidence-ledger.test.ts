import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendEvidenceToDisk,
  createEvidenceRecord,
  evaluateEvidenceGate,
  evidenceLedgerPathForRoot,
  hashFileSha256,
  isEvidenceStale,
  isValidEvidenceRecord,
  loadEvidenceFromDisk,
  resolveCanonicalPath,
  snapshotFileDigests,
} from "./evidence-ledger";

describe("evidence-ledger", () => {
  test("detects fresh vs stale artifact fingerprints", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-ledger-"));
    try {
      const fileA = path.join(tmp, "a.ts");
      const fileB = path.join(tmp, "b.ts");
      fs.writeFileSync(fileA, "export const a = 1;\n");
      fs.writeFileSync(fileB, "export const b = 2;\n");

      const rec = createEvidenceRecord({
        command: "bun test",
        exitCode: 0,
        cwd: tmp,
        targetFiles: [fileA],
      });

      expect(isEvidenceStale(rec, [fileA], tmp).stale).toBe(false);
      expect(evaluateEvidenceGate([rec], [fileA], tmp).ok).toBe(true);

      // Missing newly edited file triggers stale gate
      expect(evaluateEvidenceGate([rec], [fileA, fileB], tmp).ok).toBe(false);

      // Modifying fileA after passing check invalidates fingerprint
      fs.writeFileSync(fileA, "export const a = 999;\n");
      const staleRes = evaluateEvidenceGate([rec], [fileA], tmp);
      expect(staleRes.ok).toBe(false);
      expect(staleRes.reason).toContain("stale");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rejects when only failing verification commands exist", () => {
    const rec = createEvidenceRecord({
      command: "make test",
      exitCode: 2,
      cwd: "/tmp",
      targetFiles: [],
    });
    const gate = evaluateEvidenceGate([rec], [], "/tmp");
    expect(gate.ok).toBe(false);
    expect(gate.reason).toContain("No passing verification command");
  });

  test("persists and reloads bounded ledger JSON", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-disk-"));
    try {
      const ledgerPath = path.join(tmp, "evidence.json");
      for (let i = 0; i < 5; i++) {
        appendEvidenceToDisk(
          ledgerPath,
          createEvidenceRecord({
            command: `cmd-${i}`,
            exitCode: 0,
            cwd: tmp,
            targetFiles: [],
          }),
          3,
        );
      }
      const loaded = loadEvidenceFromDisk(ledgerPath);
      expect(loaded.records).toHaveLength(3);
      expect(loaded.records[0].command).toBe("cmd-2");
      expect(evidenceLedgerPathForRoot(tmp)).toBe(evidenceLedgerPathForRoot(path.join(tmp, ".")));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("resolveCanonicalPath normalizes symlinked cwds and keeps legacy abs fallback", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-canon-"));
    try {
      const realDir = path.join(tmp, "real");
      const linkDir = path.join(tmp, "link");
      fs.mkdirSync(realDir, { recursive: true });
      fs.symlinkSync(realDir, linkDir);

      const fileReal = path.join(realDir, "a.ts");
      fs.writeFileSync(fileReal, "export const x = 1;\n");

      const resolvedFromLink = resolveCanonicalPath("a.ts", linkDir);
      const resolvedFromReal = resolveCanonicalPath("a.ts", realDir);
      expect(resolvedFromLink).toBe(resolvedFromReal);
      expect(resolvedFromLink).toBe(fs.realpathSync(fileReal));

      // Missing files fall back cleanly to path.resolve(cwd, rawPath)
      expect(resolveCanonicalPath("missing.ts", realDir)).toBe(path.resolve(realDir, "missing.ts"));

      // Snapshot via symlinked cwd matches gate check via canonical cwd
      const rec = createEvidenceRecord({
        command: "bun test",
        exitCode: 0,
        cwd: linkDir,
        targetFiles: ["a.ts"],
      });
      expect(isEvidenceStale(rec, ["a.ts"], realDir).stale).toBe(false);
      expect(evaluateEvidenceGate([rec], [fileReal], realDir).ok).toBe(true);

      // Backward compatibility: legacy record keyed by un-canonicalized path
      const legacyRec = {
        command: "bun test",
        exitCode: 0,
        timestamp: new Date().toISOString(),
        cwd: linkDir,
        files: { [path.join(linkDir, "a.ts")]: hashFileSha256(fileReal) },
      };
      expect(isEvidenceStale(legacyRec, ["a.ts"], linkDir).stale).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("refuses live and dangling symlinks for ledger and backup paths", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-symlink-"));
    try {
      const validTarget = path.join(tmp, "secret.json");
      fs.writeFileSync(
        validTarget,
        JSON.stringify({
          version: 1,
          records: [createEvidenceRecord({ command: "hijack", exitCode: 0, cwd: tmp, targetFiles: [] })],
        }),
      );

      // Dangling symlink at ledgerPath
      const danglingLedger = path.join(tmp, "dangling.json");
      fs.symlinkSync(path.join(tmp, "does-not-exist.json"), danglingLedger);
      expect(loadEvidenceFromDisk(danglingLedger).records).toEqual([]);
      expect(() =>
        appendEvidenceToDisk(danglingLedger, createEvidenceRecord({ command: "c1", exitCode: 0, cwd: tmp, targetFiles: [] })),
      ).toThrow();
      expect(fs.existsSync(path.join(tmp, "does-not-exist.json"))).toBe(false);

      // Live symlink at ledgerPath
      const liveLedger = path.join(tmp, "live.json");
      fs.symlinkSync(validTarget, liveLedger);
      expect(loadEvidenceFromDisk(liveLedger).records).toEqual([]);
      expect(() =>
        appendEvidenceToDisk(liveLedger, createEvidenceRecord({ command: "c2", exitCode: 0, cwd: tmp, targetFiles: [] })),
      ).toThrow();

      // Corrupt primary + symlinked .bak -> loadEvidenceFromDisk refuses .bak symlink
      const corruptPrimary = path.join(tmp, "corrupt-with-symlink-bak.json");
      fs.writeFileSync(corruptPrimary, "{corrupt", "utf-8");
      fs.symlinkSync(validTarget, `${corruptPrimary}.bak`);
      expect(loadEvidenceFromDisk(corruptPrimary).records).toEqual([]);

      // Valid primary + dangling symlink .bak -> appendEvidenceToDisk throws before overwriting .bak
      const validPrimary = path.join(tmp, "valid-with-dangling-bak.json");
      fs.writeFileSync(
        validPrimary,
        JSON.stringify({
          version: 1,
          records: [createEvidenceRecord({ command: "ok", exitCode: 0, cwd: tmp, targetFiles: [] })],
        }),
      );
      fs.symlinkSync(path.join(tmp, "bak-target.json"), `${validPrimary}.bak`);
      expect(() =>
        appendEvidenceToDisk(validPrimary, createEvidenceRecord({ command: "c3", exitCode: 0, cwd: tmp, targetFiles: [] })),
      ).toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("writes 0600 backup before overwriting and recovers cleanly when primary is corrupt", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-bak-"));
    try {
      const ledgerPath = path.join(tmp, "ledger.json");
      const bakPath = `${ledgerPath}.bak`;

      appendEvidenceToDisk(
        ledgerPath,
        createEvidenceRecord({ command: "cmd-1", exitCode: 0, cwd: tmp, targetFiles: [] }),
      );
      expect(fs.existsSync(bakPath)).toBe(false);
      expect(fs.statSync(ledgerPath).mode & 0o777).toBe(0o600);

      appendEvidenceToDisk(
        ledgerPath,
        createEvidenceRecord({ command: "cmd-2", exitCode: 0, cwd: tmp, targetFiles: [] }),
      );
      expect(fs.existsSync(bakPath)).toBe(true);
      expect(fs.statSync(bakPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(ledgerPath).mode & 0o777).toBe(0o600);

      // Corrupt primary JSON -> loadEvidenceFromDisk recovers cmd-1 from .bak
      fs.writeFileSync(ledgerPath, "{broken-json", "utf-8");
      const recovered = loadEvidenceFromDisk(ledgerPath);
      expect(recovered.records).toHaveLength(1);
      expect(recovered.records[0].command).toBe("cmd-1");

      // Appending over corrupt primary recovers .bak records and preserves 0600 without overwriting .bak with corrupt bytes
      appendEvidenceToDisk(
        ledgerPath,
        createEvidenceRecord({ command: "cmd-3", exitCode: 0, cwd: tmp, targetFiles: [] }),
      );
      const afterAppend = loadEvidenceFromDisk(ledgerPath);
      expect(afterAppend.records.map((r) => r.command)).toEqual(["cmd-1", "cmd-3"]);
      expect(fs.statSync(ledgerPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(bakPath).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("loadEvidenceFromDisk skips oversized primary and recovers valid .bak", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-oversize-"));
    try {
      const ledgerPath = path.join(tmp, "ledger.json");
      const rec = createEvidenceRecord({ command: "from-bak", exitCode: 0, cwd: tmp, targetFiles: [] });
      fs.writeFileSync(`${ledgerPath}.bak`, JSON.stringify({ version: 1, records: [rec] }));
      const pad = " ".repeat(2 * 1024 * 1024 + 1);
      fs.writeFileSync(ledgerPath, JSON.stringify({ version: 1, records: [rec], pad }));
      const loaded = loadEvidenceFromDisk(ledgerPath);
      expect(loaded.records.map((r) => r.command)).toEqual(["from-bak"]);

      // Oversized primary is not copied over the good backup on append
      appendEvidenceToDisk(ledgerPath, createEvidenceRecord({ command: "next", exitCode: 0, cwd: tmp, targetFiles: [] }));
      expect(JSON.parse(fs.readFileSync(`${ledgerPath}.bak`, "utf-8")).records[0].command).toBe("from-bak");

      // Oversized primary and oversized .bak -> empty state
      fs.writeFileSync(ledgerPath, pad);
      fs.writeFileSync(`${ledgerPath}.bak`, pad);
      expect(loadEvidenceFromDisk(ledgerPath).records).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("hashFileSha256 reports direct leaf symlinks without breaking canonical snapshots", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-leaf-"));
    try {
      const target = path.join(tmp, "target.ts");
      const leaf = path.join(tmp, "leaf.ts");
      const dangling = path.join(tmp, "dangling.ts");
      fs.writeFileSync(target, "export const t = 1;\n");
      fs.symlinkSync(target, leaf);
      fs.symlinkSync(path.join(tmp, "nope.ts"), dangling);

      expect(hashFileSha256(leaf)).toBe("symlink:leaf.ts");
      expect(hashFileSha256(dangling)).toBe("symlink:dangling.ts");
      expect(hashFileSha256(path.join(tmp, "absent.ts"))).toBe("missing");
      expect(hashFileSha256(fs.realpathSync(leaf))).toBe(hashFileSha256(target));
      expect(hashFileSha256(target)).toMatch(/^[0-9a-f]{64}$/);

      // Canonicalization resolves the live leaf symlink, so snapshots hash the real file
      const snap = snapshotFileDigests(["leaf.ts"], tmp);
      expect(snap).toEqual({ [fs.realpathSync(target)]: hashFileSha256(target) });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("hashFileSha256 streams multi-chunk >64 KiB files and handles FIFO/dir/large without blocking", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-stream-"));
    try {
      const multiPath = path.join(tmp, "multi.bin");
      const multiBuf = Buffer.alloc(64 * 1024 + 4321);
      for (let i = 0; i < multiBuf.length; i++) multiBuf[i] = (i * 31) & 0xff;
      fs.writeFileSync(multiPath, multiBuf);
      const expected = createHash("sha256").update(multiBuf).digest("hex");
      expect(hashFileSha256(multiPath)).toBe(expected);

      // Directory -> nonfile:<size>
      expect(hashFileSha256(tmp)).toMatch(/^nonfile:\d+$/);

      // Oversized sparse file (> 16 MiB) -> large:<size>:<mtimeMs>
      const bigPath = path.join(tmp, "big.bin");
      fs.writeFileSync(bigPath, "");
      fs.truncateSync(bigPath, 16 * 1024 * 1024 + 1);
      expect(hashFileSha256(bigPath)).toMatch(/^large:16777217:\d+$/);

      // FIFO -> nonfile:<size> via O_NONBLOCK without hanging
      const fifoPath = path.join(tmp, "pipe.fifo");
      const mkfifo = spawnSync("mkfifo", [fifoPath]);
      if (!mkfifo.error && mkfifo.status === 0) {
        expect(hashFileSha256(fifoPath)).toMatch(/^nonfile:\d+$/);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("loadEvidenceFromDisk does not fall back to .bak when primary is symlink or nonfile", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-no-bak-"));
    try {
      const bakRec = createEvidenceRecord({ command: "from-bak", exitCode: 0, cwd: tmp, targetFiles: [] });
      const bakPayload = JSON.stringify({ version: 1, records: [bakRec] });

      // Live symlink primary + valid .bak -> returns empty without reading .bak
      const liveTarget = path.join(tmp, "target.json");
      fs.writeFileSync(liveTarget, bakPayload);
      const symLedger = path.join(tmp, "sym.json");
      fs.symlinkSync(liveTarget, symLedger);
      fs.writeFileSync(`${symLedger}.bak`, bakPayload);
      expect(loadEvidenceFromDisk(symLedger).records).toEqual([]);

      // Dangling symlink primary + valid .bak -> returns empty without reading .bak
      const danglingLedger = path.join(tmp, "dangling.json");
      fs.symlinkSync(path.join(tmp, "missing.json"), danglingLedger);
      fs.writeFileSync(`${danglingLedger}.bak`, bakPayload);
      expect(loadEvidenceFromDisk(danglingLedger).records).toEqual([]);

      // Directory nonfile primary + valid .bak -> returns empty without reading .bak
      const dirLedger = path.join(tmp, "dir-ledger.json");
      fs.mkdirSync(dirLedger);
      fs.writeFileSync(`${dirLedger}.bak`, bakPayload);
      expect(loadEvidenceFromDisk(dirLedger).records).toEqual([]);

      // FIFO nonfile primary + valid .bak -> returns empty without blocking or reading .bak
      const fifoLedger = path.join(tmp, "fifo-ledger.json");
      const mkfifo = spawnSync("mkfifo", [fifoLedger]);
      if (!mkfifo.error && mkfifo.status === 0) {
        fs.writeFileSync(`${fifoLedger}.bak`, bakPayload);
        expect(loadEvidenceFromDisk(fifoLedger).records).toEqual([]);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("appendEvidenceToDisk refuses symlinked .bak across missing/corrupt/valid primary and recovers corrupt/oversize primary", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-append-bak-"));
    try {
      const bakTarget = path.join(tmp, "bak-target.json");
      const validState = JSON.stringify({
        version: 1,
        records: [createEvidenceRecord({ command: "bak-ok", exitCode: 0, cwd: tmp, targetFiles: [] })],
      });
      fs.writeFileSync(bakTarget, validState);

      // Missing primary + symlinked .bak -> refuses before writing
      const missingLedger = path.join(tmp, "missing.json");
      fs.symlinkSync(bakTarget, `${missingLedger}.bak`);
      expect(() =>
        appendEvidenceToDisk(missingLedger, createEvidenceRecord({ command: "c1", exitCode: 0, cwd: tmp, targetFiles: [] })),
      ).toThrow("Refusing symlink evidence ledger backup path");
      expect(fs.existsSync(missingLedger)).toBe(false);

      // Corrupt primary + symlinked .bak -> refuses before writing
      const corruptLedger = path.join(tmp, "corrupt.json");
      fs.writeFileSync(corruptLedger, "{broken");
      fs.symlinkSync(bakTarget, `${corruptLedger}.bak`);
      expect(() =>
        appendEvidenceToDisk(corruptLedger, createEvidenceRecord({ command: "c2", exitCode: 0, cwd: tmp, targetFiles: [] })),
      ).toThrow("Refusing symlink evidence ledger backup path");
      expect(fs.readFileSync(corruptLedger, "utf-8")).toBe("{broken");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("strips prototype-pollution keys, rejects non-finite exitCode and non-object files, and scans backward", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-proto-"));
    try {
      const ledgerPath = path.join(tmp, "ledger.json");
      const poisonedRaw = `{
        "version": 1,
        "__proto__": { "pollutedRoot": true },
        "constructor": { "pollutedCtor": true },
        "prototype": { "pollutedProto": true },
        "records": [
          { "command": "inf", "exitCode": 1e999, "timestamp": "t0", "cwd": "${tmp}", "files": {} },
          { "command": "nan-null", "exitCode": null, "timestamp": "t1", "cwd": "${tmp}", "files": {} },
          { "command": "arr-files", "exitCode": 0, "timestamp": "t2", "cwd": "${tmp}", "files": [] },
          {
            "command": "clean-pass",
            "exitCode": 0,
            "timestamp": "t3",
            "cwd": "${tmp}",
            "files": { "__proto__": "evil", "constructor": "evil", "prototype": "evil" }
          },
          { "command": "later-fail", "exitCode": 1, "timestamp": "t4", "cwd": "${tmp}", "files": {} }
        ]
      }`;
      fs.writeFileSync(ledgerPath, poisonedRaw, "utf-8");

      const loaded = loadEvidenceFromDisk(ledgerPath);
      expect(({} as Record<string, unknown>).pollutedRoot).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(loaded, "__proto__")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(loaded, "constructor")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(loaded, "prototype")).toBe(false);
      expect(loaded.records.map((r) => r.command)).toEqual(["clean-pass", "later-fail"]);
      expect(Object.keys(loaded.records[0].files)).toEqual([]);

      expect(isValidEvidenceRecord({ command: "nan", exitCode: NaN, timestamp: "t", cwd: tmp, files: {} })).toBe(false);
      expect(isValidEvidenceRecord({ command: "inf", exitCode: Infinity, timestamp: "t", cwd: tmp, files: {} })).toBe(false);
      expect(isValidEvidenceRecord({ command: "arr", exitCode: 0, timestamp: "t", cwd: tmp, files: [] })).toBe(false);

      const pass1 = createEvidenceRecord({ command: "pass-1", exitCode: 0, cwd: tmp, targetFiles: [], timestamp: "t1" });
      const pass2 = createEvidenceRecord({ command: "pass-2", exitCode: 0, cwd: tmp, targetFiles: [], timestamp: "t2" });
      const fail3 = createEvidenceRecord({ command: "fail-3", exitCode: 1, cwd: tmp, targetFiles: [], timestamp: "t3" });
      const gate = evaluateEvidenceGate([pass1, pass2, fail3], [], tmp);
      expect(gate.ok).toBe(true);
      expect(gate.latest?.command).toBe("pass-2");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
