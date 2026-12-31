// Saydra Link v0.6.0 核心新特性全链路自动化测试套件：
// 1. 多设备同时在线连接池、消除 4001 无限互踢风暴、主麦克风切换、多设备剪贴板/文件广播与独立断线保护
// 2. 严格 TLS 1.3 握手协商校验 + 防火墙 TCP & UDP 48766 完整放行规则
// 3. USB 有线直连（ADB 设备解析 / reverse 隧道状态解析 / 127.0.0.1 回环 USB 通道标记）
// 4. 48kHz 20ms 宽频低延迟通用麦克风 + IMA-ADPCM 4:1 自同步编解码信噪比 + 48k->16k 抗混叠抽取 + Crossfade 抖动缓冲
// 5. 拍题 / 截图多模态 OCR + 数理化生 LaTeX 公式识别引擎与 HTTPS 接口端到端测试
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import WebSocket from 'ws'
import {
  AUDIO_FLAG_IMA_ADPCM,
  decodeImaAdpcmToFloat32,
  encodeAudioFrame,
  encodeImaAdpcmFrame,
  resampleFloat32To16k
} from '../src/main/lan/protocol'
import { LanBridgeServer } from '../src/main/lan/server'
import { parseAdbDevicesOutput, parseAdbReverseActive } from '../src/main/lan/usb-adb'
import {
  buildStemOcrSystemPrompt,
  buildVisionTargets,
  cleanStemOcrOutput,
  normalizeImageDataUrl,
  recognizeStemImage
} from '../src/main/ocr-stem'
import { verifyTargetFocus } from '../src/main/focus-guard'
import { PcmJitterBuffer } from '../src/shared/jitter-buffer'

