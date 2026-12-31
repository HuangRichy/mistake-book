#!/usr/bin/env bash
set -euo pipefail

# Stage official, checksum-verified ONNX Runtime 1.30.0 local CocoaPods (`onnxruntime-c` and `onnxruntime-objc`)
# into `ios-native/VendorPods/`. This avoids the broken `download.onnxruntime.ai` CDN (microsoft/onnxruntime#34408)
# while staying 100% on official Microsoft-signed artifacts (NuGet `Microsoft.ML.OnnxRuntime` + GitHub `v1.30.0`).
#
# Never references the private `microsoft/onnxruntime-swift-package-manager` repository and never disables TLS checks.

ORT_VERSION="1.30.0"
NUGET_URL="https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/${ORT_VERSION}/microsoft.ml.onnxruntime.${ORT_VERSION}.nupkg"
NUGET_SHA256="30df119bd9164eaa187666d93147448fdd4a9a1a3caf83f1505daf7af2d1c5d2"
GITHUB_REPO="https://github.com/microsoft/onnxruntime.git"
GITHUB_TAG="v${ORT_VERSION}"
GITHUB_COMMIT="f2c39fe2f838cf35ce7da92824f5a5e3ee6e88a7"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
VENDOR_DIR="$REPO_ROOT/ios-native/VendorPods"
MARKER_FILE="$VENDOR_DIR/.prepared-stamp"
EXPECTED_STAMP="${ORT_VERSION}:${NUGET_SHA256}:${GITHUB_COMMIT}"

C_POD_DIR="$VENDOR_DIR/onnxruntime-c"
OBJC_POD_DIR="$VENDOR_DIR/onnxruntime-objc"

if [[ -f "$MARKER_FILE" ]] \
  && [[ "$(cat "$MARKER_FILE")" == "$EXPECTED_STAMP" ]] \
  && [[ -f "$C_POD_DIR/onnxruntime-c.podspec" ]] \
  && [[ -d "$C_POD_DIR/onnxruntime.xcframework" ]] \
  && [[ -f "$OBJC_POD_DIR/onnxruntime-objc.podspec" ]] \
  && [[ -d "$OBJC_POD_DIR/objectivec" ]]; then
  echo "==> ONNX Runtime ${ORT_VERSION} local pods already prepared and verified"
  exit 0
fi

for cmd in curl unzip git; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: Required tool not found in PATH: $cmd" >&2
    exit 1
  fi
done

compute_sha256() {
  local file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  else
    echo "ERROR: Neither shasum nor sha256sum is available" >&2
    exit 1
  fi
}

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mistake-ort-pods.XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

rm -rf "$VENDOR_DIR"
mkdir -p "$C_POD_DIR/Headers" "$OBJC_POD_DIR"

# 1. Fetch & SHA-256 verify official Microsoft.ML.OnnxRuntime NuGet package for onnxruntime-c
NUPKG_PATH="$WORK_DIR/microsoft.ml.onnxruntime.${ORT_VERSION}.nupkg"
echo "==> Downloading official Microsoft.ML.OnnxRuntime ${ORT_VERSION} from NuGet"
curl -fSL --retry 3 --retry-delay 2 -o "$NUPKG_PATH" "$NUGET_URL"

ACTUAL_SHA256="$(compute_sha256 "$NUPKG_PATH" | tr '[:upper:]' '[:lower:]')"
if [[ "$ACTUAL_SHA256" != "$NUGET_SHA256" ]]; then
  echo "ERROR: NuGet SHA-256 mismatch for ${NUPKG_PATH}" >&2
  echo "  expected: ${NUGET_SHA256}" >&2
  echo "  actual:   ${ACTUAL_SHA256}" >&2
  exit 1
fi
echo "[ok] Verified NuGet SHA-256: ${ACTUAL_SHA256}"

echo "==> Extracting onnxruntime.xcframework and headers"
unzip -q "$NUPKG_PATH" "runtimes/ios/native/onnxruntime.xcframework.zip" "LICENSE" -d "$WORK_DIR/nupkg"
unzip -q "$WORK_DIR/nupkg/runtimes/ios/native/onnxruntime.xcframework.zip" -d "$C_POD_DIR"
cp "$WORK_DIR/nupkg/LICENSE" "$C_POD_DIR/LICENSE"

XCF_HEADERS="$C_POD_DIR/onnxruntime.xcframework/ios-arm64/onnxruntime.framework/Headers"
if [[ ! -d "$XCF_HEADERS" ]]; then
  echo "ERROR: Missing expected headers directory: $XCF_HEADERS" >&2
  exit 1
