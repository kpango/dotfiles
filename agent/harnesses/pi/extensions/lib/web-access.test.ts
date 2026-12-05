import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { htmlToMarkdown, isBlockedHost, assertSafeFetchUrl } from "../tooling-hub";
import {
  buildArgs,
  buildSearchCommand,
  clearWebCacheForTest,
  detectAstGrepBinary,
  executeWebFetch,
  executeWebSearch,
  fetchSafeTextWithRedirects,
  fetchUrl,
  openHelix,
  readBodyBounded,
  scrubSandboxEnv,
  searchWeb,
  setDnsLookupForTest,
} from "./tooling-hub-exec";

let pass = 0;
let fail = 0;

function eq<T>(name: string, actual: T, expected: T) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}`);
    console.error(`  actual:   ${JSON.stringify(actual)}`);
    console.error(`  expected: ${JSON.stringify(expected)}`);
    fail++;
  }
}

function check(name: string, ok: boolean, msg?: string) {
  if (ok) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}: ${msg || ""}`);
    fail++;
  }
}

// 1. htmlToMarkdown basic tags
const sampleHtml = `
  <html>
    <head>
      <title>Test Page</title>
      <script>console.log("ignore me");</script>
      <style>.body { color: red; }</style>
    </head>
    <body>
      <nav><a href="/home">Home</a></nav>
      <h1>Document Title</h1>
      <p>This is a paragraph with <a href="https://example.com">a link</a> and <code>inline code</code>.</p>
      <h2>Sub section</h2>
      <pre><code>const a = 10 &lt; 20;</code></pre>
      <ul>
        <li>Item 1</li>
        <li>Item 2</li>
      </ul>
      <footer>Footer content</footer>
    </body>
  </html>
`;

const md = htmlToMarkdown(sampleHtml);

check("htmlToMarkdown strips script and style", !md.includes("ignore me") && !md.includes("color: red"));
check("htmlToMarkdown strips nav and footer", !md.includes("Home") && !md.includes("Footer content"));
check("htmlToMarkdown converts h1", md.includes("# Document Title"));
check("htmlToMarkdown converts link", md.includes("[a link](https://example.com)"));
check("htmlToMarkdown converts inline code", md.includes("`inline code`"));
check("htmlToMarkdown converts code block", md.includes("```\nconst a = 10 < 20;\n```"));
check("htmlToMarkdown unescapes entities", md.includes("10 < 20"));
check("htmlToMarkdown converts list items", md.includes("- Item 1") && md.includes("- Item 2"));

// 2. SSRF guard: blocked internal/reserved hosts
for (const h of [
  "localhost",
  "app.localhost",
  "svc.internal",
  "printer.local",
  "127.0.0.1",
  "127.5.5.5",
  "0.0.0.0",
  "10.1.2.3",
  "172.16.0.1",
  "172.31.255.255",
  "192.168.1.1",
  "169.254.169.254",
  "100.64.0.1",
  "::1",
  "fd00:ec2::254",
  "fe80::1",
  "metadata.google.internal",
]) {
  check(`isBlockedHost blocks ${h}`, isBlockedHost(h) === true);
}

// 2b. SSRF guard: non-standard numeric IP encodings of 127.0.0.1 / metadata
// (inet_aton bypass class: decimal / octal / hex / short-form).
for (const h of [
  "2130706433", // decimal 127.0.0.1
  "0x7f000001", // hex 127.0.0.1
  "0177.0.0.1", // octal first octet
  "127.1", // short form 127.0.0.1
  "127.0.1", // 3-part short form
  "0x7f.1", // mixed hex + short
  "2852039166", // decimal 169.254.169.254 (metadata)
]) {
  check(`isBlockedHost blocks numeric-bypass ${h}`, isBlockedHost(h) === true);
}

// 3. SSRF guard: allowed public hosts
for (const h of ["example.com", "1.1.1.1", "8.8.8.8", "github.com", "172.32.0.1", "11.0.0.1"]) {
  check(`isBlockedHost allows ${h}`, isBlockedHost(h) === false);
}

