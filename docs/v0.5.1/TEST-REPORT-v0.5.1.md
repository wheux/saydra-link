# Saydra Link v0.5.1 实际测试报告

- **测试日期**：2026-12-31
- **测试版本**：Windows 桌面端 `v0.5.1` / Android 客户端 `v0.5.1` (`versionCode = 7`)
- **测试原则**：严格区分**本机可实际执行的自动化测试 / 编译与协议闭环测试**与**需要真实付费云端 API Key、真实物理鼠标侧键及真实 Android 手机的实机验证项**；所有未在真实设备或付费线上接口执行的项目均明确标为「待实机验证」，绝不虚构任何测试数据。

---

## 一、实际执行且全部通过的自动化测试汇总

| 测试项 | 执行命令 | 实测结果 | 覆盖要点 |
| --- | --- | --- | --- |
| TypeScript 双端静态类型检查 | `npm.cmd run typecheck` | **通过（0 错误）** | `tsconfig.node.json`（主进程/preload/scripts）+ `tsconfig.web.json`（渲染进程） |
| 桌面端生产构建 | `npm.cmd run build` | **通过（0 错误）** | `electron-vite build`：主进程 `547.87 kB`、Preload `17.65 kB`、Renderer 全量打包 |
| **v0.5.1 新增核心专项测试** | `npm.cmd run test:v051` | **4 大组全部通过** | 见第二节详细分解 |
| 原有快捷键状态机回归 | `npm.cmd run test:hotkey` | **28/28 通过** | 按住说话、短按免提、Esc 取消、Alt+Tab 透传、组合键录制与冲突检测、防误双按 |
| 原有阿里云百炼引擎回归 | `npm.cmd run test:bailian` | **22/22 通过** | PCM16 编码、预建连缓冲、Fun-ASR/Paraformer Inference 协议、热词同步、错误码分类与超 30s 重放 |
| v0.5.0 学科规则/剪贴板/稳定性全量回归 | `npm.cmd run test:v050` | **263/263 学科规则 + 8 项综合全通过** | 数学 55/55、物理 52/52、化学 52/52、生物 52/52、日常防误转 52/52；SQLite 剪贴板（600 条写入 324ms、检索 0ms、2MB 图片独立落盘）；隐私敏感识别；10 路并发同名防覆盖+断点续传+SHA-256 校验；离线回退；旧数据迁移 |
| 局域网加密配对与三模式端到端回归 | `npm.cmd run test:lan` | **17 组全通过** | TLS 1.3/WSS、证书指纹、配对码限流/过期/一次性消费、UDP 发现、模式一听写、模式二传文字、模式三电脑通用麦纯音频通道、焦点严格校验、禁用 0.0.0.0、本机 SenseVoice 实测加载解码（1370ms）、QR CSP、剪贴板/截图/PDF/ZIP 双向流式互传 |
| 粘贴校验与剪贴板快照回归 | `npm.cmd run test:paste` | **29/29 通过** | 同窗口同类型切框防误贴、只读/空白/微信/表格判断、剪贴板快照还原与 COM 格式过滤 |
| 本地数据库与词典迁移回归 | `npm.cmd run test:db` | **57/57 通过** | 历史记录 CRUD、统计热力图、词典 CRUD 与常被识别成学习、旧库原地升级 |
| Android 端单元测试 | `.\gradlew.bat testDebugUnitTest` | **BUILD SUCCESSFUL** | Kotlin 编译（含 `MainActivity.kt`、`AppController.kt`、`LanSessionClient.kt` 新 `remote.trigger/ack` 改动）与全部 JVM 单测通过 |
| Android 无 keystore 正式构建安全拦截校验 | `.\gradlew.bat assembleRelease` | **拦截成功（exit = 1）** | 未配置正式 `keystore.properties` 且未显式声明 `-PallowDebugReleaseSigning=true` 时强制失败，杜绝静默回退 Debug 签名 |
| Windows 安装包与便携包打包 | `npm.cmd run dist` | **构建成功** | 输出 `SaydraLink-Setup-0.5.1.exe`、`.blockmap`、`latest.yml` 与干净便携包 |
| Android Release & Debug APK 打包 | `.\gradlew.bat assembleRelease assembleDebug -PallowDebugReleaseSigning=true` | **构建成功** | 输出 `SaydraLink-0.5.1-release.apk` (`12,383,186 B`, `versionCode = 7`) 与 `SaydraLink-0.5.1-debug.apk` (`17,810,494 B`) |

---

## 二、`test:v051` 新增专项测试详细覆盖项

### 1. 千问实时语音识别协议 (`qwen3-asr-flash-realtime`)
- 校验 `BAILIAN_MODEL_CATALOG` 同时包含 `qwen3-asr-flash-realtime`（`qwen-realtime` 协议）、`fun-asr-realtime` 与 `paraformer-realtime-v2`（`dashscope-inference` 协议）。
- 校验 WebSocket 连接地址为 `wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime`，握手请求头包含 `Authorization: Bearer ...` 与 `OpenAI-Beta: realtime=v1`。
- 校验预建连推入 PCM16 音频帧缓冲不丢弃，收到 `session.updated` 后按序 Base64 编码经 `input_audio_buffer.append` 补发。
- 校验 `session.update` 正确携带 `input_audio_format: "pcm"`、`sample_rate: 16000` 及经去重与预算裁剪后的 `input_audio_transcription.corpus.text`（学科与个人词典上下文）。
- 校验中间字幕事件 `conversation.item.input_audio_transcription.text`（`text` + `stash`）动态修正与 `completed` 事件按 `item_id` 严格去重防重贴。
- 校验结束录音发送 `input_audio_buffer.commit` + `session.finish` 并等待 `session.finished` 确保尾句完整。
- 校验鉴权/余额不足/限流错误码映射、主动取消释放资源、`checkBailianKey` 连接延迟测量、`testBailianRecognition` 端到端识别测试以及本地累计次数/时长统计与重置。

