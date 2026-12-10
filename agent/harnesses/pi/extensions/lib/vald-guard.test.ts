import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import valdGuard, { checkValdLaws, isValdRepo, WRITE_TOOLS } from "../vald-guard";
import { LAW2_FORBIDDEN_PREFIX_ENTRIES, maskGoSource } from "./vald-guard-runtime";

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

// 1. isValdRepo detection
check("isValdRepo: positive", isValdRepo("/home/kpango/go/src/github.com/vdaas/vald"));
check("isValdRepo: negative", !isValdRepo("/home/kpango/go/src/github.com/kpango/dotfiles"));
// L1 regression: `/vald` must match as a path COMPONENT, not a bare substring.
check("isValdRepo: /valdemort is NOT a Vald repo (substring boundary)", !isValdRepo("/home/x/valdemort/src"));
check("isValdRepo: trailing /vald matches", isValdRepo("/opt/clones/vald"));
check("isValdRepo: /vald/ component matches", isValdRepo("/opt/vald/rust"));

// 2. Law 1: pb.go edit blocking
const l1 = checkValdLaws("write", { path: "api/v1/vald/payload.pb.go", content: "package vald" }, "/home/kpango/go/src/github.com/vdaas/vald");
check("Law 1 blocks pb.go write", !l1.allowed && l1.lawNumber === 1);

const l1vt = checkValdLaws("edit", { path: "api/v1/vald/payload_vtproto.pb.go" }, "/home/kpango/go/src/github.com/vdaas/vald");
check("Law 1 blocks vtproto edit", !l1vt.allowed && l1vt.lawNumber === 1);

// 3. Law 2: direct go build in vald
const l2 = checkValdLaws("bash", { command: "go build ./cmd/vald" }, "/home/kpango/go/src/github.com/vdaas/vald");
check("Law 2 blocks go build in Vald", !l2.allowed && l2.lawNumber === 2);

const l2Allowed = checkValdLaws("bash", { command: "make build" }, "/home/kpango/go/src/github.com/vdaas/vald");
check("Law 2 allows make build in Vald", l2Allowed.allowed);

// 4. Law 3: bare panic
const l3 = checkValdLaws("edit", { path: "pkg/core/service.go", content: "if x == 0 { panic(\"fatal\") }" }, "/home/kpango/go/src/github.com/vdaas/vald");
check("Law 3 blocks bare panic in prod go", !l3.allowed && l3.lawNumber === 3);

const l3Test = checkValdLaws("edit", { path: "pkg/core/service_test.go", content: "panic(\"test\")" }, "/home/kpango/go/src/github.com/vdaas/vald");
check("Law 3 allows panic in test files", l3Test.allowed);

// 5. Law 4: log.Fatal outside main
const l4 = checkValdLaws("edit", { path: "pkg/core/service.go", content: "log.Fatal(err)" }, "/home/kpango/go/src/github.com/vdaas/vald");
check("Law 4 blocks log.Fatal outside main", !l4.allowed && l4.lawNumber === 4);

const l4Main = checkValdLaws("edit", { path: "cmd/main.go", content: "log.Fatal(err)" }, "/home/kpango/go/src/github.com/vdaas/vald");
check("Law 4 allows log.Fatal in main.go", l4Main.allowed);

// 6. Law 5: error discarding
const l5 = checkValdLaws("edit", { path: "pkg/core/service.go", content: "_ = err" }, "/home/kpango/go/src/github.com/vdaas/vald");
check("Law 5 blocks _ = err", !l5.allowed && l5.lawNumber === 5);

// 7. L1 regression: Laws 1/3/4/5 must NOT fire OUTSIDE the Vald repo (they are
// repo-scoped like Law 2). A non-Vald Go project must be able to use panic(),
// log.Fatal, `_ = err`, and edit generated .pb.go files freely.
const nonVald = "/home/kpango/go/src/github.com/kpango/other-project";
check("Law 1 does NOT block .pb.go edit outside Vald", checkValdLaws("edit", { path: "api.pb.go", content: "x" }, nonVald).allowed);
check("Law 3 does NOT block panic() outside Vald", checkValdLaws("write", { path: "server.go", content: "panic(\"x\")" }, nonVald).allowed);
check("Law 4 does NOT block log.Fatal outside Vald", checkValdLaws("edit", { path: "db.go", content: "log.Fatal(err)" }, nonVald).allowed);
check("Law 5 does NOT block _ = err outside Vald", checkValdLaws("edit", { path: "h.go", content: "_ = err" }, nonVald).allowed);
check("Law 2 does NOT block go build outside Vald", checkValdLaws("bash", { command: "go build ./..." }, nonVald).allowed);

// 8. Pi `edit` tool: edits[] array (newText / replacement / new_string) must be scanned (Laws 3/4/5)
const VALD = "/home/kpango/go/src/github.com/vdaas/vald";
const svc = "pkg/core/service.go";
for (const key of ["newText", "replacement", "new_string"]) {
  const e = (txt: string) => ({ path: svc, edits: [{ oldText: "x", [key]: txt }] });
  const r3 = checkValdLaws("edit", e("if x == 0 { panic(\"boom\") }"), VALD);
  check(`edits[].${key}: Law 3 blocks panic`, !r3.allowed && r3.lawNumber === 3);
  const r4 = checkValdLaws("edit", e("log.Fatal(err)"), VALD);
  check(`edits[].${key}: Law 4 blocks log.Fatal`, !r4.allowed && r4.lawNumber === 4);
  const r5 = checkValdLaws("edit", e("_ = err"), VALD);
  check(`edits[].${key}: Law 5 blocks _ = err`, !r5.allowed && r5.lawNumber === 5);
  check(`edits[].${key}: clean text allowed`, checkValdLaws("edit", e("return nil"), VALD).allowed);
}
// offending text only in the 2nd element of edits[]
const r3b = checkValdLaws("edit", { path: svc, edits: [{ newText: "return nil" }, { newText: "panic(1)" }] }, VALD);
check("edits[]: violation in a later element is caught", !r3b.allowed && r3b.lawNumber === 3);
// oldText/old_string (text being REMOVED) must not trigger
check("edits[]: oldText containing panic( is not scanned", checkValdLaws("edit", { path: svc, edits: [{ oldText: "panic(1)", newText: "return err" }] }, VALD).allowed);
// exemptions are preserved for edits[]
check("edits[]: test file exempt from Law 3", checkValdLaws("edit", { path: "pkg/a_test.go", edits: [{ newText: "panic(1)" }] }, VALD).allowed);
check("edits[]: main.go exempt from Law 4", checkValdLaws("edit", { path: "cmd/main.go", edits: [{ newText: "log.Fatal(err)" }] }, VALD).allowed);
check("edits[]: non-.go file not scanned", checkValdLaws("edit", { path: "README.md", edits: [{ newText: "panic(1)" }] }, VALD).allowed);
check("edits[]: not scanned outside Vald", checkValdLaws("edit", { path: svc, edits: [{ newText: "panic(1)" }] }, nonVald).allowed);
check("edits[]: malformed (non-array / non-object / non-string) is ignored without throwing",
  checkValdLaws("edit", { path: svc, edits: "panic(1)" as any }, VALD).allowed &&
  checkValdLaws("edit", { path: svc, edits: { newText: "panic(1)" } as any }, VALD).allowed &&
  checkValdLaws("edit", { path: svc, edits: [null, 5, { newText: 7 }] as any }, VALD).allowed);
