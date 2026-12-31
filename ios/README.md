# Saydra Link · iPadOS 客户端 (`v0.7.0`)

面向 **iPad Pro 2022（兼容 iPadOS 17.0 及以上，含 iPadOS 18 / 26+）** 设计的原生 SwiftUI 客户端，严格按 [docs/iPadOS-Handoff.md](../docs/iPadOS-Handoff.md) 规格实现。

## 功能与架构一览

1. **拍题与分享（首要交付，零电脑/零局域网依赖）**
   - 支持 **VisionKit 多页文档扫描相机**（自动裁边、透视校正、去阴影、手动四角改框）、**普通彩色相机拍照**、**系统相册多选**、**文件导入**、**剪贴板粘贴截图**与**分屏拖拽导入**。
   - **完整保留红笔批改与铅笔演算痕迹**：每页独立持久化非破坏性旋转、可随时撤销的柔和去阴影增强（绝不二值化抹除红笔）、**单题框选裁剪**与 **Apple Pencil (`PencilKit`) 批注**。
   - **隐私脱敏与草稿保护**：本地草稿沙盒标记 `isExcludedFromBackup`；导出分享副本通过 `ImageIO` 纯净重编码，**彻底去除 GPS 与拍摄设备 EXIF 元数据**；取消分享、切后台或重启均完整保留草稿。
   - 内置 **5 套可编辑学习模板**（默认「检查我的过程」）、分段补充口述（通用麦供音中自动禁止第二路录音抢占）、可选本机 Vision 文字识别（低置信度自动标「待辨认」）及需用户显式确认的可选电脑公式 OCR（HTTPS 12 MiB 边界，`preview_only`）。
   - **iPad 精准锚定系统分享面板**（`UIActivityViewController` 传图片文件 URL 数组 + 问题文本供选 Orca / ChatGPT），同时内置「复制问题＋只分享图片」「仅复制问题」「存入文件」及跨分屏窗口直接拖拽兜底。

2. **电脑通用麦克风（48 kHz 单声道 20ms 低延迟 PCM + 双设备协同）**
   - App 级独立持有 `LanConnectionManager` 与 `SystemMicController`，**所有页面顶部常驻供音/静音控制横幅**；切换页面、分屏或打开分享面板绝不关闭通用麦（不在任何 SwiftUI `onDisappear` 中销毁音频）。
   - **定向主机 TLS 叶证书 DER SHA-256 指纹钉扎**：支持 iPad 摄像头直接扫电脑二维码（**不依赖 iPhone**）、手动 8 位短码（`A1B2-C3D4`）核验配对及换 IP 同证书+`serverId` 核验；凭据仅存本机 Keychain（`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`）。
   - 严格遵循 `mode.state` → `audio.start` → 等待匹配 `sessionId` 的 `audio.ack(recording)` → 推流 1944 字节二进制帧（24 字节头 + 1920 字节 PCM16LE，音频线程无阻塞入有界队列、拥塞丢旧帧）时序。
   - 完整支持与 Android 手机同时在线、电脑首页主麦切换 `primary_changed` 回执释放（不自动抢回，且忽略旧会话迟到回执）、主动停止先关本地采集零尾音、可选「前台 30 秒短断自动恢复供音」（默认关闭）以及 `UIBackgroundModes: [audio]` 原生后台音频。

3. **分段 AI 草稿与文字直传**
   - 支持按「要求 / 背景 / 限制 / 验收 / 问题」分段收集、排序、撤销、口述口令（「撤回上一段」「暂停收集」）、原文对照及手改预览保护。
   - 与桌面端共享 `shared-rules/subject-rules.json`，支持时间、盘符、选项、题号、星期改口纠错，并严格保护正常否定（「这个结论不对，所以选 B」「不是 A 而是 B」）、基因型 `AA`、数值 `11` / `-3.2`。
   - 支持「直接提问」「先讨论」「交给 Codex」三种整理模板，确认后一键复制、系统分享或经 `text.send`（未改稿复用同一 `msgId` 防重）发往已连接电脑。

---

## 目录结构

