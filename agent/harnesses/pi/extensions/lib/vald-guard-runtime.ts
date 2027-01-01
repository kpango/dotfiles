/**
 * Lazy-loaded runtime implementation for Vald Law Enforcement Guard.
 *
 * Loaded on demand by `../vald-guard.ts` only inside Vald workspaces for write/bash tools,
 * or via `createRequire` when synchronous helper exports are invoked directly.
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** ' '(U+0020)以外の空白類、または制御文字・ゼロ幅/方向制御/不可視書式文字を含むか(ast_edit の path 検査用)。 */
function hasNonAsciiSpaceOrControl(s: string): boolean {
  for (const ch of s) {
    if (ch === " ") continue;
    const cp = ch.codePointAt(0) as number;
    if (
      /\s/.test(ch) ||
      cp < 0x20 ||
      (cp >= 0x7f && cp <= 0x9f) ||
      cp === 0x034f ||
      cp === 0x061c ||
      cp === 0x180e ||
      (cp >= 0x200b && cp <= 0x200f) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x2064) ||
      (cp >= 0x2066 && cp <= 0x206f) ||
      cp === 0xfeff ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * hashline の `[path]` / `[path#XXXX]`(4桁 hex タグ)ラッパーを外す。移行前ホスト(19.0.1)の write は path をこれで無条件に剥がしてから解決する
 * (src/tools/hashline-header-path.ts の unwrapHashlineHeaderPath と同じ規則)。agent/hooks/pi/security-gate.ts と同一内容。
 */
function unwrapHashlineHeaderPath(p: string): string {
  const t = p.trimEnd();
  if (t.length < 2 || t[0] !== "[" || t[t.length - 1] !== "]") return p;
  const inner = t.slice(1, -1);
  const tag = /#[0-9A-Fa-f]{4}$/.exec(inner);
  const pathPart = tag ? inner.slice(0, tag.index) : inner;
  if (pathPart.length === 0 || (!tag && pathPart.includes("#"))) return p;
  return pathPart;
}

/**
 * 移行前ホスト(19.0.1)の edit ツールは設定(config.yml の edit.mode)により `{input: string}` 形式で、書込先は本文の中にある:
 *  - hashline: `[PATH#TAG]` ヘッダ行(旧形式 `¶PATH`)と、`MV DEST`(移動先)。本文の追加行は `+` で始まる。
 *  - apply_patch: `*** Add|Update|Delete File: PATH` と `*** Move to: PATH`。追加行は `+` で始まる。
 * ここから対象 path 全て(移動先を含む)と追加行テキストを取り出す。`input` が文字列でなければ hasPayload=false。
 * この関数は agent/hooks/pi/security-gate.ts と agent/harnesses/pi/extensions/vald-guard.ts に同一内容で置く。
 */
export type EditPayload = { hasPayload: boolean; paths: string[]; text: string; suspicious: boolean };
const payloadCache = new WeakMap<object, EditPayload>();
const MAX_EDIT_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_EDIT_LINES = 50_000;

/**
 * diff 文字列から `+` で始まる追加行の本文だけを `\n` 結合で取り出す。
 * 巨大な diff で中間配列を作らないよう `indexOf("\n")` でストリーミング走査する。
 */
function extractDiffAddedLines(diff: string): string {
  const out: string[] = [];
  let pos = diff.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = diff.length;
  while (pos <= n) {
    const nl = diff.indexOf("\n", pos);
    let end = nl === -1 ? n : nl;
    if (end > pos && diff.charCodeAt(end - 1) === 13 /* \r */) end--;
    if (end > pos && diff.charCodeAt(pos) === 43 /* + */) {
      out.push(diff.slice(pos + 1, end));
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return out.join("\n");
}

export function parseEditPayload(inp: Record<string, any> | undefined): EditPayload {
  // 1 つの event に対し inspectWrite が複数回呼ぶので結果を使い回す。
  const cached = inp && typeof inp === "object" ? payloadCache.get(inp) : undefined;
  if (cached) return cached;
  // 移行前ホスト(19.0.1)は `input` が空のとき `_input` を使う(tool-event-input.ts)。どちらも書込先になりうるので両方読んで和集合にする。
  const raws = [inp?.input, inp?._input].filter((v): v is string => typeof v === "string");
  if (raws.length === 0) return { hasPayload: false, paths: [], text: "", suspicious: false };
  let totalBytes = 0;
  for (const raw of raws) {
    totalBytes += Buffer.byteLength(raw, "utf-8");
    if (totalBytes > MAX_EDIT_PAYLOAD_BYTES) {
      const capped: EditPayload = { hasPayload: true, paths: [], text: "", suspicious: true };
      if (inp && typeof inp === "object") payloadCache.set(inp, capped);
      return capped;
    }
  }
  const strip = (s: string): string => {
    let p = s.trim().replace(/#[0-9a-fA-F]{4}$/, "");
    if (p.length >= 2 && (p[0] === '"' || p[0] === "'") && p[0] === p[p.length - 1]) p = p.slice(1, -1);
    return p;
  };
  const paths: string[] = [];
  const plus: string[] = [];
  let suspicious = false;
  let sloppy = false; // sloppy モード(`*** Edit File:` / Find / Replace / Insert)は本文が '+' 行ではなく生テキスト
  let lineCount = 0;
  outer: for (const raw of raws) {
    let pos = raw.charCodeAt(0) === 0xfeff ? 1 : 0;
    const n = raw.length;
    while (pos <= n) {
      lineCount++;
      if (lineCount > MAX_EDIT_LINES) {
        suspicious = true;
        break outer;
      }
      const nl = raw.indexOf("\n", pos);
      let end = nl === -1 ? n : nl;
      if (end > pos && raw.charCodeAt(end - 1) === 13 /* \r */) end--;
      const line = raw.slice(pos, end);
      if (line.startsWith("+")) {
        plus.push(line.slice(1));
      } else {
        // apply_patch 系のパーサはヘッダ行を trim して照合するため、字下げされたヘッダも書込先として扱う(おとり + 隠しセクション対策)。
        // 正規表現は接頭辞だけを照合し、残りは slice + trim で取る(行末に空白を大量に置く入力で O(n^2) にならないように)。
        const t = line.trimStart();
        let m: RegExpExecArray | null;
        if (t.startsWith("[") && t.trimEnd().endsWith("]")) {
          const p = strip(t.trimEnd().slice(1, -1));
          if (p) paths.push(p);
        } else if (t.startsWith("¶")) {
          const p = strip(t.replace(/^¶+/, ""));
          if (p) paths.push(p);
        } else if ((m = /^\*\*\*\s*(?:Add|Update|Delete)\s+File:/i.exec(t))) {
          paths.push(t.slice(m[0].length).trim());
        } else if ((m = /^\*\*\*\s*Move\s+to:/i.exec(t))) {
          paths.push(t.slice(m[0].length).trim());
        } else if ((m = /^\*{3}[ \t]+Edit[ \t]+File(?::|[ \t]|$)[ \t]*/i.exec(t))) {
          // sloppy モードの対象ヘッダ(移行前ホスト(19.0.1)の native パーサ crates/edit/src/modes/sloppy/parse.rs): 大小文字無視・コロン省略可・
          // 末尾の ` all` は path ではない・二重引用符だけ JSON として unquote(解釈できなければ native もヘッダと見なさない)。
          sloppy = true;
          let p = t.slice(m[0].length).trim();
          const am = /\s+all$/i.exec(p);
          if (am) p = p.slice(0, am.index).trimEnd();
          if (p.startsWith('"')) {
            try {
              p = JSON.parse(p);
            } catch {
              // 評価対象にはそのまま残す(余分な候補は害にならない)
            }
          }
          if (typeof p === "string" && p) paths.push(p);
        } else if (/^\*{3}[ \t]+(?:Find|Replace|Insert[ \t]+After|Insert[ \t]+Before)(?::|[ \t]|$)/i.test(t)) {
          sloppy = true;
        } else if (t.startsWith("***") && !/^\*\*\*\s*(?:Begin\s+Patch|End\s+Patch|End\s+of\s+File)\b/i.test(t)) {
          suspicious = true; // 認識できない *** 行は書込先を隠している可能性があるので、呼び出し側が fail-closed にする
        } else if (/^MV(?=$|[\s:])/.test(t)) {
          // hashline の移動: native の keyword_tail は `MV` の後ろに行末・':'・空白を許す(`MV:` / `MV: dest` / `MV dest`)。
          const dest = strip(t.replace(/^MV\s*:?/, ""));
          if (dest) paths.push(dest);
        }
      }
      if (nl === -1) break;
      pos = nl + 1;
    }
  }
  // sloppy モードの置換・挿入本文は '+' 行ではなく生テキストなので、全文を内容検査に掛ける(Find 側も含む保守的な扱い)。
  const result: EditPayload = { hasPayload: true, paths, text: sloppy ? raws.join("\n") : plus.join("\n"), suspicious };
  if (inp && typeof inp === "object") payloadCache.set(inp, result);
  return result;
}

/**
 * ast_edit の書込対象(fail-closed)。ast-grep 系の書換えは本来ディレクトリ/glob 単位で、単一ファイルの
 * `path` だけを見る gate は path 無し・ディレクトリ・glob 指定で素通りされる。そのため ast_edit は
 * 「実在する通常ファイルだけ」を対象として列挙でき、それ以外は ok:false(呼び出し側が block)にする。
 *  - 対象候補: path / file_path / file / target / TargetFile と paths[](全要素)。1つも無ければ不可。
 *  - glob / globs / include の指定があれば不可(対象集合を特定できない)。
 *  - 各候補は非空文字列で、ツールの path 正規化と食い違う形(先頭 ~ / @ / file:・前後空白・Unicode 空白/制御文字)
 *    でなく、"." / ".." ・glob 文字(*?[]{})・末尾 "/" ・NUL を含まず、
 *    cwd 基準で解決した先が実在する通常ファイル(stat が isFile)であること。
 *  - 通常ファイルなら解決後パスと realpath の両方を返す(symlink 経由の保護パス迂回を防ぐ)。
 *  - 実スキーマ(移行前ホスト(19.0.1)の src/tools/ast-edit.ts で確認済み): `{ ops: [{pat, out}], paths: string[] }`。
 *    paths の要素は file / directory / glob / internal URL で、単数形のキーは無い(単数形の候補は防御的に評価しているだけ)。
 *    つまり実運用の ast_edit(例 `paths: ["src/**\/*.ts"]`)は glob/ディレクトリ指定が普通で、ここでは常に block になる。
 *    許可したい対象は明示的なファイル path で渡すこと。glob を許すには、ツールと同じ展開結果の全ファイルを列挙して
 *    各 gate に通す必要があり、展開規則の食い違いが迂回になるため意図的に実装していない。
 * この関数は agent/hooks/pi/security-gate.ts と agent/harnesses/pi/extensions/vald-guard.ts に
 * 同一内容で置く(両者は別ディレクトリのため相互 import しない)。変更時は両方を同時に更新すること。
 */
export type AstEditTargets = { ok: true; paths: string[] } | { ok: false; reason: string };

export function resolveAstEditTargets(input: Record<string, any> | undefined, cwd: string): AstEditTargets {
  const inp = input ?? {};
  for (const k of ["glob", "globs", "include"]) {
    const v = inp[k];
    if (v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0)) {
      return { ok: false, reason: `ast_edit with '${k}' cannot identify the files it rewrites` };
    }
  }
  const cands: unknown[] = [];
  for (const k of ["path", "file_path", "file", "target", "TargetFile"]) {
    if (inp[k] !== undefined && inp[k] !== null) cands.push(inp[k]);
  }
  if (Array.isArray(inp.paths)) cands.push(...inp.paths);
  else if (inp.paths !== undefined && inp.paths !== null) {
    return { ok: false, reason: "ast_edit 'paths' is not an array" };
  }
  if (cands.length === 0) return { ok: false, reason: "ast_edit has no target path" };
  const out: string[] = [];
  for (const c of cands) {
    if (typeof c !== "string" || c === "") return { ok: false, reason: "ast_edit target path is empty or not a string" };
    // ツールの path 正規化(upstream pi の normalizePath/resolveToCwd: 先頭 '@' 除去・'~' の homedir 展開・
    // file:// の fileURLToPath・Unicode 空白の ' ' 化・前後 trim)とゲートの解決先が食い違う形は、
    // ゲートがデコイを評価して別の保護ファイルを書かれる迂回になるため、正規化せず block する。
    // 対象: 先頭 '~' / '@' / 'file:'(大文字小文字無視)・前後の空白・ASCII 空白以外の空白類/制御文字
    // (NBSP・ゼロ幅・TAB・改行等。パス内部の通常の ' ' だけは許可)。
    // 先頭 ':'(迷子コロン)と前後の '"'(移行前ホスト(19.0.1)の normalizePathLikeInput が外側の二重引用符を剥がす)も同じ理由で拒否する。
    // `"agent/x.ts"` という名前のデコイを write で作ってからゲートに通し、ツールには本物の agent/x.ts を書かせる迂回を防ぐ。
    if (c.startsWith("~") || c.startsWith("@") || c.startsWith(":") || c.startsWith('"') || c.endsWith('"') || /^file:/i.test(c) || c !== c.trim() || hasNonAsciiSpaceOrControl(c)) {
      return {
        ok: false,
        reason: `ast_edit target '${c}' uses a form (~ / @ / file: / surrounding or Unicode whitespace / control char) where the tool's path normalization and the gate's resolution can differ`,
      };
    }
    const t = c;
    if (t === "." || t === ".." || t.includes("\0") || /[*?\[\]{}]/.test(t) || /[\\/]$/.test(t)) {
      return { ok: false, reason: `ast_edit target '${t}' is not a single regular file (directory/glob/empty)` };
    }
    const abs = path.resolve(cwd, t);
    try {
      if (!fs.statSync(abs).isFile()) {
        return { ok: false, reason: `ast_edit target '${t}' is not a regular file` };
      }
      const real = fs.realpathSync(abs);
      if (!out.includes(abs)) out.push(abs);
      if (!out.includes(real)) out.push(real);
    } catch {
      return { ok: false, reason: `ast_edit target '${t}' does not exist or is unreadable` };
    }
  }
  return { ok: true, paths: out };
}

export interface ValdLawCheckResult {
  allowed: boolean;
  lawNumber?: number;
  violation?: string;
  suggestion?: string;
  /** Non-blocking notice (the caller notifies but does not abort the tool call). */
  advisory?: string;
}

const WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "ast_edit"]);

const GENERATED_GO_SUFFIXES = [".pb.go", "_vtproto.pb.go", "_grpc.pb.go", ".pb.gw.go"] as const;
const GENERATED_GO_HEADER_RE = /^\/\/ Code generated .* DO NOT EDIT\.(?:\s*$)/;
const HEADER_SNIFF_BYTES = 512;

const LAW4_FATAL_RE = /(?:^|[^a-zA-Z0-9_.])log\.Fatal(?:f|ln)?\s*\(/;
const ERRORS_NEW_RE = /(?:^|[^a-zA-Z0-9_.])errors\.New\s*\(/;
export const LAW2_FORBIDDEN_PREFIX_ENTRIES: ReadonlyArray<readonly [string, RegExp]> = [
  "go build",
  "cargo build",
  "kubectl apply",
  "helm install",
  "helm upgrade",
].map((prefix) => {
  // command position (after separator/quote/brace/space), optional path prefix, word boundary; [ \t]+ (not \s+) keeps `go\nbuild` unmatched
  const words = prefix.replace(" ", "[ \\t]+");
  return [prefix, new RegExp(`(^|[;&|(\`"'{!\\s])(?:[^\\s;|&(\`"']*/)?${words}\\b`)] as const;
});

function maskSegmentPreservingNewlines(src: string, start: number, end: number): string {
  if (end <= start) return "";
  let out = "";
  let pos = start;
  while (pos < end) {
    const nl = src.indexOf("\n", pos);
    if (nl === -1 || nl >= end) {
      out += " ".repeat(end - pos);
      break;
    }
    out += " ".repeat(nl - pos) + "\n";
    pos = nl + 1;
  }
  return out;
}

/**
 * Single-pass O(n) zero-backtracking Go lexer mask that replaces comments (`//`, `/* *\/`),
 * interpreted strings (`"..."`), raw strings (`` `...` ``), and runes (`'...'`) with spaces
 * while preserving `\n` so line boundaries and surrounding tokens stay intact.
 */
export function maskGoSource(src: string): string {
  const n = src.length;
  let out = "";
  let cleanStart = 0;
  let i = 0;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 47 /* / */ && i + 1 < n) {
      const next = src.charCodeAt(i + 1);
      if (next === 47 /* // */) {
        if (i > cleanStart) out += src.slice(cleanStart, i);
        const nl = src.indexOf("\n", i + 2);
        const end = nl === -1 ? n : nl;
        out += " ".repeat(end - i);
        i = end;
        cleanStart = i;
        continue;
      }
      if (next === 42 /* /* */) {
        if (i > cleanStart) out += src.slice(cleanStart, i);
        const start = i;
        i += 2;
        while (i < n) {
          if (src.charCodeAt(i) === 42 /* * */ && i + 1 < n && src.charCodeAt(i + 1) === 47 /* / */) {
            i += 2;
            break;
          }
          i++;
        }
        out += maskSegmentPreservingNewlines(src, start, i);
        cleanStart = i;
        continue;
      }
    } else if (c === 34 /* " */ || c === 39 /* ' */) {
      if (i > cleanStart) out += src.slice(cleanStart, i);
      const quote = c;
      const start = i;
      i++;
      while (i < n) {
        const ch = src.charCodeAt(i);
        if (ch === 92 /* \ */) {
          if (i + 1 < n && src.charCodeAt(i + 1) === 10 /* \n */) {
            i++;
            break;
          }
          i += 2;
          continue;
        }
        if (ch === 10 /* \n */) {
          break;
        }
        i++;
        if (ch === quote) break;
      }
      out += " ".repeat(i - start);
      cleanStart = i;
      continue;
    } else if (c === 96 /* ` */) {
      if (i > cleanStart) out += src.slice(cleanStart, i);
      const start = i;
      const close = src.indexOf("`", i + 1);
      i = close === -1 ? n : close + 1;
      out += maskSegmentPreservingNewlines(src, start, i);
      cleanStart = i;
      continue;
    }
    i++;
  }
  if (cleanStart === 0) return src;
  if (cleanStart < n) out += src.slice(cleanStart);
  return out;
}

function isIdentCharCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isHspace(c: number): boolean {
  return c === 32 || c === 9;
}

function isAnySpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

/**
 * Detect bare `panic(` calls on masked Go source, excluding method calls (`obj.panic(`)
 * and function/method declarations (`func panic(`, `func (s *S) panic(`).
 */
function hasUnmaskedPanic(masked: string): boolean {
  const re = /\bpanic\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) !== null) {
    let j = m.index - 1;
    while (j >= 0 && isAnySpace(masked.charCodeAt(j))) j--;
    if (j >= 0 && masked.charCodeAt(j) === 46 /* . */) {
      continue;
    }
    // Check `func panic(` or `func (r T) panic(` on the same line.
    let k = m.index - 1;
    while (k >= 0 && isHspace(masked.charCodeAt(k))) k--;
    if (k >= 0 && masked.charCodeAt(k) === 41 /* ) */) {
      let depth = 1;
      k--;
      while (k >= 0 && depth > 0) {
        const ch = masked.charCodeAt(k);
        if (ch === 41) depth++;
        else if (ch === 40) depth--;
        else if (ch === 10) break;
        k--;
      }
      if (depth === 0) {
        while (k >= 0 && isHspace(masked.charCodeAt(k))) k--;
      } else {
        k = -1;
      }
    }
    if (k >= 3) {
      let wordEnd = k;
      while (k >= 0 && isIdentCharCode(masked.charCodeAt(k))) k--;
      const word = masked.slice(k + 1, wordEnd + 1);
      if (word === "func") {
        continue;
      }
    }
    return true;
  }
  return false;
}

