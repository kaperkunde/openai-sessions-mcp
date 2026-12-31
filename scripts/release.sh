#!/usr/bin/env bash
# Publishes a built image together with the PCP service definition that pins it.
# The definition is a small layer on that same image, tagged pcp-service, that
# prints it: docker run --rm REPOSITORY:pcp-service
# The tags people follow (latest, pcp-service) move only after the published
# definition was read back and its image installed on an empty volume.
# Usage: scripts/release.sh LOCAL_IMAGE REPOSITORY COMMIT   (docker is signed in)
set -euo pipefail
local_image="$1" repository="$2" commit="$3"
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/context" "$work/anonymous"

ref="$repository:sha-$commit"
docker tag "$local_image" "$ref"
docker push "$ref"
digest="$(docker buildx imagetools inspect "$ref" | awk '/^Digest:/{if(!printed){print $2; printed=1}}')"
image="$repository@$digest"

"$root/scripts/pcp-definition.sh" "$image" > "$work/context/pcp-service.yaml"
definition="$repository:pcp-service-sha-$commit"
docker build -t "$definition" -f - "$work/context" <<DOCKERFILE
FROM $image
COPY --chmod=444 pcp-service.yaml /pcp-service.yaml
HEALTHCHECK NONE
CMD ["cat","/pcp-service.yaml"]
DOCKERFILE
docker push "$definition"

# As an owner gets it: from the registry, without this job's sign-in.
docker image rm "$definition" >/dev/null
DOCKER_CONFIG="$work/anonymous" docker run --rm --pull always "$definition" > "$work/published.yaml"
cmp "$work/context/pcp-service.yaml" "$work/published.yaml"
published="$(awk '$1=="image:"{print $2}' "$work/published.yaml")"
test "$published" = "$image"
DOCKER_CONFIG="$work/anonymous" "$root/test/packaged-install.sh" "$published" --pull always

docker tag "$ref" "$repository:latest"
docker push "$repository:latest"
docker tag "$definition" "$repository:pcp-service"
docker push "$repository:pcp-service"
echo "Published $image"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "Deploy immutable image: \`$image\`"
    echo
    echo "PCP service definition for it: \`docker run --rm $definition\`"
  } >> "$GITHUB_STEP_SUMMARY"
fi
