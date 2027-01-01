#!/usr/bin/env node
// gondolin-run.mjs -- run a command in the strongest available isolation backend.
//
//   gondolin   : @earendil-works/gondolin Micro-VM (QEMU) with placeholder-secret isolation.
//                Usable when the package imports AND a qemu-system-* binary is in PATH.
//   pa-sandbox : bwrap --clearenv wrapper (agent/scripts/sandbox/pa-sandbox).
//
// usage: gondolin-run.mjs [--check | --dry-run] [--backend auto|gondolin|pa-sandbox]
//                         [--allow-host HOST]... [--secret NAME@host1,host2]...
//                         [--memory SIZE] [--cpus N] [--start-timeout-ms MS] [--] <command> [args...]
//   --check            print backend detection and the backend that would be chosen (exit 1 if none)
//   --dry-run          print the chosen backend and command; run nothing
//   --backend          auto (default) picks gondolin when usable, else pa-sandbox. An explicit
//                      backend never falls back: gondolin failing is an error, not a silent downgrade.
//   --allow-host       egress allowlist for the VM (default: none = deny all)
//   --secret           NAME@hosts: value is read from host env NAME; the guest only sees a placeholder
//                      --allow-host/--secret require the gondolin backend: with pa-sandbox (no egress or
//                      secret isolation) they are a hard error (exit 2), never silently ignored.
//   --memory           VM memory limit (e.g. 512M, 2G; 128M..64G; or GONDOLIN_RUN_MEMORY)
//   --cpus             VM vCPU count (1..64; or GONDOLIN_RUN_CPUS)
//   --start-timeout-ms VM startup timeout in ms (50..600000; or GONDOLIN_RUN_START_TIMEOUT_MS)
//
// Args are passed as arrays (never joined into a shell string). The pa-sandbox path forwards only
// allowlisted env vars (extend with GONDOLIN_RUN_ENV_ALLOW=A,B); the gondolin path forwards none.
// Test hooks: GONDOLIN_RUN_PA_SANDBOX (pa-sandbox path), GONDOLIN_RUN_MODULE (gondolin specifier),
//             GONDOLIN_RUN_KVM_PATH (override /dev/kvm path for libkrun probing).
import { spawn } from "node:child_process";
import { accessSync, constants, readdirSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ENV_ALLOW = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TERM", "TZ"];
const DEFAULT_START_TIMEOUT_MS = 120_000;
const MIN_START_TIMEOUT_MS = 50;
const MAX_START_TIMEOUT_MS = 600_000;
const MIN_MEMORY_MIB = 128;
const MAX_MEMORY_MIB = 65536;
const MIN_CPUS = 1;
const MAX_CPUS = 64;
const USAGE = "usage: gondolin-run.mjs [--check | --dry-run] [--backend auto|gondolin|pa-sandbox] [--allow-host HOST]... [--secret NAME@hosts]... [--memory SIZE] [--cpus N] [--start-timeout-ms MS] [--] <command> [args...]";

// Host secret values; every message we print passes through scrub() so a third-party error
// text that echoes a secret cannot leak it.
const secretValues = [];
// Replaces each value and its JSON-escaped form (what JSON.stringify would print), longest first.
function scrub(text) {
  let t = String(text);
  const forms = new Set();
  for (const v of secretValues) {
    if (!v) continue;
    forms.add(v);
    forms.add(JSON.stringify(v).slice(1, -1));
  }
  for (const f of [...forms].sort((a, b) => b.length - a.length)) t = t.split(f).join("***");
  return t;
}
// All --check/--dry-run output goes through here so nothing printed can carry a secret value.
// Callers scrub individual values BEFORE JSON.stringify as well; this is the backstop.
function emit(lines, code = 0) {
  for (const l of lines) console.log(scrub(l));
  process.exit(code);
}
function die(msg, code = 2) {
  console.error(`gondolin-run: ${scrub(msg)}`);
  process.exit(code);
}

function isExecutable(p) {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const pathDirs = () => (process.env.PATH ?? "").split(delimiter).filter(Boolean);

function findPaSandbox() {
  const override = process.env.GONDOLIN_RUN_PA_SANDBOX;
  if (override) return isExecutable(override) ? override : null;
  const here = join(dirname(fileURLToPath(import.meta.url)), "pa-sandbox");
  if (isExecutable(here)) return here;
  return pathDirs().map((d) => join(d, "pa-sandbox")).find(isExecutable) ?? null;
}

function findQemu() {
  for (const d of pathDirs()) {
    let names = [];
    try {
      names = readdirSync(d);
    } catch {
      continue;
    }
    const n = names.find((x) => x.startsWith("qemu-system-") && isExecutable(join(d, x)));
    if (n) return n;
  }
  return null;
}

function hasKvmRw() {
  const dev = process.env.GONDOLIN_RUN_KVM_PATH || "/dev/kvm";
  try {
    accessSync(dev, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function findLibkrun() {
  if (!hasKvmRw()) return null;
  for (const d of pathDirs()) {
    for (const name of ["krun", "krunvm"]) {
      if (isExecutable(join(d, name))) return name;
    }
  }
  return null;
}

// Returns { mod, qemu, krun, state: "available" | "detected" | "not installed", reason }.
async function detectGondolin() {
  const spec = process.env.GONDOLIN_RUN_MODULE ?? "@earendil-works/gondolin";
  let mod;
  try {
    mod = await import(spec.startsWith("/") ? pathToFileURL(spec).href : spec);
  } catch {
    return { state: "not installed", reason: "package not importable" };
  }
  if (typeof mod.VM?.create !== "function" || typeof mod.createHttpHooks !== "function") {
    return { state: "detected", reason: "package lacks VM.create/createHttpHooks" };
  }
  const qemu = findQemu();
  const krun = findLibkrun();
  if (!qemu && !krun) {
    return { state: "detected", reason: "qemu-system-* not in PATH and libkrun (/dev/kvm rw + krun) unavailable" };
  }
  const runners = [qemu, krun ? `libkrun (${krun})` : null].filter(Boolean).join(" + ");
  return { mod, qemu, krun, state: "available", reason: `module + ${runners}` };
}

// GONDOLIN_RUN_ENV_ALLOW may add ordinary variables, but never ones that steer pa-sandbox's own
// guards (PA_SANDBOX_*), this wrapper (GONDOLIN_RUN_*), loader/interpreter/glibc/compiler/TLS/proxy
// injection, git config injection, host GUI/IPC, or sensitive host/LLM/DB credentials.
const ENV_DENY_RE = /^(?:PA_SANDBOX_|GONDOLIN_RUN_|LD_|PYTHON|GIT_CONFIG_|NODE_OPTIONS$|NODE_EXTRA_CA_CERTS$|BUN_OPTIONS$|PERL5OPT$|PERL5LIB$|RUBYOPT$|RUBYLIB$|GCONV_PATH$|GLIBC_TUNABLES$|HOSTALIASES$|LOCPATH$|NLSPATH$|SSL_CERT_FILE$|SSL_CERT_DIR$|REQUESTS_CA_BUNDLE$|CURL_CA_BUNDLE$|DENO_CERT$|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$|http_proxy$|https_proxy$|all_proxy$|no_proxy$|JAVA_TOOL_OPTIONS$|_JAVA_OPTIONS$|GOFLAGS$|RUSTC_WRAPPER$|MAKEFLAGS$|BASH_ENV$|ENV$|ZDOTDIR$|CDPATH$|IFS$|GLOBIGNORE$|SHELLOPTS$|BASHOPTS$|FPATH$|PROMPT_COMMAND$|PS4$|GIT_CONFIG$|GIT_SSH_COMMAND$|GIT_SSH$|GIT_EXEC_PATH$|GIT_ASKPASS$|GIT_DIR$|GIT_WORK_TREE$|GIT_COMMON_DIR$|GIT_INDEX_FILE$|GIT_OBJECT_DIRECTORY$|GIT_ALTERNATE_OBJECT_DIRECTORIES$|GIT_TEMPLATE_DIR$|GIT_EXTERNAL_DIFF$|DISPLAY$|WAYLAND_DISPLAY$|XAUTHORITY$|DBUS_SESSION_BUS_ADDRESS$|XDG_RUNTIME_DIR$|GNUPGHOME$|AWS_SECRET_ACCESS_KEY$|AWS_SESSION_TOKEN$|AWS_ACCESS_KEY_ID$|AWS_SHARED_CREDENTIALS_FILE$|AWS_CONFIG_FILE$|SSH_AUTH_SOCK$|SSH_AGENT_PID$|GPG_AGENT_INFO$|KUBECONFIG$|GOOGLE_APPLICATION_CREDENTIALS$|DOCKER_AUTH_CONFIG$|GITHUB_TOKEN$|GH_TOKEN$|GITLAB_TOKEN$|NPM_TOKEN$|ANTHROPIC_API_KEY$|OPENAI_API_KEY$|GEMINI_API_KEY$|GOOGLE_API_KEY$|HF_TOKEN$|VAULT_TOKEN$|PGPASSWORD$|DATABASE_URL$)/;
const extraEnv = (process.env.GONDOLIN_RUN_ENV_ALLOW ?? "").split(",").map((k) => k.trim()).filter(Boolean);
if (extraEnv.some((k) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || ENV_DENY_RE.test(k))) {
  die("GONDOLIN_RUN_ENV_ALLOW may not name restricted control, loader, interpreter, git, or secret variables");
}

function buildEnv() {
  const env = {};
  for (const k of [...ENV_ALLOW, ...extraEnv]) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  return env;
}

function parseMemory(raw, label) {
  const s = String(raw).trim();
  const m = /^([1-9][0-9]*)(?:([mMgG])[iI]?[bB]?)?$/.exec(s);
  if (!m) die(`${label} must be a positive size like 512M or 2G (${MIN_MEMORY_MIB}M..${MAX_MEMORY_MIB / 1024}G)`);
  const num = Number(m[1]);
  const unit = (m[2] ?? "M").toUpperCase();
  const mib = unit === "G" ? num * 1024 : num;
  if (!Number.isSafeInteger(mib) || mib < MIN_MEMORY_MIB || mib > MAX_MEMORY_MIB) {
    die(`${label} out of bounds (${MIN_MEMORY_MIB}M..${MAX_MEMORY_MIB / 1024}G)`);
  }
  return `${num}${unit}`;
}

function parseIntBounded(raw, min, max, label) {
  const s = String(raw).trim();
  if (!/^[1-9][0-9]*$/.test(s)) die(`${label} must be an integer between ${min} and ${max}`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    die(`${label} must be an integer between ${min} and ${max}`);
  }
  return n;
}

// Hosts (egress allowlist and secret hosts alike): RFC 1123 ASCII labels separated by dots, an
// optional leading wildcard label, an optional :port (1..65535, no leading zeros; wildcard + port
// is allowed; the port only narrows the match). A wildcard needs at least two further labels and
// may not match IP/numeric suffixes. Loopback, metadata, local/internal names, private/reserved
// IPv4 ranges (including decimal/hex/octal/shorthand encodings), and IPv6 literals are refused.
function parseIpPart(s) {
  if (s === "") return null;
  let val;
  if (/^0[xX][0-9a-fA-F]+$/.test(s)) val = Number.parseInt(s.slice(2), 16);
  else if (/^0[0-7]+$/.test(s)) val = Number.parseInt(s, 8);
  else if (/^(?:0|[1-9][0-9]*)$/.test(s)) val = Number.parseInt(s, 10);
  else return null;
  return Number.isSafeInteger(val) && val >= 0 ? val : null;
}

function ipv4ToInt(host) {
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = [];
  for (const p of parts) {
    const n = parseIpPart(p);
    if (n === null) return null;
    nums.push(n);
  }
  let ip;
  switch (nums.length) {
    case 1:
      if (nums[0] > 0xffffffff) return null;
      ip = nums[0];
      break;
    case 2:
      if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
      ip = ((nums[0] << 24) >>> 0) + nums[1];
      break;
    case 3:
      if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
      ip = ((nums[0] << 24) >>> 0) + (nums[1] << 16) + nums[2];
      break;
    default:
      if (nums.some((n) => n > 0xff)) return null;
      ip = ((nums[0] << 24) >>> 0) + (nums[1] << 16) + (nums[2] << 8) + nums[3];
      break;
  }
  return ip >>> 0;
}

function cidrEntry(base, bits) {
  const b = ipv4ToInt(base);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return [(b & mask) >>> 0, mask >>> 0];
}

const BLOCKED_IPV4_CIDRS = [
  cidrEntry("0.0.0.0", 8),
  cidrEntry("10.0.0.0", 8),
  cidrEntry("100.64.0.0", 10),
  cidrEntry("127.0.0.0", 8),
  cidrEntry("169.254.0.0", 16),
  cidrEntry("172.16.0.0", 12),
  cidrEntry("192.168.0.0", 16),
  cidrEntry("224.0.0.0", 4),
  cidrEntry("240.0.0.0", 4),
];

function isBlockedIpv4(ip) {
  const u = ip >>> 0;
  for (const [network, mask] of BLOCKED_IPV4_CIDRS) {
    if (((u & mask) >>> 0) === network) return true;
  }
  return false;
}

function hostAllowed(h) {
  const m = /^(\*\.)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)(?::([1-9][0-9]{0,4}))?$/.exec(h);
  if (!m) return false;
  if (m[3] !== undefined && Number(m[3]) > 65535) return false;
  const hasWildcard = Boolean(m[1]);
  const host = m[2].toLowerCase();
  if (host.length > 253) return false;
  if (hasWildcard && !host.includes(".")) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host.endsWith(".metadata.goog") ||
    host === "internal" ||
    host.endsWith(".internal") ||
    host === "local" ||
    host.endsWith(".local") ||
    host === "localdomain" ||
    host.endsWith(".localdomain") ||
    host === "home.arpa" ||
    host.endsWith(".home.arpa")
  ) {
    return false;
  }
  const labels = host.split(".");
  if (hasWildcard && (labels.every((l) => parseIpPart(l) !== null) || /^[0-9]+$/.test(labels[labels.length - 1]))) {
    return false;
  }
  const ip = ipv4ToInt(host);
  if (ip !== null) {
    return !isBlockedIpv4(ip);
  }
  if (/^[0-9.]+$/.test(host)) return false;
  return true;
}

// ---- args ----
const argv = process.argv.slice(2);
let mode = "run";
let backendOpt = "auto";
const allowHosts = [];
const secretSpecs = [];
let memoryOpt = process.env.GONDOLIN_RUN_MEMORY !== undefined && process.env.GONDOLIN_RUN_MEMORY !== ""
  ? parseMemory(process.env.GONDOLIN_RUN_MEMORY, "GONDOLIN_RUN_MEMORY")
  : null;
let cpusOpt = process.env.GONDOLIN_RUN_CPUS !== undefined && process.env.GONDOLIN_RUN_CPUS !== ""
  ? parseIntBounded(process.env.GONDOLIN_RUN_CPUS, MIN_CPUS, MAX_CPUS, "GONDOLIN_RUN_CPUS")
  : null;
let startTimeoutMs = process.env.GONDOLIN_RUN_START_TIMEOUT_MS !== undefined && process.env.GONDOLIN_RUN_START_TIMEOUT_MS !== ""
  ? parseIntBounded(process.env.GONDOLIN_RUN_START_TIMEOUT_MS, MIN_START_TIMEOUT_MS, MAX_START_TIMEOUT_MS, "GONDOLIN_RUN_START_TIMEOUT_MS")
  : DEFAULT_START_TIMEOUT_MS;
const value = (opt) => {
  if (argv.length === 0 || argv[0].startsWith("--")) die(`${opt} needs a value`);
  return argv.shift();
};
while (argv.length > 0 && argv[0].startsWith("-") && argv[0] !== "--") {
  const a = argv.shift();
  if (a === "--check") mode = "check";
  else if (a === "--dry-run") mode = "dry-run";
  else if (a === "--backend") backendOpt = value(a);
  else if (a === "--memory") memoryOpt = parseMemory(value(a), "--memory");
  else if (a === "--cpus") cpusOpt = parseIntBounded(value(a), MIN_CPUS, MAX_CPUS, "--cpus");
  else if (a === "--start-timeout-ms") startTimeoutMs = parseIntBounded(value(a), MIN_START_TIMEOUT_MS, MAX_START_TIMEOUT_MS, "--start-timeout-ms");
  else if (a === "--allow-host") {
    const h = value(a).trim();
    if (h === "") die("--allow-host needs a non-empty host");
    if (!hostAllowed(h)) die(`--allow-host #${allowHosts.length + 1}: host not allowed (ASCII host name only: letters, digits, dot, hyphen, optional :port; a wildcard must be a leading label followed by at least two labels)`);
    allowHosts.push(h);
  }
  else if (a === "--secret") secretSpecs.push(value(a));
  else die("unknown option (argument text not echoed: it may hold a secret)");
}
if (argv[0] === "--") argv.shift();
if (!["auto", "gondolin", "pa-sandbox"].includes(backendOpt)) die("unknown --backend value (want auto|gondolin|pa-sandbox)");

// Names that would collide with Object.prototype members (e.g. __proto__, toString) are refused.
const RESERVED = new Set([...Object.getOwnPropertyNames(Object.prototype), "prototype"]);
const MIN_SECRET_LEN = 4;
const secrets = {};
// Error text below names the --secret by position only: the argument may be a mistyped value.
secretSpecs.forEach((spec, idx) => {
  const n = idx + 1;
  const m = /^([A-Za-z_][A-Za-z0-9_]*)@(.+)$/.exec(spec);
  if (!m) die(`bad --secret #${n} (format is NAME@host1,host2)`);
  if (RESERVED.has(m[1])) die(`--secret #${n}: reserved name`);
  if (Object.hasOwn(secrets, m[1])) die(`--secret #${n}: name given twice`);
  const hosts = m[2].split(",").map((h) => h.trim()).filter(Boolean);
  if (hosts.length === 0) die(`--secret #${n} needs at least one host`);
  // A real secret may only go to named hosts: wildcard only as a leading "*." with at least two
  // further labels (so "*.com" is refused; "*.example.com" is fine).
  for (const h of hosts) {
    if (!hostAllowed(h)) die(`--secret #${n}: host not allowed (ASCII host name only: letters, digits, dot, hyphen, optional :port; a wildcard must be a leading label followed by at least two labels)`);
  }
  secrets[m[1]] = { hosts, n };
});

// Same check for --check, --dry-run and a real run: every secret must be present in the host env.
function buildHookSecrets() {
  const out = {};
  for (const [name, sec] of Object.entries(secrets)) {
    const v = process.env[name];
    if (v === undefined || v === "") die(`--secret #${sec.n}: host env var is not set`);
    if (v.length < MIN_SECRET_LEN) die(`--secret #${sec.n}: value shorter than ${MIN_SECRET_LEN} chars is refused (not a credible secret; cannot be scrubbed reliably)`);
    out[name] = { hosts: sec.hosts, value: v };
    secretValues.push(v);
  }
  secretValues.sort((a, b) => b.length - a.length); // scrub longest first
  return out;
}

function failClosedPaSandbox() {
  if (allowHosts.length > 0 || secretSpecs.length > 0) {
    die("pa-sandbox provides neither egress restriction nor secret isolation, so --allow-host/--secret cannot be honored; the gondolin backend is required (refusing to run with weaker isolation than requested)");
  }
}

function warnIgnoredPaSandboxLimits() {
  const ignored = [];
  if (memoryOpt !== null) ignored.push(`--memory (${memoryOpt})`);
  if (cpusOpt !== null) ignored.push(`--cpus (${cpusOpt})`);
  if (ignored.length > 0) {
    console.error(`gondolin-run: warning: ${scrub(`${ignored.join(" and ")} ignored on pa-sandbox backend (resource limits are only enforced by the gondolin VM backend)`)}`);
  }
}

function signalToExitCode(sig) {
  if (sig === "SIGHUP") return 129;
  if (sig === "SIGINT") return 130;
  if (sig === "SIGTERM") return 143;
  return 128;
}

// ---- backend selection ----
const gon = await detectGondolin();
const pa = findPaSandbox();
let backend = null;
if (backendOpt === "gondolin") backend = gon.state === "available" ? "gondolin" : null;
else if (backendOpt === "pa-sandbox") backend = pa ? "pa-sandbox" : null;
else backend = gon.state === "available" ? "gondolin" : pa ? "pa-sandbox" : null;

if (mode === "check") {
  const note = (v) => (process.env[v] ? " [overridden (test hook)]" : "");
  const lines = [
    `gondolin: ${gon.state === "available" ? "available" : gon.state === "detected" ? "detected but unavailable" : "not installed"} (${gon.reason})${note("GONDOLIN_RUN_MODULE")}`,
    `pa-sandbox: ${pa ? `available (${pa})` : "unavailable"}${note("GONDOLIN_RUN_PA_SANDBOX")}`,
  ];
  // Same fail-closed checks as a real run, BEFORE anything is printed (output then goes through emit()).
  if (backend === "pa-sandbox") {
    failClosedPaSandbox();
    warnIgnoredPaSandboxLimits();
  }
  if (backend === "gondolin") buildHookSecrets();
  if (!backend) emit([...lines, `backend: none (--backend ${backendOpt})`], 1);
  emit([...lines, `backend: ${backend}`]);
}

if (argv.length === 0) die(USAGE);
if (!backend) {
  die(`backend '${backendOpt}' unavailable (gondolin: ${gon.state}, ${gon.reason}; pa-sandbox: ${pa ? "ok" : "not found"})`, 1);
}

function runPaSandbox(cmd, env) {
  return new Promise((resolve) => {
    const child = spawn(cmd[0], cmd.slice(1), { env, stdio: "inherit", detached: true });
    let sigExit = null;
    let killTimer = null;
    let settled = false;

    const killGroup = (sig) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {}
      }
    };

    const onSignal = (sig) => {
      if (sigExit === null) sigExit = signalToExitCode(sig);
      killGroup("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => killGroup("SIGKILL"), 3000);
        killTimer.unref?.();
      }
    };

    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      process.off("SIGHUP", onSignal);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    };

    process.on("SIGHUP", onSignal);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      die(`spawn failed: ${err.message}`, 1);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (sigExit !== null) resolve(sigExit);
      else if (code !== null) resolve(code);
      else resolve(signalToExitCode(signal));
    });
  });
}

