#!/usr/bin/env bash
# Publishes dist/* as the GitHub release RELEASE_TAG with the notes in $RUNNER_TEMP/notes.md. Environment: GH_TOKEN,
# RELEASE_TAG, RUNNER_TEMP and GITHUB_SHA. On a dispatch run the tag does not exist yet, and gh creates it at this commit.
# A version with a hyphen (1.0.0-rc.1 or a test build 1.0.0-test.branch.sha) is a pre-release. It must not become the
# latest release, because every hub reads releases/latest.
set -eo pipefail

flags=()
case "$RELEASE_TAG" in
  *-*) flags=(--prerelease --latest=false) ;;
esac
gh release create "$RELEASE_TAG" dist/* --notes-file "$RUNNER_TEMP/notes.md" --title "$RELEASE_TAG" --target "$GITHUB_SHA" "${flags[@]}"
