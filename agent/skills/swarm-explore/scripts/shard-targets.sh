#!/usr/bin/env bash
# 探索対象ディレクトリ(またはファイル)を列挙し、対象ごとの出現回数を weight として N 個の
# シャードに分割し JSON で出力する。weight はシャードの情報量の目安であり、swarm-explore が
# Haiku の effort(low/medium)を静的ルーティングする基準として使う。
# usage: shard-targets.sh <repo-root> [num-shards=10] [go|rust|docker|all]
set -euo pipefail

root="${1:?usage: shard-targets.sh <repo-root> [num-shards] [go|rust|docker|all]}"
shards="${2:-10}"
lang="${3:-all}"

_valid_shards() {
  local LC_ALL=C
  [[ "$1" =~ ^[1-9][0-9]{0,3}$ ]]
}

if ! _valid_shards "$shards"; then
  echo "shard-targets.sh: num-shards must be an integer between 1 and 9999: $shards" >&2
  exit 1
fi

case "$lang" in
  go|rust|docker|all) ;;
  *)
    echo "unknown lang: $lang" >&2
    exit 1
    ;;
esac

if [ -L "$root" ] || [ ! -d "$root" ]; then
  echo "shard-targets.sh: root must be a non-symlink directory: $root" >&2
  exit 1
fi

CDPATH='' cd -P -- "$root"

# 各対象の出現回数 = weight (go/rust はディレクトリ内ファイル数、docker はファイル単位で常に1)。
# シンボリックリンクを追跡せず (-P)、通常ファイルのみ (-type f) を NUL 区切り (-print0) で列挙する。
find_go() {
  find -P . \
    \( -path './.git' -o -path './vendor' -o -path './.claude' \) -prune \
    -o -type f -name '*.go' ! -name '*.pb.go' -print0
}

find_rust() {
  find -P . \
    \( -path './.git' -o \( -type d -name 'target' \) \) -prune \
    -o -type f -name 'Cargo.toml' -print0
}

find_docker() {
  find -P . \
    -path './.git' -prune \
    -o -type f \( -name '*.Dockerfile' -o -name 'Dockerfile' \) -print0
}

emit_stream() {
  case "$lang" in
    go)
      printf 'D\0'
      find_go
      ;;
    rust)
      printf 'D\0'
      find_rust
      ;;
    docker)
      printf 'F\0'
      find_docker
      ;;
    all)
      printf 'D\0'
      find_go
      find_rust
      printf 'F\0'
      find_docker
      ;;
  esac
}

# weight 降順 (同率時は path 昇順) の貪欲法 (LPT: Longest Processing Time First) で
# N シャードへ配分し、各シャードを {dirs, weight} として JSON 出力する。
emit_stream | env \
  -u PYTHONPATH -u PYTHONHOME -u PYTHONSTARTUP -u PYTHONINSPECT \
  -u PYTHONUSERBASE -u PYTHONWARNINGS -u PYTHONDEBUG \
  -u LD_PRELOAD -u LD_LIBRARY_PATH \
  python3 -I -B -c '
import json
import os
import sys

shards = int(sys.argv[1])
raw = sys.stdin.buffer.read()

weights = {}
mode = "dir"
for token in raw.split(b"\x00"):
    if not token:
        continue
    if token == b"D":
        mode = "dir"
        continue
    if token == b"F":
        mode = "file"
        continue
    path = token.decode("utf-8", errors="replace")
    if not path.startswith("./"):
        continue
    if ".." in path.split("/"):
        continue
    if mode == "dir":
        target = os.path.dirname(path) or "."
    else:
        target = path
    weights[target] = weights.get(target, 0) + 1

if not weights:
    print("[]")
    sys.exit(0)

n = min(shards, len(weights))
items = sorted(weights.items(), key=lambda kv: (-kv[1], kv[0]))
bins = [{"dirs": [], "weight": 0} for _ in range(n)]
for target, weight in items:
    idx = min(range(n), key=lambda i: (bins[i]["weight"], i))
    bins[idx]["dirs"].append(target)
    bins[idx]["weight"] += weight

print(json.dumps(bins, ensure_ascii=False, indent=2))
' "$shards"
