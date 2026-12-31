// 局域网安全互联服务端：HTTPS (TLS 1.3 配对接口) + WSS (双模式复用长连接)
// 无 Electron 强依赖（通过构造参数注入 dataDir / codec / callbacks），便于全链路自动化测试。
import { createReadStream } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server as HttpsServer } from 'node:https'
import { hostname, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import {
  DEFAULT_LAN_PORT,
  type ActivePairingSession,
  type AudioPurpose,
  type LanActivitySource,
  type LanLastActivity,
  type LanNetworkInterface,
  type LanStatus,
  type PhoneMode,
  type TransferItem,
  type TransferKind,
  type TransferSource,
  type TransferState,
  type VirtualMicState
} from '../../shared/lan-types'
import { loadOrCreateServerCert, type SecretCodec, type ServerCertBundle } from './certs'
import { LanDiscoveryResponder } from './discovery'
import { PairingManager, type StoredPairedDevice } from './pairing'
import { PhoneAudioSessionManager, type FinishedPhoneAudio } from './phone-source'
import { TransferStore } from './transfer-store'
import {
  decodeAudioFrame,
  IdempotencyCache,
  PROTOCOL_VERSION,
  TARGET_CHANNELS,
  TARGET_FRAME_MS,
  TARGET_SAMPLE_RATE,
  type AudioCancelMsg,
  type AudioEndMsg,
  type AudioResultPayload,
  type AudioStartMsg,
  type ClientControlMsg,
  type TextAckPayload,
  type TextSendMsg,
  type TransferProgressMsg,
  type TransferTextMsg
} from './protocol'

const HEARTBEAT_INTERVAL_MS = 10_000
const HEARTBEAT_TIMEOUT_MS = 25_000
const MAX_HTTP_BODY_BYTES = 16 * 1024
const PORT_SCAN_RANGE = 30

export interface LanServerCallbacks {
  getHelloState: () => {
    micSelected: boolean
    asrEngine: string
    muteWhileDictating: boolean
    virtualMicReady?: boolean
    virtualMicSinkLabel?: string
    virtualMicInputLabel?: string
    refineReady?: boolean
    refineModelLabel?: string
  }
  getVirtualMicState?: () => VirtualMicState
  onAudioStart: (
    session: AudioStartMsg,
    purpose: AudioPurpose,
    device: StoredPairedDevice
  ) => Promise<{ ok: true } | { ok: false; error: string }>
  onAudioPcm: (sessionId: string, purpose: AudioPurpose, samples: Float32Array, rms: number) => void
  onAudioEnd: (finished: FinishedPhoneAudio, device: StoredPairedDevice) => Promise<AudioResultPayload>
  onAudioCancel: (sessionId: string, purpose: AudioPurpose, reason: string) => void
  onAudioAbortDisconnect: (sessionId: string, purpose: AudioPurpose) => void
  onTextSend: (msg: TextSendMsg, device: StoredPairedDevice) => Promise<TextAckPayload>
  onStatusChanged?: (status: LanStatus) => void
  onAudioLevel?: (level: number) => void
  onTransferStateChanged?: (state: TransferState) => void
  onTransferReceived?: (item: TransferItem) => void
  onDictSyncReceived?: (rules: import('../../shared/speech-engine').SubjectDictRule[]) => void
  onPhoneConnectedChanged?: (connected: boolean) => void
  onRemoteAck?: (ack: import('./protocol').RemoteAckMsg) => void
}

export interface LanServerOptions {
  dataDir: string
  transferReceiveDir?: string
  defaultTransferReceiveDir?: string
  clipboardSyncEnabled?: boolean
  preferredPort?: number
  discoveryPort?: number // 局域网 UDP 同身份发现端口（默认 48766，传 0 可禁用或使用随机端口）
  enableDiscovery?: boolean // 默认 true（单测中若无需 UDP 广播可显式关闭）
  host?: string // 具体的单一本地 IPv4 绑定地址（严禁 0.0.0.0 通配）；未指定时自动选取首选私有网卡
  codec?: SecretCodec
  pairingTtlMs?: number
  callbacks: LanServerCallbacks
}

const VIRTUAL_IFACE_RE =
  /(vEthernet|WSL|Hyper-V|Docker|VirtualBox|VMware|Tailscale|ZeroTier|Loopback|Npcap|Bluetooth|TAP|TUN)/i

/**
 * 枚举本机可用于绑定的 IPv4 网络接口（不包含 0.0.0.0 通配）。
 * 优先列出真实 Wi-Fi / 以太网私有网段接口，末尾附带 127.0.0.1 供本机回环调试。
 */
export function listLanNetworkInterfaces(): LanNetworkInterface[] {
  const ifaces = networkInterfaces()
  const scored: Array<LanNetworkInterface & { score: number }> = []
  const seenIp = new Set<string>()

  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue
    for (const addr of list) {
      if (addr.family !== 'IPv4') continue
      if (addr.address.startsWith('169.254.')) continue
      if (seenIp.has(addr.address)) continue
      seenIp.add(addr.address)

      const isLoopback = addr.internal || addr.address === '127.0.0.1'
      const isVirtual = !isLoopback && VIRTUAL_IFACE_RE.test(name)
      let score = 0
      if (isLoopback) score -= 100
      if (isVirtual) score -= 50
      if (/(wi-?fi|wlan|无线)/i.test(name)) score += 30
      else if (/(ethernet|以太网|eth)/i.test(name)) score += 20
      if (addr.address.startsWith('192.168.')) score += 15
      else if (addr.address.startsWith('10.')) score += 10
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(addr.address)) score += 5

      scored.push({
        name: isLoopback ? `${name} (本机回环)` : name,
        ip: addr.address,
        isVirtual,
        isLoopback,
        recommended: false,
        score
      })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  const firstNonLoopback = scored.find((x) => !x.isLoopback && !x.isVirtual) ?? scored.find((x) => !x.isLoopback)
  if (firstNonLoopback) firstNonLoopback.recommended = true

  if (!seenIp.has('127.0.0.1')) {
    scored.push({
      name: 'Loopback (本机回环)',
      ip: '127.0.0.1',
      isVirtual: false,
      isLoopback: true,
      recommended: !firstNonLoopback,
      score: -100
    })
  }

  return scored.map(({ score: _s, ...item }) => item)
}

export function listLanIpv4Addresses(): string[] {
  const list = listLanNetworkInterfaces().filter((x) => !x.isLoopback)
  return list.length ? list.map((x) => x.ip) : ['127.0.0.1']
}

export function pickDefaultBindAddress(interfaces = listLanNetworkInterfaces()): string {
  const best = interfaces.find((x) => x.recommended) ?? interfaces.find((x) => !x.isLoopback) ?? interfaces[0]
  return best?.ip ?? '127.0.0.1'
}

export function isWildcardHost(host: string): boolean {
  const h = host.trim()
  return !h || h === '0.0.0.0' || h === '::' || h === '*'
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_HTTP_BODY_BYTES) {
        req.destroy()
        reject(new Error('请求体过大'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {})
      } catch {
        reject(new Error('JSON 格式无效'))
      }
    })
    req.on('error', reject)
  })
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store'
  })
  res.end(text)
}

