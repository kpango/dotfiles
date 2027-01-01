import { writeFileAtomic, type WriteFileAtomicOptions } from "./fs-atomic";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
    fail++;
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-atomic-"));
try {
  const f = path.join(tmp, "state.json");

  writeFileAtomic(f, JSON.stringify({ a: 1 }));
  check("writes the file", fs.existsSync(f) && fs.readFileSync(f, "utf-8") === JSON.stringify({ a: 1 }));

  writeFileAtomic(f, JSON.stringify({ a: 2, b: 3 }));
  check("overwrites atomically (new complete content)", JSON.parse(fs.readFileSync(f, "utf-8")).b === 3);

  check("leaves no leftover temp files", fs.readdirSync(tmp).filter((n) => n.includes(".tmp")).length === 0);

  // After every write the target is always a complete, parseable file (never a
  // torn/partial write).
  let allValid = true;
  for (let i = 0; i < 50; i++) {
    writeFileAtomic(f, JSON.stringify({ i, pad: "x".repeat(1000) }));
    try {
      JSON.parse(fs.readFileSync(f, "utf-8"));
    } catch {
      allValid = false;
      break;
    }
  }
  check("50 rapid writes always leave complete valid JSON", allValid);

  // Writing to a path whose directory does not exist throws (surfaces the error)
  // and does not leave a stray temp file behind.
  let threw = false;
  const badDir = path.join(tmp, "nope", "deep");
  try {
    writeFileAtomic(path.join(badDir, "x.json"), "{}");
  } catch {
    threw = true;
  }
  check("throws when the target directory is missing", threw);
  check("no stray temp file after missing-dir write", !fs.existsSync(badDir));

  // Long filename near NAME_MAX (250 bytes) + multi-byte UTF-8 > 180 bytes:
  // temp filename must stay <= 255 bytes and succeed cleanly.
  const longAsciiName = "a".repeat(245) + ".json";
  const longAsciiPath = path.join(tmp, longAsciiName);
  writeFileAtomic(longAsciiPath, "long-ascii-ok");
  check("250B NAME_MAX filename succeeds", fs.readFileSync(longAsciiPath, "utf-8") === "long-ascii-ok");
  check("250B filename leaves no temp files", fs.readdirSync(tmp).filter((n) => n.endsWith(".tmp")).length === 0);

  const longUtf8Name = "あ".repeat(75) + ".json"; // 230 UTF-8 bytes
  const longUtf8Path = path.join(tmp, longUtf8Name);
  writeFileAtomic(longUtf8Path, "long-utf8-ok");
  check("multi-byte UTF-8 filename >180B succeeds", fs.readFileSync(longUtf8Path, "utf-8") === "long-utf8-ok");

  // Leaf symlink: opt-in refusal (followSymlinks: false) vs default atomic replacement
  const realTarget = path.join(tmp, "real-target.txt");
  writeFileAtomic(realTarget, "original");
  const leafLink = path.join(tmp, "leaf-link.txt");
  fs.symlinkSync(realTarget, leafLink);
  let leafBlocked = false;
  try {
    writeFileAtomic(leafLink, "hijacked", { followSymlinks: false });
  } catch (err) {
    leafBlocked = (err as NodeJS.ErrnoException)?.code === "ELOOP";
  }
  check("refuses leaf symlink when followSymlinks:false with ELOOP", leafBlocked);
  check("symlink target remains untouched after ELOOP", fs.readFileSync(realTarget, "utf-8") === "original");
  check("leaf symlink refusal leaves no temp files", fs.readdirSync(tmp).filter((n) => n.endsWith(".tmp")).length === 0);

  writeFileAtomic(leafLink, "replaced");
  check(
    "default writeFileAtomic replaces leaf symlink atomically without mutating target",
    !fs.lstatSync(leafLink).isSymbolicLink() &&
      fs.readFileSync(leafLink, "utf-8") === "replaced" &&
      fs.readFileSync(realTarget, "utf-8") === "original",
  );

  // Symlinked parent directory MUST work
  const realDir = path.join(tmp, "real-dir");
  fs.mkdirSync(realDir);
  const symDir = path.join(tmp, "sym-dir");
  fs.symlinkSync(realDir, symDir);
  const throughSymDir = path.join(symDir, "nested.json");
  writeFileAtomic(throughSymDir, '{"ok":true}', { durable: true });
  check("allows writing through symlinked parent directory (even durable)", fs.readFileSync(throughSymDir, "utf-8") === '{"ok":true}');

  // Mode preservation & explicit mode without mutating caller options
  const secretPath = path.join(tmp, "secret.json");
  const callerOpts: WriteFileAtomicOptions = Object.freeze({ mode: 0o600 });
  writeFileAtomic(secretPath, '{"secret":1}', callerOpts);
  const mode1 = fs.statSync(secretPath).mode & 0o777;
  check("explicit mode 0o600 applied on new file", mode1 === 0o600, `got ${mode1.toString(8)}`);

  writeFileAtomic(secretPath, '{"secret":2}');
  const mode2 = fs.statSync(secretPath).mode & 0o777;
  check("existing mode 0o600 preserved on 2-arg overwrite", mode2 === 0o600, `got ${mode2.toString(8)}`);

  writeFileAtomic(secretPath, '{"secret":3}', { preserveMode: false });
  const mode3 = fs.statSync(secretPath).mode & 0o777;
  check("preserveMode:false uses default umask mode", mode3 !== 0o600 || (process.umask() & 0o077) === 0o077);

  // .tmp cleanup when rename fails (target path is an existing directory)
  const dirAsTarget = path.join(tmp, "existing-dir-target");
  fs.mkdirSync(dirAsTarget);
  let renameFailed = false;
  try {
    writeFileAtomic(dirAsTarget, "cannot overwrite dir");
  } catch {
    renameFailed = true;
  }
  check("surfaces rename error when target is a directory", renameFailed);
  check(
    "cleans up .tmp file after rename error",
    fs.readdirSync(tmp).filter((n) => n.includes("existing-dir-target") && n.endsWith(".tmp")).length === 0,
  );

  // Opt-in durable: true with Uint8Array payload
  const durableBin = path.join(tmp, "durable.bin");
  writeFileAtomic(durableBin, new Uint8Array([65, 66, 67]), { durable: true });
  check("durable:true writes Uint8Array cleanly", fs.readFileSync(durableBin, "utf-8") === "ABC");
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\nfs-atomic: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
