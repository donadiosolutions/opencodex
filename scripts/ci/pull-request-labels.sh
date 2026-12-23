#!/usr/bin/env bash
# Read ci:full, which runs the five full Ubuntu shards instead of `test changed`.
#
# Read the current label from the API. "Re-run all jobs" reuses the original event
# with the labels present at that time. With --unchanged <bool>, compare the
# current label with that earlier reading and fail if it changed.
#
# Inputs (environment): EVENT_NAME, PR_NUMBER, GH_TOKEN, GITHUB_REPOSITORY, GITHUB_OUTPUT.
# Output: full=true|false. False outside pull requests.
# Failure contract: an API error, an empty answer or a malformed one fails the job. It never reads
# as "no label", because the requested jobs would then be skipped under a green check.
set -euo pipefail

earlier=""
if [ "${1:-}" = "--unchanged" ] && [ "$#" -eq 2 ]; then
  earlier="$2"
  if [[ "$earlier" != true && "$earlier" != false ]]; then
    echo "::error::The earlier reading of the labels is malformed" >&2
    exit 1
  fi
elif [ "$#" -ne 0 ]; then
  echo "::error::usage: pull-request-labels.sh [--unchanged <reading>]" >&2
  exit 64
fi
[ -n "$earlier" ] || : "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
full=false
if [ "${EVENT_NAME:-}" = "pull_request" ]; then
  if [[ ! "${PR_NUMBER:-}" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::PR_NUMBER must be a pull request number" >&2
    exit 1
  fi
  # One JSON array per page.
  full="$(gh api --paginate "repos/$GITHUB_REPOSITORY/issues/$PR_NUMBER/labels?per_page=100" | jq -rs '
    if length == 0 or any(.[]; type != "array") then error("unexpected labels answer") else
      [.[][] | if (.name | type) == "string" then .name else error("a label without a name") end]
      | index("ci:full") != null
    end')"
fi

[ -n "$earlier" ] || echo "full=$full" >> "$GITHUB_OUTPUT"
echo "ci:full label: $full"
if [ -n "$earlier" ] && [ "$full" != "$earlier" ]; then
  echo "::error::The ci:full label changed during this run ($earlier, now $full). Use Re-run all jobs." >&2
  exit 1
fi
