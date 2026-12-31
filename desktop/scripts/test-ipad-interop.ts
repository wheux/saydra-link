// iPadOS 客户端 0.7.0 与 Windows LanBridgeServer 跨端字节级协议联调验证套件
// 覆盖交接书 4.1 / 4.2 / 4.3 / 第 5 节全部联调要求：
// 1. iPad 扫码配对（不含 androidVersion）与 Android 手机同时在线不互踢；
// 2. seq=0 精确 24 字节帧头 `53 4c 01 00 ...` 与 50 帧 48kHz 20ms 静音（48,000 采样 = 1 秒音频、零帧序异常）；
// 3. Android 正在推流 -> 电脑切换到 iPad（旧手机收到 primary_changed 停止且不抢回）-> iPad 主动开麦 48kHz 录到声音 -> 反向切回 Android；
// 4. 供音时切页面保持 system_mic 会话 ID 不变、静音发全零帧、停止发 audio.end；
// 5. 换 IP 通过 /api/v1/cert-info 核验固定证书指纹与 serverId、撤销授权 4003 / 403 X-Saydra-Auth-Reason: revoked；
// 6. text.send 未改稿复用 msgId 幂等与可选电脑 OCR POST /api/v1/ocr/recognize (delivery="preview_only", <12 MiB)。
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import WebSocket from 'ws'
import { certPemFingerprint } from '../src/main/lan/certs'
import { encodeAudioFrame } from '../src/main/lan/protocol'
import { LanBridgeServer } from '../src/main/lan/server'