```text
ios/
├── project.yml                      # XcodeGen 工程定义（iPadOS 17.0+, Swift 5）
├── scripts/
│   └── build-unsigned-ipa.sh        # 一键运行协议单测、生成 .xcodeproj 并打包未签名 IPA
├── Packages/
│   └── SaydraLinkCore/              # 核心协议帧编解码、二维码与指纹校验、主麦状态机、口语纠错引擎与单测
└── SaydraLinkApp/
    ├── Resources/                   # Info.plist + Assets.xcassets（1024x1024 不透明白底声波图标）
    ├── Sources/
    │   ├── App/                     # SaydraLinkApp、AppEnvironment、自适应 NavigationSplitView、主题
    │   ├── Capture/                 # 拍题工作区、VisionKit 扫描、框选与 Pencil 批注、脱敏导出、锚定分享
    │   ├── Draft/                   # 分段 AI 草稿工作区与状态仓库
    │   ├── Mic/                     # 通用麦专页与全局顶部常驻供音横幅
    │   ├── Services/                # TLS 叶证书钉扎、Keychain、WSS 连接管理、48kHz 采集管线、脱敏诊断
    │   └── Settings/                # iPad 摄像头扫码/手动配对、换 IP 核验、授权管理与隐私诊断页
    └── Tests/                       # App 级导出图片 GPS/EXIF 剥离校验单测
```

---

## 构建、测试与安装到 iPad Pro 真机

### 方式一：只有 Windows 电脑（通过 GitHub Actions 云端打包 + Sideloadly 免费侧载）

1. 将本仓库推送到 GitHub 后，工作流 [`.github/workflows/ios-ipad.yml`](../.github/workflows/ios-ipad.yml) 会在 `macos-15` (Xcode 16) 上自动运行 `swift test`、iPad Simulator 编译测试，并产出 **`SaydraLink-iPadOS-0.7.0-unsigned.ipa`** 构建产物（Artifact）。
2. 从 GitHub Actions 页面下载 `saydra-link-ipados-0.7.0-ipa` 解压得到 `SaydraLink-iPadOS-0.7.0-unsigned.ipa`。
3. 在 Windows 电脑安装 [Sideloadly](https://sideloadly.io/)（及 Apple 官方非商店版 iTunes / iCloud 驱动），用 USB-C 数据线连接 iPad Pro：
   - 将 `SaydraLink-iPadOS-0.7.0-unsigned.ipa` 拖入 Sideloadly；
   - 输入你自己的普通免费 Apple ID（无需付费 688 元开发者账号），点击 **Start** 即可自动完成本机签名并安装到 iPad；
   - 首次安装后在 iPad 打开 **「设置 → 通用 → VPN 与设备管理」** 信任你的开发者应用，并在 **「设置 → 隐私与安全性 → 开发者模式」** 开启开发者模式。

### 方式二：在 macOS + Xcode 15/16 本地编译与真机调试

```bash
# 1. 运行核心协议、帧头向量与口语纠错单测
swift test --package-path ios/Packages/SaydraLinkCore

# 2. 生成 Xcode 工程并一键打出未签名 IPA
brew install xcodegen
bash ios/scripts/build-unsigned-ipa.sh

# 3. 或直接在 Xcode 中打开连接 iPad Pro 真机配置 Team 签名运行
open ios/SaydraLink.xcodeproj
```

### Windows 本机与桌面服务端跨端协议联调验证

```bash
cd desktop
npm run sync:rules
npm run check:rules
npm run test:conversation
npx tsx scripts/test-ipad-interop.ts
```

---

## 当前验证状态与待真机确认项

- **已通过自动化验证**：
  - Windows 0.7.0 `LanBridgeServer` 跨端字节级联调（`desktop/scripts/test-ipad-interop.ts`）：iPad 独立配对、与 Android 同时在线、`seq=0` 24 字节帧头向量 `53 4c 01 00 ...`、50 帧 48kHz 静音（48,000 采样 = 1s）、双设备主麦双向切换 `primary_changed`、换 IP 证书+`serverId` 核验、`text.send` `msgId` 幂等、HTTPS 12 MiB 可选电脑公式 OCR (`preview_only`)、明确撤销 `4003` / `403 revoked`。
  - Windows / Android / iPadOS 三端 `subject-rules.json` SHA-256 一致性校验与口语改口纠错测试。
- **待 iPad Pro 真机首次装机后实测记录（无实机证据前按规格标记为待验证）**：
  - [ ] 待验证：实机上所安装的 **Orca** 与 **ChatGPT** 当前版本在系统分享面板中对「多图 URL + 文本」混合载荷的接收表现与图片顺序（若某版本只收图片，直接使用界面内置的「复制问题＋只分享图片」或分屏拖拽）。
  - [ ] 待验证：iPad Pro 锁屏状态下后台持续供音时长及蓝牙/USB-C 声卡热插拔路由表现。
  - [ ] 待验证：来电 / FaceTime 系统音频打断后的真机释放日志摘要。