function isTypeAssertionRhs(rhs: string): boolean {
  if (!rhs.endsWith(")")) return false;
  let depth = 0;
  for (let i = rhs.length - 1; i >= 0; i--) {
    const ch = rhs.charCodeAt(i);
    if (ch === 41 /* ) */) depth++;
    else if (ch === 40 /* ( */) {
      depth--;
      if (depth === 0) {
        let j = i - 1;
        while (j >= 0 && isHspace(rhs.charCodeAt(j))) j--;
        return j >= 0 && rhs.charCodeAt(j) === 46 /* . */;
      }
    }
  }
  return false;
}

function hasTopLevelErrIdent(rhs: string): boolean {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let start = 0;
  for (let i = 0; i <= rhs.length; i++) {
    const atEnd = i === rhs.length;
    const ch = atEnd ? 44 : rhs.charCodeAt(i);
    if (!atEnd) {
      if (ch === 40) { paren++; continue; }
      if (ch === 41) { if (paren > 0) paren--; continue; }
      if (ch === 91) { bracket++; continue; }
      if (ch === 93) { if (bracket > 0) bracket--; continue; }
      if (ch === 123) { brace++; continue; }
      if (ch === 125) { if (brace > 0) brace--; continue; }
    }
    if ((atEnd || ch === 44 /* , */) && paren === 0 && bracket === 0 && brace === 0) {
      const part = rhs.slice(start, i).trim();
      if (/^(?:[a-zA-Z0-9_.]+\.)?err$/.test(part)) return true;
      start = i + 1;
    }
  }
  return false;
}

