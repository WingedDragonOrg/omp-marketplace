#!/usr/bin/env bash
set -euo pipefail

probe=$(cd "$(dirname "$0")/../skills/omfg/scripts" && pwd)/ttsr-probe.sh
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

expect_corpus_error() {
  local status=0
  bash "$probe" "$tmp/rule.md" "$1" >"$tmp/out" 2>&1 || status=$?
  if [[ $status != 2 ]] || ! grep -q 'corpus' "$tmp/out"; then
    cat "$tmp/out" >&2
    echo "Expected a corpus error for $1; exit $status" >&2
    exit 1
  fi
}

expect_corpus_error "$tmp/missing.json"
printf '{' >"$tmp/invalid.json"
expect_corpus_error "$tmp/invalid.json"
printf '{"cases":[]}\n' >"$tmp/empty.json"
expect_corpus_error "$tmp/empty.json"

# Exercise the probe's trigger/quiet verdicts independently of the rule engine.
cat >"$tmp/omp" <<'SH'
#!/usr/bin/env bash
IFS= read -r text
if [[ $text == hit ]]; then echo '{"triggered":[{"matched":{"regex":["hit"]}}]}'; else echo '{"triggered":[]}'; fi
SH
chmod +x "$tmp/omp"
export PATH="$tmp:$PATH"
printf '{"cases":[{"text":"hit","expect":"trigger"},{"text":"miss","expect":"quiet"}]}\n' >"$tmp/matches.json"
bash "$probe" "$tmp/rule.md" "$tmp/matches.json" >"$tmp/out"
grep -q '2 passed, 0 failed' "$tmp/out"
printf '{"cases":[{"text":"miss","expect":"trigger"}]}\n' >"$tmp/mismatch.json"
status=0
bash "$probe" "$tmp/rule.md" "$tmp/mismatch.json" >"$tmp/out" || status=$?
[[ $status == 1 ]]
grep -q '0 passed, 1 failed' "$tmp/out"
