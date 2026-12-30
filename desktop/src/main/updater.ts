// Saydra Link 独立应用内更新（HTTPS 发布源：https://github.com/wheux/saydra-link/releases）
// - Windows 安装版后台下载并校验，支持「重启更新」并保持原 D 盘安装路径；
// - 录音（本机/手机听写/电脑通用麦克风）或文件互传进行中自动延后安装，结束后再继续；
// - 便携模式（portable.flag）仅检查并提示前往 Release 页，避免破坏便携目录。
import { app } from 'electron'
import electronUpdater from 'electron-updater'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import type { UpdateState } from '../shared/hub'
import { releaseNoteLines } from './release-notes'

const { autoUpdater } = electronUpdater

export const RELEASES_URL = 'https://github.com/wheux/saydra-link/releases/latest'
const FIRST_CHECK_MS = 10_000
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000
const RETRY_AFTER_ERROR_MS = 30 * 60 * 1000

function isPortableBuild(): boolean {
  return app.isPackaged && existsSync(join(dirname(process.execPath), 'portable.flag'))
}

let state: UpdateState = { kind: 'idle' }
let started = false
let canInstallInPlace = false
let onChange: (s: UpdateState) => void = () => {}
let getBusyReason: () => string | null = () => null
let retryTimer: ReturnType<typeof setTimeout> | undefined
let deferredInstallRequested = false

function set(next: UpdateState): void {
  if (process.env.REA_UPDATE_URL) console.log('update:', JSON.stringify(next))
  state = next
  onChange(next)
}

export const getUpdateState = (): UpdateState => state

// REA_UPDATE_URL 可指向本地 HTTP/文件测试源，供离线自动化测试使用。
export function startUpdater(opts: {
  enabled: () => boolean
  onChange: (s: UpdateState) => void
  log: (line: string) => void
  getBusyReason?: () => string | null
}): void {
  const testUrl = process.env.REA_UPDATE_URL
  if (!app.isPackaged && !testUrl) return
  started = true
  onChange = opts.onChange
  getBusyReason = opts.getBusyReason ?? (() => null)
  const portable = isPortableBuild()
  canInstallInPlace = process.platform === 'win32' && !portable

  if (testUrl) {
    const config = join(app.getPath('userData'), 'app-update.yml')
    writeFileSync(config, `provider: generic\nurl: ${testUrl}\nupdaterCacheDirName: saydra-link-updatetest-updater\n`)
    autoUpdater.updateConfigPath = config
    autoUpdater.setFeedURL({ provider: 'generic', url: testUrl })
  }

  const ready = canInstallInPlace
    ? dropStaleBlockmap(testUrl ? 'saydra-link-updatetest-updater' : cacheDirName())
    : Promise.resolve()
  autoUpdater.autoDownload = canInstallInPlace
  // 退出时是否自动安装：仅安装版且非测试模式，并在没有录音/传输时由业务侧控制；设为 false 避免便携或忙碌时意外触发
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.logger = null

  autoUpdater.on('update-available', (info) => {
    const notes = releaseNoteLines(info.releaseNotes)
    if (canInstallInPlace) {
      set({ kind: 'downloading', version: info.version, notes, percent: 0 })
    } else {
      set({ kind: 'available', version: info.version, notes, portable })
    }
  })
  autoUpdater.on('update-not-available', () => set({ kind: 'latest' }))
  autoUpdater.on('download-progress', (p) => {
    const percent = Math.floor(p.percent)
    if (state.kind === 'downloading' && percent !== state.percent) set({ ...state, percent })
  })
  autoUpdater.on('update-downloaded', (info) => {
    const notes = releaseNoteLines(info.releaseNotes)
    const busyReason = getBusyReason()
    set({
      kind: 'ready',
      version: info.version,
      notes,
      deferredReason: busyReason ? `${busyReason}，已延后安装，结束后可一键更新` : undefined
    })
  })
  autoUpdater.on('error', (err) => {
    opts.log(`${state.kind}: ${String(err?.message ?? err).split('\n')[0].slice(0, 300)}`)
    set({ kind: 'error', message: errorMessage(err, state.kind === 'downloading') })
    clearTimeout(retryTimer)
    retryTimer = setTimeout(scheduled, RETRY_AFTER_ERROR_MS)
  })

  const scheduled = () => opts.enabled() && void ready.then(checkForUpdates)
  setTimeout(scheduled, FIRST_CHECK_MS)
  setInterval(scheduled, CHECK_EVERY_MS)
}