/**
 * Detect `_ = err` and multi-value discards (`_, _ = f()`, `_, _ = v, err`) on masked Go source
 * while avoiding false positives on `(v, ok)` type assertions (`v, _ := x.(T)`), map lookups (`m[k]`),
 * channel receives (`<-ch`), and `for _, _ = range ...`.
 */
function hasErrorDiscard(masked: string): boolean {
  if (/(?:^|[^a-zA-Z0-9_])_\s*=\s*(?:[a-zA-Z0-9_.]+\.)?err\b/.test(masked)) {
    return true;
  }
  const multiRe = /(?:^|[;{\n])(?:[ \t]*(?:if|for)\b[ \t]*)?(?:_\s*,\s*)+_[ \t]*=(?!=)([^;\n{]*)/g;
  let m: RegExpExecArray | null;
  while ((m = multiRe.exec(masked)) !== null) {
    const rhs = m[1].trim();
    if (!rhs || /^range\b/.test(rhs) || rhs.startsWith("<-") || rhs.endsWith("]")) {
      continue;
    }
    if (rhs.endsWith(")")) {
      if (isTypeAssertionRhs(rhs)) continue;
      return true;
    }
    if (hasTopLevelErrIdent(rhs)) {
      return true;
    }
  }
  return false;
}

function hasGeneratedGoHeader(snippet: string): boolean {
  let pos = snippet.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = snippet.length;
  while (pos < n) {
    const nl = snippet.indexOf("\n", pos);
    let end = nl === -1 ? n : nl;
    if (end > pos && snippet.charCodeAt(end - 1) === 13 /* \r */) end--;
    const line = snippet.slice(pos, end);
    if (/^\s*package\b/.test(line)) {
      return false;
    }
    if (GENERATED_GO_HEADER_RE.test(line)) {
      return true;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return false;
}

function sniffGeneratedGoFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const flags =
      (fs.constants.O_RDONLY ?? 0) |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0) |
      ((fs.constants as Record<string, number>).O_CLOEXEC ?? 0);
    fd = fs.openSync(filePath, flags);
    if (!fs.fstatSync(fd).isFile()) return false;
    const buf = Buffer.allocUnsafe(HEADER_SNIFF_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, HEADER_SNIFF_BYTES, 0);
    if (bytesRead <= 0) return false;
    return hasGeneratedGoHeader(buf.subarray(0, bytesRead).toString("utf8"));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

interface BashWord {
  value: string;
  hasQuotedBeforeEq: boolean;
  wasQuotedOrEscaped: boolean;
}

interface ParsedBashCommand {
  words: BashWord[];
  stdinScripts: string[];
}

function isHexCharCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function decodeAnsiCEscape(src: string, idx: number): { ch: string; nextIdx: number } {
  const n = src.length;
  const esc = src[idx];
  if (esc === "x" || esc === "u" || esc === "U") {
    const maxDigits = esc === "x" ? 2 : esc === "u" ? 4 : 8;
    let end = idx + 1;
    while (end < n && end - (idx + 1) < maxDigits && isHexCharCode(src.charCodeAt(end))) {
      end++;
    }
    if (end > idx + 1) {
      const cp = parseInt(src.slice(idx + 1, end), 16);
      if (cp >= 0 && cp <= 0x10ffff) {
        return { ch: String.fromCodePoint(cp), nextIdx: end };
      }
      return { ch: "", nextIdx: end };
    }
  }
  const c = src.charCodeAt(idx);
  if (c >= 48 && c <= 55) {
    let end = idx + 1;
    while (end < n && end - idx < 3) {
      const d = src.charCodeAt(end);
      if (d < 48 || d > 55) break;
      end++;
    }
    const cp = parseInt(src.slice(idx, end), 8) & 0xff;
    return { ch: String.fromCharCode(cp), nextIdx: end };
  }
  switch (esc) {
    case "a":
      return { ch: "\x07", nextIdx: idx + 1 };
    case "b":
      return { ch: "\b", nextIdx: idx + 1 };
    case "e":
    case "E":
      return { ch: "\x1b", nextIdx: idx + 1 };
    case "f":
      return { ch: "\f", nextIdx: idx + 1 };
    case "n":
      return { ch: "\n", nextIdx: idx + 1 };
    case "r":
      return { ch: "\r", nextIdx: idx + 1 };
    case "t":
      return { ch: "\t", nextIdx: idx + 1 };
    case "v":
      return { ch: "\v", nextIdx: idx + 1 };
    case "\\":
    case "'":
    case '"':
    case "?":
      return { ch: esc, nextIdx: idx + 1 };
    default:
      return { ch: esc, nextIdx: idx + 1 };
  }
}

const MAX_SHELL_DEPTH = 6;
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);
const CMD_POS_KEYWORDS = new Set(["!", "if", "then", "elif", "else", "while", "until", "do", "coproc"]);

const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-P", "-S", "--split-string"]);
const EXEC_VALUE_FLAGS = new Set(["-a"]);
const TIME_VALUE_FLAGS = new Set(["-f", "--format", "-o", "--output"]);
const NICE_VALUE_FLAGS = new Set(["-n", "--adjustment"]);
const TIMEOUT_VALUE_FLAGS = new Set(["-k", "--kill-after", "-s", "--signal"]);
const SUDO_VALUE_FLAGS = new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-U", "--other-user"]);
const XARGS_VALUE_FLAGS = new Set(["-a", "--arg-file", "-d", "--delimiter", "-E", "-I", "-L", "--max-lines", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars", "--process-slot-var"]);

const KUBECTL_VALUE_FLAGS = new Set([
  "-n", "--namespace", "--context", "--cluster", "--user", "--kubeconfig",
  "-s", "--server", "--token", "--as", "--as-group", "--as-uid", "--cache-dir",
  "--certificate-authority", "--client-certificate", "--client-key",
  "--tls-server-name", "--request-timeout", "-v", "--v", "--vmodule",
  "--log-dir", "--log-file", "--log-file-max-size", "--log-backtrace-at",
]);
const HELM_VALUE_FLAGS = new Set([
  "-n", "--namespace", "--kube-context", "--kubeconfig", "--kube-apiserver",
  "--kube-as-user", "--kube-as-group", "--kube-ca-file", "--kube-token",
  "--kube-tls-server-name", "--registry-config", "--repository-cache",
  "--repository-config", "--burst-limit", "--qps",
]);
const CARGO_VALUE_FLAGS = new Set(["--manifest-path", "--color", "--config", "-Z", "-C", "--target-dir"]);

function scanParenGroup(src: string, startAfterOpen: number): number {
  const n = src.length;
  let i = startAfterOpen;
  let depth = 1;
  let atWordStart = true;
  while (i < n && depth > 0) {
    const c = src.charCodeAt(i);
    if (c === 92 /* \ */) {
      i = i + 1 < n ? i + 2 : n;
      atWordStart = false;
      continue;
    }
    if (c === 39 /* ' */) {
      const close = src.indexOf("'", i + 1);
      i = close === -1 ? n : close + 1;
      atWordStart = false;
      continue;
    }
    if (c === 34 /* " */) {
      i++;
      while (i < n) {
        const ch = src.charCodeAt(i);
        if (ch === 92) {
          i = i + 1 < n ? i + 2 : n;
          continue;
        }
        if (ch === 34) {
          i++;
          break;
        }
        if (ch === 36 /* $ */ && i + 1 < n && src.charCodeAt(i + 1) === 40 /* ( */) {
          i = scanParenGroup(src, i + 2);
          continue;
        }
        i++;
      }
      atWordStart = false;
      continue;
    }
    if (atWordStart && c === 35 /* # */) {
      const nl = src.indexOf("\n", i + 1);
      i = nl === -1 ? n : nl;
      atWordStart = true;
      continue;
    }
    if (c === 40 /* ( */) {
      depth++;
      i++;
      atWordStart = true;
      continue;
    }
    if (c === 41 /* ) */) {
      depth--;
      i++;
      atWordStart = false;
      continue;
    }
    atWordStart = c === 32 || c === 9 || c === 10 || c === 13 || c === 59 || c === 38 || c === 124;
    i++;
  }
  return i;
}

function scanBacktick(src: string, startAfterTick: number, inDoubleQuote: boolean): { end: number; content: string } {
  const n = src.length;
  let i = startAfterTick;
  let out = "";
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 96 /* ` */) {
      return { end: i + 1, content: out };
    }
    if (c === 92 /* \ */ && i + 1 < n) {
      const next = src.charCodeAt(i + 1);
      if (next === 10 /* \n */) {
        i += 2;
        continue;
      }
      if (next === 36 || next === 96 || next === 92 || (inDoubleQuote && next === 34)) {
        out += src[i + 1];
        i += 2;
        continue;
      }
    }
    out += src[i];
    i++;
  }
  return { end: n, content: out };
}

function scanBraceExpansion(src: string, startAfterBrace: number, subCommands: string[]): number {
  const n = src.length;
  let i = startAfterBrace;
  let depth = 1;
  while (i < n && depth > 0) {
    const c = src.charCodeAt(i);
    if (c === 92 /* \ */) {
      i = i + 1 < n ? i + 2 : n;
      continue;
    }
    if (c === 39 /* ' */) {
      const close = src.indexOf("'", i + 1);
      i = close === -1 ? n : close + 1;
      continue;
    }
    if (c === 34 /* " */) {
      i++;
      while (i < n) {
        const ch = src.charCodeAt(i);
        if (ch === 92) { i = i + 1 < n ? i + 2 : n; continue; }
        if (ch === 34) { i++; break; }
        if (ch === 36 && i + 1 < n && src.charCodeAt(i + 1) === 40) {
          const end = scanParenGroup(src, i + 2);
          subCommands.push(src.slice(i + 2, end > i + 2 && src.charCodeAt(end - 1) === 41 ? end - 1 : end));
          i = end;
          continue;
        }
        if (ch === 96) {
          const bt = scanBacktick(src, i + 1, true);
          subCommands.push(bt.content);
          i = bt.end;
          continue;
        }
        i++;
      }
      continue;
    }
    if (c === 36 && i + 1 < n && src.charCodeAt(i + 1) === 40) {
      const end = scanParenGroup(src, i + 2);
      subCommands.push(src.slice(i + 2, end > i + 2 && src.charCodeAt(end - 1) === 41 ? end - 1 : end));
      i = end;
      continue;
    }
    if (c === 96) {
      const bt = scanBacktick(src, i + 1, false);
      subCommands.push(bt.content);
      i = bt.end;
      continue;
    }
    if (c === 123 /* { */) depth++;
    else if (c === 125 /* } */) depth--;
    i++;
  }
  return i;
}

function tokenizeBash(src: string): { commands: ParsedBashCommand[]; subCommands: string[] } {
  const commands: ParsedBashCommand[] = [];
  const subCommands: string[] = [];
  const n = src.length;
  let currentCmd: ParsedBashCommand = { words: [], stdinScripts: [] };
  let pendingHeredocs: Array<{ delim: string; stripTabs: boolean; targetCmd: ParsedBashCommand }> = [];
  let i = 0;

  const flushCommand = () => {
    if (currentCmd.words.length > 0) {
      commands.push(currentCmd);
    }
    currentCmd = { words: [], stdinScripts: [] };
  };

  const skipHspace = () => {
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 32 || c === 9) {
        i++;
        continue;
      }
      if (c === 92 /* \ */ && i + 1 < n) {
        if (src.charCodeAt(i + 1) === 10 /* \n */) {
          i += 2;
          continue;
        }
        if (src.charCodeAt(i + 1) === 13 && i + 2 < n && src.charCodeAt(i + 2) === 10) {
          i += 3;
          continue;
        }
      }
      break;
    }
  };

  const consumeHeredocs = () => {
    for (const hd of pendingHeredocs) {
      const bodyLines: string[] = [];
      while (i < n) {
        const nl = src.indexOf("\n", i);
        let end = nl === -1 ? n : nl;
        if (end > i && src.charCodeAt(end - 1) === 13) end--;
        let line = src.slice(i, end);
        if (hd.stripTabs) {
          let t = 0;
          while (t < line.length && line.charCodeAt(t) === 9) t++;
          if (t > 0) line = line.slice(t);
        }
        i = nl === -1 ? n : nl + 1;
        if (line === hd.delim) break;
        bodyLines.push(line);
      }
      if (bodyLines.length > 0) {
        hd.targetCmd.stdinScripts.push(bodyLines.join("\n"));
      }
    }
    pendingHeredocs = [];
  };

  const readWord = (): BashWord | null => {
    let value = "";
    let sawUnquotedEq = false;
    let hasQuotedBeforeEq = false;
    let wasQuotedOrEscaped = false;
    let sawAnything = false;

    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 59 || c === 38 || c === 124 || c === 40 || c === 41 || c === 60 || c === 62) {
        break;
      }
      if (c === 92 /* \ */) {
        if (i + 1 < n) {
          const next = src.charCodeAt(i + 1);
          if (next === 10) {
            i += 2;
            sawAnything = true;
            continue;
          }
          if (next === 13 && i + 2 < n && src.charCodeAt(i + 2) === 10) {
            i += 3;
            sawAnything = true;
            continue;
          }
          if (!sawUnquotedEq) hasQuotedBeforeEq = true;
          value += src[i + 1];
          wasQuotedOrEscaped = true;
          sawAnything = true;
          i += 2;
          continue;
        }
        i++;
        sawAnything = true;
        break;
      }
      if (c === 39 /* ' */) {
        if (!sawUnquotedEq) hasQuotedBeforeEq = true;
        wasQuotedOrEscaped = true;
        sawAnything = true;
        i++;
        const close = src.indexOf("'", i);
        const seg = close === -1 ? src.slice(i) : src.slice(i, close);
        value += seg;
        i = close === -1 ? n : close + 1;
        continue;
      }
      if (c === 34 /* " */) {
        if (!sawUnquotedEq) hasQuotedBeforeEq = true;
        wasQuotedOrEscaped = true;
        sawAnything = true;
        i++;
        while (i < n) {
          const ch = src.charCodeAt(i);
          if (ch === 34) {
            i++;
            break;
          }
          if (ch === 92 /* \ */ && i + 1 < n) {
            const next = src.charCodeAt(i + 1);
            if (next === 10) { i += 2; continue; }
            if (next === 13 && i + 2 < n && src.charCodeAt(i + 2) === 10) { i += 3; continue; }
            if (next === 34 || next === 92 || next === 36 || next === 96) {
              value += src[i + 1];
              i += 2;
              continue;
            }
          }
          if (ch === 36 /* $ */ && i + 1 < n && src.charCodeAt(i + 1) === 40 /* ( */) {
            const end = scanParenGroup(src, i + 2);
            const inner = src.slice(i + 2, end > i + 2 && src.charCodeAt(end - 1) === 41 ? end - 1 : end);
            subCommands.push(inner);
            value += src.slice(i, end);
            i = end;
            continue;
          }
          if (ch === 36 && i + 1 < n && src.charCodeAt(i + 1) === 123 /* { */) {
            const end = scanBraceExpansion(src, i + 2, subCommands);
            value += src.slice(i, end);
            i = end;
            continue;
          }
          if (ch === 96 /* ` */) {
            const bt = scanBacktick(src, i + 1, true);
            subCommands.push(bt.content);
            value += src.slice(i, bt.end);
            i = bt.end;
            continue;
          }
          value += src[i];
          i++;
        }
        continue;
      }
      if (c === 36 /* $ */ && i + 1 < n) {
        const next = src.charCodeAt(i + 1);
        if (next === 39 /* $'...' */) {
          if (!sawUnquotedEq) hasQuotedBeforeEq = true;
          wasQuotedOrEscaped = true;
          sawAnything = true;
          i += 2;
          while (i < n) {
            const ch = src.charCodeAt(i);
            if (ch === 39) { i++; break; }
            if (ch === 92 && i + 1 < n) {
              const decoded = decodeAnsiCEscape(src, i + 1);
              value += decoded.ch;
              i = decoded.nextIdx;
              continue;
            }
            value += src[i];
            i++;
          }
          continue;
        }
        if (next === 40 /* $(...) */) {
          sawAnything = true;
          const end = scanParenGroup(src, i + 2);
          const inner = src.slice(i + 2, end > i + 2 && src.charCodeAt(end - 1) === 41 ? end - 1 : end);
          subCommands.push(inner);
          value += src.slice(i, end);
          i = end;
          continue;
        }
        if (next === 123 /* ${...} */) {
          sawAnything = true;
          const end = scanBraceExpansion(src, i + 2, subCommands);
          value += src.slice(i, end);
          i = end;
          continue;
        }
      }
      if (c === 96 /* ` */) {
        sawAnything = true;
        const bt = scanBacktick(src, i + 1, false);
        subCommands.push(bt.content);
        value += src.slice(i, bt.end);
        i = bt.end;
        continue;
      }
      if (c === 61 /* = */ && !sawUnquotedEq) {
        sawUnquotedEq = true;
      }
      sawAnything = true;
      value += src[i];
      i++;
    }
    return sawAnything ? { value, hasQuotedBeforeEq, wasQuotedOrEscaped } : null;
  };

  while (i < n) {
    skipHspace();
    if (i >= n) break;
    const c = src.charCodeAt(i);

    if (c === 35 /* # */) {
      const nl = src.indexOf("\n", i + 1);
      i = nl === -1 ? n : nl;
      continue;
    }
    if (c === 10 /* \n */ || c === 13 /* \r */) {
      flushCommand();
      if (c === 13 && i + 1 < n && src.charCodeAt(i + 1) === 10) i += 2;
      else i++;
      if (pendingHeredocs.length > 0) consumeHeredocs();
      continue;
    }
    if (c === 59 /* ; */ || c === 40 /* ( */ || c === 41 /* ) */) {
      flushCommand();
      i++;
      continue;
    }
    if (c === 38 /* & */ || c === 124 /* | */) {
      if ((c === 38 && i + 1 < n && src.charCodeAt(i + 1) === 62 /* &> */)) {
        i += 2;
        if (i < n && src.charCodeAt(i) === 62) i++;
        skipHspace();
        readWord();
        continue;
      }
      flushCommand();
      if (i + 1 < n && src.charCodeAt(i + 1) === c) i += 2;
      else i++;
      continue;
    }
    if (c === 60 /* < */ || c === 62 /* > */) {
      if (i + 1 < n && src.charCodeAt(i + 1) === 40 /* <( or >( */) {
        const end = scanParenGroup(src, i + 2);
        const inner = src.slice(i + 2, end > i + 2 && src.charCodeAt(end - 1) === 41 ? end - 1 : end);
        subCommands.push(inner);
        i = end;
        continue;
      }
      if (c === 60 && i + 1 < n && src.charCodeAt(i + 1) === 60 /* << */) {
        if (i + 2 < n && src.charCodeAt(i + 2) === 60 /* <<< */) {
          i += 3;
          skipHspace();
          const hereWord = readWord();
          if (hereWord && hereWord.value) {
            currentCmd.stdinScripts.push(hereWord.value);
          }
          continue;
        }
        let stripTabs = false;
        i += 2;
        if (i < n && src.charCodeAt(i) === 45 /* - */) {
          stripTabs = true;
          i++;
        }
        skipHspace();
        const delimWord = readWord();
        if (delimWord) {
          pendingHeredocs.push({ delim: delimWord.value, stripTabs, targetCmd: currentCmd });
        }
        continue;
      }
      i++;
      if (i < n && (src.charCodeAt(i) === c || src.charCodeAt(i) === 38 || src.charCodeAt(i) === 62)) {
        i++;
      }
      skipHspace();
      readWord();
      continue;
    }

    // Check for FD-prefixed redirection like `2>/dev/null` or `2>&1`
    let fdLookahead = i;
    while (fdLookahead < n && src.charCodeAt(fdLookahead) >= 48 && src.charCodeAt(fdLookahead) <= 57) {
      fdLookahead++;
    }
    if (fdLookahead > i && fdLookahead < n && (src.charCodeAt(fdLookahead) === 60 || src.charCodeAt(fdLookahead) === 62)) {
      i = fdLookahead;
      continue;
    }

    const w = readWord();
    if (!w) {
      i++;
      continue;
    }

    if (currentCmd.words.length === 0) {
      if (!w.wasQuotedOrEscaped && (w.value === "{" || w.value === "}" || CMD_POS_KEYWORDS.has(w.value))) {
        continue;
      }
      if (!w.hasQuotedBeforeEq && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.value)) {
        continue;
      }
    }
    currentCmd.words.push(w);
  }
  flushCommand();
  return { commands, subCommands };
}

