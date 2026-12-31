// 万能剪贴板管理器：整合 SQLite 历史库、图片缓存、双向同步、暂停/黑名单/敏感过滤与全局快捷键
import { clipboard, ClipboardItem, dialog, globalShortcut, nativeImage, powerMonitor } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename } from 'node:path'
import { CLIPBOARD_IPC } from '../shared/lan-types'
import type { UniversalClipboardConfig } from '../shared/v050-types'
import {
  ClipboardHistoryDb,
  type ClipboardCacheStats,
  type ClipboardHistoryItem,
  type ClipboardQuery
} from './clipboard-db'
import { buildImageThumbnailDataUrl, PcClipboardWatcher, sha256Buf, sha256Text } from './lan/clipboard-watcher'
import type { LanBridgeServer } from './lan/server'
import { isClipboardBusy, pasteText } from './paste'
import { platform } from './platform'
import { getUniversalClipboardConfig, saveUniversalClipboardConfig } from './settings'
import { getHub, openHub } from './windows'

export interface UniversalClipboardController {
  start: () => void
  stop: () => void
  getConfig: () => UniversalClipboardConfig
  saveConfig: (patch: Partial<UniversalClipboardConfig>) => UniversalClipboardConfig
  pauseFor: (durationMs: number | 'forever') => UniversalClipboardConfig
  resume: () => UniversalClipboardConfig
  isPaused: () => boolean
  list: (q?: ClipboardQuery) => ClipboardHistoryItem[]
  stats: () => ClipboardCacheStats
  copyOnly: (id: string) => Promise<boolean>
  copyAndPaste: (id: string) => Promise<boolean>
  sendItemToPhone: (id: string) => Promise<{ ok: boolean; message: string }>
  sendCurrentClipboardToPhone: () => Promise<{ ok: boolean; message: string }>
  toggleFavorite: (id: string) => ClipboardHistoryItem | null
  togglePinned: (id: string) => ClipboardHistoryItem | null
  deleteIds: (ids: string[]) => number
  clearHistory: (keepFavorites?: boolean) => number
  cleanCache: (includeNonFavImages?: boolean) => { removedFiles: number; freedBytes: number }
  saveImageAs: (id: string) => Promise<{ ok: boolean; message: string }>
  readImageDataUrl: (id: string) => string | null
  onPhoneReceivedText: (text: string, deviceName: string) => void
  onPhoneReceivedImage: (filePath: string, deviceName: string) => void
  onConnectionChanged: (connected: boolean) => void
  suppressText: (text: string) => void
}

