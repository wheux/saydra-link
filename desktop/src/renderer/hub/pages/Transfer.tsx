// 「剪贴板与互传」主页面：电脑 ⇄ 手机剪贴板同步（文字/截图）与双向文件传输（图片/PDF/ZIP/通用文件）
import { useEffect, useState } from 'preact/hooks'
import type { LanStatus, TransferItem, TransferState } from '../../../shared/lan-types'
import { Button, Icon, Modal, Switch, Tabs, useToast } from '../ui'

type FilterTab = 'all' | 'pc_to_phone' | 'phone_to_pc'

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatTime(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

function kindBadge(item: TransferItem): string {
  if (item.kind === 'text') return item.source === 'clipboard' ? '剪贴板文字' : '文字'
  if (item.kind === 'image') return item.source === 'clipboard' ? '电脑截图' : '图片'
  const name = (item.fileName || '').toLowerCase()
  if (name.endsWith('.pdf')) return 'PDF'
  if (name.endsWith('.zip') || name.endsWith('.7z') || name.endsWith('.rar')) return '压缩包'
  return '文件'
}

export function Transfer({
  version,
  onOpenSettings
}: {
  version: number
  onOpenSettings: () => void
}) {
  const toast = useToast()
  const [lan, setLan] = useState<LanStatus | null>(null)
  const [state, setState] = useState<TransferState | null>(null)
  const [filter, setFilter] = useState<FilterTab>('all')
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [previewImg, setPreviewImg] = useState<{ title: string; url: string } | null>(null)

  useEffect(() => {
    void window.rea.lanGetStatus().then((s) => s && setLan(s))
    void window.rea.transferGetState().then((s) => s && setState(s))
    window.rea.onLanStatus(setLan)
    window.rea.onTransferState(setState)
  }, [version])

  const connected = lan?.connectedDevice ?? null
  const running = Boolean(lan?.running)
  const syncOn = Boolean(state?.clipboardSyncEnabled)

  const toggleSync = async (next: boolean) => {
    try {
      const updated = await window.rea.transferSetClipboardSync(next)
      if (updated) setState(updated)
      toast(next ? '已开启电脑剪贴板 → 手机同步' : '已关闭电脑剪贴板同步')
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    }
  }

  const sendText = async () => {
    if (!draft.trim()) return
    setSending(true)
    try {
      await window.rea.transferSendText(draft)
      setDraft('')
      toast('文字已发送到手机')
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    } finally {
      setSending(false)
    }
  }

  const pickFiles = async () => {
    try {
      const sent = await window.rea.transferPickAndSendFiles()
      if (sent.length) toast(`已发起发送 ${sent.length} 个文件到手机`)
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    }
  }

  const onDropFiles = async (e: DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    const files = Array.from(e.dataTransfer?.files ?? [])
    const paths = files
      .map((f) => (f as File & { path?: string }).path)
      .filter((p): p is string => Boolean(p))
    if (!paths.length) return
    try {
      const sent = await window.rea.transferSendFiles(paths)
      if (sent.length) toast(`已发起发送 ${sent.length} 个文件到手机`)
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err))
    }
  }

  const copyText = async (item: TransferItem) => {
    if (!item.text) return
    await window.rea.transferCopyItemText(item.text)
    setCopiedId(item.id)
    toast('已复制到电脑剪贴板')
    setTimeout(() => setCopiedId((cur) => (cur === item.id ? null : cur)), 1500)
  }

  const retryItem = async (id: string) => {
    try {
      await window.rea.transferRetryItem(id)
      toast('已重新发送给手机')
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    }
  }

  const openPreview = async (item: TransferItem) => {
    const url = (await window.rea.transferReadImagePreview(item.id)) || item.previewDataUrl
    if (!url) return toast('图片预览不可用，请点击「打开」查看')
    setPreviewImg({ title: item.fileName || '图片预览', url })
  }

  const openFile = async (id: string) => {
    const res = await window.rea.transferOpenFile(id)
    if (!res.ok && res.message) toast(res.message)
  }

  const revealFile = async (id: string) => {
    const res = await window.rea.transferRevealFile(id)
    if (!res.ok && res.message) toast(res.message)
  }

  const chooseReceiveDir = async () => {
    const res = await window.rea.transferChooseReceiveDir()
    if (!res.ok) {
      toast(res.message || '更改保存位置失败')
      return
    }
    if (!res.canceled && res.state) {
      setState(res.state)
      toast(`新收到的文件将保存到：${res.state.receiveDir}`)
    }
  }

  const resetReceiveDir = async () => {
    const updated = await window.rea.transferResetReceiveDir()
    if (updated) {
      setState(updated)
      toast(`已恢复默认保存目录：${updated.receiveDir}`)
    }
  }

  const isCustomReceiveDir = Boolean(
    state?.receiveDir &&
      state?.defaultReceiveDir &&
      state.receiveDir.toLowerCase() !== state.defaultReceiveDir.toLowerCase()
  )

  const items = (state?.items ?? []).filter((it) => filter === 'all' || it.direction === filter)

  return (
    <div
      class={`list-page transfer-page${dragOver ? ' drag-over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => void onDropFiles(e)}
    >
      <div class="transfer-head">
        <div>
          <h1 class="page-title">剪贴板与互传</h1>
          <p class="transfer-sub">
            复用当前局域网配对（TLS 1.3 加密 · 仅已配对设备可互传 · 同名文件自动编号不覆盖）
          </p>
        </div>
        <div class="transfer-head-actions">
          <Button variant="outline" size="sm" onClick={() => void chooseReceiveDir()}>
            <Icon name="edit" size={14} />
            <span>更改保存位置</span>
          </Button>
          <Button variant="outline" size="sm" onClick={() => void window.rea.transferOpenReceiveDir()}>
            <Icon name="folder" size={14} />
            <span>打开接收目录</span>
          </Button>
          <Button variant="primary" size="sm" disabled={!connected} onClick={() => void pickFiles()}>
            <Icon name="upload" size={14} />
            <span>发送文件给手机</span>
          </Button>
        </div>
      </div>

      {/* 连接状态与剪贴板同步开关 */}
      <div class="transfer-banner">
        <div class="transfer-conn">
          <span class={`phone-dot${connected ? ' on' : running ? ' ready' : ''}`} />
          <div>
            <b>
              {!running
                ? '局域网接收器未开启'
                : connected
                  ? `已连接手机：${connected.name}`
                  : '等待已配对手机连接…'}
            </b>
            <small>
              {!running
                ? `保存位置：${state?.receiveDir || '下载/SaydraLink'} · 请先在「设置 → 音频」开启局域网接收器`
                : connected
                  ? `保存位置：${state?.receiveDir || '下载/SaydraLink'} · 支持拖拽图片 / PDF / ZIP 到此页发送`
                  : `保存位置：${state?.receiveDir || '下载/SaydraLink'} · 手机打开 Saydra Link 后会自动重连`}
              {isCustomReceiveDir && (
                <>
                  {' '}
                  <button type="button" class="link-btn" onClick={() => void resetReceiveDir()}>
                    恢复默认
                  </button>
                </>
              )}
            </small>
          </div>
        </div>
        <div class="transfer-sync-ctrl">
          {!running && (
            <Button variant="outline" size="sm" onClick={onOpenSettings}>
              去设置开启
            </Button>
          )}
          <label class="transfer-sync-label">
            <span>同步电脑剪贴板到手机（文字 / 截图）</span>
            <Switch
              label="同步电脑剪贴板到手机"
              checked={syncOn}
              onChange={(v) => void toggleSync(v)}
            />
          </label>
        </div>
      </div>

      {/* 快捷发文字到手机 */}
      <div class="transfer-compose">
        <textarea
          class="field transfer-input"
          rows={2}
          value={draft}
          placeholder={connected ? '也可以在这里直接输入或粘贴文字发送给手机（Ctrl+Enter 发送）…' : '连接手机后即可互传文字、截图与文件'}
          onInput={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && connected && draft.trim()) {
              e.preventDefault()
              void sendText()
            }
          }}
        />
        <Button
          variant="primary"
          size="sm"
          loading={sending}
          disabled={!connected || !draft.trim()}
          onClick={() => void sendText()}
        >
          发送到手机
        </Button>
      </div>

      {/* 筛选与清理栏 */}
      <div class="transfer-toolbar">
        <Tabs<FilterTab>
          value={filter}
          onChange={setFilter}
          tabs={[
            { value: 'all', label: `全部 (${state?.items.length ?? 0})` },
            { value: 'pc_to_phone', label: '电脑 → 手机' },
            { value: 'phone_to_pc', label: '手机 → 电脑' }
          ]}
        />
        {(state?.items.length ?? 0) > 0 && (
          <Button variant="ghost" size="sm" onClick={() => void window.rea.transferClearItems()}>
            清空记录
          </Button>
        )}
      </div>

      {/* 互传记录列表 */}
      <div class="list-scroll">
        {items.length === 0 ? (
          <div class="transfer-empty">
            <p>暂无互传记录</p>
            <small>
              开启上方「同步电脑剪贴板到手机」后，电脑复制文字或截图会自动传到手机；手机端也可点「从剪贴板发送」或用系统「分享 → Saydra Link」传图片/PDF/ZIP 到电脑。
            </small>
          </div>
        ) : (
          <div class="transfer-list">
            {items.map((item) => {
              const pct =
                item.size && item.size > 0
                  ? Math.min(100, Math.round(((item.transferredBytes ?? 0) / item.size) * 100))
                  : item.status === 'done'
                    ? 100
                    : 0
              const isPcToPhone = item.direction === 'pc_to_phone'
              return (
                <div class={`transfer-card${item.status === 'error' ? ' is-error' : ''}`} key={item.id}>
                  <div class="transfer-card-head">
                    <div class="transfer-badges">
                      <span class={`t-badge ${isPcToPhone ? 'dir-out' : 'dir-in'}`}>
                        {isPcToPhone ? '电脑 → 手机' : '手机 → 电脑'}
                      </span>
                      <span class="t-badge kind">{kindBadge(item)}</span>
                      {item.status === 'done' && <span class="t-badge ok">已完成</span>}
                      {item.status === 'pending' && <span class="t-badge wait">等待手机接收…</span>}
                      {item.status === 'transferring' && <span class="t-badge prog">传输中 {pct}%</span>}
                      {item.status === 'error' && <span class="t-badge err">失败</span>}
                    </div>
                    <span class="transfer-time">{formatTime(item.createdAt)}</span>
                  </div>

                  {item.kind === 'text' ? (
                    <div class="transfer-text-body">{item.text}</div>
                  ) : (
                    <div class="transfer-file-row">
                      {item.kind === 'image' && item.previewDataUrl && (
                        <img
                          class="transfer-thumb"
                          src={item.previewDataUrl}
                          alt={item.fileName || '图片'}
                          onClick={() => void openPreview(item)}
                        />
                      )}
                      <div class="transfer-file-meta">
                        <b class="transfer-file-name">{item.fileName || '未命名文件'}</b>
                        <small>
                          {formatBytes(item.size)}
                          {item.status === 'transferring' ? ` · 已传 ${formatBytes(item.transferredBytes)} (${pct}%)` : ''}
                          {item.localPath && !isPcToPhone && item.status === 'done' ? ` · 已保存` : ''}
                        </small>
                        {(item.status === 'transferring' || item.status === 'pending') && (
                          <div class="transfer-progress">
                            <i style={{ width: `${Math.max(4, pct)}%` }} />
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {item.error && <div class="transfer-err">{item.error}</div>}

                  <div class="transfer-card-actions">
                    {item.kind === 'text' && item.text && (
                      <Button variant="outline" size="sm" onClick={() => void copyText(item)}>
                        <Icon name="copy" size={14} />
                        <span>{copiedId === item.id ? '已复制' : '一键复制'}</span>
                      </Button>
                    )}
                    {item.kind === 'image' && item.status === 'done' && (
                      <Button variant="outline" size="sm" onClick={() => void openPreview(item)}>
                        预览大图
                      </Button>
                    )}
                    {item.kind !== 'text' && item.localPath && (item.status === 'done' || isPcToPhone) && (
                      <>
                        <Button variant="outline" size="sm" onClick={() => void openFile(item.id)}>
                          打开
                        </Button>
                        <Button variant="outline" size="sm" onClick={() => void revealFile(item.id)}>
                          定位文件
                        </Button>
                      </>
                    )}
                    {isPcToPhone && (item.status === 'error' || item.status === 'pending') && (
                      <Button variant="primary" size="sm" disabled={!connected} onClick={() => void retryItem(item.id)}>
                        <Icon name="retry" size={14} />
                        <span>重试发送</span>
                      </Button>
                    )}
                    <Button variant="ghost" size="sm" onClick={() => void window.rea.transferDeleteItem(item.id)}>
                      删除
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <Modal
        open={Boolean(previewImg)}
        onClose={() => setPreviewImg(null)}
        title={previewImg?.title || '图片预览'}
        width={680}
      >
        {previewImg && <img class="transfer-preview-full" src={previewImg.url} alt={previewImg.title} />}
      </Modal>
    </div>
  )
}