function findFirstSubcommand(args: string[], valueFlags: ReadonlySet<string>, allowToolchainPlus = false): string | undefined {
  let i = 0;
  let endOfFlags = false;
  while (i < args.length) {
    const a = args[i];
    if (!endOfFlags) {
      if (a === "--") {
        endOfFlags = true;
        i++;
        continue;
      }
      if (allowToolchainPlus && a.startsWith("+") && a.length > 1) {
        i++;
        continue;
      }
      if (a.startsWith("-") && a.length > 1) {
        if (a.includes("=")) {
          i++;
          continue;
        }
        if (valueFlags.has(a)) {
          i += 2;
          continue;
        }
        // Handle attached short value flag like `-nprod` for `-n`
        if (a.length > 2 && valueFlags.has(a.slice(0, 2))) {
          i++;
          continue;
        }
        i++;
        continue;
      }
    }
    return a;
  }
  return undefined;
}

function unwrapAndCheckCommand(
  words: BashWord[],
  depth: number,
  stdinScripts: readonly string[] = [],
): string | null {
  if (depth > MAX_SHELL_DEPTH) return "shell nesting depth exceeded";
  if (words.length === 0) return null;
  let idx = 0;
  while (idx < words.length) {
    const rawCmd = words[idx].value;
    const base = path.posix.basename(rawCmd);
    const args = words.slice(idx + 1).map((w) => w.value);

    if (base === "env") {
      let i = 0;
      let endOfFlags = false;
      while (i < args.length) {
        const a = args[i];
        if (!endOfFlags && a === "--") { endOfFlags = true; i++; continue; }
        if (!endOfFlags && a.startsWith("-") && a.length > 1) {
          if (a.startsWith("--split-string=")) {
            const hit = findForbiddenLaw2Command(a.slice("--split-string=".length), depth + 1);
            if (hit) return hit;
            i++;
            continue;
          }
          if (a.startsWith("-S") && a.length > 2) {
            const hit = findForbiddenLaw2Command(a.slice(2), depth + 1);
            if (hit) return hit;
            i++;
            continue;
          }
          if (a === "-S" || a === "--split-string" || (a.startsWith("-") && !a.startsWith("--") && a.endsWith("S"))) {
            if (i + 1 < args.length) {
              const hit = findForbiddenLaw2Command(args[i + 1], depth + 1);
              if (hit) return hit;
            }
            i += 2;
            continue;
          }
          if (!a.includes("=") && ENV_VALUE_FLAGS.has(a)) { i += 2; continue; }
          i++;
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) { i++; continue; }
        break;
      }
      idx = idx + 1 + i;
      continue;
    }

    if (base === "command") {
      let i = 0;
      let queryOnly = false;
      while (i < args.length) {
        const a = args[i];
        if (a === "--") { i++; break; }
        if (a.startsWith("-") && a.length > 1) {
          if (a.includes("v") || a.includes("V")) queryOnly = true;
          i++;
          continue;
        }
        break;
      }
      if (queryOnly) return null;
      idx = idx + 1 + i;
      continue;
    }

    if (base === "exec" || base === "time" || base === "nohup" || base === "nice" || base === "sudo" || base === "xargs") {
      const valueFlags =
        base === "exec" ? EXEC_VALUE_FLAGS :
        base === "time" ? TIME_VALUE_FLAGS :
        base === "nice" ? NICE_VALUE_FLAGS :
        base === "sudo" ? SUDO_VALUE_FLAGS :
        base === "xargs" ? XARGS_VALUE_FLAGS :
        new Set<string>();
      let i = 0;
      let endOfFlags = false;
      while (i < args.length) {
        const a = args[i];
        if (!endOfFlags && a === "--") { endOfFlags = true; i++; continue; }
        if (!endOfFlags && a.startsWith("-") && a.length > 1) {
          if (base === "nice" && /^-\d+$/.test(a)) { i++; continue; }
          if (!a.includes("=") && (valueFlags.has(a) || (a.startsWith("-") && !a.startsWith("--") && a.length > 2 && valueFlags.has("-" + a[a.length - 1])))) { i += 2; continue; }
          i++;
          continue;
        }
        if (base === "sudo" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) { i++; continue; }
        break;
      }
      idx = idx + 1 + i;
      continue;
    }

    if (base === "timeout") {
      let i = 0;
      let endOfFlags = false;
      while (i < args.length) {
        const a = args[i];
        if (!endOfFlags && a === "--") { endOfFlags = true; i++; continue; }
        if (!endOfFlags && a.startsWith("-") && a.length > 1) {
          if (!a.includes("=") && TIMEOUT_VALUE_FLAGS.has(a)) { i += 2; continue; }
          i++;
          continue;
        }
        break;
      }
      // First positional arg of `timeout` is DURATION; wrapped command starts at i + 1.
      idx = idx + 1 + i + 1;
      continue;
    }

    if (base === "eval") {
      const evalArgs = args[0] === "--" ? args.slice(1) : args;
      if (evalArgs.length > 0) {
        const hit = findForbiddenLaw2Command(evalArgs.join(" "), depth + 1);
        if (hit) return hit;
      }
      for (const script of stdinScripts) {
        const hit = findForbiddenLaw2Command(script, depth + 1);
        if (hit) return hit;
      }
      return null;
    }

    if (SHELL_INTERPRETERS.has(base)) {
      let i = 0;
      let hasDashC = false;
      while (i < args.length) {
        const a = args[i];
        if (a === "--") { i++; break; }
        if (a === "-o" || a === "+o") { i += 2; continue; }
        if (a === "--command") { hasDashC = true; i++; break; }
        if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
          if (a.includes("c")) hasDashC = true;
          if (a.endsWith("o")) { i += 2; continue; }
          i++;
          continue;
        }
        if (a.startsWith("--")) { i++; continue; }
        break;
      }
      if (hasDashC && i < args.length) {
        const hit = findForbiddenLaw2Command(args[i], depth + 1);
        if (hit) return hit;
      }
      for (const script of stdinScripts) {
        const hit = findForbiddenLaw2Command(script, depth + 1);
        if (hit) return hit;
      }
      return null;
    }

    if (base === "go") {
      const sub = findFirstSubcommand(args, new Set(["-C"]));
      return sub === "build" ? "go build" : null;
    }
    if (base === "cargo") {
      const sub = findFirstSubcommand(args, CARGO_VALUE_FLAGS, true);
      return sub === "build" ? "cargo build" : null;
    }
    if (base === "kubectl") {
      const sub = findFirstSubcommand(args, KUBECTL_VALUE_FLAGS);
      return sub === "apply" ? "kubectl apply" : null;
    }
    if (base === "helm") {
      const sub = findFirstSubcommand(args, HELM_VALUE_FLAGS);
      if (sub === "install") return "helm install";
      if (sub === "upgrade") return "helm upgrade";
      return null;
    }
    return null;
  }
  return null;
}