check("edits[]: Law 1 still applies via path", (() => { const r = checkValdLaws("edit", { path: "a.pb.go", edits: [{ newText: "x" }] }, VALD); return !r.allowed && r.lawNumber === 1; })());

// 9. errors.New( inside edits[]: advisory pointing at internal/errors (notify, not block)
const adv = checkValdLaws("edit", { path: svc, edits: [{ newText: "return errors.New(\"x\")" }] }, VALD);
check("edits[]: errors.New( stays allowed (advisory only)", adv.allowed);
check("edits[]: errors.New( yields internal/errors advisory", typeof adv.advisory === "string" && adv.advisory.includes("internal/errors"), String(adv.advisory));
check("edits[]: no advisory for clean edit", checkValdLaws("edit", { path: svc, edits: [{ newText: "return nil" }] }, VALD).advisory === undefined);
check("edits[]: no advisory for errors.New in test file", checkValdLaws("edit", { path: "pkg/a_test.go", edits: [{ newText: "errors.New(\"x\")" }] }, VALD).advisory === undefined);
check("edits[]: errors.NewFoo( is not advisory-matched", checkValdLaws("edit", { path: svc, edits: [{ newText: "errors.NewFoo(x)" }] }, VALD).advisory === undefined);
// a hard violation still wins over the advisory
const both = checkValdLaws("edit", { path: svc, edits: [{ newText: "errors.New(\"x\"); panic(1)" }] }, VALD);
check("edits[]: blocking law wins over advisory", !both.allowed && both.lawNumber === 3);

// 10. Handler wiring: advisory => notify("warning") without throwing; violation => notify("error") + throw
{
  let h: any;
  valdGuard({ on: (_e: string, fn: any) => (h = fn) } as any);
  const notes: Array<[string, string]> = [];
  const ctx = { cwd: VALD, ui: { notify: (m: string, l: string) => notes.push([m, l]) } };
  let threw = false;
  try { await h({ toolName: "edit", input: { path: svc, edits: [{ newText: "errors.New(\"x\")" }] } }, ctx); } catch { threw = true; }
  check("handler: errors.New advisory notifies (warning) and does not throw", !threw && notes.length === 1 && notes[0][1] === "warning" && notes[0][0].includes("internal/errors"), JSON.stringify(notes));
  threw = false;
  try { await h({ toolName: "edit", input: { path: svc, edits: [{ newText: "panic(1)" }] } }, ctx); } catch { threw = true; }
  check("handler: edits[] panic throws and notifies (error)", threw && notes.length === 2 && notes[1][1] === "error", JSON.stringify(notes));
}

