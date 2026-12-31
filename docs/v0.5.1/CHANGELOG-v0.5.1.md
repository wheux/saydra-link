# Saydra Link v0.5.1 更新日志

- 发布版本：`v0.5.1`（Android `versionCode = 7`, `versionName = "0.5.1"`）
- 基准版本：`v0.5.0`（保留万能剪贴板、学科语音输入模式、Speakmore 三链路架构与 12 项底层风险修复，零功能回退）

---

## 一、新增功能

### 1. 接入阿里云百炼千问实时语音识别 (`qwen3-asr-flash-realtime`)
- **独立官方 Realtime 协议实现**：严格按照阿里云百炼官方文档实现 `qwen3-asr-flash-realtime` 的 OpenAI-Realtime 兼容 WebSocket 协议（`wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime`、`OpenAI-Beta: realtime=v1`、`session.update`、`input_audio_buffer.append` Base64 PCM16、`input_audio_buffer.commit` + `session.finish` 等待 `session.finished`）。
- **多模型共存与可扩展架构**：完整保留 `fun-asr-realtime` 与 `paraformer-realtime-v2`（DashScope Inference 协议），新增 `BAILIAN_MODEL_CATALOG` 统一模型目录，便于后续扩展新云端识别模型。
- **实时字幕、热词与防丢尾句**：支持边说话边动态修正字幕（`text` + `stash`）、按 `item_id` 严格去重防重贴、结束录音等待完整 `session.finished` 防止尾句丢失、通过 `input_audio_transcription.corpus.text` 注入个人词典与当前学科热词。
- **配置复用与独立解耦**：直接复用已保存的阿里云百炼 API Key，保留原有大模型润色配置（例如 `qwen3.8-flash`），语音识别模型与文字润色模型相互独立；新增可选备用识别模型、一键 API 连接耗时测试、3 秒实录语音识别测试与本地累计识别次数/时长统计。
- **适用范围严格隔离**：完整支持 Windows 本机麦克风、Android 手机局域网麦克风、键盘快捷键、鼠标侧键与悬浮球；手机作为「电脑通用系统麦克风」时继续保持纯音频直通，绝不调用云端识别。

### 2. 新增鼠标侧键自定义语音快捷键（Windows `WH_MOUSE_LL`）
- **免驱动原生支持**：直接基于 Windows `WH_MOUSE_LL` 全局低级鼠标钩子识别 `鼠标侧键 1 (XButton1)`、`鼠标侧键 2 (XButton2)`、`鼠标中键` 与键鼠组合，无需安装任何鼠标厂商驱动。
- **极简低开销与安全隔离**：钩子回调第一时间放行鼠标移动、左右键与滚轮滚动，零明显 CPU 占用；未绑定按键完全不受影响；禁用或退出软件立即卸载钩子恢复原鼠标功能。
- **每快捷键独立触发模式与 8 种动作**：
  - 触发模式：按住说话 / 单击切换（免提）/ 智能混合（支持自定义长按阈值，默认 300ms）。
  - 支持动作：语音输入、语音翻译、改写选中文字、粘贴上次转录、取消当前录音、开关 AI 润色、切换学科模式、系统通用麦克风静音切换。
- **浏览器防误跳与应用范围**：绑定鼠标侧键后默认勾选「拦截原始功能」，防止录音时触发浏览器后退/前进；支持「全部应用 / 仅指定应用生效 / 在指定应用禁用」。
- **设置页升级与一键推荐预设**：升级现有快捷键设置面板，支持直接点击录制键盘或鼠标侧键、清晰中文键名（`左 Alt`、`右 Alt`、`鼠标侧键 1`、`鼠标侧键 2`、`鼠标中键`）、冲突检测、鼠标按键实时检测测试与「一键应用推荐预设」（右 Alt 智能混合 + 鼠标侧键 1 按住说话 + 鼠标侧键 2 单击免提 + Esc 取消；绝不强制覆盖用户原有设置）。

---

## 二、重要修复

### 1. 彻底修复 Alt 全局快捷键在手机麦克风模式下失效的 Bug
- 移除 `desktop/src/main/index.ts` 中 `PHONE_MIC_ID` 分支下发 `remote.trigger('start')` 后错误执行 `refuseStart()`（进而异步触发 `keys.click('cancel')` 提前复位按键状态机）的缺陷。
- 支持左 Alt、右 Alt、左右 Alt 同绑及多快捷键并行，同时保留 Alt+Tab / Alt+F4 系统组合键透传与原有翻译/改写组合快捷键。
- 键鼠共用统一快捷键引擎与录音互斥锁，彻底杜绝键盘与鼠标同时按下或快速连击导致重复创建会话或快捷键卡死。

### 2. 建立电脑⇄手机 10 态远程录音状态同步与显式报错
- 新增 `RemoteRecordingFsm` 10 态同步状态机（空闲 → 请求启动 → 等待手机确认 → 正在录音 → 请求停止 → 正在识别 → 正在润色 → 已完成 / 已取消 / 异常），每次触发签发独立 `triggerId` 隔离旧会话。
- 正确处理「快按快松」：若用户在等待手机确认期间松开按键，收到手机确认后立即补发 `stop` 并平滑收尾。
- 扩展局域网协议 `remote.trigger`（携带 `triggerId`）与新增 `remote.ack` 回执，Android 端在非听写模式（`wrong_mode`）、无录音权限（`permission_denied`）、锁屏/后台受限（`background_restricted`）、开麦失败（`mic_open_failed`）时立即回报并由电脑端明确弹窗提示，绝不静默失败，绝不自动切换至蓝牙耳机麦克风。

### 3. 全局键鼠钩子稳定性加固与诊断面板
- Windows `WH_KEYBOARD_LL` 与 `WH_MOUSE_LL` 接入 `powerMonitor` 系统休眠唤醒（`resume`）与锁屏解锁（`unlock-screen`）自动重新挂接机制。
- 设置页新增「快捷键与钩子诊断」面板，实时显示键盘/鼠标钩子注册状态、安装次数、最近触发时间、当前 10 态录音状态、手机连接状态与最近一次触发失败原因，并提供「重新初始化快捷键」一键恢复按钮。

---

## 三、兼容性与数据保留说明
- 完整保留 `v0.5.0` 及之前版本的 API Key、润色模型（如 `qwen3.8-flash`）、设备配对 Token、历史记录、万能剪贴板库、学科与个人词典、原有快捷键配置。
- 老版本单绑定 `shortcuts` 自动平滑迁移为新版多绑定 `shortcutConfigV2`，无需手动重配。
- Windows 安装版继续保留现有 D 盘安装路径；Android Release APK（`versionCode = 7`）保持老版本签名兼容性，支持直接覆盖升级，升级后无需重新扫码配对。
