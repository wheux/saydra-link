// 局域网加密配对、双模式 WSS 协议、幂等防重、断线中止、设备撤销、焦点防误贴与本机 SenseVoice 端到端自动化验证
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import dgram from 'node:dgram'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import type { TLSSocket } from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { loadSenseVoice } from '../src/main/asr/sensevoice'
import { verifyTargetFocus } from '../src/main/focus-guard'
import { certPemFingerprint } from '../src/main/lan/certs'
import { encodeAudioFrame, encodeWav16kMono, TARGET_SAMPLE_RATE } from '../src/main/lan/protocol'
import { LanBridgeServer } from '../src/main/lan/server'
import { buildRefineSystemPrompt } from '../src/main/prompts'
import { PcmJitterBuffer } from '../src/shared/jitter-buffer'

function httpsJson(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  expectedFp: string,
  body?: unknown
): Promise<{ status: number; json: any; certFp: string }> {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined
    let peerFp = ''
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        rejectUnauthorized: false,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : undefined
      },
      (res) => {
        const sock = res.socket as TLSSocket
        const cert = sock.getPeerCertificate(true)
        if (cert?.raw) {
          const pem = `-----BEGIN CERTIFICATE-----\n${cert.raw.toString('base64')}\n-----END CERTIFICATE-----`
          peerFp = certPemFingerprint(pem)
          if (expectedFp && peerFp !== expectedFp) {
            return reject(new Error(`证书指纹不匹配: ${peerFp} != ${expectedFp}`))
          }
        }
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : {}, certFp: peerFp })
        })
      }
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function connectWs(port: number, deviceId: string, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/v1`, {
      rejectUnauthorized: false,
      headers: { Authorization: `Bearer ${token}`, 'X-Device-Id': deviceId }
    })
    ws.once('open', () => resolve(ws))
    ws.once('unexpected-response', (_req, res) => {
      const err = new Error(`HTTP ${res.statusCode}`) as Error & { statusCode?: number; headers?: Record<string, any> }
      err.statusCode = res.statusCode
      err.headers = res.headers
      reject(err)
    })
    ws.once('error', reject)
  })
}

function udpDiscover(port: number, payload: Record<string, unknown>, timeoutMs = 800): Promise<any | null> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4')
    const timer = setTimeout(() => {
      try {
        sock.close()
      } catch {}
      resolve(null)
    }, timeoutMs)
    sock.once('message', (msg) => {
      clearTimeout(timer)
      try {
        sock.close()
      } catch {}
      resolve(JSON.parse(msg.toString('utf8')))
    })
    const buf = Buffer.from(JSON.stringify(payload), 'utf8')
    sock.send(buf, port, '127.0.0.1')
  })
}

function waitJson(ws: WebSocket, predicate: (msg: any) => boolean, timeoutMs = 4000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg)
      reject(new Error('等待 WebSocket 消息超时'))
    }, timeoutMs)
    const onMsg = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) return
      const msg = JSON.parse(String(raw))
      if (predicate(msg)) {
        clearTimeout(timer)
        ws.off('message', onMsg)
        resolve(msg)
      }
    }
    ws.on('message', onMsg)
  })
}

function makeSinePcm16(durationMs: number, freqHz = 440): Buffer {
  const samples = Math.round((TARGET_SAMPLE_RATE * durationMs) / 1000)
  const buf = Buffer.allocUnsafe(samples * 2)
  for (let i = 0; i < samples; i++) {
    const v = Math.sin((2 * Math.PI * freqHz * i) / TARGET_SAMPLE_RATE) * 0.4
    buf.writeInt16LE(Math.round(v * 32767), i * 2)
  }
  return buf
}

async function run() {
  const dataDir = mkdtempSync(join(tmpdir(), 'saydra-link-test-'))
  let audioEndCount = 0
  let sysMicPcmFrames = 0
  let sysMicEndCount = 0
  let sysMicCancelCount = 0
  let audioAbortCount = 0
  let audioCancelCount = 0
  let textSendCount = 0
  let lastReceivedText = ''
  let lastAudioSamples = 0
  let lastAudioRefine = ''
  let lastTextRefine = ''
  let totalPcmChunks = 0
  const testDiscoveryPort = 48791

  const server = new LanBridgeServer({
    dataDir,
    preferredPort: 0,
    discoveryPort: testDiscoveryPort,
    host: '127.0.0.1',
    pairingTtlMs: 30_000,
    callbacks: {
      getHelloState: () => ({
        micSelected: true,
        asrEngine: 'local',
        muteWhileDictating: false,
        virtualMicReady: true,
        virtualMicSinkLabel: 'CABLE Input (VB-Audio Virtual Cable)',
        virtualMicInputLabel: 'CABLE Output (VB-Audio Virtual Cable)'
      }),
      onAudioStart: async () => ({ ok: true }),
      onAudioPcm: (_sid, purpose, samples) => {
        if (purpose === 'system_mic') {
          sysMicPcmFrames++
          return
        }
        totalPcmChunks++
        lastAudioSamples += samples.length
      },
      onAudioEnd: async (finished) => {
        if (finished.purpose === 'system_mic') {
          sysMicEndCount++
          assert.equal(finished.pcm.length, 0) // 通用麦克风流式直通，绝不积攒整段音频内存
          assert.equal(finished.refine, 'raw') // 通用麦克风只传声音，绝不润色
          return {
            type: 'audio.result',
            sessionId: finished.sessionId,
            purpose: 'system_mic',
            status: 'stopped'
          }
        }
        audioEndCount++
        lastAudioRefine = finished.refine
        return {
          type: 'audio.result',
          sessionId: finished.sessionId,
          purpose: 'dictate',
          status: 'pasted',
          text: `识别成功(${finished.receivedFrames}帧/${finished.pcm.length}样本)`,
          refined: finished.refine === 'ai',
          timings: { firstCaptionMs: 120, stopToFinalMs: 85 }
        }
      },
      onAudioCancel: (_sid, purpose) => {
        if (purpose === 'system_mic') sysMicCancelCount++
        else audioCancelCount++
      },
      onAudioAbortDisconnect: () => {
        audioAbortCount++
      },
      onTextSend: async (msg) => {
        textSendCount++
        lastReceivedText = msg.text
        lastTextRefine = msg.refine ?? 'raw'
        return { type: 'text.ack', msgId: msg.msgId, status: 'pasted', text: msg.text, refined: msg.refine === 'ai', reason: null }
      }
    }
  })

  try {
    const port = await server.start()
    const fp = server.certFingerprint
    console.log(`[1] TLS/WSS 服务已启动: 127.0.0.1:${port} (fp=${server.certShortCode})`)

    // 1. 证书核对端点
    const certInfo = await httpsJson(port, 'GET', '/api/v1/cert-info', fp)
    assert.equal(certInfo.status, 200)
    assert.equal(certInfo.json.certFingerprint, fp)
    assert.equal(certInfo.certFp, fp)
    console.log('[2] 证书 SHA-256 指纹校验通过')

    // 2. 配对失败限流（5次错码作废）
    const pBad = await server.createPairingSession()
    const wrongCode = pBad.code === '000000' ? '111111' : '000000'
    for (let i = 1; i <= 4; i++) {
      const r = await httpsJson(port, 'POST', '/api/v1/pair', fp, { code: wrongCode })
      assert.equal(r.status, 401)
    }
    const r5 = await httpsJson(port, 'POST', '/api/v1/pair', fp, { code: wrongCode })
    assert.equal(r5.status, 429)
    const rAfterLock = await httpsJson(port, 'POST', '/api/v1/pair', fp, { code: pBad.code })
    assert.equal(rAfterLock.status, 401)
    console.log('[3] 配对码 5 次输错锁定与作废校验通过')

    // 3. 配对码过期测试（独立短 TTL 实例）
    const expireDir = mkdtempSync(join(tmpdir(), 'saydra-link-exp-'))
    const expServer = new LanBridgeServer({
      dataDir: expireDir,
      preferredPort: 0,
      enableDiscovery: false,
      host: '127.0.0.1',
      pairingTtlMs: 80,
      callbacks: {
        getHelloState: () => ({ micSelected: true, asrEngine: 'local', muteWhileDictating: false }),
        onAudioStart: async () => ({ ok: true }),
        onAudioPcm: () => {},
        onAudioEnd: async (f) => ({ type: 'audio.result', sessionId: f.sessionId, status: 'empty' }),
        onAudioCancel: () => {},
        onAudioAbortDisconnect: () => {},
        onTextSend: async (m) => ({ type: 'text.ack', msgId: m.msgId, status: 'pasted' })
      }
    })
    const expPort = await expServer.start()
    const expSession = await expServer.createPairingSession()
    await new Promise((r) => setTimeout(r, 120))
    const expRes = await httpsJson(expPort, 'POST', '/api/v1/pair', expServer.certFingerprint, { code: expSession.code })
    assert.equal(expRes.status, 401)
    await expServer.stop()
    rmSync(expireDir, { recursive: true, force: true })
    console.log('[4] 短时配对码过期拒绝校验通过')

    // 4. 正常配对 + 一次性消费
    const pGood = await server.createPairingSession()
    assert.ok(pGood.qrDataUrl.startsWith('data:image/png;base64,'))
    const paired = await httpsJson(port, 'POST', '/api/v1/pair', fp, {
      code: pGood.code,
      deviceName: 'Pixel Test',
      androidVersion: '14',
      appVersion: '0.1.0'
    })
    assert.equal(paired.status, 200)
    const { deviceId, deviceToken } = paired.json
    assert.ok(deviceId && deviceToken)
    const replay = await httpsJson(port, 'POST', '/api/v1/pair', fp, { code: pGood.code })
    assert.equal(replay.status, 401)
    console.log('[5] 扫码配对与一次性消费校验通过')

    // 5. 未授权 WSS 连接被拒绝（区分 401 非撤销 reason）
    let err401: any = null
    try {
      await connectWs(port, deviceId, 'invalid-token')
    } catch (e) {
      err401 = e
    }
    assert.equal(err401?.statusCode, 401)
    assert.equal(err401?.headers?.['x-saydra-auth-reason'], 'invalid_token')
    assert.equal(err401?.headers?.['x-saydra-server-id'], server.serverId)
    console.log('[6] 错误 Token 返回 401 + 非撤销 reason 头校验通过')

    // 5.5 UDP 局域网同身份发现测试（应对 DHCP 换 IP）
    const found = await udpDiscover(testDiscoveryPort, { type: 'saydra.discover', certFp: fp, serverId: server.serverId })
    assert.ok(found && found.type === 'saydra.announce')
    assert.equal(found.certFp, fp)
    assert.equal(found.port, port)
    const wrongDiscover = await udpDiscover(testDiscoveryPort, { type: 'saydra.discover', certFp: '0'.repeat(64) }, 250)
    assert.equal(wrongDiscover, null)
    console.log('[6.5] UDP 局域网同身份发现（匹配证书响应 / 错误指纹静默）校验通过')

    // 6. 建立 WSS 长连接，测试模式一（手机麦克风）流式音频 + 重复帧去重 + 重复 audio.end 幂等
    const ws = await connectWs(port, deviceId, deviceToken)
    const hello = await waitJson(ws, (m) => m.type === 'hello')
    assert.equal(hello.micSelected, true)

    const sid1 = randomUUID()
    ws.send(
      JSON.stringify({
        type: 'audio.start',
        sessionId: sid1,
        encoding: 'pcm_s16le',
        sampleRate: 16000,
        channels: 1,
        frameMs: 40
      })
    )
    const ack1 = await waitJson(ws, (m) => m.type === 'audio.ack' && m.sessionId === sid1)
    assert.equal(ack1.status, 'recording')

    const framePcm = makeSinePcm16(40)
    for (let seq = 0; seq < 10; seq++) {
      ws.send(encodeAudioFrame(sid1, seq, framePcm))
    }
    // 故意发送一帧重复 seq=5，确认被协议层丢弃不污染音频
    ws.send(encodeAudioFrame(sid1, 5, framePcm))

    ws.send(JSON.stringify({ type: 'audio.end', sessionId: sid1, totalFrames: 10, totalSamples: 6400 }))
    const res1 = await waitJson(ws, (m) => m.type === 'audio.result' && m.sessionId === sid1)
    assert.equal(res1.status, 'pasted')
    assert.equal(lastAudioRefine, 'raw') // 默认原样输出
    assert.equal(audioEndCount, 1)
    assert.equal(totalPcmChunks, 10)
    assert.equal(lastAudioSamples, 6400)

    // 重复发送同一 sessionId 的 audio.end，绝不触发第二次识别或粘贴
    ws.send(JSON.stringify({ type: 'audio.end', sessionId: sid1, totalFrames: 10, totalSamples: 6400 }))
    const res1Dup = await waitJson(ws, (m) => m.type === 'audio.result' && m.sessionId === sid1)
    assert.equal(res1Dup.status, 'pasted')
    assert.equal(audioEndCount, 1)
    console.log('[7] 模式一实时音频分块、重复帧去重与重复 audio.end 幂等防重校验通过')

    // 7. 同一连接切到模式二「传文字」，验证数学符号/换行无损且零音频发送 + 幂等重试不重复粘贴
    const pcmBeforeText = totalPcmChunks
    ws.send(JSON.stringify({ type: 'mode.state', mode: 'text' }))
    const sampleText = '已知条件：\nX² - S² = -4\n请验证中文、ABC、123 与换行无损。'
    const msgId = randomUUID()
    ws.send(JSON.stringify({ type: 'text.send', msgId, text: sampleText }))
    const textAck1 = await waitJson(ws, (m) => m.type === 'text.ack' && m.msgId === msgId)
    assert.equal(textAck1.status, 'pasted')
    assert.equal(lastReceivedText, sampleText)
    assert.equal(totalPcmChunks, pcmBeforeText)
    assert.equal(textSendCount, 1)

    // 同一 msgId 重试发送，绝不重复粘贴
    ws.send(JSON.stringify({ type: 'text.send', msgId, text: sampleText }))
    const textAck2 = await waitJson(ws, (m) => m.type === 'text.ack' && m.msgId === msgId)
    assert.equal(textAck2.status, 'pasted')
    assert.equal(lastTextRefine, 'raw') // 默认原样输出
    assert.equal(textSendCount, 1)

    // 显式选择 AI 润色的传文字与手机麦克风协议透传校验
    const msgIdAi = randomUUID()
    ws.send(JSON.stringify({ type: 'text.send', msgId: msgIdAi, text: '嗯那个第三题第二问不等于-4', refine: 'ai' }))
    const textAckAi = await waitJson(ws, (m) => m.type === 'text.ack' && m.msgId === msgIdAi)
    assert.equal(textAckAi.status, 'pasted')
    assert.equal(textAckAi.refined, true)
    assert.equal(lastTextRefine, 'ai')
    console.log('[8] 模式二纯文本（含 X²、S²、负号、换行）无损传输、零音频、原样/AI润色切换及幂等防重校验通过')

    // 8. 切回模式一，测试主动取消（audio.cancel）不粘贴
    ws.send(JSON.stringify({ type: 'mode.state', mode: 'mic' }))
    const sidCancel = randomUUID()
    ws.send(JSON.stringify({ type: 'audio.start', sessionId: sidCancel, encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 }))
    await waitJson(ws, (m) => m.type === 'audio.ack' && m.sessionId === sidCancel)
    ws.send(encodeAudioFrame(sidCancel, 0, framePcm))
    ws.send(JSON.stringify({ type: 'audio.cancel', sessionId: sidCancel, reason: 'mode_switch' }))
    const cancelRes = await waitJson(ws, (m) => m.type === 'audio.result' && m.sessionId === sidCancel)
    assert.equal(cancelRes.status, 'cancelled')
    assert.equal(audioCancelCount, 1)
    assert.equal(audioEndCount, 1)
    console.log('[9] 模式切换/主动取消录音绝不误贴校验通过')

    // 8.5 同一连接切到第三模式「电脑通用麦克风（system_mic）」，验证独立供音、零内存累积且绝不触发 Saydra 听写
    ws.send(JSON.stringify({ type: 'mode.state', mode: 'system_mic' }))
    const sidSysMic = randomUUID()
    ws.send(
      JSON.stringify({
        type: 'audio.start',
        sessionId: sidSysMic,
        purpose: 'system_mic',
        refine: 'ai', // 即使误传 ai，通用麦克风也必须强制只传声音不润色
        encoding: 'pcm_s16le',
        sampleRate: 16000,
        channels: 1,
        frameMs: 40
      })
    )
    const ackSys = await waitJson(ws, (m) => m.type === 'audio.ack' && m.sessionId === sidSysMic)
    assert.equal(ackSys.purpose, 'system_mic')
    for (let seq = 0; seq < 6; seq++) {
      // 手机切换页面时仍上报 system_mic，原会话必须连续接收后续音频。
      if (seq > 0) ws.send(JSON.stringify({ type: 'mode.state', mode: 'system_mic' }))
      ws.send(encodeAudioFrame(sidSysMic, seq, framePcm))
    }
    ws.send(JSON.stringify({ type: 'audio.end', sessionId: sidSysMic, totalFrames: 6, totalSamples: 3840 }))
    const resSys = await waitJson(ws, (m) => m.type === 'audio.result' && m.sessionId === sidSysMic)
    assert.equal(resSys.status, 'stopped')
    assert.equal(resSys.purpose, 'system_mic')
    assert.equal(sysMicPcmFrames, 6)
    assert.equal(sysMicCancelCount, 0)
    assert.equal(sysMicEndCount, 1)
    assert.equal(audioEndCount, 1) // 绝未触发 Saydra 听写！

    // 兼容旧手机明确上报退出通用麦模式，服务端仍清空残余音频
    const sidSysSwitch = randomUUID()
    ws.send(
      JSON.stringify({
        type: 'audio.start',
        sessionId: sidSysSwitch,
        purpose: 'system_mic',
        encoding: 'pcm_s16le',
        sampleRate: 16000,
        channels: 1
      })
    )
    await waitJson(ws, (m) => m.type === 'audio.ack' && m.sessionId === sidSysSwitch)
    ws.send(encodeAudioFrame(sidSysSwitch, 0, framePcm))
    ws.send(JSON.stringify({ type: 'mode.state', mode: 'text' }))
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(sysMicCancelCount, 1)
    ws.send(JSON.stringify({ type: 'mode.state', mode: 'mic' }))
    console.log('[9.5] 模式三「电脑通用麦克风」独立通道、零 Saydra 误触发与切模式清空校验通过')

    // 9. 录音中断线，验证触发 onAudioAbortDisconnect 且绝不触发 audio.end
    const sidDrop = randomUUID()
    ws.send(JSON.stringify({ type: 'audio.start', sessionId: sidDrop, encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 }))
    await waitJson(ws, (m) => m.type === 'audio.ack' && m.sessionId === sidDrop)
    ws.send(encodeAudioFrame(sidDrop, 0, framePcm))
    ws.terminate()
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(audioAbortCount, 1)
    assert.equal(audioEndCount, 1)
    console.log('[10] 录音中途断线自动中止且不误贴校验通过')

    // 10. 重连后执行设备撤销，验证立即踢下线（4003）且旧 Token 再次握手返回明确 403 + revoked 标记
    const ws2 = await connectWs(port, deviceId, deviceToken)
    await waitJson(ws2, (m) => m.type === 'hello')
    const closedCode = new Promise<number>((resolve) => ws2.once('close', (code) => resolve(code)))
    assert.equal(server.revokeDevice(deviceId), true)
    assert.equal(await closedCode, 4003)
    let errRevoked: any = null
    try {
      await connectWs(port, deviceId, deviceToken)
    } catch (e) {
      errRevoked = e
    }
    assert.equal(errRevoked?.statusCode, 403)
    assert.equal(errRevoked?.headers?.['x-saydra-auth-reason'], 'revoked')
    console.log('[11] 设备撤销即时断连（4003）及明确 403+revoked 拒绝重连校验通过')

    // 11. 焦点防误贴严格单测（focus-guard.ts）
    const notepadBox1 = {
      pid: 1001,
      hwnd: 555,
      runtimeId: '42.555.1',
      rect: '100,100,400,200',
      type: 'Document',
      cls: 'RichEditD2DPT'
    }
    const notepadBox2SameType = {
      pid: 1001,
      hwnd: 555,
      runtimeId: '42.555.2',
      rect: '100,320,400,200',
      type: 'Document',
      cls: 'RichEditD2DPT'
    }
    const noRidBox1 = { pid: 1001, hwnd: 555, rect: '100,100,400,200', type: 'Edit', cls: 'Edit' }
    const noRidBox2Moved = { pid: 1001, hwnd: 555, rect: '100,350,400,200', type: 'Edit', cls: 'Edit' }
    const unidentifiableBox = { pid: 1001, hwnd: 555, type: 'Edit', cls: 'Edit' }

    // 同一个输入框：允许自动粘贴
    assert.equal(verifyTargetFocus('audio', notepadBox1, { ...notepadBox1 }).allowed, true)
    // 同窗口内切换到另一个同类型文本框（runtimeId 变了）：必须拦截！
    assert.equal(verifyTargetFocus('audio', notepadBox1, notepadBox2SameType).allowed, false)
    assert.equal(verifyTargetFocus('audio', notepadBox1, notepadBox2SameType).reason, 'focus_changed')
    // 同窗口同类型文本框（缺失 runtimeId，但位置 rect 变了）：必须拦截！
    assert.equal(verifyTargetFocus('audio', noRidBox1, noRidBox2Moved).allowed, false)
    assert.equal(verifyTargetFocus('audio', noRidBox1, noRidBox2Moved).reason, 'focus_changed')
    // 同窗口同类型文本框（无 runtimeId 且无 rect，无法确认是同一个输入框）：必须拦截！
    assert.equal(verifyTargetFocus('audio', unidentifiableBox, { ...unidentifiableBox }).allowed, false)
    assert.equal(verifyTargetFocus('audio', unidentifiableBox, { ...unidentifiableBox }).reason, 'unverifiable_target')
    // 录音开始时未捕获到目标输入框（captured === null）：绝不允许放行！
    assert.equal(verifyTargetFocus('audio', null, notepadBox1).allowed, false)
    assert.equal(verifyTargetFocus('audio', null, notepadBox1).reason, 'no_captured_target')
    // 录音开始时在不可编辑控件上（如按钮），结束时切到了输入框：绝不允许放行！
    assert.equal(
      verifyTargetFocus('audio', { pid: 1001, hwnd: 555, runtimeId: '42.555.9', type: 'Button', cls: 'Button' }, notepadBox1).reason,
      'no_captured_target'
    )
    // 跨进程 / 跨窗口 / 不可编辑 / 焦点切回 Saydra 自身
    assert.equal(verifyTargetFocus('audio', notepadBox1, { ...notepadBox1, pid: 2002 }).reason, 'focus_changed')
    assert.equal(verifyTargetFocus('audio', notepadBox1, { ...notepadBox1, hwnd: 666 }).reason, 'focus_changed')
    assert.equal(verifyTargetFocus('audio', notepadBox1, { pid: 1001, hwnd: 555, runtimeId: '42.555.9', type: 'Button', cls: 'Button' }).reason, 'not_editable')
    assert.equal(verifyTargetFocus('audio', notepadBox1, null).reason, 'focus_changed')
    // 模式二（传文字）以发送瞬间当前焦点为准
    assert.equal(verifyTargetFocus('text', null, { pid: 1001, hwnd: 555, type: 'ListItem', cls: 'SysListView32' }).reason, 'not_editable')
    assert.equal(verifyTargetFocus('text', null, notepadBox1).allowed, true)
    console.log('[12] 目标焦点严格校验（同窗口同类型切框拦截、未捕获目标拦截、无法确认拦截）全部通过')

    // 11.5 通配地址拒绝与独立启停测试
    await assert.rejects(() => server.setBindAddress('0.0.0.0'))
    await assert.rejects(() => server.start('0.0.0.0'))
    assert.equal(server.currentBindAddress, '127.0.0.1')
    await server.stop()
    assert.equal(server.isRunning, false)
    await assert.rejects(() => server.createPairingSession())
    const restartedPort = await server.start('127.0.0.1')
    assert.ok(restartedPort > 0 && server.isRunning)
    console.log('[12.5] 拒绝 0.0.0.0 通配绑定、停止接收关闭端口与重启监听校验通过')

    // 12.6 电脑通用麦克风低延迟环形抖动缓冲单测（预缓冲、削峰防漂移、清空零残留静音）
    const jb = new PcmJitterBuffer({ sampleRate: 16000, prebufferMs: 60, maxLatencyMs: 180, trimTargetMs: 80 })
    const outBlock = new Float32Array(128)
    // 未达预缓冲输出纯静音
    jb.push(new Float32Array(640).fill(0.5)) // 40ms
    jb.pull(outBlock)
    assert.equal(outBlock[0], 0)
    // 达到 80ms 起播输出有效样本
    jb.push(new Float32Array(640).fill(0.5)) // 80ms
    jb.pull(outBlock)
    assert.equal(outBlock[0], 0.5)
    // 灌入 240ms 触发高水位削峰，缓冲严格回落到 <= 80ms
    for (let i = 0; i < 6; i++) jb.push(new Float32Array(640).fill(0.25))
    assert.ok(jb.stats().bufferMs <= 85 && jb.stats().overruns > 0)
    // 停止后 clear() 立刻归零，后续拉取全 0.0 无残留音频
    jb.clear()
    assert.equal(jb.stats().bufferedSamples, 0)
    jb.pull(outBlock)
    assert.ok(outBlock.every((v) => v === 0))
    console.log('[12.6] 电脑通用麦克风低延迟环形抖动缓冲（削峰控延迟 + 停止零残留静音）校验通过')

    // 12.7 校验润色 Prompt 严格包含保留题号、数字、公式、否定词规则
    const refinePrompt = buildRefineSystemPrompt(null, '')
    for (const kw of ['保留题号', '数字', '数学公式', '否定词', '补全标点']) {
      assert.ok(refinePrompt.includes(kw), `润色 Prompt 缺少关键约束：${kw}`)
    }
    console.log('[12.7] AI 润色 Prompt（去口头禅/补标点/保留题号、数字、公式与否定词）校验通过')

    // 12. 内存 WAV 封装校验 + 本地 SenseVoice 模型真实加载解码验证（CI 未放置离线模型二进制时优雅跳过算子推理）
    const wav = encodeWav16kMono(new Float32Array(1600))
    assert.equal(Buffer.from(wav).subarray(0, 4).toString('ascii'), 'RIFF')
    const modelsDir = join(process.cwd(), 'data', 'models')
    const senseVoiceTokens = join(
      modelsDir,
      'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09',
      'tokens.txt'
    )
    if (existsSync(senseVoiceTokens)) {
      const t0 = performance.now()
      const recognizer = await loadSenseVoice(modelsDir)
      const decoded = await recognizer.transcribe(new Float32Array(16000), 16000)
      console.log(
        `[13] 本机 SenseVoice 模型加载与解码校验通过（加载+解码耗时 ${Math.round(performance.now() - t0)}ms，静音输出=${JSON.stringify(decoded)}）`
      )
    } else {
      console.log('[13] 未检测到本地 SenseVoice 模型文件（CI/源码免模型环境），内存 WAV 封装校验通过并跳过离线推理')
    }

    // 14. 二维码 DataURL 与 hub.html CSP 回归检查（确保 img-src 允许 data: 不会拦截二维码）
    const hubHtml = readFileSync(join(process.cwd(), 'src', 'renderer', 'hub.html'), 'utf8')
    assert.ok(/img-src[^;"]*data:/i.test(hubHtml), 'hub.html CSP 必须允许 img-src data: 否则二维码无法显示')
    const qrPair = await server.createPairingSession()
    assert.ok(qrPair.qrDataUrl.startsWith('data:image/png;base64,'), '配对二维码必须生成有效 PNG DataURL')
    console.log('[14] 二维码 DataURL 与 hub.html CSP (img-src data:) 回归校验通过')

    // 15. 剪贴板与文件双向互传（重新配对一台测试手机，验证 4 大验收场景底层全链路）
    {
    const activePort = server.serverPort
    const pair2 = await httpsJson(activePort, 'POST', '/api/v1/pair', fp, {
      code: qrPair.code,
      deviceName: 'Transfer Test Phone',
      androidVersion: '14'
    })
    assert.equal(pair2.status, 200)
    const dev2Id = pair2.json.deviceId as string
    const dev2Token = pair2.json.deviceToken as string
    const wsT = await connectWs(activePort, dev2Id, dev2Token)
    const wsTQueue: any[] = []
    wsT.on('message', (d) => wsTQueue.push(JSON.parse(String(d))))
    const waitWsT = async (pred: (m: any) => boolean, ms = 3000) => {
      const start = Date.now()
      while (Date.now() - start < ms) {
        const idx = wsTQueue.findIndex(pred)
        if (idx >= 0) return wsTQueue.splice(idx, 1)[0]
        await new Promise((r) => setTimeout(r, 20))
      }
      throw new Error('等待 wsT 消息超时')
    }
    const hello2 = await waitWsT((m) => m.type === 'hello')
    assert.equal(hello2.transferSupported, true)

    // 15.1 电脑 → 手机：剪贴板文字同步
    const clipText = '电脑复制文字验收：测试公式 X² + y = -5\n第二行'
    server.setClipboardSyncEnabled(true)
    const pcTextItem = server.sendTransferTextToPhone(clipText, 'clipboard')
    const phoneRecvText = await waitWsT((m) => m.type === 'transfer.item' && m.item?.id === pcTextItem.id)
    assert.equal(phoneRecvText.item.text, clipText)
    assert.equal(phoneRecvText.item.kind, 'text')

    // 15.2 手机 → 电脑：从剪贴板发送文字 + 幂等防重
    const phoneClipId = randomUUID()
    wsT.send(JSON.stringify({ type: 'transfer.text', id: phoneClipId, text: '手机复制文字验收 ABC 123', source: 'clipboard' }))
    const tAck1 = await waitWsT((m) => m.type === 'transfer.ack' && m.id === phoneClipId)
    assert.equal(tAck1.status, 'done')
    assert.equal(tAck1.duplicate, false)
    wsT.send(JSON.stringify({ type: 'transfer.text', id: phoneClipId, text: '手机复制文字验收 ABC 123', source: 'clipboard' }))
    const tAck2 = await waitWsT((m) => m.type === 'transfer.ack' && m.id === phoneClipId)
    assert.equal(tAck2.duplicate, true)
    assert.equal(server.getTransferState().items.filter((x) => x.id === phoneClipId).length, 1)
    console.log('[15] 电脑⇄手机剪贴板文字双向互传与幂等防重校验通过')

    // 16. 电脑截图 PNG 推送与受保护流式下载（未配对/错误 Token 必须 401 拒绝）
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03])
    const shotItem = server.sendTransferClipboardImageToPhone(fakePng, 'data:image/jpeg;base64,/9j/')
    const phoneRecvShot = await waitWsT((m) => m.type === 'transfer.item' && m.item?.id === shotItem.id)
    assert.equal(phoneRecvShot.item.kind, 'image')
    assert.ok(String(phoneRecvShot.item.downloadPath).includes(shotItem.id))

    const httpsRaw = (
      method: 'GET' | 'POST',
      reqPath: string,
      headers: Record<string, string | number>,
      body?: Buffer
    ): Promise<{ status: number; body: Buffer }> =>
      new Promise((resolve, reject) => {
        const req = https.request(
          { hostname: '127.0.0.1', port: activePort, path: reqPath, method, rejectUnauthorized: false, headers },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }))
          }
        )
        req.on('error', reject)
        if (body) req.write(body)
        req.end()
      })

    const unauthDl = await httpsRaw('GET', phoneRecvShot.item.downloadPath, {})
    assert.equal(unauthDl.status, 401, '未配对设备不得下载电脑截图或文件')

    const authedDl = await httpsRaw('GET', phoneRecvShot.item.downloadPath, {
      Authorization: `Bearer ${dev2Token}`,
      'X-Device-Id': dev2Id
    })
    assert.equal(authedDl.status, 200)
    assert.ok(authedDl.body.equals(fakePng), '下载的截图二进制内容必须逐字节一致')
    console.log('[16] 电脑截图流式下载与未配对 401 鉴权隔离校验通过')

    // 17. PDF & ZIP 双向文件传输 + 同名文件不覆盖 + 失败后重试
    const srcPdf = join(dataDir, 'source-report.pdf')
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\nSaydraLink双向PDF测试内容\n%%EOF\n', 'utf8')
    writeFileSync(srcPdf, pdfBytes)

    // 17.1 电脑 → 手机发送 PDF，随后验证重试
    const pcPdfItem = server.sendTransferFileToPhone(srcPdf)
    const offer1 = await waitWsT((m) => m.type === 'transfer.item' && m.item?.id === pcPdfItem.id)
    assert.equal(offer1.item.fileName, 'source-report.pdf')
    assert.equal(offer1.item.mimeType, 'application/pdf')
    // 模拟手机端下载失败回传 error，再点重试恢复
    wsT.send(JSON.stringify({ type: 'transfer.progress', id: pcPdfItem.id, status: 'error', error: '模拟网络波动' }))
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(server.getTransferItem(pcPdfItem.id)?.status, 'error')
    server.retryTransferItem(pcPdfItem.id)
    const offerRetry = await waitWsT((m) => m.type === 'transfer.item' && m.item?.id === pcPdfItem.id)
    const dlPdf = await httpsRaw('GET', offerRetry.item.downloadPath, {
      Authorization: `Bearer ${dev2Token}`,
      'X-Device-Id': dev2Id
    })
    assert.equal(dlPdf.status, 200)
    assert.ok(dlPdf.body.equals(pdfBytes))

    // 17.2 手机 → 电脑连续上传两次同名 PDF + 一次 ZIP，验证不覆盖且二进制完整
    const unauthUp = await httpsRaw(
      'POST',
      '/api/v1/transfer/upload',
      { 'X-Transfer-Id': randomUUID(), 'X-File-Name': 'unauth.pdf', 'Content-Length': pdfBytes.length },
      pdfBytes
    )
    assert.equal(unauthUp.status, 401, '未配对设备不得上传文件到电脑')

    const up1 = await httpsRaw(
      'POST',
      '/api/v1/transfer/upload',
      {
        Authorization: `Bearer ${dev2Token}`,
        'X-Device-Id': dev2Id,
        'X-Transfer-Id': randomUUID(),
        'X-File-Name': encodeURIComponent('合同.pdf'),
        'X-Mime-Type': 'application/pdf',
        'X-File-Size': pdfBytes.length,
        'X-Transfer-Kind': 'file',
        'X-Transfer-Source': 'share',
        'Content-Length': pdfBytes.length
      },
      pdfBytes
    )
    assert.equal(up1.status, 200)
    const up1Json = JSON.parse(up1.body.toString('utf8'))
    assert.equal(up1Json.fileName, '合同.pdf')

    const pdfBytes2 = Buffer.from('%PDF-1.4\n第二份同名PDF绝不能覆盖第一份\n%%EOF\n', 'utf8')
    const up2 = await httpsRaw(
      'POST',
      '/api/v1/transfer/upload',
      {
        Authorization: `Bearer ${dev2Token}`,
        'X-Device-Id': dev2Id,
        'X-Transfer-Id': randomUUID(),
        'X-File-Name': encodeURIComponent('合同.pdf'),
        'X-Mime-Type': 'application/pdf',
        'X-File-Size': pdfBytes2.length,
        'X-Transfer-Kind': 'file',
        'Content-Length': pdfBytes2.length
      },
      pdfBytes2
    )
    assert.equal(up2.status, 200)
    const up2Json = JSON.parse(up2.body.toString('utf8'))
    assert.equal(up2Json.fileName, '合同 (1).pdf', '同名 PDF 必须自动编号绝不覆盖原文件')

    // 验证两份文件磁盘内容各自完整
    const recvDir = server.getTransferReceiveDir()
    assert.ok(readFileSync(join(recvDir, '合同.pdf')).equals(pdfBytes))
    assert.ok(readFileSync(join(recvDir, '合同 (1).pdf')).equals(pdfBytes2))

    // 验证 ZIP 上传
    const zipBytes = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    const upZip = await httpsRaw(
      'POST',
      '/api/v1/transfer/upload',
      {
        Authorization: `Bearer ${dev2Token}`,
        'X-Device-Id': dev2Id,
        'X-Transfer-Id': randomUUID(),
        'X-File-Name': encodeURIComponent('archive.zip'),
        'X-Mime-Type': 'application/zip',
        'X-File-Size': zipBytes.length,
        'X-Transfer-Kind': 'file',
        'Content-Length': zipBytes.length
      },
      zipBytes
    )
    assert.equal(upZip.status, 200)
    assert.ok(readFileSync(join(recvDir, 'archive.zip')).equals(zipBytes))

    // 17.3 切换自定义接收保存目录后，新上传文件必须落盘到新目录，原目录文件不受影响
    const customRecvDir = join(dataDir, 'custom-received-folder')
    const switchedState = server.setTransferReceiveDir(customRecvDir)
    assert.equal(switchedState.receiveDir, customRecvDir)
    const customBytes = Buffer.from('custom-dir-pdf-payload', 'utf8')
    const upCustom = await httpsRaw(
      'POST',
      '/api/v1/transfer/upload',
      {
        Authorization: `Bearer ${dev2Token}`,
        'X-Device-Id': dev2Id,
        'X-Transfer-Id': randomUUID(),
        'X-File-Name': encodeURIComponent('custom-saved.pdf'),
        'X-Mime-Type': 'application/pdf',
        'X-File-Size': customBytes.length,
        'X-Transfer-Kind': 'file',
        'Content-Length': customBytes.length
      },
      customBytes
    )
    assert.equal(upCustom.status, 200)
    assert.ok(readFileSync(join(customRecvDir, 'custom-saved.pdf')).equals(customBytes))
    wsT.close()
    console.log('[17] PDF/ZIP 双向流式互传、同名文件不覆盖、自定义保存目录与失败重试校验全部通过')
    }

    console.log('ALL LAN & FOCUS & LOCAL-ASR & TRANSFER TESTS PASSED')
  } finally {
    await server.stop()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

run().catch((err) => {
  console.error('TEST FAILED:', err)
  process.exit(1)
})