export class LanBridgeServer {
  private readonly cert: ServerCertBundle
  private readonly pairing: PairingManager
  private readonly transfers: TransferStore
  private readonly discovery: LanDiscoveryResponder | null
  private readonly audioSessions = new PhoneAudioSessionManager()
  private readonly audioResults = new IdempotencyCache<AudioResultPayload>(200)
  private readonly audioProcessing = new Map<string, Promise<AudioResultPayload>>()
  private readonly textResults = new IdempotencyCache<TextAckPayload>(200)
  private readonly textProcessing = new Map<string, Promise<TextAckPayload>>()

  private httpsServer: HttpsServer | null = null
  private wss: WebSocketServer | null = null
  private port = DEFAULT_LAN_PORT
  private bindAddress = ''
  private running = false
  private lastError: string | undefined

  private activeWs: WebSocket | null = null
  private activeDevice: StoredPairedDevice | null = null
  private activeMode: PhoneMode = 'mic'
  private activeSource: LanActivitySource = 'idle'
  private lastPongAt = 0
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private phoneAudioLevel = 0
  private lastLevelEmitAt = 0
  private lastActivity: LanLastActivity | null = null

  constructor(private readonly opts: LanServerOptions) {
    this.cert = loadOrCreateServerCert(opts.dataDir, opts.codec)
    this.pairing = new PairingManager(opts.dataDir, opts.pairingTtlMs)
    this.transfers = new TransferStore({
      dataDir: opts.dataDir,
      receiveDir: opts.transferReceiveDir ?? join(opts.dataDir, 'transfers', 'received'),
      defaultReceiveDir: opts.defaultTransferReceiveDir ?? join(opts.dataDir, 'transfers', 'received'),
      clipboardSyncEnabled: Boolean(opts.clipboardSyncEnabled),
      onStateChanged: (st) => this.opts.callbacks.onTransferStateChanged?.(st)
    })
    this.port = opts.preferredPort ?? DEFAULT_LAN_PORT
    this.bindAddress = this.resolveBindAddress(opts.host)
    this.discovery =
      opts.enableDiscovery === false
        ? null
        : new LanDiscoveryResponder({
            port: opts.discoveryPort,
            getIdentity: () => ({
              running: this.running,
              serverId: this.cert.serverId,
              certFingerprint: this.cert.fingerprint,
              bindAddress: this.bindAddress,
              wsPort: this.port
            })
          })
  }

  get serverId(): string {
    return this.cert.serverId
  }

  private resolveBindAddress(candidate?: string): string {
    const ifaces = listLanNetworkInterfaces()
    const trimmed = candidate?.trim() ?? ''
    if (trimmed && !isWildcardHost(trimmed) && ifaces.some((i) => i.ip === trimmed)) {
      return trimmed
    }
    return pickDefaultBindAddress(ifaces)
  }

  get serverPort(): number {
    return this.port
  }

  get currentBindAddress(): string {
    return this.bindAddress
  }

  get isRunning(): boolean {
    return this.running
  }

  get certFingerprint(): string {
    return this.cert.fingerprint
  }

  get certShortCode(): string {
    return this.cert.shortCode
  }

  get isPhoneConnected(): boolean {
    return Boolean(this.activeWs && this.activeWs.readyState === WebSocket.OPEN && this.activeDevice)
  }

  get isPhoneRecording(): boolean {
    return this.audioSessions.isRecording
  }

  get hasActiveTransfers(): boolean {
    return this.transfers.activeCount > 0
  }

  getTransferState(): TransferState {
    return this.transfers.getState()
  }

  getTransferReceiveDir(): string {
    return this.transfers.getReceiveDir()
  }

  setTransferReceiveDir(dir: string): TransferState {
    return this.transfers.setReceiveDir(dir)
  }

  getTransferItem(id: string): TransferItem | null {
    return this.transfers.getItem(id)
  }

  setClipboardSyncEnabled(enabled: boolean): TransferState {
    const st = this.transfers.setClipboardSyncEnabled(enabled)
    this.pushHelloState()
    return st
  }

  deleteTransferItem(id: string): boolean {
    return this.transfers.deleteItem(id)
  }

  clearTransferHistory(): void {
    this.transfers.clearHistory()
  }

  /**
   * 电脑 → 手机发送文字（剪贴板同步或手动发送）；仅发送给当前已连接且已配对设备。
   */
  sendTransferTextToPhone(text: string, source: TransferSource = 'clipboard'): TransferItem {
    if (!this.isPhoneConnected || !this.activeDevice || !this.activeWs) {
      throw new Error('当前没有已连接的已配对手机，请先保持手机在线')
    }
    const item = this.transfers.createPcTextItem({
      text,
      source,
      deviceId: this.activeDevice.id,
      deviceName: this.activeDevice.name
    })
    this.pushTransferOfferToWs(this.activeWs, item)
    return item
  }

