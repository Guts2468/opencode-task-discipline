#!/usr/bin/env bash
set -euo pipefail

test_home="$(mktemp -d)"
trap 'rm -rf -- "$test_home"' EXIT
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
HOME="$test_home" XDG_CONFIG_HOME="$test_home/.config" XDG_DATA_HOME="$test_home/.local/share" \
  TD_TEST_HOME="$test_home" bun "$script_dir/hooks.test.mts"