// 4. assertSafeFetchUrl end-to-end
check("assertSafeFetchUrl blocks metadata IP", assertSafeFetchUrl("http://169.254.169.254/latest/meta-data/").ok === false);
check("assertSafeFetchUrl blocks decimal loopback", assertSafeFetchUrl("http://2130706433/").ok === false);
check("assertSafeFetchUrl blocks decimal metadata", assertSafeFetchUrl("http://2852039166/latest/meta-data/").ok === false);
check("assertSafeFetchUrl blocks loopback", assertSafeFetchUrl("http://127.0.0.1:8080/").ok === false);
check("assertSafeFetchUrl blocks file scheme", assertSafeFetchUrl("file:///etc/passwd").ok === false);
check("assertSafeFetchUrl blocks gopher scheme", assertSafeFetchUrl("gopher://x/").ok === false);
check("assertSafeFetchUrl blocks bracketed ipv6 loopback", assertSafeFetchUrl("http://[::1]/").ok === false);
check("assertSafeFetchUrl allows https public", assertSafeFetchUrl("https://example.com/rfc").ok === true);
check("assertSafeFetchUrl rejects garbage", assertSafeFetchUrl("not a url").ok === false);

// 5. fetchUrl: SSRF-safe manual redirects + bounded body
{
  const realFetch = globalThis.fetch;
  const redirect = (status: number, location?: string) =>
    new Response(null, { status, headers: location ? { location } : {} });
  try {
    let calls: string[] = [];
    globalThis.fetch = (async (url: any, init?: any) => {
      calls.push(String(url));
      check("fetch uses manual redirect", init?.redirect === "manual");
      return redirect(302, "http://169.254.169.254/latest/meta-data/");
    }) as any;
    const blocked = await fetchUrl("https://example.com/");
    check("redirect to metadata IP is blocked", blocked.status === 0 && blocked.markdown.startsWith("Blocked (SSRF guard)"), blocked.markdown);
    check("blocked redirect target is never fetched", calls.length === 1, calls.join(","));

    calls = [];
    globalThis.fetch = (async (url: any) => {
      calls.push(String(url));
      if (calls.length === 1) return redirect(301, "/final");
      return new Response("<html><title>Final</title><body><p>hello</p></body></html>", { status: 200 });
    }) as any;
    const ok = await fetchUrl("https://example.com/start");
    check("valid redirect is followed", ok.status === 200 && ok.title === "Final" && calls[1] === "https://example.com/final", JSON.stringify({ ok, calls }));

    calls = [];
    globalThis.fetch = (async (url: any) => {
      calls.push(String(url));
      return redirect(302, `/hop${calls.length}`);
    }) as any;
    const loop = await fetchUrl("https://example.com/");
    check("more than 5 redirects is rejected", loop.status === 0 && loop.markdown === "Fetch Error: too many redirects", loop.markdown);
    check("redirect hops are bounded", calls.length === 6, String(calls.length));

    globalThis.fetch = (async () => redirect(302)) as any;
    const noLoc = await fetchUrl("https://example.com/");
    check("redirect without Location is an error", noLoc.status === 0 && noLoc.markdown.startsWith("Fetch Error"), noLoc.markdown);

    const big = "a".repeat(3 * 1024 * 1024);
    let cancelled = false;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= big.length) return controller.close();
        const chunk = new TextEncoder().encode(big.slice(sent, sent + 64 * 1024));
        sent += chunk.length;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = (async () => new Response(stream, { status: 200 })) as any;
    const huge = await fetchUrl("https://example.com/", 10 * 1024 * 1024);
    check("body over 2 MiB is truncated safely", huge.status === 200 && huge.markdown.length === 2 * 1024 * 1024, String(huge.markdown.length));
    check("oversize body reader is cancelled early", cancelled && sent < big.length, `cancelled=${cancelled} sent=${sent}`);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// 6. Non-canonical IPv6 / maxChars / limit hardening
check("isBlockedHost blocks non-canonical 2001:db8::ffff:8.8.8.8", isBlockedHost("2001:db8::ffff:8.8.8.8") === true);
check("isBlockedHost blocks mapped ::ffff:127.0.0.1", isBlockedHost("::ffff:127.0.0.1") === true);
check("isBlockedHost allows mapped ::ffff:8.8.8.8", isBlockedHost("::ffff:8.8.8.8") === false);
{
  const realFetch = globalThis.fetch;
  try {
    const body = "<html><title>T</title><body><p>" + "x".repeat(100) + "</p></body></html>";
    globalThis.fetch = (async () => new Response(body, { status: 200 })) as any;
    const neg = await fetchUrl("https://example.com/", -5);
    check("fetchUrl negative maxChars truncates to 0", neg.status === 200 && neg.markdown.startsWith("\n\n... [Content truncated at 0 characters]"), neg.markdown);
    const nan = await fetchUrl("https://example.com/", Number.NaN);
    check("fetchUrl NaN maxChars falls back to default", nan.status === 200 && nan.markdown.length > 100 && !nan.markdown.includes("truncated"), nan.markdown);

    const blocks = Array.from(
      { length: 40 },
      (_, i) => `<div class="result__body"><h2 class="result__title"><a href="https://example.com/${i}">R${i}</a></h2></div>`,
    ).join("");
    globalThis.fetch = (async () => new Response(`<html><body>${blocks}</body></html>`, { status: 200 })) as any;
    check("searchWeb clamps huge limit to 25", (await searchWeb("q", 1000)).length === 25);
    check("searchWeb NaN limit defaults to 5", (await searchWeb("q", Number.NaN)).length === 5);
    check("searchWeb negative limit defaults to 5", (await searchWeb("q", -3)).length === 5);
    check("searchWeb fractional limit floors", (await searchWeb("q", 2.9)).length === 2);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// 7. Trailing dots, expanded CIDR ranges (incl. >=128.0.0.0 unsigned), and hex IPv4-mapped IPv6
for (const h of [
  "",
  ".",
  "...",
  "[.]",
  "[]",
  "localhost.",
  "localhost...",
  "app.localhost.",
  "metadata.google.internal.",
  "svc.internal.",
  "printer.local.",
  "127.0.0.1.",
  "0.255.255.255",
  "10.255.255.255",
  "100.127.255.255",
  "169.254.0.0",
  "169.254.255.255",
  "172.16.0.0",
  "192.0.0.1",
  "192.0.2.1",
  "192.0.2.254",
  "192.168.255.254",
  "198.18.0.1",
  "198.19.255.254",
  "198.51.100.1",
  "198.51.100.254",
  "203.0.113.1",
  "203.0.113.254",
  "224.0.0.1",
  "239.255.255.255",
  "240.0.0.1",
  "255.255.255.255",
  "::ffff:7f00:1",
  "[::ffff:7f00:1]",
  "::ffff:a9fe:a9fe",
  "::ffff:c0a8:101",
  "::ffff:e000:1",
  "::ffff:999.999.999.999",
]) {
  check(`isBlockedHost blocks ${JSON.stringify(h)}`, isBlockedHost(h) === true);
}

for (const h of [
  "example.com.",
  "100.63.255.255",
  "100.128.0.0",
  "172.15.255.255",
  "192.0.1.1",
  "192.0.3.1",
  "198.17.255.255",
  "198.20.0.0",
  "223.255.255.255",
  "::ffff:808:808",
  "[::ffff:808:808]",
  "::ffff:101:101",
]) {
  check(`isBlockedHost allows ${JSON.stringify(h)}`, isBlockedHost(h) === false);
}

check("assertSafeFetchUrl blocks trailing-dot localhost", assertSafeFetchUrl("http://localhost./").ok === false);
check("assertSafeFetchUrl blocks trailing-dot metadata", assertSafeFetchUrl("http://metadata.google.internal./").ok === false);
check("assertSafeFetchUrl blocks hex-mapped loopback URL", assertSafeFetchUrl("http://[::ffff:127.0.0.1]/").ok === false);
check("assertSafeFetchUrl blocks hex-mapped metadata URL", assertSafeFetchUrl("http://[::ffff:169.254.169.254]/").ok === false);
check("assertSafeFetchUrl allows hex-mapped public IPv4 URL", assertSafeFetchUrl("http://[::ffff:8.8.8.8]/").ok === true);

// 8. htmlToMarkdown single-pass entity decoding + headings/links
eq(
  "htmlToMarkdown single-pass entity decode avoids double-unescaping",
  htmlToMarkdown("<p>&amp;lt;script&amp;gt; &amp;amp; &amp;quot; &quot;&#39;&#x27;&nbsp;&lt;&gt;&amp;</p>"),
  `&lt;script&gt; &amp; &quot; "'' <>&`,
);
{
  const rich = htmlToMarkdown(
    '<h3>H3</h3><h4>H4</h4><h6>H6</h6><blockquote>Quote</blockquote><a class="x" href="https://a.test">Link</a>',
  );
  check("htmlToMarkdown converts h3/h4/h6", rich.includes("### H3") && rich.includes("#### H4") && rich.includes("#### H6"), rich);
  check("htmlToMarkdown converts blockquote and link", rich.includes("> Quote") && rich.includes("[Link](https://a.test)"), rich);
}

// 9. readBodyBounded direct tests (zero/negative/NaN bounds, UTF-8 cutoffs, cross-chunk streaming)
{
  const makeChunkedResponse = (chunks: Uint8Array[], onCancel?: () => void) => {
    let idx = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx >= chunks.length) return controller.close();
        controller.enqueue(chunks[idx++]);
      },
      cancel() {
        onCancel?.();
      },
    });
    return new Response(stream, { status: 200 });
  };

  for (const limit of [0, -10, Number.NaN]) {
    let cancelled = false;
    const res = makeChunkedResponse([new TextEncoder().encode("hello")], () => {
      cancelled = true;
    });
    const out = await readBodyBounded(res, limit);
    check(`readBodyBounded(${limit}) returns empty and cancels stream`, out === "" && cancelled, JSON.stringify({ out, cancelled }));
  }

  // Single-chunk multi-byte UTF-8 cutoff at every byte offset across 1, 2, 3, and 4-byte chars
  const multiStr = "aé日🎉z"; // bytes: 1 + 2 + 3 + 4 + 1 = 11
  const multiBytes = new TextEncoder().encode(multiStr);
  const expectedByCutoff: Record<number, string> = {
    1: "a",
    2: "a",
    3: "aé",
    4: "aé",
    5: "aé",
    6: "aé日",
    7: "aé日",
    8: "aé日",
    9: "aé日",
    10: "aé日🎉",
    11: "aé日🎉z",
    12: "aé日🎉z",
  };
  for (const [k, exp] of Object.entries(expectedByCutoff)) {
    const limit = Number(k);
    const out = await readBodyBounded(makeChunkedResponse([multiBytes]), limit);
    check(
      `readBodyBounded single-chunk UTF-8 cutoff at ${limit} bytes has zero U+FFFD`,
      out === exp && !out.includes("\uFFFD"),
      JSON.stringify({ out, exp }),
    );
  }

  // Cross-chunk streaming: split 3-byte and 4-byte UTF-8 characters across chunk boundaries
  const splitChunks = [
    multiBytes.slice(0, 2), // 'a' + lead of 'é'
    multiBytes.slice(2, 4), // cont of 'é' + lead of '日'
    multiBytes.slice(4, 7), // rest of '日' + lead of '🎉'
    multiBytes.slice(7, 9), // 2nd + 3rd byte of '🎉'
    multiBytes.slice(9), // 4th byte of '🎉' + 'z'
  ];
  eq("readBodyBounded cross-chunk full decode", await readBodyBounded(makeChunkedResponse(splitChunks), 64), multiStr);

  for (const limit of [2, 5, 7, 8, 9, 10]) {
    let cancelled = false;
    const out = await readBodyBounded(
      makeChunkedResponse(splitChunks, () => {
        cancelled = true;
      }),
      limit,
    );
    const exp = expectedByCutoff[limit];
    check(
      `readBodyBounded cross-chunk cutoff at ${limit} bytes has zero U+FFFD and cancels`,
      out === exp && !out.includes("\uFFFD") && cancelled,
      JSON.stringify({ out, exp, cancelled }),
    );
  }
}

