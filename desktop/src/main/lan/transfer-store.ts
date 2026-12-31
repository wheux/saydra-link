// 局域网剪贴板与文件双向互传存储引擎（无 Electron 强依赖）：
// - 排他原子占位（O_CREAT|O_EXCL）彻底杜绝高并发同名文件覆盖竞争
// - 双向大文件断点续传（带原文件身份指纹比对，防脏断点拼接）
// - 独立文件大小与 SHA-256 完整性校验
// - 进度广播节流（>=180ms）且仅在终态写盘，避免频繁落盘全历史
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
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
const PROGRESS_EMIT_INTERVAL_MS = 180
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

interface ActiveUploadSession {
  id: string
  fileName: string
  fullPath: string
  partPath: string
  fingerprint: string // 绑定原文件身份（如 size:sha256 或 size:name）
  expectedSize: number
  expectedSha256?: string
  receivedBytes: number
  updatedAt: number
}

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
 * 流式计算本地文件 SHA-256（大文件不占内存）。
 */
export function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const rs = createReadStream(filePath)
    rs.on('data', (chunk) => hash.update(chunk))
    rs.on('error', rejectHash)
    rs.on('end', () => resolveHash(hash.digest('hex')))
  })
}

/**
 * 并发安全的同名文件不覆盖分配器：
 * 通过文件系统 `openSync(partPath, 'wx')`（O_CREAT | O_EXCL）原子排他创建 .part 占位文件，
 * 即使 10 个同名文件同时到达也绝无竞争覆盖风险。
 */
export function allocateUniqueFilePathAtomic(
  dir: string,
  rawFileName: string,
  reservedPaths: Set<string> = new Set()
): { fileName: string; fullPath: string; partPath: string } {
  mkdirSync(dir, { recursive: true })
  const safeName = sanitizeFileName(rawFileName)
  const ext = extname(safeName)
  const stem = ext ? safeName.slice(0, -ext.length) : safeName

  for (let i = 0; i < 10_000; i++) {
    const candidateName = i === 0 ? safeName : `${stem} (${i})${ext}`
    const candidatePath = resolve(dir, candidateName)
    const partPath = `${candidatePath}.part`
    const key = candidatePath.toLowerCase()
    if (reservedPaths.has(key) || existsSync(candidatePath)) continue
    try {
      const fd = openSync(partPath, 'wx')
      closeSync(fd)
      reservedPaths.add(key)
      return { fileName: candidateName, fullPath: candidatePath, partPath }
    } catch (err: any) {
      if (err?.code === 'EEXIST') continue
      throw err
    }
  }
  const fallbackName = `${stem}_${Date.now()}_${Math.floor(Math.random() * 1000)}${ext}`
  const fallbackPath = resolve(dir, fallbackName)
  const partPath = `${fallbackPath}.part`
  const fd = openSync(partPath, 'wx')
  closeSync(fd)
  reservedPaths.add(fallbackPath.toLowerCase())
  return { fileName: fallbackName, fullPath: fallbackPath, partPath }
}

/**
 * 向下兼容旧导出名。
 */
