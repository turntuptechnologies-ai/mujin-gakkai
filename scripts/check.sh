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

# --- この stack のチェック（biome check は書き換えずに lint と format を確かめる） ---
run lint pnpm lint
run typecheck pnpm typecheck
run build-web pnpm build:web
run test pnpm test
run test-web pnpm test:web
# ----------------------------------------------------------------------------------

if [ ${#failed[@]} -gt 0 ]; then
  echo "失敗: ${failed[*]}" >&2
  exit 1
fi
echo "すべて合格"