// 11. ast_edit (T17): edit/write と同じ書込ゲートに掛かる。ast_edit は実在する通常ファイルだけを許可し、
// 対象を特定できない形(path 無し・ディレクトリ・glob・存在しない・"."・末尾 "/")は fail-closed で block する。
{
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "t17-vg-"));
  const VT = path.join(T, "vdaas", "vald"); // isValdRepo は `vdaas/vald` パスセグメントで判定する
  const mk = (rel: string, body = "package x\n") => {
    const f = path.join(VT, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
    return f;
  };
  const pbf = mk("apis/grpc/v1/vald/zz_t17.pb.go");
  const gof = mk("pkg/gateway/zz_t17.go");
  const ast = (input: Record<string, any>) => checkValdLaws("ast_edit", input, VT);
  try {
    const a1 = ast({ path: pbf, ops: [{ pat: "a", out: "b" }] });
    check("ast_edit: Law 1 blocks generated pb.go file like edit", !a1.allowed && a1.lawNumber === 1, JSON.stringify(a1));
    const a3 = ast({ path: gof, ops: [{ pat: "return err", out: "panic(err)" }] });
    check("ast_edit: Law 3 blocks panic( in ops[].out like edits[]", !a3.allowed && a3.lawNumber === 3, JSON.stringify(a3));
    const a4 = ast({ path: gof, ops: [{ pat: "x", out: "log.Fatal(x)" }] });
    check("ast_edit: Law 4 blocks log.Fatal( in ops[].out", !a4.allowed && a4.lawNumber === 4, JSON.stringify(a4));
    const a5 = ast({ path: gof, ops: [{ pat: "x", out: "_ = err" }] });
    check("ast_edit: Law 5 blocks discarded error in ops[].out", !a5.allowed && a5.lawNumber === 5, JSON.stringify(a5));
    check("ast_edit: clean replacement on a regular file is allowed", ast({ path: gof, ops: [{ pat: "x", out: "return nil" }] }).allowed);
    check("ast_edit: panic only in pat (removed text) is allowed", ast({ path: gof, ops: [{ pat: "panic($A)", out: "return $A" }] }).allowed);
    check("ast_edit: outside Vald repo is not enforced", checkValdLaws("ast_edit", { path: pbf, ops: [{ pat: "a", out: "panic(1)" }] }, os.tmpdir()).allowed);
    check("ast_edit: malformed ops (non-array/non-object/non-string out) is ignored, no throw", ast({ path: gof, ops: [null, 3, { out: 5 }] }).allowed && ast({ path: gof, ops: "x" }).allowed);
    check("ast_edit: file_path / file / paths[] shapes also evaluated", !ast({ file_path: pbf, ops: [] }).allowed && !ast({ file: pbf, ops: [] }).allowed && !ast({ paths: [gof, pbf], ops: [] }).allowed);
    check("ast_edit: paths[] of only regular clean files is allowed", ast({ paths: [gof], ops: [{ pat: "x", out: "return nil" }] }).allowed);

    // fail-closed 形(いずれも Vald repo 内の ast_edit は block)
    const fc = (name: string, input: Record<string, any>) => {
      const r = ast(input);
      check(`ast_edit fail-closed: ${name}`, !r.allowed, JSON.stringify(r));
    };
    fc("no path at all", { ops: [{ pat: "a", out: "b" }] });
    fc("glob key without path", { glob: "**/*.go", ops: [{ pat: "a", out: "b" }] });
    fc("glob key with a regular file path", { path: gof, glob: "**/*.go", ops: [] });
    fc("directory (Vald gateway)", { path: path.join(VT, "pkg/gateway"), lang: "go", ops: [{ pat: "a", out: "b" }] });
    fc("directory containing generated .pb.go", { path: path.join(VT, "apis/grpc/v1/vald"), ops: [] });
    fc("directory with trailing slash", { path: path.join(VT, "pkg/gateway") + "/", ops: [] });
    fc("relative '.' (cwd is the repo)", { path: ".", ops: [] });
    fc("empty path", { path: "", ops: [] });
    fc("glob chars in path", { path: path.join(VT, "pkg/**/*.go"), ops: [] });
    fc("brace glob in path", { path: path.join(VT, "pkg/{a,b}.go"), ops: [] });
    fc("nonexistent file", { path: path.join(VT, "pkg/gateway/nonexistent_t17.go"), ops: [] });
    fc("paths[] with one directory", { paths: [gof, path.join(VT, "pkg")], ops: [] });
    fc("paths[] empty array and no path", { paths: [], ops: [] });
    fc("non-string path", { path: 5, ops: [] });
    fc("non-array paths", { paths: "x", ops: [] });
    fc("regular file path + non-array paths", { path: gof, paths: "x", ops: [] });

    // ---- ツール側 path 正規化(~ / @ / file: / Unicode 空白)とゲートの解決先が食い違う形は block ----
    {
      const NBSP = String.fromCharCode(0xa0);
      const dk = (rel: string) => mk(rel, "package x\n");
      const forms: Array<[string, string, string | null]> = [
        ["tilde path (decoy present)", "~/zz_t17.go", "~/zz_t17.go"],
        ["tilde path (no decoy)", "~/zz_t17.go", null],
        ["@-prefixed pb.go (decoy present)", "@apis/grpc/v1/vald/zz_t17.pb.go", "@apis/grpc/v1/vald/zz_t17.pb.go"],
        ["@-prefixed pb.go (no decoy)", "@apis/grpc/v1/vald/zz_t17.pb.go", null],
        ["@-prefixed absolute path", "@" + pbf, null],
        ["file:// pb.go absolute path (decoy present)", "file://" + pbf, "file:" + pbf],
        ["file:// pb.go absolute path (no decoy)", "file://" + pbf, null],
        ["FILE:// upper-case scheme", "FILE://" + pbf, null],
        ["leading space on a real file", " " + gof, null],
        ["trailing space on a real file", gof + " ", null],
        ["NBSP in file name (decoy present)", path.join(VT, "pkg", "a" + NBSP + "b.go"), "pkg/a" + NBSP + "b.go"],
        ["NBSP trailing (real file + NBSP)", gof + NBSP, null],
        ["control char (TAB) in file name", path.join(VT, "pkg", "a" + String.fromCharCode(9) + "b.go"), "pkg/a" + String.fromCharCode(9) + "b.go"],
        ["@-prefixed symlink-to-pb.go (regular decoy present)", "@lnk.go", "@lnk.go"],
        ["file:// symlink-to-pb.go (regular decoy present)", "file://" + path.join(VT, "lnk.go"), "file:" + path.join(VT, "lnk.go")],
        ["control char U+0001 in file name", path.join(VT, "pkg", "a" + String.fromCharCode(1) + "b.go"), "pkg/a" + String.fromCharCode(1) + "b.go"],
        ["DEL in file name", path.join(VT, "pkg", "a" + String.fromCharCode(0x7f) + "b.go"), "pkg/a" + String.fromCharCode(0x7f) + "b.go"],
        ["C1 control U+009B in file name", path.join(VT, "pkg", "a" + String.fromCharCode(0x9b) + "b.go"), "pkg/a" + String.fromCharCode(0x9b) + "b.go"],
        ["ZWSP U+200B in file name", path.join(VT, "pkg", "a" + String.fromCharCode(0x200b) + "b.go"), "pkg/a" + String.fromCharCode(0x200b) + "b.go"],
        ["LRM U+200E in file name", path.join(VT, "pkg", "a" + String.fromCharCode(0x200e) + "b.go"), "pkg/a" + String.fromCharCode(0x200e) + "b.go"],
        ["RLO U+202E in file name", path.join(VT, "pkg", "a" + String.fromCharCode(0x202e) + "b.go"), "pkg/a" + String.fromCharCode(0x202e) + "b.go"],
        ["CGJ U+034F in file name", path.join(VT, "pkg", "a" + String.fromCodePoint(0x034f) + "b.go"), "pkg/a" + String.fromCodePoint(0x034f) + "b.go"],
        ["ALM U+061C in file name", path.join(VT, "pkg", "a" + String.fromCodePoint(0x061c) + "b.go"), "pkg/a" + String.fromCodePoint(0x061c) + "b.go"],
        ["MVS U+180E in file name", path.join(VT, "pkg", "a" + String.fromCodePoint(0x180e) + "b.go"), "pkg/a" + String.fromCodePoint(0x180e) + "b.go"],
        ["invisible op U+2061 in file name", path.join(VT, "pkg", "a" + String.fromCodePoint(0x2061) + "b.go"), "pkg/a" + String.fromCodePoint(0x2061) + "b.go"],
        ["bidi isolate U+2066 in file name", path.join(VT, "pkg", "a" + String.fromCodePoint(0x2066) + "b.go"), "pkg/a" + String.fromCodePoint(0x2066) + "b.go"],
        ["formatter U+206A in file name", path.join(VT, "pkg", "a" + String.fromCodePoint(0x206a) + "b.go"), "pkg/a" + String.fromCodePoint(0x206a) + "b.go"],
        ["Unicode Tag U+E0041 in file name", path.join(VT, "pkg", "a" + String.fromCodePoint(0xe0041) + "b.go"), "pkg/a" + String.fromCodePoint(0xe0041) + "b.go"],
      ];
      fs.symlinkSync(pbf, path.join(VT, "lnk.go")); // @/file: を剥がした先の本物は生成 .pb.go への symlink
      for (const [name, p, decoyRel] of forms) {
        if (decoyRel) dk(decoyRel);
        fc(name, { path: p, ops: [] });
        fc(name + " [via paths[]]", { paths: [gof, p], ops: [] });
      }
      dk("plain.go");
      dk("my file.go");
      check("ast_edit: relative existing regular file is allowed (control)", checkValdLaws("ast_edit", { path: "plain.go", ops: [{ pat: "x", out: "return nil" }] }, VT).allowed);
      check("ast_edit: inner ASCII space in an existing file name is allowed (control)", checkValdLaws("ast_edit", { path: "my file.go", ops: [{ pat: "x", out: "return nil" }] }, VT).allowed);
    }

    // symlink は realpath 解決後でも評価される(Vald 外の名前でも .pb.go 実体なら block)
    const lnk = path.join(T, "innocent.txt");
    fs.symlinkSync(pbf, lnk);
    const rs = ast({ path: lnk, ops: [] });
    check("ast_edit: symlink to a .pb.go is evaluated on its realpath", !rs.allowed && rs.lawNumber === 1, JSON.stringify(rs));

    // edit / write は不変(ディレクトリ・無 path でも従来どおり判定しない)
    check("edit unchanged: directory path is not fail-closed", checkValdLaws("edit", { path: path.join(VT, "pkg/gateway") }, VT).allowed);
    check("write unchanged: no path is not fail-closed", checkValdLaws("write", { content: "x" }, VT).allowed);
  } finally {
    fs.rmSync(T, { recursive: true, force: true });
  }
  check("WRITE_TOOLS contains exactly edit/write/ast_edit", WRITE_TOOLS.size === 3 && ["edit", "write", "ast_edit"].every((t) => WRITE_TOOLS.has(t)));
  const T2 = fs.mkdtempSync(path.join(os.tmpdir(), "t17-vg2-"));
  try {
    const VT2 = path.join(T2, "vdaas", "vald");
    fs.mkdirSync(VT2, { recursive: true });
    const f2 = path.join(VT2, "a.go");
    fs.writeFileSync(f2, "package x\n");
    let h2: any;
    valdGuard({ on: (_e: string, fn: any) => (h2 = fn) } as any);
    const ctx2 = { cwd: VT2, ui: { notify: () => {} } };
    let threw = false;
    try { await h2({ toolName: "ast_edit", input: { path: f2, ops: [{ pat: "x", out: "panic(1)" }] } }, ctx2); } catch { threw = true; }
    check("handler: ast_edit panic throws (blocked)", threw);
    threw = false;
    try { await h2({ toolName: "ast_edit", input: { path: VT2, ops: [] } }, ctx2); } catch { threw = true; }
    check("handler: ast_edit on a directory throws (fail-closed)", threw);
  } finally {
    fs.rmSync(T2, { recursive: true, force: true });
  }
}

