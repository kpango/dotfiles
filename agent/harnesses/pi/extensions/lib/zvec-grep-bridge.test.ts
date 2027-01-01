import { buildZvecGrepArgs } from "../tooling-hub";

let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, msg?: string) {
  if (ok) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}: ${msg || ""}`);
    fail++;
  }
}

function throws(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

const hybrid = buildZvecGrepArgs({ query: "where auth is validated" });
check("default mode builds hybrid query", hybrid.includes("--hybrid=where auth is validated"));
check("hybrid uses short preview and disables color", hybrid.includes("--preview") && hybrid.includes("short") && hybrid.includes("never"));

const exact = buildZvecGrepArgs({ query: "AuthService", mode: "exact" });
check("exact mode builds fts query", exact.includes("--fts=AuthService"));

const rg = buildZvecGrepArgs({ query: "AuthService", mode: "rg", path: "src" });
const dashDash = rg.indexOf("--");
check("rg mode uses managed ripgrep with literal pattern", rg.includes("--rg") && rg.includes("-F"));
check("rg puts path after --", dashDash !== -1 && rg[dashDash + 1] === "AuthService" && rg[dashDash + 2] === "src");

check("callers mode is supported", buildZvecGrepArgs({ query: "AuthService", mode: "callers" }).includes("--callers"));
check("callees mode is supported", buildZvecGrepArgs({ query: "AuthService", mode: "callees" }).includes("--callees"));
check("index mode needs no query", JSON.stringify(buildZvecGrepArgs({ mode: "index" })) === JSON.stringify(["--index"]));
check("status mode needs no query", JSON.stringify(buildZvecGrepArgs({ mode: "status" })) === JSON.stringify(["--status"]));
check("rejects query mode without query", throws(() => buildZvecGrepArgs({ mode: "hybrid" })));
check("rejects NUL in query", throws(() => buildZvecGrepArgs({ query: "a\0b" })));
check("rejects leading '-' path", throws(() => buildZvecGrepArgs({ query: "a", mode: "rg", path: "--exec" })));
check("rejects leading '-' query for callers", throws(() => buildZvecGrepArgs({ query: "--exec", mode: "callers" })));

console.log(`\nzvec-grep-bridge: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
