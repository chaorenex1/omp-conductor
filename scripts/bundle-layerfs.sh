#!/usr/bin/env bash
# Run from an archive of the pinned LayerFS revision with Rust 1.85.1 and Linux build prerequisites.
# git -C /path/to/layerfs archive c66844f45be366644730a72dfbbe1984400be4c5 | tar xf -
set -euo pipefail
[[ $(uname -sm) == 'Linux x86_64' ]]
export LAYERFS_BUILD_COMMIT=c66844f45be366644730a72dfbbe1984400be4c5 LAYERFS_BUILD_DIRTY=false
export CARGO_HOME=${CARGO_HOME:-$HOME/.cargo} CARGO_PROFILE_RELEASE_STRIP=symbols
export RUSTFLAGS="${RUSTFLAGS:---remap-path-prefix=$PWD=/layerfs --remap-path-prefix=$CARGO_HOME=/cargo}"
export CFLAGS="${CFLAGS:--ffile-prefix-map=$PWD=/layerfs -ffile-prefix-map=$CARGO_HOME=/cargo}"
output=$(realpath "$(dirname "$0")/..")/vendor/layerfs
packages=(--locked -p layerfs-cli -p layerfs-daemon -p layerfs-sandbox --features layerfs-cli/tls)
cargo +1.85.1 build --release "${packages[@]}" --bin layerfs --bin layerfs-daemon --bin layerfs-sandbox-helper
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$output" "$stage/bin" "$stage/bundle/linux-x86_64"
release=${CARGO_TARGET_DIR:-target}/release
install -m755 "$release/layerfs" "$stage/bin/"
install -m755 "$release/layerfs-daemon" "$release/layerfs-sandbox-helper" "$stage/bundle/linux-x86_64/"
if grep -aFq "$HOME/" "$stage/bin/layerfs" "$stage"/bundle/linux-x86_64/*; then
  echo 'A binary contains an unremapped build path' >&2; exit 1
fi
# Keep upstream and dependency notices next to the archive, not in the user's data store.
cp LICENSE "$output/LICENSE"
cargo +1.85.1 tree "${packages[@]}" --prefix none -e normal,build | awk 'NF>=2 && $1 !~ /^layerfs-/ {print $1 "-" substr($2,2)}' | LC_ALL=C sort -u >"$stage/crates"
shopt -s nullglob
notices() {
  local name=$1 dir=$2 file
  local licenses=("$dir"/LICENSE* "$dir"/COPY* "$dir"/NOTICE* "$dir"/zstd/LICENSE*)
  if (( ${#licenses[@]} == 0 )); then echo "Missing license: $name" >&2; exit 1; fi
  for file in "${licenses[@]}"; do
    [[ -f $file ]] || continue
    printf '\n===== %s / %s =====\n' "$name" "${file#"$dir/"}"
    cat "$file"
  done
}
{
  printf 'LayerFS 2.0.0, Linux x86_64 host runtime\nhttps://github.com/Ephemeral-AI-Lab/layerfs/tree/%s\n' "$LAYERFS_BUILD_COMMIT"
  notices Rust "$(rustc +1.85.1 --print sysroot)/share/doc/rust"
  while read -r crate; do
    if [[ $crate == fuser-* ]]; then dir=("$CARGO_HOME"/git/checkouts/fuser-*/7393bca); else dir=("$CARGO_HOME"/registry/src/*/"$crate"); fi
    if (( ${#dir[@]} == 0 )); then echo "Missing source: $crate" >&2; exit 1; fi
    notices "$crate" "${dir[0]}"
  done <"$stage/crates"
} >"$output/THIRD-PARTY-NOTICES.txt"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$stage" -cf - bin bundle | gzip -n -9 >"$output/linux-x64.tar.gz"
sha256sum "$output/linux-x64.tar.gz" | cut -d' ' -f1 >"$output/linux-x64.sha256"
