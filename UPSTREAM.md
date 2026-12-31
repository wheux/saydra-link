# 上游溯源与许可说明 (UPSTREAM)

本项目 **Saydra Link** 基于开源项目 [PPory/saydra](https://github.com/PPory/saydra) 的独立改版构建，并保留原项目 MIT 许可证（见根目录 `LICENSE` 与 `desktop/LICENSE`）。

## 上游基准信息

- **上游仓库**：`https://github.com/PPory/saydra`
- **基准版本**：`v0.2.20`
- **基准提交（Commit SHA）**：`8f40677c22`（提交日期：`2026-12-04T14:28:38Z`，提交说明：`Saydra 0.2.20`）
- **开源协议**：MIT License

## 本改版独立隔离与主要新增内容

1. **应用与数据彻底隔离**
   - 独立包名 `saydra-link`、产品名 `Saydra Link`、应用标识 `local.saydra.link`、数据库 `saydra-link.db`。
   - 移除旧版 `REATypeless` 目录重定向逻辑，默认关闭指向 `PPory/saydra` 的自动更新。
   - 支持 NSIS 安装到 D 盘以及绿色免安装便携模式（同目录 `portable.flag` -> `data\`），不覆盖现有 Saydra `0.2.20` 的任何设置、词典、历史或密钥。
2. **手机麦克风（局域网）与双模式互联**
   - 新增基于 TLS 1.3（HTTPS + WSS）与服务端证书 SHA-256 指纹钉扎的局域网服务（`desktop/src/main/lan/*`）。
   - 支持短时过期配对码（120 秒、5 次错码锁定）、扫码/手动配对、设备授权管理与即时撤销。
   - 在「设置 → 音频 → 麦克风」新增「手机麦克风（局域网）」，零本地录音设备占用，避免蓝牙耳机进入 HFP 免提模式。
   - 支持同一已配对连接在「手机麦克风」与「传文字」双模式间自由切换。
   - 默认支持纯本机 SenseVoice 离线识别，云端识别与云端润色列为显式可选项并清晰标注数据流向；手机音频默认仅驻留内存、不落盘。
3. **目标焦点校验与幂等防误贴**
   - 扩展 `win-helper.ps1` 增加 `hwnd` 与 `runtimeId`；录音开始快照目标控件，粘贴前复核焦点与可编辑性，焦点变更或不可编辑时展示全文并提供手动复制；全流程绝不模拟 `Enter`。
4. **配套原生 Android App（`android/`）**
   - Kotlin + Jetpack Compose 实现双模式切换、实体麦克风 16 kHz PCM 实时推流、系统语音听写与可编辑草稿发送。

## v0.3.0-link.2 / Android v0.2.0 更新记录

1. **记住电脑与自动重连加固（阶段一）**
   - Windows 端 `lan-cert.json` 持久化稳定 `serverId`；`lan-devices.json` 升级为 v2 结构，记录主动撤销列表，握手精准区分 `HTTP 403 + X-Saydra-Auth-Reason: revoked`（明确撤销）与非明确撤销 `401`。
   - 新增局域网 UDP 同身份发现（端口 `48766`，仅当接收器开启且证书指纹匹配时响应），配合 Android 端自动搜索与手动「改地址（复用原授权）」应对 DHCP 变更电脑 IP。
   - Android 端彻底解耦「已授权电脑」「当前网络连接」「当前采集」三套状态；监听 `ON_START` 回前台与 `ConnectivityManager` Wi-Fi 恢复自动重连（只恢复连接，不自动开麦，不丢草稿），内置脱敏诊断日志。
2. **电脑通用麦克风第三模式（阶段二）**
   - 新增「电脑通用麦克风（Windows 系统麦克风）」模式，三模式共用一次配对，独立 `purpose: 'system_mic'` 音频通路，绝不触发 Saydra 识别、剪贴板或粘贴。
   - Windows 端采用独立原创 TypeScript + Chromium `AudioContext.setSinkId` + `AudioWorklet` 低延迟环形抖动缓冲器（`src/shared/jitter-buffer.ts`, `vmic-sink.worklet.ts`, `vmic-player.ts`），将 16 kHz PCM 定向路由到用户选定的虚拟播放端（如官方数字签名版 VB-CABLE 的 `CABLE Input`），绝不自动修改 Windows 默认设备；停止/切模式/断线/撤销授权时立刻清空缓冲恢复静音。
   - Android 端新增 `SystemMicForegroundService`（`foregroundServiceType="microphone"`）与常驻可见通知栏停止按钮，支持通用麦克风锁屏/切后台持续供音。
   - 合法合规声明：不私自打包或再分发 VB-CABLE 驱动（仅提供官方页 `https://vb-audio.com/Cable/` 引导与端点检测）；未复制任何 GPL 代码，不接广告 SDK，不依赖 WO Mic。


## v0.5.0 更新记录与开源技术参考致谢

1. **万能剪贴板与学科语音输入模式**
   - 双端建立基于本地 SQLite + 独立图片文件缓存的万能剪贴板系统，配备敏感内容识别、系统敏感标记尊重、应用黑名单、临时暂停与合规快捷入口（Windows 全局快捷键、Android 快捷设置磁贴/通知栏入口/系统分享/可选悬浮窗）。
   - 双端共享学科规则库 `shared-rules/subject-rules.json`，支持 6 学科（日常/数学/物理/化学/生物/智能）× 3 输出格式（Unicode/LaTeX/Markdown）、智能口语清理/去重/口误修正/自动排版、7 档个人风格、按前台应用自动切换规则与选中文字语音编辑。
2. **三链路语音架构与 Speakmore（MIT License）参考致谢**
   - 参考开源项目 [zephyr4123/speakmore](https://github.com/zephyr4123/speakmore)（MIT License）的公开源码与评测文档，吸收其三链路识别思想、不设 `temperature=0`、`<无人声>` 防静音幻觉、`<原文>` 标签隔离、多层热词能力矩阵与独立基准评测框架，结合 Saydra Link 自身跨设备与高中学科场景重新独立实现。
   - 严格遵守 MIT 许可证，未依赖任何第三方私有服务、账号或未公开接口。
3. **12 项源码稳定性与安全加固**
   - 完成 Android 正式构建防静默回退 Debug 签名、Android 更新强校验 SHA-256、双向大文件断点续传与指纹身份匹配、独立大小与哈希完整性校验、排他原子防并发覆盖、进度广播节流不高频写盘、断线重连剪贴板基线刷新防旧内容补发、剪贴板读取失败指数退避重试与 Android 锁屏 `PARTIAL_WAKE_LOCK` 超时安全释放。