// 10. detectAstGrepBinary: non-ast-grep sg rejection, directory guard, PATH invalidation & negative TTL
{
  const origPath = process.env.PATH;
  const origNow = Date.now;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ast-grep-detect-"));
  const dirA = path.join(tmpDir, "a");
  const dirB = path.join(tmpDir, "b");
  const dirC = path.join(tmpDir, "c");
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  fs.mkdirSync(dirC);
  try {
    // dirA: executable directory named ast-grep + non-ast-grep sg (simulates shadow-utils /usr/bin/sg)
    fs.mkdirSync(path.join(dirA, "ast-grep"), { mode: 0o755 });
    const fakeNonAstSg = path.join(dirA, "sg");
    fs.writeFileSync(fakeNonAstSg, "#!/bin/sh\necho 'sg (shadow) 4.16.0'\n", { mode: 0o755 });

    process.env.PATH = dirA;
    eq("detectAstGrepBinary rejects directory ast-grep and non-ast-grep sg", detectAstGrepBinary(), null);

    // dirB: valid ast-grep binary via sg name; PATH change invalidates negative cache immediately
    const fakeValidSg = path.join(dirB, "sg");
    fs.writeFileSync(fakeValidSg, "#!/bin/sh\necho 'ast-grep 0.35.0'\n", { mode: 0o755 });
    process.env.PATH = `${dirA}${path.delimiter}${dirB}`;
    eq("detectAstGrepBinary finds valid sg when PATH changes", detectAstGrepBinary(), fakeValidSg);

    // dirC: negative cache TTL (30_000 ms) holds null before expiry and re-probes after expiry
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    process.env.PATH = dirC;
    eq("detectAstGrepBinary caches null on empty dir", detectAstGrepBinary(), null);

    const lateBin = path.join(dirC, "ast-grep");
    fs.writeFileSync(lateBin, "#!/bin/sh\necho 'ast-grep 0.36.0'\n", { mode: 0o755 });
    fakeNow += 29_999;
    eq("detectAstGrepBinary keeps negative cache before 30s TTL", detectAstGrepBinary(), null);

    fakeNow += 1;
    eq("detectAstGrepBinary re-probes after 30s negative TTL", detectAstGrepBinary(), lateBin);
  } finally {
    Date.now = origNow;
    if (origPath === undefined) delete process.env.PATH;
    else process.env.PATH = origPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 11. Cycle 44: IPv6 transition/zone/zero-padded & URL userinfo SSRF blocking
for (const h of [
  "fe80::1%eth0",
  "[fe80::1%25eth0]",
  "64:ff9b::1.2.3.4",
  "64:ff9b:1::1",
  "2002::1",
  "2002:c000:0204::1",
  "2001::1",
  "2001:0:4136:e378:8000:63bf:3fff:fdd2",
  "::ffff:0:127.0.0.1",
  "::ffff:0:8.8.8.8",
  "0000:0000:0000:0000:0000:0000:0000:0001",
  "0000:0000:0000:0000:0000:ffff:7f00:0001",
  "0000:0000:0000:0000:0000:ffff:127.0.0.1",
]) {
  check(`isBlockedHost blocks IPv6 variant ${h}`, isBlockedHost(h) === true);
}
check("isBlockedHost allows public Global Unicast IPv6 2606:4700:4700::1111", isBlockedHost("2606:4700:4700::1111") === false);

for (const u of [
  "https://user:pass@example.com/path",
  "https://user@example.com/",
  "https://@example.com/",
  "http://127.0.0.1@example.com/",
]) {
  check(`assertSafeFetchUrl blocks embedded userinfo ${u}`, assertSafeFetchUrl(u).ok === false);
}

// 12. Cycle 44: Mock DNS rebinding rejection + redirect hop re-validation
{
  const realFetch = globalThis.fetch;
  try {
    for (const badIp of ["127.0.0.1", "169.254.169.254", "::ffff:10.0.0.1"]) {
      let fetchCalls = 0;
      setDnsLookupForTest(async () => [{ address: badIp }]);
      globalThis.fetch = (async () => {
        fetchCalls++;
        return new Response("secret", { status: 200 });
      }) as any;
      const res = await fetchUrl("https://rebind.example/");
      check(
        `DNS rebinding to ${badIp} is blocked before fetch`,
        res.status === 0 && res.markdown.startsWith("Blocked (SSRF guard):") && fetchCalls === 0,
        JSON.stringify({ res, fetchCalls }),
      );
    }

    // Redirect hop DNS rebinding: first hop resolves public, redirect hop resolves 127.0.0.1
    let hopFetchCalls = 0;
    setDnsLookupForTest(async (host) => {
      if (host === "safe.example") return [{ address: "93.184.216.34" }, { address: "2606:2800:220:1:248:1893:25c8:1946" }];
      return [{ address: "127.0.0.1" }];
    });
    globalThis.fetch = (async () => {
      hopFetchCalls++;
      return new Response(null, { status: 302, headers: { location: "https://internal-hop.example/admin" } });
    }) as any;
    const hopBlocked = await fetchUrl("https://safe.example/start");
    check(
      "DNS rebinding on redirect hop is blocked before second fetch",
      hopBlocked.status === 0 && hopBlocked.markdown.startsWith("Blocked (SSRF guard):") && hopFetchCalls === 1,
      JSON.stringify({ hopBlocked, hopFetchCalls }),
    );
  } finally {
    setDnsLookupForTest(null);
    globalThis.fetch = realFetch;
    clearWebCacheForTest();
  }
}

// 13. Cycle 44: searchWeb uddg sanitization + binary MIME cancellation + Content-Length pre-check + MIME bypass
{
  const realFetch = globalThis.fetch;
  try {
    const searchHtml = `
      <div class="result__body"><h2 class="result__title"><a href="//duckduckgo.com/l/?uddg=http%3A%2F%2F127.0.0.1%2Fadmin">Local</a></h2></div>
      <div class="result__body"><h2 class="result__title"><a href="//duckduckgo.com/l/?uddg=javascript%3Aalert(1)">XSS</a></h2></div>
      <div class="result__body"><h2 class="result__title"><a href="//duckduckgo.com/l/?uddg=http%3A%2F%2F169.254.169.254%2Flatest">Meta</a></h2></div>
      <div class="result__body"><h2 class="result__title"><a href="//duckduckgo.com/l/?uddg=%ZZbad">Malformed</a></h2></div>
      <div class="result__body"><h2 class="result__title"><a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs">Good</a></h2></div>
    `;
    globalThis.fetch = (async () => new Response(searchHtml, { status: 200, headers: { "content-type": "text/html" } })) as any;
    const results = await searchWeb("test-uddg", 10);
    eq("searchWeb filters unsafe uddg targets and keeps safe https target", results.map((r) => r.url), ["https://example.com/docs"]);

    for (const mime of ["application/pdf", "application/octet-stream", "image/png", "audio/mpeg", "video/mp4"]) {
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode("BINARY"));
        },
        cancel() {
          cancelled = true;
        },
      });
      globalThis.fetch = (async () => new Response(stream, { status: 200, headers: { "content-type": mime } })) as any;
      const binRes = await fetchUrl("https://example.com/file");
      check(
        `binary MIME ${mime} cancels stream and rejects`,
        cancelled && binRes.status === 0 && binRes.markdown.includes("Unsupported content type"),
        JSON.stringify({ cancelled, binRes }),
      );
    }

    let lenCancelled = false;
    const lenStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode("huge"));
      },
      cancel() {
        lenCancelled = true;
      },
    });
    globalThis.fetch = (async () =>
      new Response(lenStream, { status: 200, headers: { "content-type": "text/html", "content-length": "50000000" } })) as any;
    const tooBig = await fetchUrl("https://example.com/giant");
    check("oversized Content-Length cancels stream early", lenCancelled && tooBig.status === 0 && tooBig.markdown.includes("Content-Length"));

    globalThis.fetch = (async () =>
      new Response("# Raw Heading\n\n* item\u200B", { status: 200, headers: { "content-type": "text/markdown; charset=utf-8" } })) as any;
    const mdRes = await fetchUrl("https://example.com/readme.md");
    eq("text/markdown bypasses htmlToMarkdown and strips invisible unicode", mdRes.markdown, "# Raw Heading\n\n* item");

    globalThis.fetch = (async () =>
      new Response("plain text 1 < 2\u{E0001}hidden", { status: 200, headers: { "content-type": "text/plain" } })) as any;
    const txtRes = await fetchUrl("https://example.com/notes.txt");
    eq("non-HTML text/plain bypasses htmlToMarkdown and strips unicode tags", txtRes.markdown, "plain text 1 < 2hidden");
  } finally {
    globalThis.fetch = realFetch;
    clearWebCacheForTest();
  }
}

