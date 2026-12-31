// 短时配对码管理、已配对设备持久化与撤销控制（无 Electron 依赖，可直接单测）
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import QRCode from 'qrcode'
import type { ActivePairingSession, ConnectionTransport, PairedDevicePublic, PhoneMode } from '../../shared/lan-types'

export const PAIR_CODE_TTL_MS = 120_000
export const PAIR_MAX_ATTEMPTS = 5

export interface StoredPairedDevice {
  id: string
  name: string
  androidVersion?: string
  appVersion?: string
  tokenHash: string // hex SHA-256(deviceToken)
  pairedAt: number
  lastSeenAt: number
}

export type AuthFailureReason = 'revoked' | 'unknown_device' | 'invalid_token'
export type AuthResult =
  | { ok: true; device: StoredPairedDevice }
  | { ok: false; reason: AuthFailureReason }

interface PersistedDeviceFile {
  version: 2
  devices: StoredPairedDevice[]
  revokedIds: Record<string, number> // 明确被电脑主动撤销的 deviceId 集合，避免手机把普通 401 误判为已撤销
}

interface InternalPairingSession {
  pairId: string
  code: string
  expiresAt: number
  attempts: number
}

export interface PairSuccessResult {
  ok: true
  device: StoredPairedDevice
  deviceToken: string
}

export interface PairErrorResult {
  ok: false
  status: 400 | 401 | 429
  error: string
}

export type PairVerifyResult = PairSuccessResult | PairErrorResult

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