fi
cp "$XCF_HEADERS"/*.h "$C_POD_DIR/Headers/"

cat > "$C_POD_DIR/onnxruntime-c.podspec" <<EOF
Pod::Spec.new do |s|
  s.name                  = 'onnxruntime-c'
  s.version               = '${ORT_VERSION}'
  s.summary               = 'ONNX Runtime C/C++ Pod (official NuGet xcframework)'
  s.homepage              = 'https://github.com/microsoft/onnxruntime'
  s.license               = { :type => 'MIT', :file => 'LICENSE' }
  s.author                = { 'ONNX Runtime' => 'onnxruntime@microsoft.com' }
  s.source                = { :http => '${NUGET_URL}' }
  s.ios.deployment_target = '15.1'
  s.source_files          = 'Headers/*.h'
  s.public_header_files   = 'Headers/*.h'
  s.vendored_frameworks   = 'onnxruntime.xcframework'
  s.libraries             = 'c++'
  s.preserve_paths        = ['LICENSE']
  s.pod_target_xcconfig   = {
    'OTHER_CPLUSPLUSFLAGS' => '-fvisibility=hidden -fvisibility-inlines-hidden'
  }
end
EOF

# 2. Sparse-clone & commit-verify official microsoft/onnxruntime v1.30.0 for onnxruntime-objc
ORT_GIT_DIR="$WORK_DIR/onnxruntime-src"
echo "==> Fetching official microsoft/onnxruntime ${GITHUB_TAG} (objectivec + LICENSE)"
git clone --depth 1 --filter=blob:none --sparse --branch "$GITHUB_TAG" "$GITHUB_REPO" "$ORT_GIT_DIR"
(
  cd "$ORT_GIT_DIR"
  git sparse-checkout set objectivec
  ACTUAL_COMMIT="$(git rev-parse HEAD)"
  if [[ "$ACTUAL_COMMIT" != "$GITHUB_COMMIT" ]]; then
    echo "ERROR: microsoft/onnxruntime commit mismatch for ${GITHUB_TAG}" >&2
    echo "  expected: ${GITHUB_COMMIT}" >&2
    echo "  actual:   ${ACTUAL_COMMIT}" >&2
    exit 1
  fi
  echo "[ok] Verified GitHub tag ${GITHUB_TAG} commit: ${ACTUAL_COMMIT}"
)

cp -R "$ORT_GIT_DIR/objectivec" "$OBJC_POD_DIR/objectivec"
cp "$ORT_GIT_DIR/LICENSE" "$OBJC_POD_DIR/LICENSE"

cat > "$OBJC_POD_DIR/onnxruntime-objc.podspec" <<EOF
Pod::Spec.new do |s|
  s.name                  = 'onnxruntime-objc'
  s.version               = '${ORT_VERSION}'
  s.summary               = 'ONNX Runtime Objective-C Pod (official GitHub v${ORT_VERSION})'
  s.homepage              = 'https://github.com/microsoft/onnxruntime'
  s.license               = { :type => 'MIT', :file => 'LICENSE' }
  s.author                = { 'ONNX Runtime' => 'onnxruntime@microsoft.com' }
  s.source                = { :git => '${GITHUB_REPO}', :tag => '${GITHUB_TAG}' }
  s.ios.deployment_target = '15.1'
  s.static_framework      = true
  s.default_subspecs      = 'Core'
  s.preserve_paths        = ['LICENSE']

  s.subspec 'Core' do |core|
    core.dependency 'onnxruntime-c', '${ORT_VERSION}'
    core.requires_arc = true
    core.compiler_flags = [
      '-std=c++17',
      '-fobjc-arc-exceptions',
      '-Wall',
      '-Wextra'
    ]
    core.pod_target_xcconfig = {
      'HEADER_SEARCH_PATHS' => '"\${PODS_TARGET_SRCROOT}/objectivec"',
      'OTHER_CPLUSPLUSFLAGS' => '-fvisibility=hidden -fvisibility-inlines-hidden'
    }
    core.public_header_files = [
      'objectivec/include/ort_enums.h',
      'objectivec/include/ort_value.h',
      'objectivec/include/ort_env.h',
      'objectivec/include/ort_coreml_execution_provider.h',
      'objectivec/include/ort_xnnpack_execution_provider.h',
      'objectivec/include/ort_custom_op_registration.h',
      'objectivec/include/ort_session.h',
      'objectivec/include/onnxruntime.h'
    ]
    core.source_files = [
      'objectivec/include/ort_coreml_execution_provider.h',
      'objectivec/cxx_utils.h',
      'objectivec/ort_value_internal.h',
      'objectivec/ort_enums.mm',
      'objectivec/include/ort_custom_op_registration.h',
      'objectivec/error_utils.mm',
      'objectivec/include/ort_session.h',
      'objectivec/cxx_api.h',
      'objectivec/ort_enums_internal.h',
      'objectivec/include/ort_enums.h',
      'objectivec/ort_session_internal.h',
      'objectivec/ort_session.mm',
      'objectivec/ort_value.mm',
      'objectivec/ort_coreml_execution_provider.mm',
      'objectivec/ort_xnnpack_execution_provider.mm',
      'objectivec/ort_env.mm',
      'objectivec/error_utils.h',
      'objectivec/include/ort_env.h',
      'objectivec/include/ort_value.h',
      'objectivec/include/ort_xnnpack_execution_provider.h',
      'objectivec/assert_arc_enabled.mm',
      'objectivec/ort_env_internal.h',
      'objectivec/cxx_utils.mm',
      'objectivec/include/onnxruntime.h'
    ]
  end
end
EOF

printf '%s\n' "$EXPECTED_STAMP" > "$MARKER_FILE"
echo "==> Prepared ONNX Runtime ${ORT_VERSION} local pods in $VENDOR_DIR"