// edit の実形状: 移行前ホスト(19.0.1)の config.yml の edit.mode=hashline では入力は {input: string}(書込先は本文のヘッダ、内容は + 行)。
{
  const VALD = "/home/kpango/go/src/github.com/vdaas/vald";
  const OTHER = "/home/kpango/go/src/github.com/kpango/dotfiles";
  const hl = (...sections: string[]) => ({ input: `*** Begin Patch\n${sections.join("\n")}\n*** End Patch\n` });
  const put = (p: string, body = "+x") => `[${p}#ABCD]\nPUT 1.=1:\n${body}`;
  const ap = (p: string, body = "+x") => ({ input: `*** Begin Patch\n*** Update File: ${p}\n@@\n-a\n${body}\n*** End Patch\n` });
  check("edit {input} hashline: generated .pb.go header is blocked (Law 1)", !checkValdLaws("edit", hl(put("api/v1/vald/payload.pb.go")), VALD).allowed);
  check("edit {input} hashline: panic in a + line of a prod .go is blocked (Law 3)", checkValdLaws("edit", hl(put("pkg/core/service.go", "+func f() { panic(1) }")), VALD).lawNumber === 3);
  check("edit {input} hashline: panic in a _test.go is allowed", checkValdLaws("edit", hl(put("pkg/core/service_test.go", "+func f() { panic(1) }")), VALD).allowed);
  check("edit {input} hashline: second header is a .pb.go (several sections) is blocked", !checkValdLaws("edit", hl(put("pkg/a.go", "+ok"), put("api/x.pb.go")), VALD).allowed);
  check("edit {input} hashline: MV to a .pb.go destination is blocked", !checkValdLaws("edit", hl("[pkg/a.go#ABCD]\nMV api/x.pb.go"), VALD).allowed);
  check("edit {input} apply_patch: *** Update File: .pb.go is blocked", !checkValdLaws("edit", ap("api/x.pb.go"), VALD).allowed);
  check("edit {input} apply_patch: panic in a + line is blocked", checkValdLaws("edit", ap("pkg/core/service.go", "+func f() { panic(1) }"), VALD).lawNumber === 3);
  check("edit {input}: no identifiable target is blocked fail-closed in the Vald repo", !checkValdLaws("edit", { input: "PUT 1.=1:\n+x\n" }, VALD).allowed);
  check("edit {input}: a clean Go edit is allowed (control)", checkValdLaws("edit", hl(put("pkg/core/service.go", "+func f() error { return nil }")), VALD).allowed);
  check("edit {input}: outside the Vald repo nothing is enforced (control)", checkValdLaws("edit", hl(put("api/x.pb.go")), OTHER).allowed);
  check("write path wrapped as [x.pb.go#TAG] is blocked (Law 1)", !checkValdLaws("write", { path: "[api/v1/vald/payload.pb.go#ABCD]", content: "package vald" }, VALD).allowed);
  check("write path wrapped as [x.pb.go] is blocked (Law 1)", !checkValdLaws("write", { path: "[api/v1/vald/payload.pb.go]", content: "package vald" }, VALD).allowed);
  // replace / patch モードの実スキーマ
  check("edit replace-mode: panic in top-level new_string is blocked (Law 3)", checkValdLaws("edit", { path: "pkg/core/service.go", old_string: "a", new_string: "func f() { panic(1) }" }, VALD).lawNumber === 3);
  check("edit patch-mode: panic on a + line of edits[].diff is blocked (Law 3)", checkValdLaws("edit", { path: "pkg/core/service.go", edits: [{ op: "update", diff: "@@\n-a\n+func f() { panic(1) }\n" }] }, VALD).lawNumber === 3);
  check("edit patch-mode: panic only on a - line is allowed", checkValdLaws("edit", { path: "pkg/core/service.go", edits: [{ op: "update", diff: "@@\n-func f() { panic(1) }\n+func f() error { return nil }\n" }] }, VALD).allowed);
  check("edit patch-mode: create diff is the whole content (panic blocked)", checkValdLaws("edit", { path: "pkg/core/service.go", edits: [{ op: "create", diff: "func f() { panic(1) }\n" }] }, VALD).lawNumber === 3);
  check("edit patch-mode: rename to a .pb.go destination is blocked (Law 1)", !checkValdLaws("edit", { path: "pkg/core/service.go", edits: [{ op: "update", rename: "api/x.pb.go", diff: "@@\n-a\n+b\n" }] }, VALD).allowed);
  check("edit patch-mode: rename to a clean destination is allowed (control)", checkValdLaws("edit", { path: "pkg/core/service.go", edits: [{ op: "update", rename: "pkg/core/other.go", diff: "@@\n-a\n+b\n" }] }, VALD).allowed);
  // 独立再レビューの指摘
  check("edit patch-mode: a .txt renamed to a .go carries its panic text into the Law 3 check", checkValdLaws("edit", { path: "pkg/notes.txt", edits: [{ op: "update", rename: "pkg/core/x.go", diff: "@@\n-a\n+func f() { panic(1) }\n" }] }, VALD).lawNumber === 3);
  check("edit {input}: an indented header hidden after a decoy section is blocked (Law 1)", !checkValdLaws("edit", hl(put("pkg/a.go", "+ok"), "  [api/x.pb.go#ABCD]\n  PUT 1.=1:\n+y"), VALD).allowed);
  check("edit {input}: an indented MV after a decoy header is blocked (Law 1)", !checkValdLaws("edit", hl("[pkg/a.go#ABCD]\n  MV api/x.pb.go"), VALD).allowed);
  // おとり(正規ヘッダの clean ファイル)を併記して、パース分岐そのものが無いと block されない形にする
  const okHdr = "*** Update File: pkg/a.go\n@@\n-a\n+func f() error { return nil }";
  check("edit {input} apply_patch: a lower-case / extra-space header after a decoy is blocked (Law 1)", !checkValdLaws("edit", { input: `*** Begin Patch\n${okHdr}\n*** add  file: api/x.pb.go\n+y\n*** End Patch\n` }, VALD).allowed);
  check("edit {input}: an unrecognised *** directive after a decoy is blocked fail-closed", !checkValdLaws("edit", { input: `*** Begin Patch\n${okHdr}\n*** Frobnicate File: pkg/b.go\n+x\n*** End Patch\n` }, VALD).allowed);
  check("edit: a Law 1 target only in _input is blocked", !checkValdLaws("edit", { input: "", _input: put("api/x.pb.go") }, VALD).allowed);
  check("edit {input}: *** Begin/End Patch and *** End of File alone are not suspicious (control)", checkValdLaws("edit", { input: "*** Begin Patch\n*** Update File: pkg/a.go\n@@\n-a\n+func f() error { return nil }\n*** End of File\n*** End Patch\n" }, VALD).allowed);
  check("ast_edit: a double-quoted path is not evaluated as a plain file (fail-closed in the Vald repo)", !checkValdLaws("ast_edit", { ops: [{ pat: "a", out: "b" }], paths: ['"api/x.pb.go"'] }, VALD).allowed);
  check("ast_edit: a path with a leading ':' is fail-closed in the Vald repo", !checkValdLaws("ast_edit", { ops: [{ pat: "a", out: "b" }], paths: [":api/x.pb.go"] }, VALD).allowed);

  // Symlink & dangling-symlink target resolution for write/edit (Vald Law 1 & Law 3)
  const T3 = fs.mkdtempSync(path.join(os.tmpdir(), "vald-sym-"));
  try {
    const VT3 = path.join(T3, "vdaas", "vald");
    fs.mkdirSync(path.join(VT3, "apis"), { recursive: true });
    fs.mkdirSync(path.join(VT3, "pkg"), { recursive: true });
    const pbReal = path.join(VT3, "apis", "msg.pb.go");
    const goReal = path.join(VT3, "pkg", "svc.go");
    fs.writeFileSync(pbReal, "package apis\n");
    fs.writeFileSync(goReal, "package pkg\n");
    const pbLink = path.join(VT3, "pkg", "alias.txt");
    const danglingPbLink = path.join(VT3, "pkg", "dangling.txt");
    const goLink = path.join(VT3, "pkg", "go_alias.txt");
    fs.symlinkSync(pbReal, pbLink);
    fs.symlinkSync(path.join(VT3, "apis", "future.pb.go"), danglingPbLink);
    fs.symlinkSync(goReal, goLink);
    const rSym1 = checkValdLaws("write", { path: pbLink, content: "x" }, VT3);
    check("write: symlink to .pb.go is blocked by Vald Law 1", !rSym1.allowed && rSym1.lawNumber === 1);
    const rSymDangling = checkValdLaws("edit", { file_path: danglingPbLink, edits: [{ newText: "x" }] }, VT3);
    check("edit: dangling symlink to .pb.go is blocked by Vald Law 1", !rSymDangling.allowed && rSymDangling.lawNumber === 1);
    const rSymGo = checkValdLaws("write", { path: goLink, content: "func f() { panic(1) }" }, VT3);
    check("write: symlink to .go enforces Vald Law 3 panic check", !rSymGo.allowed && rSymGo.lawNumber === 3);
    // Nested missing dirs under a symlinked dir resolve through the real ancestor.
    const symdir = path.join(VT3, "symdir");
    fs.symlinkSync(path.join(VT3, "apis"), symdir);
    const rNested = checkValdLaws("write", { path: path.join(symdir, "newdir", "x.pb.go"), content: "x" }, VT3);
    check("write: symdir/newdir/x.pb.go (nested missing dirs under symlink) is blocked by Law 1", !rNested.allowed && rNested.lawNumber === 1);
    const rNestedGo = checkValdLaws("write", { path: "symdir/newdir/deep/y.go", content: "func f() { log.Fatalf(\"x\") }" }, VT3);
    check("write: nested missing dirs under symlink still enforce Law 4", !rNestedGo.allowed && rNestedGo.lawNumber === 4);
    check("write: nested missing dirs under symlink, benign file allowed", checkValdLaws("write", { path: "symdir/newdir/z.txt", content: "x" }, VT3).allowed);
  } finally {
    fs.rmSync(T3, { recursive: true, force: true });
  }
}