  /**
   * 电脑 → 手机发送剪贴板截图（PNG 原图存入 outgoing 供手机流式下载，WSS 附带轻缩略图秒开）。
   */
  sendTransferClipboardImageToPhone(pngBuffer: Buffer, previewDataUrl?: string): TransferItem {
    if (!this.isPhoneConnected || !this.activeDevice || !this.activeWs) {
      throw new Error('当前没有已连接的已配对手机，请先保持手机在线')
    }
    const item = this.transfers.createPcClipboardImageItem({
      pngBuffer,
      previewDataUrl,
      deviceId: this.activeDevice.id,
      deviceName: this.activeDevice.name
    })
    this.pushTransferOfferToWs(this.activeWs, item)
    return item
  }

  /**
   * 电脑 → 手机发送本地文件（图片 / PDF / ZIP / 任意文件）；只发给已配对的在线设备。
   */
  sendTransferFileToPhone(filePath: string, previewDataUrl?: string): TransferItem {
    if (!this.isPhoneConnected || !this.activeDevice || !this.activeWs) {
      throw new Error('当前没有已连接的已配对手机，请先保持手机在线')
    }
    const item = this.transfers.createPcFileItem({
      filePath,
      previewDataUrl,
      deviceId: this.activeDevice.id,
      deviceName: this.activeDevice.name,
      source: 'manual'
    })
    this.pushTransferOfferToWs(this.activeWs, item)
    return item
  }

  /**
   * 重试一条电脑 → 手机的发送任务（失败或断线后可一键重发，复用原文件不重新选择）。
   */
  retryTransferItem(id: string): TransferItem {
    if (!this.isPhoneConnected || !this.activeDevice || !this.activeWs) {
      throw new Error('当前没有已连接的已配对手机，请先保持手机在线')
    }
    const item = this.transfers.prepareRetryPcItem(id, this.activeDevice.id, this.activeDevice.name)
    if (!item) throw new Error('找不到对应的电脑端发送任务')
    this.pushTransferOfferToWs(this.activeWs, item)
    return item
  }

  /**
   * 主动向已连接手机推送个人学科词典，实现双端词典同步。
   */
  pushDictRulesToPhone(rules: import('../../shared/speech-engine').SubjectDictRule[]): boolean {
    if (!this.activeWs || this.activeWs.readyState !== WebSocket.OPEN) return false
    this.sendJson(this.activeWs, {
      type: 'dict.sync',
      rules,
      updatedAt: Date.now()
    })
    return true
  }

  private pushTransferOfferToWs(ws: WebSocket, item: TransferItem): void {
    this.sendJson(ws, {
      type: 'transfer.item',
      item: {
        id: item.id,
        direction: item.direction,
        kind: item.kind,
        status: item.status,
        createdAt: item.createdAt,
        text: item.text,
        fileName: item.fileName,
        mimeType: item.mimeType,
        size: item.size,
        previewDataUrl: item.previewDataUrl,
        source: item.source,
        downloadPath: item.kind === 'text' ? undefined : `/api/v1/transfer/download/${encodeURIComponent(item.id)}`
      }
    })
  }

  async setBindAddress(ip: string): Promise<void> {
    const trimmed = ip.trim()
    if (isWildcardHost(trimmed)) {
      throw new Error('不允许监听通配地址（如 0.0.0.0），请选择具体的本地网络接口')
    }
    const ifaces = listLanNetworkInterfaces()
    if (!ifaces.some((i) => i.ip === trimmed)) {
      throw new Error(`所选网络接口不可用：${trimmed}`)
    }
    const wasRunning = this.running
    const changed = this.bindAddress !== trimmed
    this.bindAddress = trimmed
    if (wasRunning && changed) {
      await this.stop()
      await this.start(trimmed)
    } else {
      this.emitStatus()
    }
  }

  refreshInterfaces(): LanStatus {
    const ifaces = listLanNetworkInterfaces()
    if (!ifaces.some((i) => i.ip === this.bindAddress)) {
      this.bindAddress = pickDefaultBindAddress(ifaces)
    }
    this.emitStatus()
    return this.getStatus()
  }

  async start(explicitHost?: string): Promise<number> {
    if (explicitHost !== undefined) {
      const trimmed = explicitHost.trim()
      if (isWildcardHost(trimmed)) {
        throw new Error('不允许监听通配地址（如 0.0.0.0），请选择具体的本地网络接口')
      }
      this.bindAddress = this.resolveBindAddress(trimmed)
    } else {
      this.bindAddress = this.resolveBindAddress(this.bindAddress)
    }

    if (this.running) return this.port
    const host = this.bindAddress
    if (isWildcardHost(host)) {
      throw new Error('未找到可用的本地网络接口，无法启动局域网接收器')
    }
    const basePort = this.opts.preferredPort ?? DEFAULT_LAN_PORT

    for (let offset = 0; offset <= PORT_SCAN_RANGE; offset++) {
      const candidate = basePort === 0 ? 0 : basePort + offset
      try {
        const bound = await this.listenOn(host, candidate)
        this.port = bound
        this.running = true
        this.lastError = undefined
        await this.discovery?.start()
        this.emitStatus()
        return bound
      } catch (err: any) {
        if (err?.code === 'EADDRINUSE' && basePort !== 0 && offset < PORT_SCAN_RANGE) continue
        this.lastError = err instanceof Error ? err.message : String(err)
        this.emitStatus()
        throw err
      }
    }
    throw new Error('局域网服务端口均被占用')
  }

