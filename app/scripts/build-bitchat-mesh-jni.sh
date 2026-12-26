#!/usr/bin/env bash
# Cross-compile libbitchat_mesh_jni.so for the current BASIC_WALLET_ABI set.
# This is the only Android .so entry point. Release builds call it before Gradle.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RUST="$ROOT/native/rust"
ABI_MODE="${BASIC_WALLET_ABI:-arm64-v8a}"
NDK_PIN="27.1.12297006"

fail() {
  echo "build-bitchat-mesh-jni: $1" >&2
  exit 1
}

# Honor native/rust/rust-toolchain.toml even when the host default rustc is older.
rustc_ver="$(cd "$RUST" && rustc --version 2>/dev/null || true)"
if [[ -z "$rustc_ver" ]]; then
  fail "rustc is missing (need 1.85.0 or newer 1.85.x)"
fi
rustc_num="$(echo "$rustc_ver" | awk '{print $2}')"
IFS=. read -r rmaj rmin rpat <<<"$rustc_num"
if [[ "${rmaj:-0}" -lt 1 || ( "${rmaj:-0}" -eq 1 && "${rmin:-0}" -lt 85 ) ]]; then
  fail "rustc $rustc_num is older than 1.85.0"
fi

(cd "$RUST" && command -v cargo >/dev/null 2>&1) || fail "cargo is missing"

NDK="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-}}"
if [[ -z "$NDK" || ! -d "$NDK" ]]; then
  fail "ANDROID_NDK_HOME or ANDROID_NDK_ROOT must point at NDK $NDK_PIN"
fi
if [[ "$(basename "$NDK")" != "$NDK_PIN" ]] && [[ ! -f "$NDK/source.properties" || "$(grep -E '^Pkg.Revision' "$NDK/source.properties" | awk '{print $3}')" != "$NDK_PIN" ]]; then
  # Accept a path whose directory name or Pkg.Revision matches the pin.
  rev=""
  if [[ -f "$NDK/source.properties" ]]; then
    rev="$(grep -E '^Pkg.Revision' "$NDK/source.properties" | awk '{print $3}')"
  fi
  if [[ "$rev" != "$NDK_PIN" && "$(basename "$NDK")" != "$NDK_PIN" ]]; then
    fail "NDK must be $NDK_PIN (got ${rev:-unknown} at $NDK)"
  fi
fi

HOST_TAG="linux-x86_64"
if [[ "$(uname -s)" == "Darwin" ]]; then
  HOST_TAG="darwin-x86_64"
fi
CLANG_DIR="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin"
[[ -x "$CLANG_DIR/clang" ]] || fail "NDK clang missing for host $HOST_TAG"

[[ -f "$RUST/Cargo.lock" ]] || fail "native/rust/Cargo.lock is missing"
[[ -d "$RUST/vendor" ]] || fail "native/rust/vendor/ is missing"
CFG="$RUST/.cargo/config.toml"
[[ -f "$CFG" ]] || fail "native/rust/.cargo/config.toml is missing"
grep -q 'replace-with = "vendored-sources"' "$CFG" || fail ".cargo/config.toml must replace crates.io with vendored-sources"
grep -q 'directory = "vendor"' "$CFG" || fail ".cargo/config.toml must set vendor directory"

if [[ "$ABI_MODE" == "universal" ]]; then
  ABIS=(arm64-v8a armeabi-v7a x86 x86_64)
else
  ABIS=("$ABI_MODE")
fi

triple_for() {
  case "$1" in
    arm64-v8a) echo aarch64-linux-android ;;
    armeabi-v7a) echo armv7-linux-androideabi ;;
    x86) echo i686-linux-android ;;
    x86_64) echo x86_64-linux-android ;;
    *) fail "unsupported ABI $1" ;;
  esac
}

linker_for() {
  case "$1" in
    aarch64-linux-android) echo "$CLANG_DIR/aarch64-linux-android26-clang" ;;
    armv7-linux-androideabi) echo "$CLANG_DIR/armv7a-linux-androideabi26-clang" ;;
    i686-linux-android) echo "$CLANG_DIR/i686-linux-android26-clang" ;;
    x86_64-linux-android) echo "$CLANG_DIR/x86_64-linux-android26-clang" ;;
    *) fail "no linker for $1" ;;
  esac
}

ANDROID_OUT="$ROOT/app/android/app/src/main/jniLibs"
mkdir -p "$ANDROID_OUT"

for abi in "${ABIS[@]}"; do
  triple="$(triple_for "$abi")"
  linker="$(linker_for "$triple")"
  [[ -x "$linker" ]] || fail "NDK clang for $abi is missing: $linker"
  rustup target add "$triple" >/dev/null
  export "CARGO_TARGET_$(echo "$triple" | tr 'a-z-' 'A-Z_')_LINKER=$linker"
  export "CC_$(echo "$triple" | tr '-' '_')=$linker"
  export "AR_$(echo "$triple" | tr '-' '_')=$CLANG_DIR/llvm-ar"
  (
    cd "$RUST"
    cargo build --locked --offline --release -p bitchat-mesh-jni --target "$triple"
  )
  mkdir -p "$ANDROID_OUT/$abi"
  cp -f "$RUST/target/$triple/release/libbitchat_mesh_jni.so" "$ANDROID_OUT/$abi/libbitchat_mesh_jni.so"
  echo "built $ANDROID_OUT/$abi/libbitchat_mesh_jni.so"
done
