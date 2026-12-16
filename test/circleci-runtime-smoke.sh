#!/usr/bin/env bash
# Run the CircleCI runtime bundle as CircleCI runs it: each step is a new Bash process
# that sources $BASH_ENV. Each job starts with an empty npm cache, as on a new executor.
# The jobs share only the cache storage, which follows restore_cache and save_cache.
set -euo pipefail

bundle="$(cd "$(dirname "$0")/.." && pwd)/dist/circleci/index.mjs"
work="$(mktemp -d "${TMPDIR:-/tmp}/setup-vp-circleci-smoke.XXXXXX")"
# Match circleci/bootstrap.sh. On macOS, this directory is under the /var symlink.
runtime_dir="$(mktemp -d "${TMPDIR:-/tmp}/setup-vp-circleci-runtime.XXXXXX")"
trap 'rm -rf "$work" "$runtime_dir"' EXIT
cp "$bundle" "$runtime_dir/index.mjs"

project="$work/project"
storage="$work/cache-storage"
export SETUP_VP_CIRCLECI_TEMP="$work"
state_dir="$SETUP_VP_CIRCLECI_TEMP/setup-vp-circleci"
scope_file="$state_dir/cache-scope"
key_file="$state_dir/cache-key"
snapshot="$state_dir/snapshot"
mkdir "$project" "$storage"
cd "$project"

# CircleCI renders `cache: true` as "1" in the step environment.
export SETUP_VP_CACHE=1
export SETUP_VP_CACHE_SAVE=1

write_lockfile() {
  printf '{"name":"circleci-smoke","private":true,"dependencies":%s}\n' "$1" > package.json
  npm install --package-lock-only --ignore-scripts --silent
}

step() {
  bash -eo pipefail -c "$1"
}

# restore_cache: use the exact key, or else the newest key with the same scope.
restore_cache() {
  local scope entry
  scope="$(cat "$scope_file")"
  entry="$storage/$scope-$(cat "$key_file")"
  if [[ ! -d "$entry" ]]; then
    entry="$(ls -td "$storage/$scope-"* 2>/dev/null | head -n 1 || true)"
  fi
  if [[ -n "$entry" ]]; then
    cp -R "$entry/." "$snapshot/"
  fi
}

# save_cache: CircleCI skips a path that does not exist, and never replaces a saved key.
save_cache() {
  local entry
  entry="$storage/$(cat "$scope_file")-$(cat "$key_file")"
  if [[ -d "$snapshot" && ! -e "$entry" ]]; then
    cp -R "$snapshot" "$entry"
  fi
}

saved_caches() {
  find "$storage" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' '
}

run_job() {
  local name="$1" run_install="$2" expected_hit="$3"
  export BASH_ENV="$work/bash-env-$name"
  : > "$BASH_ENV"
  export npm_config_cache="$work/npm-cache-$name"
  export SETUP_VP_RUN_INSTALL="$run_install"
  rm -rf node_modules "$state_dir"

  step "node '$runtime_dir/index.mjs' prepare"
  if [[ ! -s "$scope_file" || ! -s "$key_file" ]]; then
    echo "The prepare phase did not write the cache key files." >&2
    return 1
  fi
  if grep -qx disabled "$key_file"; then
    echo "The cache key is disabled." >&2
    return 1
  fi

  restore_cache
  step '"$SETUP_VP_BOOTSTRAP_NODE" "$SETUP_VP_RUNTIME_PATH" finalize'
  save_cache
  if [[ -e .setup-vp || -e .setup-vp-cache ]]; then
    echo "Setup wrote cache files in the checkout." >&2
    return 1
  fi
  step "command -v vp >/dev/null && test \"\$SETUP_VP_CACHE_HIT\" = '$expected_hit'"
  # Bash sources $BASH_ENV in nested scripts too. A script must keep the PATH of its caller.
  step 'PATH="/caller/bin:$PATH" bash -c '"'"'case ":$PATH:" in *:/caller/bin:*) ;; *) echo "A nested script lost the PATH of its caller." >&2; exit 1 ;; esac'"'"
  echo "OK: job $name with run-install $run_install and cache hit $expected_hit"
}

check_is_number() {
  step "node -e \"if (require('is-number')(5) !== true) process.exit(1)\""
}

write_lockfile '{"is-number":"7.0.0"}'
run_job install true false
check_is_number
if [[ "$(saved_caches)" != 1 ]]; then
  echo "The install job did not save one cache." >&2
  exit 1
fi

# The saved cache is complete: with no install in setup, an offline install passes.
run_job restore-only false true
step 'npm ci --offline --ignore-scripts --silent'
check_is_number

# CircleCI never replaces a saved key, and a manual install runs after save_cache.
# So a job with no install in setup must not save a cache for a new lock file.
write_lockfile '{"is-number":"7.0.0","ms":"2.1.3"}'
run_job changed-lockfile false false
if [[ -e "$snapshot" ]]; then
  echo "Setup left a snapshot for save_cache after a job with no install." >&2
  exit 1
fi
if [[ "$(saved_caches)" != 1 ]]; then
  echo "A job with no install saved a cache for the new lock file." >&2
  exit 1
fi
echo "OK: a job with no install saves no cache"
