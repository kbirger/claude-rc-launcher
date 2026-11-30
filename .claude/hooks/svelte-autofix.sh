#!/usr/bin/env bash
# Stop and SubagentStop hook: run the Svelte autofixer on every .svelte, .svelte.ts and .svelte.js file under web/ that
# the current branch changed (committed, staged, unstaged or new). An issue blocks the stop once, and the autofixer text
# goes back to Claude. Suggestions do not block, because they also cover old code in a touched file. A file that passed
# is remembered by its content hash in the git folder, so a later stop does not check it again.
set -u

input=$(cat)
cwd=$(jq -r '.cwd // empty' <<<"$input")
already=$(jq -r '.stop_hook_active // false' <<<"$input")
cd "${cwd:-${CLAUDE_PROJECT_DIR:-.}}" 2>/dev/null || exit 0
root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
cd "$root" || exit 0
[ -d web ] || exit 0

base=$(git merge-base HEAD origin/main 2>/dev/null) || exit 0
files=$( {
  git diff --name-only --diff-filter=AMR "$base" -- 'web/*.svelte' 'web/*.svelte.ts' 'web/*.svelte.js'
  git ls-files --others --exclude-standard -- 'web/*.svelte' 'web/*.svelte.ts' 'web/*.svelte.js'
} | sort -u)
[ -n "$files" ] || exit 0

version=$(jq -r '.version // "5"' web/node_modules/svelte/package.json 2>/dev/null || echo 5)
cache="$(git rev-parse --git-dir)/svelte-autofix-passed"
touch "$cache"

report=""
while IFS= read -r file; do
  [ -f "$file" ] || continue
  hash=$(git hash-object "$file")
  grep -qx "$hash" "$cache" && continue
  out=$(cd web && npx -y @sveltejs/mcp svelte-autofixer "$root/$file" --svelte-version "$version" 2>&1)
  if grep -q "issues: \[\]" <<<"$out"; then
    echo "$hash" >>"$cache"
  elif grep -q "issues: \[" <<<"$out"; then
    report+=$'\n'"== $file"$'\n'"$(sed -n '/issues: \[/,/^  \],/p' <<<"$out")"
  else
    # The autofixer did not run (no network, npx failure). Do not block on a tool problem.
    echo "svelte-autofix: could not check $file" >&2
  fi
done <<<"$files"

[ -z "$report" ] && exit 0

if [ "$already" = "true" ]; then
  # The stop was already blocked once. Do not loop: let it stop, and tell the user what is left.
  jq -n --arg msg "The Svelte autofixer still reports issues:$report" '{systemMessage: $msg}'
  exit 0
fi

echo "The Svelte autofixer reports issues in files that this branch changed. Fix them, then finish again.$report" >&2
exit 2
