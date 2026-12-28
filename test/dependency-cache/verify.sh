#!/usr/bin/env bash
# Install the project without a network, so only the restored cache can supply the packages.
set -euo pipefail

args=(--frozen-lockfile)
case "$TEST_PACKAGE_MANAGER" in
  # pnpm reads release dates from the registry unless it trusts the lockfile.
  pnpm@*) args+=(-- --offline --config.trustLockfile=true) ;;
  npm@* | yarn@*) args+=(-- --offline) ;;
esac

# Bun has no offline option. Send every request to a closed port instead.
export HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9
test ! -e node_modules
vp install "${args[@]}"
test "$(node -p 'require("is-odd")(3)')" = "true"
