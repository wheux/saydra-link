# Saydra Link 配对、部署与使用说明（v0.3.0-link.3 / Android v0.3.0）

## 1. 独立隔离、D 盘部署与便携版升级保护

- **完全隔离现有 Saydra 0.2.20**：
  - 应用名 `Saydra Link`，应用标识 `local.saydra.link`，数据库 `saydra-link.db`，绝不读写 `%APPDATA%\Saydra` 或 `%APPDATA%\REATypeless`。
  - **D 盘便携模式（推荐）**：解压到 D 盘后（目录内置 `portable.flag`），所有设置、词典、历史、TLS 证书（含稳定 `serverId`）与已配对设备表均存放在同级 `data\` 目录。
  - **升级便携版重要提醒**：更新便携版程序文件时，**请务必保留原有的 `data\` 文件夹**，这样电脑证书身份和已授权手机列表会完整延续，手机端无需重新扫码配对。
  - **D 盘安装模式**：运行 `SaydraLink-Setup-0.3.0-link.3.exe`，可在向导中选择安装到 `D:\SaydraLink`。

---

## 2. 开启局域网接收器、选择单网卡与配对

1. 启动 Windows 端 **Saydra Link**，进入 **「设置 → 音频」**。
2. 出于安全原则，**局域网接收器默认处于停止状态（首次启动不监听任何 TCP/UDP 端口）**，且严禁绑定 `0.0.0.0` 通配地址。
3. 在「手机互联」面板中：
   - 在 **「监听网络接口」** 中选择具体的单一本地局域网网卡（如 `WLAN (192.168.x.x)`）；
   - 打开 **「开启局域网接收器」** 开关，此时仅在选定单网卡上监听 `48765/TCP`（TLS 1.3）与 `48766/UDP`（同身份局域网发现）；
   - 不使用时可随时关闭开关，立即停止监听并释放端口。
4. 放行 Windows 防火墙（专用网络，若手机连不上请用管理员 PowerShell 运行）：
   ```powershell
   netsh advfirewall firewall add rule name="Saydra Link LAN" dir=in action=allow protocol=TCP localport=48765 profile=private
   netsh advfirewall firewall add rule name="Saydra Link Discovery" dir=in action=allow protocol=UDP localport=48766 profile=private
   ```
5. 点击 **「配对新手机」** 生成 120 秒一次性二维码 / 6 位配对码 / 8 位证书校验短码，在 Android App 中扫码或手动配对。**三种模式共用一次配对，切换模式绝不要求重新配对。**

---

## 3. 记住电脑、自动重连与 DHCP 换 IP 处理

- **三态彻底解耦**：手机端将「已授权电脑」「当前网络连接」「当前录音」分别管理：
  - **停止录音**：只结束采集并释放手机麦克风，保持原配对与网络连接；
  - **按 Home / 锁屏 / 强杀重开 / 临时断网 / 电脑关闭接收器**：均**保留原电脑与凭据**及未发送文字草稿，绝不误清空配对；
  - **回前台或 Wi-Fi 恢复时**：自动尝试重连原电脑（**只恢复连接，绝不自动开麦**，不恢复上一段录音）。
- **DHCP 更改电脑 IP 时无需重新扫码**：
  - 自动重连失败时，手机会自动在局域网发送 UDP 同身份探测，仅当核对到**证书 SHA-256 指纹完全一致**时自动更新 IP 并无感重连；
  - 若路由器拦截 UDP 广播，可点击顶部 **「改地址（复用授权）」** 手动填写电脑新 IP，App 会用原证书指纹核验电脑身份并复用原授权，无需重新扫码。
- **何时才会要求重新配对**：仅在用户主动点「解除配对」、电脑端点击「撤销授权」（明确返回 `4003` / `HTTP 403 + revoked`）、或核验发现电脑证书身份已重装更换时。
- **脱敏诊断日志**：点击手机顶部「诊断日志」可查看与复制连接/断线类别、重连尝试与发现结果（绝不包含 Token、配对码或任何用户音频/文本）。

---

## 4. 三模式使用指南（共用一次配对）

### 模式一 · 手机麦克风（Saydra 听写）
- Windows「设置 → 音频 → 麦克风」选 **「手机麦克风（局域网）」**，确认 **「语音输入时静音」关闭**（边戴蓝牙耳机听电脑声音边说话）。
- 手机切到 **「Saydra 听写」**（此模式仅限前台使用，切后台自动取消释放），可在界面选择 **「原样输出（默认）」** 或 **「AI 润色」**，点「开始录音」说话、点「停止并上屏」。
- **AI 润色规则与降级保底**：完整保留原版 Saydra「设置 → 模型服务」的全部大模型配置（Groq、DeepSeek、通义千问、Kimi、自定义 OpenAI 兼容服务、主备切换、整理要求与「试一下」）。润色仅清理口头禅和补全标点，**严格保留题号、数字、数学公式和否定词**；若未配置大模型或网络/接口失败，**自动按原文输出**，绝不丢字。
- **严格防误贴保护**：若录音开始时未锁定有效输入框、结束时切换了窗口或**同窗口内切换到另一个同类型文本框**、目标不可编辑或无法确认仍是原输入框，Windows 绝不自动 `Ctrl+V`，改为弹出全文手动复制卡片；全链路绝不模拟 `Enter`。

### 模式二 · 电脑通用麦克风（Windows 系统麦克风）
- **用途**：将手机麦克风连续音频路由为可供 **游戏、Discord、会议软件、Windows 录音机/OBS** 选用的系统录音设备；**电脑游戏/系统声音仍由原蓝牙耳机播放**。
- **严格隔离**：该模式**绝不触发 Saydra 的语音识别、实时字幕、剪贴板或自动粘贴**。
- **合法虚拟音频驱动部署（VB-CABLE，官方签名发行版）**：
  - **官方来源**：[VB-Audio Virtual Cable 官方页](https://vb-audio.com/Cable/)（`https://vb-audio.com/Cable/`）
  - **许可证与分发边界**：VB-CABLE 基础版为 VB-Audio 捐赠软件（Donationware），拥有 Windows 正常认可的数字签名。因无再分发授权，Saydra Link **不私自打包或静默安装该驱动**，仅提供官方入口与自动端点检测。
  - **安装与卸载**：从官方下载解压后，以管理员身份运行 `VBCABLE_Setup_x64.exe` 安装（卸载同样运行该安装程序点 Remove Driver 即可彻底移除）。
  - **不自动改系统默认设备**：安装完 VB-CABLE 后，请确认 Windows 默认播放设备仍是你的蓝牙耳机（切勿被系统自动切到 CABLE Input）。