if (backend === "pa-sandbox") {
  failClosedPaSandbox();
  warnIgnoredPaSandboxLimits();
  const cmd = [pa, "--", ...argv];
  if (mode === "dry-run") emit(["backend: pa-sandbox", `command: ${JSON.stringify(cmd.map(scrub))}`]);
  const exitCode = await runPaSandbox(cmd, buildEnv());
  process.exit(exitCode);
}

// ---- gondolin ----
const guestArgv = ["/bin/sh", "-c", 'exec -- "$@"', "sh", ...argv];
const hookSecrets = buildHookSecrets();
if (mode === "dry-run") {
  emit([
    "backend: gondolin",
    `allowed hosts: ${JSON.stringify(allowHosts.map(scrub))}`,
    `secrets (placeholders only): ${JSON.stringify(Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, v.hosts.map(scrub)])))}`,
    `command: ${JSON.stringify(guestArgv.map(scrub))}`,
  ]);
}

function raceAbort(promise, signal, label) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error(`${label} aborted`));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error(`${label} aborted`));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

const { VM, createHttpHooks } = gon.mod;
let vm = null;
let closePromise = null;
let signalCode = null;
const ac = new AbortController();

function closeVmOnce() {
  if (!vm) return Promise.resolve();
  if (!closePromise) {
    closePromise = (async () => {
      try {
        await vm.close();
      } catch (e) {
        console.error(`gondolin-run: warning: vm.close failed: ${scrub(e?.message ?? e)}`);
      }
    })();
  }
  return closePromise;
}

