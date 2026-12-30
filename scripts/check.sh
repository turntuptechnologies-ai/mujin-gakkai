#!/usr/bin/env bash
# このリポジトリの品質ゲート。CI・Stop hook・pre-pr-checks が同じものを呼ぶ。
# 全てのチェックを走らせてから失敗を一覧にし、1 つでも失敗したら 0 以外で終わる。
# 新しい clone から（依存のインストール後に）画面なしで動くこと。2 分を超える遅いチェック
# （e2e の全件など）はここに入れず、CI の別 job にする（Stop hook のたびに走るため）。
set -u
cd "$(dirname "$0")/.." || exit 1
failed=()
run() {
  local name="$1"; shift
  echo "==> $name: $*"
  if "$@"; then echo "    ok"; else failed+=("$name"); fi
}

# 時間のかかるチェックは、同時に走らせる（#108）。出力は終わってから、始めた順にまとめて出す
# （混ざると読めないため）。結果の扱いは run と同じ
logs="$(mktemp -d)"
trap 'rm -rf "$logs"' EXIT
together=()
start() {
  local name="$1"; shift
  together+=("$name")
  echo "$*" >"$logs/$name.cmd"
  ( "$@" >"$logs/$name.log" 2>&1; echo $? >"$logs/$name.rc" ) &
}
finish() {
  wait
  local name
  for name in "${together[@]}"; do
    echo "==> $name: $(cat "$logs/$name.cmd")"
    cat "$logs/$name.log"
    if [ "$(cat "$logs/$name.rc" 2>/dev/null)" = "0" ]; then echo "    ok"; else failed+=("$name"); fi
  done
  together=()
}

# --- この stack のチェック（biome check は書き換えずに lint と format を確かめる） ---
run lint pnpm lint
run typecheck pnpm typecheck
run build-web pnpm build:web
start test pnpm test
start test-web pnpm test:web
finish
# ----------------------------------------------------------------------------------

if [ ${#failed[@]} -gt 0 ]; then
  echo "失敗: ${failed[*]}" >&2
  exit 1
fi
echo "すべて合格"
