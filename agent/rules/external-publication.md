# 外部公開物の規約 (external-publication)

GitHub 等、ユーザー以外が読む場所へ出すもの（PR / Issue の題名・本文・コメント・レビュー・Suggestion・クローズ理由、commit message、コードコメント、docs）の規約。ユーザーへの返答の言語規約とは独立。

## 言語

- `vdaas` organization（`vdaas/vald` ほか）の成果物は**全て英語**。日本語はユーザーへの返答のみ。
- 投稿前に本文の言語を確認し、投稿後に自分の投稿を `grep -P '[ぁ-んァ-ヶ一-龥]'` で走査する。混入したら即座に英語へ直す（レビュー本文 `PUT pulls/N/reviews/ID`、行コメント `PATCH pulls/comments/ID`、Issue コメント `PATCH issues/comments/ID`）。
- subagent に投稿やコード変更を任せるときは、prompt に「英語で書く」を明記する。

## 他者の成果物・レビュー依頼

- PR を作る前に `.github/CODEOWNERS` を読む。CODEOWNERS 由来のレビュー依頼は API（`DELETE requested_reviewers`・`gh pr edit --remove-reviewer`）で外せないので、依頼してはいけない相手が含まれるなら、作成後に外せたと報告せず、ユーザーへ事実を伝える。依頼先・除外先の個別方針は memory（`review-request-targets`）を確認する。
- 先行の他者 PR と重複するときは、自分の PR を閉じる前に差分を突合し、先行 PR へは作成者への感謝・やってほしいことを簡潔に書く。検証していない提案や、後で撤回する提案は投稿しない（投稿前に実装で確かめる）。
- 他者の PR・Issue への書き込み（コメント・クローズ）は、ユーザーが指示した範囲に限る。
