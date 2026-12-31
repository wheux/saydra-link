# Saydra Link · iPad 客户端开发交接

**目标设备**　iPad Pro 2022，横屏、竖屏及分屏。用户没有 iPhone，不能依赖 iPhone 扫码、中转或认证。建议 SwiftUI，最低版本先按 iPadOS 17 设计，开工前确认实机版本与开发签名条件。

**使用顺序**　优先完成拍题 → 补充问题 → 分享给 Orca / ChatGPT。其次实现电脑备用麦克风，可与 Android 同时配对在线。第三步是分段 AI 草稿和传文字。文件互传保持现状，不扩展。本文是开发规格，尚未生成 iOS 工程、IPA 或签名。

**代码基线**　[Saydra Link](https://github.com/wheux/saydra-link) 0.7.0，Android versionCode 10。请使用 0.7.0 双端配合联调，尤其是主麦切换的 primary_changed 回执。交接包 reference 目录提供协议与实现片段，完整工程以仓库为准。已使用 0.7.0 源码时无需重复应用补丁。

## 1　首屏和交互

沿用 desktop/resources/icon.png 的白底黑色声波标识，iOS 图标按素材目录要求准备不透明母版。浅灰绿背景、深绿主操作、黑白正文；支持深色、高对比、动态字号和键盘操作。三项导航分别为「拍题」「AI 草稿」「通用麦」，设置收纳配对、授权管理、隐私和诊断。大屏用 NavigationSplitView，窄分屏切单列，不按设备名称写死尺寸。每个工作区保留滚动位置和未发送内容。

~~~text
┌──────────┬────────────────────────┬──────────────────┐
│ Saydra   │ 第 2 页 / 共 3 页       │ 想问什么          │
│ 拍题     │                        │ [检查我的过程 ▾]  │
│ AI 草稿  │   原图 · 缩放 · 框选     │ [第二问，为什么…] │
│ 通用麦   │                        │ [追加口述] [撤销] │
│          │ [原图] [矫正] [裁剪]    │ [预览并分享]      │
│ 设置     │ 缩略图  1  2  3  ＋      │ [复制问题]        │
└──────────┴────────────────────────┴──────────────────┘
~~~

通用麦推流期间，所有页面顶部常驻「正在向某电脑供音」或「已静音」，提供静音和停止。切换到拍题、草稿、设置、分屏或分享弹窗不得主动关闭通用麦。不要在 SwiftUI 的 onDisappear 中销毁录音。音频、连接、页面和配对分别建模，由 App 级对象持有。

## 2　拍题和分享是首要交付

1. 无需电脑、无需登录即可拍题。使用 [VisionKit 文档相机](https://developer.apple.com/documentation/visionkit/vndocumentcameraviewcontroller) 多页扫描，另提供普通彩色拍照、PhotosPicker 导入、文件或截图导入。拍摄支持自动裁边、透视校正、阴影处理和手动改框。始终保留彩色原图及红笔、铅笔痕迹，增强效果可撤销。按页保存旋转与裁剪，支持长按排序、删除、重拍、选中部分页。
2. 预览区可缩放和框选单题，用 Apple Pencil 标注。分享前展示选中的页数、顺序、裁剪区域和最终问题。图片默认只存在本地临时目录，导出副本去除 GPS 等元数据。清空前提供确认，分享取消、目标不可用、App 进后台时保留未完成草稿。
3. 同时支持键入与分段口述。优先使用键盘听写；如另接系统语音识别，请求必要权限并说明离线能力。通用麦占用录音时，禁止第二路录音抢占，提示键入或由用户明确结束供音。不要把原始语音自动发送给其他应用。
4. 提问模板可编辑，默认「检查我的过程」。将模板、用户补充文字和选中图片一同预览。不要强制先 OCR；公式、图形和手写应随原图传递。可选 [Vision 文本识别](https://developer.apple.com/documentation/vision/vnrecognizetextrequest) 提取可编辑文字，对不确定字符标「待辨认」。电脑 OCR 仅在用户点选后调用，并提示会发送给电脑配置的识别服务。
5. 主操作通过 [UIActivityViewController](https://developer.apple.com/documentation/uikit/uiactivityviewcontroller) 分享文件 URL 数组和单独一条问题文本，iPad 弹窗锚定分享按钮。用户从系统面板选 Orca 或 ChatGPT。不要假设目标应用提供扩展、私有 URL Scheme、接受混合载荷或能自动发送。若只收图片，提供「复制问题＋只分享图片」；若目标不在列表，提供「复制问题」「存入文件」「拖到另一侧窗口」。目标 App 打开后由用户确认发送。系统面板完成不代表对话已发送。
6. 首版不需要服务端、ChatGPT 密钥或跨 App 自动点击。建议额外提供分屏拖拽整组图片、分享扩展接收其他 App 截图。扩展如需共享草稿，使用独立 App Group 容器，不共享配对令牌。

### 可直接预置的学习模板

| 名称 | 初始文案 |
| --- | --- |
| 检查我的过程 | 按题号和小问逐步核对我的笔记，找出首次出错的位置，分别说明错误原因、正确改法和用到的知识。字迹不清处标为待辨认，不猜写。 |
| 只给提示 | 先指出哪个题干条件能提示下一步，只给一个提示，等我继续，不给最终答案。 |
| 高中详解 | 在高中范围内按小问作答。每一步先指出题干线索，再说明方法、适用条件、推导和用到的知识。 |
| 查漏补缺 | 结合我的解法归纳易错概念、适用条件和本题用法。 |
| 同类变式 | 根据我的错误出一道同类变式，先不附答案。 |

## 3　AI 草稿

每次听写结束追加一段，不靠连续录音跨越长时间思考。标记要求、背景、限制、验收或问题，可修改、调整顺序、撤销删除。支持暂停收集、继续追加、原文对照。模板「直接提问」「先讨论」「交给 Codex」。选择模板后生成可编辑预览，确认复制或分享；没有确认不发送，不覆盖手改内容。仅在明确改口时使用最后确认的同类值，保留否定、公式、题号、单位、路径和未撤销约束。

- “明天下午三点，不对，四点” → “明天下午四点”。
- “保存到 C 盘，啊不对，D 盘” → “保存到 D 盘”。
- “这个结论不对，所以选 B”“不是 A 而是 B”“AA、11、−3.2”保留原义。
- 参考本次 desktop/src/renderer/hub/pages/Conversation.tsx 和 desktop/src/shared/speech-engine.ts。显示原稿、本地预览、可选模型结果；模型失败时保留可编辑原稿。AI 只重组指令，不替用户执行或回答。

## 4　与现有 Windows 互联

### 4.1 配对与身份

使用 [局域网权限说明](https://developer.apple.com/documentation/bundleresources/information-property-list/nslocalnetworkusagedescription)、相机与麦克风用途文案，按按钮触发申请。拒绝局域网时仍能使用本地拍题。电脑端在手机互联中开启接收器，生成一次性二维码。默认端口 48765，以二维码实际值为准。扫码 JSON 如下，示例全为占位值。

~~~json
{"v":1,"sid":"pc-id","ips":["192.168.1.20"],"port":48765,"fp":"<64位小写十六进制SHA-256>","code":"012345","exp":1893456000000,"name":"Study PC"}
~~~

- 校验协议版本、合法局域网地址、端口、6 位字符串及 exp 毫秒时间。仅连接用户确认的电脑。默认配对期 120 秒，过期或配对码耗尽时让电脑刷新；禁止循环试码。
- HTTPS 与 WSS 使用同一电脑证书。用 TLS 握手实际叶证书 DER 的 SHA-256 与 fp 完整比对，校验成功后才发送配对码或凭据。仅对当前受信目标做定向校验，禁止全局关闭证书验证或跟随跨主机重定向。手动配对可先 GET /api/v1/cert-info，核对电脑显示的证书短码（指纹前 8 位，形如 A1B2-C3D4）和实际完整指纹，再固定完整指纹与 serverId。优先扫码。
- POST /api/v1/pair，Content-Type 为 application/json。发送 {"code":"012345","deviceName":"学习 iPad Pro","appVersion":"0.1.0"}。不填 androidVersion。成功响应包含 serverId、deviceId、deviceToken、pcName、protocolVersion、certFingerprint、audioFormat 等。与扫码身份比对后保存。令牌仅放 Keychain，标记仅本机可用，切勿从 Android 复制 deviceId/token。不要在日志、剪贴板、截图或云备份中暴露凭据。
- [URLSessionWebSocketTask](https://developer.apple.com/documentation/foundation/urlsessionwebsockettask) 连接 wss://<IP>:<port>/ws/v1。请求头 Authorization 为 Bearer 加空格和 deviceToken，另带 X-Device-Id 为 deviceId。先收到 hello，再校验 serverId 与 protocolVersion，读取 virtualMicReady、micSelected、supportedSampleRates、supportedEncodings、ocrReady 等能力，未知字段忽略。持续循环 receive，文本 JSON，二进制传音频。电脑每 10 秒发 WebSocket Ping，25 秒未响应会清理，确认系统自动 Pong 正常。
- 同一设备新连接替换旧连接时旧端收到 4002，应暂停抢连。4001 同样暂停。明确撤销 4003 或 403 且 X-Saydra-Auth-Reason 为 revoked 时终止录音并移除对应授权。401、网络异常或超时不自动删配对；证书或 serverId 变化阻止发送并提示复核。网络重试可用 1、2、4、8 秒加抖动。只维持一个重连任务，忽略旧 socket 回调。换 IP 先用已固定证书和 serverId 重新核验。

### 4.2 主麦切换和音频协议

Windows 端开启接收器、配置通用麦虚拟输出，例如写入 CABLE Input，目标应用选择 CABLE Output。iPad 和 Android 可同时在线，各自持有独立身份。每次仅一台供音。手机失效时，在电脑首页选择 iPad，或在旧会话已释放后直接从 iPad 开麦。切换成功只改变选择，不可无提示远程开麦。

1. 用户点开始，检查权限、hello.virtualMicReady、音频路由，先发 mode.state 再发 audio.start。每次启动使用新的小写 UUID。以下是完整单帧示例的控制消息，实际应用按时序逐条发送。
~~~json
{"type":"mode.state","mode":"system_mic"}
{"type":"audio.start","sessionId":"00112233-4455-6677-8899-aabbccddeeff","purpose":"system_mic","encoding":"pcm_s16le","sampleRate":48000,"channels":1,"frameMs":20}
~~~
2. 匹配同一 sessionId 的 audio.ack 且 status 为 recording 后才显示供音中并传二进制帧。收到 audio.rejected 展示 reason、释放采集。已有其他设备推流时，提示去电脑首页切换，不能自动反复抢占。若超时，发送 audio.cancel 并回到待机。
3. 用 [AVAudioEngine](https://developer.apple.com/documentation/avfaudio/avaudioengine) 采集。通过系统音频会话协商实际输入格式，用 AVAudioConverter 转为 48 kHz 单声道有符号 16 位小端 PCM。以 960 个采样组成 20 ms 帧，先用无压缩 PCM，后续才实现 IMA-ADPCM。每个 WebSocket 二进制消息一帧，不加 WAV 头，不包装 Base64。音频线程只入有界队列，串行发送，拥塞时丢旧帧，不累积秒级延迟。
4. 音频头固定 24 字节，PCM 用 1920 字节，整帧 1944 字节。序号从 0 递增，静音时持续发等长全零 PCM。UUID 按去连字符的十六进制顺序写入，避免 Windows GUID 混合端序。

| 字节偏移 | 长度 | 内容 |
| --- | ---: | --- |
| 0 | 2 | 魔数 53 4C |
| 2 | 1 | 版本 01 |
| 3 | 1 | PCM 标志 00 |
| 4 | 16 | sessionId 原始字节 |
| 20 | 4 | seq，无符号大端 |
| 24 | 1920 | PCM16LE |

上例 seq=0 的帧头必须为 `53 4c 01 00 00 11 22 33 44 55 66 77 88 99 aa bb cc dd ee ff 00 00 00 00`。可用 desktop/src/main/lan/protocol.ts 的 encodeAudioFrame 与 decodeAudioFrame 对照。先发 50 帧静音，校验 48,000 个采样、1 秒音频、无帧序异常，再测试实际声音。

5. 切页面仅改变本地 UI，推流中始终保留 system_mic。旧 Windows 端会在收到 mic 或 text 时结束通用麦。切回通用麦不能重新建立 session。音量、静音、当前电脑和按钮状态都要同步。应用内的主动停止和异常中断分别发送以下消息，两者二选一。
~~~json
{"type":"audio.end","sessionId":"00112233-4455-6677-8899-aabbccddeeff","totalFrames":50,"totalSamples":48000}
{"type":"audio.cancel","sessionId":"00112233-4455-6677-8899-aabbccddeeff","reason":"mic_error"}
~~~
6. 主动停止先关本地采集，不等待网络。正常结束会收到 audio.result。电脑切换设备时旧端会收到同类回执，purpose 为 system_mic、status 为 stopped、reason 为 primary_changed。只处理与当前活动 sessionId 一致的终止消息，清空队列、释放录音，禁止自动抢回。先前会话的迟到回执不能关闭新会话。
7. 断线、证书变化、撤销授权、来电或音频系统中断及时释放采集。连接重试与开麦是两个状态。默认仅恢复连接。可选的供音恢复需由用户明确启用，仅适用于 30 秒内同一授权、前台、网络短断且没有任何手动停止或其他设备接管。锁屏供音按 iPadOS 后台音频能力和权限实现并真机验证，不通过播放静音保活。
8. 电脑使用手机麦克风作为听写源且通用麦已启动时，电脑快捷键可从现有 PCM 流分流。独立远程听写是下一阶段：收到 remote.trigger 的 start、stop、cancel 时按 triggerId 发 remote.ack。未授权、后台限制或功能未实现要明确返回 ok=false 和 reason、detail，不可假装已开始。成功时另发 purpose=dictate 的 audio.start，附同一 triggerId 和新 sessionId，结果经 audio.result 返回。

### 4.3 文字和可选的电脑 OCR

- 用户确认发到电脑后，发 `{"type":"text.send","msgId":"<UUID>","text":"第二问有什么问题？","refine":"raw","createdAt":1893456000000}`。接收 text.ack，按 msgId 匹配 pasted、manual_copy、rejected 或 error。已送达电脑不等于对话已发送。超时保留原文，重试同一未改稿沿用同一 msgId，编辑后新建 ID。电脑端有缓存，不能假设其跨进程永久去重。
- 桌面 AI 对话页在前台且开启收集时可接收分段文本。其他场景按现有焦点策略处理，不自动按回车。对 Orca / ChatGPT 的本地分享无需经过该接口。
- 可选电脑 OCR 使用 HTTPS POST /api/v1/ocr/recognize，鉴权头与 WebSocket 相同，Content-Type 为 application/json。示例 `{"imageDataUrl":"data:image/jpeg;base64,<内容>","subject":"auto","format":"markdown","delivery":"preview_only"}`。HTTP 请求体上限 12 MiB（含 Base64 和 JSON），逐页压缩并预检。成功读取 ok、text，失败保留图片并展示 error。默认绝不自动粘贴。不要让 4 MiB 限制的 WSS 通道承担大图。
- 诊断只记时间、状态、错误码、音频路由和帧统计，禁止记录题目、令牌、完整二维码、音频或口述正文。

## 5　验收清单

| 场景 | 通过标准 |
| --- | --- |
| 断开电脑，关闭局域网授权 | 能拍两页、手动框选、保留红笔、补充问题、打开分享面板 |
| iPad 横屏、竖屏、分屏 | 键盘不盖住主要操作，分享弹窗定位正确，取消后图片和草稿无损 |
| Orca 和 ChatGPT 分别验证 | 记录目标版本、是否支持图文混合分享、是否保留顺序；若缺失可用复制和拖拽完成 |
| 分段纠错 | 时间、盘符改口可用；否定、单位、题号、基因型保留；可回看原文 |
| 手机与平板同时在线 | 不互踢，任一副设备退出不打断主麦；拒绝未验证证书 |
| Android 正在推流 | 在电脑切换到 iPad，旧手机立即停止且不抢回；在 iPad 点开始后电脑能录到声音。再反向验证 |
| 手机突然关机 | 旧连接清理后平板能开麦，不用重新配对。清理前提示等待或切换 |
| 供音时切页面、静音、停止 | 会话 ID 不变，静音只传零值，停止后电脑无尾音，回页面不自动开麦 |
| 断网、来电、撤销、迟到消息 | 不误开麦、不误删授权、无重复输入或残留录音 |
| 构建交付 | 提供完整工程、依赖和签名说明、可复现构建命令、协议单测、真机日志摘要及未通过项。没有实机证据时标记待验证 |

## 6　与已有代码对照

- 配对和固定证书：desktop/src/main/lan/{pairing,certs,server}.ts，android/app/src/main/java/com/saydralink/app/network/{PairClient,PinnedTlsFactory,LanSessionClient}.kt。
- 二进制与会话：desktop/src/main/lan/{protocol,phone-source,server}.ts。切换入口在 desktop/src/renderer/hub/pages/Home.tsx 和 settings/PhoneLinkPanel.tsx。
- UI 和生命周期示例：Android 的 ui/AppController.kt、ui/MainScreen.kt、ui/DraftTools.kt；桌面 AI 草稿见 desktop/src/renderer/hub/pages/Conversation.tsx。
- Windows 联调在 desktop 下运行 npm run test:v060、npm run test:lan、npm run test:conversation。本次双设备测试使用模拟客户端，不能替代 iPad 真机验证。