async function dropStaleBlockmap(dirName: string | null): Promise<void> {
  if (!dirName) return
  const dir = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), dirName)
  try {
    const map = JSON.parse(gunzipSync(await readFile(join(dir, 'current.blockmap'))).toString())
    const mapped = (map.files[0].sizes as number[]).reduce((a, b) => a + b, 0)
    if (mapped !== (await stat(join(dir, 'installer.exe'))).size) await rm(join(dir, 'current.blockmap'))
  } catch {
    // 尚无缓存时忽略
  }
}

function cacheDirName(): string | null {
  try {
    return /^updaterCacheDirName:\s*(\S+)/m.exec(readFileSync(join(process.resourcesPath, 'app-update.yml'), 'utf8'))?.[1] ?? null
  } catch {
    return null
  }
}

function errorMessage(err: unknown, downloading: boolean): string {
  const text = String((err as Error)?.message ?? err)
  if (/net::ERR_|ETIMEDOUT|ECONNRESET|ENOTFOUND|socket hang up/i.test(text))
    return downloading ? '下载中断，暂时无法连接 GitHub，稍后会自动重试' : '无法连接 GitHub，请检查网络或代理后重试'
  return downloading ? '更新包下载未完成，稍后会自动重试' : '暂时查不到新版本信息，稍后会自动再查'
}

export async function checkForUpdates(): Promise<void> {
  if (!started) {
    set({ kind: 'error', message: '当前为开发源码运行模式，请在安装版中检查更新' })
    return
  }
  if (['checking', 'downloading', 'ready', 'installing'].includes(state.kind)) return
  set({ kind: 'checking' })
  try {
    await autoUpdater.checkForUpdates()
  } catch {
    // 由 error 事件统一处理
  }
}

const INSTALL_AFTER_MS = 1200

/**
 * 执行「重启更新」：
 * - 若当前正在录音或传输文件，自动延后安装并更新状态提示，绝不中断用户操作；
 * - 待录音与传输全部结束调用 notifyUpdaterActivityIdle() 时自动触发安装。
 */
export function installUpdate(): { started: boolean; deferredReason?: string } {
  if (state.kind !== 'ready') return { started: false }
  const busyReason = getBusyReason()
  if (busyReason) {
    deferredInstallRequested = true
    const reason = `${busyReason}，已延后安装，将在结束后自动重启更新`
    set({ ...state, deferredReason: reason })
    return { started: false, deferredReason: reason }
  }
  deferredInstallRequested = false
  set({ kind: 'installing', version: state.version })
  setTimeout(() => autoUpdater.quitAndInstall(true, true), INSTALL_AFTER_MS)
  return { started: true }
}

/**
 * 当录音结束、通用麦克风停止或文件传输完成时由主进程调用：
 * - 若用户已点过「重启更新」且被延后，则此刻空闲立即执行；
 * - 若仅是下载完成时正好在忙，则清除忙碌提示，恢复正常就绪状态。
 */
export function notifyUpdaterActivityIdle(): void {
  if (state.kind !== 'ready') return
  const busyReason = getBusyReason()
  if (busyReason) return
  if (deferredInstallRequested) {
    deferredInstallRequested = false
    set({ kind: 'installing', version: state.version })
    setTimeout(() => autoUpdater.quitAndInstall(true, true), INSTALL_AFTER_MS)
  } else if (state.deferredReason) {
    set({ kind: 'ready', version: state.version, notes: state.notes, deferredReason: undefined })
  }
}
