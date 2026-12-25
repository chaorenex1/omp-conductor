#!/bin/sh
# Run inside the Linux host (WSL2 on Windows). Never extract into the project.
set -eu
if [ "$(uname -m)" != x86_64 ]; then
  command -v layerfs || { echo 'This architecture requires LayerFS 2 on PATH.' >&2; exit 1; }
  exit 0
fi
archive=$1
digest=$2
cache=${XDG_CACHE_HOME:-"$HOME/.cache"}/omp-conductor/layerfs
target=$cache/$digest
if [ ! -x "$target/bin/layerfs" ]; then
  umask 077
  mkdir -p "$cache"
  staging=$(mktemp -d "$cache/.install-XXXXXXXX")
  trap 'rm -rf -- "$staging"' EXIT
  # Verify the exact bytes extracted, even if npm concurrently replaces the package.
  cp -- "$archive" "$staging/runtime.tar.gz"
  (cd "$staging" && printf '%s  runtime.tar.gz\n' "$digest" | sha256sum -c - >/dev/null)
  tar -xzf "$staging/runtime.tar.gz" -C "$staging"
  rm "$staging/runtime.tar.gz"
  "$staging/bin/layerfs" --version >/dev/null
  # Another session may have installed the same content while we were unpacking.
  mv -T -- "$staging" "$target" || test -x "$target/bin/layerfs"
fi
printf '%s\n' "$target/bin/layerfs"
