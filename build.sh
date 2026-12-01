#!/bin/sh
# Build Lode Web's engine (web/lode.wasm) from a pinned Lode release.
#
#   ./build.sh                 build the release named below
#   LODE_REF=v0.7.0 ./build.sh build another release (update LODE_REF below too)
#
# Needs git, python3 and rustup. Fetches Lode's source, applies the small
# WebAssembly port in port/ to a throwaway copy under build/, and compiles it
# for wasm32-wasip1 with the Rust release Lode itself pins.
set -eu
cd "$(dirname "$0")"

LODE_REF="${LODE_REF:-v0.6.2}"
LODE_REPO="https://github.com/narl3yyy-svg/lode.git"

rm -rf build/lode
mkdir -p build
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$LODE_REF" "$LODE_REPO" build/lode 2>&1 | grep -v "is not a commit" || true
[ -f build/lode/Cargo.toml ] || { echo "could not fetch Lode $LODE_REF" >&2; exit 1; }
python3 port/port.py build/lode

# Use the exact Rust release Lode is built with.
TOOLCHAIN=$(sed -n 's/^channel *= *"\(.*\)"/\1/p' build/lode/rust-toolchain.toml)
rustup toolchain install "$TOOLCHAIN" --profile minimal --target wasm32-wasip1 >/dev/null
cargo "+$TOOLCHAIN" build --manifest-path wasm/Cargo.toml --release --target wasm32-wasip1 --target-dir build/target

cp build/target/wasm32-wasip1/release/lodeweb.wasm web/lode.wasm
SHA=$(sha256sum web/lode.wasm | cut -d' ' -f1)
SIZE=$(wc -c < web/lode.wasm)
printf '{"lode":"%s","sha256":"%s","bytes":%s}\n' "$LODE_REF" "$SHA" "$SIZE" > web/lode.json
echo "web/lode.wasm: Lode $LODE_REF, $SIZE bytes, sha256 $SHA"
