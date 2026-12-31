// 桌面端万能剪贴板本地 SQLite 历史库 + 独立图片文件缓存（零 Electron 强依赖，可直接自动化测试）
// - 图片本体独立存盘在 clipboard-cache/，绝不把大图片塞进 JSON 或反复全量重写
// - 支持智能去重、分类（全部/文字/图片/链接/收藏）、关键词搜索、置顶/收藏/多选批量删除
// - 支持自定义容量上限与保存期限，自动清理过期/超容条目时严格保留收藏内容
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isUrlText } from '../shared/clipboard-privacy'
import type {
  ClipboardCacheStats,
  ClipboardCategory,
  ClipboardHistoryItem,
  ClipboardItemKind,
  ClipboardOrigin,
  ClipboardQuery
} from '../shared/v050-types'

export type {
  ClipboardCacheStats,
  ClipboardCategory,
  ClipboardHistoryItem,
  ClipboardItemKind,
  ClipboardOrigin,
  ClipboardQuery
}

const SCHEMA = `
create table if not exists clipboard_items (
  id text primary key,
  kind text not null,
  content_hash text not null,
  text text,
  image_path text,
  thumb_data_url text,
  mime_type text,
  size_bytes integer not null default 0,
  source_device text not null default '本机',
  source_app text,
  origin text not null default 'local',
  favorite integer not null default 0,
  pinned integer not null default 0,
  created_at integer not null,
  updated_at integer not null
);
create index if not exists idx_clip_hash on clipboard_items (content_hash);
create index if not exists idx_clip_sort on clipboard_items (pinned desc, updated_at desc);
create index if not exists idx_clip_kind on clipboard_items (kind, updated_at desc);
`

type Row = Record<string, any>

function rowToItem(r: Row): ClipboardHistoryItem {
  return {
    id: String(r.id),
    kind: r.kind as ClipboardItemKind,
    contentHash: String(r.content_hash),
    text: r.text ?? null,
    imagePath: r.image_path ?? null,
    thumbDataUrl: r.thumb_data_url ?? null,
    mimeType: r.mime_type ?? null,
    sizeBytes: Number(r.size_bytes ?? 0),
    sourceDevice: String(r.source_device ?? '本机'),
    sourceApp: r.source_app ?? null,
    origin: (r.origin ?? 'local') as ClipboardOrigin,
    favorite: Boolean(r.favorite),
    pinned: Boolean(r.pinned),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at)
  }
}

