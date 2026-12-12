#!/usr/bin/env bash
# Run the CircleCI runtime bundle as CircleCI runs it: each step is a new Bash process
# that sources $BASH_ENV. The two jobs share only the cache directory, as with
# restore_cache and save_cache.
set -euo pipefail

bundle="$(cd "$(dirname "$0")/.." && pwd)/dist/circleci/index.mjs"
work="$(mktemp -d "${TMPDIR:-/tmp}/setup-vp-circleci-smoke.XXXXXX")"
# Match circleci/bootstrap.sh. On macOS, this directory is under the /var symlink.
runtime_dir="$(mktemp -d "${TMPDIR:-/tmp}/setup-vp-circleci-runtime.XXXXXX")"
trap 'rm -rf "$work" "$runtime_dir"' EXIT
cp "$bundle" "$runtime_dir/index.mjs"

project="$work/project"
mkdir "$project"
cd "$project"
printf '{"name":"circleci-smoke","private":true,"dependencies":{"is-number":"7.0.0"}}\n' > package.json
npm install --package-lock-only --ignore-scripts --silent

# CircleCI renders `cache: true` as "1" in the step environment.
export SETUP_VP_CACHE=1
export SETUP_VP_CACHE_SAVE=1

step() {
  bash -eo pipefail -c "$1"
}

run_job() {
  local expected_hit="$1"
  export BASH_ENV="$work/bash-env-$expected_hit"
  : > "$BASH_ENV"
  rm -rf node_modules

  step "node '$runtime_dir/index.mjs' prepare"
  if [[ ! -s .setup-vp/cache-scope || ! -s .setup-vp/cache-key ]]; then
    echo "The prepare phase did not write the cache key files." >&2
    return 1
  fi
  if grep -qx disabled .setup-vp/cache-key; then
    echo "The cache key is disabled." >&2
    return 1
  fi

  step '"$SETUP_VP_BOOTSTRAP_NODE" "$SETUP_VP_RUNTIME_PATH" finalize'
  step "command -v vp >/dev/null && test \"\$SETUP_VP_CACHE_HIT\" = '$expected_hit'"
  step "node -e \"if (require('is-number')(5) !== true) process.exit(1)\""
  # Bash sources $BASH_ENV in nested scripts too. A script must keep the PATH of its caller.
  step 'PATH="/caller/bin:$PATH" bash -c '"'"'case ":$PATH:" in *:/caller/bin:*) ;; *) echo "A nested script lost the PATH of its caller." >&2; exit 1 ;; esac'"'"
  echo "OK: job with cache hit $expected_hit"
}

run_job false
run_job true
