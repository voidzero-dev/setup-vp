#!/usr/bin/env bash
# Create a project with a real dependency for the dependency cache jobs in test.yml.
set -euo pipefail

# The cache paths are part of the cache identity. A home directory for this workflow run
# keeps the restore job from passing with a cache that an earlier run saved.
home="$RUNNER_TEMP/setup-vp-cache-home-$GITHUB_RUN_ID"
project="$RUNNER_TEMP/setup-vp-cache-project"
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
