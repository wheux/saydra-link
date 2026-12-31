// 局域网与 USB 有线安全互联服务端：HTTPS (TLS 1.3 配对/互传/拍题 OCR 接口) + WSS (多设备并发长连接池)
// 无 Electron 强依赖（通过构造参数注入 dataDir / codec / callbacks），便于全链路自动化测试。
import { createReadStream } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server as HttpsServer } from 'node:https'
import { hostname, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import type { SecureVersion } from 'node:tls'
import { WebSocket, WebSocketServer } from 'ws'
import {
  DEFAULT_LAN_DISCOVERY_PORT,
  DEFAULT_LAN_PORT,
  type ActivePairingSession,
  type AudioPurpose,
  type ConnectionTransport,
  type LanActivitySource,
  type LanLastActivity,
  type LanNetworkInterface,
  type LanStatus,
  type OcrStemRequest,
  type OcrStemResult,
  type PhoneMode,
  type TransferItem,
  type TransferKind,
  type TransferSource,
  type TransferState,
  type UsbBridgeStatus,
  type VirtualMicState
} from '../../shared/lan-types'
import { loadOrCreateServerCert, type SecretCodec, type ServerCertBundle } from './certs'
import { LanDiscoveryResponder } from './discovery'
import { PairingManager, type StoredPairedDevice } from './pairing'
import { PhoneAudioSessionManager, type FinishedPhoneAudio } from './phone-source'
import {
  decodeAudioFrame,
  IdempotencyCache,
  PROTOCOL_VERSION,
  SUPPORTED_SAMPLE_RATES,
  TARGET_CHANNELS,
  TARGET_FRAME_MS,
  TARGET_SAMPLE_RATE,
  type AudioCancelMsg,
  type AudioEndMsg,
  type AudioResultPayload,
  type AudioStartMsg,
  type ClientControlMsg,
  type OcrRecognizeMsg,
  type TextAckPayload,
  type TextSendMsg,
  type TransferProgressMsg,
  type TransferTextMsg
} from './protocol'
import { TransferStore } from './transfer-store'
import { UsbAdbBridgeManager } from './usb-adb'

const HEARTBEAT_INTERVAL_MS = 10_000
const HEARTBEAT_TIMEOUT_MS = 25_000
const MAX_HTTP_BODY_BYTES = 16 * 1024
const MAX_OCR_HTTP_BODY_BYTES = 12 * 1024 * 1024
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
    ocrReady?: boolean
  }
  getVirtualMicState?: () => VirtualMicState
  onStudyQuery?: (source:string,peek:string,check:boolean)=>Promise<Record<string,string>>
  onVoiceControl?: (action: string, session: string, token: string) => string | Promise<string>
  onAudioStart: (
    session: AudioStartMsg,
    purpose: AudioPurpose,
    device: StoredPairedDevice
  ) => Promise<{ ok: true } | { ok: false; error: string }>
  onAudioPcm: (
    sessionId: string,
    purpose: AudioPurpose,
    samples: Float32Array,
    rms: number,
    sampleRate: number
  ) => void
  onAudioEnd: (finished: FinishedPhoneAudio, device: StoredPairedDevice) => Promise<AudioResultPayload>
  onAudioCancel: (sessionId: string, purpose: AudioPurpose, reason: string) => void
  onAudioAbortDisconnect: (sessionId: string, purpose: AudioPurpose) => void
  onTextSend: (msg: TextSendMsg, device: StoredPairedDevice) => Promise<TextAckPayload>
  onOcrRecognize?: (req: OcrStemRequest, device: StoredPairedDevice) => Promise<OcrStemResult>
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
  enableLoopbackCompanion?: boolean // 默认 true：绑定局域网网卡时自动在 127.0.0.1 同端口开启伴生回环监听以支持 USB 有线直连
  tlsMinVersion?: SecureVersion // 默认 'TLSv1.3'
  host?: string // 具体的单一本地 IPv4 绑定地址（严禁 0.0.0.0 通配）；未指定时自动选取首选私有网卡
  codec?: SecretCodec
  pairingTtlMs?: number
  callbacks: LanServerCallbacks
}

interface ClientSession {
  ws: WebSocket
  device: StoredPairedDevice
  mode: PhoneMode
  transport: ConnectionTransport
  lastPongAt: number
  connectedAt: number
}

const USB_TETHER_IFACE_RE = /(RNDIS|Remote NDIS|USB Ethernet|USB LAN|Android.*Ethernet|Apple Mobile Device Ethernet)/i
const OVERLAY_VPN_IFACE_RE = /(Tailscale|ZeroTier|WireGuard)/i
const VIRTUAL_IFACE_RE =
  /(vEthernet|WSL|Hyper-V|Docker|VirtualBox|VMware|Loopback|Npcap|Bluetooth|TAP|TUN)/i

