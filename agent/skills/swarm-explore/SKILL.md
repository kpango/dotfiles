---
name: swarm-explore
description: Swarm(Low)読取専用大規模探索。「全域調査」「swarm 探索」「大量のログ」等。swarm-secretary集約必須。
allowed-tools: [Read, Write, Grep, Glob, Bash, Agent, Workflow, Skill]
user-invocable: true
disable-model-invocation: false
---

# swarm-explore — Swarm 層 (`Low` tier) 分散探索

開始前に `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh core --once` で共通要約を読む（SWARM.md 全文は読まない。必要節のみ `offset`/`limit` Read。圧縮後は `--force`）。

## 手順

> **Pi (`SKILL.state`):** `skill_state_declare` domain `swarm-explore` with schema below and update per shard (inert without `skill_state_*`). Σ never overrides the secretary report.

1. **シャーディング** — 探索対象を N 分割する（全リストを展開しない）:

   ```bash
   ${SWARM_BASE_DIR}/skills/swarm-explore/scripts/shard-targets.sh <repo-root> <shard数> <go|rust|docker|all>
   ```

   出力は `{dirs, weight}` JSON 配列（`weight` = ファイル数）。目安: 300 パッケージ超は 50–100、以下は 10–30。

2. **Workflow（`Low` 探索群 → `Medium` 秘書集約）** — 探索は `model: "Low"`、秘書集約・マージは `CORE.md` 準拠で **`model: "Medium"`** を明示する。`effort` は `WEIGHT_THRESHOLD = 15` で独立ルーティングし、`low_quality_shards` のみ 1 段階昇格して差分再探索する（読み取り専用・JSON 返却のみ）:

   ```js
   export const meta = {
     name: "swarm-explore",
     description: "Low fan-out exploration + Medium secretary aggregation",
     phases: [
       { title: "Explore" },
       { title: "Aggregate" },
       { title: "Re-explore" },
       { title: "Refute" },
     ],
   };
   const FINDING = {
     type: "object",
     required: ["findings"],
     properties: {
       findings: {
         type: "array",
         items: {
           type: "object",
           required: ["file", "summary", "severity"],
           properties: {
             file: { type: "string" },
             line: { type: "integer" },
             summary: { type: "string" },
             severity: { enum: ["critical", "high", "medium", "low", "info"] },
             depends_on: { type: "array", items: { type: "string" } },
           },
         },
       },
     },
   };
   const SECRETARY_OUT = {
     type: "object",
     required: ["report", "low_quality_shards"],
     properties: {
       report: { type: "string" },
       low_quality_shards: { type: "array", items: { type: "integer" } },
       verify_candidates: {
         type: "array",
         items: {
           type: "object",
           required: ["file", "summary"],
           properties: {
             file: { type: "string" },
             line: { type: "integer" },
             summary: { type: "string" },
           },
         },
       },
     },
   };
   const VERDICT = {
     type: "object",
     required: ["confirmed", "reason"],
     properties: { confirmed: { type: "boolean" }, reason: { type: "string" } },
   };
   const WEIGHT_THRESHOLD = 15,
     AGG_CHUNK = 25;
   const effortFor = (w) => (w > WEIGHT_THRESHOLD ? "medium" : "low");
   const promote = (e) =>
     e === "low" ? "medium" : e === "medium" ? "high" : e;
   const hasBudget = () => !budget.total || budget.remaining() > 0;
   const exploreShard = (s, i, effort) =>
     agent(
       `読取専用調査。対象:${JSON.stringify(s.dirs)}\n質問:${args.question}\n編集禁止。事実のみ findings で返し推測は severity=info。`,
       { label: `explore:${i}`, model: "Low", effort, schema: FINDING },
     );
   const secPrompt = (items) =>
     `swarm-secretary/SKILL.md 契約（重複排除・優先順位・MAST・low_quality_shards）準拠で集約せよ。_shard=元index:\n${JSON.stringify(items)}`;

   phase("Explore");
   const shards = args.shards;
   const raw = await parallel(
     shards.map((s, i) => () => exploreShard(s, i, effortFor(s.weight))),
   );
   const failed = raw.map((r, i) => (r ? null : i)).filter((i) => i !== null);
   if (failed.length) log(`除外シャード: ${failed.join(", ")}`);
   const tagged = raw
     .map((r, i) => (r ? { ...r, _shard: i } : null))
     .filter(Boolean); // _shard は元 index 維持

   phase("Aggregate");
   let sec = await agent(secPrompt(tagged.slice(0, AGG_CHUNK)), {
     label: "secretary:0",
     model: "Medium",
     schema: SECRETARY_OUT,
   });
   for (let i = AGG_CHUNK, k = 1; i < tagged.length; i += AGG_CHUNK, k++) {
     const p = await agent(secPrompt(tagged.slice(i, i + AGG_CHUNK)), {
       label: `secretary:${k}`,
       model: "Medium",
       schema: SECRETARY_OUT,
     });
     sec.report = await agent(
       `既存と追加の Secretary Report を統合（新規調査禁止）。\n既存:\n${sec.report}\n\n追加:\n${p.report}`,
       { label: `secretary-merge:${k}`, model: "Medium" },
     );
     sec.low_quality_shards = sec.low_quality_shards.concat(
       p.low_quality_shards,
     );
     sec.verify_candidates = (sec.verify_candidates || []).concat(
       p.verify_candidates || [],
     );
   }

   let report = sec.report;
   const retry = sec.low_quality_shards.filter((i) => shards[i]);
   const canRetry = retry.length > 0 && hasBudget();
   if (canRetry) {
     phase("Re-explore");
     const retried = await parallel(
       retry.map(
         (i) => () =>
           exploreShard(shards[i], i, promote(effortFor(shards[i].weight))),
       ),
     );
     phase("Aggregate");
     report = await agent(
       `再探索結果を既存 Secretary Report へ統合（新規調査禁止・更新後 Markdown 全文のみ）。\n既存:\n${report}\n\n追加:\n${JSON.stringify(retried.filter(Boolean))}`,
       { label: "secretary-merge", model: "Medium" },
     );
   } else if (retry.length)
     log(`budget 不足で再探索スキップ: ${retry.join(", ")} は Unverified`);

   const cands = sec.verify_candidates || [],
     toVerify = cands.slice(0, 3);
   if (toVerify.length && hasBudget()) {
     phase("Refute");
     const vs = await parallel(
       toVerify.map(
         (c) => () =>
           agent(
             `出所非公開の独立反証。${c.file}${c.line ? ":" + c.line : ""} を実読し「${c.summary}」を反証せよ。編集禁止。`,
             { label: `refute:${c.file}`, model: "Low", schema: VERDICT },
           ),
       ),
     );
     report +=
       "\n\n## Refutation（自動反証）\n\n" +
       vs
         .map((v, i) =>
           v
             ? `- ${toVerify[i].file}: confirmed=${v.confirmed} — ${v.reason}`
             : `- ${toVerify[i].file}: 検証失敗`,
         )
         .join("\n");
   }
   if (cands.length > 3)
     log(`verify_candidates ${cands.length} 件中上位 3 件のみ反証`);
   return {
     report,
     shard_count: shards.length,
     dropped: failed.length,
     reexplored_shards: canRetry ? retry.length : 0,
     refuted: toVerify.length,
   };
   ```