  private listenOn(host: string, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer(
        {
          cert: this.cert.certPem,
          key: this.cert.keyPem,
          minVersion: 'TLSv1.2'
        },
        (req, res) => void this.handleHttp(req, res)
      )

      const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
      server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head, wss))

      const onErr = (err: Error) => {
        server.close()
        wss.close()
        reject(err)
      }
      server.once('error', onErr)
      server.listen(port, host, () => {
        server.off('error', onErr)
        this.httpsServer = server
        this.wss = wss
        const addr = server.address()
        const actualPort = typeof addr === 'object' && addr ? addr.port : port
        resolve(actualPort)
      })
    })
  }

  async stop(): Promise<void> {
    this.stopHeartbeat()
    this.pairing.cancelSession()
    this.running = false
    await this.discovery?.stop()
    if (this.audioSessions.isRecording) {
      const aborted = this.audioSessions.abort()
      if (aborted) this.opts.callbacks.onAudioAbortDisconnect(aborted.sessionId, aborted.purpose)
    }
    if (this.activeWs) {
      try {
        this.activeWs.close(1001, 'SERVER_STOPPING')
      } catch {}
      this.activeWs = null
      this.activeDevice = null
    }
    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve()
      this.wss.close(() => resolve())
      this.wss = null
    })
    await new Promise<void>((resolve) => {
      if (!this.httpsServer) return resolve()
      this.httpsServer.close(() => resolve())
      this.httpsServer = null
    })
    this.activeSource = 'idle'
    this.phoneAudioLevel = 0
    this.emitStatus()
  }

  async createPairingSession(): Promise<ActivePairingSession> {
    if (!this.running) {
      throw new Error('局域网接收器当前已停止，请先开启接收器并选择监听网卡后再生成配对码')
    }
    return this.pairing.createSession({
      serverId: this.cert.serverId,
      ips: [this.bindAddress],
      port: this.port,
      certFingerprint: this.cert.fingerprint,
      certShortCode: this.cert.shortCode,
      pcName: hostname()
    })
  }

  cancelPairingSession(): void {
    this.pairing.cancelSession()
  }

  revokeDevice(deviceId: string): boolean {
    const removed = this.pairing.revoke(deviceId)
    if (this.activeDevice?.id === deviceId && this.activeWs) {
      const ws = this.activeWs
      this.cleanupSocket(ws, true)
      try {
        ws.close(4003, 'DEVICE_REVOKED')
      } catch {}
    }
    if (removed) this.emitStatus()
    return removed
  }

  /**
   * 主动向已连接手机发送电脑端状态更新（如切换麦克风、更改静音开关或 ASR 引擎时）。
   */
  pushHelloState(): void {
    if (!this.activeWs || this.activeWs.readyState !== WebSocket.OPEN) return
    const state = this.opts.callbacks.getHelloState()
    this.sendJson(this.activeWs, {
      type: 'hello',
      serverId: this.cert.serverId,
      pcName: hostname(),
      protocolVersion: PROTOCOL_VERSION,
      transferSupported: true,
      clipboardSyncEnabled: this.transfers.isClipboardSyncEnabled,
      ...state
    })
  }

  /**
   * 将实时字幕同步回传给手机端展示。
   */
  sendPartialCaption(sessionId: string, settled: string, tail: string): void {
    if (!this.activeWs || this.activeWs.readyState !== WebSocket.OPEN) return
    this.sendJson(this.activeWs, {
      type: 'caption.partial',
      sessionId,
      settled,
      tail
    })
  }

  /**
   * 电脑端快捷键 / 鼠标侧键遥控手机开始、停止或取消录音（携带独立 triggerId 实现 10 态同步与旧会话隔离）。
   */
  sendRemoteTrigger(action: 'start' | 'stop' | 'cancel', triggerId?: string, reason?: string): boolean {
    if (!this.activeWs || this.activeWs.readyState !== WebSocket.OPEN) return false
    this.sendJson(this.activeWs, {
      type: 'remote.trigger',
      action,
      triggerId: triggerId ?? '',
      reason: reason ?? ''
    })
    return true
  }

  getStatus(): LanStatus {
    const interfaces = listLanNetworkInterfaces()
    const matched = interfaces.find((x) => x.ip === this.bindAddress)
    const devices = this.pairing.listPublic(this.activeDevice?.id ?? null, this.activeMode)
    const connectedDevice = devices.find((d) => d.connected) ?? null
    const virtualMic: VirtualMicState = this.opts.callbacks.getVirtualMicState?.() ?? {
      sinkDeviceId: '',
      sinkLabel: '',
      pairedInputLabel: '',
      virtualCableDetected: false,
      streaming: false,
      muted: false,
      bufferMs: 0,
      underruns: 0,
      overruns: 0
    }
    return {
      serverId: this.cert.serverId,
      enabled: this.running,
      running: this.running,
      port: this.port,
      bindAddress: this.bindAddress,
      bindInterfaceName: matched?.name ?? this.bindAddress,
      interfaces,
      ips: this.running ? [this.bindAddress] : [],
      certFingerprint: this.cert.fingerprint,
      certShortCode: this.cert.shortCode,
      connectedDevice,
      devices,
      activeSource: this.activeSource,
      phoneAudioLevel: this.phoneAudioLevel,
      virtualMic,
      lastActivity: this.lastActivity,
      firewallCommand: `netsh advfirewall firewall add rule name="Saydra Link LAN" dir=in action=allow protocol=TCP localport=${this.port} profile=private`,
      error: this.lastError
    }
  }

  // ---------- HTTP 路由（配对、证书核对与已配对设备流式文件互传） ----------

  private authenticateHttpRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): StoredPairedDevice | null {
    const auth = String(req.headers.authorization ?? '')
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    const deviceId = String(req.headers['x-device-id'] ?? '').trim()
    const authRes = this.pairing.authenticateDetailed(deviceId, token)
    if (!authRes.ok) {
      const status = authRes.reason === 'revoked' ? 403 : 401
      res.setHeader('X-Saydra-Auth-Reason', authRes.reason)
      res.setHeader('X-Saydra-Server-Id', this.cert.serverId)
      writeJson(res, status, { error: authRes.reason === 'revoked' ? '设备授权已被撤销' : '未授权的设备' })
      return null
    }
    return authRes.device
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url?.split('?')[0] ?? '/'
    if (req.method === 'GET' && url === '/api/v1/cert-info') {
      return writeJson(res, 200, {
        serverId: this.cert.serverId,
        pcName: hostname(),
        certFingerprint: this.cert.fingerprint,
        certShortCode: this.cert.shortCode,
        protocolVersion: PROTOCOL_VERSION
      })
    }

    if (req.method === 'POST' && url === '/api/v1/pair') {
      try {
        const body = await readJsonBody(req)
        const result = this.pairing.verifyAndConsume(String(body.code ?? ''), {
          deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
          androidVersion: typeof body.androidVersion === 'string' ? body.androidVersion : undefined,
          appVersion: typeof body.appVersion === 'string' ? body.appVersion : undefined
        })
        if (!result.ok) return writeJson(res, result.status, { error: result.error })
        this.emitStatus()
        return writeJson(res, 200, {
          serverId: this.cert.serverId,
          deviceId: result.device.id,
          deviceToken: result.deviceToken,
          pcName: hostname(),
          protocolVersion: PROTOCOL_VERSION,
          certFingerprint: this.cert.fingerprint,
          audioFormat: {
            encoding: 'pcm_s16le',
            sampleRate: TARGET_SAMPLE_RATE,
            channels: TARGET_CHANNELS,
            frameMs: TARGET_FRAME_MS
          }
        })
      } catch (err) {
        return writeJson(res, 400, { error: err instanceof Error ? err.message : '请求解析失败' })
      }
    }

    // 查询大文件上传断点状态（用于 Phone → PC 断点续传校验原文件身份）
    if (req.method === 'GET' && url.startsWith('/api/v1/transfer/upload-status/')) {
      const device = this.authenticateHttpRequest(req, res)
      if (!device) return
      const id = decodeURIComponent(url.slice('/api/v1/transfer/upload-status/'.length)).trim()
      if (!id || id.includes('/') || id.includes('\\')) {
        return writeJson(res, 400, { error: '无效的传输标识' })
      }
      return writeJson(res, 200, this.transfers.getUploadResumeStatus(id))
    }

    // 手机 → 电脑流式文件/图片上传（仅允许已配对设备，原子防同名覆盖，支持断点续传与 SHA-256 完整性校验）
    if (req.method === 'POST' && url === '/api/v1/transfer/upload') {
      const device = this.authenticateHttpRequest(req, res)
      if (!device) return
      const transferId = String(req.headers['x-transfer-id'] ?? '').trim()
      const rawNameHeader = String(req.headers['x-file-name'] ?? '').trim()
      let rawFileName = 'file.bin'
      if (rawNameHeader) {
        try {
          rawFileName = decodeURIComponent(rawNameHeader)
        } catch {
          rawFileName = rawNameHeader
        }
      }
      const mimeType = String(req.headers['x-mime-type'] ?? req.headers['content-type'] ?? '').trim()
      const expectedSize = Number(req.headers['x-file-size'] ?? req.headers['content-length'] ?? 0) || 0
      const expectedSha256 = String(req.headers['x-file-sha256'] ?? '').trim().toLowerCase() || undefined
      const uploadOffset = Number(req.headers['x-upload-offset'] ?? 0) || 0
      const fileFingerprint = String(req.headers['x-file-fingerprint'] ?? '').trim() || undefined
      const kindHeader = String(req.headers['x-transfer-kind'] ?? '').trim()
      const kindHint: TransferKind | undefined =
        kindHeader === 'image' ? 'image' : kindHeader === 'file' ? 'file' : undefined
      const sourceHeader = String(req.headers['x-transfer-source'] ?? '').trim()
      const source: TransferSource =
        sourceHeader === 'share' ? 'share' : sourceHeader === 'clipboard' ? 'clipboard' : 'manual'

      try {
        const { item, duplicate, sha256 } = await this.transfers.receiveUploadStream({
          id: transferId,
          rawFileName,
          mimeType,
          expectedSize,
          expectedSha256,
          uploadOffset,
          fileFingerprint,
          kindHint,
          source,
          deviceId: device.id,
          deviceName: device.name,
          stream: req
        })
        if (!duplicate) this.opts.callbacks.onTransferReceived?.(item)
        return writeJson(res, 200, {
          ok: true,
          duplicate,
          id: item.id,
          fileName: item.fileName,
          size: item.size,
          sha256,
          mimeType: item.mimeType,
          kind: item.kind
        })
      } catch (err: any) {
        const status = typeof err?.statusCode === 'number' ? err.statusCode : 400
        return writeJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : '文件接收失败'
        })
      }
    }

    // 电脑 → 手机流式文件/截图下载（仅允许已配对设备，支持 Range 断点续传与 X-File-Sha256 校验）
    if (req.method === 'GET' && url.startsWith('/api/v1/transfer/download/')) {
      const device = this.authenticateHttpRequest(req, res)
      if (!device) return
      const id = decodeURIComponent(url.slice('/api/v1/transfer/download/'.length)).trim()
      if (!id || id.includes('/') || id.includes('\\')) {
        return writeJson(res, 400, { error: '无效的文件标识' })
      }
      const found = await this.transfers.resolveDownloadableItem(id)
      if (!found) {
        return writeJson(res, 404, { error: '文件不存在或已失效' })
      }

      // 校验可选原文件指纹头：如果客户端带了 X-Expected-Fingerprint 且与当前文件不符，返回 409 拒绝脏断点续传
      const expectedFp = String(req.headers['x-expected-fingerprint'] ?? '').trim()
      if (expectedFp && expectedFp !== found.fingerprint) {
        return writeJson(res, 409, {
          error: '文件已变动，断点与原文件身份不匹配',
          fingerprint: found.fingerprint
        })
      }

      const rangeHeader = String(req.headers.range ?? '').trim()
      let start = 0
      let end = Math.max(0, found.size - 1)
      let isPartial = false
      if (rangeHeader && found.size > 0) {
        const m = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader)
        if (!m) {
          res.writeHead(416, { 'Content-Range': `bytes */${found.size}` })
          res.end()
          return
        }
        start = Number(m[1])
        end = m[2] ? Math.min(Number(m[2]), found.size - 1) : found.size - 1
        if (start >= found.size || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${found.size}` })
          res.end()
          return
        }
        isPartial = true
      }

      const chunkLength = found.size === 0 ? 0 : end - start + 1
      this.transfers.markPcDownloadStarted(id)
      const headers: Record<string, string | number> = {
        'Content-Type': found.mimeType,
        'Content-Length': chunkLength,
        'Accept-Ranges': 'bytes',
        'X-File-Name': encodeURIComponent(found.fileName),
        'X-File-Size': found.size,
        'X-File-Sha256': found.sha256,
        'X-File-Fingerprint': found.fingerprint,
        'X-Transfer-Id': id,
        'Cache-Control': 'no-store'
      }
      if (isPartial) {
        headers['Content-Range'] = `bytes ${start}-${end}/${found.size}`
      }
      res.writeHead(isPartial ? 206 : 200, headers)

      if (found.size === 0) {
        this.transfers.markPcDownloadEnded(id, true, 0)
        res.end()
        return
      }

      let sent = start
      let lastEmit = 0
      let finalized = false
      const rs = createReadStream(found.filePath, { start, end })
      const finish = (ok: boolean, err?: string) => {
        if (finalized) return
        finalized = true
        this.transfers.markPcDownloadEnded(id, ok, sent, err)
      }
      rs.on('data', (chunk: Buffer | string) => {
        sent += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
        const now = Date.now()
        if (now - lastEmit >= 180) {
          lastEmit = now
          this.transfers.updateProgress(id, { transferredBytes: sent, status: 'transferring' }, false)
        }
      })
      rs.on('error', (err) => {
        finish(false, err.message)
        try {
          res.destroy(err)
        } catch {}
      })
      res.on('finish', () => finish(true))
      res.on('close', () => {
        if (!res.writableEnded) {
          rs.destroy()
          finish(false, '手机端下载中断')
        }
      })
      rs.pipe(res)
      return
    }

    writeJson(res, 404, { error: 'Not Found' })
  }

  // ---------- WSS 升级鉴权与会话管理 ----------

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, wss: WebSocketServer): void {
    const url = req.url?.split('?')[0] ?? '/'
    if (url !== '/ws/v1') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
      return
    }

    const auth = String(req.headers.authorization ?? '')
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    const deviceId = String(req.headers['x-device-id'] ?? '').trim()
    const authRes = this.pairing.authenticateDetailed(deviceId, token)
    if (!authRes.ok) {
      // 明确区分「电脑主动撤销（403 + X-Saydra-Auth-Reason: revoked）」与「普通 401（如未知设备/凭据失配）」
      const statusLine = authRes.reason === 'revoked' ? '403 Forbidden' : '401 Unauthorized'
      socket.write(
        `HTTP/1.1 ${statusLine}\r\n` +
          `X-Saydra-Auth-Reason: ${authRes.reason}\r\n` +
          `X-Saydra-Server-Id: ${this.cert.serverId}\r\n` +
          `Connection: close\r\n\r\n`
      )
      socket.destroy()
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      this.attachClient(ws, authRes.device)
    })
  }

  private attachClient(ws: WebSocket, device: StoredPairedDevice): void {
    // 同一时间仅保持一个活跃手机连接；新连接替换旧连接（避免同一台手机重连产生双连接）
    if (this.activeWs && this.activeWs !== ws) {
      const prev = this.activeWs
      this.cleanupSocket(prev, true)
      try {
        prev.close(4001, 'REPLACED_BY_NEW_CONNECTION')
      } catch {}
    }

    this.activeWs = ws
    this.activeDevice = device
    this.activeMode = 'mic'
    this.activeSource = 'idle'
    this.lastPongAt = Date.now()
    this.startHeartbeat()

    ws.on('pong', () => {
      this.lastPongAt = Date.now()
    })
    ws.on('message', (data, isBinary) => {
      this.lastPongAt = Date.now()
      if (isBinary) this.handleBinaryFrame(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
      else void this.handleControlMessage(ws, device, String(data))
    })
    ws.on('close', () => this.cleanupSocket(ws, false))
    ws.on('error', () => this.cleanupSocket(ws, false))

    this.pushHelloState()
    this.opts.callbacks.onPhoneConnectedChanged?.(true)
    this.emitStatus()
  }

  private cleanupSocket(ws: WebSocket, replaced: boolean): void {
    if (this.activeWs !== ws) return
    this.stopHeartbeat()
    this.activeWs = null
    this.activeDevice = null
    this.phoneAudioLevel = 0
    this.opts.callbacks.onAudioLevel?.(0)

    if (this.audioSessions.isRecording) {
      const aborted = this.audioSessions.abort()
      if (aborted) {
        this.audioResults.set(aborted.sessionId, {
          type: 'audio.result',
          sessionId: aborted.sessionId,
          purpose: aborted.purpose,
          status: 'aborted',
          reason: replaced ? 'connection_replaced' : 'disconnected'
        })
        this.lastActivity = {
          kind: aborted.purpose === 'system_mic' ? 'phone-system-mic' : 'phone-audio',
          at: Date.now(),
          preview:
            aborted.purpose === 'system_mic'
              ? '连接中断，通用麦克风已静音释放'
              : '连接中断，已中止录音（未粘贴）',
          status: 'aborted'
        }
        this.opts.callbacks.onAudioAbortDisconnect(aborted.sessionId, aborted.purpose)
      }
    }
    this.activeSource = 'idle'
    this.opts.callbacks.onPhoneConnectedChanged?.(false)
    this.emitStatus()
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      const ws = this.activeWs
      if (!ws) return
      if (Date.now() - this.lastPongAt > HEARTBEAT_TIMEOUT_MS) {
        ws.terminate()
        return
      }
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping()
        } catch {}
      }
    }, HEARTBEAT_INTERVAL_MS)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  // ---------- 二进制音频帧处理 ----------

  private handleBinaryFrame(raw: Buffer): void {
    const frame = decodeAudioFrame(raw)
    if (!frame) return
    const pushed = this.audioSessions.pushFrame(frame)
    if (!pushed) return

    this.opts.callbacks.onAudioPcm(frame.sessionId, pushed.purpose, pushed.samples, pushed.rms)
    const now = Date.now()
    if (now - this.lastLevelEmitAt >= 60) {
      this.lastLevelEmitAt = now
      const level = Math.min(1, pushed.rms * 6)
      this.phoneAudioLevel = level
      this.opts.callbacks.onAudioLevel?.(level)
    }
  }

  // ---------- 控制与文本消息处理 ----------

  private async handleControlMessage(ws: WebSocket, device: StoredPairedDevice, text: string): Promise<void> {
    let msg: ClientControlMsg
    try {
      msg = JSON.parse(text) as ClientControlMsg
    } catch {
      return
    }

    switch (msg.type) {
      case 'ping':
        this.sendJson(ws, { type: 'pong', ts: msg.ts ?? Date.now() })
        return

      case 'mode.state':
        if (msg.mode === 'mic' || msg.mode === 'system_mic' || msg.mode === 'text' || msg.mode === 'transfer') {
          // 切走模式时若仍有活跃音频会话，服务端也兜底立即清空残余缓冲（注：切到互传页不影响电脑通用麦克风后台收音）
          if (this.audioSessions.isRecording) {
            const curPurpose = this.audioSessions.currentPurpose
            const mismatch =
              (curPurpose === 'dictate' && msg.mode !== 'mic') ||
              (curPurpose === 'system_mic' && msg.mode !== 'system_mic' && msg.mode !== 'transfer')
            if (mismatch) {
              const aborted = this.audioSessions.abort()
              if (aborted) {
                this.opts.callbacks.onAudioCancel(aborted.sessionId, aborted.purpose, 'mode_switch')
                this.activeSource = 'idle'
              }
            }
          }
          this.activeMode = msg.mode
          this.emitStatus()
        }
        return

      case 'transfer.text':
        this.onTransferText(ws, device, msg)
        return

      case 'transfer.progress':
        this.onTransferProgress(msg)
        return

      case 'dict.sync':
        if (Array.isArray(msg.rules)) {
          this.opts.callbacks.onDictSyncReceived?.(msg.rules)
        }
        return

      case 'remote.ack':
        this.opts.callbacks.onRemoteAck?.(msg)
        return

      case 'audio.start':
        await this.onAudioStart(ws, device, msg)
        return

      case 'audio.end':
        await this.onAudioEnd(ws, device, msg)
        return

      case 'audio.cancel':
        this.onAudioCancel(ws, msg)
        return

      case 'text.send':
        await this.onTextSend(ws, device, msg)
        return
    }
  }

  private async onAudioStart(ws: WebSocket, device: StoredPairedDevice, msg: AudioStartMsg): Promise<void> {
    if (!msg.sessionId) {
      return this.sendJson(ws, { type: 'audio.rejected', sessionId: '', reason: '缺少 sessionId' })
    }
    if (this.audioResults.has(msg.sessionId) || this.audioProcessing.has(msg.sessionId)) {
      return this.sendJson(ws, { type: 'audio.rejected', sessionId: msg.sessionId, reason: '重复的录音会话 ID' })
    }
    const localStart = this.audioSessions.start(msg)
    if (!localStart.ok) {
      return this.sendJson(ws, { type: 'audio.rejected', sessionId: msg.sessionId, reason: localStart.error })
    }
    const hostStart = await this.opts.callbacks.onAudioStart(msg, localStart.purpose, device)
    if (!hostStart.ok) {
      this.audioSessions.abort(msg.sessionId)
      return this.sendJson(ws, { type: 'audio.rejected', sessionId: msg.sessionId, reason: hostStart.error })
    }
    this.activeSource = localStart.purpose === 'system_mic' ? 'phone-system-mic' : 'phone-audio'
    this.emitStatus()
    this.sendJson(ws, {
      type: 'audio.ack',
      sessionId: msg.sessionId,
      purpose: localStart.purpose,
      status: 'recording'
    })
  }

  private async onAudioEnd(ws: WebSocket, device: StoredPairedDevice, msg: AudioEndMsg): Promise<void> {
    const sid = msg.sessionId
    if (!sid) return

    // 幂等校验 1：已落定终态的 sessionId 绝不重复识别或重复粘贴，直接重发回执
    const cached = this.audioResults.get(sid)
    if (cached) {
      this.sendJson(ws, cached)
      return
    }
    // 幂等校验 2：正在识别中的重复 audio.end 直接等待同一 Promise
    const inFlight = this.audioProcessing.get(sid)
    if (inFlight) {
      const res = await inFlight
      if (ws.readyState === WebSocket.OPEN) this.sendJson(ws, res)
      return
    }

    const finished = this.audioSessions.finish(sid, msg.refine)
    this.phoneAudioLevel = 0
    this.opts.callbacks.onAudioLevel?.(0)
    if (!finished) {
      const fallback: AudioResultPayload = {
        type: 'audio.result',
        sessionId: sid,
        status: 'cancelled',
        reason: 'unknown_or_inactive_session'
      }
      this.audioResults.set(sid, fallback)
      this.sendJson(ws, fallback)
      return
    }

    const promise = this.opts.callbacks
      .onAudioEnd(finished, device)
      .catch(
        (err): AudioResultPayload => ({
          type: 'audio.result',
          sessionId: sid,
          status: 'error',
          reason: err instanceof Error ? err.message : String(err)
        })
      )
      .then((res) => {
        this.audioResults.set(sid, res)
        this.audioProcessing.delete(sid)
        this.activeSource = 'idle'
        this.lastActivity = {
          kind: finished.purpose === 'system_mic' ? 'phone-system-mic' : 'phone-audio',
          at: Date.now(),
          preview:
            finished.purpose === 'system_mic'
              ? `通用麦克风已停止（${Math.round(finished.recordMs / 1000)}s，已恢复静音）`
              : (res.text ?? res.reason ?? res.status).slice(0, 60),
          status: res.status
        }
        this.emitStatus()
        return res
      })

    this.audioProcessing.set(sid, promise)
    const result = await promise
    if (ws.readyState === WebSocket.OPEN) this.sendJson(ws, result)
  }

  private onAudioCancel(ws: WebSocket, msg: AudioCancelMsg): void {
    const sid = msg.sessionId
    const aborted = this.audioSessions.abort(sid)
    this.phoneAudioLevel = 0
    this.opts.callbacks.onAudioLevel?.(0)
    this.activeSource = 'idle'
    if (sid) {
      const purpose = aborted?.purpose ?? 'dictate'
      const res: AudioResultPayload = {
        type: 'audio.result',
        sessionId: sid,
        purpose,
        status: 'cancelled',
        reason: msg.reason ?? 'user_cancel'
      }
      this.audioResults.set(sid, res)
      if (aborted) {
        this.lastActivity = {
          kind: purpose === 'system_mic' ? 'phone-system-mic' : 'phone-audio',
          at: Date.now(),
          preview: purpose === 'system_mic' ? '已停止通用麦克风并清空缓冲' : '已取消手机录音（未粘贴）',
          status: 'cancelled'
        }
        this.opts.callbacks.onAudioCancel(sid, purpose, msg.reason ?? 'user_cancel')
      }
      this.sendJson(ws, res)
    }
    this.emitStatus()
  }

  private async onTextSend(ws: WebSocket, device: StoredPairedDevice, msg: TextSendMsg): Promise<void> {
    const msgId = String(msg.msgId ?? '').trim()
    if (!msgId) {
      return this.sendJson(ws, { type: 'text.ack', msgId: '', status: 'rejected', reason: '缺少 msgId' })
    }
    // 幂等校验 1：已处理过的 msgId 直接回放原 ack，绝不重复粘贴
    const cached = this.textResults.get(msgId)
    if (cached) {
      this.sendJson(ws, cached)
      return
    }
    // 幂等校验 2：处理中的同一 msgId 复用同一 Promise
    const inFlight = this.textProcessing.get(msgId)
    if (inFlight) {
      const ack = await inFlight
      if (ws.readyState === WebSocket.OPEN) this.sendJson(ws, ack)
      return
    }

    if (typeof msg.text !== 'string' || !msg.text.length) {
      const ack: TextAckPayload = { type: 'text.ack', msgId, status: 'rejected', reason: '文本为空' }
      this.textResults.set(msgId, ack)
      this.sendJson(ws, ack)
      return
    }

    this.activeSource = 'phone-text'
    this.emitStatus()

    const promise = this.opts.callbacks
      .onTextSend(msg, device)
      .catch(
        (err): TextAckPayload => ({
          type: 'text.ack',
          msgId,
          status: 'error',
          reason: err instanceof Error ? err.message : String(err)
        })
      )
      .then((ack) => {
        if (ack.status === 'pasted' || ack.status === 'manual_copy') {
          this.textResults.set(msgId, ack)
        }
        this.textProcessing.delete(msgId)
        this.activeSource = 'idle'
        this.lastActivity = {
          kind: 'phone-text',
          at: Date.now(),
          preview: msg.text.replace(/\s+/g, ' ').slice(0, 60),
          status: ack.status === 'pasted' ? 'pasted' : ack.status === 'manual_copy' ? 'manual_copy' : 'error'
        }
        this.emitStatus()
        return ack
      })

    this.textProcessing.set(msgId, promise)
    const ack = await promise
    if (ws.readyState === WebSocket.OPEN) this.sendJson(ws, ack)
  }

  private onTransferText(ws: WebSocket, device: StoredPairedDevice, msg: TransferTextMsg): void {
    const id = String(msg.id ?? '').trim()
    const text = typeof msg.text === 'string' ? msg.text : ''
    if (!id || !text) {
      this.sendJson(ws, { type: 'transfer.ack', id, status: 'error', error: '文本为空或缺少标识' })
      return
    }
    const { item, duplicate } = this.transfers.recordPhoneTextItem({
      id,
      text,
      source: msg.source ?? 'clipboard',
      deviceId: device.id,
      deviceName: device.name,
      createdAt: msg.createdAt
    })
    if (!duplicate) this.opts.callbacks.onTransferReceived?.(item)
    this.sendJson(ws, { type: 'transfer.ack', id: item.id, status: 'done', duplicate })
  }

  private onTransferProgress(msg: TransferProgressMsg): void {
    const id = String(msg.id ?? '').trim()
    if (!id) return
    this.transfers.updateProgress(
      id,
      {
        status: msg.status,
        transferredBytes: msg.transferredBytes,
        size: msg.totalBytes,
        error: msg.error
      },
      msg.status === 'done' || msg.status === 'error'
    )
  }

  private sendJson(ws: WebSocket, payload: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify(payload))
    } catch {}
  }

  private emitStatus(): void {
    this.opts.callbacks.onStatusChanged?.(this.getStatus())
  }
}
