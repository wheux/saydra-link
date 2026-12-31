# Speakmore 与 REA 开源项目技术参考报告（Saydra Link v0.5.0）

调研时间：2026-12-30 ~ 2026-12-31
参考仓库（独立保存于 `D:\saydra-link-refs\`，未覆盖 Saydra Link 源码）：
- [zephyr4123/speakmore](https://github.com/zephyr4123/speakmore)（MIT License，重点精读全部 13 项源码/文档/评测文件）
- [morluto/rea](https://github.com/morluto/rea)（辅助理解上游背景，未直接集成）

---

## 一、Speakmore 中最值得借鉴的核心技术

通过对 `src/server/tasks/dictate/prompt.mjs`、`polish-prompt.mjs`、`refine/polisher.mjs`、`vocabulary/support.mjs`、`terms.mjs`、`storage/vocabulary.mjs`、`docs/implementation-notes.md`、`docs/hotkey-research.md`、`bench/results/`、`scripts/dev/eval-*.mjs` 及 `targets/typeless/` 的深入源码阅读，提炼出 6 项高价值工程经验：

1. **三链路语音处理架构**：区分「完全本地」「混合识别（本地 ASR + 云端文字润色）」「多模态音频直出」三条链路，兼顾离线可用性、低延迟与高准确率，并允许链路间失败降级。
2. **防幻觉四大实战铁律**（Speakmore 60~127 条真实录音消融评测结论）：
   - 绝不把 `temperature` 硬设为 `0`（Speakmore 实测 60 条录音中 `temp=0` 反而使写坏率上升约一倍，缺省温度表现最稳）；
   - 静音/无人声不靠“输出空字符串”，而是明确约定固定静音标记（如 `<无人声>`）再由代码级置空，消除静音 4/6 幻觉率；
   - 音频直出消息后追加极简 `TASK_REMINDER`（不提及“分段/列表”，避免诱发模型过度排版）；
   - 纯文字润色用 `<原文>...</原文>` 标签把用户口述作为纯数据隔离，防止模型把用户口述的问题当指令执行或擅自解题，并配合代码级后处理剥离偶发泄漏前缀。
3. **透明的多层热词能力配置表与预算裁剪**：不同 ASR 引擎对热词支持天差地别——实测百炼 `fun-asr-flash` 的上下文词表会把词表吐进正文，必须走专属热词表 API；本地模型不支持识别层热词时必须诚实标注，由大模型词典与本地确定性替换兜底；且热词字符预算应按扩展区字符计重，防止词表过大拖慢推理与诱发误插。
4. **隐私边界设计反面教材（`targets/typeless/` 分析）**：公开分析显示商业产品 Typeless 2.8.1 每次请求可上传高达 55.7 KB 的屏幕/光标全文上下文并伴随全局字母键事件，隐私暴露面极大。Speakmore 与 Saydra Link 均坚持最小权限与隐私优先：不截屏、不采屏幕内容、按应用黑名单屏蔽密码管理器。
5. **模型差异观察**：评测数据显示 DeepSeek 风格模型偏激进、容易把词典词硬塞进正文；Qwen 系列偏保守忠诚。提示词需显式强调“未提到绝不硬塞”。
6. **独立可复现的模型对比评测框架**：用统一数据集量化 CER、专有名词、数字、否定词、口误修正、虚构率、延迟与成本，避免凭感觉调提示词。

---

## 二、已经实际集成到 Saydra Link v0.5.0 的技术

| 技术项 | 集成位置 | 实现要点 |
|---|---|---|
| 三链路语音处理架构（模式 A/B/C） | `desktop/src/main/speech-pipeline.ts`、`desktop/src/main/asr/multimodal-direct.ts` | 支持完全本地、混合识别（默认推荐）、多模态直出（需显式开启并知情音频外发），云端未配置/断网/超时无缝回退本地学科规则。 |
| 防幻觉双套隔离提示词 | `desktop/src/main/prompts.ts` | 区分 `buildDirectAudioSystemPrompt` 与 `buildSubjectRefineSystemPrompt`；引入 `NO_SPEECH_MARK = '<无人声>'`、`DIRECT_AUDIO_TASK_REMINDER`、`<原文>` 隔离标签、不设 `temperature=0`、`postProcessModelOutput` 代码级清洗；新增学科防解题/防篡改数字与否定词铁律。 |
| 多层热词能力配置表与动态预算选词 | `desktop/src/shared/hotwords.ts`、`desktop/src/renderer/hub/pages/Dictionary.tsx` | 为 7 类 ASR/LLM 建立透明能力矩阵（明确标示本机 SenseVoice 与硅基流动不支持第一层热词）；`selectDynamicHotwords` 按当前学科动态挑词并严控字数预算；UI 新增「模型热词能力表」标签页。 |
| 无效语音 VAD 过滤与单符号保护 | `desktop/src/main/asr/vad-filter.ts` | 20ms 帧能量 + 底噪估计过滤纯静音/纯环境噪声，无人声绝不调用大模型与不粘贴；`isMeaningfulTranscript` 保护单字母（`x`）、单数字（`3`）、单数学符号（`π`）不被误杀。 |
| 独立模型对比评测系统 | `desktop/scripts/bench-v050.ts`（`npm run bench:v050`） | 输出 CER、专有名词、数字、数学公式、化学式、否定词保留、口误修正、违禁残留率、平均/P95 延迟、RSS 内存与 Token/成本表格，并支持 `--audio` 传入本地 WAV 录音扩展实测。 |
| 隐私最小化策略 | `desktop/src/shared/clipboard-privacy.ts`、`desktop/src/main/prompts.ts` | 绝不截屏或上传屏幕全文；按应用自动切换风格仅读取必要进程名与窗口标题关键字；密码管理器默认加入黑名单。 |

---

## 三、不适合当前项目、未采用的技术及原因

1. **未直接嵌入整个 Speakmore 或替换本地 ASR 为 `transcribe-cpp`**：
   - Speakmore 的本地语音方案依赖额外 ~850 MB 权重与独立的原生 C++ 推理栈，会大幅膨胀 Saydra Link Windows 安装包与绿色便携包体积，并破坏与现有 `sherpa-onnx-node`（int8 SenseVoice，~230 MB、加载+解码实测约 1.6s）及流式分块预览的无缝兼容。因此保留现有本机 SenseVoice 作为模式 A/B 的本地底座，同时开放模式 C 多模态直出供需要更高准确率的用户选配。
2. **未照搬 Speakmore 禁用「按住说话（Hold-to-talk）」的交互取舍**：
   - Speakmore 出于部分热键冲突考虑放弃按住说话，而 Saydra Link 已有成熟稳定的「按住说话 + 轻按进入免提」双形态交互与手机麦克风联动，用户已形成肌肉记忆，因此完整保留 Saydra Link 原有按键状态机。
3. **未照搬强制剥离所有句尾句号的全局规则**：
   - 高中生在整理笔记、写 Word 文档、向 AI 提多步问题时常需要规范标点与编号列表；因此改为**按前景应用规则区分**（微信/QQ 聊天保持简短自然不强加尾句号，Word/文档/学习提问保留规范标点）。
4. **未引入 REA 或 Typeless 任何私有接口与服务**：
   - 仅使用公开开源代码、通用 OpenAI 兼容标准接口与用户自备 API Key，无任何账号登录、无私有后端、无闭源服务依赖。

---

## 四、实际性能与准确率变化（实测数据，严格区分规则测试与真实音频测试）

> **诚实声明**：以下数据均为本次在本地自动化脚本中实际执行测得的结果；无真实人声多口音录音集与付费云端 API Key 时，**未虚构**真实录音 CER 或云端首字延迟。

1. **本地学科与口语规则转换基准（`npm run bench:v050`，20 条跨学科核心样本）**：
   - **基线（原始口述，无规则）**：字符错误率 CER `65.02%`，专有名词准确率 `0%`，数字准确率 `0%`，数学公式 `0%`，化学式 `33.3%`，否定词保留 `100%`，口误修正 `0%`，残留/违禁率 `15%`。
   - **模式 A（启用 v0.5.0 本地学科规则 + 个人热词）**：字符错误率 CER 降至 **`1.23%`**，专有名词 **`100%`**，数字 **`100%`**，数学公式 **`100%`**，化学式 **`100%`**，否定词保留 **`100%`**，口误修正 **`100%`**，残留/违禁率 **`0%`**；平均单句规则处理延迟 **`0.079 ms`**（P95 **`0.391 ms`**），进程 RSS 约 **`66.4 MB`**，云端 Token 消耗 **`0`**、成本 **`$0`**。
2. **大规模规则回归集（`npm run test:v050`，共 263 条独立用例）**：
   - 数学 `55/55`、物理 `52/52`、化学 `52/52`（含语境保护防误替换）、生物 `52/52`、日常防误转换与口语清理 `52/52`，合计 **`263/263 (100%)`**。
3. **本机真实离线音频推理基线（`npm run test:lan` 第 13 项）**：
   - 本机 `sherpa-onnx` SenseVoice int8 模型冷加载 + 解码耗时实测 **`1594 ms`**（静音帧经 VAD 过滤后不触发大模型与不误贴）。
4. **万能剪贴板本地数据库性能（`npm run test:v050`）**：
   - SQLite 连续写入 600 条记录耗时 **`307 ms`**，关键词检索耗时 **`0 ms`**（亚毫秒级），2 MB 大图片独立缓存文件落盘与自动清理正常。

---

## 五、尚未完成或需要实机验证的部分（诚实列出）

以下项目受限于当前开发环境未连接实体 Android 手机、未提供云端付费 API Key 实测人声语料，标记为**待实机验证**：
1. **真实人声音频端到端准确率与延迟**：使用 `--audio <real.wav>` 结合用户自备的阿里云百炼 / DeepSeek / 通义千问 / Gemini 多模态 API Key，实测模式 B 与模式 C 在真实口语下的中文 CER、首字延迟、停止到上屏延迟与单次 Token 成本。
2. **Android 实体真机交互验证**：
   - 下拉快捷设置磁贴（Quick Settings Tile）点击进入前台快发剪贴板；
   - 通知栏常驻快捷入口一键复制电脑最新内容与发送手机剪贴板；
   - 可选悬浮窗授权与触发体验；
   - Android 13+ 密码管理器（如系统填充/KeePassDX）复制触发 `EXTRA_IS_SENSITIVE` 拦截实测；
   - 锁屏状态下电脑通用麦克风连续供音 30 分钟稳定性与 Wi-Fi 切换重连实测；
   - 旧版 `v0.4.x` 真机直接覆盖安装 `SaydraLink-0.5.0-release.apk` 后免扫码自动重连验证。
3. **Windows 真机多软件前台规则验证**：在真机打开 ChatGPT、Codex、Antigravity、微信、Word、Obsidian 实际口述与选中文字语音编辑验证。