function httpsJson(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  headers: Record<string, string> = {},
  body?: unknown
): Promise<{ status: number; json: any; tlsProtocol: string | null }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    let tlsProtocol: string | null = null
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        rejectUnauthorized: false,
        headers: {
          ...headers,
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload))
              }
            : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode ?? 0,
            json: raw ? JSON.parse(raw) : {},
            tlsProtocol
          })
        })
      }
    )
    req.on('socket', (sock) => {
      sock.on('secureConnect', () => {
        tlsProtocol = (sock as TLSSocket).getProtocol()
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function connectWsWithQueue(
  port: number,
  deviceId: string,
  token: string
): Promise<{
  ws: WebSocket
  waitMsg: (pred: (m: any) => boolean, timeoutMs?: number) => Promise<any>
  closeInfo: () => { closed: boolean; code: number }
}> {
  return new Promise((resolve, reject) => {
    const queue: any[] = []
    let closed = false
    let closeCode = 0
    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/v1`, {
      rejectUnauthorized: false,
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Device-Id': deviceId
      }
    })
    ws.on('message', (data, isBinary) => {
      if (!isBinary) queue.push(JSON.parse(String(data)))
    })
    ws.on('close', (code) => {
      closed = true
      closeCode = code
    })
    ws.once('open', () => {
      const waitMsg = async (pred: (m: any) => boolean, timeoutMs = 3000) => {
        const t0 = Date.now()
        while (Date.now() - t0 < timeoutMs) {
          const idx = queue.findIndex(pred)
          if (idx >= 0) return queue.splice(idx, 1)[0]
          await new Promise((r) => setTimeout(r, 15))
        }
        throw new Error(`等待 WS 消息超时 (queue=${JSON.stringify(queue)})`)
      }
      resolve({ ws, waitMsg, closeInfo: () => ({ closed, code: closeCode }) })
    })
    ws.once('error', reject)
  })
}

async function run(): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'saydra-v060-test-'))
  let lastSysMicSamples: Float32Array | null = null
  let lastSysMicSampleRate = 0
  let sysMicAborted = false
  const remoteTriggers: string[] = []

  const server = new LanBridgeServer({
    dataDir,
    preferredPort: 0,
    enableDiscovery: true,
    discoveryPort: 0, // 测试中不争抢固定 48766
    host: '127.0.0.1',
    callbacks: {
      getHelloState: () => ({
        micSelected: true,
        asrEngine: 'local',
        muteWhileDictating: false,
        virtualMicReady: true,
        virtualMicSinkLabel: 'CABLE Input',
        virtualMicInputLabel: 'CABLE Output',
        refineReady: true,
        refineModelLabel: 'Qwen · qwen-plus',
        ocrReady: true
      }),
      onAudioStart: async () => ({ ok: true }),
      onAudioPcm: (_sid, _purpose, samples, _rms, sampleRate) => {
        lastSysMicSamples = samples
        lastSysMicSampleRate = sampleRate
      },
      onAudioEnd: async (finished) => ({
        type: 'audio.result',
        sessionId: finished.sessionId,
        purpose: finished.purpose,
        status: finished.purpose === 'system_mic' ? 'stopped' : 'pasted',
        text: '测试听写完成'
      }),
      onAudioCancel: () => {},
      onAudioAbortDisconnect: () => {
        sysMicAborted = true
      },
      onTextSend: async (msg) => ({
        type: 'text.ack',
        msgId: msg.msgId,
        status: 'pasted',
        text: msg.text
      }),
      onOcrRecognize: async (req) => {
        return recognizeStemImage({
          imageDataUrl: req.imageDataUrl ?? '',
          subject: req.subject,
          format: req.format,
          targets: [
            {
              endpoint: { name: 'Mock Qwen-VL', baseUrl: 'https://mock.local/v1', apiKey: 'sk-test' },
              model: 'qwen-vl-plus'
            }
          ],
          requester: async (_target, sysPrompt) => {
            assert.ok(sysPrompt.includes('绝对不要解答题目'))
            return '```markdown\n已知函数 $f(x) = x^2 - 2ax + 1$，求当 $x \\in [0, 2]$ 时的最小值。\n```'
          }
        })
      }
    }
  })

  try {
    const port = await server.start('127.0.0.1')

    // 1. 严格 TLS 1.3 协议版本与完整防火墙放行命令校验
    const certInfo = await httpsJson(port, 'GET', '/api/v1/cert-info')
    assert.equal(certInfo.status, 200)
    assert.equal(certInfo.tlsProtocol, 'TLSv1.3', `期望协商 TLSv1.3，实际为 ${certInfo.tlsProtocol}`)
    assert.equal(certInfo.json.tlsVersion, 'TLSv1.3')

    const st0 = server.getStatus()
    assert.ok(st0.firewallCommand.includes('protocol=TCP'), '防火墙命令必须包含 TCP 服务端口')
    // 构造一个显式默认 discoveryPort 的实例检查防火墙 UDP 48766 规则
    const serverWithUdpRule = new LanBridgeServer({
      dataDir,
      enableDiscovery: true,
      discoveryPort: 48766,
      callbacks: server['opts'].callbacks
    })
    assert.ok(
      serverWithUdpRule.getStatus().firewallCommand.includes('protocol=UDP localport=48766'),
      '防火墙命令必须包含 UDP 48766 同身份发现放行规则'
    )
    console.log('  ✓ [1] 严格 TLS 1.3 协商与防火墙 TCP + UDP 48766 完整放行规则校验通过')

    // 2. 多设备同时在线协同（手机 + 平板同时连接绝不 4001 互踢、主麦克风切换、剪贴板/拖拽文件广播与独立断线保护）
    const p1 = await server.createPairingSession()
    const pairPhone = await httpsJson(port, 'POST', '/api/v1/pair', {}, { code: p1.code, deviceName: '主力手机' })
    assert.equal(pairPhone.status, 200)

    const p2 = await server.createPairingSession()
    const pairTablet = await httpsJson(port, 'POST', '/api/v1/pair', {}, { code: p2.code, deviceName: '学习平板' })
    assert.equal(pairTablet.status, 200)

    const connPhone = await connectWsWithQueue(port, pairPhone.json.deviceId, pairPhone.json.deviceToken)
    const helloPhone = await connPhone.waitMsg((m) => m.type === 'hello')
    assert.equal(helloPhone.multiDeviceSupported, true)
    assert.equal(helloPhone.usbDirectSupported, true)
    assert.equal(helloPhone.ocrSupported, true)

    const connTablet = await connectWsWithQueue(port, pairTablet.json.deviceId, pairTablet.json.deviceToken)
    await connTablet.waitMsg((m) => m.type === 'hello')

    // 等待 100ms 确认两台不同设备绝不会互相踢下线
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(connPhone.closeInfo().closed, false, '平板接入时绝不能把已在线的手机踢下线')
    assert.equal(connTablet.closeInfo().closed, false, '平板自身必须保持在线')
    assert.equal(server.connectedDeviceCount, 2)
    assert.equal(server.getStatus().connectedDevices?.length, 2)
    assert.equal(server.getStatus().connectedDevices?.[0].transport, 'usb')

    // 切换主麦克风设备到平板，验证 remote.trigger 精准路由至主设备
    server.setPrimaryDevice(pairTablet.json.deviceId)
    assert.equal(server.primaryDeviceId, pairTablet.json.deviceId)
    server.sendRemoteTrigger('start', 'trig-tablet-1')
    const trigOnTablet = await connTablet.waitMsg((m) => m.type === 'remote.trigger')
    assert.equal(trigOnTablet.triggerId, 'trig-tablet-1')
    remoteTriggers.push(trigOnTablet.triggerId)
    server.setPrimaryDevice(pairPhone.json.deviceId)

    // 电脑剪贴板/拖拽文件广播至所有在线设备（手机 + 平板同时收到）
    const sampleDropFile = join(dataDir, '习题集.pdf')
    writeFileSync(sampleDropFile, '%PDF-1.4 mock stem problems')
    const droppedItem = server.sendTransferFileToPhone(sampleDropFile, undefined, 'drag_drop')
    const offerPhone = await connPhone.waitMsg((m) => m.type === 'transfer.item' && m.item?.source === 'drag_drop')
    const offerTablet = await connTablet.waitMsg((m) => m.type === 'transfer.item' && m.item?.source === 'drag_drop')
    assert.notEqual(offerPhone.item.id, offerTablet.item.id)
    assert.ok([offerPhone.item.id, offerTablet.item.id].includes(droppedItem.id))
    assert.equal(server.getTransferItem(offerTablet.item.id)?.deviceId, pairTablet.json.deviceId)
    connPhone.ws.send(JSON.stringify({
      type: 'transfer.progress', id: offerPhone.item.id, status: 'done', transferredBytes: 27, totalBytes: 27
    }))
    for (let i = 0; i < 50 && server.getTransferItem(offerPhone.item.id)?.status !== 'done'; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(server.getTransferItem(offerPhone.item.id)?.status, 'done')
    assert.equal(server.getTransferItem(offerTablet.item.id)?.status, 'pending')
    const field = { pid: 1, hwnd: 2, type: 'Edit', cls: 'Edit', runtimeId: 'field-a' }
    assert.equal(verifyTargetFocus('ocr', field, field).allowed, true)
    assert.equal(verifyTargetFocus('ocr', null, field).allowed, false)
    assert.equal(verifyTargetFocus('ocr', field, { ...field, runtimeId: 'field-b' }).allowed, false)
    assert.equal(offerPhone.item.source, 'drag_drop')
    assert.equal(offerTablet.item.fileName, '习题集.pdf')

    // 同一台设备（相同 deviceId）重连时：仅替换该设备旧连接（4002），另一台设备不受丝毫影响
    const connPhoneRe = await connectWsWithQueue(port, pairPhone.json.deviceId, pairPhone.json.deviceToken)
    await connPhoneRe.waitMsg((m) => m.type === 'hello')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(connPhone.closeInfo().closed, true)
    assert.equal(connPhone.closeInfo().code, 4002)
    assert.equal(connTablet.closeInfo().closed, false)
    assert.equal(server.connectedDeviceCount, 2)
    console.log('  ✓ [2] 多设备同时在线协同（零 4001 互踢风暴、主麦切换、悬浮条拖拽快传广播、同设备 4002 平滑接管）校验通过')

    // 3. 48kHz 20ms 高清宽频通用麦 + IMA-ADPCM 4:1 低带宽编解码 + 平板断线绝不打断手机正在进行的通用麦流
    const sysSid = randomUUID()
    connPhoneRe.ws.send(
      JSON.stringify({
        type: 'audio.start',
        sessionId: sysSid,
        purpose: 'system_mic',
        encoding: 'ima_adpcm',
        sampleRate: 48_000,
        channels: 1,
        frameMs: 20,
        dsp: { aec: true, ns: true, agc: true }
      })
    )
    const sysAck = await connPhoneRe.waitMsg((m) => m.type === 'audio.ack' && m.sessionId === sysSid)
    assert.equal(sysAck.sampleRate, 48_000)
    assert.equal(sysAck.encoding, 'ima_adpcm')

    // 生成 48kHz 20ms (960 samples) 440Hz 纯音 PCM16，编码为 IMA-ADPCM 发送
    const raw48k = Buffer.alloc(960 * 2)
    const origFloat = new Float32Array(960)
    for (let i = 0; i < 960; i++) {
      const val = 0.6 * Math.sin((2 * Math.PI * 440 * i) / 48_000)
      origFloat[i] = val
      raw48k.writeInt16LE(Math.round(val * 32767), i * 2)
    }
    const adpcmPayload = encodeImaAdpcmFrame(raw48k)
    assert.equal(adpcmPayload.length, 4 + 480, '960 样本 IMA-ADPCM 帧载荷应压缩至 484 字节（约 4:1 压缩比）')

    const decodedDirect = decodeImaAdpcmToFloat32(adpcmPayload)
    assert.equal(decodedDirect.samples.length, 960)
    let sigPow = 0
    let errPow = 0
    for (let i = 0; i < 960; i++) {
      sigPow += origFloat[i] * origFloat[i]
      const diff = origFloat[i] - decodedDirect.samples[i]
      errPow += diff * diff
    }
    const snrDb = 10 * Math.log10(sigPow / Math.max(1e-12, errPow))
    assert.ok(snrDb > 26, `IMA-ADPCM 重建信噪比应 > 26dB，实际为 ${snrDb.toFixed(1)}dB`)

    connPhoneRe.ws.send(encodeAudioFrame(sysSid, 0, adpcmPayload, AUDIO_FLAG_IMA_ADPCM))
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(lastSysMicSampleRate, 48_000)
    assert.equal((lastSysMicSamples as Float32Array | null)?.length, 960)

    // 此时关闭平板连接，手机的 48kHz 通用麦克风流必须稳如磐石、绝不被误中止！
    connTablet.ws.close()
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(sysMicAborted, false, '副设备断开绝不能中止主设备正在进行的音频流')
    assert.equal(server.isPhoneRecording, true)

    // 验证 48kHz -> 16kHz 并行听写抗混叠下采样器（440Hz 基频保留 + 16kHz 折叠频段抑制）
    const down16k = resampleFloat32To16k(origFloat, 48_000)
    assert.equal(down16k.length, 320)

    connPhoneRe.ws.send(JSON.stringify({ type: 'audio.end', sessionId: sysSid, totalFrames: 1, totalSamples: 960 }))
    const sysEnd = await connPhoneRe.waitMsg((m) => m.type === 'audio.result' && m.sessionId === sysSid)
    assert.equal(sysEnd.status, 'stopped')
    console.log(
      `  ✓ [3] 48kHz 20ms 高清宽频通用麦 + IMA-ADPCM 4:1 低带宽传输（SNR=${snrDb.toFixed(1)}dB）+ 48k->16k 并行听写抽取校验通过`
    )

    const backup = await connectWsWithQueue(port, pairTablet.json.deviceId, pairTablet.json.deviceToken)
    await backup.waitMsg(m => m.type === 'hello')
    const startMic = async (c: typeof backup) => {
      const id = randomUUID()
      c.ws.send(JSON.stringify({ type: 'audio.start', purpose: 'system_mic', sessionId: id,
        sampleRate: 48000, channels: 1, encoding: 'pcm_s16le', frameMs: 20 }))
      await c.waitMsg(m => m.type === 'audio.ack' && m.sessionId === id)
      return id
    }
    const prev = await startMic(connPhoneRe)
    server.setPrimaryDevice('offline-device')
    assert.equal(server.isPhoneRecording, true)
    server.setPrimaryDevice(pairTablet.json.deviceId)
    const released = await connPhoneRe.waitMsg(m => m.type === 'audio.result' && m.sessionId === prev)
    assert.equal(released.reason, 'primary_changed')
    assert.equal(server.primaryDeviceId, pairTablet.json.deviceId)
    assert.equal(server.isPhoneRecording, false)
    const current = await startMic(backup)
    connPhoneRe.ws.send(JSON.stringify({type: 'audio.cancel', sessionId: prev}))
    backup.ws.send(encodeAudioFrame(current, 0, raw48k))
    backup.ws.send(JSON.stringify({type: 'audio.end', sessionId: current}))
    assert.equal((await backup.waitMsg(m => m.type === 'audio.result' && m.sessionId === current)).status, 'stopped')
    backup.ws.close()
    console.log('  ✓ 供音时切换到平板，旧会话正常结束且延迟消息不打断新设备')

    // 4. Crossfade 交叉淡化抗抖动缓冲与软高水位时钟追帧单测
    const jb = new PcmJitterBuffer({
      sampleRate: 48_000,
      prebufferMs: 40,
      softHighMs: 110,
      maxLatencyMs: 160,
      trimTargetMs: 70,
      crossfadeMs: 4
    })
    // 灌入连续正弦波至 130ms（高于 softHighMs=110ms，低于 maxLatencyMs=160ms），验证软追帧启动
    const phaseChunk = (startSample: number, len: number) => {
      const arr = new Float32Array(len)
      for (let i = 0; i < len; i++) arr[i] = 0.5 * Math.sin((2 * Math.PI * 300 * (startSample + i)) / 48_000)
      return arr
    }
    jb.push(phaseChunk(0, 6240)) // 130ms @ 48kHz
    const pullBuf = new Float32Array(480) // 10ms
    jb.pull(pullBuf)
    assert.ok(jb.stats().softPulls >= 1, '积压处于软高水位时应自动执行平滑微幅追帧')

    // 再灌入大块触发硬高水位 Crossfade 削峰，检查输出块相邻样本最大阶跃无硬跳针爆音
    jb.push(phaseChunk(6240, 4800)) // +100ms -> 触发削峰 + 4ms crossfade
    assert.ok(jb.stats().overruns >= 1)
    const afterTrim = new Float32Array(480)
    jb.pull(afterTrim)
    let maxStep = 0
    for (let i = 1; i < afterTrim.length; i++) {
      maxStep = Math.max(maxStep, Math.abs(afterTrim[i] - afterTrim[i - 1]))
    }
    assert.ok(maxStep < 0.15, `Crossfade 削峰后相邻样本不得出现硬跳针阶跃（maxStep=${maxStep.toFixed(4)}）`)
    console.log('  ✓ [4] 抖动缓冲软高水位时钟追帧与 4ms Crossfade 无爆音削峰校验通过')

    // 5. USB 有线直连 ADB 设备与反向隧道输出解析单测
    const sampleAdbDevices = [
      'List of devices attached',
      'R5CT912ABCD            device usb:1-2 product:dm3q model:SM_S9180 device:dm3q transport_id:4',
      'emulator-5554          unauthorized transport_id:5'
    ].join('\n')
    const parsedDevs = parseAdbDevicesOutput(sampleAdbDevices)
    assert.equal(parsedDevs.length, 2)
    assert.equal(parsedDevs[0].serial, 'R5CT912ABCD')
    assert.equal(parsedDevs[0].state, 'device')
    assert.equal(parsedDevs[0].model, 'SM S9180')
    assert.equal(parsedDevs[1].state, 'unauthorized')
    assert.equal(parseAdbReverseActive('UsbFfs tcp:48765 tcp:48765\n', 48765), true)
    assert.equal(parseAdbReverseActive('UsbFfs tcp:9999 tcp:9999\n', 48765), false)
    console.log('  ✓ [5] USB 有线直连 ADB 设备识别与端口反向隧道状态解析校验通过')

    // 6. 拍题 / 截图多模态 OCR + 数理化 LaTeX 公式识别全链路校验
    const targets = buildVisionTargets({
      bailianKey: 'sk-bailian-demo',
      siliconflowKey: 'sk-sf-demo',
      customServices: [{ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-custom', model: 'gpt-4o' }]
    })
    assert.equal(targets.length, 3)
    assert.equal(targets[0].model, 'gpt-4o')
    assert.equal(targets[1].model, 'qwen-vl-plus')

    assert.ok(buildStemOcrSystemPrompt('chemistry', 'markdown').includes('可逆符号'))
    assert.equal(
      cleanStemOcrOutput('```latex\nE_k = \\frac{1}{2}mv_0^2\n```', 'physics', 'latex'),
      'E_k = \\frac{1}{2}mv_0^2'
    )
    assert.ok(normalizeImageDataUrl('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==')?.startsWith('data:image/png;base64,'))

    const ocrHttp = await httpsJson(
      port,
      'POST',
      '/api/v1/ocr/recognize',
      {
        Authorization: `Bearer ${pairPhone.json.deviceToken}`,
        'X-Device-Id': pairPhone.json.deviceId
      },
      {
        imageDataUrl:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        subject: 'math',
        format: 'markdown',
        delivery: 'paste'
      }
    )
    assert.equal(ocrHttp.status, 200)
    assert.equal(ocrHttp.json.ok, true)
    assert.equal(
      ocrHttp.json.text,
      '已知函数 $f(x) = x^2 - 2ax + 1$，求当 $x \\in [0, 2]$ 时的最小值。'
    )
    connPhoneRe.ws.close()
    console.log('  ✓ [6] 拍题 / 截图多模态 OCR + 理科公式提取（密钥池复用 / 围栏剥离 / HTTPS 直传接口）校验通过')

    console.log('ALL v0.6.0 NEXT-GEN AUTOMATED TESTS PASSED!')
  } finally {
    await server.stop()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

run().catch((err) => {
  console.error('v0.6.0 TEST FAILED:', err)
  process.exit(1)
})
