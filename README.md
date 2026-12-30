# Saydra Link

**Saydra Link** 是基于开源语音输入法 [PPory/saydra](https://github.com/PPory/saydra)（MIT License，基准版本 `v0.2.20` / commit `8f40677c22`）制作的独立改版，并配套原生 Android 客户端（Kotlin + Jetpack Compose）。

核心目标：让你戴着蓝牙耳机高质量听 Windows 电脑声音（A2DP，不切入蓝牙免提 HFP 模式），同时用 Android 手机通过同一局域网实现**实时语音听写**、**电脑通用系统麦克风**与**手机传文字**。

---

## 核心特性

1. **三模式语音互联 + 剪贴板与文件双向互传，共用一次配对**
   - **模式一 · 手机麦克风（Saydra 听写）**：手机实体麦克风采集 `16 kHz / 16-bit LE / Mono` PCM 经局域网实时传给 Windows Saydra Link，本机 SenseVoice 实时出字幕、停止后自动写入锁定输入框（绝不模拟 `Enter`；焦点变化或无法确认原输入框时转手动复制）。
   - **模式二 · 电脑通用麦克风（Windows 系统麦克风）**：通过独立低延迟环形抖动缓冲将手机声音输出到指定的虚拟音频线播放端（如官方数字签名版 VB-CABLE 的 `CABLE Input`），供游戏、Discord、会议软件和录音机选用 `CABLE Output`；绝不触发 Saydra 识别、润色或粘贴，支持 Android 前台服务锁屏收音与通知栏一键停止。
   - **模式三 · 传文字**：手机端语音听写/键盘编辑多行文本（完整保留中文、英文、数字、`X²`/`S²`、负号与换行），仅发送纯文本，不发送音频，断线保留草稿且幂等防重贴。
   - **剪贴板与互传（无安卓输入法）**：复用已配对局域网加密连接，支持电脑复制文字与截图自动推送手机（手机一键复制去微信粘贴、图片预览/保存相册/分享到微信）、手机「从剪贴板发送」与系统相册/文件管理器「分享 → Saydra Link」直传电脑，以及图片/PDF/ZIP 双向流式文件传输（实时进度、失败重试、同名文件自动编号不覆盖）。
2. **独立应用内更新与加密数据迁移**
   - Windows 安装版与 Android 端均直接从 Saydra Link 独立 HTTPS 发布源（`wheux/saydra-link` GitHub Releases）检查、校验并下载新版本；Windows「重启更新」保持原 D 盘安装目录，Android 下载后交由系统确认安装；升级保留配对、草稿、历史、词典与模型设置；录音或传文件期间自动延后安装。
   - Android 端内置 PBKDF2-HMAC-SHA256 + AES-256-GCM 加密迁移包，换正式签名或换机重装后导入即可免重新扫码恢复。
3. **保留原版大模型配置与可选 AI 润色**
   - 完整保留原版 Saydra「设置 → 模型服务」的全部大模型配置（Groq、阿里云百炼、硅基流动、DeepSeek、通义千问、Kimi、自定义 OpenAI 兼容服务等）。
   - 「手机麦克风」与「传文字」均支持按需切换 **「原样输出（默认）」** 或 **「AI 润色」**；润色专注清理口头禅与补全标点，严格保留题号、数字、数学公式与否定词；未配置模型或润色失败时自动降级输出原文。
3. **局域网安全与稳定连接**
   - **TLS 1.3（HTTPS + WSS）+ 服务端证书 SHA-256 指纹钉扎**，120 秒短时一次性配对码（5 次输错作废），256-bit 设备 Token（服务端仅存哈希，随时可撤销并立即踢下线）。
   - 局域网接收器**默认关闭**，开启后仅在用户选定的单一本地 IPv4 网卡上监听（严禁 `0.0.0.0` 通配）。
   - 记住电脑与自动重连：三态解耦、回前台与 Wi-Fi 恢复自动重连（不自动开麦）、支持局域网 UDP 同身份发现（应对 DHCP 换 IP）与手动更新地址复用原授权、内置脱敏诊断日志。
4. **完全隔离原装 Saydra**
   - 独立应用标识 `local.saydra.link`、独立数据库 `saydra-link.db`、支持 D 盘安装与免安装便携模式（同目录 `portable.flag`），不覆盖现有 Saydra `0.2.20` 任何数据。

---

## 目录结构

```text
saydra-link/
├── desktop/        # Windows 端（Electron + TypeScript + Preact + sherpa-onnx SenseVoice）
├── android/        # Android 端（Kotlin + Jetpack Compose + OkHttp4 + ZXing）
├── docs/           # 架构、配对使用说明与测试验收记录
├── LICENSE         # MIT 许可证（完整保留原作者 PPory 版权声明）
└── UPSTREAM.md     # 上游基准版本、提交记录与改动说明
```

---

## 从源码构建

### 1. 准备本地 SenseVoice 模型（Windows 离线识别）
因模型体积超过 GitHub 单文件限制（~230 MB），仓库未直接包含模型权重。请下载上游 [sherpa-onnx SenseVoice int8 模型](https://github.com/k2-fsa/sherpa-onnx/releases)（`sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09`），将 `model.int8.onnx` 与 `tokens.txt` 放入：

```text
desktop/data/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09/
```

### 2. 构建 Windows 端（Node.js 20+）

```bash
cd desktop
npm install
npm run typecheck
npm run test:lan
npm run test:paste
npm run dist
```

### 3. 构建 Android 端（JDK 17 + Android SDK 34）

```bash
cd android
./gradlew testDebugUnitTest assembleRelease
```

---

## 虚拟音频驱动说明（电脑通用麦克风模式）

「电脑通用麦克风」模式需要一块 Windows 合法数字签名的虚拟音频线驱动，推荐使用 **VB-CABLE**：
- **官方来源**：[https://vb-audio.com/Cable/](https://vb-audio.com/Cable/)（`www.vb-cable.com`）
- **许可说明**：VB-CABLE 为 VB-Audio 捐赠软件（Donationware），**本仓库与发行包不打包、不集成该驱动**，请用户自行从官网下载安装；安装/卸载均使用官方安装程序完成。

---

## 开源协议与致谢

- 本项目基于 [PPory/saydra](https://github.com/PPory/saydra)（commit `8f40677c22` / `v0.2.20`）衍生开发，遵循 **MIT License**（详见 [LICENSE](./LICENSE) 与 [UPSTREAM.md](./UPSTREAM.md)），完整保留原作者版权与许可声明。
- 无广告 SDK、无账号门槛、不依赖 WO Mic。
- 虚拟音频线引导、抖动缓冲与指定端点设计参考了开源社区实践（未复制任何 GPL 代码）。
