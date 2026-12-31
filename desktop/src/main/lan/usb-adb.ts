// USB 有线直连辅助器（ADB 端口反向转发 + USB 共享网络识别）：
// - 解决校园网 / 企业 Wi-Fi 开启 AP 隔离、路由器丢包抖动或无无线网卡台式机场景；
// - 通过 `adb reverse tcp:<port> tcp:<port>` 将手机端 127.0.0.1:<port> 无损映射至电脑端回环 TLS 监听端口；
// - 全程使用 execFile（绝不拼接 shell 命令），并对序列号与端口号执行严格白名单校验。
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { UsbAdbDevice, UsbBridgeStatus } from '../../shared/lan-types'

const SERIAL_RE = /^[A-Za-z0-9._:-]{1,80}$/

function candidateAdbPaths(): string[] {
  const envPath = process.env.SAYDRA_ADB_PATH?.trim()
  const list: string[] = []
  if (envPath) list.push(envPath)
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    list.push(
      join(localAppData, 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
      'C:\\platform-tools\\adb.exe',
      'adb.exe'
    )
  } else if (process.platform === 'darwin') {
    list.push(
      join(homedir(), 'Library', 'Android', 'sdk', 'platform-tools', 'adb'),
      '/opt/homebrew/bin/adb',
      '/usr/local/bin/adb',
      'adb'
    )
  } else {
    list.push(
      join(homedir(), 'Android', 'Sdk', 'platform-tools', 'adb'),
      '/usr/bin/adb',
      '/usr/local/bin/adb',
      'adb'
    )
  }
  return list
}

function runExecFile(bin: string, args: string[], timeoutMs = 4000): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, error: (stderr || err.message || String(err)).trim() })
        return
      }
      resolve({ ok: true, stdout: String(stdout ?? '') })
    })
  })
}

export async function resolveAdbBinary(): Promise<string | null> {
  for (const candidate of candidateAdbPaths()) {
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (!existsSync(candidate)) continue
    }
    const res = await runExecFile(candidate, ['version'], 2500)
    if (res.ok && /Android Debug Bridge/i.test(res.stdout)) {
      return candidate
    }
  }
  return null
}

/**
 * 解析 `adb devices -l` 输出（纯函数，可直接单元测试）。
 */
export function parseAdbDevicesOutput(raw: string): UsbAdbDevice[] {
  const lines = raw.split(/\r?\n/)
  const out: UsbAdbDevice[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || /^List of devices attached/i.test(trimmed) || trimmed.startsWith('*')) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 2) continue
    const serial = parts[0]
    const rawState = parts[1]
    if (!SERIAL_RE.test(serial)) continue
    const state: UsbAdbDevice['state'] =
      rawState === 'device'
        ? 'device'
        : rawState === 'unauthorized'
          ? 'unauthorized'
          : rawState === 'offline'
            ? 'offline'
            : 'other'
    let model: string | undefined
    for (const token of parts.slice(2)) {
      if (token.startsWith('model:')) {
        model = token.slice('model:'.length).replace(/_/g, ' ')
      }
    }
    out.push({ serial, state, model })
  }
  return out
}

/**
 * 解析 `adb reverse --list` 输出，检查指定端口是否已建立反向隧道。
 */
export function parseAdbReverseActive(raw: string, port: number): boolean {
  const needle = `tcp:${port}`
  return raw
    .split(/\r?\n/)
    .some((line) => line.includes(needle) && line.trim().split(/\s+/).filter((p) => p === needle).length >= 2)
}

export class UsbAdbBridgeManager {
  private reverseActive = false
  private lastError: string | undefined
  private cachedAdbBin: string | null = null
  private lastDevices: UsbAdbDevice[] = []

  getSnapshot(loopbackListening: boolean, port: number): UsbBridgeStatus {
    return {
      adbAvailable: Boolean(this.cachedAdbBin),
      loopbackListening,
      reverseActive: this.reverseActive && loopbackListening,
      port,
      devices: [...this.lastDevices],
      connectHint: '127.0.0.1',
      error: this.lastError
    }
  }