export function createUniversalClipboardController(deps: {
  dataDir: string
  getLanServer: () => LanBridgeServer | null
  onNotify?: (msg: string) => void
  onChanged?: () => void
}): UniversalClipboardController {
  const db = new ClipboardHistoryDb(deps.dataDir)
  let registeredShortcuts: string[] = []

  const isPaused = (): boolean => {
    const cfg = getUniversalClipboardConfig()
    if (cfg.pausedUntil === -1) return true
    if (cfg.pausedUntil > 0 && Date.now() < cfg.pausedUntil) return true
    if (cfg.pausedUntil > 0 && Date.now() >= cfg.pausedUntil) {
      saveUniversalClipboardConfig({ pausedUntil: 0 })
    }
    return false
  }

  const isBlacklisted = (appName: string): boolean => {
    const list = getUniversalClipboardConfig().blacklistApps
    const lower = appName.toLowerCase()
    return list.some((b) => {
      const clean = b.trim().toLowerCase()
      return clean && (lower === clean || lower.includes(clean))
    })
  }

  const emitChanged = () => {
    getHub()?.webContents.send(CLIPBOARD_IPC.changed)
    deps.onChanged?.()
  }

  const watcher = new PcClipboardWatcher({
    shouldRecordHistory: () => getUniversalClipboardConfig().historyEnabled,
    canAutoSync: () => {
      const cfg = getUniversalClipboardConfig()
      const srv = deps.getLanServer()
      return Boolean(cfg.syncPcToPhone && cfg.syncMode === 'auto' && srv?.isRunning && srv.isPhoneConnected)
    },
    isSuppressed: () => isClipboardBusy(),
    isPaused,
    isSensitiveFilterEnabled: () => getUniversalClipboardConfig().sensitiveFilterEnabled,
    getFrontAppName: async () => {
      const front = await platform.frontApp().catch(() => null)
      return front?.appName ?? null
    },
    isAppBlacklisted: isBlacklisted,
    onCaptured: (payload) => {
      const cfg = getUniversalClipboardConfig()
      const pcName = hostname()
      if (payload.kind === 'text' && payload.text) {
        if (cfg.historyEnabled) {
          db.recordText({
            text: payload.text,
            hash: payload.hash,
            sourceDevice: pcName,
            sourceApp: payload.sourceApp,
            origin: payload.shouldAutoSync ? 'pc_to_phone' : 'local'
          })
          db.prune({ maxItems: cfg.maxItems, retentionDays: cfg.retentionDays })
          emitChanged()
        }
        if (payload.shouldAutoSync) {
          try {
            deps.getLanServer()?.sendTransferTextToPhone(payload.text, 'clipboard')
          } catch {}
        }
      } else if (payload.kind === 'image' && payload.pngBuffer) {
        if (cfg.historyEnabled) {
          db.recordImage({
            pngBuffer: payload.pngBuffer,
            hash: payload.hash,
            thumbDataUrl: payload.previewDataUrl,
            sourceDevice: pcName,
            sourceApp: payload.sourceApp,
            origin: payload.shouldAutoSync ? 'pc_to_phone' : 'local'
          })
          db.prune({ maxItems: cfg.maxItems, retentionDays: cfg.retentionDays })
          emitChanged()
        }
        if (payload.shouldAutoSync) {
          try {
            deps.getLanServer()?.sendTransferClipboardImageToPhone(payload.pngBuffer, payload.previewDataUrl)
          } catch {}
        }
      }
    },
    onSensitiveSkipped: () => {
      // 日志绝不记录任何剪贴板内容，仅按需静默跳过
    }
  })

  const unregisterShortcuts = () => {
    for (const acc of registeredShortcuts) {
      try {
        globalShortcut.unregister(acc)
      } catch {}
    }
    registeredShortcuts = []
  }

  const registerShortcuts = () => {
    unregisterShortcuts()
    const cfg = getUniversalClipboardConfig()
    const openAcc = cfg.openPanelShortcut.trim()
    // 禁止绑定 Windows 系统占用的 Super+V / Win+V 冲突热键
    if (openAcc && !/^(super|meta|win)\+v$/i.test(openAcc)) {
      try {
        if (globalShortcut.register(openAcc, () => {
          openHub('clipboard')
          getHub()?.webContents.send(CLIPBOARD_IPC.openPanel)
        })) {
          registeredShortcuts.push(openAcc)
        }
      } catch {}
    }
    const sendAcc = cfg.quickSendShortcut.trim()
    if (sendAcc && sendAcc.toLowerCase() !== openAcc.toLowerCase() && !/^(super|meta|win)\+v$/i.test(sendAcc)) {
      try {
        if (globalShortcut.register(sendAcc, () => void sendCurrentClipboardToPhone())) {
          registeredShortcuts.push(sendAcc)
        }
      } catch {}
    }
  }

  const copyOnly = async (id: string): Promise<boolean> => {
    const item = db.getById(id)
    if (!item) return false
    if (item.kind === 'image' && item.imagePath && existsSync(item.imagePath)) {
      const buf = readFileSync(item.imagePath)
      watcher.suppressImageBuffer(buf)
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([buf], { type: 'image/png' }) })])
      return true
    }
    if (item.text !== null) {
      watcher.suppressText(item.text)
      clipboard.writeText(item.text)
      return true
    }
    return false
  }

  const copyAndPaste = async (id: string): Promise<boolean> => {
    const item = db.getById(id)
    if (!item) return false
    if (item.kind === 'image' && item.imagePath && existsSync(item.imagePath)) {
      await copyOnly(id)
      getHub()?.hide()
      await new Promise((r) => setTimeout(r, 120))
      platform.pressPaste()
      return true
    }
    if (item.text !== null) {
      watcher.suppressText(item.text)
      getHub()?.hide()
      await new Promise((r) => setTimeout(r, 120))
      await pasteText(item.text)
      return true
    }
    return false
  }

  const sendItemToPhone = async (id: string): Promise<{ ok: boolean; message: string }> => {
    const srv = deps.getLanServer()
    if (!srv?.isRunning || !srv.isPhoneConnected) {
      return { ok: false, message: '手机未连接，请先确保局域网接收器开启且手机在线' }
    }
    const item = db.getById(id)
    if (!item) return { ok: false, message: '找不到该剪贴板条目' }
    try {
      if (item.kind === 'image' && item.imagePath && existsSync(item.imagePath)) {
        const buf = readFileSync(item.imagePath)
        const thumb = item.thumbDataUrl || buildImageThumbnailDataUrl(buf)
        srv.sendTransferClipboardImageToPhone(buf, thumb)
        return { ok: true, message: '图片已发送到手机' }
      }
      if (item.text !== null) {
        // 支持手动重新发送相同内容（不拦截重复）
        srv.sendTransferTextToPhone(item.text, 'manual')
        return { ok: true, message: '内容已发送到手机' }
      }
      return { ok: false, message: '该条目无有效可发送内容' }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : '发送失败' }
    }
  }

  const sendCurrentClipboardToPhone = async (): Promise<{ ok: boolean; message: string }> => {
    const srv = deps.getLanServer()
    if (!srv?.isRunning || !srv.isPhoneConnected) {
      deps.onNotify?.('发送失败：手机尚未连接')
      return { ok: false, message: '手机未连接，无法发送当前剪贴板' }
    }
    try {
      const items = await clipboard.read().catch(() => [])
      for (const it of items) {
        const imgType = it.types.find((t) => /^image\/(png|jpeg|jpg|bmp|webp)$/i.test(t))
        if (!imgType) continue
        const blob = await it.getType(imgType).catch(() => null)
        if (!blob || !('arrayBuffer' in blob)) continue
        const raw = Buffer.from(await blob.arrayBuffer())
        if (!raw.length) continue
        const png = imgType.toLowerCase() === 'image/png' ? raw : nativeImage.createFromBuffer(raw).toPNG()
        const thumb = buildImageThumbnailDataUrl(png)
        srv.sendTransferClipboardImageToPhone(png, thumb)
        db.recordImage({
          pngBuffer: png,
          hash: sha256Buf(png),
          thumbDataUrl: thumb,
          sourceDevice: hostname(),
          origin: 'pc_to_phone'
        })
        emitChanged()
        deps.onNotify?.('当前剪贴板图片已发送到手机')
        return { ok: true, message: '当前剪贴板图片已发送到手机' }
      }
      const text = await clipboard.readText().catch(() => '')
      if (!text) return { ok: false, message: '当前剪贴板为空' }
      srv.sendTransferTextToPhone(text, 'manual')
      db.recordText({
        text,
        hash: sha256Text(text),
        sourceDevice: hostname(),
        origin: 'pc_to_phone'
      })
      emitChanged()
      deps.onNotify?.('当前剪贴板文字已发送到手机')
      return { ok: true, message: '当前剪贴板文字已发送到手机' }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : '读取当前剪贴板失败' }
    }
  }

  const onPowerResume = () => {
    // 休眠/解锁后刷新剪贴板基线与网络接口，防止休眠期间残留剪贴板误推，并提升重连稳定性（风险 9）
    void watcher.resetBaseline()
    deps.getLanServer()?.refreshInterfaces()
  }

  return {
    start() {
      watcher.start()
      registerShortcuts()
      try {
        powerMonitor.on('resume', onPowerResume)
        powerMonitor.on('unlock-screen', onPowerResume)
      } catch {}
    },
    stop() {
      unregisterShortcuts()
      watcher.stop()
      try {
        powerMonitor.off('resume', onPowerResume)
        powerMonitor.off('unlock-screen', onPowerResume)
      } catch {}
      db.close()
    },
    getConfig: () => getUniversalClipboardConfig(),
    saveConfig(patch) {
      const next = saveUniversalClipboardConfig(patch)
      deps.getLanServer()?.setClipboardSyncEnabled(next.syncPcToPhone && next.syncMode === 'auto' && !isPaused())
      if (patch.openPanelShortcut !== undefined || patch.quickSendShortcut !== undefined) {
        registerShortcuts()
      }
      if (patch.maxItems !== undefined || patch.retentionDays !== undefined) {
        db.prune({ maxItems: next.maxItems, retentionDays: next.retentionDays })
      }
      emitChanged()
      return next
    },
    pauseFor(durationMs) {
      const until = durationMs === 'forever' ? -1 : Date.now() + durationMs
      const next = saveUniversalClipboardConfig({ pausedUntil: until })
      deps.getLanServer()?.setClipboardSyncEnabled(false)
      emitChanged()
      return next
    },
    resume() {
      const next = saveUniversalClipboardConfig({ pausedUntil: 0 })
      void watcher.resetBaseline()
      deps.getLanServer()?.setClipboardSyncEnabled(next.syncPcToPhone && next.syncMode === 'auto')
      emitChanged()
      return next
    },
    isPaused,
    list: (q) => db.list(q),
    stats: () => db.getCacheStats(),
    copyOnly,
    copyAndPaste,
    sendItemToPhone,
    sendCurrentClipboardToPhone,
    toggleFavorite(id) {
      const res = db.toggleFavorite(id)
      emitChanged()
      return res
    },
    togglePinned(id) {
      const res = db.togglePinned(id)
      emitChanged()
      return res
    },
    deleteIds(ids) {
      const n = db.deleteByIds(ids)
      if (n) emitChanged()
      return n
    },
    clearHistory(keepFavorites = true) {
      const n = db.clearHistory(keepFavorites)
      if (n) emitChanged()
      return n
    },
    cleanCache(includeNonFavImages = false) {
      const res = db.cleanImageCache(includeNonFavImages)
      emitChanged()
      return res
    },
    async saveImageAs(id) {
      const item = db.getById(id)
      if (!item?.imagePath || !existsSync(item.imagePath)) {
        return { ok: false, message: '图片缓存已不存在' }
      }
      const win = getHub()
      const opts = {
        title: '保存剪贴板图片',
        defaultPath: basename(item.imagePath),
        filters: [{ name: 'PNG 图片', extensions: ['png'] }]
      }
      const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
      if (res.canceled || !res.filePath) return { ok: true, message: '' }
      writeFileSync(res.filePath, readFileSync(item.imagePath))
      return { ok: true, message: '图片已保存' }
    },
    readImageDataUrl(id) {
      const item = db.getById(id)
      if (!item?.imagePath || !existsSync(item.imagePath)) return item?.thumbDataUrl ?? null
      try {
        const img = nativeImage.createFromPath(item.imagePath)
        if (img.isEmpty()) return item.thumbDataUrl ?? null
        const { width, height } = img.getSize()
        const scale = Math.min(1, 1600 / Math.max(width || 1, height || 1))
        const resized =
          scale < 1
            ? img.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) })
            : img
        return `data:image/png;base64,${resized.toPNG().toString('base64')}`
      } catch {
        return item.thumbDataUrl ?? null
      }
    },
    onPhoneReceivedText(text, deviceName) {
      const cfg = getUniversalClipboardConfig()
      watcher.suppressText(text)
      if (!cfg.syncPhoneToPc || isPaused()) return
      if (cfg.historyEnabled) {
        db.recordText({
          text,
          hash: sha256Text(text),
          sourceDevice: deviceName || 'Android 手机',
          origin: 'phone_to_pc'
        })
        db.prune({ maxItems: cfg.maxItems, retentionDays: cfg.retentionDays })
        emitChanged()
      }
    },
    onPhoneReceivedImage(filePath, deviceName) {
      const cfg = getUniversalClipboardConfig()
      if (!cfg.syncPhoneToPc || isPaused() || !existsSync(filePath)) return
      try {
        const buf = readFileSync(filePath)
        const png = /\.png$/i.test(filePath) ? buf : nativeImage.createFromBuffer(buf).toPNG()
        if (!png.length) return
        watcher.suppressImageBuffer(png)
        if (cfg.historyEnabled) {
          db.recordImage({
            pngBuffer: png,
            hash: sha256Buf(png),
            thumbDataUrl: buildImageThumbnailDataUrl(png),
            sourceDevice: deviceName || 'Android 手机',
            origin: 'phone_to_pc'
          })
          db.prune({ maxItems: cfg.maxItems, retentionDays: cfg.retentionDays })
          emitChanged()
        }
      } catch {}
    },
    onConnectionChanged(connected) {
      if (connected) {
        // 断线重连瞬间强制刷新剪贴板基线，严禁自动发送断线期间复制的内容！
        void watcher.resetBaseline()
      }
    },
    suppressText(text) {
      watcher.suppressText(text)
    }
  }
}
