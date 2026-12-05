#!/usr/bin/env bash
# Writes a qlty report of the whole repository. It reports only: findings do not fail it.
#
#   bash scripts/ci/quality-report.sh <folder>
#
# The folder gets check.txt, smells.txt, metrics.txt and report.md. In CI, report.md also goes to the run summary.
set -euo pipefail

out=${1:?usage: quality-report.sh <folder>}
mkdir -p "$out"
export NO_COLOR=1

qlty check --all --no-fix --no-fail --no-progress >"$out/check.txt" 2>&1
qlty smells --all --no-snippets --quiet >"$out/smells.txt" 2>&1
qlty metrics --all --max-depth=2 --quiet >"$out/metrics.txt" 2>&1
# qlty metrics writes color codes even with NO_COLOR.
sed -i 's/\x1b\[[0-9;]*m//g' "$out/check.txt" "$out/smells.txt" "$out/metrics.txt"

# GitHub refuses a summary above 1 MiB, so each part has a limit. The text files hold everything.
section() {
  printf '## %s\n\n````text\n' "$1"
  head -c 300000 "$out/$2"
  printf '\n````\n\n'
}

{
  printf '# Code quality of the whole repository\n\n'
  section "Lint and security" check.txt
  section "Duplicated code" smells.txt
  section "Metrics" metrics.txt
} >"$out/report.md"

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  cat "$out/report.md" >>"$GITHUB_STEP_SUMMARY"
fi