- **两个端点的准确名称与配置**：
  1. 在 Windows Saydra Link「设置 → 音频 → 电脑通用麦克风」点「刷新端点」，写入端选择 **`CABLE Input (VB-Audio Virtual Cable)`**（勿选当前耳机以防回声）；
  2. 在游戏、Discord、会议或录音软件的麦克风设置中，选择 **`CABLE Output (VB-Audio Virtual Cable)`**；
  3. 若某个软件只支持“系统默认麦克风”，可在 Saydra Link 点击「声音设置」打开 Windows 声音页面，由你自主决定是否临时将 `CABLE Output` 设为默认输入（用完随时改回）。
- **手机端操作与后台/锁屏行为**：
  - 手机切到 **「通用麦克风」**，点 **「开始作为电脑麦克风」**；
  - 本模式启用 **Android 前台服务（microphone 类型）并在通知栏常驻可见录音通知**，支持锁屏或切到后台持续供音，并可在通知栏一键点 **「停止收音」**；
  - 支持手机端与电脑端快速静音；切换页面时持续供音并保留静音状态，可在任意页面或通知栏停止。手动停止、断线或撤销授权时，手机立即释放麦克风，Windows 端毫秒级清空抖动缓冲并恢复纯静音（无残余尾音）。

### 模式三 · 传文字（仅发纯文本）
- 手机切到 **「传文字」**，同样可独立选择 **「原样输出（默认）」** 或 **「AI 润色」**；用手机系统听写（不可用时提示原因并降级为输入法语音键盘/手动输入）编辑含中文、字母、数字、`X²`、`S²`、负号与换行的文本，点 **「发到电脑」**。
- 选「原样输出」时逐字无损写入；选「AI 润色」时调用电脑端原版 Saydra 已配置的大模型清理口头禅与标点（保留题号、数字、公式和否定词），润色失败自动按原文输出。绝不发送任何音频，绝不模拟 `Enter`；断线/失败保留草稿与幂等 `msgId`，重试绝不重复粘贴。

---

## 5. 开源参考与许可说明

- 上游基础：[PPory/saydra](https://github.com/PPory/saydra)（MIT License，基准 commit `8f40677c22` / `v0.2.20`），保留原始 `LICENSE` 与 `UPSTREAM.md`。
- 设计参考（未复制 GPL 代码，无 GPL 传染，不接广告 SDK，不依赖 WO Mic）：
  - `PhoneInput`（GPL-3.0）：仅参考虚拟音频线引导与端点提示体验；
  - `AndroidMic`（GPL-3.0）：仅参考局域网抖动缓冲与断流静音处理思路；
  - `PhoneMic`（MIT）：核对 Windows 指定输出端点与环形缓冲架构思路；
  - Windows 虚拟播放端路由引擎由 TypeScript + Chromium `AudioContext.setSinkId` + `AudioWorklet` 独立原创实现。

---

## 6. 同版本构建命令

```powershell
# Windows 端（Saydra Link 0.3.0-link.2）
cd D:\saydra-link\desktop
npm install
npm run typecheck
npm run test:lan
npm run test:paste
npm run dist

# Android 端（Saydra Link 0.2.0）
cd D:\saydra-link\android
.\gradlew.bat testDebugUnitTest assembleDebug assembleRelease
```