function safeEqualText(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

export class PairingManager {
  private readonly devicesFile: string
  private devices: StoredPairedDevice[] = []
  private revokedIds: Record<string, number> = {}
  private activeSession: InternalPairingSession | null = null

  constructor(
    dataDir: string,
    private readonly ttlMs = PAIR_CODE_TTL_MS
  ) {
    this.devicesFile = join(dataDir, 'lan-devices.json')
    this.loadDevices()
  }

  private loadDevices(): void {
    if (!existsSync(this.devicesFile)) return
    try {
      const raw = JSON.parse(readFileSync(this.devicesFile, 'utf8'))
      if (Array.isArray(raw)) {
        // 向下兼容旧版纯数组格式
        this.devices = raw.filter((d) => d && typeof d.id === 'string' && typeof d.tokenHash === 'string')
        this.revokedIds = {}
      } else if (raw && typeof raw === 'object') {
        const list = Array.isArray(raw.devices) ? raw.devices : []
        this.devices = list.filter((d: any) => d && typeof d.id === 'string' && typeof d.tokenHash === 'string')
        this.revokedIds = raw.revokedIds && typeof raw.revokedIds === 'object' ? { ...raw.revokedIds } : {}
      }
    } catch {
      this.devices = []
      this.revokedIds = {}
    }
  }

  private saveDevices(): void {
    mkdirSync(dirname(this.devicesFile), { recursive: true })
    // 保留最近 200 条已撤销 ID 记录，防止文件无限增长
    const entries = Object.entries(this.revokedIds)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 200)
    this.revokedIds = Object.fromEntries(entries)
    const doc: PersistedDeviceFile = {
      version: 2,
      devices: this.devices,
      revokedIds: this.revokedIds
    }
    writeFileSync(this.devicesFile, JSON.stringify(doc, null, 2), 'utf8')
  }

  /**
   * 生成短时 6 位配对码与扫码二维码（默认 120 秒过期，一次性消费，5 次输错锁定）。
   */
  async createSession(params: {
    serverId: string
    ips: string[]
    port: number
    certFingerprint: string
    certShortCode: string
    pcName: string
  }): Promise<ActivePairingSession> {
    const pairId = randomUUID()
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    const expiresAt = Date.now() + this.ttlMs
    this.activeSession = { pairId, code, expiresAt, attempts: 0 }

    const payload = {
      v: 1,
      sid: params.serverId,
      ips: params.ips,
      port: params.port,
      fp: params.certFingerprint,
      code,
      exp: expiresAt,
      name: params.pcName
    }
    const payloadJson = JSON.stringify(payload)
    const qrDataUrl = await QRCode.toDataURL(payloadJson, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 220
    })

    return {
      pairId,
      code,
      expiresAt,
      qrDataUrl,
      payloadJson,
      ips: params.ips,
      port: params.port,
      certFingerprint: params.certFingerprint,
      certShortCode: params.certShortCode,
      pcName: params.pcName
    }
  }

  cancelSession(): void {
    this.activeSession = null
  }

  /**
   * 校验配对码并签发 256-bit 设备 Token（仅持久化哈希）。
   */
  verifyAndConsume(
    code: string,
    info: { deviceName?: string; androidVersion?: string; appVersion?: string }
  ): PairVerifyResult {
    const trimmed = String(code ?? '').trim()
    if (!/^\d{6}$/.test(trimmed)) {
      return { ok: false, status: 400, error: '配对码格式无效，应为 6 位数字' }
    }
    const session = this.activeSession
    if (!session) {
      return { ok: false, status: 401, error: '当前没有有效的配对会话，请在电脑端重新生成配对码' }
    }
    if (Date.now() > session.expiresAt) {
      this.activeSession = null
      return { ok: false, status: 401, error: '配对码已过期，请在电脑端刷新配对码' }
    }
    if (!safeEqualText(trimmed, session.code)) {
      session.attempts++
      if (session.attempts >= PAIR_MAX_ATTEMPTS) {
        this.activeSession = null
        return { ok: false, status: 429, error: '配对码连续错误次数过多，已自动作废，请重新生成' }
      }
      return {
        ok: false,
        status: 401,
        error: `配对码不正确（剩余 ${PAIR_MAX_ATTEMPTS - session.attempts} 次机会）`
      }
    }

    // 一次性消费配对码
    this.activeSession = null
    const now = Date.now()
    const deviceToken = randomBytes(32).toString('base64url')
    const device: StoredPairedDevice = {
      id: `dev_${randomBytes(8).toString('hex')}`,
      name: (info.deviceName || 'Android 手机').trim().slice(0, 60),
      androidVersion: info.androidVersion?.trim().slice(0, 32),
      appVersion: info.appVersion?.trim().slice(0, 32),
      tokenHash: hashToken(deviceToken),
      pairedAt: now,
      lastSeenAt: now
    }
    this.devices.push(device)
    this.saveDevices()
    return { ok: true, device, deviceToken }
  }

  authenticateDetailed(deviceId: string, token: string): AuthResult {
    if (!deviceId || !token) return { ok: false, reason: 'invalid_token' }
    if (this.revokedIds[deviceId]) return { ok: false, reason: 'revoked' }
    const found = this.devices.find((d) => d.id === deviceId)
    if (!found) return { ok: false, reason: 'unknown_device' }
    const actualHash = hashToken(token)
    if (!safeEqualText(actualHash, found.tokenHash)) return { ok: false, reason: 'invalid_token' }
    found.lastSeenAt = Date.now()
    this.saveDevices()
    return { ok: true, device: found }
  }

  authenticate(deviceId: string, token: string): StoredPairedDevice | null {
    const res = this.authenticateDetailed(deviceId, token)
    return res.ok ? res.device : null
  }

  revoke(deviceId: string): boolean {
    const before = this.devices.length
    this.devices = this.devices.filter((d) => d.id !== deviceId)
    if (this.devices.length !== before) {
      this.revokedIds[deviceId] = Date.now()
      this.saveDevices()
      return true
    }
    return false
  }

  hasDevice(deviceId: string): boolean {
    return this.devices.some((d) => d.id === deviceId) && !this.revokedIds[deviceId]
  }

  listPublic(
    connectedOrMap:
      | string
      | null
      | ReadonlyMap<string, { mode?: PhoneMode; isPrimary?: boolean; transport?: ConnectionTransport }>,
    connectedMode?: PhoneMode
  ): PairedDevicePublic[] {
    const connMap: ReadonlyMap<string, { mode?: PhoneMode; isPrimary?: boolean; transport?: ConnectionTransport }> =
      typeof connectedOrMap === 'object' && connectedOrMap !== null && 'get' in connectedOrMap
        ? connectedOrMap
        : connectedOrMap
          ? new Map<string, { mode?: PhoneMode; isPrimary?: boolean; transport?: ConnectionTransport }>([
              [connectedOrMap, { mode: connectedMode, isPrimary: true }]
            ])
          : new Map<string, { mode?: PhoneMode; isPrimary?: boolean; transport?: ConnectionTransport }>()

    return this.devices
      .map((d) => {
        const live = connMap.get(d.id)
        const connected = Boolean(live)
        return {
          id: d.id,
          name: d.name,
          androidVersion: d.androidVersion,
          appVersion: d.appVersion,
          pairedAt: d.pairedAt,
          lastSeenAt: d.lastSeenAt,
          connected,
          isPrimary: live?.isPrimary,
          transport: live?.transport,
          mode: live?.mode
        }
      })
      .sort(
        (a, b) =>
          Number(b.connected) - Number(a.connected) ||
          Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary)) ||
          b.lastSeenAt - a.lastSeenAt
      )
  }
}