/**
 * 枚举本机可用于绑定的 IPv4 网络接口（不包含 0.0.0.0 通配）。
 * - 优先推荐 USB 有线共享网络（RNDIS）与真实 Wi-Fi / 以太网私有网段接口；
 * - 友好识别 Tailscale / ZeroTier 异地组网网卡（解决校园网 AP 隔离）；
 * - 末尾附带 127.0.0.1 供 USB ADB 有线隧道与本机回环调试。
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
      const isUsbTethering = !isLoopback && USB_TETHER_IFACE_RE.test(name)
      const isOverlayVpn = !isLoopback && !isUsbTethering && OVERLAY_VPN_IFACE_RE.test(name)
      const isVirtual = !isLoopback && !isUsbTethering && !isOverlayVpn && VIRTUAL_IFACE_RE.test(name)

      let score = 0
      if (isLoopback) score -= 100
      if (isUsbTethering) score += 40
      else if (isOverlayVpn) score += 5
      else if (isVirtual) score -= 50

      if (/(wi-?fi|wlan|无线)/i.test(name)) score += 30
      else if (/(ethernet|以太网|eth)/i.test(name) && !isVirtual) score += 20

      if (addr.address.startsWith('192.168.')) score += 15
      else if (addr.address.startsWith('10.')) score += 10
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(addr.address)) score += 5
      else if (addr.address.startsWith('100.')) score += 4 // Tailscale CGNAT 段

      scored.push({
        name: isLoopback ? `${name} (USB ADB / 本机回环)` : name,
        ip: addr.address,
        isVirtual,
        isLoopback,
        isUsbTethering,
        isOverlayVpn,
        recommended: false,
        score
      })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  const firstBest =
    scored.find((x) => !x.isLoopback && !x.isVirtual) ?? scored.find((x) => !x.isLoopback)
  if (firstBest) firstBest.recommended = true

  if (!seenIp.has('127.0.0.1')) {
    scored.push({
      name: 'Loopback (USB ADB / 本机回环)',
      ip: '127.0.0.1',
      isVirtual: false,
      isLoopback: true,
      recommended: !firstBest,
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

function readJsonBody(req: IncomingMessage, maxBytes = MAX_HTTP_BODY_BYTES): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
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
  private readonly usbBridge = new UsbAdbBridgeManager()
  private readonly discovery: LanDiscoveryResponder | null
  private readonly discoveryPort: number
  private readonly tlsMinVersion: SecureVersion
  private readonly audioSessions = new PhoneAudioSessionManager()
  private readonly audioResults = new IdempotencyCache<AudioResultPayload>(200)
  private readonly audioProcessing = new Map<string, Promise<AudioResultPayload>>()
  private readonly textResults = new IdempotencyCache<TextAckPayload>(200)
  private readonly textProcessing = new Map<string, Promise<TextAckPayload>>()

  private httpsServer: HttpsServer | null = null
  private loopbackServer: HttpsServer | null = null
  private wss: WebSocketServer | null = null
  private port = DEFAULT_LAN_PORT
  private bindAddress = ''
  private running = false
  private loopbackListening = false
  private lastError: string | undefined

  // v0.6.0 多设备并发连接池（按 deviceId 索引，彻底消除多设备 4001 无限互踢风暴）
  private readonly clients = new Map<string, ClientSession>()
  private preferredPrimaryDeviceId: string | null = null
  private activeSource: LanActivitySource = 'idle'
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
    this.discoveryPort = opts.discoveryPort ?? DEFAULT_LAN_DISCOVERY_PORT
    this.tlsMinVersion = opts.tlsMinVersion ?? 'TLSv1.3'
    this.bindAddress = this.resolveBindAddress(opts.host)
    this.discovery =
      opts.enableDiscovery === false
        ? null
        : new LanDiscoveryResponder({
            port: this.discoveryPort,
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

  get isLoopbackListening(): boolean {
    return this.running && (this.bindAddress === '127.0.0.1' || this.loopbackListening)
  }

  get certFingerprint(): string {
    return this.cert.fingerprint
  }

  get certShortCode(): string {
    return this.cert.shortCode
  }

  private openClientSessions(): ClientSession[] {
    return [...this.clients.values()].filter((c) => c.ws.readyState === WebSocket.OPEN)
  }

  /**
   * 解析当前主音频控制设备：
   * 1. 当前正在录音的设备优先；
   * 2. 用户显式指定且当前在线的 preferredPrimaryDeviceId；
   * 3. 当前处于 mic / system_mic 模式的在线设备；
   * 4. 第一台在线设备。
   */
  private resolvePrimarySession(): ClientSession | null {
    const open = this.openClientSessions()
    if (!open.length) return null
    const recDevId = this.audioSessions.currentDeviceId
    if (recDevId) {
      const rec = open.find((c) => c.device.id === recDevId)
      if (rec) return rec
    }
    if (this.preferredPrimaryDeviceId) {
      const pref = open.find((c) => c.device.id === this.preferredPrimaryDeviceId)
      if (pref) return pref
    }
    return (
      open.find((c) => c.mode === 'mic' || c.mode === 'system_mic') ??
      open[0] ??
      null
    )
  }

  get primaryDeviceId(): string | null {
    return this.resolvePrimarySession()?.device.id ?? null
  }

  setPrimaryDevice(deviceId: string): LanStatus {
    const trimmed = String(deviceId ?? '').trim()
    const next = this.clients.get(trimmed)
    if (next?.ws.readyState === WebSocket.OPEN && this.pairing.hasDevice(trimmed)) {
      const previous = this.audioSessions.currentDeviceId
      if (previous && previous !== trimmed) {
        if (this.audioSessions.currentPurpose !== 'system_mic') return this.getStatus()
        const old = this.audioSessions.abort()
        if (old) {
          const result: AudioResultPayload = {
            type: 'audio.result', sessionId: old.sessionId, purpose: 'system_mic',
            status: 'stopped', reason: 'primary_changed'
          }
          this.audioResults.set(old.sessionId, result)
          const sender = this.clients.get(previous)
          if (sender) this.sendJson(sender.ws, result)
          this.phoneAudioLevel = 0
          this.activeSource = 'idle'
          this.opts.callbacks.onAudioLevel?.(0)
          this.opts.callbacks.onAudioCancel(old.sessionId, old.purpose, 'primary_changed')
        }
      }
      this.preferredPrimaryDeviceId = trimmed
      this.emitStatus()
    }
    return this.getStatus()
  }

  get isPhoneConnected(): boolean {
    return this.openClientSessions().length > 0
  }

  get connectedDeviceCount(): number {
    return this.openClientSessions().length
  }

  get isPhoneRecording(): boolean {
    return this.audioSessions.isRecording
  }

  get activeAudioSampleRate(): number {
    return this.audioSessions.currentSampleRate
  }

  get activeAudioEncoding() {
    return this.audioSessions.currentEncoding
  }

  get activeAudioDsp() {
    return this.audioSessions.currentDsp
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

  // ---------- USB 有线直连（ADB Reverse 隧道管理） ----------

  async refreshUsbBridge(): Promise<UsbBridgeStatus> {
    const st = await this.usbBridge.refresh(this.isLoopbackListening, this.port)
    this.emitStatus()
    return st
  }

  async enableUsbAdbReverse(serial?: string): Promise<UsbBridgeStatus> {
    const st = await this.usbBridge.enableReverse(this.isLoopbackListening, this.port, serial)
    this.emitStatus()
    return st
  }

  async disableUsbAdbReverse(): Promise<UsbBridgeStatus> {
    const st = await this.usbBridge.disableReverse(this.isLoopbackListening, this.port)
    this.emitStatus()
    return st
  }

  private targetSessionsForTransfer(targetDeviceId?: string): ClientSession[] {
    const open = this.openClientSessions()
    if (targetDeviceId) {
      return open.filter((c) => c.device.id === targetDeviceId)
    }
    return open
  }

  /**
   * 电脑 → 手机发送文字（广播至全部在线已配对设备，或发往指定设备）。
   */
  sendTransferTextToPhone(
    text: string,
    source: TransferSource = 'clipboard',
    targetDeviceId?: string
  ): TransferItem {
    const targets = this.targetSessionsForTransfer(targetDeviceId)
    if (!targets.length) {
      throw new Error('当前没有已连接的已配对手机/平板，请先保持设备在线')
    }
    const primary = targets[0]
    const label = targets.length > 1 ? `${primary.device.name} 等 ${targets.length} 台设备` : primary.device.name
    const item = this.transfers.createPcTextItem({
      text,
      source,
      deviceId: primary.device.id,
      deviceName: label
    })
    for (const s of targets) {
      this.pushTransferOfferToWs(s.ws, item)
    }
    return item
  }

  /**
   * 电脑 → 手机发送剪贴板截图（支持多台在线设备同步接收）。
   */
  sendTransferClipboardImageToPhone(
    pngBuffer: Buffer,
    previewDataUrl?: string,
    targetDeviceId?: string
  ): TransferItem {
    const targets = this.targetSessionsForTransfer(targetDeviceId)
    if (!targets.length) {
      throw new Error('当前没有已连接的已配对手机/平板，请先保持设备在线')
    }
    // PR #1 · 每台设备使用独立任务 ID，保留原单条 IPC 返回值。
    const items = targets.map(({ device, ws }) => {
      const item = this.transfers.createPcClipboardImageItem({
        pngBuffer, previewDataUrl,
        deviceId: device.id,
        deviceName: device.name
      })
      this.pushTransferOfferToWs(ws, item)
      return item
    })
    return items[0]
  }

  /**
   * 电脑 → 手机发送本地文件（支持悬浮条拖拽快传 drag_drop 与多设备并发分发）。
   */
  sendTransferFileToPhone(
    filePath: string,
    previewDataUrl?: string,
    source: TransferSource = 'manual',
    targetDeviceId?: string
  ): TransferItem {
    const targets = this.targetSessionsForTransfer(targetDeviceId)
    if (!targets.length) {
      throw new Error('当前没有已连接的已配对手机/平板，请先保持设备在线')
    }
    // PR #1 · 每台设备使用独立任务 ID，保留原单条 IPC 返回值。
    const items = targets.map(({ device, ws }) => {
      const item = this.transfers.createPcFileItem({
        filePath, previewDataUrl, source,
        deviceId: device.id,
        deviceName: device.name
      })
      this.pushTransferOfferToWs(ws, item)
      return item
    })
    return items[0]
  }

  /**
   * 重试一条电脑 → 手机的发送任务。
   */
  retryTransferItem(id: string): TransferItem {
    const previous = this.transfers.getItem(id)
    if (!previous?.deviceId) throw new Error('缺少原接收设备，请重新选择设备发送')
    const [target] = this.targetSessionsForTransfer(previous.deviceId)
    if (!target) throw new Error('原接收设备未连接，请在该设备上线后重试')
    const item = this.transfers.prepareRetryPcItem(id, target.device.id, target.device.name)
    if (!item) throw new Error('找不到对应的电脑端发送任务')
    this.pushTransferOfferToWs(target.ws, item)
    return item
  }

  /**
   * 主动向所有已连接设备推送个人学科词典，实现多设备词典同步。
   */
  pushDictRulesToPhone(rules: import('../../shared/speech-engine').SubjectDictRule[]): boolean {
    const open = this.openClientSessions()
    if (!open.length) return false
    const payload = {
      type: 'dict.sync',
      rules,
      updatedAt: Date.now()
    }
    for (const s of open) {
      this.sendJson(s.ws, payload)
    }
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
        if (host !== '127.0.0.1' && this.opts.enableLoopbackCompanion !== false) {
          this.loopbackListening = await this.tryStartLoopbackCompanion(bound)
        } else {
          this.loopbackListening = host === '127.0.0.1'
        }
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
      const transport: ConnectionTransport = host === '127.0.0.1' ? 'usb' : 'lan'
      const server = createServer(
        {
          cert: this.cert.certPem,
          key: this.cert.keyPem,
          minVersion: this.tlsMinVersion
        },
        (req, res) => void this.handleHttp(req, res)
      )

      const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 })
      server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head, wss, transport))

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

  /**
   * 伴生 USB 回环监听（127.0.0.1:<port>）：
   * 当主监听在 Wi-Fi/以太网 IP 时，同步在 127.0.0.1 监听同一端口，允许手机通过 USB 数据线（adb reverse）直连，
   * 依然严格遵守绝不绑定 0.0.0.0 通配地址的安全原则。
   */
  private tryStartLoopbackCompanion(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const wss = this.wss
      if (!wss) return resolve(false)
      const companion = createServer(
        {
          cert: this.cert.certPem,
          key: this.cert.keyPem,
          minVersion: this.tlsMinVersion
        },
        (req, res) => void this.handleHttp(req, res)
      )
      companion.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head, wss, 'usb'))
      companion.once('error', () => {
        try {
          companion.close()
        } catch {}
        resolve(false)
      })
      companion.listen(port, '127.0.0.1', () => {
        this.loopbackServer = companion
        resolve(true)
      })
    })
  }

  async stop(): Promise<void> {
    this.stopHeartbeat()
    this.pairing.cancelSession()
    this.running = false
    this.loopbackListening = false
    await this.discovery?.stop()
    if (this.audioSessions.isRecording) {
      const aborted = this.audioSessions.abort()
      if (aborted) this.opts.callbacks.onAudioAbortDisconnect(aborted.sessionId, aborted.purpose)
    }
    for (const session of this.clients.values()) {
      try {
        session.ws.close(1001, 'SERVER_STOPPING')
      } catch {}
    }
    this.clients.clear()
    await new Promise<void>((resolve) => {
      if (!this.loopbackServer) return resolve()
      this.loopbackServer.close(() => resolve())
      this.loopbackServer = null
    })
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
    const ips = [this.bindAddress]
    if (this.isLoopbackListening && !ips.includes('127.0.0.1')) {
      ips.push('127.0.0.1')
    }
    return this.pairing.createSession({
      serverId: this.cert.serverId,
      ips,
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
    const activeSession = this.clients.get(deviceId)
    if (activeSession) {
      this.cleanupSocket(deviceId, activeSession.ws, false)
      try {
        activeSession.ws.close(4003, 'DEVICE_REVOKED')
      } catch {}
    }
    if (this.preferredPrimaryDeviceId === deviceId) {
      this.preferredPrimaryDeviceId = null
    }
    if (removed) this.emitStatus()
    return removed
  }

  private buildHelloPayload() {
    const state = this.opts.callbacks.getHelloState()
    return {
      type: 'hello',
      serverId: this.cert.serverId,
      pcName: hostname(),
      protocolVersion: PROTOCOL_VERSION,
      multiDeviceSupported: true,
      usbDirectSupported: this.isLoopbackListening,
      ocrSupported: Boolean(this.opts.callbacks.onOcrRecognize),
      supportedSampleRates: [...SUPPORTED_SAMPLE_RATES],
      supportedEncodings: ['pcm_s16le', 'ima_adpcm'],
      transferSupported: true,
      clipboardSyncEnabled: this.transfers.isClipboardSyncEnabled,
      ...state
    }
  }

  /**
   * 主动向所有在线手机/平板广播电脑端状态更新。
   */
  pushHelloState(): void {
    const open = this.openClientSessions()
    if (!open.length) return
    const payload = this.buildHelloPayload()
    for (const s of open) {
      this.sendJson(s.ws, payload)
    }
  }

  /**
   * 将实时字幕同步回传给当前正在录音的手机端（或主设备）展示。
   */
  sendPartialCaption(sessionId: string, settled: string, tail: string): void {
    const recDevId = this.audioSessions.currentDeviceId
    const target = (recDevId ? this.clients.get(recDevId) : null) ?? this.resolvePrimarySession()
    if (!target || target.ws.readyState !== WebSocket.OPEN) return
    this.sendJson(target.ws, {
      type: 'caption.partial',
      sessionId,
      settled,
      tail
    })
  }

  /**
   * 电脑端快捷键 / 鼠标侧键遥控主麦克风手机开始、停止或取消录音。
   */
  sendRemoteTrigger(action: 'start' | 'stop' | 'cancel', triggerId?: string, reason?: string): boolean {
    const target = this.resolvePrimarySession()
    if (!target || target.ws.readyState !== WebSocket.OPEN) return false
    this.sendJson(target.ws, {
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
    const primary = this.resolvePrimarySession()
    const connMap = new Map<string, { mode?: PhoneMode; isPrimary?: boolean; transport?: ConnectionTransport }>()
    for (const [devId, sess] of this.clients) {
      if (sess.ws.readyState === WebSocket.OPEN) {
        connMap.set(devId, {
          mode: sess.mode,
          isPrimary: primary?.device.id === devId,
          transport: sess.transport
        })
      }
    }
    const devices = this.pairing.listPublic(connMap)
    const connectedDevices = devices.filter((d) => d.connected)
    const connectedDevice =
      connectedDevices.find((d) => d.isPrimary) ?? connectedDevices[0] ?? null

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
    const ips = this.running
      ? this.isLoopbackListening && this.bindAddress !== '127.0.0.1'
        ? [this.bindAddress, '127.0.0.1']
        : [this.bindAddress]
      : []

    const fwRules = [
      `netsh advfirewall firewall add rule name="Saydra Link LAN (TCP)" dir=in action=allow protocol=TCP localport=${this.port} profile=private`
    ]
    if (this.discovery && this.discoveryPort > 0) {
      fwRules.push(
        `netsh advfirewall firewall add rule name="Saydra Link Discovery (UDP)" dir=in action=allow protocol=UDP localport=${this.discoveryPort} profile=private`
      )
    }

    return {
      serverId: this.cert.serverId,
      enabled: this.running,
      running: this.running,
      tlsVersion: this.tlsMinVersion,
      port: this.port,
      discoveryPort: this.discovery ? this.discoveryPort : undefined,
      bindAddress: this.bindAddress,
      bindInterfaceName: matched?.name ?? this.bindAddress,
      loopbackListening: this.isLoopbackListening,
      interfaces,
      ips,
      certFingerprint: this.cert.fingerprint,
      certShortCode: this.cert.shortCode,
      primaryDeviceId: primary?.device.id ?? null,
      connectedDevice,
      connectedDevices,
      devices,
      activeSource: this.activeSource,
      phoneAudioLevel: this.phoneAudioLevel,
      virtualMic,
      usb: this.usbBridge.getSnapshot(this.isLoopbackListening, this.port),
      lastActivity: this.lastActivity,
      firewallCommand: fwRules.join(' && '),
      error: this.lastError
    }
  }

  // ---------- HTTP 路由（配对、证书核对、已配对设备流式文件互传与拍题 OCR） ----------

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
        protocolVersion: PROTOCOL_VERSION,
        tlsVersion: this.tlsMinVersion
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
          usbDirectSupported: this.isLoopbackListening,
          audioFormat: {
            encoding: 'pcm_s16le',
            supportedEncodings: ['pcm_s16le', 'ima_adpcm'],
            sampleRate: TARGET_SAMPLE_RATE,
            supportedSampleRates: [...SUPPORTED_SAMPLE_RATES],
            channels: TARGET_CHANNELS,
            frameMs: TARGET_FRAME_MS
          }
        })
      } catch (err) {
        return writeJson(res, 400, { error: err instanceof Error ? err.message : '请求解析失败' })
      }
    }

    // 手机 → 电脑拍题 / 截图 OCR + 理科公式识别直传接口
    if (req.method === 'POST' && url === '/api/v1/ocr/recognize') {
      const device = this.authenticateHttpRequest(req, res)
      if (!device) return
      if (!this.opts.callbacks.onOcrRecognize) {
        return writeJson(res, 501, { ok: false, error: '当前电脑端未启用拍题公式识别模块' })
      }
      try {
        const body = await readJsonBody(req, MAX_OCR_HTTP_BODY_BYTES)
        this.activeSource = 'phone-ocr'
        this.emitStatus()
        const result = await this.opts.callbacks.onOcrRecognize(
          {
            imageDataUrl: typeof body.imageDataUrl === 'string' ? body.imageDataUrl : undefined,
            subject: typeof body.subject === 'string' ? (body.subject as any) : undefined,
            format: typeof body.format === 'string' ? (body.format as any) : undefined,
            delivery: typeof body.delivery === 'string' ? (body.delivery as any) : 'paste',
            customPromptHint: typeof body.customPromptHint === 'string' ? body.customPromptHint : undefined,
            sourceDeviceName: device.name
          },
          device
        )
        this.activeSource = 'idle'
        this.lastActivity = {
          kind: 'phone-ocr',
          at: Date.now(),
          preview: result.ok ? result.text.replace(/\s+/g, ' ').slice(0, 60) : (result.error ?? '识别失败').slice(0, 60),
          status: !result.ok
            ? 'error'
            : result.deliveryStatus === 'pasted'
              ? 'pasted'
              : 'manual_copy'
        }
        this.emitStatus()
        return writeJson(res, result.ok ? 200 : 422, result)
      } catch (err) {
        this.activeSource = 'idle'
        this.emitStatus()
        return writeJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : '拍题识别请求解析失败'
        })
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
        sourceHeader === 'share'
          ? 'share'
          : sourceHeader === 'clipboard'
            ? 'clipboard'
            : sourceHeader === 'ocr'
              ? 'ocr'
              : 'manual'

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
      if (this.transfers.getItem(id)?.deviceId !== device.id) {
        return writeJson(res, 404, { error: '未找到该设备的文件' })
      }
      const found = await this.transfers.resolveDownloadableItem(id)
      if (!found) {
        return writeJson(res, 404, { error: '文件不存在或已失效' })
      }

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

  // ---------- WSS 升级鉴权与多设备并发会话池管理 ----------

  private handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    wss: WebSocketServer,
    transport: ConnectionTransport
  ): void {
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
      this.attachClient(ws, authRes.device, transport)
    })
  }

  private attachClient(ws: WebSocket, device: StoredPairedDevice, transport: ConnectionTransport): void {
    const wasAnyConnected = this.isPhoneConnected
    // 仅当「同一台设备 (相同 device.id)」重连时才替换该设备自己的旧连接；
    // 不同已配对设备（如手机 + Android 平板）允许同时在线协同，彻底杜绝 4001 无限互踢重连死循环！
    const existingSameDevice = this.clients.get(device.id)
    if (existingSameDevice && existingSameDevice.ws !== ws) {
      this.cleanupSocket(device.id, existingSameDevice.ws, true)
      try {
        existingSameDevice.ws.close(4002, 'REPLACED_BY_SAME_DEVICE')
      } catch {}
    }

    const session: ClientSession = {
      ws,
      device,
      mode: 'mic',
      transport,
      lastPongAt: Date.now(),
      connectedAt: Date.now()
    }
    this.clients.set(device.id, session)
    if (!this.preferredPrimaryDeviceId) {
      this.preferredPrimaryDeviceId = device.id
    }
    this.ensureHeartbeatRunning()

    ws.on('pong', () => {
      const cur = this.clients.get(device.id)
      if (cur && cur.ws === ws) cur.lastPongAt = Date.now()
    })
    ws.on('message', (data, isBinary) => {
      const cur = this.clients.get(device.id)
      if (!cur || cur.ws !== ws) return
      cur.lastPongAt = Date.now()
      if (isBinary) {
        this.handleBinaryFrame(device.id, Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
      } else {
        void this.handleControlMessage(ws, device, String(data))
      }
    })
    ws.on('close', () => this.cleanupSocket(device.id, ws, false))
    ws.on('error', () => this.cleanupSocket(device.id, ws, false))

    this.sendJson(ws, this.buildHelloPayload())
    if (!wasAnyConnected) {
      this.opts.callbacks.onPhoneConnectedChanged?.(true)
    }
    this.emitStatus()
  }

  private cleanupSocket(deviceId: string, ws: WebSocket, replaced: boolean): void {
    const cur = this.clients.get(deviceId)
    if (!cur || cur.ws !== ws) return
    this.clients.delete(deviceId)

    // 仅当断开的这台设备正好持有当前活跃录音会话时，才中止该音频流；其他在线设备断开绝不干扰正在录音的主设备！
    if (this.audioSessions.isRecording && this.audioSessions.currentDeviceId === deviceId) {
      this.phoneAudioLevel = 0
      this.opts.callbacks.onAudioLevel?.(0)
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
      this.activeSource = 'idle'
    }

    if (this.clients.size === 0) {
      this.stopHeartbeat()
      this.opts.callbacks.onPhoneConnectedChanged?.(false)
    }
    this.emitStatus()
  }

  private ensureHeartbeatRunning(): void {
    if (this.heartbeatTimer) return
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now()
      for (const sess of [...this.clients.values()]) {
        if (now - sess.lastPongAt > HEARTBEAT_TIMEOUT_MS) {
          sess.ws.terminate()
          continue
        }
        if (sess.ws.readyState === WebSocket.OPEN) {
          try {
            sess.ws.ping()
          } catch {}
        }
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

  private handleBinaryFrame(deviceId: string, raw: Buffer): void {
    if (this.audioSessions.currentDeviceId && this.audioSessions.currentDeviceId !== deviceId) return
    const frame = decodeAudioFrame(raw)
    if (!frame) return
    const pushed = this.audioSessions.pushFrame(frame)
    if (!pushed) return

    this.opts.callbacks.onAudioPcm(frame.sessionId, pushed.purpose, pushed.samples, pushed.rms, pushed.sampleRate)
    const now = Date.now()
    if (now - this.lastLevelEmitAt >= 60) {
      this.lastLevelEmitAt = now
      const level = Math.min(1, pushed.rms * 6)
      this.phoneAudioLevel = level
      this.opts.callbacks.onAudioLevel?.(level)
    }
  }

  // ---------- 控制与文本消息处理 ----------

  private readonly lastListeningQuery=new WeakMap<WebSocket,number>()
  private readonly voiceRequests = new WeakMap<WebSocket, Map<string,string>>()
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


      case 'study.query': {
        if(this.clients.get(device.id)?.ws!==ws || typeof msg.id!=='string' || !/^[a-f0-9-]{36}$/i.test(msg.id) ||
          !['study','daily','single'].includes(msg.source) || !['','original','translated'].includes(msg.peek))return
        const now=Date.now()
        if(msg.source!=='study' && now-(this.lastListeningQuery.get(ws)??0)<300)return
        this.lastListeningQuery.set(ws,now)
        const reply=this.primaryDeviceId===device.id
          ? await this.opts.callbacks.onStudyQuery?.(msg.source,msg.peek,msg.check==='1').catch(()=>({status:'无法读取播放器状态'}))
          : {status:'请先在电脑上将此 iPad 设为主设备'}
        if(this.clients.get(device.id)?.ws===ws)
          this.sendJson(ws,{...(this.primaryDeviceId===device.id?reply:{status:'请先设为主设备'}),type:'study.state',id:msg.id})
        return
      }
      case 'voice.control': {
        if (this.clients.get(device.id)?.ws !== ws || typeof msg.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(msg.id)) return
        const seen = this.voiceRequests.get(ws) ?? new Map<string,string>()
        this.voiceRequests.set(ws, seen)
        let error = seen.get(msg.id)
        if (error === undefined) {
          const study = (typeof msg.action==='string' && /^(?:loop\.[01235]|gap\.[01235]|rate\.(?:75|100|125|150)|reason\.[0-8]|filter\.[0-9]|flow|markA|markB|unmark|due|known|again)$/.test(msg.action)) || ['play','previous','next','repeat','slower','faster','reveal','back','forward','star','review','echo','done','mine','compare','daily.play','daily.previous','daily.next','daily.back','daily.forward','daily.slower','daily.faster','daily.reveal','daily.translation'].includes(msg.action) ||
            (typeof msg.action==='string' && /^(?:daily\.(?:single\.)?)?(?:none|original|translated|both)$/.test(msg.action))
          const allowed = study ? this.primaryDeviceId === device.id :
            ['begin','finish','cancel'].includes(msg.action) && this.audioSessions.currentPurpose === 'system_mic' &&
            this.audioSessions.currentDeviceId === device.id && this.audioSessions.currentSessionId === msg.session &&
            typeof msg.token === 'string' && /^[a-f0-9-]{36}$/i.test(msg.token)
          seen.set(msg.id, '指令处理中，请勿重复发送')
          error = allowed ? (await this.opts.callbacks.onVoiceControl?.(msg.action,msg.session,msg.token) ?? '请升级电脑端') : '请检查电脑主设备和当前供音会话'
          if (seen.size >= 128) seen.delete(seen.keys().next().value!)
          seen.set(msg.id,error)
        }
        this.sendJson(ws,{ type:'voice.ack',id:msg.id,error })
        return
      }
      case 'mode.state':
        if (msg.mode === 'mic' || msg.mode === 'system_mic' || msg.mode === 'text' || msg.mode === 'transfer') {
          if (this.audioSessions.isRecording && this.audioSessions.currentDeviceId === device.id) {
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
          const sess = this.clients.get(device.id)
          if (sess && sess.ws === ws) {
            sess.mode = msg.mode
          }
          this.emitStatus()
        }
        return

      case 'transfer.text':
        this.onTransferText(ws, device, msg)
        return

      case 'transfer.progress':
        this.onTransferProgress(device.id, msg)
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
        if (this.audioSessions.isRecording && device.id !== this.audioSessions.currentDeviceId) return
        await this.onAudioEnd(ws, device, msg)
        return

      case 'audio.cancel':
        if (device.id !== this.audioSessions.currentDeviceId) return
        this.onAudioCancel(ws, msg)
        return

      case 'text.send':
        await this.onTextSend(ws, device, msg)
        return

      case 'ocr.recognize':
        await this.onOcrRecognizeWs(ws, device, msg)
        return
    }
  }

  private async onOcrRecognizeWs(ws: WebSocket, device: StoredPairedDevice, msg: OcrRecognizeMsg): Promise<void> {
    const reqId = String(msg.reqId ?? '').trim()
    if (!this.opts.callbacks.onOcrRecognize) {
      this.sendJson(ws, { type: 'ocr.result', reqId, ok: false, error: '当前电脑端未启用拍题公式识别模块' })
      return
    }
    this.activeSource = 'phone-ocr'
    this.emitStatus()
    try {
      const result = await this.opts.callbacks.onOcrRecognize(
        {
          imageDataUrl: msg.imageDataUrl,
          subject: msg.subject,
          format: msg.format,
          delivery: msg.delivery ?? 'paste',
          customPromptHint: msg.customPromptHint,
          sourceDeviceName: device.name
        },
        device
      )
      this.activeSource = 'idle'
      this.lastActivity = {
        kind: 'phone-ocr',
        at: Date.now(),
        preview: result.ok ? result.text.replace(/\s+/g, ' ').slice(0, 60) : (result.error ?? '识别失败').slice(0, 60),
        status: !result.ok ? 'error' : result.deliveryStatus === 'pasted' ? 'pasted' : 'manual_copy'
      }
      this.emitStatus()
      this.sendJson(ws, { type: 'ocr.result', reqId, ...result })
    } catch (err) {
      this.activeSource = 'idle'
      this.emitStatus()
      this.sendJson(ws, {
        type: 'ocr.result',
        reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }

  private async onAudioStart(ws: WebSocket, device: StoredPairedDevice, msg: AudioStartMsg): Promise<void> {
    if (!msg.sessionId) {
      return this.sendJson(ws, { type: 'audio.rejected', sessionId: '', reason: '缺少 sessionId' })
    }
    if (this.audioResults.has(msg.sessionId) || this.audioProcessing.has(msg.sessionId)) {
      return this.sendJson(ws, { type: 'audio.rejected', sessionId: msg.sessionId, reason: '重复的录音会话 ID' })
    }
    const localStart = this.audioSessions.start(msg, device.id)
    if (!localStart.ok) {
      return this.sendJson(ws, { type: 'audio.rejected', sessionId: msg.sessionId, reason: localStart.error })
    }
    const hostStart = await this.opts.callbacks.onAudioStart(msg, localStart.purpose, device)
    if (this.audioSessions.currentSessionId !== msg.sessionId) return
    if (!hostStart.ok) {
      this.audioSessions.abort(msg.sessionId)
      return this.sendJson(ws, { type: 'audio.rejected', sessionId: msg.sessionId, reason: hostStart.error })
    }
    this.preferredPrimaryDeviceId = device.id
    this.activeSource = localStart.purpose === 'system_mic' ? 'phone-system-mic' : 'phone-audio'
    this.emitStatus()
    this.sendJson(ws, {
      type: 'audio.ack',
      sessionId: msg.sessionId,
      purpose: localStart.purpose,
      sampleRate: localStart.sampleRate,
      encoding: localStart.encoding,
      status: 'recording'
    })
  }

  private async onAudioEnd(ws: WebSocket, device: StoredPairedDevice, msg: AudioEndMsg): Promise<void> {
    const sid = msg.sessionId
    if (!sid) return

    const cached = this.audioResults.get(sid)
    if (cached) {
      this.sendJson(ws, cached)
      return
    }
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
    if (!sid || sid !== this.audioSessions.currentSessionId) return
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
    const cached = this.textResults.get(msgId)
    if (cached) {
      this.sendJson(ws, cached)
      return
    }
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
    // 若还有其他已配对设备同时在线（如手机发剪贴板，平板同步接收），自动广播给其余在线设备！
    if (!duplicate) {
      for (const peer of this.openClientSessions()) {
        if (peer.device.id !== device.id) {
          this.pushTransferOfferToWs(peer.ws, item)
        }
      }
    }
    this.sendJson(ws, { type: 'transfer.ack', id: item.id, status: 'done', duplicate })
  }

  private onTransferProgress(deviceId: string, msg: TransferProgressMsg): void {
    const id = String(msg.id ?? '').trim()
    const item = this.transfers.getItem(id)
    if (!item || item.deviceId !== deviceId || item.direction !== 'pc_to_phone' || item.kind === 'text') return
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
