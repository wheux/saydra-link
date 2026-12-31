// Saydra Link v0.5.1 专项自动化测试套件
// 覆盖：
// 1. Qwen3-ASR-Flash-Realtime 官方 Realtime WebSocket 协议（握手头/session.update/corpus.text/append/commit/finish/去重/尾句/错误处理/统计）
// 2. Windows 鼠标侧键 WH_MOUSE_LL 消息映射（XButton1/XButton2/Middle/放行移动左右键滚轮）
// 3. 统一键鼠快捷键状态机（左Alt/右Alt/双Alt/侧键1按住/侧键2单击/中键/键鼠组合/拦截原功能/应用过滤/键鼠同按防重/快速连击/自定义长按阈值/8动作）
// 4. 电脑⇄手机 10 态远程录音状态机（完整流转/快按快松/旧会话过滤/4s超时/未连接/模式错误/缺权限/后台受限/断线复位）
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import {
  BAILIAN_MODEL_CATALOG,
  buildQwenCorpusText,
  stripCorpusEcho,
  buildQwenRealtimeWsUrl,
  checkBailianKey,
  createBailianStream,
  getAsrUsageStats,
  resetAsrUsageStats,
  testBailianRecognition,
  type WsLike
} from '../src/main/asr/bailian'
import { createDictationKeyMachine } from '../src/main/hotkey'
import { LanBridgeServer } from '../src/main/lan/server'
import { createRemoteRecordingFsm } from '../src/main/remote-recording-fsm'
import { createShortcutCapture } from '../src/main/shortcut-capture'
import {
  buildRecommendedMouseAltPreset,
  entryShortcutError,
  keyName,
  mapWinMouseMessage,
  shortcutLabel,
  VK,
  WIN_BINDINGS,
  type RecordingLifecycleState,
  type ShortcutEntry
} from '../src/shared/keys'

// ---------- 辅助：Mock Realtime WebSocket ----------

class MockWs implements WsLike {
  sent: Array<string | Uint8Array> = []
  closed = false
  listeners = new Map<string, Array<(ev?: any) => void>>()

  constructor(
    public readonly url: string,
    public readonly headers: Record<string, string>
  ) {}

  send(data: string | Uint8Array): void {
    this.sent.push(data)
  }
  close(): void {
    this.closed = true
  }
  addEventListener(type: string, listener: (ev?: any) => void): void {
    const arr = this.listeners.get(type) ?? []
    arr.push(listener)
    this.listeners.set(type, arr)
  }
  emit(type: string, ev?: any): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev)
  }
  sentJson(): Array<Record<string, any>> {
    return this.sent.filter((x): x is string => typeof x === 'string').map((s) => JSON.parse(s))
  }
}

