#!/bin/sh
# Build Lode Web's engine (web/lode.wasm) from a pinned Lode release.
#
#   ./build.sh                 build the release named below
#   LODE_REF=v0.7.0 ./build.sh build another release (update LODE_REF below too)
#
# Needs git, python3 and rustup. Fetches Lode's source, applies the small
# WebAssembly port in port/ to a throwaway copy under build/, and compiles it
# twice with the Rust release Lode itself pins:
#   web/lode.wasm     wasm32-wasip1          single core, runs in every browser
#   web/lode-mt.wasm  wasm32-wasip1-threads  multi-core, used where the browser
#                                            allows threads (see web/js/engine.js)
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
rustup toolchain install "$TOOLCHAIN" --profile minimal --target wasm32-wasip1 --target wasm32-wasip1-threads >/dev/null
# Keep this computer's folder names out of the engines (panic messages name source files).
REMAP="--remap-path-prefix=$HOME=/home --remap-path-prefix=$PWD=/lodeweb"
RUSTFLAGS="$REMAP --check-cfg cfg(lodeweb_threads)" \
  cargo "+$TOOLCHAIN" build --manifest-path wasm/Cargo.toml --release --target wasm32-wasip1 --target-dir build/target
# lodeweb_threads switches the port to real threads (port/par_wasi.rs). Shared
# memory needs a fixed maximum: allow the whole 4 GiB address space; the page
# asks for less on devices with little memory.
RUSTFLAGS="$REMAP --cfg lodeweb_threads --check-cfg cfg(lodeweb_threads) -C link-arg=--max-memory=4294967296" \
  cargo "+$TOOLCHAIN" build --manifest-path wasm/Cargo.toml --release --target wasm32-wasip1-threads --target-dir build/target

cp build/target/wasm32-wasip1/release/lodeweb.wasm web/lode.wasm
cp build/target/wasm32-wasip1-threads/release/lodeweb.wasm web/lode-mt.wasm
python3 port/manifest.py "$LODE_REF" web/lode.wasm web/lode-mt.wasm > web/lode.json
cat web/lode.json