// 14. Cycle 44: Linear HTML->Markdown hidden/BiDi/Unicode-tag/comment/dangerous-link stripping + main/article preference
{
  const hostileHtml = `
    <html>
      <head><title>Safe\nTitle<script>x</script>\u202E</title></head>
      <body>
        <!-- secret comment injection -->
        <nav>NavLink</nav>
        <template><div><script>nested</script>TemplateText</div></template>
        <iframe src="https://evil.test">IframeFallback</iframe>
        <svg><text>SvgText</text></svg>
        <noscript>NoScriptText</noscript>
        <aside>SidebarNoise</aside>
        <main>
          <div style="display: none"><p>HiddenDisplayNone</p></div>
          <span style="visibility:hidden">HiddenVis</span>
          <p style="opacity: 0">HiddenOpacity</p>
          <p style="font-size: 0px">HiddenFontSize</p>
          <div hidden>HiddenAttr</div>
          <div aria-hidden="true">HiddenAria</div>
          <p>Visible\u200B\u202E\u{E0041}Text</p>
          <p><a href="javascript:alert(1)">BadJs</a> <a href="&#x6a;avascript:x()">EncodedJs</a> <a href="data:text/html,hi">BadData</a> <a href="vbscript:msgbox(1)">BadVbs</a> <a href="https://good.example/ok">GoodLink</a></p>
        </main>
        <!-- unclosed comment to EOF
        <footer>ShouldNeverAppear</footer>
  `;
  const cleanMd = htmlToMarkdown(hostileHtml);
  for (const forbidden of [
    "secret comment",
    "NavLink",
    "TemplateText",
    "IframeFallback",
    "SvgText",
    "NoScriptText",
    "SidebarNoise",
    "HiddenDisplayNone",
    "HiddenVis",
    "HiddenOpacity",
    "HiddenFontSize",
    "HiddenAttr",
    "HiddenAria",
    "javascript:",
    "data:text/html",
    "vbscript:",
    "ShouldNeverAppear",
    "\u200B",
    "\u202E",
    "\u{E0041}",
  ]) {
    check(`htmlToMarkdown strips ${JSON.stringify(forbidden)}`, !cleanMd.includes(forbidden), cleanMd);
  }
  check("htmlToMarkdown keeps visible text and safe link inside <main>", cleanMd.includes("VisibleText") && cleanMd.includes("BadJs") && cleanMd.includes("[GoodLink](https://good.example/ok)"), cleanMd);
  check("htmlToMarkdown output contains zero spotlighting delimiters", !cleanMd.includes("<untrusted_web_content_"));
}