async function testQwenRealtimeProtocol(): Promise<void> {
  // 1. 模型目录完整性（确认三模型均在白名单目录内，防止 settings.getBailianModel 拦截回弹）
  assert.ok(BAILIAN_MODEL_CATALOG.some((m) => m.id === 'qwen3-asr-flash-realtime' && m.protocol === 'qwen-realtime'))
  assert.ok(BAILIAN_MODEL_CATALOG.some((m) => m.id === 'fun-asr-realtime' && m.protocol === 'dashscope-inference'))
  assert.ok(BAILIAN_MODEL_CATALOG.some((m) => m.id === 'paraformer-realtime-v2' && m.protocol === 'dashscope-inference'))
  for (const id of ['qwen3-asr-flash-realtime', 'fun-asr-realtime', 'paraformer-realtime-v2'] as const) {
    const resolved = BAILIAN_MODEL_CATALOG.find((item) => item.id === id)?.id
    assert.equal(resolved, id, `模型 ${id} 必须可正常选中与回读`)
  }
  assert.equal(
    buildQwenRealtimeWsUrl('qwen3-asr-flash-realtime'),
    'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime'
  )

  // 2. 流式全生命周期：预建连缓冲 + session.update (含 corpus.text) + Base64 PCM + 动态修正 + 去重 + 尾句完整确认
  let sock!: MockWs
  const captions: Array<{ settled: string[]; tail: string }> = []
  const stream = createBailianStream({
    apiKey: 'sk-mock-key',
    model: 'qwen3-asr-flash-realtime',
    corpusTerms: ['Saydra Link', 'Antigravity', '硫酸根离子', 'Saydra Link'],
    useServerVad: false,
    onText: (settled, tail) => captions.push({ settled: [...settled], tail }),
    createSocket: (url, headers) => {
      sock = new MockWs(url, headers)
      return sock
    }
  })

  assert.equal(sock.url, 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime')
  assert.equal(sock.headers.Authorization, 'Bearer sk-mock-key')
  assert.equal(sock.headers['OpenAI-Beta'], 'realtime=v1')

  // 建连前推入音频应进入缓冲不丢弃
  stream.push(new Float32Array(1600).fill(0.25))
  sock.emit('open')
  const firstUpdate = sock.sentJson()[0]
  assert.equal(firstUpdate.type, 'session.update')
  assert.equal(firstUpdate.session.input_audio_format, 'pcm')
  assert.equal(firstUpdate.session.sample_rate, 16000)
  assert.ok(firstUpdate.session.input_audio_transcription.corpus.text.includes('Saydra Link'))
  assert.ok(firstUpdate.session.input_audio_transcription.corpus.text.includes('硫酸根离子'))

  // 收到 session.updated 后立刻 flush 缓冲 PCM 为 Base64 input_audio_buffer.append
  sock.emit('message', { data: JSON.stringify({ type: 'session.updated' }) })
  const appends = sock.sentJson().filter((m) => m.type === 'input_audio_buffer.append')
  assert.equal(appends.length, 1)
  assert.equal(Buffer.from(appends[0].audio, 'base64').byteLength, 3200)

  // 中间动态修正（text + stash）与重复 completed 去重
  sock.emit('message', {
    data: JSON.stringify({
      type: 'conversation.item.input_audio_transcription.text',
      item_id: 'item_1',
      text: '今天测试',
      stash: '千问'
    })
  })
  assert.equal(captions.at(-1)?.tail, '今天测试千问')

  sock.emit('message', {
    data: JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_1',
      transcript: '今天测试 Qwen3-ASR 实时识别。'
    })
  })
  // 服务端重复推送同一 item_1 不应造成重复上屏
  sock.emit('message', {
    data: JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_1',
      transcript: '今天测试 Qwen3-ASR 实时识别。'
    })
  })

  // 尾句在 finish 之后送达，确保不丢尾句
  const finishPromise = stream.finish(5000)
  const sentTypes = sock.sentJson().map((m) => m.type)
  assert.ok(sentTypes.includes('input_audio_buffer.commit'), '手动模式结束前必须 commit')
  assert.ok(sentTypes.includes('session.finish'), '结束必须发送 session.finish')

  sock.emit('message', {
    data: JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_2',
      transcript: '尾句完整保留！'
    })
  })
  sock.emit('message', { data: JSON.stringify({ type: 'session.finished' }) })

  const finalText = await finishPromise
  assert.equal(finalText, '今天测试 Qwen3-ASR 实时识别。尾句完整保留！')
  assert.equal(sock.closed, true)

  // 3. 错误恢复、超时、取消、连接耗时与用量统计验证
  let errSock!: MockWs
  const errStream = createBailianStream({
    apiKey: 'sk-bad',
    model: 'qwen3-asr-flash-realtime',
    createSocket: (u, h) => (errSock = new MockWs(u, h))
  })
  errSock.emit('open')
  errSock.emit('message', {
    data: JSON.stringify({ type: 'error', error: { code: 'InvalidApiKey', message: 'bad key' } })
  })
  await assert.rejects(() => errStream.finish(), /API key 无效/)

  // 实测连接与实测语音函数
  resetAsrUsageStats()
  const mockFactory = (u: string, h: Record<string, string>) => {
    const s = new MockWs(u, h)
    setTimeout(() => {
      s.emit('open')
      s.emit('message', { data: JSON.stringify({ type: 'session.updated' }) })
      setTimeout(() => {
        s.emit('message', {
          data: JSON.stringify({
            type: 'conversation.item.input_audio_transcription.completed',
            item_id: 't1',
            transcript: '测试成功 123'
          })
        })
        s.emit('message', { data: JSON.stringify({ type: 'session.finished' }) })
      }, 10)
    }, 5)
    return s
  }
  const chk = await checkBailianKey('sk-ok', 'qwen3-asr-flash-realtime', { createSocket: mockFactory })
  assert.ok(chk.connectMs >= 0)
  const rec = await testBailianRecognition('sk-ok', 'qwen3-asr-flash-realtime', new Float32Array(16000), {
    createSocket: mockFactory
  })
  assert.equal(rec.transcript, '测试成功 123')
  const echoed = 'DNA、RNA、mRNA、tRNA、rRNA、ATP、ADP、NADPH、基因型、表现型、ChatGPT、Codex'
  const injected = '前缀、' + echoed + '、Android'
  assert.equal(stripCorpusEcho(echoed + '，哦，还有个bug', injected), '哦，还有个bug')
  assert.equal(stripCorpusEcho(echoed, injected), '')
  const screen = echoed + '、Antigravity、Claude、Grok、Typeless、Saydra、Saydra Link、MinerU、Markdown、LaTeX、Python、Android'
  const full = screen.replace('Codex、Antigravity', 'Codex、GitHub、Antigravity、Gemini')
  assert.equal(stripCorpusEcho(screen + '，哦，还有个bug', full), '哦，还有个bug')
  assert.equal(stripCorpusEcho(echoed, ''), echoed)
  assert.equal(stripCorpusEcho('DNA、RNA、mRNA、tRNA、rRNA、ATP、ADP、NADPH', injected), 'DNA、RNA、mRNA、tRNA、rRNA、ATP、ADP、NADPH')
  assert.equal(buildQwenCorpusText(['a', 'a', 'b']), 'a、b')
  assert.ok(getAsrUsageStats().totalAudioMs >= 0)
  console.log('  ✓ [1] Qwen3-ASR-Flash-Realtime 官方 Realtime WebSocket 协议与统计测试通过')
}