const onSignal = (sig) => {
  if (signalCode === null) signalCode = signalToExitCode(sig);
  ac.abort(new Error(`received ${sig}`));
  void closeVmOnce();
};
const unregisterSignals = () => {
  process.off("SIGHUP", onSignal);
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
};
process.on("SIGHUP", onSignal);
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

let lateCloseP = null;
try {
  const { httpHooks, env } = createHttpHooks({ allowedHosts: allowHosts, secrets: hookSecrets });
  const createOpts = { httpHooks, env };
  if (memoryOpt !== null) createOpts.memory = memoryOpt;
  if (cpusOpt !== null) createOpts.cpus = cpusOpt;
  const timeoutSig = AbortSignal.timeout(startTimeoutMs);
  const startSig = AbortSignal.any([ac.signal, timeoutSig]);
  const createP = Promise.resolve().then(() => VM.create(createOpts));
  lateCloseP = createP.then(
    (created) => {
      if (startSig.aborted && created && typeof created.close === "function") {
        return Promise.resolve(created.close()).catch((err) => {
          console.error(`gondolin-run: warning: vm.close failed: ${scrub(err?.message ?? err)}`);
        });
      }
      return undefined;
    },
    () => {},
  );
  vm = await raceAbort(createP, startSig, "VM.create");
} catch (e) {
  unregisterSignals();
  if (lateCloseP) {
    let timer;
    await Promise.race([
      lateCloseP,
      new Promise((r) => {
        timer = setTimeout(r, 50);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
  die(`gondolin VM.create failed: ${e?.message ?? e}; not falling back silently - rerun with --backend pa-sandbox to use bwrap isolation`, signalCode ?? 1);
}
let code = 1;
try {
  const r = await raceAbort(Promise.resolve().then(() => vm.exec(guestArgv)), ac.signal, "vm.exec");
  if (r.stdout) process.stdout.write(scrub(r.stdout));
  if (r.stderr) process.stderr.write(scrub(r.stderr));
  if (r.exitCode === undefined || r.exitCode === null) code = 128;
  else if (Number.isInteger(r.exitCode) && r.exitCode >= 0 && r.exitCode <= 255) code = r.exitCode;
  else {
    console.error("gondolin-run: unexpected exit code from guest");
    code = 1;
  }
} catch (e) {
  console.error(`gondolin-run: ${scrub(`exec failed: ${e?.message ?? e}`)}`);
  if (signalCode !== null) code = signalCode;
} finally {
  unregisterSignals();
  await closeVmOnce();
}
process.exit(code);
