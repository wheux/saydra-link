# Saydra Link v0.5.1 Bug 原因分析及修复报告（Alt 快捷键失效 & 远程录音状态同步）

---

## 一、问题现象

用户在 Windows 端使用 **Android 手机作为 Saydra 麦克风（局域网）** 进行听写时：
1. 按下键盘 `Alt` 键后无法稳定调起手机端开始录音，或短按/松开后无法停止录音；
2. 手机未连接、处于「通用麦克风 / 传文字」模式或退到后台受限时，电脑端无明确提示，表现类似快捷键「完全没反应」；
3. 按左 Alt 无效（默认仅绑定右 Alt），且无法绑定鼠标侧键。

---

## 二、逐项根因排查结果

经完整排查 `desktop/src/main/index.ts`、`desktop/src/main/hotkey.ts`、`desktop/src/main/platform/win-keyboard.ts`、`desktop/src/main/lan/server.ts` 以及 Android 端 `AppController.kt`、`MainActivity.kt`、`LanSessionClient.kt`，确认存在 **4 处叠加根因**：

### 根因 1（P0 直接元凶）：`PHONE_MIC_ID` 分支下发启动指令后立刻调用 `refuseStart()`
- **位置**：`desktop/src/main/index.ts` 原 `keyHandlers.onStart`
- **故障链路**：
  1. 用户按下 Alt → `hotkey.ts` 触发 `onStart`；
  2. 代码检测到当前麦克风为 `PHONE_MIC_ID`，调用 `lanServer.sendRemoteTrigger('start')` 向手机发送远程启动；
  3. **紧接着直接执行了 `return refuseStart()`**；
  4. `refuseStart()` 内部通过 `queueMicrotask(() => keys.click('cancel'))` **立即将桌面端快捷键状态机打回 `idle` 状态**；
  5. 后果：
     - 按住说话模式：用户松开 Alt 时，状态机已是 `idle`，根本不会触发 `onStop`，导致无法停止手机录音；
     - 短按免提模式：松开后无法进入 `handsFree`，再次按 Alt 不会停止反而再次触发启动；
     - 同时 `onStart` 未等待手机端回执，也未建立统一的远程会话跟踪。

### 根因 2（P0 协议盲区）：局域网远程触发缺少独立会话 ID (`triggerId`) 与手机端确认回执 (`remote.ack`)
- **位置**：`desktop/src/main/lan/protocol.ts`、`server.ts` 及 Android 端 `LanSessionClient.kt` / `AppController.kt`
- **故障链路**：
  - 旧协议 `remote.trigger` 只有 `action: 'start' | 'stop' | 'cancel'`，没有 `triggerId`，且是「发完即忘」（fire-and-forget）；
  - 当手机端处于非听写模式、未授权录音权限、或因 Android 12+ 后台启动前台录音服务受限时，手机无法回复失败原因，桌面端既不知情也无法恢复状态；
  - 快速按下并松开按键时，可能出现 `stop` 早于手机开麦或旧会话延迟到达干扰新会话。

### 根因 3（P1 键位局限）：单键位绑定结构且缺少鼠标钩子与冲突保护
- **位置**：`desktop/src/shared/keys.ts`、`desktop/src/main/hotkey.ts`
- **问题**：原有 `ShortcutBindings` 每个动作仅支持一条快捷键，默认仅绑定 `VK.RAlt`（用户按 `左 Alt` 无响应），无法为同一功能绑定多键（例如右 Alt + 左 Alt + 鼠标侧键 1/2），也不支持每个快捷键独立配置按住/单击/混合触发模式。

### 根因 4（P1 钩子韧性与可观测性不足）：缺少休眠/锁屏恢复与实时诊断
- **位置**：`desktop/src/main/platform/win-keyboard.ts`
- **问题**：Windows 休眠唤醒、锁屏解锁或系统事件波动后若 `WH_KEYBOARD_LL` 钩子静默失效，用户无从得知，也没有一键重建与状态诊断面板。

---

## 三、修复方案与代码落地

### 1. 彻底重构远程录音触发逻辑，引入 10 态同步状态机 (`RemoteRecordingFsm`)
- **新增文件**：`desktop/src/main/remote-recording-fsm.ts`
- **10 种明确状态**：
  `idle`（空闲）→ `requesting_start`（请求启动）→ `awaiting_phone_ack`（等待手机确认）→ `recording`（正在录音）→ `requesting_stop`（请求停止）→ `recognizing`（正在识别）→ `polishing`（正在润色）→ `completed`（已完成）/ `cancelled`（已取消）/ `error`（异常）。