  async refresh(loopbackListening: boolean, port: number): Promise<UsbBridgeStatus> {
    const bin = this.cachedAdbBin ?? (await resolveAdbBinary())
    this.cachedAdbBin = bin
    if (!bin) {
      this.lastDevices = []
      this.reverseActive = false
      return this.getSnapshot(loopbackListening, port)
    }

    const devRes = await runExecFile(bin, ['devices', '-l'])
    if (!devRes.ok) {
      this.lastError = devRes.error
      this.lastDevices = []
      this.reverseActive = false
      return this.getSnapshot(loopbackListening, port)
    }
    this.lastDevices = parseAdbDevicesOutput(devRes.stdout)
    this.lastError = undefined

    const readyDev = this.lastDevices.find((d) => d.state === 'device')
    if (readyDev && port > 0 && port <= 65535) {
      const revList = await runExecFile(bin, ['-s', readyDev.serial, 'reverse', '--list'])
      this.reverseActive = revList.ok && parseAdbReverseActive(revList.stdout, port)
    } else {
      this.reverseActive = false
    }
    return this.getSnapshot(loopbackListening, port)
  }

  async enableReverse(loopbackListening: boolean, port: number, serial?: string): Promise<UsbBridgeStatus> {
    if (!loopbackListening || port <= 0 || port > 65535) {
      this.lastError = '请先开启互联接收器后再启用 USB 有线直连隧道'
      return this.getSnapshot(loopbackListening, port)
    }
    const bin = this.cachedAdbBin ?? (await resolveAdbBinary())
    this.cachedAdbBin = bin
    if (!bin) {
      this.lastError = '未检测到本机 ADB 工具（也可直接开启手机「USB 网络共享」无需 ADB 即可有线直连）'
      return this.getSnapshot(loopbackListening, port)
    }

    const devRes = await runExecFile(bin, ['devices', '-l'])
    this.lastDevices = devRes.ok ? parseAdbDevicesOutput(devRes.stdout) : []
    const target = serial
      ? this.lastDevices.find((d) => d.serial === serial)
      : this.lastDevices.find((d) => d.state === 'device') ?? this.lastDevices[0]

    if (!target) {
      this.reverseActive = false
      this.lastError = '未检测到通过 USB 连接的 Android 手机（请确认已插好数据线并开启 USB 调试，或改用手机「USB 网络共享」）'
      return this.getSnapshot(loopbackListening, port)
    }
    if (target.state === 'unauthorized') {
      this.reverseActive = false
      this.lastError = '手机端尚未点击「允许 USB 调试」授权弹窗，请在手机屏幕上确认后重试'
      return this.getSnapshot(loopbackListening, port)
    }
    if (target.state !== 'device' || !SERIAL_RE.test(target.serial)) {
      this.reverseActive = false
      this.lastError = `USB 设备状态不可用（${target.state}）`
      return this.getSnapshot(loopbackListening, port)
    }

    const tcpSpec = `tcp:${Math.trunc(port)}`
    const revRes = await runExecFile(bin, ['-s', target.serial, 'reverse', tcpSpec, tcpSpec])
    if (!revRes.ok) {
      this.reverseActive = false
      this.lastError = `建立 USB 转发隧道失败：${revRes.error}`
      return this.getSnapshot(loopbackListening, port)
    }

    this.reverseActive = true
    this.lastError = undefined
    return this.getSnapshot(loopbackListening, port)
  }

  async disableReverse(loopbackListening: boolean, port: number): Promise<UsbBridgeStatus> {
    const bin = this.cachedAdbBin
    if (bin && port > 0 && port <= 65535) {
      const tcpSpec = `tcp:${Math.trunc(port)}`
      for (const dev of this.lastDevices.filter((d) => d.state === 'device')) {
        await runExecFile(bin, ['-s', dev.serial, 'reverse', '--remove', tcpSpec]).catch(() => null)
      }
    }
    this.reverseActive = false
    this.lastError = undefined
    return this.getSnapshot(loopbackListening, port)
  }
}
