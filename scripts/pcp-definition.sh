#!/usr/bin/env bash
# Prints docs/pcp-service.yaml with its image replaced by the one given.
# Usage: scripts/pcp-definition.sh REPOSITORY@sha256:DIGEST
set -euo pipefail
image="${1:-}"
[[ "$image" =~ ^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$ ]] || { echo "Not an image pinned by digest: $image" >&2; exit 1; }
awk -v image="$image" '
  /^image:/ { print "image: " image; n++; next }
  /^#/ { next } # the comments are about the file in the repository
  { print }
  END { if (n != 1) { print "docs/pcp-service.yaml needs exactly one image" > "/dev/stderr"; exit 1 } }
' "$(dirname "$0")/../docs/pcp-service.yaml"