function findForbiddenLaw2Command(command: string, depth = 0): string | null {
  if (depth > MAX_SHELL_DEPTH) return "shell nesting depth exceeded";
  if (!command) return null;
  const { commands, subCommands } = tokenizeBash(command);
  for (const cmd of commands) {
    const hit = unwrapAndCheckCommand(cmd.words, depth, cmd.stdinScripts);
    if (hit) return hit;
  }
  for (const sub of subCommands) {
    const hit = findForbiddenLaw2Command(sub, depth + 1);
    if (hit) return hit;
  }
  return null;
}

/**
 * Replacement text of the Pi `edit` tool's `edits[]` array (and `ast_edit`'s `ops[].out`). Each element may carry the new text
 * under `newText` / `replacement` / `new_string`. The removed text (`oldText`/`old_string`) is
 * deliberately NOT included. Malformed input (non-array, non-object, non-string) is ignored.
 */
export function collectEditTexts(input: Record<string, any>): string[] {
  const out: string[] = [];
  // replace モードの実スキーマは {path, old_string, new_string}(トップレベル)。
  if (typeof input?.new_string === "string") out.push(input.new_string);
  const edits = input?.edits;
  if (Array.isArray(edits)) {
    for (const e of edits) {
      if (!e || typeof e !== "object") continue;
      for (const k of ["newText", "replacement", "new_string"]) {
        if (typeof e[k] === "string") out.push(e[k]);
      }
      // patch モードの実スキーマは edits[]: {op, rename, diff}。create の diff は全文、update の diff は追加行(+)だけが書かれる内容。
      if (typeof e.diff === "string") {
        out.push(e.op === "create" ? e.diff : extractDiffAddedLines(e.diff));
      }
    }
  }
  // ast_edit: ops[].out が置換後テキスト(ops[].pat は置換前パターンなので対象外)。
  const ops = input?.ops;
  if (Array.isArray(ops)) {
    for (const o of ops) {
      if (o && typeof o === "object" && typeof o.out === "string") out.push(o.out);
    }
  }
  return out;
}

