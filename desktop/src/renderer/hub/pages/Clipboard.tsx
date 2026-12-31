// 万能剪贴板独立管理页：双向同步开关、历史浏览/搜索/分类、收藏置顶、多选批量删除、
// 键盘选择粘贴与 Esc 关闭、鼠标右键操作、图片大图预览与保存、暂停同步、隐私黑名单与缓存清理。
import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import type {
  ClipboardCacheStats,
  ClipboardCategory,
  ClipboardHistoryItem,
  UniversalClipboardConfig
} from '../../../shared/v050-types'
import { Button, Confirm, Icon, IconButton, Modal, Segmented, Switch, Tabs, useToast } from '../ui'

const CATEGORIES: { value: ClipboardCategory; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'text', label: '文字' },
  { value: 'image', label: '图片' },
  { value: 'link', label: '链接' },
  { value: 'favorite', label: '收藏' }
]

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function fmtTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function originLabel(origin: ClipboardHistoryItem['origin']): string {
  if (origin === 'phone_to_pc') return '手机 → 电脑'
  if (origin === 'pc_to_phone') return '电脑 → 手机'
  return '本机复制'
}

export function Clipboard({ version }: { version: number }) {
  const toast = useToast()
  const [category, setCategory] = useState<ClipboardCategory>('all')
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<ClipboardHistoryItem[]>([])
  const [stats, setStats] = useState<ClipboardCacheStats | null>(null)
  const [cfg, setCfg] = useState<UniversalClipboardConfig | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [activeIndex, setActiveIndex] = useState(0)
  const [previewImg, setPreviewImg] = useState<{ id: string; url: string; device: string } | null>(null)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; item: ClipboardHistoryItem } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [clearConfirm, setClearConfirm] = useState(false)
  const [blacklistInput, setBlacklistInput] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)

  const reload = useCallback(async () => {
    const [list, st, config] = await Promise.all([
      window.rea.clipboardList({ category, search: query, limit: 300 }),
      window.rea.clipboardStats(),
      window.rea.clipboardGetConfig()
    ])
    setItems(list)
    setStats(st)
    setCfg(config)
    setActiveIndex((idx) => (list.length ? Math.min(idx, list.length - 1) : 0))
  }, [category, query])

  useEffect(() => {
    void reload()
  }, [reload, version])

  useEffect(() => {
    window.rea.onClipboardChanged(() => void reload())
    window.rea.onClipboardOpenPanel(() => {
      void reload()
      setTimeout(() => searchRef.current?.focus(), 40)
    })
  }, [reload])

  // 键盘导航：↑/↓ 切换、Enter 粘贴当前条目、Esc 关闭面板（无弹窗时）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (previewImg || settingsOpen || clearConfirm) return
      if (e.key === 'Escape') {
        if (contextMenu) {
          setContextMenu(null)
          return
        }
        if (query) {
          setQuery('')
          return
        }
        window.rea.clipboardClosePanel()
        return
      }
      if (!items.length) return
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setActiveIndex((i) => Math.min(items.length - 1, i + 1))
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setActiveIndex((i) => Math.max(0, i - 1))
      } else if (e.key === 'Enter' && !e.isComposing && document.activeElement?.tagName !== 'TEXTAREA') {
        const target = items[activeIndex]
        if (target) {
          e.preventDefault()
          void window.rea.clipboardCopyAndPaste(target.id)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [items, activeIndex, previewImg, settingsOpen, clearConfirm, contextMenu, query])

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [contextMenu])

  const updateCfg = async (patch: Partial<UniversalClipboardConfig>, tip?: string) => {
    const next = await window.rea.clipboardSaveConfig(patch)
    setCfg(next)
    if (tip) toast(tip)
  }

  const pause = async (durationMs: number | 'forever', label: string) => {
    const next = await window.rea.clipboardPauseSync(durationMs)
    setCfg(next)
    toast(`已暂停剪贴板同步：${label}`)
  }

  const resume = async () => {
    const next = await window.rea.clipboardResumeSync()
    setCfg(next)
    toast('已恢复剪贴板同步（断线/暂停期间内容不会补发）')
  }

  const isPaused = Boolean(cfg && (cfg.pausedUntil === -1 || (cfg.pausedUntil > 0 && Date.now() < cfg.pausedUntil)))
  const pauseText = !cfg || !isPaused
    ? ''
    : cfg.pausedUntil === -1
      ? '已暂停同步（手动恢复前不自动同步）'
      : `已暂停同步至 ${fmtTime(cfg.pausedUntil)}`

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const openImagePreview = async (item: ClipboardHistoryItem) => {
    const url = (await window.rea.clipboardReadImage(item.id)) || item.thumbDataUrl
    if (!url) return toast('图片预览不可用', 'err')
    setPreviewImg({ id: item.id, url, device: item.sourceDevice })
  }

  const sendCurrent = async () => {
    const res = await window.rea.clipboardSendCurrentToPhone()
    toast(res.message, res.ok ? 'ok' : 'err')
    void reload()
  }

  const addBlacklist = async () => {
    if (!cfg) return
    const val = blacklistInput.trim()
    if (!val) return
    if (cfg.blacklistApps.some((a) => a.toLowerCase() === val.toLowerCase())) {
      setBlacklistInput('')
      return
    }
    await updateCfg({ blacklistApps: [...cfg.blacklistApps, val] }, `已加入黑名单：${val}`)
    setBlacklistInput('')
  }

  return (
    <div class="page list-page">
      <div class="page-head">
        <h1 class="page-title">万能剪贴板</h1>
        <div class="page-actions">
          <Button variant="primary" size="sm" onClick={() => void sendCurrent()}>
            <Icon name="send" size={14} />
            发送当前剪贴板到手机
          </Button>
          <Button variant="outline" size="sm" onClick={() => setSettingsOpen(true)}>
            <Icon name="settings" size={14} />
            同步与隐私设置
          </Button>
        </div>
      </div>

      {/* 同步状态与快捷开关条 */}
      {cfg && (
        <div class="v05-card clip-status-bar">
          <div class="clip-status-row">
            <label class="clip-toggle">
              <span>电脑 → 手机</span>
              <Switch
                label="电脑同步到手机"
                checked={cfg.syncPcToPhone}
                onChange={(v) => void updateCfg({ syncPcToPhone: v }, v ? '已开启电脑→手机同步' : '已关闭电脑→手机同步')}
              />
            </label>
            <label class="clip-toggle">
              <span>手机 → 电脑</span>
              <Switch
                label="手机同步到电脑"
                checked={cfg.syncPhoneToPc}
                onChange={(v) => void updateCfg({ syncPhoneToPc: v }, v ? '已开启手机→电脑同步' : '已关闭手机→电脑同步')}
              />
            </label>
            <Segmented<'auto' | 'manual'>
              value={cfg.syncMode}
              onChange={(v) => void updateCfg({ syncMode: v }, v === 'auto' ? '已切换为自动同步' : '已切换为手动同步')}
              options={[
                { value: 'auto', label: '自动同步' },
                { value: 'manual', label: '手动同步' }
              ]}
            />
            <span class="spacer" />
            {isPaused ? (
              <Button variant="accent" size="sm" onClick={() => void resume()}>
                恢复同步
              </Button>
            ) : (
              <div class="clip-pause-group">
                <span class="muted-label">暂停：</span>
                <Button variant="ghost" size="sm" onClick={() => void pause(5 * 60_000, '5 分钟')}>5分</Button>
                <Button variant="ghost" size="sm" onClick={() => void pause(30 * 60_000, '30 分钟')}>30分</Button>
                <Button variant="ghost" size="sm" onClick={() => void pause(60 * 60_000, '1 小时')}>1小时</Button>
                <Button variant="ghost" size="sm" onClick={() => void pause('forever', '手动恢复前')}>暂停</Button>
              </div>
            )}
          </div>
          {isPaused && <div class="v05-banner warn">{pauseText}</div>}
          <div class="clip-meta-strip">
            <span>快捷键：呼出面板 <code>{cfg.openPanelShortcut}</code> · 快发剪贴板 <code>{cfg.quickSendShortcut}</code></span>
            {stats && (
              <span>
                历史 {stats.totalCount} 条（收藏 {stats.favoriteCount} 条） · 图片缓存 {fmtBytes(stats.cacheBytes)}
              </span>
            )}
          </div>
        </div>
      )}

      {/* 搜索、分类与多选栏 */}
      {selectedIds.size > 0 ? (
        <div class="selection-bar">
          <label class="checkbox">
            <input
              type="checkbox"
              checked={items.length > 0 && selectedIds.size === items.length}
              onChange={() =>
                setSelectedIds(selectedIds.size === items.length ? new Set() : new Set(items.map((x) => x.id)))
              }
            />
            全选
          </label>
          <span>已选择 {selectedIds.size} 条记录</span>
          <span class="spacer" />
          <Button variant="ghost" size="sm" onClick={() => setSelectedIds(new Set())}>取消选择</Button>
          <Button
            variant="danger"
            size="sm"
            onClick={async () => {
              const n = await window.rea.clipboardDeleteIds([...selectedIds])
              setSelectedIds(new Set())
              toast(`已删除 ${n} 条剪贴板历史`)
              void reload()
            }}
          >
            <Icon name="delete" size={14} />
            批量删除
          </Button>
        </div>
      ) : (
        <div class="dict-toolbar">
          <Tabs value={category} tabs={CATEGORIES} onChange={setCategory} />
          <label class="search">
            <Icon name="search" />
            <input
              ref={searchRef}
              value={query}
              placeholder="搜索历史（↑↓ 选择，Enter 粘贴，Esc 关闭）"
              onInput={(e) => setQuery(e.currentTarget.value)}
            />
            {query && <IconButton icon="close" label="清除" size={14} onClick={() => setQuery('')} />}
          </label>
        </div>
      )}

      {/* 历史列表 */}
      <div class="list-scroll">
        {!items.length ? (
          <div class="empty">
            <b>{query ? '未找到匹配的剪贴板记录' : '还没有剪贴板历史'}</b>
            <span>复制文字、链接或截图后将自动记录到本地数据库，不上传任何第三方服务器。</span>
          </div>
        ) : (
          <div class="clip-list">
            {items.map((item, idx) => (
              <div
                key={item.id}
                class={`clip-item${idx === activeIndex ? ' active' : ''}${selectedIds.has(item.id) ? ' selected' : ''}`}
                onClick={() => setActiveIndex(idx)}
                onDblClick={() => void window.rea.clipboardCopyAndPaste(item.id)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  setContextMenu({ x: e.clientX, y: e.clientY, item })
                }}
              >
                <label class="clip-check" onClick={(e) => e.stopPropagation()}>
                  <input type="checkbox" checked={selectedIds.has(item.id)} onChange={() => toggleSelect(item.id)} />
                </label>

                <div class="clip-body">
                  <div class="clip-top">
                    <span class={`v05-pill kind-${item.kind}`}>
                      {item.kind === 'image' ? '图片' : item.kind === 'link' ? '链接' : '文字'}
                    </span>
                    {item.pinned && <span class="v05-pill pin">置顶</span>}
                    {item.favorite && <span class="v05-pill fav">收藏</span>}
                    <span class="clip-meta">
                      {originLabel(item.origin)} · {item.sourceDevice}
                      {item.sourceApp ? ` (${item.sourceApp})` : ''} · {fmtTime(item.updatedAt)} · {fmtBytes(item.sizeBytes)}
                    </span>
                  </div>

                  {item.kind === 'image' ? (
                    <div class="clip-img-row" onClick={() => void openImagePreview(item)}>
                      {item.thumbDataUrl ? (
                        <img class="clip-thumb" src={item.thumbDataUrl} alt="剪贴板图片缩略图" />
                      ) : (
                        <div class="clip-thumb-placeholder">点击预览大图</div>
                      )}
                      <span class="clip-hint">点击查看大图，可保存至本地或发送到手机</span>
                    </div>
                  ) : (
                    <pre class="clip-text">{item.text ?? ''}</pre>
                  )}
                </div>

                <div class="clip-actions" onClick={(e) => e.stopPropagation()}>
                  <IconButton
                    icon="copy"
                    label="一键复制"
                    size={14}
                    onClick={async () => {
                      await window.rea.clipboardCopyOnly(item.id)
                      toast('已复制到剪贴板')
                    }}
                  />
                  <IconButton
                    icon="send"
                    label="发送到手机（支持手动重发相同内容）"
                    size={14}
                    onClick={async () => {
                      const res = await window.rea.clipboardSendToPhone(item.id)
                      toast(res.message, res.ok ? 'ok' : 'err')
                    }}
                  />
                  <IconButton
                    icon="star"
                    label={item.favorite ? '取消收藏' : '收藏（不自动清理）'}
                    size={14}
                    class={item.favorite ? 'is-on' : ''}
                    onClick={() => void window.rea.clipboardToggleFavorite(item.id).then(reload)}
                  />
                  <IconButton
                    icon="pin"
                    label={item.pinned ? '取消置顶' : '置顶'}
                    size={14}
                    class={item.pinned ? 'is-on' : ''}
                    onClick={() => void window.rea.clipboardTogglePinned(item.id).then(reload)}
                  />
                  {item.kind === 'image' && (
                    <IconButton
                      icon="download"
                      label="保存图片到本地"
                      size={14}
                      onClick={async () => {
                        const res = await window.rea.clipboardSaveImageAs(item.id)
                        if (res.message) toast(res.message, res.ok ? 'ok' : 'err')
                      }}
                    />
                  )}
                  <IconButton
                    icon="delete"
                    label="删除"
                    size={14}
                    onClick={async () => {
                      await window.rea.clipboardDeleteIds([item.id])
                      toast('已删除')
                      void reload()
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 鼠标右键菜单 */}
      {contextMenu && (
        <div class="clip-ctx-menu" style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}>
          <button type="button" onClick={() => void window.rea.clipboardCopyAndPaste(contextMenu.item.id)}>
            复制并粘贴到上一个窗口
          </button>
          <button
            type="button"
            onClick={async () => {
              await window.rea.clipboardCopyOnly(contextMenu.item.id)
              toast('已复制')
            }}
          >
            仅复制
          </button>
          <button
            type="button"
            onClick={async () => {
              const res = await window.rea.clipboardSendToPhone(contextMenu.item.id)
              toast(res.message, res.ok ? 'ok' : 'err')
            }}
          >
            发送到手机
          </button>
          <button type="button" onClick={() => void window.rea.clipboardTogglePinned(contextMenu.item.id).then(reload)}>
            {contextMenu.item.pinned ? '取消置顶' : '置顶'}
          </button>
          <button type="button" onClick={() => void window.rea.clipboardToggleFavorite(contextMenu.item.id).then(reload)}>
            {contextMenu.item.favorite ? '取消收藏' : '收藏'}
          </button>
          {contextMenu.item.kind === 'image' && (
            <button
              type="button"
              onClick={async () => {
                const res = await window.rea.clipboardSaveImageAs(contextMenu.item.id)
                if (res.message) toast(res.message, res.ok ? 'ok' : 'err')
              }}
            >
              另存图片...
            </button>
          )}
          <button
            type="button"
            class="danger"
            onClick={async () => {
              await window.rea.clipboardDeleteIds([contextMenu.item.id])
              void reload()
            }}
          >
            删除
          </button>
        </div>
      )}

      {/* 大图预览 */}
      <Modal
        open={Boolean(previewImg)}
        onClose={() => setPreviewImg(null)}
        title={`图片预览 · ${previewImg?.device ?? ''}`}
        width={680}
        footer={
          previewImg && (
            <>
              <Button
                variant="outline"
                onClick={async () => {
                  const res = await window.rea.clipboardSaveImageAs(previewImg.id)
                  if (res.message) toast(res.message, res.ok ? 'ok' : 'err')
                }}
              >
                保存到本地
              </Button>
              <Button
                variant="primary"
                onClick={async () => {
                  const res = await window.rea.clipboardSendToPhone(previewImg.id)
                  toast(res.message, res.ok ? 'ok' : 'err')
                }}
              >
                发送到手机
              </Button>
            </>
          )
        }
      >
        {previewImg && <img class="clip-preview-full" src={previewImg.url} alt="大图预览" />}
      </Modal>

      {/* 隐私、容量、快捷键与缓存清理设置 */}
      <Modal open={settingsOpen} onClose={() => setSettingsOpen(false)} title="万能剪贴板设置与隐私保护" width={540}>
        {cfg && (
          <div class="v05-form">
            <div class="v05-row">
              <div>
                <b>记录本地剪贴板历史</b>
                <p class="field-hint">仅保存在本机 SQLite 数据库，绝不上传第三方服务器。</p>
              </div>
              <Switch label="记录历史" checked={cfg.historyEnabled} onChange={(v) => void updateCfg({ historyEnabled: v })} />
            </div>

            <div class="v05-row">
              <div>
                <b>敏感内容自动过滤</b>
                <p class="field-hint">自动跳过验证码、密码、银行卡号、API Key 与系统敏感标记。提示：敏感信息识别无法保证 100% 准确，请配合密码管理器黑名单或暂停同步使用。</p>
              </div>
              <Switch
                label="敏感过滤"
                checked={cfg.sensitiveFilterEnabled}
                onChange={(v) => void updateCfg({ sensitiveFilterEnabled: v })}
              />
            </div>

            <div class="v05-row">
              <div>
                <b>全局快捷键（避免与 Win+V 冲突）</b>
                <p class="field-hint">使用 Electron 快捷键格式，例如 CommandOrControl+Alt+V</p>
              </div>
              <div class="v05-inline-inputs">
                <input
                  class="field"
                  value={cfg.openPanelShortcut}
                  placeholder="呼出面板快捷键"
                  onBlur={(e) => void updateCfg({ openPanelShortcut: e.currentTarget.value.trim() }, '面板快捷键已保存')}
                />
                <input
                  class="field"
                  value={cfg.quickSendShortcut}
                  placeholder="快发剪贴板快捷键"
                  onBlur={(e) => void updateCfg({ quickSendShortcut: e.currentTarget.value.trim() }, '快发快捷键已保存')}
                />
              </div>
            </div>

            <div class="v05-row">
              <div>
                <b>历史容量与保存期限</b>
                <p class="field-hint">收藏条目不受自动清理限制；保存期限填 0 表示永久。</p>
              </div>
              <div class="v05-inline-inputs">
                <input
                  class="field small"
                  type="number"
                  min={20}
                  max={5000}
                  value={cfg.maxItems}
                  onBlur={(e) => void updateCfg({ maxItems: Math.max(20, Number(e.currentTarget.value) || 500) })}
                />
                <span>条</span>
                <input
                  class="field small"
                  type="number"
                  min={0}
                  max={3650}
                  value={cfg.retentionDays}
                  onBlur={(e) => void updateCfg({ retentionDays: Math.max(0, Number(e.currentTarget.value) || 0) })}
                />
                <span>天</span>
              </div>
            </div>

            <div>
              <b>应用黑名单（以下前台应用中复制时不记录、不同步）</b>
              <div class="v05-tags">
                {cfg.blacklistApps.map((app) => (
                  <span class="v05-tag" key={app}>
                    {app}
                    <button
                      type="button"
                      onClick={() => void updateCfg({ blacklistApps: cfg.blacklistApps.filter((x) => x !== app) })}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <div class="v05-inline-inputs">
                <input
                  class="field"
                  value={blacklistInput}
                  placeholder="输入进程名，如 keepassxc.exe"
                  onInput={(e) => setBlacklistInput(e.currentTarget.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void addBlacklist()}
                />
                <Button variant="outline" size="sm" onClick={() => void addBlacklist()}>添加</Button>
              </div>
            </div>

            <div class="v05-row">
              <div>
                <b>缓存占用与历史清理</b>
                <p class="field-hint">
                  当前图片缓存 {stats ? fmtBytes(stats.cacheBytes) : '0 B'}（{stats?.imageCount ?? 0} 张图片，共 {stats?.totalCount ?? 0} 条记录）。
                </p>
              </div>
              <div class="v05-inline-inputs">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    const res = await window.rea.clipboardCleanCache(true)
                    toast(`已清理 ${res.removedFiles} 个非收藏缓存图片，释放 ${fmtBytes(res.freedBytes)}`)
                    void reload()
                  }}
                >
                  清理非收藏图片缓存
                </Button>
                <Button variant="danger" size="sm" onClick={() => setClearConfirm(true)}>
                  清空历史（保留收藏）
                </Button>
              </div>
            </div>
          </div>
        )}
      </Modal>

      <Confirm
        open={clearConfirm}
        title="清空非收藏的剪贴板历史？"
        description="已收藏的剪贴板条目会被安全保留，其余文字和图片缓存将被永久删除。"
        confirmText="确认清空"
        onConfirm={async () => {
          const n = await window.rea.clipboardClearHistory(true)
          setClearConfirm(false)
          toast(`已清空 ${n} 条非收藏历史`)
          void reload()
        }}
        onClose={() => setClearConfirm(false)}
      />
    </div>
  )
}