// Law 2 command matching: paths, quotes, braces, negatives
{
  const bash = (command: string) => checkValdLaws("bash", { command }, VALD);
  for (const c of ["/usr/bin/go build ./...", 'bash -c "go build"', "sh -c 'go build ./...'", "{ cargo build; }", "(go build)", "! go build", "FOO=1; go\tbuild", "go  build", "cd x && ./bin/kubectl apply -f a.yaml", "/usr/local/bin/helm upgrade x y"]) {
    const r = bash(c);
    check(`Law 2 blocks: ${JSON.stringify(c)}`, !r.allowed && r.lawNumber === 2, JSON.stringify(r));
  }
  for (const c of ["go\nbuild", "make build", "go-build", "gofmt -w .", "mygo build", "echo go-build", "go builder"]) {
    check(`Law 2 allows: ${JSON.stringify(c)}`, bash(c).allowed);
  }
}

// Law 4: log.Fatalf / log.Fatalln
{
  const e = (p: string, content: string) => checkValdLaws("edit", { path: p, content }, VALD);
  for (const c of ['log.Fatalf("x", err)', "log.Fatalln(err)"]) {
    const r = e("pkg/core/service.go", c);
    check(`Law 4 blocks ${c} outside main.go`, !r.allowed && r.lawNumber === 4);
    check(`Law 4 allows ${c} in main.go`, e("cmd/main.go", c).allowed);
  }
  for (const c of ["log.Fatalx(err)", "mylog.Fatal(err)", "mylog.Fatalf(err)"]) {
    check(`Law 4 does not match ${c}`, e("pkg/core/service.go", c).allowed);
  }
}

