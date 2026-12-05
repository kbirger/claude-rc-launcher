#!/usr/bin/env bash
# Writes coverage/badge.json, which the README badge reads, and the line report coverage/lines.info to a gist. The CI workflow runs it on a push to main.
# Needs GH_TOKEN (a token that can write gists) and GIST_ID. Without them it does nothing.
set -euo pipefail

if [ -z "${GH_TOKEN:-}" ] || [ -z "${GIST_ID:-}" ]; then
  echo "::notice::The coverage badge was not updated. Set the secret COVERAGE_GIST_TOKEN and the variable COVERAGE_GIST_ID."
  exit 0
fi

gh api --method PATCH "gists/$GIST_ID" --silent \
  -F "files[coverage.json][content]=@coverage/badge.json" \
  -F "files[lcov.info][content]=@coverage/lines.info"
echo "Updated the coverage badge: $(cat coverage/badge.json)"