- **核心修复**：
  - 在 `desktop/src/main/index.ts` 中彻底移除 `PHONE_MIC_ID` 处的误调用 `refuseStart()`，改为由 `remoteFsm.requestStart()` 驱动：
    - 手机未连接时立即给出明确原因并**绝不自动回退蓝牙耳机麦克风**（保护蓝牙 A2DP 音质）；
    - 已连接时签发唯一 `triggerId` 发送 `remote.trigger(start, triggerId)`，进入 `awaiting_phone_ack` 并开启 4 秒确认超时保护；
    - 收到手机 `remote.ack(ok=true)` 后转入 `recording`；若用户在等待确认期间已经松开按键（快按快松），通过 `pendingPostAck` 标记在确认到达后立即补发 `stop`；
    - 收到手机 `remote.ack(ok=false, reason, detail)` 或超时或断线，立即弹出明确中文提示并安全复位至 `idle` + 复位快捷键状态机，杜绝永久卡死。

### 2. 双向协议与 Android 端回执闭环
- **桌面端**：`desktop/src/main/lan/protocol.ts` 与 `server.ts` 扩展 `remote.trigger` 携带 `triggerId`/`reason`、`audio.start` 携带 `triggerId`，新增 `remote.ack` 解析与 `onRemoteAck` 回调。
- **Android 端**：
  - `LanSessionClient.kt` 解析 `RemoteTriggerCmd(action, triggerId, reason)` 并提供 `sendRemoteAck(triggerId, action, ok, reason, detail)`；
  - `MainActivity.kt` 同步前台生命周期标记 `appInForeground` 至 `AppController`；
  - `AppController.kt` 处理远程 `start` 前严格校验：
    1. 当前模式是否为「Saydra 麦克风听写」→ 否则返回 `wrong_mode`；
    2. 是否具备 `RECORD_AUDIO` 权限 → 否则返回 `permission_denied`；
    3. 当前应用是否处于后台/锁屏受限状态 → 受限则返回 `background_restricted`（明确提示用户切回前台，绝不伪装已开始录音）；
    4. `AudioRecord` 实际开麦是否成功 → 失败返回 `mic_open_failed`；成功则回复 `remote.ack(ok=true)` 并在 `audio.start` 中携带该 `triggerId`。

### 3. 统一键鼠多绑定引擎 + `WH_MOUSE_LL` + 钩子诊断
- **键位与引擎**：升级 `desktop/src/shared/keys.ts`、`desktop/src/main/hotkey.ts`、`desktop/src/main/shortcut-capture.ts`，新增 `ShortcutConfigV2` 多绑定模型，兼容原有 `ShortcutBindings` 自动迁移；新增 `desktop/src/main/platform/win-mouse.ts` 挂载 `WH_MOUSE_LL` 支持 `XButton1`/`XButton2`/`Middle`，并由同一状态机与互斥锁调度，避免键鼠同按重复创建会话。
- **钩子加固与诊断**：`win-keyboard.ts` 与 `win-mouse.ts` 均接入 `powerMonitor`（`resume` / `unlock-screen` 自动重建），新增 `getKeyboardHookStatus` / `reinstallKeyboardHook` / `getMouseHookStatus` / `reinstallMouseHook` 及设置页诊断面板。

---

## 四、自动化验证结果摘要

- `npm.cmd run test:v051` 专项测试全部通过：
  - `[2]` 统一键鼠状态机（左 Alt / 右 Alt / 双 Alt / 鼠标侧键 1 按住 / 鼠标侧键 2 单击 / 中键 / 键鼠组合 / 拦截原功能 / 应用范围 / 键鼠同按防重 / 快速连击 / 8 动作 / 冲突检测）通过；
  - `[3]` 10 态远程录音同步状态机（完整 10 态流转、重复启动拦截、旧 `triggerId` 隔离、快按快松补发 `stop`、4 秒超时自动复位、`wrong_mode` / `permission_denied` / `background_restricted` 显式报错复位、手机未连接绝不切蓝牙麦）通过；
  - `[4]` 真实 TLS/WSS `LanBridgeServer` 端到端测试（真实配对 Token + WSS 通道 `remote.trigger(start, triggerId)` ↔ `remote.ack` + `audio.start(triggerId)`）通过；
- `npm.cmd run test:hotkey` 原有 28/28 回归用例全部通过；
- Android 端 `.\gradlew.bat testDebugUnitTest` 全部通过。
- 物理真实 Android 手机锁屏/后台与物理侧键鼠标交互行为已列入测试报告「待实机验证项」。
