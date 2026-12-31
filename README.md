# Saydra Link (`v0.7.0`)

**Saydra Link** 是基于开源语音输入法 [PPory/saydra](https://github.com/PPory/saydra)（MIT License，基准版本 `v0.2.20` / commit `8f40677c22`）制作的独立增强改版，并配套原生 Android 客户端（Kotlin + Jetpack Compose）。

核心目标：让你戴着蓝牙耳机高质量听 Windows 电脑声音（A2DP，不切入蓝牙免提 HFP 模式），同时通过局域网或 **USB 数据线有线直连** 在 Windows 与多台 Android 设备（手机 + 平板）间实现**多设备同时在线协同、48kHz 高清降噪电脑通用麦克风、拍题/截图数理化公式识别直传、千问实时语音识别、鼠键自由自定义语音快捷键、学科语音输入、智能口语整理、万能剪贴板与悬浮条拖拽文件快传**。

---

## v0.7.0 更新

- Windows 新增 AI 对话，可分段收集听写、调整顺序、对照原文和整理指令，支持说“撤回上一段”和“暂停收集”。
- 优化口述纠错，支持时间、盘符和选项改口，保留未撤销的限制条件。
- Windows 首页可在在线设备之间切换主麦克风。切换时结束原设备供音，新设备由用户主动开麦。
- Android 改用底部导航和电脑端声波图标，增加 AI 草稿、收音场景和通用麦状态提示。
- 修复通用麦切页中断。可选开启短时断线恢复，仅在前台且 30 秒内重连同一已授权电脑时生效。

[iPad 客户端开发交接文档](docs/iPadOS-Handoff.md) 包含拍题分享、主麦切换和协议验收要求。iPad 客户端尚待开发。

## PR #1 复核后修改

| 改动位置 | 修改内容 | 验收方法 |
| --- | --- | --- |
| [听写清理](desktop/src/shared/speech-engine.ts)、[百炼断句](desktop/src/main/asr/bailian.ts)、[听写输出](desktop/src/main/index.ts) | 开启口语清理后，千问实时字幕与听写结果会过滤连续语气词和明确标出的呼吸声。中文分段遇到「然后」「所以」等衔接词时按需补逗号。清理后为空则结束听写。 | 关闭 AI 润色，口述「嗯，呃，先看题目，嗯，然后算一下」。对比实时字幕、最终输入和原始转写。 |
| [OCR 目标校验](desktop/src/main/focus-guard.ts) | 识别前记录输入框，返回时复核窗口和控件。目标变化或无法确认时提示手动粘贴。 | 识别过程中切换同一窗口的两个文本框，第二个文本框应保持空白。 |
| [多设备传输](desktop/src/main/lan/server.ts) | 每台设备独立跟踪文件和图片，失败时仅重试原接收设备。 | 同时发送给手机和平板，中断平板传输，手机仍应显示完成。 |
| [持续集成](.github/workflows/ci.yml) | 运行 20 套桌面自动测试和 Android 单测、Debug 编译。 | 依赖录音和外部服务的 test:pipeline 需要单独验证。 |
| [发布流程](.github/workflows/release.yml) | 标签必须匹配两端版本。从 main 手动运行默认只构建，勾选 publish 才发布。 | 检查下载链接中的版本标签与 APK 的 SHA-256。 |

正式发版需配置四个 Secrets — `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`。旧版兼容模式仅适用于原签名使用标准 Android Debug 别名和密码的情况。选择 `allow_legacy_debug_compat` 时，另需提供原始签名文件的 Secret `ANDROID_LEGACY_KEYSTORE_BASE64` 和旧版 APK 签名证书的变量 `ANDROID_LEGACY_CERT_SHA256`。证书指纹不匹配将中止构建。

## v0.6.0 全新升级亮点

1. **多设备同时在线协同（手机当麦 + 平板当学习副屏，彻底根治 `4001` 互踢死循环）**
   - 服务端重构为按 `deviceId` 索引的多设备并发会话池，支持手机与 Android 平板同时保持 TLS 1.3 WSS 长连接在线。
   - 支持在「设置 → 手机互联」中自由指定**主麦克风设备**，同时将万能剪贴板、词典同步、文件快传自动广播至所有在线设备；副设备断开绝不中断主设备正在进行的录音或通用麦克风推流。
2. **新增 USB 有线直连模式（0 丢包、<2ms 延迟、破除校园网/企业 Wi-Fi AP 隔离）**
   - 开启互联接收器时自动在 `127.0.0.1` 同端口启动伴生 TLS 1.3 回环监听（依然严格遵守绝不绑定 `0.0.0.0` 通配地址原则）。
   - 支持在电脑端**一键建立 ADB USB 端口反向转发隧道**，手机端一键切换 `USB直连(127.0.0.1)`；同时智能优先识别手机**「USB 网络共享（RNDIS）」**与 **Tailscale / ZeroTier** 异地组网网卡。
3. **电脑通用麦克风音质跃升（48kHz 高清宽频 + ADPCM 抗弱网编码 + 硬件 AEC/NS/AGC + 无爆音抖动缓冲）**
   - Android 端支持一键开启 **48kHz 高清宽频（20ms 超低延迟帧）**、**IMA-ADPCM 4:1 自同步低带宽抗弱网编码**（每帧独立预测头，丢包不串帧），并完整兼容 `v0.5.3` 的 **0ms 零延迟并行听写分流**（自动执行 3-tap 抗混叠低通抽取至 16kHz 喂给 ASR，虚拟声卡侧保持 48kHz 无损直通）。
   - Android 端集成原生硬件 **回声消除（`AcousticEchoCanceler`）**、**环境降噪（`NoiseSuppressor`）** 与 **自动增益（`AutomaticGainControl`）** 独立开关，电脑音箱外放时手机放桌面也不易产生啸叫与回声。
   - 环形抖动缓冲器（`PcmJitterBuffer` 与 `vmic-sink.worklet`）新增**软高水位微幅线性插值追帧**（吸收双端晶振时钟漂移）与 **4ms 交叉淡化（Crossfade）削峰 + 短欠载平方衰减 PLC**，彻底消除高水位跳针爆音。
4. **拍题 / 截图多模态 OCR + 高中数理化生 LaTeX 公式识别一键直传电脑**
   - 电脑端主窗口新增 **「拍题识公式」** 专页（支持一键识别剪贴板截图、拖入/选择题目图片），Android 端互传页新增 **「拍照识题直传 / 相册选题目」** 卡片。
   - 自动复用用户已配置的**阿里云百炼 API Key（`qwen-vl-plus`）**、**硅基流动（`Qwen2.5-VL`）**、**Groq Vision** 或自定义多模态服务（无需额外申请新密钥），精准提取题干、小题序号 `(1)(2)` 与数理化生公式（支持 `Markdown + LaTeX` / `纯 LaTeX` / `易读 Unicode` 三种格式，严守防幻觉不擅自解题准则），并经焦点校验直接输入电脑当前 AI 聊天框或笔记光标处。
5. **桌面录音悬浮条（Floating Bar）文件拖拽快传**
   - 直接将电脑上的任意文件拖拽到桌面悬浮条（Pill）上松手，即可秒速推送至所有在线手机/平板（基于 Electron 44 `webUtils.getPathForFile` 安全解析路径）。
6. **底层安全与工程化自动化加固**
   - 默认强制启用严格 **TLS 1.3**，补齐 Windows 防火墙放行命令中的 **`UDP 48766` 同身份发现端口规则**。
   - 建立 `shared-rules/subject-rules.json` 单一权威源自动同步机制（Gradle `preBuild` 自动同步 + `npm run check:rules` SHA-256 校验），并新增 **GitHub Actions CI/CD 工作流**（`.github/workflows/ci.yml` 与 `release.yml`）自动执行全套测试、双端打包与 `android-update.json` SHA-256 清单生成。

---

## v0.5.1 ~ v0.5.3 关键特性（全部保留）

- **通用麦与 Saydra 听写 0ms 完全并行（`v0.5.3`）**：当手机在通用麦模式持续推流（哪怕锁屏放在桌上）时，在电脑按下 `Alt` / `鼠标侧键` 即可零延迟并行分流音频进行语音听写与 AI 润色，全程不中断通用麦供音；平时不按听写键绝不调用云端识别或产生 API 费用。
- **本地数据目录与接收目录自由迁移（`v0.5.2`）**：支持将设置、配对、词典、历史与剪贴板数据一键安全迁移至 D 盘等自定义目录并自动备份原目录。
- **阿里云百炼千问实时语音识别（`qwen3-asr-flash-realtime`）、10 态远程录音同步状态机与 `WH_MOUSE_LL` 原生鼠标侧键自定义快捷键（`v0.5.1`）**。

---

## v0.5.0 核心特性（全部保留）

1. **万能剪贴板（Windows ⇄ Android）**：基于本地 SQLite + 独立图片文件缓存，支持文字/图片/链接双向同步、5 分类检索、收藏置顶、全局呼出面板（`Ctrl+Alt+V`）、Android 快捷设置磁贴与系统分享、敏感内容启发式过滤（Luhn 银行卡/密码/验证码/API Key/系统敏感标记）与暂停同步。
2. **学科语音输入模式与智能口语整理**：支持日常/数学/物理/化学/生物/智能 6 模式 × Unicode/LaTeX/Markdown 3 格式、三链路识别架构（纯本地 / 本地+大模型混合 / 多模态直出）、7 档表达风格、按前台应用自动切换规则与多层学科热词词典。
3. **12 项底层稳定性与安全加固**：Android 正式构建禁止静默回退 Debug 签名、应用内更新强校验 64 位 SHA-256、双向大文件断点续传与原文件指纹匹配校验、排他原子防并发同名覆盖与锁屏 `PARTIAL_WAKE_LOCK` 超时保护。

---

## 目录结构

```text
saydra-link/
├── .github/workflows/  # GitHub Actions 双端自动化测试 (ci.yml) 与签名发版流水线 (release.yml)
├── desktop/            # Windows 端（Electron 44 + TypeScript + Preact + sherpa-onnx SenseVoice）
├── android/            # Android 端（Kotlin + Jetpack Compose + OkHttp4 + ZXing + 硬件音频 DSP）
├── shared-rules/       # 双端单一权威学科规则库（subject-rules.json，构建自动同步至 Android assets）
├── docs/               # 架构、配对使用说明与各版本测试验收记录
├── LICENSE             # MIT 许可证（完整保留原作者 PPory 版权声明）
└── UPSTREAM.md         # 上游基准版本、参考开源项目致谢与改动说明
```

---

## 从源码构建与测试

### 1. 准备本地 SenseVoice 模型（Windows 离线识别，可选）
下载上游 [sherpa-onnx SenseVoice int8 模型](https://github.com/k2-fsa/sherpa-onnx/releases)（`sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09`），将 `model.int8.onnx` 与 `tokens.txt` 放入：

```text
desktop/data/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09/
```

### 2. 构建与测试桌面端（Node.js 22.15+ / 24+）

```bash
cd desktop
npm install
npm run sync:rules
npm run check:rules
npm run typecheck
npm run test:conversation
npm run test:v060
npm run test:v051
npm run test:v050
npm run test:lan
npm run test:hotkey
npm run test:bailian
npm run test:paste
npm run test:db
npm run dist
```

### 3. 构建与测试 Android 端（JDK 17 + Android SDK 34）

```bash
cd android
./gradlew testDebugUnitTest
# 使用正式 keystore.properties 构建（preBuild 会自动同步 shared-rules/subject-rules.json）：
./gradlew assembleRelease
# 仅在需要兼容老版本（v0.3.0~v0.4.x）开发签名原地覆盖安装时显式启用：
./gradlew -PallowDebugReleaseSigning=true assembleRelease
```

---

## 虚拟音频驱动说明（电脑通用麦克风模式）

「电脑通用麦克风」模式需要一块 Windows 合法数字签名的虚拟音频线驱动，推荐使用 **VB-CABLE**：
- **官方来源**：[https://vb-audio.com/Cable/](https://vb-audio.com/Cable/)
- **许可说明**：VB-CABLE 为 VB-Audio 捐赠软件，本仓库与发行包不私自打包、不集成该驱动，请用户自行从官网下载安装。

---

## 开源协议与致谢

- 本项目基于 [PPory/saydra](https://github.com/PPory/saydra)（commit `8f40677c22` / `v0.2.20`）衍生开发，遵循 **MIT License**（详见 [LICENSE](./LICENSE) 与 [UPSTREAM.md](./UPSTREAM.md)），完整保留原作者版权与许可声明。
- 语音识别三链路架构、防幻觉提示词隔离、多层热词能力矩阵与独立评测方法参考了开源项目 [zephyr4123/speakmore](https://github.com/zephyr4123/speakmore)（MIT License），仅学习其公开架构设计与开源实践，未嵌入或依赖任何私有云端服务。
- 无广告、无会员、无登录系统、不依赖 WO Mic。
