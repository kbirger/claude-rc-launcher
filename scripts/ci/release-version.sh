#!/usr/bin/env bash
# Works out the tag and the notes of a release or a test build. The release workflow runs it as a step with id rel.
# Environment: EVENT_NAME, INPUT_VERSION, INPUT_DRY_RUN, INPUT_TEST_BUILD and REPO from the workflow, and the
# GITHUB_* and RUNNER_TEMP variables of the runner. It writes the notes to $RUNNER_TEMP/notes.md, RELEASE_TAG to
# $GITHUB_ENV and publish=true or publish=false to $GITHUB_OUTPUT.

set -euo pipefail
notes="$RUNNER_TEMP/notes.md"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
test_build=false
if [ "$EVENT_NAME" = "workflow_dispatch" ] && [ "$INPUT_TEST_BUILD" = "true" ]; then
  test_build=true
fi
if [ "$test_build" = "true" ]; then
  if [ "${GITHUB_REF_TYPE:-}" != "branch" ]; then
    echo "::error::A test build needs a branch. This run uses the ${GITHUB_REF_TYPE:-unknown} $GITHUB_REF_NAME."
    exit 1
  fi
  if [ -n "$INPUT_VERSION" ]; then
    echo "::error::Leave the version input empty for a test build."
    exit 1
  fi
  bumped="$(bunx git-cliff --config cliff.toml --bumped-version)"
  next="${bumped#v}"
  # A test build counts as older than the release with its number. So its number is never one that is released already.
  if git rev-parse -q --verify "refs/tags/v$next" >/dev/null; then
    next="${next%.*}.$((${next##*.} + 1))"
  fi
  tag="$(bun scripts/testbuild.ts "$next" "$GITHUB_REF_NAME" "$GITHUB_SHA")"
  if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
    echo "::error::The tag $tag exists already."
    exit 1
  fi
  # The nearest v* tag that is an ancestor of this commit. Earlier test builds do not count.
  prev="$(git describe --tags --abbrev=0 --match 'v*' --exclude '*-test.*' 2>/dev/null || true)"
  if [ -n "$prev" ]; then
    log="$(git log --oneline "$prev..HEAD" | head -n 30 || true)"
  else
    log="$(git log --oneline -n 30 || true)"
  fi
  {
    printf 'Unreviewed test build of branch %s at %s. Not for production.\n\n' "$GITHUB_REF_NAME" "$GITHUB_SHA"
    printf 'Install it with `claude-rc update --node <id> --release %s` or, on the machine itself, `claude-rc node update --release %s`.\n\n' "$tag" "$tag"
    printf 'Commits since %s (at most 30):\n\n' "${prev:-the start of the history}"
    printf '%s\n' "$log"
  } > "$notes"
  echo "RELEASE_TAG=$tag" >> "$GITHUB_ENV"
  {
    echo "## Test build $tag"
    echo
    cat "$notes"
  } | tee -a "$summary"
  if [ "$INPUT_DRY_RUN" != "false" ]; then
    echo "Dry run: nothing is built or published."
    echo "Dry run: nothing is built or published." >> "$summary"
    echo "publish=false" >> "$GITHUB_OUTPUT"
  else
    echo "publish=true" >> "$GITHUB_OUTPUT"
  fi
  exit 0
fi
if [ "$EVENT_NAME" = "workflow_dispatch" ]; then
  if [ -n "$INPUT_VERSION" ]; then
    if ! printf '%s' "$INPUT_VERSION" | grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?$'; then
      echo "::error::The version input is not a version like 1.2.3 or v1.2.3."
      exit 1
    fi
    tag="v${INPUT_VERSION#v}"
  else
    bumped="$(bunx git-cliff --config cliff.toml --bumped-version)"
    tag="v${bumped#v}"
    latest="$(git describe --tags --abbrev=0 --match 'v*' --exclude '*-test.*' 2>/dev/null || true)"
    if [ "$tag" = "$latest" ]; then
      echo "Nothing to release since $latest."
      echo "Nothing to release since $latest." >> "$summary"
      echo "publish=false" >> "$GITHUB_OUTPUT"
      exit 0
    fi
  fi
  if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
    echo "::error::The tag $tag exists already."
    exit 1
  fi
  prev="$(git describe --tags --abbrev=0 --match 'v*' --exclude '*-test.*' 2>/dev/null || true)"
  cliff_args=(--unreleased --tag "$tag")
else
  tag="$GITHUB_REF_NAME"
  prev="$(git describe --tags --abbrev=0 --match 'v*' --exclude '*-test.*' "$tag^" 2>/dev/null || true)"
  cliff_args=(--current)
fi
if out="$(bunx git-cliff --config cliff.toml "${cliff_args[@]}")"; then
  if [ -z "${out//[[:space:]]/}" ]; then
    out="No user-visible changes."
  fi
else
  echo "::warning::git-cliff failed. The release notes link to the compare view."
  out="Changes: https://github.com/$REPO/compare/${prev:-$tag}...$tag"
fi
printf '%s\n' "$out" > "$notes"
echo "RELEASE_TAG=$tag" >> "$GITHUB_ENV"
{
  echo "## Release $tag"
  echo
  cat "$notes"
} | tee -a "$summary"
# A dispatch run publishes only when dry_run is exactly false. Any other value is a dry run.
if [ "$EVENT_NAME" = "workflow_dispatch" ] && [ "$INPUT_DRY_RUN" != "false" ]; then
  echo "Dry run: nothing is built or published."
  echo "Dry run: nothing is built or published." >> "$summary"
  echo "publish=false" >> "$GITHUB_OUTPUT"
else
  echo "publish=true" >> "$GITHUB_OUTPUT"
fi
