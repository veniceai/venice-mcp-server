#!/usr/bin/env bash
# Compares the request fields in test/fixtures/api-fields.json with Venice's live API spec,
# or rewrites the file from the spec with --write. Needs curl, jq and yq (mikefarah/yq v4).
set -euo pipefail
cd "$(dirname "$0")/.."

fixture=test/fixtures/api-fields.json
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

curl -fsSL --retry 3 "$(jq -r .source "$fixture")" -o "$tmp/spec.yaml"
yq -o=json '{"version": .info.version, "schemas": .components.schemas}' "$tmp/spec.yaml" > "$tmp/spec.json"
jq --sort-keys --slurpfile spec "$tmp/spec.json" '
  .version = $spec[0].version
  | .schemas |= with_entries(.key as $name | .value = ($spec[0].schemas[$name].properties // {} | keys))
' "$fixture" > "$tmp/live.json"

if [[ "${1:-}" == "--write" ]]; then
  cp "$tmp/live.json" "$fixture"
  echo "Updated $fixture from spec version $(jq -r .version "$fixture")."
elif ! diff -u <(jq --sort-keys .schemas "$fixture") <(jq --sort-keys .schemas "$tmp/live.json"); then
  echo "The API spec's request fields changed. Run scripts/check-api-fields.sh --write, then make test/api-fields.test.ts pass." >&2
  exit 1
else
  echo "Request fields match spec version $(jq -r .version "$tmp/live.json")."
fi