// CWE-158: NUL byte hardening (inside Vald repo only)
{
  const vald = "/home/kpango/go/src/github.com/vdaas/vald";
  for (const tool of ["write", "edit"]) {
    const r = checkValdLaws(tool, { path: "api/v1/vald/payload.pb.go\0.txt", content: "x" }, vald);
    check(`NUL in ${tool} path -> Law 1 block`, !r.allowed && r.lawNumber === 1);
  }
  const rr = checkValdLaws("edit", { path: "a.txt", edits: [{ op: "update", rename: "x.pb.go\0" }] }, vald);
  check("NUL in edit rename -> Law 1 block", !rr.allowed && rr.lawNumber === 1);
  const rb = checkValdLaws("bash", { command: "go\0 build ./cmd/vald" }, vald);
  check("NUL in bash command -> Law 2 block", !rb.allowed && rb.lawNumber === 2);
  check("NUL outside Vald repo is not enforced", checkValdLaws("bash", { command: "go\0 build" }, "/home/kpango/go/src/github.com/kpango/dotfiles").allowed);
  check("bash without NUL still allowed", checkValdLaws("bash", { command: "make build" }, vald).allowed);
}

// Law 2 hoisted LAW2_FORBIDDEN_PREFIX_ENTRIES parity
{
  const prefixes = LAW2_FORBIDDEN_PREFIX_ENTRIES.map(([p]) => p);
  check(
    "LAW2_FORBIDDEN_PREFIX_ENTRIES contains exact 5 forbidden prefixes",
    JSON.stringify(prefixes) === JSON.stringify(["go build", "cargo build", "kubectl apply", "helm install", "helm upgrade"]),
    JSON.stringify(prefixes),
  );
  check("LAW2_FORBIDDEN_PREFIX_ENTRIES has no stateful g/y flags", LAW2_FORBIDDEN_PREFIX_ENTRIES.every(([, re]) => !re.global && !re.sticky));

  const matchPrefix = (cmd: string) => LAW2_FORBIDDEN_PREFIX_ENTRIES.find(([, re]) => re.test(cmd))?.[0];
  check("LAW2 hoisted entry matches 'go build'", matchPrefix("go build ./...") === "go build");
  check("LAW2 hoisted entry matches 'cargo build'", matchPrefix("cargo build --release") === "cargo build");
  check("LAW2 hoisted entry matches '/usr/bin/kubectl apply'", matchPrefix("/usr/bin/kubectl apply -f a.yaml") === "kubectl apply");
  check("LAW2 hoisted entry does NOT match 'go\\nbuild'", matchPrefix("go\nbuild") === undefined);
  check("checkValdLaws bash parity for '/usr/bin/kubectl apply'", (() => {
    const r = checkValdLaws("bash", { command: "/usr/bin/kubectl apply -f a.yaml" }, VALD);
    return !r.allowed && r.lawNumber === 2 && Boolean(r.violation?.includes("'kubectl apply'"));
  })());
  check("checkValdLaws bash parity for 'cargo build'", (() => {
    const r = checkValdLaws("bash", { command: "cargo build" }, VALD);
    return !r.allowed && r.lawNumber === 2 && Boolean(r.violation?.includes("'cargo build'"));
  })());
  check("checkValdLaws bash parity for 'go\\nbuild' non-match", checkValdLaws("bash", { command: "go\nbuild" }, VALD).allowed);
}

// Non-.go / _test.go fast-path & multi-candidate .go symlink precedence
{
  for (const rel of ["README.md", "pkg/core/service_test.go"]) {
    let newStringRead = false;
    const fastInput: Record<string, any> = {
      path: rel,
      content: "panic(1)\nlog.Fatal(err)\n_ = err",
    };
    Object.defineProperty(fastInput, "new_string", {
      enumerable: true,
      get() {
        newStringRead = true;
        return "errors.New(\"x\")";
      },
    });
    const r = checkValdLaws("write", fastInput, VALD);
    check(`fast-path ${rel}: allowed with no advisory and skips collectEditTexts`, r.allowed && r.advisory === undefined && !newStringRead);
  }

  const T4 = fs.mkdtempSync(path.join(os.tmpdir(), "vald-multi-sym-"));
  try {
    const VT4 = path.join(T4, "vdaas", "vald");
    fs.mkdirSync(path.join(VT4, "cmd"), { recursive: true });
    fs.mkdirSync(path.join(VT4, "pkg"), { recursive: true });
    const realMain = path.join(VT4, "cmd", "main.go");
    const realHelper = path.join(VT4, "pkg", "helper.go");
    fs.writeFileSync(realMain, "package main\n");
    fs.writeFileSync(realHelper, "package pkg\n");

    // 1. main.go symlink -> helper.go: main.go skips Law 4, but second candidate helper.go triggers Law 4
    const mainToHelper = path.join(VT4, "cmd", "alias_main", "main.go");
    fs.mkdirSync(path.dirname(mainToHelper), { recursive: true });
    fs.symlinkSync(realHelper, mainToHelper);
    const rMainToHelper = checkValdLaws("write", { path: "cmd/alias_main/main.go", content: "log.Fatal(err)" }, VT4);
    check(
      "multi-candidate symlink main.go -> helper.go enforces Law 4 on helper.go",
      !rMainToHelper.allowed && rMainToHelper.lawNumber === 4 && Boolean(rMainToHelper.violation?.includes("'helper.go'")),
      JSON.stringify(rMainToHelper),
    );

    // 2. helper.go symlink -> main.go: first candidate helper.go triggers Law 4 immediately
    const helperToMain = path.join(VT4, "pkg", "alias_helper.go");
    fs.symlinkSync(realMain, helperToMain);
    const rHelperToMain = checkValdLaws("write", { path: "pkg/alias_helper.go", content: "log.Fatal(err)" }, VT4);
    check(
      "multi-candidate symlink alias_helper.go -> main.go enforces Law 4 citing alias_helper.go",
      !rHelperToMain.allowed && rHelperToMain.lawNumber === 4 && Boolean(rHelperToMain.violation?.includes("'alias_helper.go'")),
      JSON.stringify(rHelperToMain),
    );

    // 3. Violation precedence across candidates: Law 3 > Law 4 > Law 5 > advisory
    const p3 = checkValdLaws("edit", {
      path: "pkg/alias_helper.go",
      edits: [{ newText: "panic(1)\nlog.Fatal(err)\n_ = err\nerrors.New(\"x\")" }],
    }, VT4);
    check("precedence: Law 3 beats Law 4/5/advisory", !p3.allowed && p3.lawNumber === 3 && Boolean(p3.violation?.includes("'alias_helper.go'")), JSON.stringify(p3));

    const p4 = checkValdLaws("edit", {
      path: "pkg/alias_helper.go",
      edits: [{ newText: "log.Fatal(err)\n_ = err\nerrors.New(\"x\")" }],
    }, VT4);
    check("precedence: Law 4 beats Law 5/advisory", !p4.allowed && p4.lawNumber === 4 && Boolean(p4.violation?.includes("'alias_helper.go'")), JSON.stringify(p4));

    const p5 = checkValdLaws("edit", {
      path: "pkg/alias_helper.go",
      edits: [{ newText: "_ = err\nerrors.New(\"x\")" }],
    }, VT4);
    check("precedence: Law 5 beats advisory", !p5.allowed && p5.lawNumber === 5 && Boolean(p5.violation?.includes("'alias_helper.go'")), JSON.stringify(p5));

    // When candidate 0 is main.go and candidate 1 is helper.go, Law 5 on main.go fires before Law 4 on helper.go (same per-candidate scan order)
    const pMainOrder = checkValdLaws("edit", {
      path: "cmd/alias_main/main.go",
      edits: [{ newText: "log.Fatal(err)\n_ = err" }],
    }, VT4);
    check("precedence on main.go -> helper.go: candidate 0 Law 5 fires before candidate 1 Law 4", !pMainOrder.allowed && pMainOrder.lawNumber === 5 && Boolean(pMainOrder.violation?.includes("'main.go'")), JSON.stringify(pMainOrder));

    const pAdv = checkValdLaws("edit", {
      path: "pkg/alias_helper.go",
      edits: [{ newText: "return errors.New(\"x\")" }],
    }, VT4);
    check("precedence: advisory fires when no blocking law matches", pAdv.allowed && Boolean(pAdv.advisory?.includes("'alias_helper.go'")), JSON.stringify(pAdv));
  } finally {
    fs.rmSync(T4, { recursive: true, force: true });
  }
}

