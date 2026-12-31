#!/usr/bin/env bash
set -euo pipefail

# Build MistakeCore.xcframework and IosSigner.xcframework with localized internal symbols
# so Rust dependencies (ring, zlib-rs/flate2, sqlite3, openssl, __rust_alloc) do not collide.
#
# Usage:
#   scripts/ios-native/build-rust-xcframeworks.sh [--device-only | --skip-sim]
#
# Environment:
#   IPHONEOS_DEPLOYMENT_TARGET   Minimum iOS deployment target (default: 17.0)

INCLUDE_SIM=1
for arg in "$@"; do
  case "$arg" in
    --device-only|--skip-sim)
      INCLUDE_SIM=0
      ;;
    -h|--help)
      sed -n '4,11p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $arg" >&2
      echo "Usage: $0 [--device-only | --skip-sim]" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
CORE_DIR="$REPO_ROOT/rust/mistake-core"
SIGNER_DIR="$REPO_ROOT/rust/ios-signer"
OUT_FRAMEWORKS_DIR="$REPO_ROOT/ios-native/Frameworks"
OUT_SWIFT_DIR="$REPO_ROOT/ios-native/Sources/Generated"

export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-17.0}"
export CMAKE_OSX_DEPLOYMENT_TARGET="$IPHONEOS_DEPLOYMENT_TARGET"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "ERROR: build-rust-xcframeworks.sh must be run on macOS with Xcode installed." >&2
  exit 1
fi

for cmd in cargo rustc xcrun xcodebuild nm comm awk sort mktemp; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: Required tool not found in PATH: $cmd" >&2
    exit 1
  fi
done

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mistake-ios-xcframeworks.XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

read_global_symbols() {
  local sdk="$1"
  local archive="$2"
  local out_file="$3"
  if xcrun -sdk "$sdk" nm --help 2>&1 | grep -q -- '--no-llvm-bc'; then
    xcrun -sdk "$sdk" nm -gU --no-llvm-bc "$archive" > "$out_file"
  elif xcrun -sdk "$sdk" -f nm-classic >/dev/null 2>&1; then
    xcrun -sdk "$sdk" nm-classic -gU "$archive" > "$out_file"
  else
    local nm_err="$WORK_DIR/nm.err"
    xcrun -sdk "$sdk" nm -gU "$archive" > "$out_file" 2>"$nm_err" || true
    if [[ ! -s "$out_file" ]]; then
      echo "ERROR: Failed to extract symbols from $archive:" >&2
      cat "$nm_err" >&2
      return 1
    fi
  fi
}

prelink_staticlib() {
  local sdk="$1"
  local input_a="$2"
  local export_regex="$3"
  local output_a="$4"
  local label="$5"

  local raw_syms="$WORK_DIR/${label}.raw_syms.txt"
  local exports_txt="$WORK_DIR/${label}.exports.txt"
  local prelinked_o="$WORK_DIR/${label}.prelinked.o"

  read_global_symbols "$sdk" "$input_a" "$raw_syms"
  awk 'NF >= 3 {print $NF}' "$raw_syms" | grep -E "$export_regex" | sort -u > "$exports_txt"
  if [[ ! -s "$exports_txt" ]]; then
    echo "ERROR: No exported symbols matched /$export_regex/ in $input_a" >&2
    exit 1
  fi

  local export_count
  export_count="$(wc -l < "$exports_txt" | tr -d ' ')"
  echo "[prelink] $label ($sdk): exporting $export_count symbols -> $output_a"

  local ld_platform="ios"
  if [[ "$sdk" == "iphonesimulator" ]]; then
    ld_platform="ios-simulator"
  fi
  local sdk_version
  sdk_version="$(xcrun -sdk "$sdk" --show-sdk-version)"

  xcrun -sdk "$sdk" ld -r -arch arm64 \
    -platform_version "$ld_platform" "$IPHONEOS_DEPLOYMENT_TARGET" "$sdk_version" \
    -all_load "$input_a" \
    -exported_symbols_list "$exports_txt" \
    -o "$prelinked_o"

  xcrun -sdk "$sdk" libtool -static -o "$output_a" "$prelinked_o"
}

echo "==> Building with IPHONEOS_DEPLOYMENT_TARGET=$IPHONEOS_DEPLOYMENT_TARGET (include_sim=$INCLUDE_SIM)"

echo "==> Building host uniffi-bindgen-swift"
cargo build \
  --manifest-path "$CORE_DIR/Cargo.toml" \
  --features bindgen-cli \
  --bin uniffi-bindgen-swift
BINDGEN_BIN="$CORE_DIR/target/debug/uniffi-bindgen-swift"

echo "==> Building rust/mistake-core (aarch64-apple-ios, release)"
cargo build \
  --manifest-path "$CORE_DIR/Cargo.toml" \
  --target aarch64-apple-ios \
  --release \
  --lib \
  --config 'profile.release.strip=false'

CORE_DEV_RAW="$CORE_DIR/target/aarch64-apple-ios/release/libmistake_core.a"
CORE_DEV_CLEAN="$WORK_DIR/libmistake_core_device.a"

if [[ "$INCLUDE_SIM" -eq 1 ]]; then
  echo "==> Building rust/mistake-core (aarch64-apple-ios-sim, release)"
  cargo build \
    --manifest-path "$CORE_DIR/Cargo.toml" \
    --target aarch64-apple-ios-sim \
    --release \
    --lib \
    --config 'profile.release.strip=false'
  CORE_SIM_RAW="$CORE_DIR/target/aarch64-apple-ios-sim/release/libmistake_core.a"
  CORE_SIM_CLEAN="$WORK_DIR/libmistake_core_sim.a"
fi

