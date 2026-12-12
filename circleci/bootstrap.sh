#!/usr/bin/env bash
set -euo pipefail

# Start with the image's Node before the installer puts managed shims on PATH.
# The orb's finalize step runs the same runtime file, so keep it after this
# script exits.
setup_vp_runtime_node="$(command -v node)" || {
  echo "setup-vp: Node.js is required in the CircleCI executor." >&2
  exit 127
}
if [[ -z "${BASH_ENV:-}" ]]; then
  echo "setup-vp: BASH_ENV is not set; run the setup-vp steps in Bash." >&2
  exit 1
fi
setup_vp_download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 5 --max-time 60 "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -T 60 -t 2 -O "$2" "$1"
  else
    echo "setup-vp: curl or wget is required to download the runtime." >&2
    return 127
  fi
}
SETUP_VP_SETUP_REF="${SETUP_VP_SETUP_REF:-v1.22.1}"
if [[ ! "$SETUP_VP_SETUP_REF" =~ ^[A-Za-z0-9_-]+([./][A-Za-z0-9_-]+)*$ ]]; then
  echo 'setup-vp: invalid setup-ref; use a tag, branch or commit SHA with safe ref characters.' >&2
  exit 1
fi
setup_vp_runtime_dir="$(mktemp -d "${TMPDIR:-/tmp}/setup-vp-circleci-runtime.XXXXXX")"
setup_vp_runtime="$setup_vp_runtime_dir/index.mjs"
setup_vp_download \
  "https://raw.githubusercontent.com/voidzero-dev/setup-vp/${SETUP_VP_SETUP_REF}/dist/circleci/index.mjs" \
  "$setup_vp_runtime"
"$setup_vp_runtime_node" "$setup_vp_runtime" prepare