3. **予算・規模・WebSearch 制約** — Explore / Re-explore / Refute 前に `budget.remaining()` を確認し、欠損・スキップ・3 件超過を必ず `log()` 明示（silent truncation 禁止）。規模は UI 警告ではなく `subagent_tokens` で直接確認。`WebSearch` 中心の並列は OAuth 429 劣化回避のため **32 シャード上限目安**とし、超過時は既知 URL の `WebFetch` へ切替（`.credentials.json` へ直接アクセスしない）。
4. **報告** — 上位層・人間へは秘書レポートのみ提示する（生ログ転送禁止）。

## 禁止事項

- `Low` 探索エージェントへの `Edit`/`Write` 付与、生ログの上位直接転送。
- 無計画な全シャード再探索（`low_quality_shards` 対象の差分 1 回昇格のみ許可）および秘書判定によらない一律 effort 底上げ。

## Handoff Contract

形式・規則・stats 記録: `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh handoff`（正典）。`from: swarm-explore`。
完了条件（`status: done`）: 全シャード回収または欠損シャード明示済みの秘書レポートを出力。

## Memory Protocol

共通手順: `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh memory`。対象: `${SWARM_BASE_DIR}/skill-memory/swarm-explore/MEMORY.md`。
固有観点: `WEIGHT_THRESHOLD` 実測値、`low_quality_shards` 頻発種別、`Low` 誤検知傾向。

## SKILL.state Schema

共通説明: `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh skill-state`。Σ は従属射影で秘書レポートを置き換えない。

- domain: `swarm-explore`

```json
{
  "shards_done": { "type": "list", "listMerge": "union" },
  "findings": { "type": "list", "listMerge": "append" },
  "root_causes": { "type": "list", "listMerge": "union" },
  "priority_queue": { "type": "list", "listMerge": "replace" }
}
```