echo "==> Building rust/ios-signer (aarch64-apple-ios, release)"
cargo build \
  --manifest-path "$SIGNER_DIR/Cargo.toml" \
  --target aarch64-apple-ios \
  --release \
  --lib

SIGNER_DEV_RAW="$SIGNER_DIR/target/aarch64-apple-ios/release/libmistakebook_signer.a"
SIGNER_DEV_CLEAN="$WORK_DIR/libmistakebook_signer_device.a"

echo "==> Generating UniFFI Swift bindings"
BINDINGS_DIR="$WORK_DIR/uniffi-swift"
CORE_HEADERS_DIR="$WORK_DIR/headers-mistake-core"
SIGNER_HEADERS_DIR="$WORK_DIR/headers-ios-signer"
mkdir -p "$BINDINGS_DIR" "$CORE_HEADERS_DIR/MistakeCoreFFI" "$SIGNER_HEADERS_DIR/MistakeBookSigner" "$OUT_SWIFT_DIR" "$OUT_FRAMEWORKS_DIR"

(
  cd "$CORE_DIR"
  "$BINDGEN_BIN" \
    --swift-sources \
    --headers \
    --modulemap \
    --module-name MistakeCoreFFI \
    --modulemap-filename module.modulemap \
    "$CORE_DEV_RAW" \
    "$BINDINGS_DIR"
)

for required in mistake_core.swift MistakeCoreFFI.h module.modulemap; do
  if [[ ! -f "$BINDINGS_DIR/$required" ]]; then
    echo "ERROR: Expected generated UniFFI file missing: $BINDINGS_DIR/$required" >&2
    exit 1
  fi
done

cp "$BINDINGS_DIR/mistake_core.swift" "$OUT_SWIFT_DIR/mistake_core.swift"
cp "$BINDINGS_DIR/MistakeCoreFFI.h" "$CORE_HEADERS_DIR/MistakeCoreFFI/MistakeCoreFFI.h"
cp "$BINDINGS_DIR/module.modulemap" "$CORE_HEADERS_DIR/MistakeCoreFFI/module.modulemap"

cp "$SIGNER_DIR/include/mistakebook_signer.h" "$SIGNER_HEADERS_DIR/MistakeBookSigner/mistakebook_signer.h"
cp "$SIGNER_DIR/include/module.modulemap" "$SIGNER_HEADERS_DIR/MistakeBookSigner/module.modulemap"

echo "==> Prelinking static archives to isolate internal symbols"
CORE_EXPORT_REGEX='^_(ffi_mistake_core_|uniffi_mistake_core_)'
SIGNER_EXPORT_REGEX='^_mb_signer_'

prelink_staticlib iphoneos "$CORE_DEV_RAW" "$CORE_EXPORT_REGEX" "$CORE_DEV_CLEAN" "mistake_core_device"
if [[ "$INCLUDE_SIM" -eq 1 ]]; then
  prelink_staticlib iphonesimulator "$CORE_SIM_RAW" "$CORE_EXPORT_REGEX" "$CORE_SIM_CLEAN" "mistake_core_sim"
fi
prelink_staticlib iphoneos "$SIGNER_DEV_RAW" "$SIGNER_EXPORT_REGEX" "$SIGNER_DEV_CLEAN" "mistakebook_signer_device"

echo "==> Verifying zero global symbol overlap between MistakeCore and IosSigner"
CORE_CLEAN_SYMS="$WORK_DIR/core_clean.syms.txt"
SIGNER_CLEAN_SYMS="$WORK_DIR/signer_clean.syms.txt"
read_global_symbols iphoneos "$CORE_DEV_CLEAN" "$CORE_CLEAN_SYMS"
read_global_symbols iphoneos "$SIGNER_DEV_CLEAN" "$SIGNER_CLEAN_SYMS"
OVERLAP="$(comm -12 \
  <(awk 'NF >= 3 {print $NF}' "$CORE_CLEAN_SYMS" | sort -u) \
  <(awk 'NF >= 3 {print $NF}' "$SIGNER_CLEAN_SYMS" | sort -u))"
if [[ -n "$OVERLAP" ]]; then
  echo "ERROR: Global symbol overlap detected between MistakeCore and IosSigner:" >&2
  echo "$OVERLAP" >&2
  exit 1
fi
echo "[ok] Global symbol overlap = 0"

echo "==> Creating XCFrameworks"
CORE_XCFRAMEWORK="$OUT_FRAMEWORKS_DIR/MistakeCore.xcframework"
SIGNER_XCFRAMEWORK="$OUT_FRAMEWORKS_DIR/IosSigner.xcframework"
rm -rf "$CORE_XCFRAMEWORK" "$SIGNER_XCFRAMEWORK"

if [[ "$INCLUDE_SIM" -eq 1 ]]; then
  xcodebuild -create-xcframework \
    -library "$CORE_DEV_CLEAN" -headers "$CORE_HEADERS_DIR" \
    -library "$CORE_SIM_CLEAN" -headers "$CORE_HEADERS_DIR" \
    -output "$CORE_XCFRAMEWORK"
else
  xcodebuild -create-xcframework \
    -library "$CORE_DEV_CLEAN" -headers "$CORE_HEADERS_DIR" \
    -output "$CORE_XCFRAMEWORK"
fi

xcodebuild -create-xcframework \
  -library "$SIGNER_DEV_CLEAN" -headers "$SIGNER_HEADERS_DIR" \
  -output "$SIGNER_XCFRAMEWORK"

echo "==> Done:"
echo "    $OUT_SWIFT_DIR/mistake_core.swift"
echo "    $CORE_XCFRAMEWORK"
echo "    $SIGNER_XCFRAMEWORK"
