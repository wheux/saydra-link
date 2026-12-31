# Saydra Link 测试记录与验收报告（v0.3.0-link.3 / Android v0.3.0）

> 严格遵循任务书要求：如实区分「本机已完成验证项」与「OnePlus 真机 / 蓝牙耳机 / VB-CABLE 与游戏兼容性待验项」，不用模拟或回环数据替代真机/游戏通过结论。

## 1. 测试环境与同版本交付信息

| 项目 | 实际环境 / 版本 |
| :--- | :--- |
| **Windows 系统版本** | Microsoft Windows 11 Home China，Version `10.0.26200`（Build `26200`，x64） |
| **Windows 应用版本** | `Saydra Link 0.3.0-link.3`（基于上游 `PPory/saydra` `v0.2.20` / `8f40677c22`，MIT License） |
| **Android 应用版本** | `Saydra Link 0.3.0`（`versionCode=3`，`minSdk=26` / Android 8.0，`targetSdk=34` / Android 14） |
| **Android 真机与驱动现状** | 本机 `adb devices` 为空（未接入 OnePlus 真机）；本机当前尚未安装 `VB-CABLE`（已装蓝牙耳机 `CIYINSO Mars Ultra` / `EDIFIER W820NB`） |
| **依赖锁定文件** | `D:\saydra-link\desktop\package-lock.json`、`D:\saydra-link\android\app\gradle.lockfile` |

---

## 2. 本次同版本交付二进制校验和

| 交付文件 | 大小 | SHA-256 |
| :--- | ---: | :--- |
| `SaydraLink-0.3.0-release.apk` | 12,214,185 B | `33E2A190C203768F3449AB381C990438F85ED91560E024FECE630981850574E7` |
| `SaydraLink-0.3.0-debug.apk` | 17,559,017 B | `8941F07950DFB37BB2ECC818C50985BA8E3B60BD0BDC1DD6B7E809080FD379F6` |
| `SaydraLink-Setup-0.3.0-link.3.exe` | 273,433,685 B | `BDB4775D0A49E46E1103583CBBCDA796663FA52738A0F63E46DBE33D7CA44DEB` |
| `SaydraLink-Windows-Portable-0.3.0-link.3\Saydra Link.exe` | 246,302,208 B | `28102E0A5F90EE2840A6FFADE15A4F6382944BF7B4EA6F600BCC60F295230F47` |

---

## 3. 本机已完成并实测通过的验证项

### 3.1 自动化测试套件

| 测试套件 | 命令 | 结果 | 覆盖核心项 |
| :--- | :--- | :--- | :--- |
| TypeScript 类型检查 | `npm run typecheck` | **通过（0 错误）** | 含 `vmic-sink.worklet.ts`、`jitter-buffer.ts`、`discovery.ts`、`focus-guard.ts` |
| 局域网安全、三模式协议与抖动缓冲 | `npm run test:lan` | **18/18 通过** | 含前述全部 17 项，新增：`audio.start/end` 与 `text.send` 默认 `raw` 原样输出及显式 `ai` 润色切换透传；`system_mic` 即使误传 `ai` 也强制锁定只传声音不润色；校验 `buildRefineSystemPrompt` 严格包含清理口头禅、补标点、保留题号、数字、数学公式与否定词约束 |
| 粘贴检测与剪贴板保护 | `npm run test:paste` | **29/29 通过** | 焦点检测、剪贴板快照还原、防 OLE 阻塞 |
| Android 单元测试、Lint 与 APK 构建 | `.\gradlew.bat testDebugUnitTest assembleDebug assembleRelease --write-locks` | **通过（0 错误 0 警告）** | 帧头字节序/UUID/seq、PCM RMS、短码格式化、前台服务与权限清单静态检查、依赖锁 `gradle.lockfile` 更新 |

### 3.2 打包成品实机冒烟验证（`SaydraLink-Windows-Portable-0.3.0-link.2`）

