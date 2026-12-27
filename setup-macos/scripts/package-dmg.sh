#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${MACOS_DIR}/.." && pwd)"
RUST_DIR="${REPO_ROOT}/rust/setup-core"

VERSION="${VERSION:-$(sed -nE 's/^version = "([^"]+)"/\1/p' "${RUST_DIR}/Cargo.toml" | head -n1)}"
APP_NAME="MistakeBook Setup"
BUNDLE_ID="com.huangrichy.mistakebook.setup"
OUT_DIR="${OUT_DIR:-${MACOS_DIR}/dist}"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "${WORK_DIR}"' EXIT

echo "==> Building universal libsetup_core.dylib (v${VERSION})..."
(
  cd "${RUST_DIR}"
  cargo build --release --target aarch64-apple-darwin
  cargo build --release --target x86_64-apple-darwin
)

mkdir -p "${MACOS_DIR}/lib" "${OUT_DIR}"
UNIVERSAL_DYLIB="${MACOS_DIR}/lib/libsetup_core.dylib"
lipo -create \
  "${RUST_DIR}/target/aarch64-apple-darwin/release/libsetup_core.dylib" \
  "${RUST_DIR}/target/x86_64-apple-darwin/release/libsetup_core.dylib" \
  -output "${UNIVERSAL_DYLIB}"
install_name_tool -id "@rpath/libsetup_core.dylib" "${UNIVERSAL_DYLIB}"

echo "==> Building Universal SwiftUI executable (arm64 + x86_64)..."
(
  cd "${MACOS_DIR}"
  swift build -c release --arch arm64 --arch x86_64
)

BIN_PATH="${MACOS_DIR}/.build/apple/Products/Release/MistakeBookSetup"
if [[ ! -f "${BIN_PATH}" ]]; then
  BIN_PATH="$(find "${MACOS_DIR}/.build" -type f -name 'MistakeBookSetup' -path '*/release/*' -print -quit)"
fi

APP_BUNDLE="${WORK_DIR}/${APP_NAME}.app"
mkdir -p \
  "${APP_BUNDLE}/Contents/MacOS" \
  "${APP_BUNDLE}/Contents/Frameworks" \
  "${APP_BUNDLE}/Contents/Resources"

cp "${BIN_PATH}" "${APP_BUNDLE}/Contents/MacOS/MistakeBookSetup"
cp "${UNIVERSAL_DYLIB}" "${APP_BUNDLE}/Contents/Frameworks/libsetup_core.dylib"
cp "${MACOS_DIR}/Resources/AppIcon.icns" "${APP_BUNDLE}/Contents/Resources/AppIcon.icns"

cat > "${APP_BUNDLE}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>错题本安装助手</string>
  <key>CFBundleExecutable</key>
  <string>MistakeBookSetup</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSLocalNetworkUsageDescription</key>
  <string>用于通过局域网 Wi-Fi 连接已配对的 iPhone 进行无线续签与自动备份。</string>
</dict>
</plist>
PLIST

echo "==> Ad-hoc signing universal .app bundle..."
codesign --force --deep --sign - "${APP_BUNDLE}"
lipo -info "${APP_BUNDLE}/Contents/MacOS/MistakeBookSetup"
lipo -info "${APP_BUNDLE}/Contents/Frameworks/libsetup_core.dylib"

STAGE_DIR="${WORK_DIR}/dmg-stage"
mkdir -p "${STAGE_DIR}"
cp -R "${APP_BUNDLE}" "${STAGE_DIR}/"
ln -s /Applications "${STAGE_DIR}/Applications"

DMG_NAME="MistakeBook-Setup-v${VERSION}-macOS-universal.dmg"
DMG_PATH="${OUT_DIR}/${DMG_NAME}"
rm -f "${DMG_PATH}"
echo "==> Creating DMG: ${DMG_PATH}"
hdiutil create \
  -volname "MistakeBook Setup v${VERSION}" \
  -srcfolder "${STAGE_DIR}" \
  -ov \
  -format UDZO \
  "${DMG_PATH}"

ls -lh "${DMG_PATH}"