// Cycle 46 Law 1 hardening: _grpc.pb.go / .pb.gw.go, NFC/case normalization, 512B header sniff
{
  for (const genPath of [
    "api/v1/vald/service_grpc.pb.go",
    "api/v1/vald/service.pb.gw.go",
    "api/v1/vald/SERVICE.PB.GW.GO",
    `api/v1/vald/cafe\u0301.pb.go`,
  ]) {
    const r = checkValdLaws("write", { path: genPath, content: "package vald\n" }, VALD);
    check(`Law 1 blocks generated suffix: ${genPath}`, !r.allowed && r.lawNumber === 1, JSON.stringify(r));
  }

  // Write content containing canonical Go generated header before package
  const rWriteGen = checkValdLaws(
    "write",
    { path: "pkg/gen/zz_generated.deepcopy.go", content: "// Code generated by controller-gen. DO NOT EDIT.\npackage gen\n" },
    VALD,
  );
  check("Law 1 blocks new .go write with Code generated header before package", !rWriteGen.allowed && rWriteGen.lawNumber === 1);

  // Comment after `package` must NOT trigger Law 1 header sniff
  const rAfterPkg = checkValdLaws(
    "write",
    { path: "pkg/gen/doc.go", content: "package gen\n// Code generated by hand. DO NOT EDIT.\n" },
    VALD,
  );
  check("Law 1 allows .go write when Code generated comment appears after package", rAfterPkg.allowed);

  // Non-.go file containing Code generated header is allowed
  check(
    "Law 1 allows non-.go write with Code generated comment",
    checkValdLaws("write", { path: "docs/README.md", content: "// Code generated by docgen. DO NOT EDIT.\n" }, VALD).allowed,
  );

  // Disk sniff on existing .go files (edit/write/ast_edit) + 512B bound
  const T5 = fs.mkdtempSync(path.join(os.tmpdir(), "vald-c46-l1-"));
  try {
    const VT5 = path.join(T5, "vdaas", "vald");
    fs.mkdirSync(path.join(VT5, "pkg"), { recursive: true });
    const genDisk = path.join(VT5, "pkg", "zz_mock.go");
    const normalDisk = path.join(VT5, "pkg", "normal.go");
    const lateHeaderDisk = path.join(VT5, "pkg", "late_header.go");
    fs.writeFileSync(genDisk, "// Copyright 2026\n// Code generated by mockgen. DO NOT EDIT.\npackage pkg\n");
    fs.writeFileSync(normalDisk, "// Regular hand-written file\npackage pkg\n");
    fs.writeFileSync(lateHeaderDisk, `// ${"x".repeat(600)}\n// Code generated by tool. DO NOT EDIT.\npackage pkg\n`);

    const rEditDisk = checkValdLaws("edit", { path: genDisk, edits: [{ newText: "func f() {}" }] }, VT5);
    check("Law 1 disk sniff blocks edit on existing generated .go", !rEditDisk.allowed && rEditDisk.lawNumber === 1);
    const rAstDisk = checkValdLaws("ast_edit", { path: genDisk, ops: [{ pat: "a", out: "b" }] }, VT5);
    check("Law 1 disk sniff blocks ast_edit on existing generated .go", !rAstDisk.allowed && rAstDisk.lawNumber === 1);
    check("Law 1 disk sniff allows edit on normal existing .go", checkValdLaws("edit", { path: normalDisk, edits: [{ newText: "func f() {}" }] }, VT5).allowed);
    check("Law 1 disk sniff is bounded to 512 bytes", checkValdLaws("edit", { path: lateHeaderDisk, edits: [{ newText: "func f() {}" }] }, VT5).allowed);
  } finally {
    fs.rmSync(T5, { recursive: true, force: true });
  }
}

