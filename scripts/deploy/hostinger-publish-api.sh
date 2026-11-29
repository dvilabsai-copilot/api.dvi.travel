#!/usr/bin/env bash
set -euo pipefail

target="${1:?missing deployment target}"
case "$target" in
    staging) user=dvi-staging ;;
    shared) user=dvi-sb ;;
    *) echo 'Unknown API deployment target' >&2; exit 64 ;;
esac

revision=$(git rev-parse HEAD)
test -n "$DEPLOY_KEY"
umask 077
ssh_dir=$(mktemp -d)
trap 'rm -rf -- "$ssh_dir"' EXIT
printf '%s\n' "$DEPLOY_KEY" > "$ssh_dir/key"
printf '%s\n' '189.72.156.212 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHHd537bqKbawb+/Gm0tZdF8KFcorPOWVHujQVrUQOAZ' > "$ssh_dir/known_hosts"

git archive --format=tar.gz "$revision" |
    ssh -T -i "$ssh_dir/key" -o BatchMode=yes -o IdentitiesOnly=yes \
        -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$ssh_dir/known_hosts" \
        -o ConnectTimeout=20 -o ServerAliveInterval=20 -o ServerAliveCountMax=6 \
        "$user@189.72.156.212" "deploy $revision $target"