export class ClipboardHistoryDb {
  private readonly db: DatabaseSync
  private readonly cacheDir: string

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true })
    this.cacheDir = join(dataDir, 'clipboard-cache')
    mkdirSync(this.cacheDir, { recursive: true })
    this.db = new DatabaseSync(join(dataDir, 'clipboard-history.db'))
    this.db.exec('pragma journal_mode = wal')
    this.db.exec(SCHEMA)
  }

  close(): void {
    try {
      this.db.close()
    } catch {}
  }

  getCacheDir(): string {
    mkdirSync(this.cacheDir, { recursive: true })
    return this.cacheDir
  }

  /**
   * 写入一条文字或链接记录；相同 contentHash 智能去重并刷新到最新时间。
   */
  recordText(params: {
    text: string
    hash: string
    sourceDevice: string
    sourceApp?: string | null
    origin: ClipboardOrigin
    now?: number
  }): { item: ClipboardHistoryItem; deduplicated: boolean } {
    const now = params.now ?? Date.now()
    const kind: ClipboardItemKind = isUrlText(params.text) ? 'link' : 'text'
    const sizeBytes = Buffer.byteLength(params.text, 'utf8')

    const existing = this.db
      .prepare('select * from clipboard_items where content_hash = ? and kind in (\'text\', \'link\') limit 1')
      .get(params.hash) as Row | undefined

    if (existing) {
      this.db
        .prepare(
          'update clipboard_items set updated_at = ?, source_device = ?, source_app = coalesce(?, source_app), origin = ? where id = ?'
        )
        .run(now, params.sourceDevice, params.sourceApp ?? null, params.origin, existing.id)
      const updated = this.db.prepare('select * from clipboard_items where id = ?').get(existing.id) as Row
      return { item: rowToItem(updated), deduplicated: true }
    }

    const id = randomUUID()
    this.db
      .prepare(
        `insert into clipboard_items
          (id, kind, content_hash, text, image_path, thumb_data_url, mime_type, size_bytes, source_device, source_app, origin, favorite, pinned, created_at, updated_at)
         values (?, ?, ?, ?, null, null, 'text/plain', ?, ?, ?, ?, 0, 0, ?, ?)`
      )
      .run(id, kind, params.hash, params.text, sizeBytes, params.sourceDevice, params.sourceApp ?? null, params.origin, now, now)

    const inserted = this.db.prepare('select * from clipboard_items where id = ?').get(id) as Row
    return { item: rowToItem(inserted), deduplicated: false }
  }

  /**
   * 写入一条图片记录（原图 PNG 落盘到 clipboard-cache/，不污染数据库体积），支持按哈希去重。
   */
  recordImage(params: {
    pngBuffer: Buffer
    hash: string
    thumbDataUrl?: string | null
    sourceDevice: string
    sourceApp?: string | null
    origin: ClipboardOrigin
    mimeType?: string
    now?: number
  }): { item: ClipboardHistoryItem; deduplicated: boolean } {
    const now = params.now ?? Date.now()
    const existing = this.db
      .prepare('select * from clipboard_items where content_hash = ? and kind = \'image\' limit 1')
      .get(params.hash) as Row | undefined

    if (existing && existing.image_path && existsSync(String(existing.image_path))) {
      this.db
        .prepare(
          'update clipboard_items set updated_at = ?, source_device = ?, source_app = coalesce(?, source_app), origin = ?, thumb_data_url = coalesce(?, thumb_data_url) where id = ?'
        )
        .run(now, params.sourceDevice, params.sourceApp ?? null, params.origin, params.thumbDataUrl ?? null, existing.id)
      const updated = this.db.prepare('select * from clipboard_items where id = ?').get(existing.id) as Row
      return { item: rowToItem(updated), deduplicated: true }
    }

    const id = existing ? String(existing.id) : randomUUID()
    const imagePath = join(this.getCacheDir(), `${id}.png`)
    writeFileSync(imagePath, params.pngBuffer)
    const thumb = params.thumbDataUrl && params.thumbDataUrl.length <= 100_000 ? params.thumbDataUrl : null

    if (existing) {
      this.db
        .prepare(
          'update clipboard_items set image_path = ?, thumb_data_url = ?, size_bytes = ?, updated_at = ?, source_device = ?, origin = ? where id = ?'
        )
        .run(imagePath, thumb, params.pngBuffer.length, now, params.sourceDevice, params.origin, id)
    } else {
      this.db
        .prepare(
          `insert into clipboard_items
            (id, kind, content_hash, text, image_path, thumb_data_url, mime_type, size_bytes, source_device, source_app, origin, favorite, pinned, created_at, updated_at)
           values (?, 'image', ?, null, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
        )
        .run(
          id,
          params.hash,
          imagePath,
          thumb,
          params.mimeType || 'image/png',
          params.pngBuffer.length,
          params.sourceDevice,
          params.sourceApp ?? null,
          params.origin,
          now,
          now
        )
    }

    const saved = this.db.prepare('select * from clipboard_items where id = ?').get(id) as Row
    return { item: rowToItem(saved), deduplicated: Boolean(existing) }
  }

  getById(id: string): ClipboardHistoryItem | null {
    const r = this.db.prepare('select * from clipboard_items where id = ?').get(id) as Row | undefined
    return r ? rowToItem(r) : null
  }

  list(q: ClipboardQuery = {}): ClipboardHistoryItem[] {
    const where: string[] = []
    const params: any[] = []

    if (q.category === 'favorite') {
      where.push('favorite = 1')
    } else if (q.category && q.category !== 'all') {
      where.push('kind = ?')
      params.push(q.category)
    }

    const kw = q.search?.trim()
    if (kw) {
      where.push('(text like ? or source_device like ? or source_app like ?)')
      const pat = `%${kw}%`
      params.push(pat, pat, pat)
    }

    const sql =
      'select * from clipboard_items' +
      (where.length ? ` where ${where.join(' and ')}` : '') +
      ' order by pinned desc, updated_at desc limit ? offset ?'
    params.push(Math.min(500, Math.max(1, q.limit ?? 150)), Math.max(0, q.offset ?? 0))
    return (this.db.prepare(sql).all(...params) as Row[]).map(rowToItem)
  }

  toggleFavorite(id: string): ClipboardHistoryItem | null {
    this.db.prepare('update clipboard_items set favorite = case when favorite = 1 then 0 else 1 end where id = ?').run(id)
    return this.getById(id)
  }

  togglePinned(id: string): ClipboardHistoryItem | null {
    this.db.prepare('update clipboard_items set pinned = case when pinned = 1 then 0 else 1 end where id = ?').run(id)
    return this.getById(id)
  }

  deleteByIds(ids: readonly string[]): number {
    if (!ids.length) return 0
    let removed = 0
    for (const id of ids) {
      const row = this.db.prepare('select image_path from clipboard_items where id = ?').get(id) as Row | undefined
      if (!row) continue
      this.db.prepare('delete from clipboard_items where id = ?').run(id)
      removed++
      if (row.image_path) this.safeUnlink(String(row.image_path))
    }
    return removed
  }

  /**
   * 手动清空历史记录：默认保留收藏条目（keepFavorites=true），严格遵守「收藏内容不自动清理」。
   */
  clearHistory(keepFavorites = true): number {
    const sql = keepFavorites
      ? 'select id, image_path from clipboard_items where favorite = 0'
      : 'select id, image_path from clipboard_items'
    const rows = this.db.prepare(sql).all() as Row[]
    if (!rows.length) return 0
    this.db.exec(keepFavorites ? 'delete from clipboard_items where favorite = 0' : 'delete from clipboard_items')
    for (const r of rows) {
      if (r.image_path) this.safeUnlink(String(r.image_path))
    }
    return rows.length
  }

  /**
   * 按容量上限与保存期限自动清理旧历史：严格保留所有 favorite = 1 的收藏条目！
   */
  prune(opts: { maxItems: number; retentionDays: number; now?: number }): number {
    const now = opts.now ?? Date.now()
    let removed = 0

    // 1. 按保存期限清理（retentionDays <= 0 表示永久保留）
    if (opts.retentionDays > 0) {
      const cutoff = now - opts.retentionDays * 24 * 3600_000
      const expired = this.db
        .prepare('select id, image_path from clipboard_items where favorite = 0 and updated_at < ?')
        .all(cutoff) as Row[]
      if (expired.length) {
        this.db.prepare('delete from clipboard_items where favorite = 0 and updated_at < ?').run(cutoff)
        for (const r of expired) {
          if (r.image_path) this.safeUnlink(String(r.image_path))
        }
        removed += expired.length
      }
    }

    // 2. 按最大条数清理非收藏、非置顶的最旧条目
    const maxItems = Math.max(20, opts.maxItems)
    const nonFav = this.db
      .prepare('select id, image_path from clipboard_items where favorite = 0 order by pinned desc, updated_at desc')
      .all() as Row[]
    if (nonFav.length > maxItems) {
      const overflow = nonFav.slice(maxItems)
      const del = this.db.prepare('delete from clipboard_items where id = ?')
      for (const r of overflow) {
        del.run(r.id)
        if (r.image_path) this.safeUnlink(String(r.image_path))
      }
      removed += overflow.length
    }

    return removed
  }

  /**
   * 清理图片缓存目录中的孤立文件（或清理非收藏图片缓存）并返回释放字节数。
   */
  cleanImageCache(includeNonFavoriteImages = false): { removedFiles: number; freedBytes: number } {
    let removedFiles = 0
    let freedBytes = 0
    if (includeNonFavoriteImages) {
      const rows = this.db
        .prepare("select id, image_path from clipboard_items where kind = 'image' and favorite = 0")
        .all() as Row[]
      this.db.exec("delete from clipboard_items where kind = 'image' and favorite = 0")
      for (const r of rows) {
        if (r.image_path && existsSync(String(r.image_path))) {
          try {
            freedBytes += statSync(String(r.image_path)).size
          } catch {}
          this.safeUnlink(String(r.image_path))
          removedFiles++
        }
      }
    }

    // 清理孤立磁盘文件
    const referenced = new Set(
      (this.db.prepare('select image_path from clipboard_items where image_path is not null').all() as Row[])
        .map((r) => String(r.image_path).toLowerCase())
    )
    if (existsSync(this.cacheDir)) {
      for (const name of readdirSync(this.cacheDir)) {
        const full = join(this.cacheDir, name)
        if (!referenced.has(full.toLowerCase())) {
          try {
            freedBytes += statSync(full).size
            unlinkSync(full)
            removedFiles++
          } catch {}
        }
      }
    }
    return { removedFiles, freedBytes }
  }

  getCacheStats(): ClipboardCacheStats {
    const counts = this.db
      .prepare(
        `select
          count(*) as total,
          sum(case when favorite = 1 then 1 else 0 end) as favs,
          sum(case when kind = 'image' then 1 else 0 end) as imgs
        from clipboard_items`
      )
      .get() as Row
    let cacheBytes = 0
    if (existsSync(this.cacheDir)) {
      for (const name of readdirSync(this.cacheDir)) {
        try {
          cacheBytes += statSync(join(this.cacheDir, name)).size
        } catch {}
      }
    }
    return {
      totalCount: Number(counts?.total ?? 0),
      favoriteCount: Number(counts?.favs ?? 0),
      imageCount: Number(counts?.imgs ?? 0),
      cacheBytes,
      cacheDir: this.cacheDir
    }
  }

  private safeUnlink(p: string): void {
    try {
      if (existsSync(p)) unlinkSync(p)
    } catch {}
  }
}