### 2. Windows 鼠标侧键映射与统一键鼠快捷键引擎
- 校验 `mapWinMouseMessage` 精确映射 `WM_XBUTTONDOWN/UP (XBUTTON1 / XBUTTON2)` 与 `WM_MBUTTONDOWN/UP`，对鼠标移动（`WM_MOUSEMOVE`）、左右键与滚轮消息返回 `null` 零干扰放行。
- 校验多绑定并行：左 Alt、右 Alt、左右 Alt 同绑、鼠标侧键 1（按住说话）、鼠标侧键 2（单击切换）、鼠标中键及键盘+鼠标组合键均正常工作。
- 校验拦截原功能开关（开启时返回 `true` 拦截浏览器前进/后退，关闭时返回 `false` 透传）。
- 校验按应用范围过滤（`all` / `only` / `exclude`）。
- 校验键鼠同时按下与快速连击不重复创建录音会话、不卡死状态机。
- 校验自定义长按阈值、8 种动作分发、冲突检测（拒绝纯字母/数字、拒绝占用 `Alt+Tab` / `Alt+F4` / `Esc`、检测跨规则键位冲突）与推荐预设结构校验。

### 3. 电脑⇄手机 10 态远程录音同步状态机 (`RemoteRecordingFsm`)
- 校验完整 10 态流转：`idle` → `requesting_start` → `awaiting_phone_ack` → `recording` → `requesting_stop` → `recognizing` → `polishing` → `completed` → `idle`。
- 校验重复触发拦截与旧 `triggerId` 滞后 `remote.ack` 严格隔离丢弃。
- 校验「快按快松」：`awaiting_phone_ack` 阶段用户松开按键时记录挂起标记，收到手机 `ack(ok=true)` 后自动补发 `stop`。
- 校验手机返回 `wrong_mode`、`permission_denied`、`background_restricted` 时立即复位至 `idle` 并产生明确中文提示，绝不静默卡死。
- 校验手机无确认超时（测试注入 120ms，生产默认 4000ms）自动超时复位并提示。
- 校验手机未连接时明确提示原因，**绝不进入录音态、绝不自动回退蓝牙耳机麦克风**。

### 4. 真实 TLS/WSS 局域网端到端闭环
- 启动真实 `LanBridgeServer`（自签 TLS 证书 + 配对码一次性鉴权 + WSS 通道），实际完成：
  1. 桌面下发 `remote.trigger(start, triggerId='trig-e2e-1')` → 客户端收到 → 客户端回传 `remote.ack(ok=true)` + `audio.start(triggerId='trig-e2e-1')` → 服务端精准接收并绑定 `triggerId`；
  2. 桌面下发 `remote.trigger(start, triggerId='trig-e2e-2')` → 客户端回传 `remote.ack(ok=false, reason='background_restricted')` → 服务端准确捕获失败原因并转交状态机。

---

## 三、待实机验证项（未虚构、需在用户真实环境手工验收）

由于本次构建环境未连接用户物理 Android 手机、未填入用户私人的真实阿里云百炼付费 API Key，也无法由脚本模拟物理硬件鼠标侧键的人手长按手感，以下项目请用户在安装测试时实机核对：

1. **阿里云百炼真实线上 `qwen3-asr-flash-realtime` 实测**：
   - 使用本人真实百炼 Key 在设置页点击「测试连接」与「实录 3 秒识别测试」，核对真实公网握手耗时、首字延迟、中英混合与数字/数学公式真实发音识别准确率、长短句尾句完整性及搭配 `qwen3.8-flash` 润色开启/关闭效果。
2. **物理键盘与物理鼠标侧键真实交互**：
   - 实际测试左 Alt、右 Alt、鼠标侧键 1（按住说话）、鼠标侧键 2（单击免提）、鼠标中键在 Chrome/Edge 浏览器中的前进/后退拦截效果；
   - 实测软件最小化至托盘、Windows 休眠唤醒及锁屏解锁后的钩子自动恢复；
   - 实测键鼠交替使用与多键同时按下时的防重复触发体验。
3. **Android 真机双端联动实测**：
   - 使用 `SaydraLink-0.5.1-release.apk` 直接覆盖安装现有手机旧版，验证配对信息与草稿历史免扫码保留；
   - 实测手机处于前台听写模式、后台切出、锁屏、切换到「通用麦克风/传文字」模式、关闭麦克风权限、手机主动停录、电脑按 Esc 取消、以及局域网 Wi-Fi 断线重连后的电脑端提示与恢复。
4. **Windows 安装包与自动更新覆盖实测**：
   - 使用 `SaydraLink-Setup-0.5.1.exe` 在 D 盘原目录升级安装（请先备份并退出正在运行的旧版客户端），验证保留 API Key、润色模型（`qwen3.8-flash`）、设备配对、词典、历史记录及原有快捷键配置。