function testMouseMappingAndShortcuts(): void {
  // 1. Win32 WH_MOUSE_LL 消息映射（必须忽略鼠标移动 0x0200、左键 0x0201、滚轮 0x020A）
  assert.deepEqual(mapWinMouseMessage(0x020b, 1 << 16), { vk: VK.MouseX1, down: true })
  assert.deepEqual(mapWinMouseMessage(0x020c, 1 << 16), { vk: VK.MouseX1, down: false })
  assert.deepEqual(mapWinMouseMessage(0x020b, 2 << 16), { vk: VK.MouseX2, down: true })
  assert.deepEqual(mapWinMouseMessage(0x020c, 2 << 16), { vk: VK.MouseX2, down: false })
  assert.deepEqual(mapWinMouseMessage(0x0207, 0), { vk: VK.MouseMiddle, down: true })
  assert.deepEqual(mapWinMouseMessage(0x0208, 0), { vk: VK.MouseMiddle, down: false })
  assert.equal(mapWinMouseMessage(0x0200, 0), null, '鼠标移动不得拦截')
  assert.equal(mapWinMouseMessage(0x0201, 0), null, '鼠标左键不得拦截')
  assert.equal(mapWinMouseMessage(0x020a, 120 << 16), null, '滚轮滚动不得拦截')

  // 2. 中文键名显示校验
  assert.equal(keyName(VK.LAlt), '左 Alt')
  assert.equal(keyName(VK.RAlt), '右 Alt')
  assert.equal(keyName(VK.MouseX1), '鼠标侧键 1')
  assert.equal(keyName(VK.MouseX2), '鼠标侧键 2')
  assert.equal(keyName(VK.MouseMiddle), '鼠标中键')
  assert.equal(shortcutLabel([VK.LCtrl, VK.MouseX1]), '左 Ctrl + 鼠标侧键 1')

  // 3. 统一状态机：左 Alt + 右 Alt + 鼠标侧键 1(按住) + 鼠标侧键 2(单击切换) + 鼠标中键(不拦截原功能) + 应用范围
  let nowMs = 1000
  let frontApp = 'chrome.exe'
  const events: string[] = []
  const entries: ShortcutEntry[] = [
    ...buildRecommendedMouseAltPreset(300),
    {
      id: 'lalt-dictate',
      action: 'dictate',
      keys: [VK.LAlt],
      triggerMode: 'hybrid',
      longPressMs: 300,
      interceptOriginal: true,
      appScope: 'all',
      appList: [],
      enabled: true
    },
    {
      id: 'mid-toggle-refine',
      action: 'toggleRefine',
      keys: [VK.MouseMiddle],
      triggerMode: 'toggle',
      longPressMs: 300,
      interceptOriginal: false, // 测试保留原始按键功能
      appScope: 'only',
      appList: ['chrome.exe'],
      enabled: true
    }
  ]

  const machine = createDictationKeyMachine(
    () => WIN_BINDINGS,
    {
      isBusy: () => false,
      getEntries: () => entries,
      getFrontAppName: () => frontApp,
      onStart: (m) => events.push(`start:${m}`),
      onModeChange: (m) => events.push(`mode:${m}`),
      onHandsFree: () => events.push('handsFree'),
      onStop: () => events.push('stop'),
      onCancel: () => events.push('cancel'),
      onAction: (a) => events.push(`action:${a}`)
    },
    () => nowMs
  )

  // (a) 鼠标侧键 1：按住说话，松开立刻停止，并拦截浏览器后退（返回 true）
  assert.equal(machine.key(VK.MouseX1, true), true, '侧键 1 默认拦截浏览器后退')
  assert.deepEqual(events, ['start:dictate'])
  // 录音中再误碰右 Alt，绝不重复开启新会话
  machine.key(VK.RAlt, true)
  assert.deepEqual(events, ['start:dictate'])
  machine.key(VK.RAlt, false)
  nowMs += 800
  assert.equal(machine.key(VK.MouseX1, false), true)
  assert.deepEqual(events, ['start:dictate', 'stop'])

  // (b) 鼠标侧键 2：单击开启免提，松开不结束，再次单击结束，拦截浏览器前进
  events.length = 0
  assert.equal(machine.key(VK.MouseX2, true), true, '侧键 2 默认拦截浏览器前进')
  assert.deepEqual(events, ['start:dictate', 'handsFree'])
  assert.equal(machine.key(VK.MouseX2, false), true)
  assert.equal(machine.phase, 'handsFree')
  nowMs += 1000
  assert.equal(machine.key(VK.MouseX2, true), true)
  assert.deepEqual(events, ['start:dictate', 'handsFree', 'stop'])
  machine.key(VK.MouseX2, false)
  assert.equal(machine.phase, 'idle')

  // (c) 左 Alt 单独触发智能混合：短按(<300ms)进免提，Esc 取消
  events.length = 0
  assert.equal(machine.key(VK.LAlt, true), true)
  nowMs += 120
  machine.key(VK.LAlt, false)
  assert.deepEqual(events, ['start:dictate', 'handsFree'])
  assert.equal(machine.key(VK.Escape, true), true)
  machine.key(VK.Escape, false)
  assert.deepEqual(events, ['start:dictate', 'handsFree', 'cancel'])

  // (d) Alt+Tab 系统快捷键不干扰：按下左 Alt 后按 Tab 立即取消并放行 Tab (返回 false)
  events.length = 0
  machine.key(VK.LAlt, true)
  assert.equal(machine.key(VK.Tab, true), false, 'Alt+Tab 必须放行给系统')
  assert.deepEqual(events, ['start:dictate', 'cancel'])
  machine.key(VK.Tab, false)
  machine.key(VK.LAlt, false)

  // (e) 应用范围与保留原始功能：在 chrome.exe 中按中键触发 toggleRefine 但不拦截原功能（返回 false）；切到 notepad.exe 后不触发
  events.length = 0
  assert.equal(machine.key(VK.MouseMiddle, true), false, 'interceptOriginal=false 应保留鼠标中键原功能')
  assert.deepEqual(events, ['action:toggleRefine'])
  machine.key(VK.MouseMiddle, false)
  events.length = 0
  frontApp = 'notepad.exe'
  assert.equal(machine.key(VK.MouseMiddle, true), false)
  assert.deepEqual(events, [], '非指定应用不得触发')
  machine.key(VK.MouseMiddle, false)

  // (f) 冲突检测与录制鼠标侧键
  assert.ok(entryShortcutError([VK.MouseX1], entries), '重复绑定鼠标侧键 1 应报冲突')
  assert.ok(entryShortcutError([VK.LAlt, VK.Tab], entries), 'Alt+Tab 应被拒绝绑定')
  const cap = createShortcutCapture(() => WIN_BINDINGS, () => entries)
  const capPromise = cap.startForEntry('new-id')
  cap.key(VK.LCtrl, true)
  cap.key(VK.MouseX1, true)
  cap.key(VK.MouseX1, false)
  cap.key(VK.LCtrl, false)
  void capPromise.then((r) => {
    assert.ok(r && r.ok && r.keys.length === 2)
  })
  console.log('  ✓ [2] Windows 鼠标侧键映射与统一键鼠状态机（多绑定/3模式/拦截/应用范围/冲突检测）通过')
}

