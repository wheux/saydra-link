// Windows 剪贴板监听（Electron 44 异步 Clipboard API + OS 序列号零开销变化检测 + 防回环）
import { clipboard, nativeImage } from 'electron'
import { createHash } from 'node:crypto'
import { platform } from '../platform'

const POLL_INTERVAL_MS = 450
const MAX_CLIPBOARD_TEXT_LEN = 200_000
const MAX_CLIPBOARD_IMAGE_BYTES = 25 * 1024 * 1024
const IGNORE_TTL_MS = 12_000

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function sha256Buf(buf: Buffer): string {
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

export interface ClipboardWatcherOptions {
  canSync: () => boolean
  isSuppressed: () => boolean // 例如 Saydra 正在自动粘贴期间跳过
  onTextCopied: (text: string) => void
  onImageCopied: (pngBuffer: Buffer, previewDataUrl?: string) => void
}

export class PcClipboardWatcher {
  private timer: ReturnType<typeof setInterval> | null = null
  private enabled = false
  private polling = false
  private lastSeq: number | null = null
  private lastTextHash = ''
  private lastImageHash = ''
  private readonly ignoredHashes = new Map<string, number>()

  constructor(private readonly opts: ClipboardWatcherOptions) {}

  /**
   * 标记某段由手机发来或应用内复制的文本，短时间内不再反推回手机，彻底避免剪贴板回环。
   */
  suppressText(text: string): void {
    const h = sha256Text(text)
    this.ignoredHashes.set(h, Date.now() + IGNORE_TTL_MS)
    this.lastTextHash = h
  }

  /**
   * 启动或停止监听；启动瞬间记录当前剪贴板基线，只同步“开启后”新复制的文字与截图。
   */
  setEnabled(on: boolean): void {
    const next = Boolean(on)
    if (next === this.enabled) return
    this.enabled = next
    if (next) {
      this.lastSeq = platform.clipboardSeq()
      void this.snapshotBaseline()
      this.timer = setInterval(() => void this.poll(), POLL_INTERVAL_MS)
    } else if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  stop(): void {
    this.setEnabled(false)
  }

  private async snapshotBaseline(): Promise<void> {
    try {
      this.lastSeq = platform.clipboardSeq()
      const text = await clipboard.readText().catch(() => '')
      this.lastTextHash = text ? sha256Text(text) : ''
      const png = await this.readClipboardImagePng()
      this.lastImageHash = png ? sha256Buf(png) : ''
    } catch {
      this.lastTextHash = ''
      this.lastImageHash = ''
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

  private async readClipboardImagePng(): Promise<Buffer | null> {
    const items = await clipboard.read().catch(() => [])
    for (const item of items) {
      const imgType = item.types.find((t) => /^image\/(png|jpeg|jpg|bmp|webp)$/i.test(t))
      if (!imgType) continue
      const blob = await item.getType(imgType).catch(() => null)
      if (!blob || !('arrayBuffer' in blob)) continue
      const raw = Buffer.from(await blob.arrayBuffer())
      if (!raw.length || raw.length > MAX_CLIPBOARD_IMAGE_BYTES) continue
      if (imgType.toLowerCase() === 'image/png') return raw
      const img = nativeImage.createFromBuffer(raw)
      if (!img.isEmpty()) {
        const png = img.toPNG()
        if (png.length > 0 && png.length <= MAX_CLIPBOARD_IMAGE_BYTES) return png
      }
    }
    return null
  }

  private async poll(): Promise<void> {
    if (!this.enabled || this.polling) return
    if (this.opts.isSuppressed()) {
      // 自动粘贴期间刷新序列号基线，避免粘贴结束后把恢复的旧剪贴板再推一次
      this.lastSeq = platform.clipboardSeq()
      return
    }
    if (!this.opts.canSync()) return

    const seq = platform.clipboardSeq()
    if (seq !== null && this.lastSeq !== null && seq === this.lastSeq) return

    this.polling = true
    try {
      this.lastSeq = seq
      // 1. 优先检查截图 / 位图（Windows Snipping Tool / Win+Shift+S / 微信截图）
      const png = await this.readClipboardImagePng()
      if (png) {
        const imgHash = sha256Buf(png)
        if (imgHash !== this.lastImageHash) {
          this.lastImageHash = imgHash
          if (!this.isIgnored(imgHash)) {
            const thumb = buildImageThumbnailDataUrl(png)
            this.opts.onImageCopied(png, thumb)
            return
          }
        }
      }

      // 2. 再检查纯文本
      const text = await clipboard.readText().catch(() => '')
      if (text && text.length <= MAX_CLIPBOARD_TEXT_LEN) {
        const textHash = sha256Text(text)
        if (textHash !== this.lastTextHash) {
          this.lastTextHash = textHash
          if (!this.isIgnored(textHash)) {
            this.opts.onTextCopied(text)
          }
        }
      }
    } catch {
      /* 忽略偶发剪贴板被其他进程瞬时占用的情况，下个周期重试 */
    } finally {
      this.polling = false
    }
  }
}