// 15. Cycle 44: Spotlighting nonce delimiters, cross-origin redirect hygiene, AbortSignal, and LRU cache
{
  const realFetch = globalThis.fetch;
  try {
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount++;
      return new Response("<html><title>Title\nLine</title><body><p>Hello Spotlighting World</p></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as any;

    const rawFetch = await fetchUrl("https://spot.example/page", 5);
    check("fetchUrl.markdown never contains spotlighting tag", !rawFetch.markdown.includes("<untrusted_web_content_"));
    check("fetchUrl sanitizes title newlines", rawFetch.title === "Title Line", rawFetch.title);

    const fullFromCache = await fetchUrl("https://spot.example/page", 100);
    check(
      "LRU cache serves second fetchUrl with larger maxChars without re-fetching",
      fetchCount === 1 && fullFromCache.markdown === "Title\nLine\n\nHello Spotlighting World",
      JSON.stringify({ fetchCount, fullFromCache }),
    );

    const toolFetch = await executeWebFetch({ url: "https://spot.example/page" });
    const tagMatch = toolFetch.content[0].text.match(/^<(untrusted_web_content_[0-9a-f]+)>\n[\s\S]*\n<\/\1>$/);
    check("executeWebFetch wraps content in nonce-tagged spotlighting delimiters", Boolean(tagMatch) && toolFetch.details.untrustedDelimiter === tagMatch?.[1], toolFetch.content[0].text);

    globalThis.fetch = (async () =>
      new Response(
        '<div class="result__body"><h2 class="result__title"><a href="https://example.com/1">R1</a></h2></div>',
        { status: 200, headers: { "content-type": "text/html" } },
      )) as any;
    const toolSearch = await executeWebSearch({ query: "spot-q" });
    const sMatch = toolSearch.content[0].text.match(/<(untrusted_web_content_[0-9a-f]+)>\n[\s\S]*<\/\1>$/);
    check("executeWebSearch wraps results in nonce-tagged spotlighting delimiters", Boolean(sMatch), toolSearch.content[0].text);

    // Cross-origin redirect strips Authorization/Cookie and blocks HTTPS->HTTP downgrade
    let seenHeadersHop1: Record<string, string> | undefined;
    let seenHeadersHop2: Record<string, string> | undefined;
    globalThis.fetch = (async (url: any, init?: any) => {
      if (String(url).startsWith("https://origin-a.example/")) {
        seenHeadersHop1 = init?.headers;
        return new Response(null, { status: 302, headers: { location: "https://origin-b.example/final" } });
      }
      seenHeadersHop2 = init?.headers;
      return new Response("<html><body>ok</body></html>", { status: 200 });
    }) as any;
    const crossRes = await fetchSafeTextWithRedirects("https://origin-a.example/start", {
      Authorization: "Bearer secret-tok",
      Cookie: "session=abc",
      "X-Trace": "keep-me",
    });
    check(
      "cross-origin redirect strips Authorization/Cookie while keeping non-sensitive headers",
      crossRes.ok &&
        seenHeadersHop1?.Authorization === "Bearer secret-tok" &&
        seenHeadersHop1?.Cookie === "session=abc" &&
        seenHeadersHop2?.Authorization === undefined &&
        seenHeadersHop2?.Cookie === undefined &&
        seenHeadersHop2?.["X-Trace"] === "keep-me",
      JSON.stringify({ seenHeadersHop1, seenHeadersHop2 }),
    );

    globalThis.fetch = (async () =>
      new Response(null, { status: 302, headers: { location: "http://origin-a.example/insecure" } })) as any;
    const downgrade = await fetchUrl("https://origin-a.example/secure");
    check("HTTPS->HTTP redirect downgrade is blocked", downgrade.status === 0 && downgrade.markdown.includes("downgrade"), downgrade.markdown);

    // AbortSignal pre-aborted cleanup
    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    let abortedFetchCalled = false;
    globalThis.fetch = (async () => {
      abortedFetchCalled = true;
      return new Response("never", { status: 200 });
    }) as any;
    const abortedRes = await fetchUrl("https://abort.example/", 1000, ac.signal);
    check("pre-aborted AbortSignal skips fetch cleanly", !abortedFetchCalled && abortedRes.status === 0 && abortedRes.markdown === "Fetch Error: Aborted");
  } finally {
    globalThis.fetch = realFetch;
    clearWebCacheForTest();
  }
}

// 16. Cycle 44: CLI/Sandbox/Helix/AstGrep safety & HOST_RE alignment
{
  check("openHelix rejects leading '-' file", openHelix("-rf", undefined, "/tmp").success === false);
  check("openHelix rejects NUL byte file", openHelix("foo\0bar", undefined, "/tmp").success === false);

  const astCmd = buildSearchCommand("ast-grep", "foo($X)", "ts", "src/");
  const dashDashIdx = astCmd.args.indexOf("--");
  check("buildSearchCommand places -- before targetPath", dashDashIdx !== -1 && astCmd.args[dashDashIdx + 1] === "src/");

  let threwDashPath = false;
  try {
    buildSearchCommand("ast-grep", "foo", "ts", "--exec");
  } catch {
    threwDashPath = true;
  }
  check("buildSearchCommand rejects leading '-' targetPath", threwDashPath);

  let threwDashLang = false;
  try {
    buildSearchCommand("ast-grep", "foo", "--bad", "src/");
  } catch {
    threwDashLang = true;
  }
  check("buildSearchCommand rejects leading '-' language", threwDashLang);

  check("buildArgs allows *.a.b and host:port <= 65535", !("error" in buildArgs({ command: ["echo"], allowHosts: ["*.a.b", "api.example.com:8443"] })));
  check("buildArgs rejects *.com single-label wildcard", "error" in buildArgs({ command: ["echo"], allowHosts: ["*.com"] }));
  check("buildArgs rejects mid-host wildcard a.*.b", "error" in buildArgs({ command: ["echo"], allowHosts: ["a.*.b"] }));
  check("buildArgs rejects port > 65535", "error" in buildArgs({ command: ["echo"], allowHosts: ["example.com:70000"] }));

  const scrubbed = scrubSandboxEnv({
    PATH: "/usr/bin",
    HOME: "/home/u",
    GONDOLIN_RUN_PA_SANDBOX: "/stub",
    OPENAI_API_KEY: "sk-secret",
    GITHUB_TOKEN: "ghp_secret",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    CUSTOM_SECRET_VAL: "s3cr3t",
  });
  check(
    "scrubSandboxEnv strips secrets while preserving PATH/HOME/GONDOLIN_RUN_*",
    scrubbed.PATH === "/usr/bin" &&
      scrubbed.HOME === "/home/u" &&
      scrubbed.GONDOLIN_RUN_PA_SANDBOX === "/stub" &&
      scrubbed.OPENAI_API_KEY === undefined &&
      scrubbed.GITHUB_TOKEN === undefined &&
      scrubbed.AWS_SECRET_ACCESS_KEY === undefined &&
      scrubbed.CUSTOM_SECRET_VAL === undefined,
  );
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