function isValdRepo(cwd: string): boolean {
  const norm = cwd.replace(/\\/g, "/").toLowerCase();
  return norm.includes("vdaas/vald") || /(^|\/)vald(\/|$)/.test(norm);
}

function resolveValdCandidatePaths(rawPath: string, cwd: string): string[] {
  if (!rawPath) return [];
  const abs = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
  const out = rawPath === abs ? [rawPath] : [rawPath, abs];
  try {
    const real = fs.realpathSync(abs);
    if (!out.includes(real)) out.push(real);
    return out;
  } catch {
    // Handle dangling symlinks (lstat + readlink) or non-existent targets under symlinked dirs.
  }
  try {
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) {
      const linkTarget = path.resolve(path.dirname(abs), fs.readlinkSync(abs));
      if (!out.includes(linkTarget)) out.push(linkTarget);
    }
  } catch {
    // Target does not exist yet.
  }
  // Walk up across missing ancestors to the first existing one, resolve its symlinks,
  // then re-append the missing trailing segments (symdir/newdir/x.pb.go).
  const trailing: string[] = [];
  let ancestor = abs;
  for (;;) {
    const parent = path.dirname(ancestor);
    trailing.unshift(path.basename(ancestor));
    if (parent === ancestor) break;
    ancestor = parent;
    try {
      const viaAncestor = path.join(fs.realpathSync(ancestor), ...trailing);
      if (!out.includes(viaAncestor)) out.push(viaAncestor);
      break;
    } catch {
      // Ancestor does not exist; keep walking up.
    }
  }
  return out;
}

