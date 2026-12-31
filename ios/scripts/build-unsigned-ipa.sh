#!/usr/bin/env bash
# Saydra Link iPadOS 0.7.0 可复现构建、协议单测与 IPA 打包脚本（适用于 macOS 14/15 + Xcode 15.4/16）
# 用法：
#   bash ios/scripts/build-unsigned-ipa.sh
# 输出：
#   ios/build/SaydraLink-iPadOS-0.7.0-unsigned.ipa （可直接通过 Windows Sideloadly / AltServer 用普通 Apple ID 侧载安装）

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IOS_DIR="${REPO_ROOT}/ios"
BUILD_DIR="${IOS_DIR}/build"

echo "[1/4] 运行 SaydraLinkCore 协议帧头、配对校验、主麦切换与口语纠错单元测试..."
swift test --package-path "${IOS_DIR}/Packages/SaydraLinkCore"

echo "[2/4] 使用 XcodeGen 生成标准 Xcode 工程 (ios/SaydraLink.xcodeproj)..."
if ! command -v xcodegen >/dev/null 2>&1; then
  echo "未检测到 xcodegen，正在通过 Homebrew 安装..."
  brew install xcodegen
fi
xcodegen generate --spec "${IOS_DIR}/project.yml" --project "${IOS_DIR}"

echo "[3/4] 编译 iPadOS arm64 Release 应用包（免证书未签名构建，适配免费 Apple ID 侧载重签）..."
rm -rf "${BUILD_DIR}"
mkdir -p "${BUILD_DIR}"

xcodebuild build \
  -project "${IOS_DIR}/SaydraLink.xcodeproj" \
  -scheme SaydraLink \
  -configuration Release \
  -destination "generic/platform=iOS" \
  -derivedDataPath "${BUILD_DIR}/DerivedData" \
  ARCHS=arm64 \
  ONLY_ACTIVE_ARCH=NO \
  CODE_SIGN_IDENTITY="" \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGNING_ALLOWED=NO \
  AD_HOC_CODE_SIGNING_ALLOWED=YES

APP_PATH="${BUILD_DIR}/DerivedData/Build/Products/Release-iphoneos/SaydraLink.app"
if [[ ! -d "${APP_PATH}" ]]; then
  echo "错误：未找到编译产物 ${APP_PATH}" >&2
  exit 1
fi

echo "[4/4] 封装标准 IPA 安装包..."
PAYLOAD_DIR="${BUILD_DIR}/ipa_stage/Payload"
mkdir -p "${PAYLOAD_DIR}"
cp -R "${APP_PATH}" "${PAYLOAD_DIR}/SaydraLink.app"

IPA_OUT="${BUILD_DIR}/SaydraLink-iPadOS-0.7.0-unsigned.ipa"
(
  cd "${BUILD_DIR}/ipa_stage"
  ditto -c -k --sequesterRsrc --keepParent Payload "${IPA_OUT}"
)

shasum -a 256 "${IPA_OUT}" | tee "${IPA_OUT}.sha256"
echo "构建完成：${IPA_OUT}"
