#!/usr/bin/env bash
set -euo pipefail

if (( $# != 0 )); then
  printf '%s\n' 'CI_DISK_ARGUMENT_INVALID: this command accepts no arguments.' >&2
  exit 2
fi

if [[ "${GITHUB_ACTIONS:-}" != 'true' || "${RUNNER_ENVIRONMENT:-}" != 'github-hosted' || "${RUNNER_OS:-}" != 'Linux' ]]; then
  printf '%s\n' 'CI disk preparation skipped outside GitHub-hosted Linux.'
  exit 0
fi

printf '%s\n' 'Disk space before preparing Docker verification:'
df -h /
df -i /

# These SDKs are preinstalled on the disposable runner and unused by this project.
# Keep the workspace, hosted tool cache, Node.js and Docker storage intact.
for foliohaven_ci_unused_sdk in /usr/share/dotnet /usr/local/lib/android /opt/ghc; do
  if [[ -L "$foliohaven_ci_unused_sdk" ]]; then
    printf 'Skipping SDK symlink: %s\n' "$foliohaven_ci_unused_sdk"
    continue
  fi
  if [[ -e "$foliohaven_ci_unused_sdk" && ! -d "$foliohaven_ci_unused_sdk" ]]; then
    printf 'Skipping non-directory SDK path: %s\n' "$foliohaven_ci_unused_sdk"
    continue
  fi
  printf 'Removing unused runner SDK: %s\n' "$foliohaven_ci_unused_sdk"
  sudo -n rm -rf --one-file-system -- "$foliohaven_ci_unused_sdk"
done

printf '%s\n' 'Disk space after removing unused runner SDKs:'
df -h /
df -i /

foliohaven_ci_available_output="$(LC_ALL=C df -B1 --output=avail /)"
mapfile -t foliohaven_ci_available_lines <<< "$foliohaven_ci_available_output"
if (( ${#foliohaven_ci_available_lines[@]} != 2 )); then
  printf '%s\n' 'CI_DISK_MEASUREMENT_INVALID: expected one filesystem measurement.' >&2
  exit 1
fi
foliohaven_ci_available_header="$(printf '%s' "${foliohaven_ci_available_lines[0]}" | tr -d '[:space:]')"
foliohaven_ci_available_bytes="$(printf '%s' "${foliohaven_ci_available_lines[1]}" | tr -d '[:space:]')"
foliohaven_ci_minimum_bytes=21474836480
if [[ "$foliohaven_ci_available_header" != 'Avail' || ! "$foliohaven_ci_available_bytes" =~ ^[0-9]{1,18}$ ]]; then
  printf '%s\n' 'CI_DISK_MEASUREMENT_INVALID: cannot read available disk space.' >&2
  exit 1
fi
if (( 10#$foliohaven_ci_available_bytes < foliohaven_ci_minimum_bytes )); then
  printf 'CI_DOCKER_DISK_LOW: available=%s required=%s bytes.\n' "$foliohaven_ci_available_bytes" "$foliohaven_ci_minimum_bytes" >&2
  exit 1
fi

printf 'Docker verification disk preparation passed: available=%s required=%s bytes.\n' "$foliohaven_ci_available_bytes" "$foliohaven_ci_minimum_bytes"
