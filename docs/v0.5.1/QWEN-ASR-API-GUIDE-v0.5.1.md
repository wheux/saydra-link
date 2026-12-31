# Saydra Link v0.5.1 阿里云百炼千问实时语音识别 (`qwen3-asr-flash-realtime`) API 接入说明

---

## 一、模型概览与能力矩阵

`v0.5.1` 在阿里云百炼实时流式语音识别引擎中新增 `qwen3-asr-flash-realtime`，与原有模型统一纳入可扩展目录管理（`BAILIAN_MODEL_CATALOG`）：

| 模型 ID | 显示名称 | 底层通信协议 | 热词 / 上下文能力 | 推荐场景 |
| --- | --- | --- | --- | --- |
| **`qwen3-asr-flash-realtime`** | **Qwen3-ASR Flash 实时（推荐）** | **OpenAI-Realtime 兼容 WebSocket** | `corpus.text` 上下文热词（自动注入个人词典与当前学科高频词） | 中英混合、科技/学科专有名词、实时动态修正、日常与学习主力 |
| `fun-asr-realtime` | Fun-ASR 实时 | DashScope Inference WebSocket | 云端自定义热词表 (`vocabulary_id`) | 中文口述与传统实时听写 |
| `paraformer-realtime-v2` | Paraformer 实时 v2 | DashScope Inference WebSocket | 云端自定义热词表 (`vocabulary_id`) | 多语种及稳定备用 |

> **关键原则**：
> - 识别模型与文字润色模型完全解耦：你可以选择 `qwen3-asr-flash-realtime` 做语音识别，同时保留已配置好的 `qwen3.8-flash`（或其他 OpenAI / Anthropic 兼容模型）做文字润色，且可直接复用同一枚阿里云百炼 API Key。
> - 「电脑通用系统麦克风」模式始终只做局域网纯音频直通，**绝不调用任何云端识别 API，不产生 API 费用**。

---

## 二、官方 Realtime WebSocket 协议实现细节

`qwen3-asr-flash-realtime` 不兼容旧版 `/api-ws/v1/inference`（`run-task`/`finish-task`）协议，`v0.5.1` 严格按阿里云百炼官方文档实现独立协议链路（见 `desktop/src/main/asr/bailian.ts`）：

1. **连接地址与认证头**：
   - URL：`wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime`
   - Headers：
     - `Authorization: Bearer <DASHSCOPE_API_KEY>`
     - `OpenAI-Beta: realtime=v1`
2. **会话初始化 (`session.update`)**：
   - 建连后立即下发 `modalities: ["text"]`、`input_audio_format: "pcm"`、`sample_rate: 16000`；
   - `input_audio_transcription` 中携带 `language: "zh"` 与按当前学科动态筛选后的 `corpus: { text }`（控制长度防污染与控成本）；
   - `turn_detection` 默认按手动提交模式（`null`）运行，配合按键松开或手机停录精确界定整句边界，避免说话停顿半秒就被服务端误截断。
3. **预建连缓冲与流式上传 (`input_audio_buffer.append`)**：
   - 按下快捷键或手机开麦瞬间开始采集的 16kHz 单声道 PCM16 帧在握手完成前进入内存队列，收到 `session.updated` 后按序 Base64 编码立即补发，保证句首不吞字。
4. **实时动态修正与防重贴**：
   - 监听 `conversation.item.input_audio_transcription.text`，实时合并已定稿片段（`text`）与动态修订草稿（`stash`）驱动悬浮字幕；
   - 监听 `conversation.item.input_audio_transcription.completed`，按 `item_id` 严格去重并固化定稿段落，避免重复拼接。
5. **尾句完整确认与优雅结束**：
   - 停止录音时依次发送 `input_audio_buffer.commit` 与 `session.finish`，等待服务端回传 `session.finished` 后再结算最终文本（带超时保护与主动取消支持），确保最后几个字不丢失。

---

## 三、用户配置步骤

1. 打开 Saydra Link → **设置 → 语音识别**。
2. 语音识别引擎选择「**阿里云百炼（实时流式）**」。
3. 若此前已在润色模型或百炼引擎填过 API Key，无需重复填写（留空自动复用已加密保存的本地 Key）；新用户可在阿里云百炼控制台申请 API Key 后填入。
4. 在「**识别模型**」下拉菜单中选择 **`Qwen3-ASR Flash 实时 (qwen3-asr-flash-realtime)`**。
5. （可选）在「**备用识别模型**」中选择 `fun-asr-realtime` 或 `paraformer-realtime-v2`，当主模型发生可恢复服务端异常时自动提示并支持切换。
6. 确认「**文字润色**」页面继续保留原有润色模型（如 `qwen3.8-flash`）与偏好设置。

---

## 四、连接测试、实录识别测试与用量统计

在百炼识别模型卡片中直接提供以下运维与验证工具：

1. **测试 API 连接**：实际向 `qwen3-asr-flash-realtime` 发起 Realtime WebSocket 握手并校验 `session.updated`，直接展示真实握手耗时（ms）；若 Key 无效、余额不足（Arrearage）、限流（Throttling）或网络异常，给出可读中文报错。
2. **实际语音识别测试（3 秒实录）**：使用当前选定的麦克风录制 3 秒语音并直连当前所选模型完成端到端流式识别，返回实际识别文字、首字/建连耗时与停录到定稿耗时，方便快速验收模型与网络质量。
3. **本地用量统计**：记录当前本机的累计识别次数与音频总时长（秒/分钟），便于自行估算阿里云百炼按量计费消耗，并支持随时一键清零。

---

## 五、安全与隐私声明
- API Key 仅通过操作系统安全存储保存在用户本机配置中，绝不写入源码、日志、测试报告或 Git 仓库。
- 使用云端实时识别（如 `qwen3-asr-flash-realtime`）时，录音音频会经 TLS 加密传输至阿里云百炼官方接口；若需完全离线不上传任何音频，随时可切回「**本地 SenseVoice（完全离线）**」。