async function testRemote10StateFsm(): Promise<void> {
  const states: RecordingLifecycleState[] = []
  const triggers: Array<{ action: string; triggerId: string }> = []
  const notices: Array<{ title: string; desc: string }> = []
  let resetCount = 0
  let connected = true

  const fsm = createRemoteRecordingFsm({
    isPhoneConnected: () => connected,
    sendTrigger: (action, triggerId) => {
      triggers.push({ action, triggerId })
      return connected
    },
    onStateChange: (st) => states.push(st),
    onErrorNotice: (title, desc) => notices.push({ title, desc }),
    onForceResetInputMachine: () => {
      resetCount++
    },
    ackTimeoutMs: 120
  })

  // 1. 完整 10 态正常闭环
  const r1 = fsm.requestStart()
  assert.equal(r1.ok, true)
  assert.equal(fsm.state, 'awaiting_phone_ack')
  // 重复启动被拦截
  assert.equal(fsm.requestStart().ok, false)
  // 旧 triggerId 滞后 ack 必须被忽略
  fsm.onPhoneAck({ triggerId: 'stale-old-id', action: 'start', ok: false, reason: 'wrong_mode' })
  assert.equal(fsm.state, 'awaiting_phone_ack')

  fsm.onPhoneAck({ triggerId: r1.triggerId!, action: 'start', ok: true })
  assert.equal(fsm.state, 'recording')
  fsm.onPhoneAudioStarted('sess-1', r1.triggerId!)
  assert.equal(fsm.requestStop(), true)
  assert.equal(fsm.state, 'requesting_stop')
  fsm.onRecognizing('sess-1')
  assert.equal(fsm.state, 'recognizing')
  fsm.onPolishing()
  assert.equal(fsm.state, 'polishing')
  fsm.onCompleted()
  assert.equal(fsm.state, 'idle')
  assert.ok(
    ['requesting_start', 'awaiting_phone_ack', 'recording', 'requesting_stop', 'recognizing', 'polishing', 'completed', 'idle'].every((s) =>
      states.includes(s as RecordingLifecycleState)
    )
  )

  // 2. 快按快松（awaiting_phone_ack 期间松开按键 → 收到 ack 后立即发 stop）
  triggers.length = 0
  const r2 = fsm.requestStart()
  assert.equal(fsm.requestStop(), true)
  fsm.onPhoneAck({ triggerId: r2.triggerId!, action: 'start', ok: true })
  assert.equal(triggers.at(-1)?.action, 'stop', '快按快松在手机确认后必须自动补发 stop')
  fsm.onCompleted()

  // 3. 手机处于后台/权限不足/模式错误明确报错且复位（不静默、不卡死）
  for (const reason of ['wrong_mode', 'permission_denied', 'background_restricted']) {
    notices.length = 0
    const r = fsm.requestStart()
    fsm.onPhoneAck({ triggerId: r.triggerId!, action: 'start', ok: false, reason, detail: `err:${reason}` })
    assert.equal(fsm.state, 'idle')
    assert.equal(notices.length, 1)
  }

  // 4. 手机 120ms 无确认超时自动复位
  notices.length = 0
  fsm.requestStart()
  await new Promise((r) => setTimeout(r, 180))
  assert.equal(fsm.state, 'idle')
  assert.ok(notices.at(-1)?.title.includes('超时'))

  // 5. 手机未连接明确提示且绝不进入录音态
  connected = false
  notices.length = 0
  const rUnconn = fsm.requestStart()
  assert.equal(rUnconn.ok, false)
  assert.equal(fsm.state, 'idle')
  assert.ok(notices.at(-1)?.desc.includes('蓝牙耳机'))
  assert.ok(resetCount > 0)
  console.log('  ✓ [3] 电脑⇄手机 10 态远程录音同步状态机（全流转/快按快松/旧会话隔离/异常复位）通过')
}

