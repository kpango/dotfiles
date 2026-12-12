import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { appendBoundedOutput, commandExists, connectDapSocket } from "../dap-client";
import {
  connectDapSocket as connectDapSocketRuntime,
  executeDapTool,
  getOutputBufferStats,
  isLoopbackHost,
  requireSession,
  sendDapRequest,
  shutdownAllDap,
  type ActiveDapSession,
  type DapClientState,
} from "./dap-client-runtime";
import {
  DapMessageParser,
  MAX_DAP_FRAME_BYTES,
  clearDapConfigCache,
  encodeDapMessage,
  formatStackFrames,
  formatVariables,
  loadDapConfig,
  matchDapAdapter,
  mergeAttachArgs,
  parseDlvListenEndpoint,
} from "./dap-core";

describe("dap-core", () => {
  test("loadDapConfig loads repository dap.json with attachDefaults and languages", () => {
    const repoDap = path.resolve(import.meta.dir, "..", "..", "dap.json");
    const cfg = loadDapConfig([repoDap]);
    expect(cfg.idleTimeoutMs).toBe(600000);
    expect(cfg.adapters.dlv).toBeDefined();
    expect(cfg.adapters.dlv.connectMode).toBe("socket");
    expect(cfg.adapters.dlv.languages).toEqual(["go"]);
    expect(cfg.adapters.dlv.attachDefaults).toEqual({ request: "attach", mode: "local" });
    expect(cfg.adapters["lldb-dap"]).toBeDefined();
    expect(cfg.adapters["lldb-dap"].connectMode).toBe("stdio");
    expect(cfg.adapters["lldb-dap"].languages).toEqual(["cpp", "c", "rust"]);
  });

  test("mergeAttachArgs applies attachDefaults and preserves pid/program/cwd", () => {
    const repoDap = path.resolve(import.meta.dir, "..", "..", "dap.json");
    const cfg = loadDapConfig([repoDap]);
    const dlvArgs = mergeAttachArgs(cfg.adapters.dlv, "/repo", { pid: 1234, program: "./cmd/app" });
    expect(dlvArgs).toEqual({
      request: "attach",
      mode: "local",
      processId: 1234,
      program: "./cmd/app",
      cwd: "/repo",
    });

    const lldbArgs = mergeAttachArgs(cfg.adapters["lldb-dap"], "/repo", { pid: 5678 });
    expect(lldbArgs).toEqual({
      processId: 5678,
      cwd: "/repo",
    });
  });

  test("loadDapConfig mtime cache returns cloned defaults safely", () => {
    clearDapConfigCache();
    const first = loadDapConfig();
    first.adapters = {};
    const second = loadDapConfig();
    expect(second.adapters.dlv).toBeDefined();
  });

  test("matchDapAdapter selects dlv for .go and lldb-dap for .rs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dap-core-"));
    try {
      fs.writeFileSync(path.join(tmp, "go.mod"), "module example.com/app\n");
      fs.writeFileSync(path.join(tmp, "main.go"), "package main\n");
      const cfg = loadDapConfig([path.resolve(import.meta.dir, "..", "..", "dap.json")]);
      const goMatch = matchDapAdapter(cfg, path.join(tmp, "main.go"), undefined, tmp);
      expect(goMatch?.adapterName).toBe("dlv");
      expect(goMatch?.rootDir).toBe(tmp);

      const rsMatch = matchDapAdapter(cfg, path.join(tmp, "main.rs"), undefined, tmp);
      expect(rsMatch?.adapterName).toBe("lldb-dap");
      expect(matchDapAdapter(cfg, path.join(tmp, "engine.cxx"), undefined, tmp)?.adapterName).toBe("lldb-dap");

      const explicitMatch = matchDapAdapter(cfg, undefined, "dlv", tmp);
      expect(explicitMatch?.adapterName).toBe("dlv");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("encodeDapMessage + DapMessageParser handles split and multi-frame packets", () => {
    const msg1 = { seq: 1, type: "response", request_seq: 1, success: true, command: "initialize" };
    const msg2 = { seq: 2, type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 7 } };
    const combined = Buffer.concat([encodeDapMessage(msg1), encodeDapMessage(msg2)]);

    const parser = new DapMessageParser();
    expect(parser.push(combined.subarray(0, 12))).toHaveLength(0);
    const out = parser.push(combined.subarray(12));
    expect(out).toHaveLength(2);
    expect(out[0].command).toBe("initialize");
    expect((out[1].body as any).threadId).toBe(7);
  });

  test("parseDlvListenEndpoint parses dlv output", () => {
    expect(parseDlvListenEndpoint("DAP server listening at: 127.0.0.1:41235\n")).toEqual({
      host: "127.0.0.1",
      port: 41235,
    });
    expect(parseDlvListenEndpoint("starting server...")).toBeNull();
  });

  test("formatStackFrames and formatVariables format readable diagnostics", () => {
    const stack = formatStackFrames([
      { id: 1, name: "main.run", line: 42, column: 3, source: { path: "/app/main.go" } },
    ]);
    expect(stack).toContain("#1 main.run at /app/main.go:42:3");
    const vars = formatVariables([{ name: "count", value: "3", type: "int", variablesReference: 0 }]);
    expect(vars).toBe("count: int = 3");
  });

  test("DapMessageParser decodes split multibyte UTF-8 chunks accurately and enforces maxFrameBytes", () => {
    const payload = { seq: 1, type: "event", event: "output", body: { output: "日本語🚀🔥テスト" } };
    const framed = encodeDapMessage(payload);
    const parser = new DapMessageParser(256);
    const collected: Array<Record<string, unknown>> = [];
    // Feed 1 byte at a time so every multibyte UTF-8 sequence is split across chunks.
    for (let i = 0; i < framed.length; i++) {
      collected.push(...parser.push(framed.subarray(i, i + 1)));
    }
    expect(collected).toHaveLength(1);
    expect((collected[0].body as any).output).toBe("日本語🚀🔥テスト");

    expect(() => parser.push(Buffer.from("Content-Length: 9999\r\n\r\n{}", "ascii"))).toThrow(/exceeds cap/);
    // Parser recovers cleanly after oversized frame rejection.
    expect(parser.push(encodeDapMessage({ seq: 2, type: "response", request_seq: 1, success: true }))).toHaveLength(1);
  });

  test("connectDapSocket connects cleanly, strips setup listeners, and rejects unreachable/timed-out sockets", async () => {
    const server = net.createServer((sock) => sock.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    try {
      const sock = await connectDapSocket(net, "127.0.0.1", addr.port, 1000);
      expect(sock.listenerCount("connect")).toBe(0);
      expect(sock.listenerCount("error")).toBe(0);
      sock.destroy();
    } finally {
      server.close();
    }
    await expect(connectDapSocket(net, "127.0.0.1", addr.port, 300)).rejects.toThrow();
  });

  test("connectDapSocket tolerates NaN/non-positive timeouts with a safe default", async () => {
    const server = net.createServer((sock) => sock.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    try {
      for (const t of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) {
        const sock = await connectDapSocket(net, "127.0.0.1", addr.port, t);
        expect(sock.listenerCount("connect")).toBe(0);
        sock.destroy();
      }
    } finally {
      server.close();
    }
  });

  test("loadDapConfig skips >1MiB files, keeps valid symlinks, and ignores directories", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dap-size-"));
    try {
      const good = path.join(tmp, "good.json");
      fs.writeFileSync(good, JSON.stringify({ adapters: { a: { command: "a" } } }));
      const huge = path.join(tmp, "huge.json");
      fs.writeFileSync(huge, JSON.stringify({ adapters: { h: { command: "h" } }, pad: "x".repeat(1024 * 1024 + 16) }));
      const link = path.join(tmp, "link.json");
      fs.symlinkSync(good, link);
      const dir = path.join(tmp, "dir.json");
      fs.mkdirSync(dir);

      expect(loadDapConfig([huge]).adapters).toEqual({});
      expect(Object.keys(loadDapConfig([link]).adapters)).toEqual(["a"]);
      expect(Object.keys(loadDapConfig([huge, good]).adapters)).toEqual(["a"]);
      expect(loadDapConfig([dir]).adapters).toEqual({});
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("parseDlvListenEndpoint rejects out-of-range ports and formatStackFrames tolerates non-finite positions", () => {
    expect(parseDlvListenEndpoint("listening at: 127.0.0.1:99999")).toBeNull();
    expect(parseDlvListenEndpoint("listening at: 127.0.0.1:0")).toBeNull();
    expect(parseDlvListenEndpoint("listening at: 127.0.0.1:41235abc")).toBeNull();
    const out = formatStackFrames([{ id: 1, name: "f", line: Number.NaN, column: Number.POSITIVE_INFINITY } as any]);
    expect(out).toBe("#1 f at <unknown>:0:0");
  });

  test("parseDlvListenEndpoint parses bracketed IPv6 endpoints and returns unbracketed host", () => {
    expect(parseDlvListenEndpoint("DAP server listening at: [::1]:41235\n")).toEqual({
      host: "::1",
      port: 41235,
    });
    expect(parseDlvListenEndpoint("API server listening at: [2001:db8::1]:5000")).toEqual({
      host: "2001:db8::1",
      port: 5000,
    });
  });

  test("DapMessageParser handles split header separators, slab detachment, oversized headers, strict Content-Length, and non-object JSON", () => {
    const parser = new DapMessageParser();

    // Split \r\n\r\n across chunk boundary + split body + slab-backed slice.
    const bigSlab = Buffer.alloc(16384);
    const frame = encodeDapMessage({ seq: 1, type: "event", event: "initialized" });
    const sepPos = frame.indexOf("\r\n\r\n");
    const c1 = frame.subarray(0, sepPos + 2);
    const c2 = frame.subarray(sepPos + 2, sepPos + 8);
    const tailLen = frame.length - (sepPos + 8);
    const c3 = bigSlab.subarray(0, tailLen);
    frame.subarray(sepPos + 8).copy(c3);

    expect(parser.push(Buffer.alloc(0))).toEqual([]);
    expect(parser.push(c1)).toEqual([]);
    expect(parser.push(c2)).toEqual([]);
    const parsed = parser.push(c3);
    expect(parsed).toEqual([{ seq: 1, type: "event", event: "initialized" }]);

    // Single-chunk oversized header with \r\n\r\n must still throw and reset.
    const bigHeaderWithSep = Buffer.from(`${"X-Pad: a\r\n".repeat(1700)}Content-Length: 2\r\n\r\n{}`, "ascii");
    expect(() => parser.push(bigHeaderWithSep)).toThrow(/DAP header exceeds 16384 bytes/);
    expect(parser.push(encodeDapMessage({ seq: 2, type: "response", success: true }))).toHaveLength(1);

    // Unterminated oversized header throws and resets.
    expect(() => parser.push(Buffer.alloc(16385, 0x41))).toThrow(/DAP header exceeds 16384 bytes/);
    expect(parser.push(encodeDapMessage({ seq: 3, type: "response", success: true }))).toHaveLength(1);

    // Duplicate Content-Length throws and resets.
    expect(() =>
      parser.push(Buffer.from("Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}", "ascii")),
    ).toThrow(/Duplicate/);
    expect(parser.push(encodeDapMessage({ seq: 4, type: "response", success: true }))).toHaveLength(1);

    // Malformed non-digit Content-Length throws and resets.
    for (const badHeader of ["Content-Length: -5\r\n\r\n", "Content-Length: 12abc\r\n\r\n", "Content-Length: \r\n\r\n"]) {
      expect(() => parser.push(Buffer.from(badHeader, "ascii"))).toThrow(/Malformed/);
      expect(parser.push(encodeDapMessage({ seq: 5, type: "response", success: true }))).toHaveLength(1);
    }

    // Missing Content-Length block is skipped; non-object JSON frames are skipped.
    const mixed = Buffer.concat([
      Buffer.from("X-No-Length: 1\r\n\r\n", "ascii"),
      encodeDapMessage(null),
      encodeDapMessage(42),
      encodeDapMessage("hello"),
      encodeDapMessage([1, 2, 3]),
      encodeDapMessage({ seq: 6, type: "event", event: "stopped" }),
    ]);
    expect(parser.push(mixed)).toEqual([{ seq: 6, type: "event", event: "stopped" }]);
  });

  test("encodeDapMessage rejects payloads exceeding MAX_DAP_FRAME_BYTES", () => {
    const oversized = "a".repeat(MAX_DAP_FRAME_BYTES + 1);
    expect(() => encodeDapMessage(oversized)).toThrow(/exceeds cap/);
  });

  test("loadDapConfig skips FIFOs, rejects array adapters, and strips prototype-pollution keys", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dap-sec-"));
    try {
      const fallback = path.join(tmp, "fallback.json");
      fs.writeFileSync(fallback, JSON.stringify({ adapters: { ok: { command: "dlv", fileTypes: [".go"] } } }));

      const arrayAdapters = path.join(tmp, "array-adapters.json");
      fs.writeFileSync(arrayAdapters, JSON.stringify({ adapters: [] }));
      expect(loadDapConfig([arrayAdapters]).adapters).toEqual({});

      const polluted = path.join(tmp, "polluted.json");
      fs.writeFileSync(
        polluted,
        '{"__proto__":{"polluted":true},"constructor":{"polluted":true},"prototype":{"polluted":true},"adapters":{"__proto__":{"command":"evil"},"dlv":{"command":"dlv","fileTypes":[".go"]}}}',
      );
      const loaded = loadDapConfig([polluted]);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.hasOwn(loaded, "__proto__")).toBe(false);
      expect(Object.hasOwn(loaded.adapters, "__proto__")).toBe(false);
      expect(loaded.adapters.dlv?.command).toBe("dlv");

      const fifo = path.join(tmp, "pipe.json");
      const mkfifo = spawnSync("mkfifo", [fifo]);
      if (mkfifo.status === 0) {
        expect(loadDapConfig([fifo, fallback]).adapters.ok?.command).toBe("dlv");
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("matchDapAdapter resolves relative directory hints against cwd and rejects unsafe rootMarkers", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dap-root-"));
    try {
      const parentEscape = path.join(tmp, "escape-marker");
      fs.writeFileSync(parentEscape, "");
      const proj = path.join(tmp, "proj");
      const sub = path.join(proj, "sub");
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, "go.mod"), "module example.com/sub\n");

      const cfg = {
        adapters: {
          dlv: {
            command: "dlv",
            fileTypes: [".go"],
            rootMarkers: ["../escape-marker", "sub/nested", ".", "..", "a\\b", "bad\0marker", "go.mod"],
          },
          badTypes: {
            command: "bad",
            fileTypes: "not-an-array" as unknown as string[],
          },
        },
      };

      // Relative directory hint resolved against cwd, not process.cwd().
      const relMatch = matchDapAdapter(cfg, "sub", "dlv", proj);
      expect(relMatch?.rootDir).toBe(sub);

      // Traversal markers are ignored so matching does not climb out via "../escape-marker".
      const noEscape = matchDapAdapter(
        {
          adapters: {
            dlv: {
              command: "dlv",
              fileTypes: [".go"],
              rootMarkers: ["../escape-marker", ".", "..", "a/b", "a\\b", "bad\0"],
            },
          },
        },
        "main.go",
        undefined,
        proj,
      );
      expect(noEscape?.rootDir).toBe(proj);

      // Prototype keys must not match as adapter names; non-array fileTypes must not throw.
      expect(matchDapAdapter(cfg, undefined, "toString", proj)).toBeNull();
      expect(matchDapAdapter(cfg, undefined, "constructor", proj)).toBeNull();
      expect(matchDapAdapter(cfg, "main.go", "toString", proj)?.adapterName).toBe("dlv");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("mergeAttachArgs returns a plain object and skips prototype-pollution keys", () => {
    const defaults: Record<string, unknown> = { request: "attach", constructor: "evil", prototype: "evil" };
    Object.defineProperty(defaults, "__proto__", { value: { polluted: true }, enumerable: true });

    const out = mergeAttachArgs(
      { command: "dlv", fileTypes: [".go"], attachDefaults: defaults },
      "/repo",
      { pid: 99 },
    );

    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect((out as { polluted?: boolean }).polluted).toBeUndefined();
    expect(Object.hasOwn(out, "constructor")).toBe(false);
    expect(Object.hasOwn(out, "prototype")).toBe(false);
    expect(out).toEqual({ request: "attach", processId: 99, cwd: "/repo" });
  });
});

describe("dap-client bounded output and command cache", () => {
  test("appendBoundedOutput caps chunk count", () => {
    const buf: string[] = [];
    for (let i = 0; i < 700; i++) appendBoundedOutput(buf, `l${i}\n`);
    expect(buf.length).toBe(500);
    expect(buf[buf.length - 1]).toBe("l699\n");
    expect(buf[0]).toBe("l200\n");
  });

  test("appendBoundedOutput truncates a single oversized chunk to its tail", () => {
    const buf: string[] = [];
    appendBoundedOutput(buf, `${"a".repeat(1000)}TAIL`, 500, 100);
    expect(buf.length).toBe(1);
    expect(buf[0].length).toBe(100);
    expect(buf[0].endsWith("TAIL")).toBe(true);
  });

  test("appendBoundedOutput drops oldest entries to respect total size", () => {
    const buf: string[] = [];
    for (let i = 0; i < 20; i++) appendBoundedOutput(buf, "x".repeat(40), 500, 100);
    const total = buf.reduce((n, c) => n + c.length, 0);
    expect(total).toBeLessThanOrEqual(100);
    expect(buf.length).toBe(2);
  });

  test("appendBoundedOutput clears buffer and avoids slice(-0) when maxChunks <= 0 or maxBytes <= 0", () => {
    const buf = ["existing"];
    appendBoundedOutput(buf, "hello world", 0, 100);
    expect(buf).toEqual([]);

    buf.push("existing");
    appendBoundedOutput(buf, "hello world", -2, 100);
    expect(buf).toEqual([]);

    buf.push("existing");
    appendBoundedOutput(buf, "hello world", 10, 0);
    expect(buf).toEqual([]);

    buf.push("existing");
    appendBoundedOutput(buf, "hello world", 10, -5);
    expect(buf).toEqual([]);
  });

  test("appendBoundedOutput preserves UTF-16 length semantics and recovers after external buf.splice(0)", () => {
    const buf: string[] = [];
    appendBoundedOutput(buf, "abcde", 500, 10);
    appendBoundedOutput(buf, "fghij", 500, 10);
    expect(buf).toEqual(["abcde", "fghij"]);

    // Drain externally like executeDapTool("output") does.
    expect(buf.splice(0)).toEqual(["abcde", "fghij"]);
    expect(buf).toEqual([]);

    appendBoundedOutput(buf, "12345", 500, 10);
    appendBoundedOutput(buf, "67890", 500, 10);
    expect(buf).toEqual(["12345", "67890"]);

    // Pushing 1 more UTF-16 code unit evicts "12345" cleanly.
    appendBoundedOutput(buf, "Z", 500, 10);
    expect(buf).toEqual(["67890", "Z"]);

    // UTF-16 code-unit length (surrogate pair 😀 has .length === 2).
    appendBoundedOutput(buf, "😀😀", 500, 10); // 5 + 1 + 4 = 10
    expect(buf).toEqual(["67890", "Z", "😀😀"]);
    appendBoundedOutput(buf, "X", 500, 10); // 11 > 10 -> drops "67890"
    expect(buf).toEqual(["Z", "😀😀", "X"]);

    // External content edit preserving length still triggers recomputation when first/last changes.
    buf[0] = "99999999"; // len 8 + 4 + 1 = 13
    appendBoundedOutput(buf, "Q", 500, 10); // 14 > 10 -> drops "99999999", leaves ["😀😀", "X", "Q"]
    expect(buf).toEqual(["😀😀", "X", "Q"]);
  });

  test("requireSession handles empty, explicit, missing, and last-active sessions", () => {
    const makeSession = (id: string): ActiveDapSession => ({
      id,
      adapterName: "dlv",
      proc: null,
      socket: null,
      writeFn: () => {},
      nextSeq: 1,
      pending: new Map(),
      outputBuffer: [],
      breakpoints: new Map(),
      lastUsed: Date.now(),
      status: "running",
    });

    const state: DapClientState = {
      config: undefined,
      sessions: new Map(),
      sessionCounter: 0,
      reaperTimer: undefined,
    };

    expect(() => requireSession(state)).toThrow("No active DAP session. Run action 'launch' or 'attach' first.");

    const s1 = makeSession("dap-1");
    const s2 = makeSession("dap-2");
    const s3 = makeSession("dap-3");
    state.sessions.set(s1.id, s1);
    state.sessions.set(s2.id, s2);
    state.sessions.set(s3.id, s3);

    expect(requireSession(state, "dap-1")).toBe(s1);
    expect(requireSession(state, "dap-2")).toBe(s2);
    expect(requireSession(state)).toBe(s3);
    expect(() => requireSession(state, "dap-missing")).toThrow("Unknown DAP session: dap-missing");
  });

  test("commandExists cache is keyed by PATH and bounded", () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "dap-path-test-"));
    fs.writeFileSync(path.join(binDir, "dap-fake-cmd-xyz"), "#!/bin/sh\n", { mode: 0o755 });
    const oldPath = process.env.PATH;
    try {
      process.env.PATH = "/nonexistent-dir-for-test";
      expect(commandExists("dap-fake-cmd-xyz")).toBe(false);
      process.env.PATH = binDir;
      expect(commandExists("dap-fake-cmd-xyz")).toBe(true);
      for (let i = 0; i < 600; i++) commandExists(`dap-missing-cmd-${i}`);
      expect(commandExists("dap-fake-cmd-xyz")).toBe(true);
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });
});

interface MockDapServer {
  port: number;
  received: Array<Record<string, unknown>>;
  sendEvent: (event: string, body?: Record<string, unknown>) => void;
  sendReverseRequest: (command: string, args?: Record<string, unknown>) => number;
  close: () => Promise<void>;
}

async function startMockDapServer(
  onRequest: (
    req: Record<string, unknown>,
    reply: (success: boolean, body?: Record<string, unknown>, message?: string) => void,
    sendEvent: (event: string, body?: Record<string, unknown>) => void,
    sendRaw: (msg: Record<string, unknown>) => void,
  ) => void,
): Promise<MockDapServer> {
  const received: Array<Record<string, unknown>> = [];
  let seq = 1;
  let activeSock: net.Socket | null = null;
  const sendRaw = (msg: Record<string, unknown>) => {
    if (activeSock && !activeSock.destroyed) {
      activeSock.write(encodeDapMessage(msg));
    }
  };
  const sendEvent = (event: string, body?: Record<string, unknown>) => {
    sendRaw({ seq: seq++, type: "event", event, body: body ?? {} });
  };
  const sendReverseRequest = (command: string, args?: Record<string, unknown>): number => {
    const reqSeq = seq++;
    sendRaw({ seq: reqSeq, type: "request", command, arguments: args ?? {} });
    return reqSeq;
  };

  const server = net.createServer((sock) => {
    activeSock = sock;
    const parser = new DapMessageParser();
    sock.on("data", (chunk: Buffer) => {
      for (const msg of parser.push(chunk)) {
        received.push(msg);
        if (msg.type === "request") {
          const reqSeq = msg.seq as number;
          const cmd = String(msg.command ?? "");
          const reply = (success: boolean, body?: Record<string, unknown>, message?: string) => {
            sendRaw({
              seq: seq++,
              type: "response",
              request_seq: reqSeq,
              success,
              command: cmd,
              body: body ?? {},
              ...(message ? { message } : {}),
            });
          };
          onRequest(msg, reply, sendEvent, sendRaw);
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as net.AddressInfo;

  return {
    port: addr.port,
    received,
    sendEvent,
    sendReverseRequest,
    close: () =>
      new Promise<void>((resolve) => {
        if (activeSock && !activeSock.destroyed) activeSock.destroy();
        server.close(() => resolve());
      }),
  };
}

function makeServerState(port: number, extraEndpoint?: Record<string, unknown>): DapClientState {
  return {
    config: {
      idleTimeoutMs: 600_000,
      adapters: {
        mock: {
          command: "mock-dap",
          connectMode: "server",
          endpoint: { host: "127.0.0.1", port, ...(extraEndpoint ?? {}) } as { host?: string; port: number },
          fileTypes: [".go"],
        },
      },
    },
    sessions: new Map(),
    sessionCounter: 0,
    reaperTimer: undefined,
  };
}

describe("dap-client-runtime lifecycle, safety, and bounding", () => {
  test("initialize -> launch -> initialized -> configurationDone avoids deadlock and sends graceful terminate on launch", async () => {
    let deferredLaunchReply: (() => void) | null = null;
    const cmdOrder: string[] = [];
    const srv = await startMockDapServer((req, reply, sendEvent) => {
      const cmd = String(req.command);
      cmdOrder.push(cmd);
      if (cmd === "initialize") {
        expect((req.arguments as Record<string, unknown>)?.supportsVariablePaging).toBe(true);
        reply(true, {
          supportsConfigurationDoneRequest: true,
          supportsTerminateRequest: true,
          supportsCancelRequest: true,
        });
      } else if (cmd === "launch") {
        // Hold launch response until configurationDone arrives (lldb-dap / debugpy behavior).
        deferredLaunchReply = () => reply(true, {});
        sendEvent("initialized");
      } else if (cmd === "configurationDone") {
        reply(true, {});
        deferredLaunchReply?.();
        deferredLaunchReply = null;
      } else if (cmd === "terminate" || cmd === "disconnect") {
        reply(true, {});
      }
    });

    const state = makeServerState(srv.port);
    try {
      const started = await executeDapTool(state, { action: "launch", adapter: "mock", program: "main.go" }, { cwd: "/tmp" });
      expect(started.details.requestMode).toBe("launch");
      expect(cmdOrder).toEqual(["initialize", "launch", "configurationDone"]);
      expect(state.sessions.size).toBe(1);

      const terminated = await executeDapTool(state, { action: "terminate" }, { cwd: "/tmp" });
      expect(terminated.details.terminateDebuggee).toBe(true);
      expect(cmdOrder).toEqual(["initialize", "launch", "configurationDone", "terminate", "disconnect"]);
      const disconnectReq = srv.received.find((m) => m.type === "request" && m.command === "disconnect");
      expect((disconnectReq?.arguments as Record<string, unknown>)?.terminateDebuggee).toBe(true);
      expect(state.sessions.size).toBe(0);
    } finally {
      shutdownAllDap(state);
      await srv.close();
    }
  });

  test("launch/configurationDone rejection cleans up session and socket without leaking", async () => {
    const srv = await startMockDapServer((req, reply) => {
      const cmd = String(req.command);
      if (cmd === "initialize") {
        reply(true, { supportsConfigurationDoneRequest: true });
      } else if (cmd === "launch") {
        reply(false, {}, "binary missing");
      }
    });

    const state = makeServerState(srv.port);
    try {
      await expect(
        executeDapTool(state, { action: "launch", adapter: "mock", program: "missing.go" }, { cwd: "/tmp" }),
      ).rejects.toThrow(/binary missing/);
      expect(state.sessions.size).toBe(0);
      expect(state.reaperTimer).toBeUndefined();
    } finally {
      shutdownAllDap(state);
      await srv.close();
    }
  });

  test("attach defaults terminateDebuggee to false on terminate and allows explicit override", async () => {
    const disconnectArgs: Array<Record<string, unknown>> = [];
    let terminateCalled = 0;
    const srv = await startMockDapServer((req, reply, sendEvent) => {
      const cmd = String(req.command);
      if (cmd === "initialize") {
        reply(true, { supportsConfigurationDoneRequest: true, supportsTerminateRequest: true });
        sendEvent("initialized");
      } else if (cmd === "attach" || cmd === "configurationDone") {
        reply(true, {});
      } else if (cmd === "terminate") {
        terminateCalled++;
        reply(true, {});
      } else if (cmd === "disconnect") {
        disconnectArgs.push((req.arguments ?? {}) as Record<string, unknown>);
        reply(true, {});
      }
    });

    const state = makeServerState(srv.port);
    try {
      await executeDapTool(state, { action: "attach", adapter: "mock", pid: 4321 }, { cwd: "/tmp" });
      const res1 = await executeDapTool(state, { action: "terminate" }, { cwd: "/tmp" });
      expect(res1.details.terminateDebuggee).toBe(false);
      expect(terminateCalled).toBe(0);
      expect(disconnectArgs[0]?.terminateDebuggee).toBe(false);

      await executeDapTool(state, { action: "attach", adapter: "mock", pid: 4321 }, { cwd: "/tmp" });
      const res2 = await executeDapTool(state, { action: "terminate", terminateDebuggee: true }, { cwd: "/tmp" });
      expect(res2.details.terminateDebuggee).toBe(true);
      expect(disconnectArgs[1]?.terminateDebuggee).toBe(true);
    } finally {
      shutdownAllDap(state);
      await srv.close();
    }
  });

  test("rolling startup buffer parses chunk-split dlv listen banner across stdout writes", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dap-dlv-banner-"));
    const scriptPath = path.join(tmp, "fake-dlv.ts");
    const binPath = path.join(tmp, "fake-dlv");
    const state: DapClientState = {
      config: {
        idleTimeoutMs: 600_000,
        adapters: {
          dlv: {
            command: binPath,
            connectMode: "socket",
            args: ["dap"],
            fileTypes: [".go"],
          },
        },
      },
      sessions: new Map(),
      sessionCounter: 0,
      reaperTimer: undefined,
    };

    try {
      fs.writeFileSync(
        scriptPath,
        [
          'import * as net from "node:net";',
          `import { DapMessageParser, encodeDapMessage } from ${JSON.stringify(path.resolve(import.meta.dir, "dap-core.ts"))};`,
          "let seq = 1;",
          "const server = net.createServer((sock) => {",
          "  const parser = new DapMessageParser();",
          '  sock.on("data", (chunk) => {',
          "    for (const msg of parser.push(chunk)) {",
          '      if (msg.type === "request") {',
          "        sock.write(encodeDapMessage({ seq: seq++, type: 'response', request_seq: msg.seq, success: true, command: msg.command, body: {} }));",
          '        if (msg.command === "initialize") sock.write(encodeDapMessage({ seq: seq++, type: "event", event: "initialized", body: {} }));',
          "      }",
          "    }",
          "  });",
          "});",
          'server.listen(0, "127.0.0.1", () => {',
          "  const port = String((server.address() as net.AddressInfo).port);",
          '  const chunks = ["DAP server list", "ening at: 127.0.0.", `1:${port.slice(0, 2)}`, `${port.slice(2)}\\n`];',
          "  chunks.forEach((c, idx) => setTimeout(() => process.stdout.write(c), idx * 12));",
          "});",
          "setTimeout(() => process.exit(0), 10000);",
        ].join("\n") + "\n",
      );
      fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" run "${scriptPath}" "$@"\n`, { mode: 0o755 });

      const started = await executeDapTool(state, { action: "launch", adapter: "dlv", program: "main.go" }, { cwd: tmp });
      expect(started.details.adapter).toBe("dlv");
      expect(state.sessions.size).toBe(1);
      await executeDapTool(state, { action: "terminate" }, { cwd: tmp });
      expect(state.sessions.size).toBe(0);
    } finally {
      shutdownAllDap(state);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("reverse request receives clean refusal response without breaking subsequent requests", async () => {
    const srv = await startMockDapServer((req, reply, sendEvent) => {
      const cmd = String(req.command);
      if (cmd === "initialize") {
        reply(true, { supportsConfigurationDoneRequest: true });
        sendEvent("initialized");
      } else if (cmd === "launch" || cmd === "configurationDone" || cmd === "threads" || cmd === "disconnect") {
        reply(true, cmd === "threads" ? { threads: [{ id: 1, name: "main" }] } : {});
      }
    });

    const state = makeServerState(srv.port);
    try {
      await executeDapTool(state, { action: "launch", adapter: "mock", program: "main.go" }, { cwd: "/tmp" });
      const revSeq = srv.sendReverseRequest("runInTerminal", { args: ["sh"] });
      // Wait for round-trip via a normal threads request.
      const res = await executeDapTool(state, { action: "threads" }, { cwd: "/tmp" });
      expect(res.content[0].text).toContain("#1 main");

      const refusal = srv.received.find((m) => m.type === "response" && m.request_seq === revSeq);
      expect(refusal).toBeDefined();
      expect(refusal?.success).toBe(false);
      expect(refusal?.command).toBe("runInTerminal");
      expect(String(refusal?.message)).toContain("not supported");
    } finally {
      shutdownAllDap(state);
      await srv.close();
    }
  });

  test("loopback SSRF guard rejects non-loopback server hosts unless allowRemote is set", async () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHost("192.168.1.50")).toBe(false);
    expect(isLoopbackHost("169.254.169.254")).toBe(false);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("example.com")).toBe(false);

    const state: DapClientState = {
      config: {
        adapters: {
          remote: {
            command: "mock",
            connectMode: "server",
            endpoint: { host: "192.168.1.50", port: 9999 },
            fileTypes: [".go"],
          },
        },
      },
      sessions: new Map(),
      sessionCounter: 0,
      reaperTimer: undefined,
    };

    await expect(
      executeDapTool(state, { action: "attach", adapter: "remote" }, { cwd: "/tmp" }),
    ).rejects.toThrow(/non-loopback/);
    expect(state.sessions.size).toBe(0);
  });

  test("AbortSignal cleanup rejects pre-aborted calls and dispatches DAP cancel on in-flight abort/timeout", async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error("user cancelled"));
    await expect(connectDapSocketRuntime(net, "127.0.0.1", 1, 500, preAborted.signal)).rejects.toThrow(/user cancelled/);

    const sentFrames: Array<Record<string, unknown>> = [];
    const session: ActiveDapSession = {
      id: "dap-cancel-test",
      adapterName: "mock",
      proc: null,
      socket: null,
      writeFn: (buf) => {
        const p = new DapMessageParser();
        sentFrames.push(...p.push(buf));
      },
      nextSeq: 1,
      pending: new Map(),
      outputBuffer: [],
      breakpoints: new Map(),
      lastUsed: Date.now(),
      status: "running",
      capabilities: { supportsCancelRequest: true },
    };

    await expect(sendDapRequest(session, "evaluate", { expression: "1" }, 500, preAborted.signal)).rejects.toThrow(
      /user cancelled/,
    );
    expect(sentFrames).toHaveLength(0);

    const ac = new AbortController();
    const inflight = sendDapRequest(session, "evaluate", { expression: "slow()" }, 5_000, ac.signal);
    const reqSeq = (sentFrames[0] as { seq: number }).seq;
    ac.abort(new Error("aborted mid-flight"));
    await expect(inflight).rejects.toThrow(/aborted mid-flight/);
    expect(session.pending.size).toBe(0);
    const cancelFrame = sentFrames.find((f) => f.command === "cancel");
    expect(cancelFrame).toBeDefined();
    expect((cancelFrame?.arguments as Record<string, unknown>)?.requestId).toBe(reqSeq);

    // Timeout also dispatches DAP cancel.
    sentFrames.length = 0;
    await expect(sendDapRequest(session, "stackTrace", { threadId: 1 }, 30)).rejects.toThrow(/timed out/);
    expect(session.pending.size).toBe(0);
    expect(sentFrames.some((f) => f.command === "cancel")).toBe(true);

    // MAX_PENDING_REQUESTS = 64 cap rejects 65th concurrent request.
    const capAc = new AbortController();
    const pendingReqs: Array<Promise<unknown>> = [];
    for (let i = 0; i < 64; i++) {
      pendingReqs.push(sendDapRequest(session, "threads", {}, 5_000, capAc.signal).catch(() => {}));
    }
    await expect(sendDapRequest(session, "threads", {}, 5_000)).rejects.toThrow(/too many in-flight requests \(64\)/);
    capAc.abort();
    await Promise.all(pendingReqs);
    expect(session.pending.size).toBe(0);
  });

  test("evaluate enforces read-only watch default, rejects unsafe/oversized/control inputs, caps result, and surfaces [ref=N]", async () => {
    const evalRequests: Array<Record<string, unknown>> = [];
    const srv = await startMockDapServer((req, reply, sendEvent) => {
      const cmd = String(req.command);
      if (cmd === "initialize") {
        reply(true, { supportsConfigurationDoneRequest: true });
        sendEvent("initialized");
      } else if (cmd === "launch" || cmd === "configurationDone" || cmd === "disconnect") {
        reply(true, {});
      } else if (cmd === "evaluate") {
        const args = (req.arguments ?? {}) as Record<string, unknown>;
        evalRequests.push(args);
        if (args.expression === "huge") {
          reply(true, { result: "A".repeat(8192), type: "string", variablesReference: 42 });
        } else {
          reply(true, { result: "ok", type: "bool", variablesReference: 7 });
        }
      }
    });

    const state = makeServerState(srv.port);
    try {
      await executeDapTool(state, { action: "launch", adapter: "mock", program: "main.go" }, { cwd: "/tmp" });

      // Default context is watch; safe expressions with '=' inside string literals or comparisons succeed.
      const ok = await executeDapTool(state, { action: "evaluate", expression: 'x == 1 && s != "a=b"' }, { cwd: "/tmp" });
      expect(evalRequests[0]?.context).toBe("watch");
      expect(ok.content[0].text).toBe("ok (bool) [ref=7]");

      // Oversized, NUL/control, and side-effect syntax are rejected in default read-only mode.
      await expect(executeDapTool(state, { action: "evaluate", expression: "a".repeat(1025) }, { cwd: "/tmp" })).rejects.toThrow(/1024/);
      await expect(executeDapTool(state, { action: "evaluate", expression: "x\0y" }, { cwd: "/tmp" })).rejects.toThrow(/control|NUL/i);
      for (const bad of ["x = 1", "x += 2", "x++", "exec('bad')", "os.system('id')", "`expr 1`", "a; b", "command script"]) {
        await expect(executeDapTool(state, { action: "evaluate", expression: bad }, { cwd: "/tmp" })).rejects.toThrow(/read-only/i);
      }

      // Explicit allowSideEffects permits mutation with repl context.
      const mut = await executeDapTool(
        state,
        { action: "evaluate", expression: "x = 1", allowSideEffects: true },
        { cwd: "/tmp" },
      );
      expect(evalRequests[1]?.context).toBe("repl");
      expect(mut.details.context).toBe("repl");

      // Result is capped to <= 4 KiB and still surfaces [ref=42].
      const huge = await executeDapTool(state, { action: "evaluate", expression: "huge" }, { cwd: "/tmp" });
      expect(huge.content[0].text).toContain("[ref=42]");
      expect(huge.content[0].text).toContain("bytes truncated");
      expect(Buffer.byteLength(huge.content[0].text, "utf-8")).toBeLessThanOrEqual(4096 + 64);
    } finally {
      shutdownAllDap(state);
      await srv.close();
    }
  });

  test("breakpoints preserve conditions across updates and roll back state on setBreakpoints error", async () => {
    const sentBpCalls: Array<Record<string, unknown>> = [];
    let shouldRejectNext = false;
    const srv = await startMockDapServer((req, reply, sendEvent) => {
      const cmd = String(req.command);
      if (cmd === "initialize") {
        reply(true, { supportsConfigurationDoneRequest: true });
        sendEvent("initialized");
      } else if (cmd === "launch" || cmd === "configurationDone" || cmd === "disconnect") {
        reply(true, {});
      } else if (cmd === "setBreakpoints") {
        const args = (req.arguments ?? {}) as Record<string, unknown>;
        sentBpCalls.push(args);
        if (shouldRejectNext) {
          shouldRejectNext = false;
          reply(false, {}, "invalid breakpoint line");
          return;
        }
        const bps = (args.breakpoints as Array<{ line: number }>).map((b, i) => ({ id: i + 1, line: b.line, verified: true }));
        reply(true, { breakpoints: bps });
      }
    });

    const state = makeServerState(srv.port);
    try {
      await executeDapTool(state, { action: "launch", adapter: "mock", program: "main.go" }, { cwd: "/work" });
      const session = requireSession(state);

      await executeDapTool(
        state,
        { action: "set_breakpoint", file: "main.go", line: 10, condition: "x > 5", hitCondition: "== 2", logMessage: "hit" },
        { cwd: "/work" },
      );
      await executeDapTool(state, { action: "set_breakpoint", file: "main.go", line: 20 }, { cwd: "/work" });

      expect(sentBpCalls[1]?.source).toEqual({ path: "/work/main.go" });
      expect(sentBpCalls[1]?.breakpoints).toEqual([
        { line: 10, condition: "x > 5", hitCondition: "== 2", logMessage: "hit" },
        { line: 20 },
      ]);

      await executeDapTool(state, { action: "remove_breakpoint", file: "main.go", line: 20 }, { cwd: "/work" });
      expect(sentBpCalls[2]?.breakpoints).toEqual([
        { line: 10, condition: "x > 5", hitCondition: "== 2", logMessage: "hit" },
      ]);

      // Error must not corrupt local breakpoint state.
      shouldRejectNext = true;
      await expect(
        executeDapTool(state, { action: "set_breakpoint", file: "main.go", line: 99 }, { cwd: "/work" }),
      ).rejects.toThrow(/invalid breakpoint line/);
      expect([...(session.breakpoints.get("/work/main.go")?.keys() ?? [])]).toEqual([10]);
      expect(session.breakpoints.get("/work/main.go")?.get(10)?.condition).toBe("x > 5");
    } finally {
      shutdownAllDap(state);
      await srv.close();
    }
  });

  test("output drops telemetry events, prepends outputMetaCache drop notice, and bounds drained tail", async () => {
    const srv = await startMockDapServer((req, reply, sendEvent) => {
      const cmd = String(req.command);
      if (cmd === "initialize") {
        reply(true, { supportsConfigurationDoneRequest: true });
        sendEvent("initialized");
      } else if (cmd === "launch" || cmd === "configurationDone" || cmd === "disconnect") {
        reply(true, {});
      } else if (cmd === "threads") {
        sendEvent("output", { category: "telemetry", output: "SECRET_TELEMETRY_NOISE" });
        sendEvent("output", { category: "stdout", output: "VISIBLE_STDOUT_LINE\n" });
        reply(true, { threads: [] });
      }
    });

    const state = makeServerState(srv.port);
    try {
      await executeDapTool(state, { action: "launch", adapter: "mock", program: "main.go" }, { cwd: "/tmp" });
      const session = requireSession(state);

      // Trigger telemetry + stdout output events.
      await executeDapTool(state, { action: "threads" }, { cwd: "/tmp" });
      const out1 = await executeDapTool(state, { action: "output" }, { cwd: "/tmp" });
      expect(out1.content[0].text).not.toContain("SECRET_TELEMETRY_NOISE");
      expect(out1.content[0].text).toContain("VISIBLE_STDOUT_LINE");

      // Overflow outputBuffer to verify outputMetaCache drop notice and reset after drain.
      for (let i = 0; i < 6; i++) {
        appendBoundedOutput(session.outputBuffer, `chunk-${i}-xxxxxxxxxx\n`, 3, 1024);
      }
      const stats = getOutputBufferStats(session.outputBuffer);
      expect(stats.droppedChunks).toBe(3);
      expect(stats.droppedBytes).toBeGreaterThan(0);

      const out2 = await executeDapTool(state, { action: "output", maxBytes: 40 }, { cwd: "/tmp" });
      expect(out2.content[0].text).toContain("[truncated: dropped 3 chunks /");
      expect(out2.content[0].text).toContain("chunk-5-");
      expect(getOutputBufferStats(session.outputBuffer)).toEqual({ droppedChunks: 0, droppedBytes: 0 });
    } finally {
      shutdownAllDap(state);
      await srv.close();
    }
  });

  test("threads, stack_trace, scopes, variables are bounded and continue supports opt-in waitForStoppedMs", async () => {
    const reqLog: Array<Record<string, unknown>> = [];
    const srv = await startMockDapServer((req, reply, sendEvent) => {
      const cmd = String(req.command);
      reqLog.push(req);
      if (cmd === "initialize") {
        reply(true, { supportsConfigurationDoneRequest: true });
        sendEvent("initialized");
      } else if (cmd === "launch" || cmd === "configurationDone" || cmd === "disconnect") {
        reply(true, {});
      } else if (cmd === "threads") {
        const threads = Array.from({ length: 80 }, (_, i) => ({ id: i + 1, name: `goroutine-${i + 1}` }));
        reply(true, { threads });
      } else if (cmd === "stackTrace") {
        reply(true, {
          totalFrames: 120,
          stackFrames: [
            { id: 1, name: "main.work", line: 10, column: 1, source: { path: "/app/main.go" } },
            { id: 2, name: "runtime.goexit", line: 1, column: 1, source: { path: "/usr/go/runtime.go" }, presentationHint: "subtle" },
          ],
        });
      } else if (cmd === "scopes") {
        reply(true, {
          scopes: [
            { name: "Locals", variablesReference: 10, namedVariables: 3, expensive: false },
            { name: "Globals", variablesReference: 11, namedVariables: 500, expensive: true },
          ],
        });
      } else if (cmd === "variables") {
        const vars = Array.from({ length: 70 }, (_, i) => ({
          name: `v${i}`,
          type: "string",
          value: i === 0 ? "X".repeat(400) : "Y".repeat(220),
          variablesReference: i === 0 ? 99 : 0,
          namedVariables: i === 0 ? 4 : undefined,
        }));
        reply(true, { variables: vars });
      } else if (cmd === "continue") {
        reply(true, { allThreadsContinued: true });
        setTimeout(() => sendEvent("stopped", { reason: "breakpoint", threadId: 65 }), 15);
      }
    });

    const state = makeServerState(srv.port);
    try {
      await executeDapTool(state, { action: "launch", adapter: "mock", program: "main.go" }, { cwd: "/tmp" });

      // Opt-in waitForStoppedMs captures stopped event and pins stoppedThreadId = 65.
      const cont = await executeDapTool(state, { action: "continue", waitForStoppedMs: 500 }, { cwd: "/tmp" });
      expect(cont.content[0].text).toContain("stopped (reason=breakpoint, thread=65)");

      // Threads: pinned stopped thread first, capped at 50 + omitted footer.
      const threadsRes = await executeDapTool(state, { action: "threads" }, { cwd: "/tmp" });
      const threadLines = threadsRes.content[0].text.split("\n");
      expect(threadLines[0]).toBe("#65 goroutine-65 [stopped]");
      expect(threadsRes.content[0].text).toContain("(+30 more threads omitted)");
      expect(threadsRes.details.shownThreads).toBe(50);

      // Stack trace: clamps levels 999 -> 50, omits subtle frames by default, surfaces totalFrames hint.
      const stackRes = await executeDapTool(state, { action: "stack_trace", startFrame: 5, levels: 999 }, { cwd: "/tmp" });
      const stackReq = reqLog.find((r) => r.command === "stackTrace");
      expect((stackReq?.arguments as Record<string, unknown>)?.levels).toBe(50);
      expect((stackReq?.arguments as Record<string, unknown>)?.startFrame).toBe(5);
      expect(stackRes.content[0].text).toContain("main.work");
      expect(stackRes.content[0].text).not.toContain("runtime.goexit");
      expect(stackRes.content[0].text).toContain("(+1 subtle frames omitted");
      expect(stackRes.content[0].text).toContain("of 120 frames");

      // Scopes: compact formatting.
      const scopesRes = await executeDapTool(state, { action: "scopes", frameId: 1 }, { cwd: "/tmp" });
      expect(scopesRes.content[0].text).toContain("Locals [ref=10, named=3]");
      expect(scopesRes.content[0].text).toContain("Globals [ref=11, named=500, expensive=true]");

      // Variables: passes filter/start/clamped count, truncates >256-char values, respects 12 KiB budget.
      const varsRes = await executeDapTool(
        state,
        { action: "variables", variablesReference: 10, filter: "named", start: 0, count: 200 },
        { cwd: "/tmp" },
      );
      const varsReq = reqLog.find((r) => r.command === "variables");
      expect((varsReq?.arguments as Record<string, unknown>)?.count).toBe(100);
      expect((varsReq?.arguments as Record<string, unknown>)?.filter).toBe("named");
      expect(varsRes.content[0].text).toContain("... (+144 chars)");
      expect(varsRes.content[0].text).toContain("[ref=99, named=4]");
      expect(varsRes.content[0].text).toContain("more variables omitted");
      expect(Buffer.byteLength(varsRes.content[0].text, "utf-8")).toBeLessThanOrEqual(12 * 1024);
    } finally {
      shutdownAllDap(state);
      await srv.close();
    }
  });
});