// Cycle 46 Law 2 POSIX/Bash tokenizer: wrappers, flags, quotes, escapes, heredocs, comment/string allowcases
{
  const bash = (command: string) => checkValdLaws("bash", { command }, VALD);

  const blockedCases: Array<[string, string]> = [
    ['env go build', "go build"],
    ['env FOO=1 -u BAR go build ./...', "go build"],
    ['env -S "go build ./..."', "go build"],
    ['command go build', "go build"],
    ['command -p cargo build', "cargo build"],
    ['exec -a mygo /usr/bin/go build', "go build"],
    ['time -p cargo build', "cargo build"],
    ['nice -n 10 go build', "go build"],
    ['nice -10 cargo build', "cargo build"],
    ['nohup kubectl apply -f x.yaml', "kubectl apply"],
    ['timeout 30s helm upgrade rel chart', "helm upgrade"],
    ['timeout -s KILL 10s go build', "go build"],
    ['sudo -Eu root go build', "go build"],
    ['CGO_ENABLED="0" go build', "go build"],
    ['"go" build', "go build"],
    ['g\\o build', "go build"],
    ["'go' \"b\"uild", "go build"],
    ['go \\\n build', "go build"],
    ['g\\\no build', "go build"],
    ['kubectl -n ns apply', "kubectl apply"],
    ['kubectl --namespace=prod apply -f a.yaml', "kubectl apply"],
    ['helm --kube-context prod upgrade rel chart', "helm upgrade"],
    ['helm -n vald install vald ./charts/vald', "helm install"],
    ['cargo +nightly build', "cargo build"],
    ['go -C dir build', "go build"],
    ['bash -lc \'zsh -c "env go build"\'', "go build"],
    ['bash -euo pipefail -c "cargo build"', "cargo build"],
    ['echo "$(go build)"', "go build"],
    ['echo `cargo build`', "cargo build"],
    ['>/dev/null go build', "go build"],
    ['2>/dev/null cargo build', "cargo build"],
    ['cat <<EOF && go build\nhi\nEOF', "go build"],
  ];
  for (const [cmd, expectedPrefix] of blockedCases) {
    const r = bash(cmd);
    check(
      `Law 2 tokenizer blocks ${JSON.stringify(cmd)} (${expectedPrefix})`,
      !r.allowed && r.lawNumber === 2 && Boolean(r.violation?.includes(`'${expectedPrefix}'`)),
      JSON.stringify(r),
    );
  }

  const allowedCases = [
    'echo "go build"',
    'git commit -m "fix: cargo build and kubectl apply"',
    '# go build\nmake build',
    'make build # cargo build',
    'cat <<EOF\ngo build\nEOF',
    "cat <<'EOF'\ncargo build\nEOF",
    'cat <<-EOF\n\tgo build\n\tEOF',
    "echo '$(go build)'",
    'go\nbuild',
    'command -v go',
    'kubectl get pods -n vald',
    'helm list -n vald',
    'cargo test --workspace',
    'go test ./...',
  ];
  for (const cmd of allowedCases) {
    const r = bash(cmd);
    check(`Law 2 tokenizer allows ${JSON.stringify(cmd)}`, r.allowed, JSON.stringify(r));
  }
}

// Cycle 46 Laws 3/4/5: maskGoSource + false-positive elimination + multi-value discard
{
  const edit = (content: string) => checkValdLaws("edit", { path: "pkg/core/service.go", content }, VALD);

  // maskGoSource unit checks
  check("maskGoSource masks line comments preserving newline", maskGoSource("// panic(1)\nreturn nil") === "           \nreturn nil");
  check("maskGoSource masks block comments preserving newlines", maskGoSource("/*\npanic(1)\n*/\nx") === "  \n        \n  \nx");
  check("maskGoSource masks raw strings preserving newlines", maskGoSource("s := `panic(1)\n_ = err`") === "s :=          \n        ");
  check("maskGoSource returns identical reference when clean", (() => { const s = "func f() error { return nil }"; return maskGoSource(s) === s; })());

  // Comment / string / raw-string / rune false-positive exclusions
  for (const benign of [
    "// panic(1)",
    "/*\npanic(1)\nlog.Fatal(err)\n_ = err\n*/",
    's := "panic(1); log.Fatal(err); _ = err"',
    's := "escaped \\" quote panic(1)"',
    "s := `panic(1)\nlog.Fatal(err)\n_ = err`",
    "r := '('",
    "obj.panic()",
    "s.panic(1)",
    "func panic(x int) {}",
    "func (s *Service) panic(msg string) {}",
    "pkg.log.Fatal(err)",
    "mylog.Fatal(err)",
    "foo_ = err",
    "v, _ := x.(T)",
    "_, _ = x.(func())",
    "v, _ := m[k]",
    "_, _ = m[k]",
    "for _, _ = range xs {}",
    "v, _ := <-ch",
    "_, err := f()",
    "v, _ := f(err)",
  ]) {
    const r = edit(benign);
    check(`Laws 3/4/5 allow benign Go snippet: ${JSON.stringify(benign)}`, r.allowed, JSON.stringify(r));
  }

  // Real violations after comments/runes or exclusions must still be caught
  check("Law 3 blocks real panic after obj.panic()", edit("obj.panic(); panic(1)").lawNumber === 3);
  check("Law 3 blocks panic after escaped rune quote", edit("r := '\\''; panic(1)").lawNumber === 3);
  check("Law 3 blocks panic after line comment", edit("// safe\npanic(1)").lawNumber === 3);
  check("Law 4 blocks log.Fatal after comment", edit("// note\nlog.Fatal(err)").lawNumber === 4);
  check("Law 5 blocks _ = s.err", edit("_ = s.err").lawNumber === 5);
  check("Law 5 blocks _, _ = io.Copy(dst, src)", edit("_, _ = io.Copy(dst, src)").lawNumber === 5);
  check("Law 5 blocks _, _ = w.Write(p)", edit("_, _ = w.Write(p)").lawNumber === 5);
  check("Law 5 blocks _, _ = res, err", edit("_, _ = res, err").lawNumber === 5);
  check("Advisory skipped when errors.New is inside comment", checkValdLaws("edit", { path: "pkg/core/service.go", edits: [{ newText: '// errors.New("x")' }] }, VALD).advisory === undefined);

  // Streaming CRLF + BOM in parseEditPayload / collectEditTexts
  const rCrlf = checkValdLaws("edit", { input: "\uFEFF[pkg/core/service.go#ABCD]\r\nPUT 1.=1:\r\n+// panic(1)\r\n+return nil\r\n" }, VALD);
  check("parseEditPayload streaming CRLF+BOM with masked comment is allowed", rCrlf.allowed, JSON.stringify(rCrlf));
  const rDiff = checkValdLaws("edit", { path: "pkg/core/service.go", edits: [{ op: "update", diff: "@@\r\n-a\r\n+_, _ = io.Copy(dst, src)\r\n" }] }, VALD);
  check("collectEditTexts streaming diff detects Law 5 multi-value discard", rDiff.lawNumber === 5, JSON.stringify(rDiff));
}

console.log(`\nvald-guard: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