export function checkValdLaws(
  toolName: string,
  input: Record<string, any>,
  cwd: string
): ValdLawCheckResult {
  const inVald = isValdRepo(cwd);

  // Vald Laws are repository-scoped (see project AGENTS.md "Vald Law (when
  // working in vdaas/vald)"). Only enforce inside the Vald repo; otherwise
  // legitimate `panic()`, `log.Fatal`, `_ = err`, and generated-file edits in
  // any other Go project would be wrongly blocked. (Law 2 was already gated on
  // inVald; Laws 1/3/4/5 previously fired everywhere — this closes that gap.)
  if (!inVald) {
    return { allowed: true };
  }

  // 0. CWE-158: NUL byte in a write/edit target path (Law 1) or bash command (Law 2) fails closed,
  // so null-byte obfuscation cannot slip past the *.pb.go / direct-build checks.
  const hasNul = (v: unknown): boolean => typeof v === "string" && v.includes("\0");
  if (WRITE_TOOLS.has(toolName) || toolName === "edit" || toolName === "ast_edit") {
    const paths = [input.path, input.file_path, input.file, input.TargetFile, ...(Array.isArray(input.paths) ? input.paths : [])];
    if (Array.isArray(input.edits)) for (const e of input.edits) paths.push(e?.rename);
    if (paths.some(hasNul)) {
      return {
        allowed: false,
        lawNumber: 1,
        violation: "Vald Law 1 Violation: edit target path contains a NUL byte and cannot be verified.",
        suggestion: "Remove the NUL (\\0) byte from the path; generated *.pb.go cannot be ruled out otherwise.",
      };
    }
  }
  if (toolName === "bash" && (hasNul(input.command) || hasNul(input.CommandLine))) {
    return {
      allowed: false,
      lawNumber: 2,
      violation: "Vald Law 2 Violation: bash command contains a NUL byte and cannot be verified.",
      suggestion: "Remove the NUL (\\0) byte; use appropriate `make <target>` instead of direct build commands.",
    };
  }

  // 1a. ast_edit: 対象を実在する通常ファイルへ解決できなければ fail-closed(Vald repo 内のみ)。
  // 解決できた各ファイルは edit と同じ判定(Law 1/3/4/5。内容は ops[].out)に掛ける。
  if (toolName === "ast_edit") {
    const targets = resolveAstEditTargets(input, cwd);
    if (targets.ok === false) {
      return {
        allowed: false,
        lawNumber: 1,
        violation: `Vald Law 1 Violation: ast_edit target cannot be verified (${targets.reason}).`,
        suggestion: "Give ast_edit a single existing regular file path (no directory/glob); generated *.pb.go cannot be ruled out otherwise.",
      };
    }
    let advisory: ValdLawCheckResult | undefined;
    for (const p of targets.paths) {
      const r = checkValdLaws("edit", { ...input, path: p }, cwd);
      if (!r.allowed) return r;
      if (r.advisory && !advisory) advisory = r;
    }
    return advisory ?? { allowed: true };
  }

  // 1a'. patch モード(edits[].rename)の移動先も、書込先として edit と同じ判定に掛ける。
  if (toolName === "edit" && Array.isArray(input.edits)) {
    for (const e of input.edits) {
      if (e && typeof e.rename === "string" && e.rename) {
        // 移動先には、この edit が書く内容(create は diff 全文、update は追加行)も掛ける(.txt → .go への rename で Law 3 を外せないように)。
        const added = typeof e.diff === "string" ? (e.op === "create" ? e.diff : extractDiffAddedLines(e.diff)) : "";
        const r = checkValdLaws("edit", { path: e.rename, edits: [{ newText: added }] }, cwd);
        if (!r.allowed) return r;
      }
    }
  }

  // 1b. edit の `{input}` 形式(hashline / apply_patch): 書込先は本文のヘッダ(MV・Move to の移動先を含む)、内容は追加行(+)。
  // 全 path を edit と同じ判定(Law 1/3/4/5)に掛け、書込先を特定できなければ fail-closed(Vald repo 内のみ)。
  if (toolName === "edit") {
    const payload = parseEditPayload(input);
    if (payload.hasPayload) {
      if (payload.suspicious) {
        return {
          allowed: false,
          lawNumber: 1,
          violation: "Vald Law 1 Violation: edit target cannot be verified (unrecognised '***' directive line in the edit input).",
          suggestion: "Use only [PATH#TAG] headers (hashline) or *** Add|Update|Delete File: / *** Move to: headers (apply_patch).",
        };
      }
      const targets = [...new Set([input.path, input.file_path, ...(Array.isArray(input.paths) ? input.paths : []), ...payload.paths].filter((v): v is string => typeof v === "string" && v !== ""))];
      if (targets.length === 0) {
        return {
          allowed: false,
          lawNumber: 1,
          violation: "Vald Law 1 Violation: edit target cannot be verified (no file header in the edit input).",
          suggestion: "Give each edit section a [PATH#TAG] header (hashline) or a *** Update File: header (apply_patch).",
        };
      }
      let advisory: ValdLawCheckResult | undefined;
      for (const p of targets) {
        // input を外した形で再帰するので、この分岐へは戻らない。
        const r = checkValdLaws("edit", { path: p, edits: [{ newText: payload.text }] }, cwd);
        if (!r.allowed) return r;
        if (r.advisory && !advisory) advisory = r;
      }
      return advisory ?? { allowed: true };
    }
  }

  // 1. File edits / writes
  if (WRITE_TOOLS.has(toolName)) {
    const rawFilePath = unwrapHashlineHeaderPath((input.path || input.file_path || input.file || input.TargetFile || "") as string);
    const candidatePaths = resolveValdCandidatePaths(rawFilePath, cwd);
    const prodGoCandidates: string[] = [];
    const seenAbsToSniff = new Set<string>();
    let goCandidateForContentSniff: string | undefined;

    // Law 1: Never edit generated protobuf/codegen files (check symlink targets as well as literal path)
    for (const candidate of candidatePaths) {
      const baseName = path.basename(candidate).normalize("NFC");
      const lowerBase = baseName.toLowerCase();
      if (GENERATED_GO_SUFFIXES.some((suffix) => lowerBase.endsWith(suffix))) {
        return {
          allowed: false,
          lawNumber: 1,
          violation: `Vald Law 1 Violation: Cannot directly edit generated file '${baseName}'.`,
          suggestion: "Edit the underlying .proto file and run `make proto/all` instead.",
        };
      }
      if (lowerBase.endsWith(".go")) {
        const absCandidate = path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
        if (!seenAbsToSniff.has(absCandidate)) {
          seenAbsToSniff.add(absCandidate);
          if (sniffGeneratedGoFile(absCandidate)) {
            return {
              allowed: false,
              lawNumber: 1,
              violation: `Vald Law 1 Violation: Cannot directly edit generated file '${baseName}' (Go generated header detected).`,
              suggestion: "Edit the underlying source/generator definition (e.g., .proto + `make proto/all`) instead.",
            };
          }
        }
        goCandidateForContentSniff ??= baseName;
        if (!baseName.endsWith("_test.go")) {
          prodGoCandidates.push(baseName);
        }
      }
    }

    const content = (input.content || input.CodeContent || input.ReplacementContent || "") as string;
    if (goCandidateForContentSniff && content && hasGeneratedGoHeader(content.slice(0, HEADER_SNIFF_BYTES))) {
      return {
        allowed: false,
        lawNumber: 1,
        violation: `Vald Law 1 Violation: Cannot directly write generated file '${goCandidateForContentSniff}' (Go generated header detected).`,
        suggestion: "Edit the underlying source/generator definition (e.g., .proto + `make proto/all`) instead.",
      };
    }

    if (prodGoCandidates.length === 0) {
      return { allowed: true };
    }

    const editTexts = collectEditTexts(input);
    if (editTexts.some((t) => hasGeneratedGoHeader(t.slice(0, HEADER_SNIFF_BYTES)))) {
      return {
        allowed: false,
        lawNumber: 1,
        violation: `Vald Law 1 Violation: Cannot directly edit generated file '${prodGoCandidates[0]}' (Go generated header detected).`,
        suggestion: "Edit the underlying source/generator definition (e.g., .proto + `make proto/all`) instead.",
      };
    }

    let maskedContent: string | undefined;
    let maskedEdits: string[] | undefined;
    const getMaskedContent = (): string => (maskedContent ??= maskGoSource(content));
    const getMaskedEdits = (): string[] => (maskedEdits ??= editTexts.map(maskGoSource));
    const scanMasked = (pred: (masked: string) => boolean): boolean =>
      pred(getMaskedContent()) || getMaskedEdits().some(pred);

    let panicMemo: boolean | undefined;
    let fatalMemo: boolean | undefined;
    let discardErrMemo: boolean | undefined;
    let errorsNewMemo: boolean | undefined;

    const hasPanic = (): boolean => (panicMemo ??= scanMasked(hasUnmaskedPanic));
    const hasFatal = (): boolean => (fatalMemo ??= scanMasked((m) => LAW4_FATAL_RE.test(m)));
    const hasDiscardErr = (): boolean => (discardErrMemo ??= scanMasked(hasErrorDiscard));
    const hasErrorsNew = (): boolean => (errorsNewMemo ??= getMaskedEdits().some((m) => ERRORS_NEW_RE.test(m)));

    for (const baseName of prodGoCandidates) {
      // Law 3: Bare panic in production code
      if (hasPanic()) {
        return {
          allowed: false,
          lawNumber: 3,
          violation: `Vald Law 3 Violation: Bare panic() detected in production code '${baseName}'.`,
          suggestion: "Return an explicit error or use robust error handling instead of panicking.",
        };
      }

      // Law 4: log.Fatal outside main
      if (baseName !== "main.go" && hasFatal()) {
        return {
          allowed: false,
          lawNumber: 4,
          violation: `Vald Law 4 Violation: log.Fatal() detected outside main() in '${baseName}'.`,
          suggestion: "Propagate the error to the caller or log.Error() instead of aborting.",
        };
      }

      // Law 5: Silently discarding error
      if (hasDiscardErr()) {
        return {
          allowed: false,
          lawNumber: 5,
          violation: `Vald Law 5 Violation: Discarding error (_ = err) in '${baseName}'.`,
          suggestion: "Handle or propagate the error explicitly (e.g., `if err != nil { return err }`).",
        };
      }

      // Advisory (non-blocking): stdlib errors.New inside edits[] — vald uses internal/errors.
      if (hasErrorsNew()) {
        return {
          allowed: true,
          advisory: `Vald: errors.New() detected in an edit to '${baseName}'. Use the constructors in internal/errors instead of the standard library errors.New.`,
        };
      }
    }
  }

  // 2. Command execution (already scoped to inVald by the early-return above).
  if (toolName === "bash") {
    const command = ((input.command || input.CommandLine || "") as string).trim();

    // Law 2: Build / K8s commands directly in Vald
    const forbiddenPrefix = findForbiddenLaw2Command(command);
    if (forbiddenPrefix) {
      return {
        allowed: false,
        lawNumber: 2,
        violation: `Vald Law 2 Violation: Direct execution of '${forbiddenPrefix}' is prohibited in Vald repository.`,
        suggestion: "Use appropriate `make <target>` (e.g. `make build`, `make k8s/...`).",
      };
    }
  }

  return { allowed: true };
}