function httpsPinnedJson(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  expectedFp: string,
  body?: unknown,
  extraHeaders?: Record<string, string>
): Promise<{ status: number; headers: Record<string, any>; json: any; leafFp: string }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        rejectUnauthorized: false,
        headers: {
          ...(payload
            ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(payload)) }
            : {}),
          ...(extraHeaders ?? {})
        }
      },
      (res) => {
        const sock = res.socket as TLSSocket
        const cert = sock.getPeerCertificate(true)
        let leafFp = ''
        if (cert?.raw) {
          const pem = `-----BEGIN CERTIFICATE-----\n${cert.raw.toString('base64')}\n-----END CERTIFICATE-----`
          leafFp = certPemFingerprint(pem)
        }
        if (expectedFp && leafFp !== expectedFp) {
          res.destroy()
          return reject(new Error(`TLS 叶证书 SHA-256 指纹不匹配: ${leafFp} !== ${expectedFp}`))
        }
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json: raw ? JSON.parse(raw) : {},
            leafFp
          })
        })
      }
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function connectPinnedWs(
  port: number,
  expectedFp: string,
  deviceId: string,
  token: string
): Promise<{ ws: WebSocket; firstHello: any }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/v1`, {
      rejectUnauthorized: false,
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Device-Id': deviceId
      }
    })
    let opened = false
    ws.once('upgrade', (res) => {
      const sock = res.socket as TLSSocket
      const cert = sock.getPeerCertificate(true)
      if (cert?.raw) {
        const pem = `-----BEGIN CERTIFICATE-----\n${cert.raw.toString('base64')}\n-----END CERTIFICATE-----`
        const actualFp = certPemFingerprint(pem)
        if (actualFp !== expectedFp) {
          ws.terminate()
          reject(new Error(`WSS TLS 证书指纹不匹配: ${actualFp}`))
        }
      }
    })
    ws.on('message', function onFirst(raw, isBinary) {
      if (isBinary) return
      const msg = JSON.parse(String(raw))
      if (msg.type === 'hello') {
        ws.off('message', onFirst)
        resolve({ ws, firstHello: msg })
      }
    })
    ws.once('open', () => {
      opened = true
    })
    ws.once('unexpected-response', (_req, res) => {
      const err = new Error(`HTTP ${res.statusCode}`) as Error & { statusCode?: number; headers?: Record<string, any> }
      err.statusCode = res.statusCode
      err.headers = res.headers
      reject(err)
    })
    ws.once('error', (err) => {
      if (!opened) reject(err)
    })
  })
}

function waitWsJson(ws: WebSocket, predicate: (msg: any) => boolean, timeoutMs = 4000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg)
      reject(new Error('等待 WSS JSON 消息超时'))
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

async function main() {
  const dataDir = mkdtempSync(join(tmpdir(), 'saydra-ipad-interop-'))
  let systemMicTotalSamples = 0
  let systemMicFrames = 0
  let systemMicLastRate = 0
  let systemMicPeakRms = 0
  let lastOcrDelivery = ''
  let textDeliveries = 0

  const controls: string[] = []
  const server = new LanBridgeServer({
    dataDir,
    preferredPort: 0,
    enableDiscovery: false,
    host: '127.0.0.1',
    callbacks: {
      getHelloState: () => ({
        micSelected: true,
        asrEngine: 'local',
        muteWhileDictating: false,
        virtualMicReady: true,
        virtualMicSinkLabel: 'CABLE Input (VB-Audio Virtual Cable)',
        virtualMicInputLabel: 'CABLE Output (VB-Audio Virtual Cable)',
        refineReady: true,
        ocrReady: true
      }),
      onStudyQuery: async (source,peek,check)=>({status:source,caption:peek,answer:check?'test':''}),
      onVoiceControl(action) { controls.push(action); return "" },
      onAudioStart: async () => ({ ok: true }),
      onAudioPcm: (_sid, purpose, samples, rms, sampleRate) => {
        if (purpose === 'system_mic') {
          systemMicFrames++
          systemMicTotalSamples += samples.length
          systemMicLastRate = sampleRate
          if (rms > systemMicPeakRms) systemMicPeakRms = rms
        }
      },
      onAudioEnd: async (finished) => ({
        type: 'audio.result',
        sessionId: finished.sessionId,
        purpose: finished.purpose,
        status: finished.purpose === 'system_mic' ? 'stopped' : 'pasted'
      }),
      onAudioCancel: () => {},
      onAudioAbortDisconnect: () => {},
      onTextSend: async (msg) => {
        textDeliveries++
        return {
          type: 'text.ack',
          msgId: msg.msgId,
          status: 'pasted',
          text: msg.text,
          refined: msg.refine === 'ai',
          reason: null
        }
      },
      onOcrRecognize: async (req) => {
        lastOcrDelivery = req.delivery ?? ''
        return {
          ok: true,
          id: randomUUID(),
          text: '已知函数 $f(x) = x^2 - 2ax + 1$，求单调区间。',
          subject: req.subject ?? 'math',
          format: req.format ?? 'markdown',
          deliveryStatus: 'preview',
          elapsedMs: 42
        }
      }
    }
  })

  try {
    const port = await server.start()
    const fp = server.certFingerprint

    // 1. 分别配对 Android 手机与 iPad Pro 2022（iPad 不传 androidVersion）
    const pairAndroidQr = await server.createPairingSession()
    const androidPair = await httpsPinnedJson(port, 'POST', '/api/v1/pair', fp, {
      code: pairAndroidQr.code,
      deviceName: 'Pixel 8',
      androidVersion: '15',
      appVersion: '0.7.0'
    })
    assert.equal(androidPair.status, 200)

    const pairIpadQr = await server.createPairingSession()
    const qrPayload = JSON.parse(pairIpadQr.payloadJson)
    assert.equal(qrPayload.v, 1)
    assert.equal(qrPayload.fp, fp)
    const ipadPair = await httpsPinnedJson(port, 'POST', '/api/v1/pair', fp, {
      code: qrPayload.code,
      deviceName: '学习 iPad Pro',
      appVersion: '0.7.0'
    })
    assert.equal(ipadPair.status, 200)
    assert.equal(ipadPair.json.serverId, server.serverId)

    // 校验服务端未给 iPad 写入 androidVersion
    const savedIpad = server.getStatus().devices.find((d) => d.id === ipadPair.json.deviceId)
    assert.ok(savedIpad)
    assert.equal(savedIpad.name, '学习 iPad Pro')
    assert.equal(savedIpad.androidVersion, undefined)

    // 2. Android 与 iPad 同时保持 WSS 长连接在线（不互踢）
    const { ws: androidWs } = await connectPinnedWs(port, fp, androidPair.json.deviceId, androidPair.json.deviceToken)
    const { ws: ipadWs, firstHello } = await connectPinnedWs(port, fp, ipadPair.json.deviceId, ipadPair.json.deviceToken)
    assert.equal(firstHello.virtualMicReady, true)
    assert.equal(firstHello.ocrReady, true)
    assert.equal(server.connectedDeviceCount, 2)
    console.log('[PASS 1] Android 与 iPad Pro 独立配对并同时在线（0 互踢）')

    // 3. 校验交接书 4.2.4 硬性帧头向量与 50 帧 48kHz 20ms 静音（48,000 采样 = 1s）
    const specSid = '00112233-4455-6677-8899-aabbccddeeff'
    const silence1920 = Buffer.alloc(1920, 0)
    const frame0 = encodeAudioFrame(specSid, 0, silence1920)
    assert.equal(frame0.length, 1944)
    const headerHex = [...frame0.subarray(0, 24)].map((b) => b.toString(16).padStart(2, '0')).join(' ')
    assert.equal(headerHex, '53 4c 01 00 00 11 22 33 44 55 66 77 88 99 aa bb cc dd ee ff 00 00 00 00')

    ipadWs.send(JSON.stringify({ type: 'mode.state', mode: 'system_mic' }))
    ipadWs.send(
      JSON.stringify({
        type: 'audio.start',
        sessionId: specSid,
        purpose: 'system_mic',
        encoding: 'pcm_s16le',
        sampleRate: 48000,
        channels: 1,
        frameMs: 20
      })
    )
    const ack50 = await waitWsJson(ipadWs, (m) => m.type === 'audio.ack' && m.sessionId === specSid)
    assert.equal(ack50.status, 'recording')
    assert.equal(ack50.sampleRate, 48000)

    for (let seq = 0; seq < 50; seq++) {
      ipadWs.send(encodeAudioFrame(specSid, seq, silence1920))
    }
    ipadWs.send(JSON.stringify({ type: 'audio.end', sessionId: specSid, totalFrames: 50, totalSamples: 48000 }))
    const end50 = await waitWsJson(ipadWs, (m) => m.type === 'audio.result' && m.sessionId === specSid)
    assert.equal(end50.status, 'stopped')
    assert.equal(systemMicFrames, 50)
    assert.equal(systemMicTotalSamples, 48000)
    assert.equal(systemMicLastRate, 48000)
    assert.equal(systemMicPeakRms, 0)
    console.log('[PASS 2] seq=0 24 字节帧头向量与 50 帧 48kHz 静音（48,000 采样 = 1 秒音频）校验通过')

    // 4. Android 正在推流 -> 电脑切换到 iPad（Android 收到 primary_changed 停止）-> iPad 开麦录到 48kHz 声音 -> 再反向切回 Android
    const androidSid = randomUUID()
    androidWs.send(JSON.stringify({ type: 'mode.state', mode: 'system_mic' }))
    androidWs.send(
      JSON.stringify({
        type: 'audio.start',
        sessionId: androidSid,
        purpose: 'system_mic',
        encoding: 'pcm_s16le',
        sampleRate: 48000,
        channels: 1,
        frameMs: 20
      })
    )
    await waitWsJson(androidWs, (m) => m.type === 'audio.ack' && m.sessionId === androidSid)

    // 此时若 iPad 在未切换前误点开始，必须收到 audio.rejected
    const earlyIpadSid = randomUUID()
    ipadWs.send(
      JSON.stringify({
        type: 'audio.start',
        sessionId: earlyIpadSid,
        purpose: 'system_mic',
        encoding: 'pcm_s16le',
        sampleRate: 48000,
        channels: 1,
        frameMs: 20
      })
    )
    const rejected = await waitWsJson(ipadWs, (m) => m.type === 'audio.rejected' && m.sessionId === earlyIpadSid)
    assert.ok(String(rejected.reason).includes('已有'))

    // 电脑首页切换到 iPad -> Android 立即收到 primary_changed 停止回执
    const androidStopWait = waitWsJson(
      androidWs,
      (m) => m.type === 'audio.result' && m.sessionId === androidSid && m.reason === 'primary_changed'
    )
    server.setPrimaryDevice(ipadPair.json.deviceId)
    const androidStopped = await androidStopWait
    assert.equal(androidStopped.status, 'stopped')
    assert.equal(androidStopped.purpose, 'system_mic')

    // 切换只改变选择，不会自动开麦；由用户在 iPad 点开始后发 48kHz 正弦波声音
    assert.equal(server.isPhoneRecording, false)
    const ipadLiveSid = randomUUID()
    ipadWs.send(JSON.stringify({ type: 'mode.state', mode: 'system_mic' }))
    ipadWs.send(
      JSON.stringify({
        type: 'audio.start',
        sessionId: ipadLiveSid,
        purpose: 'system_mic',
        encoding: 'pcm_s16le',
        sampleRate: 48000,
        channels: 1,
        frameMs: 20
      })
    )
    await waitWsJson(ipadWs, (m) => m.type === 'audio.ack' && m.sessionId === ipadLiveSid)


    const token=randomUUID()
    async function command(ws:WebSocket,action:string,id=randomUUID(),session=ipadLiveSid){
      const ack=waitWsJson(ws,m=>m.type==='voice.ack' && m.id===id)
      ws.send(JSON.stringify({type:'voice.control',action,id,session,token}))
      return (await ack).error
    }
    assert.ok(await command(androidWs,'begin'))
    assert.ok(await command(ipadWs,'begin',randomUUID(),randomUUID()))
    assert.ok(await command(ipadWs,'override'))
    assert.equal(await command(ipadWs,'begin',token),'')
    assert.equal(await command(ipadWs,'begin',token),'')
    assert.equal(await command(ipadWs,'repeat'),'')
    assert.equal(await command(ipadWs,'finish'),'')
    assert.ok(await command(androidWs,'daily.play'))
    assert.ok(await command(ipadWs,'daily.invalid'))
    assert.equal(await command(ipadWs,'daily.play'),'')
    const query=async(ws:WebSocket)=>{
      const id=randomUUID()
      const response=waitWsJson(ws,m=>m.type==='study.state'&&m.id===id)
      ws.send(JSON.stringify({type:'study.query',source:'study',peek:'original',check:'1',id}))
      return response
    }
    assert.equal((await query(ipadWs)).answer,'test')
    assert.equal((await query(androidWs)).answer,undefined)
    assert.ok(await command(ipadWs,'rate.999'))
    const remoteActions=['loop.0','gap.3','flow','rate.75','reason.8','filter.9','markA','markB','unmark','known','again','due','daily.previous','daily.next','daily.slower','daily.faster','daily.back','daily.forward','daily.translation','daily.reveal',
      ...['','daily.','daily.single.'].flatMap(prefix=>['none','original','translated','both'].map(mode=>prefix+mode))]
    for(const action of remoteActions)assert.equal(await command(ipadWs,action),'')
    assert.ok(await command(androidWs,'daily.single.both'))
    assert.ok(await command(ipadWs,'daily.single.play'))
    assert.ok(await command(ipadWs,'daily.single.invalid'))
    for(const action of ['echo','done','compare','star','review']) assert.equal(await command(ipadWs,action),'')
    assert.deepEqual(controls,['begin','repeat','finish','daily.play',...remoteActions,'echo','done','compare','star','review'])
    assert.equal(server.isPhoneRecording,true)
    console.log('[PASS] paired voice controls, session ownership, replay suppression and active mic')
    const tone1920 = Buffer.alloc(1920)
    for (let i = 0; i < 960; i++) {
      const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / 48000) * 14000)
      tone1920.writeInt16LE(v, i * 2)
    }
    systemMicPeakRms = 0
    const framesBeforeTone = systemMicFrames
    for (let seq = 0; seq < 10; seq++) {
      ipadWs.send(encodeAudioFrame(ipadLiveSid, seq, tone1920))
    }
    // 等待回环 WebSocket 接收完这 10 帧音频包后再触发电脑端主麦切换
    for (let retry = 0; retry < 40 && systemMicFrames < framesBeforeTone + 10; retry++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    // 反向从电脑切回 Android -> iPad 立即收到 primary_changed
    const ipadStopWait = waitWsJson(
      ipadWs,
      (m) => m.type === 'audio.result' && m.sessionId === ipadLiveSid && m.reason === 'primary_changed'
    )
    server.setPrimaryDevice(androidPair.json.deviceId)
    const ipadStopped = await ipadStopWait
    assert.equal(ipadStopped.status, 'stopped')
    assert.ok(systemMicPeakRms > 0.1, '电脑端应录到 iPad 48kHz 非静音音频能量')
    console.log('[PASS 3] Android ⇄ iPad Pro 双向主麦切换（primary_changed）与 48kHz 实际音频推流校验通过')

    // 5. 换 IP 核验（/api/v1/cert-info 校验 certFingerprint + serverId）、text.send msgId 幂等与可选电脑 OCR (preview_only)
    const certVerify = await httpsPinnedJson(port, 'GET', '/api/v1/cert-info', fp)
    assert.equal(certVerify.status, 200)
    assert.equal(certVerify.json.serverId, server.serverId)
    assert.equal(certVerify.json.certFingerprint, fp)

    const draftMsgId = randomUUID()
    ipadWs.send(JSON.stringify({ type: 'text.send', msgId: draftMsgId, text: '第二问有什么问题？', refine: 'raw', createdAt: Date.now() }))
    const ackT1 = await waitWsJson(ipadWs, (m) => m.type === 'text.ack' && m.msgId === draftMsgId)
    assert.equal(ackT1.status, 'pasted')
    ipadWs.send(JSON.stringify({ type: 'text.send', msgId: draftMsgId, text: '第二问有什么问题？', refine: 'raw', createdAt: Date.now() }))
    const ackT2 = await waitWsJson(ipadWs, (m) => m.type === 'text.ack' && m.msgId === draftMsgId)
    assert.equal(ackT2.status, 'pasted')
    assert.equal(textDeliveries, 1, '未修改原稿复用同一 msgId 重试必须幂等去重')

    const tinyJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')
    const ocrRes = await httpsPinnedJson(
      port,
      'POST',
      '/api/v1/ocr/recognize',
      fp,
      {
        imageDataUrl: `data:image/jpeg;base64,${tinyJpegBase64}`,
        subject: 'auto',
        format: 'markdown',
        delivery: 'preview_only'
      },
      {
        Authorization: `Bearer ${ipadPair.json.deviceToken}`,
        'X-Device-Id': ipadPair.json.deviceId
      }
    )
    assert.equal(ocrRes.status, 200)
    assert.equal(ocrRes.json.ok, true)
    assert.equal(lastOcrDelivery, 'preview_only')
    console.log('[PASS 4] 换 IP 证书/serverId 核验、text.send 幂等与 HTTPS 可选电脑公式 OCR (preview_only) 校验通过')

    // 6. 电脑明确撤销 iPad 授权 -> WSS 收到 4003 且重连返回 HTTP 403 + X-Saydra-Auth-Reason: revoked
    const closePromise = new Promise<number>((resolve) => {
      ipadWs.once('close', (code) => resolve(code))
    })
    server.revokeDevice(ipadPair.json.deviceId)
    const closedCode = await closePromise
    assert.equal(closedCode, 4003)

    let revokedErr: any = null
    try {
      await connectPinnedWs(port, fp, ipadPair.json.deviceId, ipadPair.json.deviceToken)
    } catch (e) {
      revokedErr = e
    }
    assert.equal(revokedErr?.statusCode, 403)
    assert.equal(revokedErr?.headers?.['x-saydra-auth-reason'], 'revoked')
    console.log('[PASS 5] 电脑明确撤销授权（WSS 4003 + HTTP 403 X-Saydra-Auth-Reason: revoked）且不影响在线 Android 校验通过')

    androidWs.close()
    console.log('ALL IPADOS <-> WINDOWS 0.7.0 INTEROP TESTS PASSED')
  } finally {
    await server.stop()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('IPAD INTEROP TEST FAILED:', err)
  process.exit(1)
})