export function allocateUniqueFilePath(
  dir: string,
  rawFileName: string,
  reservedPaths: Set<string> = new Set()
): { fileName: string; fullPath: string } {
  const { fileName, fullPath, partPath } = allocateUniqueFilePathAtomic(dir, rawFileName, reservedPaths)
  // 旧调用方仅需唯一路径时立即清理临时占位
  try {
    if (existsSync(partPath)) unlinkSync(partPath)
  } catch {}
  return { fileName, fullPath }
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
  private readonly uploadSessions = new Map<string, ActiveUploadSession>()
  private readonly fileShaCache = new Map<string, { size: number; mtimeMs: number; sha256: string }>()
  private clipboardSyncEnabled: boolean
  private items: TransferItem[] = []
  private lastEmitAt = 0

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
    this.emit(true)
    return this.getState()
  }

  getOutgoingDir(): string {
    mkdirSync(this.outgoingDir, { recursive: true })
    return this.outgoingDir
  }

  setClipboardSyncEnabled(enabled: boolean): TransferState {
    this.clipboardSyncEnabled = Boolean(enabled)
    this.emit(true)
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
   * 查询服务端某次大文件上传的断点续传状态（需携带原文件身份指纹比对）。
   */
  getUploadResumeStatus(id: string): {
    exists: boolean
    completed: boolean
    offset: number
    fingerprint?: string
    fileName?: string
  } {
    const done = this.items.find((x) => x.id === id && x.status === 'done' && x.localPath && existsSync(x.localPath))
    if (done) {
      return { exists: true, completed: true, offset: done.size ?? 0, fileName: done.fileName }
    }
    const sess = this.uploadSessions.get(id)
    if (sess && existsSync(sess.partPath)) {
      const actualLen = statSync(sess.partPath).size
      sess.receivedBytes = actualLen
      return {
        exists: true,
        completed: false,
        offset: actualLen,
        fingerprint: sess.fingerprint,
        fileName: sess.fileName
      }
    }
    return { exists: false, completed: false, offset: 0 }
  }

  /**
   * 解析电脑端待下载文件，并按需流式计算并缓存 SHA-256 与文件身份指纹（用于校验与断点续传）。
   */
  async resolveDownloadableItem(id: string): Promise<{
    item: TransferItem
    filePath: string
    fileName: string
    mimeType: string
    size: number
    sha256: string
    fingerprint: string
  } | null> {
    const found = this.items.find((x) => x.id === id && x.direction === 'pc_to_phone' && x.kind !== 'text')
    if (!found || !found.localPath || !existsSync(found.localPath)) return null
    const st = statSync(found.localPath)
    if (!st.isFile()) return null
    const fileName = found.fileName || basename(found.localPath)
    const mimeType = guessMimeType(fileName, found.mimeType)

    const cached = this.fileShaCache.get(found.localPath)
    let sha256: string
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      sha256 = cached.sha256
    } else {
      sha256 = await computeFileSha256(found.localPath)
      this.fileShaCache.set(found.localPath, { size: st.size, mtimeMs: st.mtimeMs, sha256 })
    }
    const fingerprint = `${st.size}:${sha256}`
    return { item: { ...found }, filePath: found.localPath, fileName, mimeType, size: st.size, sha256, fingerprint }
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
    const sha256 = createHash('sha256').update(params.pngBuffer).digest('hex')
    const st = statSync(localPath)
    this.fileShaCache.set(localPath, { size: st.size, mtimeMs: st.mtimeMs, sha256 })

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
   * 流式接收手机上传的图片或文件：
   * - 排他原子占位防止并发同名覆盖
   * - 支持大文件断点续传（uploadOffset > 0 时严格比对 fileFingerprint）
   * - 结束后独立校验文件字节大小与 SHA-256（若提供），校验不通过自动清理并拒绝落盘
   */
  async receiveUploadStream(params: {
    id: string
    rawFileName: string
    mimeType?: string
    expectedSize?: number
    expectedSha256?: string
    uploadOffset?: number
    fileFingerprint?: string
    kindHint?: TransferKind
    source?: TransferSource
    deviceId?: string
    deviceName?: string
    stream: Readable
    onProgress?: (transferred: number, total: number) => void
  }): Promise<{ item: TransferItem; duplicate: boolean; sha256: string; statusCode?: number }> {
    const transferId = params.id || randomUUID()
    const existing = this.items.find((x) => x.id === transferId)
    if (existing && existing.status === 'done' && existing.localPath && existsSync(existing.localPath)) {
      params.stream.resume()
      const sha = await computeFileSha256(existing.localPath).catch(() => '')
      return { item: { ...existing }, duplicate: true, sha256: sha }
    }

    const expectedSize = params.expectedSize && params.expectedSize > 0 ? params.expectedSize : 0
    if (expectedSize > MAX_TRANSFER_FILE_BYTES) {
      throw Object.assign(
        new Error(`上传文件超过上限（${Math.round(MAX_TRANSFER_FILE_BYTES / 1024 / 1024)} MB）`),
        { statusCode: 413 }
      )
    }

    const offset = Math.max(0, Math.floor(params.uploadOffset ?? 0))
    const fingerprint = (
      params.fileFingerprint?.trim() ||
      `${expectedSize}:${params.expectedSha256?.toLowerCase() || sanitizeFileName(params.rawFileName)}`
    )
    const mimeType = guessMimeType(params.rawFileName, params.mimeType)
    const kind: TransferKind =
      params.kindHint === 'image' || isImageMimeOrName(mimeType, params.rawFileName) ? 'image' : 'file'

    let session = this.uploadSessions.get(transferId)
    let fileName: string
    let fullPath: string
    let partPath: string
    let appendMode = false

    if (offset > 0) {
      // 断点续传必须命中同 transferId、同原文件身份指纹且本地 .part 长度正好等于 offset
      if (!session || !existsSync(session.partPath)) {
        throw Object.assign(new Error('断点不存在或已失效，请从头重新上传'), { statusCode: 409 })
      }
      if (session.fingerprint !== fingerprint) {
        throw Object.assign(new Error('断点与原文件身份不匹配，已拒绝续传以防数据损坏'), { statusCode: 409 })
      }
      const currentPartLen = statSync(session.partPath).size
      if (currentPartLen !== offset) {
        throw Object.assign(
          new Error(`续传偏移不一致（服务端=${currentPartLen}，请求=${offset}）`),
          { statusCode: 409 }
        )
      }
      fileName = session.fileName
      fullPath = session.fullPath
      partPath = session.partPath
      appendMode = true
    } else {
      // 从头上传：如果旧断点存在则先清理
      if (session) {
        this.cleanupUploadSession(transferId, true)
      }
      const allocated = allocateUniqueFilePathAtomic(this.getReceiveDir(), params.rawFileName, this.reservedPaths)
      fileName = allocated.fileName
      fullPath = allocated.fullPath
      partPath = allocated.partPath
      session = {
        id: transferId,
        fileName,
        fullPath,
        partPath,
        fingerprint,
        expectedSize,
        expectedSha256: params.expectedSha256?.toLowerCase(),
        receivedBytes: 0,
        updatedAt: Date.now()
      }
      this.uploadSessions.set(transferId, session)
    }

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
      size: expectedSize,
      transferredBytes: offset,
      localPath: fullPath,
      source: params.source ?? 'manual'
    }
    this.activeIds.add(transferId)
    this.upsert(initial, false)

    let transferred = offset
    let lastEmitAt = 0
    const ws = createWriteStream(partPath, { flags: appendMode ? 'a' : 'w' })

    try {
      await new Promise<void>((resolveWrite, rejectWrite) => {
        let settled = false
        const fail = (err: Error) => {
          if (settled) return
          settled = true
          try {
            ws.end(() => rejectWrite(err))
          } catch {
            rejectWrite(err)
          }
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
          if (t - lastEmitAt >= PROGRESS_EMIT_INTERVAL_MS) {
            lastEmitAt = t
            const total = Math.max(expectedSize, transferred)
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

      // 独立完整性校验 1：检查落盘文件实际大小
      const finalPartSize = statSync(partPath).size
      session.receivedBytes = finalPartSize
      session.updatedAt = Date.now()
      if (expectedSize > 0 && finalPartSize !== expectedSize) {
        // 未传完（如中途断流）：保留 .part 以便客户端查询 /upload-status/:id 后断点续传！
        this.activeIds.delete(transferId)
        const errMsg = `文件传输未完成（已接收 ${finalPartSize}/${expectedSize} 字节，可断点续传）`
        this.upsert(
          {
            ...initial,
            status: 'error',
            transferredBytes: finalPartSize,
            updatedAt: Date.now(),
            error: errMsg
          },
          true
        )
        throw Object.assign(new Error(errMsg), { statusCode: 422 })
      }

      // 独立完整性校验 2：独立重算落盘文件 SHA-256 并与客户端声明哈希比对
      const actualSha256 = await computeFileSha256(partPath)
      const declaredSha = (params.expectedSha256 || session.expectedSha256 || '').trim().toLowerCase()
      if (declaredSha && actualSha256 !== declaredSha) {
        this.cleanupUploadSession(transferId, true)
        this.activeIds.delete(transferId)
        const errMsg = '文件 SHA-256 完整性校验失败，已清理损坏临时文件，请重新发送'
        this.upsert(
          {
            ...initial,
            status: 'error',
            transferredBytes: 0,
            updatedAt: Date.now(),
            error: errMsg
          },
          true
        )
        throw Object.assign(new Error(errMsg), { statusCode: 422 })
      }

      renameSync(partPath, fullPath)
      this.cleanupUploadSession(transferId, false)
      this.activeIds.delete(transferId)
      const finished: TransferItem = {
        ...initial,
        status: 'done',
        size: finalPartSize,
        transferredBytes: finalPartSize,
        updatedAt: Date.now(),
        error: undefined
      }
      this.upsert(finished, true)
      params.onProgress?.(finalPartSize, finalPartSize)
      return { item: finished, duplicate: false, sha256: actualSha256 }
    } catch (err: any) {
      this.activeIds.delete(transferId)
      // 若属于可续传的连接中断且有部分已落盘字节，保留 .part 供续传；否则清理
      const partExists = existsSync(partPath)
      const keptSize = partExists ? statSync(partPath).size : 0
      const keepForResume = Boolean(expectedSize > 0 && keptSize > 0 && keptSize < expectedSize && err?.statusCode !== 422)
      if (!keepForResume && err?.statusCode !== 422) {
        this.cleanupUploadSession(transferId, true)
      } else if (session) {
        session.receivedBytes = keptSize
        session.updatedAt = Date.now()
      }
      const message = err instanceof Error ? err.message : String(err)
      this.upsert(
        {
          ...initial,
          status: 'error',
          transferredBytes: keepForResume ? keptSize : transferred,
          updatedAt: Date.now(),
          error: message
        },
        true
      )
      throw err
    }
  }

  private cleanupUploadSession(transferId: string, deletePartFile: boolean): void {
    const sess = this.uploadSessions.get(transferId)
    if (!sess) return
    this.uploadSessions.delete(transferId)
    this.reservedPaths.delete(sess.fullPath.toLowerCase())
    if (deletePartFile) {
      try {
        if (existsSync(sess.partPath)) unlinkSync(sess.partPath)
      } catch {}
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
    this.emit(persist)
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
    this.cleanupUploadSession(id, true)
    if (this.items.length !== before) {
      this.save()
      this.emit(true)
      return true
    }
    return false
  }

  clearHistory(): void {
    this.items = this.items.filter((x) => this.activeIds.has(x.id))
    this.save()
    this.emit(true)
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
    this.emit(persist)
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
      const compact = this.items.slice(0, MAX_TRANSFER_HISTORY).map((x) => ({
        ...x,
        previewDataUrl: x.previewDataUrl && x.previewDataUrl.length <= 120_000 ? x.previewDataUrl : undefined
      }))
      const tmp = `${this.metaFile}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(compact, null, 2), 'utf8')
      renameSync(tmp, this.metaFile)
    } catch {
      /* 忽略写盘异常避免打断主流程 */
    }
  }

  private emit(force = false): void {
    const now = Date.now()
    if (!force && now - this.lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) return
    this.lastEmitAt = now
    this.opts.onStateChanged?.(this.getState())
  }
}
