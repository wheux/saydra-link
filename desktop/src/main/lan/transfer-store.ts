// 局域网剪贴板与文件双向互传存储引擎（无 Electron 强依赖，支持流式传输、进度、重试与同名不覆盖）
import { randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import type {
  TransferItem,
  TransferKind,
  TransferSource,
  TransferState,
  TransferStatus
} from '../../shared/lan-types'

export const MAX_TRANSFER_FILE_BYTES = 512 * 1024 * 1024 // 单文件上限 512 MB
export const MAX_TRANSFER_HISTORY = 120
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

/**
 * 清洗外部传入文件名：剥离目录穿越片段、非法字符与 Windows 保留名，避免路径穿越或写盘报错。
 */
export function sanitizeFileName(raw: string, fallback = 'file.bin'): string {
  const base = basename(String(raw ?? '').replace(/\\/g, '/')).trim()
  let cleaned = base
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim()
  if (!cleaned) cleaned = fallback
  if (WINDOWS_RESERVED_RE.test(cleaned)) cleaned = `_${cleaned}`
  if (cleaned.length > 140) {
    const ext = extname(cleaned).slice(0, 20)
    const stem = cleaned.slice(0, Math.max(1, 140 - ext.length))
    cleaned = `${stem}${ext}`
  }
  return cleaned
}

/**
 * 根据扩展名推断常见 MIME 类型（图片、PDF、ZIP 等）。
 */
export function guessMimeType(fileName: string, provided?: string): string {
  const p = provided?.trim()
  if (p && p !== 'application/octet-stream') return p
  const ext = extname(fileName).toLowerCase()
  switch (ext) {
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    case '.gif':
      return 'image/gif'
    case '.bmp':
      return 'image/bmp'
    case '.pdf':
      return 'application/pdf'
    case '.zip':
      return 'application/zip'
    case '.7z':
      return 'application/x-7z-compressed'
    case '.rar':
      return 'application/vnd.rar'
    case '.txt':
    case '.md':
      return 'text/plain; charset=utf-8'
    case '.json':
      return 'application/json'
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case '.pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    case '.mp3':
      return 'audio/mpeg'
    case '.mp4':
      return 'video/mp4'
    default:
      return p || 'application/octet-stream'
  }
}

export function isImageMimeOrName(mimeType: string, fileName: string): boolean {
  if (/^image\//i.test(mimeType)) return true
  return /\.(png|jpe?g|webp|gif|bmp)$/i.test(fileName)
}

/**
 * 同名文件不覆盖分配器：若目标文件或对应 .part 临时文件已存在，自动编号为 `name (1).ext`、`name (2).ext`...
 */
export function allocateUniqueFilePath(
  dir: string,
  rawFileName: string,
  reservedPaths: Set<string> = new Set()
): { fileName: string; fullPath: string } {
  mkdirSync(dir, { recursive: true })
  const safeName = sanitizeFileName(rawFileName)
  const ext = extname(safeName)
  const stem = ext ? safeName.slice(0, -ext.length) : safeName

  for (let i = 0; i < 10_000; i++) {
    const candidateName = i === 0 ? safeName : `${stem} (${i})${ext}`
    const candidatePath = resolve(dir, candidateName)
    if (
      !existsSync(candidatePath) &&
      !existsSync(`${candidatePath}.part`) &&
      !reservedPaths.has(candidatePath.toLowerCase())
    ) {
      reservedPaths.add(candidatePath.toLowerCase())
      return { fileName: candidateName, fullPath: candidatePath }
    }
  }
  const fallbackName = `${stem}_${Date.now()}${ext}`
  const fallbackPath = resolve(dir, fallbackName)
  reservedPaths.add(fallbackPath.toLowerCase())
  return { fileName: fallbackName, fullPath: fallbackPath }
}

export interface TransferStoreOptions {
  dataDir: string
  receiveDir: string
  defaultReceiveDir?: string
  clipboardSyncEnabled?: boolean
  onStateChanged?: (state: TransferState) => void
}

export class TransferStore {
  private readonly metaFile: string
  private readonly outgoingDir: string
  private readonly defaultReceiveDir: string
  private receiveDir: string
  private readonly reservedPaths = new Set<string>()
  private readonly activeIds = new Set<string>()
  private clipboardSyncEnabled: boolean
  private items: TransferItem[] = []

  constructor(private readonly opts: TransferStoreOptions) {
    this.metaFile = join(opts.dataDir, 'lan-transfers.json')
    this.outgoingDir = join(opts.dataDir, 'transfers', 'outgoing')
    this.defaultReceiveDir = resolve(opts.defaultReceiveDir ?? opts.receiveDir)
    this.receiveDir = resolve(opts.receiveDir)
    this.clipboardSyncEnabled = Boolean(opts.clipboardSyncEnabled)
    mkdirSync(this.outgoingDir, { recursive: true })
    try {
      mkdirSync(this.receiveDir, { recursive: true })
    } catch {
      // 若自定义目录所在盘符暂不可用，自动回退默认接收目录避免服务无法启动
      this.receiveDir = this.defaultReceiveDir
      mkdirSync(this.receiveDir, { recursive: true })
    }
    this.load()
  }

  get activeCount(): number {
    return this.activeIds.size
  }

  get isClipboardSyncEnabled(): boolean {
    return this.clipboardSyncEnabled
  }

  getReceiveDir(): string {
    mkdirSync(this.receiveDir, { recursive: true })
    return this.receiveDir
  }

  /**
   * 实时切换手机传文件保存目录（先验证目录可创建且具备写入权限；已有历史记录保留各自原路径）。
   */
  setReceiveDir(nextDir: string): TransferState {
    const clean = nextDir.trim()
    const target = clean ? resolve(clean) : this.defaultReceiveDir
    mkdirSync(target, { recursive: true })
    const probe = join(target, `.saydra-link-write-probe-${Date.now()}.tmp`)
    try {
      writeFileSync(probe, 'ok', 'utf8')
      unlinkSync(probe)
    } catch (err) {
      throw new Error(`所选目录不可写，请更换其他文件夹：${err instanceof Error ? err.message : String(err)}`)
    }
    this.receiveDir = target
    this.emit()
    return this.getState()
  }

  getOutgoingDir(): string {
    mkdirSync(this.outgoingDir, { recursive: true })
    return this.outgoingDir
  }

  setClipboardSyncEnabled(enabled: boolean): TransferState {
    this.clipboardSyncEnabled = Boolean(enabled)
    this.emit()
    return this.getState()
  }

  getState(): TransferState {
    return {
      clipboardSyncEnabled: this.clipboardSyncEnabled,
      receiveDir: this.receiveDir,
      defaultReceiveDir: this.defaultReceiveDir,
      activeCount: this.activeIds.size,
      items: this.items.map((x) => ({ ...x }))
    }
  }

  getItem(id: string): TransferItem | null {
    const found = this.items.find((x) => x.id === id)
    return found ? { ...found } : null
  }

  /**
   * 仅允许已配对设备下载由电脑端主动登记发送的 pc_to_phone 条目，且校验文件在磁盘上确实存在。
   */
  resolveDownloadableItem(id: string): { item: TransferItem; filePath: string; fileName: string; mimeType: string; size: number } | null {
    const found = this.items.find((x) => x.id === id && x.direction === 'pc_to_phone' && x.kind !== 'text')
    if (!found || !found.localPath || !existsSync(found.localPath)) return null
    const st = statSync(found.localPath)
    if (!st.isFile()) return null
    const fileName = found.fileName || basename(found.localPath)
    const mimeType = guessMimeType(fileName, found.mimeType)
    return { item: { ...found }, filePath: found.localPath, fileName, mimeType, size: st.size }
  }

  createPcTextItem(params: {
    text: string
    source: TransferSource
    deviceId?: string
    deviceName?: string
  }): TransferItem {
    const now = Date.now()
    const item: TransferItem = {
      id: randomUUID(),
      direction: 'pc_to_phone',
      kind: 'text',
      status: 'done',
      createdAt: now,
      updatedAt: now,
      deviceId: params.deviceId,
      deviceName: params.deviceName,
      text: params.text,
      size: Buffer.byteLength(params.text, 'utf8'),
      transferredBytes: Buffer.byteLength(params.text, 'utf8'),
      source: params.source
    }
    this.upsert(item, true)
    return item
  }

  createPcClipboardImageItem(params: {
    pngBuffer: Buffer
    previewDataUrl?: string
    deviceId?: string
    deviceName?: string
  }): TransferItem {
    const now = Date.now()
    const id = randomUUID()
    const d = new Date(now)
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`
    const fileName = `screenshot_${stamp}.png`
    const localPath = join(this.getOutgoingDir(), `${id}.png`)
    writeFileSync(localPath, params.pngBuffer)
    const item: TransferItem = {
      id,
      direction: 'pc_to_phone',
      kind: 'image',
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      deviceId: params.deviceId,
      deviceName: params.deviceName,
      fileName,
      mimeType: 'image/png',
      size: params.pngBuffer.length,
      transferredBytes: 0,
      localPath,
      previewDataUrl: params.previewDataUrl,
      source: 'clipboard'
    }
    this.upsert(item, true)
    return item
  }

  createPcFileItem(params: {
    filePath: string
    previewDataUrl?: string
    deviceId?: string
    deviceName?: string
    source?: TransferSource
  }): TransferItem {
    const resolved = resolve(params.filePath)
    if (!existsSync(resolved)) throw new Error(`文件不存在：${resolved}`)
    const st = statSync(resolved)
    if (!st.isFile()) throw new Error('只能发送普通文件，不支持直接发送文件夹')
    if (st.size > MAX_TRANSFER_FILE_BYTES) {
      throw new Error(`文件超过单文件大小上限（${Math.round(MAX_TRANSFER_FILE_BYTES / 1024 / 1024)} MB）`)
    }
    const fileName = sanitizeFileName(basename(resolved))
    const mimeType = guessMimeType(fileName)
    const kind: TransferKind = isImageMimeOrName(mimeType, fileName) ? 'image' : 'file'
    const now = Date.now()
    const item: TransferItem = {
      id: randomUUID(),
      direction: 'pc_to_phone',
      kind,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      deviceId: params.deviceId,
      deviceName: params.deviceName,
      fileName,
      mimeType,
      size: st.size,
      transferredBytes: 0,
      localPath: resolved,
      previewDataUrl: params.previewDataUrl,
      source: params.source ?? 'manual'
    }
    this.upsert(item, true)
    return item
  }

  recordPhoneTextItem(params: {
    id: string
    text: string
    source?: TransferSource
    deviceId?: string
    deviceName?: string
    createdAt?: number
  }): { item: TransferItem; duplicate: boolean } {
    const existing = this.items.find((x) => x.id === params.id)
    if (existing) return { item: { ...existing }, duplicate: true }
    const now = Date.now()
    const item: TransferItem = {
      id: params.id || randomUUID(),
      direction: 'phone_to_pc',
      kind: 'text',
      status: 'done',
      createdAt: params.createdAt ?? now,
      updatedAt: now,
      deviceId: params.deviceId,
      deviceName: params.deviceName,
      text: params.text,
      size: Buffer.byteLength(params.text, 'utf8'),
      transferredBytes: Buffer.byteLength(params.text, 'utf8'),
      source: params.source ?? 'clipboard'
    }
    this.upsert(item, true)
    return { item, duplicate: false }
  }

  /**
   * 流式接收手机上传的图片或文件，自动保证同名文件不覆盖并实时通知进度。
   */
  async receiveUploadStream(params: {
    id: string
    rawFileName: string
    mimeType?: string
    expectedSize?: number
    kindHint?: TransferKind
    source?: TransferSource
    deviceId?: string
    deviceName?: string
    stream: Readable
    onProgress?: (transferred: number, total: number) => void
  }): Promise<{ item: TransferItem; duplicate: boolean }> {
    const transferId = params.id || randomUUID()
    const existing = this.items.find((x) => x.id === transferId)
    if (existing && existing.status === 'done' && existing.localPath && existsSync(existing.localPath)) {
      // 幂等保护：已完成的 transferId 消费完流但不覆盖也不重复创建
      params.stream.resume()
      return { item: { ...existing }, duplicate: true }
    }

    if (params.expectedSize && params.expectedSize > MAX_TRANSFER_FILE_BYTES) {
      throw new Error(`上传文件超过上限（${Math.round(MAX_TRANSFER_FILE_BYTES / 1024 / 1024)} MB）`)
    }

    const mimeType = guessMimeType(params.rawFileName, params.mimeType)
    const kind: TransferKind =
      params.kindHint === 'image' || isImageMimeOrName(mimeType, params.rawFileName) ? 'image' : 'file'

    const { fileName, fullPath } = allocateUniqueFilePath(this.getReceiveDir(), params.rawFileName, this.reservedPaths)
    const partPath = `${fullPath}.part`
    const now = Date.now()

    const initial: TransferItem = {
      id: transferId,
      direction: 'phone_to_pc',
      kind,
      status: 'transferring',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      deviceId: params.deviceId,
      deviceName: params.deviceName,
      fileName,
      mimeType,
      size: params.expectedSize && params.expectedSize > 0 ? params.expectedSize : 0,
      transferredBytes: 0,
      localPath: fullPath,
      source: params.source ?? 'manual'
    }
    this.activeIds.add(transferId)
    this.upsert(initial, false)

    let transferred = 0
    let lastEmitAt = 0
    const ws = createWriteStream(partPath)

    try {
      await new Promise<void>((resolveWrite, rejectWrite) => {
        let settled = false
        const fail = (err: Error) => {
          if (settled) return
          settled = true
          try {
            ws.destroy()
          } catch {}
          rejectWrite(err)
        }

        ws.on('error', fail)
        params.stream.on('error', fail)
        params.stream.on('aborted', () => fail(new Error('上传连接中断')))
        params.stream.on('data', (chunk: Buffer) => {
          transferred += chunk.length
          if (transferred > MAX_TRANSFER_FILE_BYTES) {
            params.stream.destroy()
            fail(new Error('上传数据超过大小限制'))
            return
          }
          const t = Date.now()
          if (t - lastEmitAt >= 120) {
            lastEmitAt = t
            const total = Math.max(initial.size ?? 0, transferred)
            this.updateProgress(transferId, { transferredBytes: transferred, size: total, status: 'transferring' }, false)
            params.onProgress?.(transferred, total)
          }
        })
        ws.on('finish', () => {
          if (settled) return
          settled = true
          resolveWrite()
        })
        params.stream.pipe(ws)
      })

      renameSync(partPath, fullPath)
      this.reservedPaths.delete(fullPath.toLowerCase())
      this.activeIds.delete(transferId)
      const finished: TransferItem = {
        ...initial,
        status: 'done',
        size: transferred,
        transferredBytes: transferred,
        updatedAt: Date.now(),
        error: undefined
      }
      this.upsert(finished, true)
      params.onProgress?.(transferred, transferred)
      return { item: finished, duplicate: false }
    } catch (err) {
      this.reservedPaths.delete(fullPath.toLowerCase())
      this.activeIds.delete(transferId)
      try {
        if (existsSync(partPath)) unlinkSync(partPath)
      } catch {}
      const message = err instanceof Error ? err.message : String(err)
      this.upsert(
        {
          ...initial,
          status: 'error',
          transferredBytes: transferred,
          updatedAt: Date.now(),
          error: message
        },
        true
      )
      throw err
    }
  }

  markPcDownloadStarted(id: string): void {
    this.activeIds.add(id)
    this.updateProgress(id, { status: 'transferring', error: undefined }, false)
  }

  markPcDownloadEnded(id: string, ok: boolean, transferredBytes?: number, error?: string): void {
    this.activeIds.delete(id)
    const cur = this.items.find((x) => x.id === id)
    if (!cur) return
    if (ok) {
      this.updateProgress(
        id,
        {
          status: 'done',
          transferredBytes: transferredBytes ?? cur.size ?? cur.transferredBytes,
          error: undefined
        },
        true
      )
    } else {
      this.updateProgress(
        id,
        {
          status: 'error',
          transferredBytes: transferredBytes ?? cur.transferredBytes,
          error: error || '传输中断'
        },
        true
      )
    }
  }

  updateProgress(
    id: string,
    patch: Partial<Pick<TransferItem, 'status' | 'transferredBytes' | 'size' | 'error' | 'previewDataUrl'>>,
    persist = false
  ): TransferItem | null {
    const idx = this.items.findIndex((x) => x.id === id)
    if (idx < 0) return null
    const next: TransferItem = {
      ...this.items[idx],
      ...patch,
      updatedAt: Date.now()
    }
    if (next.status === 'transferring') this.activeIds.add(id)
    else if (next.status === 'done' || next.status === 'error') this.activeIds.delete(id)
    this.items[idx] = next
    if (persist) this.save()
    this.emit()
    return { ...next }
  }

  prepareRetryPcItem(id: string, deviceId?: string, deviceName?: string): TransferItem | null {
    const cur = this.items.find((x) => x.id === id && x.direction === 'pc_to_phone')
    if (!cur) return null
    if (cur.kind !== 'text' && (!cur.localPath || !existsSync(cur.localPath))) {
      throw new Error('原文件已移动或删除，无法重试')
    }
    const next: TransferItem = {
      ...cur,
      status: cur.kind === 'text' ? 'done' : 'pending',
      transferredBytes: cur.kind === 'text' ? cur.size : 0,
      error: undefined,
      deviceId: deviceId ?? cur.deviceId,
      deviceName: deviceName ?? cur.deviceName,
      updatedAt: Date.now()
    }
    this.upsert(next, true)
    return next
  }

  deleteItem(id: string): boolean {
    const before = this.items.length
    this.items = this.items.filter((x) => x.id !== id)
    this.activeIds.delete(id)
    if (this.items.length !== before) {
      this.save()
      this.emit()
      return true
    }
    return false
  }

  clearHistory(): void {
    // 仅清除非进行中的历史记录，不打断正在传输的任务
    this.items = this.items.filter((x) => this.activeIds.has(x.id))
    this.save()
    this.emit()
  }

  private upsert(item: TransferItem, persist: boolean): void {
    const idx = this.items.findIndex((x) => x.id === item.id)
    if (idx >= 0) {
      this.items[idx] = item
    } else {
      this.items.unshift(item)
      if (this.items.length > MAX_TRANSFER_HISTORY) {
        this.items = this.items.slice(0, MAX_TRANSFER_HISTORY)
      }
    }
    if (persist) this.save()
    this.emit()
  }

  private load(): void {
    if (!existsSync(this.metaFile)) return
    try {
      const parsed = JSON.parse(readFileSync(this.metaFile, 'utf8'))
      if (!Array.isArray(parsed)) return
      this.items = parsed
        .filter((x) => x && typeof x.id === 'string' && typeof x.kind === 'string')
        .map((x: TransferItem) => ({
          ...x,
          // 上次异常退出时未完成的任务恢复为可重试 error 状态
          status: (x.status === 'transferring' || x.status === 'pending' ? 'error' : x.status) as TransferStatus,
          error:
            x.status === 'transferring' || x.status === 'pending'
              ? x.error || '上次应用关闭时未完成，可点击重试'
              : x.error
        }))
        .slice(0, MAX_TRANSFER_HISTORY)
    } catch {
      this.items = []
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.metaFile), { recursive: true })
      // 持久化时不落盘大体积缩略图以保持 JSON 轻巧，小缩略图保留
      const compact = this.items.slice(0, MAX_TRANSFER_HISTORY).map((x) => ({
        ...x,
        previewDataUrl: x.previewDataUrl && x.previewDataUrl.length <= 120_000 ? x.previewDataUrl : undefined
      }))
      writeFileSync(this.metaFile, JSON.stringify(compact, null, 2), 'utf8')
    } catch {
      /* 忽略写盘异常避免打断主流程 */
    }
  }

  private emit(): void {
    this.opts.onStateChanged?.(this.getState())
  }
}
