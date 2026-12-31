# Saydra Link (`v0.5.1`)

**Saydra Link** 是基于开源语音输入法 [PPory/saydra](https://github.com/PPory/saydra)（MIT License，基准版本 `v0.2.20` / commit `8f40677c22`）制作的独立改版，并配套原生 Android 客户端（Kotlin + Jetpack Compose）。

核心目标：让你戴着蓝牙耳机高质量听 Windows 电脑声音（A2DP，不切入蓝牙免提 HFP 模式），同时通过同一局域网在 Windows 与 Android 间实现**千问实时语音识别、鼠键自由自定义语音快捷键、学科语音输入、智能口语整理、电脑通用系统麦克风、万能剪贴板与文件双向互传**。

---

## v0.5.1 新增与核心修复

1. **接入阿里云百炼千问实时语音识别 (`qwen3-asr-flash-realtime`)**
   - 保留现有 `fun-asr-realtime` 与 `paraformer-realtime-v2`，新增官方 `qwen3-asr-flash-realtime`，采用可扩展多协议百炼识别目录。
   - 严格按阿里云百炼官方 Realtime WebSocket 协议实现（`wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime`、`OpenAI-Beta: realtime=v1`、`session.update` + `corpus.text`、`input_audio_buffer.append`、`input_audio_buffer.commit` + `session.finish`），确保动态字幕修正、尾句完整不丢、去重防重贴。
   - 复用现有百炼 API Key，保留已配置的润色模型（如 `qwen3.8-flash`），识别模型与润色模型完全解耦；支持学科与个人词典上下文增强、可选备用识别模型、一键连接耗时测试、3 秒实录语音测试与本地累计次数/时长统计。
   - 全面兼容电脑本机麦克风、Android 手机作为 Saydra 麦克风、键盘快捷键、鼠标侧键与悬浮球；**电脑通用系统麦克风继续保持纯音频直通，绝不调用云端识别**。
2. **彻底修复 Alt 全局快捷键失效与电脑⇄手机 10 态远程录音同步**
   - 修复 `desktop/src/main/index.ts` 在手机麦克风模式下发 `remote.trigger(start)` 后误执行 `refuseStart()` 导致状态机立即复位的根因。
   - 支持左 Alt、右 Alt、左右 Alt 同绑及多快捷键并行；建立电脑⇄手机 **10 态同步状态机**（空闲 / 请求启动 / 等待手机确认 / 正在录音 / 请求停止 / 正在识别 / 正在润色 / 已完成 / 已取消 / 异常）与独立 `triggerId` 会话隔离，正确处理快按快松、防重复启动、断网复位。
   - Android 端收到远程触发后回传 `remote.ack`，在未连接、非听写模式、缺少录音权限或受 Android 后台/锁屏限制时于电脑端明确提示原因，**绝不静默失败，绝不自动回退蓝牙耳机麦克风**。
   - 加固 Windows `WH_KEYBOARD_LL` 全局键盘钩子（休眠唤醒与锁屏解锁自动重建），并在设置页新增快捷键诊断面板与手动重初始化按钮。
3. **新增鼠标侧键自定义语音快捷键 (`WH_MOUSE_LL`)**
   - 原生支持 `鼠标侧键 1 (XButton1)`、`鼠标侧键 2 (XButton2)`、`鼠标中键` 及键鼠组合（无需安装 Logitech/Razer 等任何第三方鼠标驱动）。
   - 支持同功能多快捷键并存，每条快捷键可独立配置 3 种触发模式（**按住说话** / **单击切换** / **智能混合** + 自定义长按判定时间默认 300ms）、8 种动作（语音输入 / 语音翻译 / 改写选中文字 / 粘贴上次转录 / 取消录音 / 开关 AI 润色 / 切换学科模式 / 通用麦静音）。
   - 支持拦截或保留原始鼠标侧键功能（默认拦截，防止录音时浏览器意外后退/前进；禁用或退出后立即恢复），支持按应用白名单/黑名单控制、中文清晰键名显示、冲突检测、鼠标按键实时检测与「一键应用推荐预设」（右 Alt 智能混合 + 鼠标侧键 1 按住说话 + 鼠标侧键 2 单击免提 + Esc 取消，绝不强制覆盖用户原有配置）。

---

## v0.5.0 核心特性（全部保留）

1. **万能剪贴板（Windows ⇄ Android）**
   - **双向同步与独立开关**：支持文字、图片/截图、链接双向互传，完整保留原有换行、空格、特殊符号与数学符号；支持「电脑 → 手机」「手机 → 电脑」两个方向独立开关及「自动 / 手动」模式；支持手动重发相同内容；防循环回推；**断线重连后绝不补发断线期间复制的内容**；不干扰语音自动粘贴。
   - **独立剪贴板管理页（SQLite + 独立图片缓存）**：双端均基于本地 SQLite 历史库与独立图片文件缓存（绝不向 `SharedPreferences` 写大图片或全历史），支持关键词搜索、全部/文字/图片/链接/收藏 5 分类、收藏、置顶、单删与多选批量删除、一键复制、一键发另一设备、缩略图与大图预览、保存到本地、显示来源设备/时间/大小、智能去重、自定义容量与保存期限、清空历史严格保留收藏、缓存占用统计与清理。
   - **Windows 快捷操作**：全局快捷键呼出面板（默认 `Ctrl+Alt+V`，严格避开 `Win+V` 冲突）与快发当前剪贴板（默认 `Ctrl+Alt+C`），支持 `↑`/`↓`/`Enter` 键盘选择粘贴、`Esc` 关闭、鼠标右键操作菜单。
   - **Android 系统合规快捷入口**：诚实遵守 Android 10+ 后台剪贴板读取限制，不伪装静默后台读取、不要求 Root、不滥用无障碍权限；提供**快捷设置磁贴（Quick Settings Tile）**、**可选通知栏快捷发送与一键复制电脑最新入口**、**系统分享菜单**以及**默认关闭的轻悬浮窗**，以最少操作引导进入前台完成发送。
   - **隐私与安全**：支持暂停同步（5 分钟 / 30 分钟 / 1 小时 / 手动恢复前）；本地启发式识别验证码、密码、银行卡号（Luhn 校验）、API Key、私钥并尊重系统敏感剪贴板标记（Windows 敏感格式与 Android 13+ `EXTRA_IS_SENSITIVE`）；支持应用黑名单（默认含常见密码管理器）；不上传第三方服务器、不在日志中记录完整剪贴板内容（同时明确提示敏感信息识别无法保证 100% 准确）。
2. **学科语音输入模式与智能口语整理（面向高中学习与 AI 提问）**
   - **6 学科 × 3 输出格式**：支持日常、数学、物理、化学、生物、智能识别 6 种模式与普通 Unicode、LaTeX、Markdown 数学公式 3 种输出格式；双端共享规则库 `shared-rules/subject-rules.json`，支持记住上次模式、设置默认模式与录音前快切。
   - **学科覆盖**：数学（幂、负/分数指数、根号/三次根号、分数、百分数、绝对值、不等式、对数、几何、集合、希腊字母、上下标、导数等）、物理（牛顿定律、动能、力学/电学/磁学/热学/光学单位、科学计数法、Δt/v₀ 等）、化学（元素/常见化学式、离子电荷、气体沉淀符号、可逆号、mol/L、有机基团，强语境保护不机械替换中文讨论句，绝不擅自配平或补全方程式）、生物（DNA/RNA/mRNA/tRNA/rRNA/ATP/ADP/NADPH、基因型 AaBb、杂交/自交/测交、F₁/F₂、染色体倍体、分离比）。
   - **三链路识别与整理架构（参考 Speakmore 架构与防幻觉策略）**：
     - **模式 A（完全本地）**：本地 ASR → 本地学科规则 → 最终输出（纯离线，无需 API Key）；
     - **模式 B（混合识别，默认推荐）**：本地 ASR → 本地学科规则 → 大模型智能纠错/润色，无网络/未配 API/超时自动无缝回退本地结果；
     - **模式 C（多模态直出，可选）**：用户主动开启并确认知情音频发送至所选服务商后，由多模态模型一次完成识别与整理，失败自动回退本地。
   - **Typeless 风格智能体验**：智能口语清理、语义去重（保护公式重复数字和变量）、主动口误修正（区分为主动改口 vs 正常否定/推理，不改学科观点）、智能断句与编号列表排版、7 档个人表达风格、按前台应用自动切换规则（ChatGPT/Codex/Antigravity/微信QQ/Word/Obsidian/数学软件+自定义，仅读必要进程名与标题，不截屏不读屏幕内容）、选中文字后语音编辑、中英专有名词纠错、可选防误触语音快捷指令、原文/本地/AI/最终四重对比预览与确认后输入模式。
   - **多层热词与个人学科词典**：第一层 ASR 热词（按真实能力表启用，不支持模型明确标示限制不伪造）+ 第二层大模型按学科动态选词控 Token + 第三层本地确定性学科词典（支持适用学科/大小写/优先级/冲突检测/记住此次纠正/JSON 导入导出/双端同步/重置默认）。
   - **适用范围严格隔离**：覆盖 Windows 本机听写、手机作为 Saydra 麦克风、手机传文字；**电脑通用系统麦克风继续保持纯音频传输，绝不经过语音识别、文字转换或 AI 处理**。
3. **12 项底层稳定性与安全修复**
   - Android 正式构建默认禁止静默回退 Debug 签名（兼容旧版原地覆盖须显式传 `-PallowDebugReleaseSigning=true`）；Android 更新缺少合法 64 位 SHA-256 拒绝下载安装；双向大文件断点续传（带原文件指纹匹配校验，防损坏与篡改）+ 独立文件大小与 SHA-256 完整性校验；排他原子命名防并发同名覆盖；进度更新节流且不频繁全量写盘；休眠唤醒与 Wi-Fi 切换自动刷新基线与重连；Android 锁屏通用麦带安全超时的 `PARTIAL_WAKE_LOCK` 与异常释放加固。

---

## 目录结构

```text
saydra-link/
├── desktop/            # Windows 端（Electron + TypeScript + Preact + sherpa-onnx SenseVoice）
├── android/            # Android 端（Kotlin + Jetpack Compose + OkHttp4 + ZXing）
├── shared-rules/       # Windows 与 Android 共享学科规则库（subject-rules.json）
├── docs/               # 架构、配对使用说明与测试验收记录
├── LICENSE             # MIT 许可证（完整保留原作者 PPory 版权声明）
└── UPSTREAM.md         # 上游基准版本、参考开源项目致谢与改动说明
```

---

## 从源码构建与测试

### 1. 准备本地 SenseVoice 模型（Windows 离线识别）
下载上游 [sherpa-onnx SenseVoice int8 模型](https://github.com/k2-fsa/sherpa-onnx/releases)（`sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09`），将 `model.int8.onnx` 与 `tokens.txt` 放入：

```text
desktop/data/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09/
```

### 2. 构建与测试 Windows 端（Node.js 22+ / 26+）

```bash
cd desktop
npm install
npm run typecheck
npm run test:v051
npm run test:hotkey
npm run test:bailian
npm run test:v050
npm run test:lan
npm run test:paste
npm run test:db
npm run bench:v050
npm run dist
```

### 3. 构建与测试 Android 端（JDK 17 + Android SDK 34）

```bash
cd android
./gradlew testDebugUnitTest
# 使用正式 keystore.properties 构建：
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
- `v0.5.0` 语音识别三链路架构、防幻觉提示词隔离、多层热词能力矩阵与独立评测方法参考了开源项目 [zephyr4123/speakmore](https://github.com/zephyr4123/speakmore)（MIT License），仅学习其公开架构设计与开源实践，未嵌入或依赖任何私有云端服务。
- 无广告、无会员、无登录系统、不依赖 WO Mic。
