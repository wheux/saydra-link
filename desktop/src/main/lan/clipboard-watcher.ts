// Windows 剪贴板监听（Electron 44 异步 Clipboard API + OS 序列号零开销检测）：
// - 修复风险 3：断线期间及重连瞬间刷新基线，绝不自动补发断线期间复制的内容
// - 修复风险 4：读取失败不推进 lastSeq，最多指数退避重试 3 次，确保不漏读
// - 隐私保护：尊重系统敏感剪贴板标记、支持敏感内容过滤、应用黑名单与暂停同步
// - 解耦「本地万能剪贴板历史记录」与「自动同步到手机」：断线时仍可记本地历史，但绝不补发手机
import { clipboard, nativeImage } from 'electron'
import { createHash } from 'node:crypto'
import { detectSensitiveText, hasSystemSensitiveFormat } from '../../shared/clipboard-privacy'
import { platform } from '../platform'

const POLL_INTERVAL_MS = 450
const MAX_CLIPBOARD_TEXT_LEN = 200_000
const MAX_CLIPBOARD_IMAGE_BYTES = 25 * 1024 * 1024
const IGNORE_TTL_MS = 12_000
const READ_RETRY_DELAYS_MS = [120, 250, 500]

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function sha256Buf(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export function buildImageThumbnailDataUrl(pngOrImg: Buffer | Electron.NativeImage, maxEdge = 360): string | undefined {
  try {
    const img = Buffer.isBuffer(pngOrImg) ? nativeImage.createFromBuffer(pngOrImg) : pngOrImg
    if (img.isEmpty()) return undefined
    const { width, height } = img.getSize()
    if (!width || !height) return undefined
    const scale = Math.min(1, maxEdge / Math.max(width, height))
    const resized =
      scale < 1
        ? img.resize({
            width: Math.max(1, Math.round(width * scale)),
            height: Math.max(1, Math.round(height * scale)),
            quality: 'good'
          })
        : img
    const jpeg = resized.toJPEG(72)
    if (!jpeg.length || jpeg.length > 90_000) return undefined
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`
  } catch {
    return undefined
  }
}

export interface ClipboardCapturePayload {
  kind: 'text' | 'image'
  hash: string
  text?: string
  pngBuffer?: Buffer
  previewDataUrl?: string
  sourceApp?: string
  shouldAutoSync: boolean
}

export interface ClipboardWatcherOptions {
  shouldRecordHistory: () => boolean
  canAutoSync: () => boolean
  isSuppressed: () => boolean // 例如 Saydra 自动粘贴期间跳过
  isPaused: () => boolean
  isSensitiveFilterEnabled: () => boolean
  getFrontAppName?: () => Promise<string | null>
  isAppBlacklisted?: (appName: string) => boolean
  onCaptured: (payload: ClipboardCapturePayload) => void
  onSensitiveSkipped?: (reason: string, sourceApp?: string) => void
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export class PcClipboardWatcher {
  private timer: ReturnType<typeof setInterval> | null = null
  private started = false
  private polling = false
  private lastSeq: number | null = null
  private lastTextHash = ''
  private lastImageHash = ''
  private wasAutoSyncReady = false
  private readonly ignoredHashes = new Map<string, number>()

  constructor(private readonly opts: ClipboardWatcherOptions) {}

  /**
   * 标记某段由手机发来或应用内复制的文本，短时间内不反推回手机、不重复入库，防循环。
   */
  suppressText(text: string): void {
    const h = sha256Text(text)
    this.ignoredHashes.set(h, Date.now() + IGNORE_TTL_MS)
    this.lastTextHash = h
  }

  /**
   * 标记某张图片哈希，防回环。
   */
  suppressImageBuffer(pngBuffer: Buffer): void {
    const h = sha256Buf(pngBuffer)
    this.ignoredHashes.set(h, Date.now() + IGNORE_TTL_MS)
    this.lastImageHash = h
  }

  /**
   * 外部事件（例如断线重连、系统休眠唤醒、恢复同步）强制重设基线：
   * 确保断线期间或暂停期间复制的内容绝不会被自动补发。
   */
  async resetBaseline(): Promise<void> {
    await this.snapshotBaseline()
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.wasAutoSyncReady = this.opts.canAutoSync() && !this.opts.isPaused()
    this.lastSeq = platform.clipboardSeq()
    void this.snapshotBaseline()
    this.timer = setInterval(() => void this.poll(), POLL_INTERVAL_MS)
  }

  stop(): void {
    this.started = false
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  // 兼容旧调用：启用/停用自动同步时刷新基线，避免把开启前的旧剪贴板推走
  setEnabled(on: boolean): void {
    if (on) {
      if (!this.started) this.start()
      else void this.snapshotBaseline()
    }
  }

  private async snapshotBaseline(): Promise<void> {
    try {
      this.lastSeq = platform.clipboardSeq()
      const text = await clipboard.readText().catch(() => '')
      this.lastTextHash = text ? sha256Text(text) : ''
      const imgRes = await this.readClipboardImagePng()
      this.lastImageHash = imgRes.png ? sha256Buf(imgRes.png) : ''
    } catch {
      // 保留当前哈希，下次再试
    }
  }

  private isIgnored(hash: string): boolean {
    const exp = this.ignoredHashes.get(hash)
    if (!exp) return false
    if (Date.now() > exp) {
      this.ignoredHashes.delete(hash)
      return false
    }
    return true
  }

  private async readClipboardImagePng(): Promise<{ png: Buffer | null; formats: string[] }> {
    const items = await clipboard.read()
    const allFormats: string[] = []
    for (const item of items) {
      allFormats.push(...item.types)
    }
    if (hasSystemSensitiveFormat(allFormats)) {
      return { png: null, formats: allFormats }
    }
    for (const item of items) {
      const imgType = item.types.find((t) => /^image\/(png|jpeg|jpg|bmp|webp)$/i.test(t))
      if (!imgType) continue
      const blob = await item.getType(imgType).catch(() => null)
      if (!blob || !('arrayBuffer' in blob)) continue
      const raw = Buffer.from(await blob.arrayBuffer())
      if (!raw.length || raw.length > MAX_CLIPBOARD_IMAGE_BYTES) continue
      if (imgType.toLowerCase() === 'image/png') return { png: raw, formats: allFormats }
      const img = nativeImage.createFromBuffer(raw)
      if (!img.isEmpty()) {
        const png = img.toPNG()
        if (png.length > 0 && png.length <= MAX_CLIPBOARD_IMAGE_BYTES) return { png, formats: allFormats }
      }
    }
    return { png: null, formats: allFormats }
  }

  private async readClipboardWithRetry(): Promise<{
    ok: boolean
    formats: string[]
    png: Buffer | null
    text: string
  }> {
    for (let attempt = 0; attempt <= READ_RETRY_DELAYS_MS.length; attempt++) {
      try {
        const { png, formats } = await this.readClipboardImagePng()
        if (hasSystemSensitiveFormat(formats)) {
          return { ok: true, formats, png: null, text: '' }
        }
        if (png) {
          return { ok: true, formats, png, text: '' }
        }
        const text = await clipboard.readText()
        return { ok: true, formats, png: null, text }
      } catch {
        if (attempt < READ_RETRY_DELAYS_MS.length) {
          await sleep(READ_RETRY_DELAYS_MS[attempt])
        }
      }
    }
    return { ok: false, formats: [], png: null, text: '' }
  }

  private async poll(): Promise<void> {
    if (!this.started || this.polling) return
    if (this.opts.isSuppressed()) {
      this.lastSeq = platform.clipboardSeq()
      return
    }

    const paused = this.opts.isPaused()
    const autoSyncReady = this.opts.canAutoSync() && !paused
    // 关键修复（风险 3）：当从断线/暂停变为已连接且可同步时，立刻重设基线，绝不补发断线/暂停期间复制的内容！
    if (autoSyncReady && !this.wasAutoSyncReady) {
      this.wasAutoSyncReady = true
      this.polling = true
      try {
        await this.snapshotBaseline()
      } finally {
        this.polling = false
      }
      return
    }
    this.wasAutoSyncReady = autoSyncReady

    const wantRecord = this.opts.shouldRecordHistory() && !paused
    if (!wantRecord && !autoSyncReady) {
      // 未开启记录也未开启同步时持续推进 seq 基线，避免稍后开启把旧内容误推
      this.lastSeq = platform.clipboardSeq()
      return
    }

    const seq = platform.clipboardSeq()
    if (seq !== null && this.lastSeq !== null && seq === this.lastSeq) return

    this.polling = true
    try {
      const read = await this.readClipboardWithRetry()
      // 关键修复（风险 4）：读取失败时绝不推进 lastSeq，下个周期继续可靠重试
      if (!read.ok) return

      this.lastSeq = seq

      // 获取当前前台应用名，用于应用黑名单与来源记录（不读取任何屏幕或窗口内容）
      let sourceApp: string | undefined
      if (this.opts.getFrontAppName) {
        sourceApp = (await this.opts.getFrontAppName().catch(() => null)) || undefined
      }
      if (sourceApp && this.opts.isAppBlacklisted?.(sourceApp)) {
        this.opts.onSensitiveSkipped?.(`来自黑名单应用（${sourceApp}），已忽略`, sourceApp)
        return
      }

      // 尊重系统敏感标记（如密码管理器标记 ExcludeClipboardContentFromMonitorProcessing）
      if (hasSystemSensitiveFormat(read.formats)) {
        this.opts.onSensitiveSkipped?.('系统标记为敏感剪贴板内容，已跳过记录与同步', sourceApp)
        return
      }

      // 1. 图片/截图
      if (read.png) {
        const imgHash = sha256Buf(read.png)
        if (imgHash !== this.lastImageHash) {
          this.lastImageHash = imgHash
          if (!this.isIgnored(imgHash)) {
            const previewDataUrl = buildImageThumbnailDataUrl(read.png)
            this.opts.onCaptured({
              kind: 'image',
              hash: imgHash,
              pngBuffer: read.png,
              previewDataUrl,
              sourceApp,
              shouldAutoSync: autoSyncReady
            })
          }
        }
        return
      }

      // 2. 纯文本（保留原有换行、空格、特殊符号和数学符号，绝不 trim 破坏原文）
      if (read.text && read.text.length <= MAX_CLIPBOARD_TEXT_LEN) {
        const textHash = sha256Text(read.text)
        if (textHash !== this.lastTextHash) {
          this.lastTextHash = textHash
          if (this.isIgnored(textHash)) return
          if (this.opts.isSensitiveFilterEnabled()) {
            const check = detectSensitiveText(read.text, read.formats)
            if (check.sensitive) {
              this.opts.onSensitiveSkipped?.(check.reason || '检测到敏感内容', sourceApp)
              return
            }
          }
          this.opts.onCaptured({
            kind: 'text',
            hash: textHash,
            text: read.text,
            sourceApp,
            shouldAutoSync: autoSyncReady
          })
        }
      }
    } finally {
      this.polling = false
    }
  }
}
