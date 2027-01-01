#!/usr/bin/env bash
# Read-only pre-report check for a GitHub PR the agent authored or updated.
# Deterministic replacement for "I think I covered everything": it prints the facts an LLM tends to skip.
#
# usage: agent/scripts/pr-preflight.sh <owner/repo> <pr-number>
# env:   PREFLIGHT_FORBIDDEN_REVIEWERS  comma-separated logins that must not be requested (default: none)
#        PREFLIGHT_SKIP_OVERLAP=1       skip the open-PR file overlap scan (it fetches one diff per open PR)
# exit:  0 = no finding, 1 = at least one finding (each is printed as "FINDING: ..."), 2 = usage/tool error
set -euo pipefail

repo="${1:-}"
pr="${2:-}"
[[ "$repo" =~ ^[^/]+/[^/]+$ && "$pr" =~ ^[0-9]+$ ]] || { echo "usage: $0 <owner/repo> <pr-number>" >&2; exit 2; }
for t in gh jq; do command -v "$t" >/dev/null || { echo "missing tool: $t" >&2; exit 2; }; done

findings=0
finding() { echo "FINDING: $*"; findings=$((findings + 1)); }
ja='[ぁ-んァ-ヶ一-龥]'

meta="$(gh pr view "$pr" --repo "$repo" --json title,body,state,baseRefName,commits,reviewRequests,files)"
me="$(gh api user --jq .login)"
state="$(jq -r .state <<<"$meta")"
base="$(jq -r .baseRefName <<<"$meta")"
echo "== $repo#$pr ($state, base=$base, me=$me)"

# 1. Language: org-wide language rule (agent/rules/external-publication.md) — title, body, commit messages, my own comments.
echo "-- language"
lang_hits="$({
  jq -r '.title, .body' <<<"$meta"
  jq -r '.commits[].messageHeadline, .commits[].messageBody' <<<"$meta"
  gh api "repos/$repo/issues/$pr/comments" --paginate --jq ".[]|select(.user.login==\"$me\")|.body"
  gh api "repos/$repo/pulls/$pr/comments" --paginate --jq ".[]|select(.user.login==\"$me\")|.body"
  gh api "repos/$repo/pulls/$pr/reviews" --paginate --jq ".[]|select(.user.login==\"$me\")|.body"
} | { grep -P "$ja" || true; } | head -3 | cut -c1-100)"
[[ -n "$lang_hits" ]] && finding "non-English text in the PR title/body/commits/my comments: $lang_hits"

# 2. Reviewers: requested reviewers vs the forbidden list (CODEOWNERS auto-requests cannot be removed through the API).
echo "-- reviewers"
requested="$(jq -r '[.reviewRequests[]|.login // .name]|join(",")' <<<"$meta")"
echo "requested: ${requested:-none}"
IFS=',' read -r -a forbidden <<<"${PREFLIGHT_FORBIDDEN_REVIEWERS:-}"
for u in "${forbidden[@]}"; do
  if [[ -n "$u" && ",$requested," == *",$u,"* ]]; then
    finding "forbidden reviewer requested: $u (see .github/CODEOWNERS on $base)"
  fi
done

# 3. Prior art: other open PRs that touch the same files (duplicate / conflicting work).
if [[ "${PREFLIGHT_SKIP_OVERLAP:-0}" != 1 ]]; then
  echo "-- overlap with other open PRs"
  mine="$(jq -r '.files[].path' <<<"$meta" | sort -u)"
  while read -r o; do
    [[ "$o" == "$pr" ]] && continue
    common="$(comm -12 <(echo "$mine") <(gh pr diff "$o" --repo "$repo" --name-only 2>/dev/null | sort -u) | { grep -vxF .gitfiles || true; } | head -5 | tr '\n' ' ')"
    if [[ -n "$common" ]]; then
      finding "open PR #$o touches the same files: $common(compare the content, not only the paths)"
    fi
  done < <(gh pr list --repo "$repo" --state open --limit 100 --json number --jq '.[].number')
fi

# 4. Feedback: unresolved threads, and anything by humans after my last commit.
echo "-- feedback"
read -r owner name <<<"${repo/\// }"
# shellcheck disable=SC2016
unres="$(gh api graphql -f query='query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){reviewThreads(first:100){nodes{isResolved}}}}}' -F o="$owner" -F n="$name" -F p="$pr" --jq '[.data.repository.pullRequest.reviewThreads.nodes[]|select(.isResolved|not)]|length')"
[[ "$unres" != 0 ]] && finding "$unres unresolved review thread(s): fix or reply with the reason, then re-check"
last="$(jq -r '.commits[-1].committedDate' <<<"$meta")"
news="$({
  gh api "repos/$repo/issues/$pr/comments" --paginate --jq ".[]|select(.user.login!=\"$me\" and .user.type!=\"Bot\" and .created_at>\"$last\")|\"\(.user.login)@\(.created_at)\""
  gh api "repos/$repo/pulls/$pr/reviews" --paginate --jq ".[]|select(.user.login!=\"$me\" and .user.type!=\"Bot\" and .submitted_at>\"$last\")|\"\(.user.login)@\(.submitted_at)\""
} | tr '\n' ' ')"
[[ -n "$news" ]] && finding "human feedback after the last commit ($last): $news"

# 5. Description freshness: the body must be re-read after every follow-up commit.
echo "-- description"
ncommits="$(jq -r '.commits|length' <<<"$meta")"
echo "commits: $ncommits, last commit: $last"
((ncommits > 1)) && echo "note: confirm that counts, file lists and claims in the title/body still match the final diff"

# 6. CI: any failing or pending check on the head commit.
echo "-- checks"
bad="$(gh pr checks "$pr" --repo "$repo" 2>/dev/null | awk -F'\t' '$2=="fail"||$2=="pending"{print $1" ["$2"]"}' | sort | uniq -c | head -8 || true)"
[[ -n "$bad" ]] && finding "checks not green:"$'\n'"$bad"

echo "== findings: $findings"
((findings == 0))