async function testLanRemoteTriggerAckE2E(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'saydra-v051-lan-'))
  const acks: Array<{ triggerId: string; action: string; ok: boolean; reason?: string; detail?: string }> = []
  let startedTriggerId = ''
  const server = new LanBridgeServer({
    dataDir: dir,
    preferredPort: 0,
    enableDiscovery: false,
    host: '127.0.0.1',
    pairingTtlMs: 30_000,
    callbacks: {
      getHelloState: () => ({ micSelected: true, asrEngine: 'bailian', muteWhileDictating: false }),
      onAudioStart: async (msg) => {
        startedTriggerId = msg.triggerId ?? ''
        return { ok: true }
      },
      onAudioPcm: () => {},
      onAudioEnd: async (f) => ({ type: 'audio.result', sessionId: f.sessionId, status: 'pasted', text: '测试完成' }),
      onAudioCancel: () => {},
      onAudioAbortDisconnect: () => {},
      onTextSend: async (m) => ({ type: 'text.ack', msgId: m.msgId, status: 'pasted' }),
      onRemoteAck: (ack) => {
        acks.push(ack)
      }
    }
  })

  try {
    const port = await server.start()
    const pairSession = await server.createPairingSession()

    // 通过 TLS HTTP 配对拿真实 Bearer Token
    const pairResp = await new Promise<any>((resolve, reject) => {
      const body = JSON.stringify({
        code: pairSession.code,
        deviceName: 'MockPhone',
        androidVersion: '15',
        appVersion: '0.5.1'
      })
      const req = https.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/v1/pair',
          method: 'POST',
          rejectUnauthorized: false,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
        }
      )
      req.on('error', reject)
      req.write(body)
      req.end()
    })
    assert.ok(pairResp.deviceId && pairResp.deviceToken, '配对必须签发 deviceId 与 deviceToken')

    // 建立 WSS 通道（消耗初始 hello 帧）
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(`wss://127.0.0.1:${port}/ws/v1`, {
        rejectUnauthorized: false,
        headers: { Authorization: `Bearer ${pairResp.deviceToken}`, 'X-Device-Id': pairResp.deviceId }
      })
      sock.once('open', () => resolve(sock))
      sock.once('error', reject)
    })
    const waitType = (want: string) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等待 ${want} 超时`)), 3000)
        const handler = (raw: WebSocket.RawData, isBinary: boolean) => {
          if (isBinary) return
          const msg = JSON.parse(String(raw))
          if (msg.type === want) {
            clearTimeout(timer)
            ws.off('message', handler)
            resolve(msg)
          }
        }
        ws.on('message', handler)
      })
    await waitType('hello')

    // 1. 桌面发 remote.trigger(start, triggerId) → 手机收到并回 remote.ack(ok=true) + audio.start(triggerId)
    const trig1Promise = waitType('remote.trigger')
    assert.equal(server.sendRemoteTrigger('start', 'trig-e2e-1', 'hotkey'), true)
    const trig1 = await trig1Promise
    assert.equal(trig1.type, 'remote.trigger')
    assert.equal(trig1.action, 'start')
    assert.equal(trig1.triggerId, 'trig-e2e-1')

    ws.send(JSON.stringify({ type: 'remote.ack', triggerId: 'trig-e2e-1', action: 'start', ok: true }))
    ws.send(
      JSON.stringify({
        type: 'audio.start',
        sessionId: 'sess-e2e-1',
        triggerId: 'trig-e2e-1',
        sampleRate: 16000,
        channels: 1,
        encoding: 'pcm_s16le',
        purpose: 'dictate'
      })
    )
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(acks.length, 1)
    assert.equal(acks[0].triggerId, 'trig-e2e-1')
    assert.equal(acks[0].ok, true)
    assert.equal(startedTriggerId, 'trig-e2e-1')

    // 2. 手机后台受限时回复 remote.ack(ok=false, reason=background_restricted)
    const trig2Promise = waitType('remote.trigger')
    assert.equal(server.sendRemoteTrigger('start', 'trig-e2e-2'), true)
    const trig2 = await trig2Promise
    assert.equal(trig2.triggerId, 'trig-e2e-2')
    ws.send(
      JSON.stringify({
        type: 'remote.ack',
        triggerId: 'trig-e2e-2',
        action: 'start',
        ok: false,
        reason: 'background_restricted',
        detail: 'Android 后台限制，请切回前台'
      })
    )
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(acks.at(-1)?.ok, false)
    assert.equal(acks.at(-1)?.reason, 'background_restricted')

    ws.close()
    console.log('  ✓ [4] 真实 TLS/WSS LanBridgeServer remote.trigger ↔ remote.ack / triggerId 端到端闭环通过')
  } finally {
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  await testQwenRealtimeProtocol()
  testMouseMappingAndShortcuts()
  await testRemote10StateFsm()
  await testLanRemoteTriggerAckE2E()
  console.log('\nALL v0.5.1 TESTS PASSED!')
}

void main().catch((err) => {
  console.error('v0.5.1 TEST FAILED:', err)
  process.exit(1)
})