- **Smoke 1（默认启动零监听）**：独立便携目录启动 `Saydra Link.exe` 后检查进程端口：`TCP listeners = 0`，`UDP listeners = 0`（默认完全停止接收，不监听任何端口）。
- **Smoke 2（启用并绑定单网卡 `127.0.0.1`）**：开启 `lanEnabled=true` + `lanBindAddress="127.0.0.1"` 后启动，实测 `TCP bound: 127.0.0.1:48765`（无 `0.0.0.0` 通配），`UDP bound: 0.0.0.0:48766`（仅在开启接收器时启用同身份发现并在关闭时释放），且 `lan-cert.json` 持久化稳定 `serverId = True`。
- **原装隔离与升级保护**：未改动 `%APPDATA%\Saydra`；且因检测到旧便携目录有正在运行实例，新版输出到独立版本号目录 `SaydraLink-Windows-Portable-0.3.0-link.2\`，不强制中断当前进程。

### 3.3 低延迟虚拟音频路由可行性结论（阶段二预研）

- **已验证架构路径**：采用 **官方数字签名版 VB-CABLE**（`CABLE Input` 播放端 → `CABLE Output` 录音端，仅提供官网下载引导与自动检测，不私自再分发驱动）+ Windows Electron 44 内置 `AudioContext({ sampleRate: 16000, latencyHint: 'interactive' }).setSinkId(sinkDeviceId)` + 独立音频线程 `AudioWorklet` 环形抖动缓冲（`60ms` 预缓冲 / `180ms` 高水位削峰至 `80ms` / 断流 32 样本淡出静音 / 停止即刻 `flush` 清零）。
- **结论**：无需自研未签名 Windows 虚拟驱动，无 GPL 依赖，不改动 Windows 默认播放/录音设备；待在装好 VB-CABLE 的真机环境中完成真实端点吞吐与游戏语音实测验收。

---

## 4. 真机与实机待验证项清单（如实列出，未以模拟结论替代）

### 4.1 阶段一 · OnePlus 真机「记住电脑与自动重连」四类场景复现验收

| 序号 | 验收场景 | 预期结果（不重新扫码、不自动开麦、保留草稿） | 当前状态 |
| :--- | :--- | :--- | :--- |
| R1 | 首次扫码一次，连续开始/停止录音 3 次 | 仅停止录音并释放麦克风，保持连接与原电脑 | **待 OnePlus 真机验证** |
| R2 | 按 Home 切后台 / 锁屏后再返回前台 | 回前台自动重连原电脑（不自动开麦），诊断日志记录 `foreground_resume` | **待 OnePlus 真机验证** |
| R3 | 强制结束 App 后重新打开 | 读取同步刷盘凭据并自动重连原电脑，不弹扫码窗 | **待 OnePlus 真机验证** |
| R4 | 电脑关闭接收器再重新开启 | 手机留在重连态显示原电脑名称，开启后自动或一键重连 | **待 OnePlus 真机验证** |
| R5 | 同一电脑 DHCP 更换局域网 IP | 自动 UDP 同身份发现或「改地址（复用授权）」校验原证书后恢复连接，不重新扫码 | **待 OnePlus 真机验证** |
| R6 | 电脑主动点击「撤销授权」 | 手机立即断开（`4003`）且旧凭据重连被明确拒绝（`403+revoked`），需重新配对 | **待 OnePlus 真机验证** |

### 4.2 阶段二 · 电脑通用麦克风（VB-CABLE + 蓝牙耳机 + 游戏兼容性）待验项

| 序号 | 验收项 | 待验证内容 | 当前状态 |
| :--- | :--- | :--- | :--- |
| V1 | 安装官方 VB-CABLE 并识别双端点 | 实测显示准确端点名 `CABLE Input (VB-Audio Virtual Cable)` 与 `CABLE Output (VB-Audio Virtual Cable)`，确认未改 Windows 默认播放/录音设备 | **待装 VB-CABLE 实测** |
| V2 | 标准录音软件 + 常用语音软件实录 | 在 Windows 录音机与至少一款常用语音软件（如 Discord / 微信语音 / 腾讯会议）选 `CABLE Output` 录到清晰手机声音 | **待真机实测** |
| V3 | 蓝牙耳机音质隔离 & 零 Saydra 误贴 | 蓝牙耳机持续播放电脑音频，对比开始前/收音中/停止后音质无 HFP 劣化；确认 Saydra 无任何误识别、误粘贴或自动回车 | **待真机实测** |
| V4 | 锁屏前台服务、静音、断线残留与实测延迟 | 验证 Android 前台服务通知栏可见并可一键停止；验证静音、断线重连、停止后无残余尾音并记录端到端实测延迟 | **待真机实测** |
| V5 | 通用麦跨页持续供音 | 开启通用麦，依次切到互传、通用麦、剪贴板、传文字、听写再返回，电脑录音应连续。静音后重复切页应保持静音。在互传页点停止或从通知栏停止，确认电脑静音、手机释放麦克风且返回不会自动开启 | **待真机实测** |
| V6 | **游戏内语音兼容性** | 各类游戏客户端（如反作弊环境 / DirectSound / WASAPI 独占）对 `CABLE Output` 的实际兼容与延迟表现 | **游戏兼容性待验** |
