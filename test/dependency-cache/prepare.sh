#!/usr/bin/env bash
set -euo pipefail

# The cache paths are part of the cache identity. A home directory for the attempt that saves
# the cache keeps the restore job from passing with a cache of an earlier attempt or run.
home="$RUNNER_TEMP/setup-vp-cache-home-$GITHUB_RUN_ID-${TEST_CACHE_ATTEMPT:?}"
# The action hashes only lockfiles inside the workspace.
project="$GITHUB_WORKSPACE/test-project"
mkdir -p "$home" "$project"
echo "HOME=$home" >> "$GITHUB_ENV"

cp "$(dirname "$0")/$TEST_LOCKFILE" "$project/"
cat > "$project/package.json" <<JSON
{
  "name": "dependency-cache",
  "private": true,
  "packageManager": "$TEST_PACKAGE_MANAGER",
  "dependencies": { "is-odd": "3.0.1" }
}
JSON
