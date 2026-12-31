package com.saydralink.app.data

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import java.io.File
import java.security.MessageDigest
import java.util.UUID

enum class ClipboardCategory(val label: String) {
    ALL("全部"),
    TEXT("文字"),
    IMAGE("图片"),
    LINK("链接"),
    FAVORITE("收藏")
}

data class ClipboardEntry(
    val id: String,
    val kind: String, // text / image / link
    val contentHash: String,
    val text: String? = null,
    val imagePath: String? = null,
    val mimeType: String? = null,
    val sizeBytes: Long = 0L,
    val sourceDevice: String = "本机",
    val origin: String = "local", // local / pc_to_phone / phone_to_pc
    val favorite: Boolean = false,
    val pinned: Boolean = false,
    val createdAt: Long = System.currentTimeMillis(),
    val updatedAt: Long = System.currentTimeMillis()
)

data class ClipboardCacheStats(
    val totalCount: Int,
    val favoriteCount: Int,
    val imageCount: Int,
    val cacheBytes: Long
)

/**
 * Android 万能剪贴板本地 SQLite 历史库 + 独立图片文件缓存：
 * - 绝不把大量图片或完整历史写入 SharedPreferences
 * - 支持关键词搜索、5 分类、收藏/置顶、多选批量删除、相同内容智能去重
 * - 支持自定义容量上限与保存期限，自动淘汰时严格保留收藏条目
 */
class ClipboardDbHelper(context: Context) : SQLiteOpenHelper(context, "saydra_clipboard.db", null, 1) {
    val imageCacheDir: File = File(context.filesDir, "clipboard_cache").apply { mkdirs() }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS clipboard_items (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                content_hash TEXT NOT NULL,
                text TEXT,
                image_path TEXT,
                mime_type TEXT,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                source_device TEXT NOT NULL DEFAULT '本机',
                origin TEXT NOT NULL DEFAULT 'local',
                favorite INTEGER NOT NULL DEFAULT 0,
                pinned INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_clip_hash ON clipboard_items(content_hash)")
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_clip_sort ON clipboard_items(pinned DESC, updated_at DESC)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    @Synchronized
    fun recordText(
        text: String,
        sourceDevice: String,
        origin: String,
        maxItems: Int = 500,
        retentionDays: Int = 30
    ): ClipboardEntry {
        val now = System.currentTimeMillis()
        val hash = sha256(text.toByteArray(Charsets.UTF_8))
        val kind = if (ClipboardPrivacy.isUrl(text)) "link" else "text"
        val db = writableDatabase

        findByHash(db, hash)?.let { existing ->
            val cv = ContentValues().apply {
                put("updated_at", now)
                put("source_device", sourceDevice)
                put("origin", origin)
            }
            db.update("clipboard_items", cv, "id = ?", arrayOf(existing.id))
            pruneInternal(db, maxItems, retentionDays)
            return existing.copy(updatedAt = now, sourceDevice = sourceDevice, origin = origin)
        }

        val entry = ClipboardEntry(
            id = UUID.randomUUID().toString(),
            kind = kind,
            contentHash = hash,
            text = text,
            mimeType = "text/plain",
            sizeBytes = text.toByteArray(Charsets.UTF_8).size.toLong(),
            sourceDevice = sourceDevice,
            origin = origin,
            createdAt = now,
            updatedAt = now
        )
        db.insert("clipboard_items", null, entry.toValues())
        pruneInternal(db, maxItems, retentionDays)
        return entry
    }

    @Synchronized
    fun recordImageFile(
        sourceFile: File,
        mimeType: String?,
        sourceDevice: String,
        origin: String,
        maxItems: Int = 500,
        retentionDays: Int = 30
    ): ClipboardEntry? {
        if (!sourceFile.exists() || sourceFile.length() <= 0L) return null
        val bytes = runCatching { sourceFile.readBytes() }.getOrNull() ?: return null
        val hash = sha256(bytes)
        val now = System.currentTimeMillis()
        val db = writableDatabase

        findByHash(db, hash)?.let { existing ->
            val cv = ContentValues().apply {
                put("updated_at", now)
                put("source_device", sourceDevice)
                put("origin", origin)
            }
            db.update("clipboard_items", cv, "id = ?", arrayOf(existing.id))
            pruneInternal(db, maxItems, retentionDays)
            return existing.copy(updatedAt = now, sourceDevice = sourceDevice, origin = origin)
        }

        val ext = sourceFile.extension.ifBlank { "png" }.lowercase()
        val cachedFile = File(imageCacheDir, "${hash.take(24)}.$ext")
        if (!cachedFile.exists()) {
            runCatching { cachedFile.writeBytes(bytes) }
        }
        val entry = ClipboardEntry(
            id = UUID.randomUUID().toString(),
            kind = "image",
            contentHash = hash,
            imagePath = cachedFile.absolutePath,
            mimeType = mimeType ?: "image/png",
            sizeBytes = cachedFile.length(),
            sourceDevice = sourceDevice,
            origin = origin,
            createdAt = now,
            updatedAt = now
        )
        db.insert("clipboard_items", null, entry.toValues())
        pruneInternal(db, maxItems, retentionDays)
        return entry
    }

    @Synchronized
    fun query(category: ClipboardCategory = ClipboardCategory.ALL, search: String = "", limit: Int = 200): List<ClipboardEntry> {
        val where = mutableListOf<String>()
        val args = mutableListOf<String>()
        when (category) {
            ClipboardCategory.TEXT -> where.add("kind = 'text'")
            ClipboardCategory.IMAGE -> where.add("kind = 'image'")
            ClipboardCategory.LINK -> where.add("kind = 'link'")
            ClipboardCategory.FAVORITE -> where.add("favorite = 1")
            ClipboardCategory.ALL -> Unit
        }
        val q = search.trim()
        if (q.isNotEmpty()) {
            where.add("(text LIKE ? OR source_device LIKE ?)")
            args.add("%$q%")
            args.add("%$q%")
        }
        val whereSql = if (where.isEmpty()) null else where.joinToString(" AND ")
        val list = mutableListOf<ClipboardEntry>()
        readableDatabase.query(
            "clipboard_items",
            null,
            whereSql,
            if (args.isEmpty()) null else args.toTypedArray(),
            null,
            null,
            "pinned DESC, updated_at DESC",
            limit.coerceIn(1, 500).toString()
        ).use { c ->
            while (c.moveToNext()) {
                list.add(readCursor(c))
            }
        }
        return list
    }

    @Synchronized
    fun latestFromPc(): ClipboardEntry? {
        readableDatabase.query(
            "clipboard_items",
            null,
            "origin = 'pc_to_phone' AND text IS NOT NULL",
            null,
            null,
            null,
            "updated_at DESC",
            "1"
        ).use { c ->
            return if (c.moveToFirst()) readCursor(c) else null
        }
    }

    @Synchronized
    fun toggleFavorite(id: String) {
        writableDatabase.execSQL(
            "UPDATE clipboard_items SET favorite = CASE WHEN favorite = 1 THEN 0 ELSE 1 END WHERE id = ?",
            arrayOf(id)
        )
    }

    @Synchronized
    fun togglePinned(id: String) {
        writableDatabase.execSQL(
            "UPDATE clipboard_items SET pinned = CASE WHEN pinned = 1 THEN 0 ELSE 1 END WHERE id = ?",
            arrayOf(id)
        )
    }

    @Synchronized
    fun deleteIds(ids: Collection<String>): Int {
        if (ids.isEmpty()) return 0
        val db = writableDatabase
        val pathsToCheck = mutableListOf<String>()
        var deleted = 0
        for (id in ids) {
            db.query("clipboard_items", arrayOf("image_path"), "id = ?", arrayOf(id), null, null, null).use { c ->
                if (c.moveToFirst()) {
                    c.getString(0)?.takeIf { it.isNotBlank() }?.let { pathsToCheck.add(it) }
                }
            }
            deleted += db.delete("clipboard_items", "id = ?", arrayOf(id))
        }
        cleanupUnreferencedFiles(db, pathsToCheck)
        return deleted
    }

    @Synchronized
    fun clearHistory(keepFavorites: Boolean = true): Int {
        val db = writableDatabase
        val where = if (keepFavorites) "favorite = 0" else null
        val n = db.delete("clipboard_items", where, null)
        cleanOrphanCacheFiles(db)
        return n
    }

    @Synchronized
    fun cleanCache(includeNonFavImages: Boolean = true): Pair<Int, Long> {
        val db = writableDatabase
        if (includeNonFavImages) {
            db.delete("clipboard_items", "kind = 'image' AND favorite = 0", null)
        }
        return cleanOrphanCacheFiles(db)
    }

    @Synchronized
    fun prune(maxItems: Int, retentionDays: Int) {
        pruneInternal(writableDatabase, maxItems, retentionDays)
    }

    @Synchronized
    fun getStats(): ClipboardCacheStats {
        val db = readableDatabase
        var total = 0
        var fav = 0
        var img = 0
        db.rawQuery(
            "SELECT COUNT(*), SUM(CASE WHEN favorite=1 THEN 1 ELSE 0 END), SUM(CASE WHEN kind='image' THEN 1 ELSE 0 END) FROM clipboard_items",
            null
        ).use { c ->
            if (c.moveToFirst()) {
                total = c.getInt(0)
                fav = c.getInt(1)
                img = c.getInt(2)
            }
        }
        val cacheBytes = imageCacheDir.listFiles()?.sumOf { it.length() } ?: 0L
        return ClipboardCacheStats(total, fav, img, cacheBytes)
    }

    private fun pruneInternal(db: SQLiteDatabase, maxItems: Int, retentionDays: Int) {
        if (retentionDays > 0) {
            val cutoff = System.currentTimeMillis() - retentionDays.toLong() * 86_400_000L
            db.delete("clipboard_items", "favorite = 0 AND updated_at < ?", arrayOf(cutoff.toString()))
        }
        val cap = maxItems.coerceAtLeast(20)
        val nonFavIds = mutableListOf<String>()
        db.query(
            "clipboard_items",
            arrayOf("id"),
            "favorite = 0",
            null,
            null,
            null,
            "pinned DESC, updated_at DESC"
        ).use { c ->
            while (c.moveToNext()) nonFavIds.add(c.getString(0))
        }
        if (nonFavIds.size > cap) {
            for (id in nonFavIds.drop(cap)) {
                db.delete("clipboard_items", "id = ?", arrayOf(id))
            }
        }
        cleanOrphanCacheFiles(db)
    }

    private fun cleanupUnreferencedFiles(db: SQLiteDatabase, paths: List<String>) {
        for (p in paths.distinct()) {
            var refs = 0
            db.rawQuery("SELECT COUNT(*) FROM clipboard_items WHERE image_path = ?", arrayOf(p)).use { c ->
                if (c.moveToFirst()) refs = c.getInt(0)
            }
            if (refs == 0) runCatching { File(p).delete() }
        }
    }

    private fun cleanOrphanCacheFiles(db: SQLiteDatabase): Pair<Int, Long> {
        val referenced = mutableSetOf<String>()
        db.query("clipboard_items", arrayOf("image_path"), "image_path IS NOT NULL", null, null, null, null).use { c ->
            while (c.moveToNext()) c.getString(0)?.let { referenced.add(it) }
        }
        var removed = 0
        var freed = 0L
        imageCacheDir.listFiles()?.forEach { f ->
            if (f.absolutePath !in referenced) {
                val len = f.length()
                if (f.delete()) {
                    removed++
                    freed += len
                }
            }
        }
        return removed to freed
    }

    private fun findByHash(db: SQLiteDatabase, hash: String): ClipboardEntry? {
        db.query("clipboard_items", null, "content_hash = ?", arrayOf(hash), null, null, null, "1").use { c ->
            return if (c.moveToFirst()) readCursor(c) else null
        }
    }

    private fun readCursor(c: android.database.Cursor): ClipboardEntry = ClipboardEntry(
        id = c.getString(c.getColumnIndexOrThrow("id")),
        kind = c.getString(c.getColumnIndexOrThrow("kind")),
        contentHash = c.getString(c.getColumnIndexOrThrow("content_hash")),
        text = c.getString(c.getColumnIndexOrThrow("text")),
        imagePath = c.getString(c.getColumnIndexOrThrow("image_path")),
        mimeType = c.getString(c.getColumnIndexOrThrow("mime_type")),
        sizeBytes = c.getLong(c.getColumnIndexOrThrow("size_bytes")),
        sourceDevice = c.getString(c.getColumnIndexOrThrow("source_device")),
        origin = c.getString(c.getColumnIndexOrThrow("origin")),
        favorite = c.getInt(c.getColumnIndexOrThrow("favorite")) == 1,
        pinned = c.getInt(c.getColumnIndexOrThrow("pinned")) == 1,
        createdAt = c.getLong(c.getColumnIndexOrThrow("created_at")),
        updatedAt = c.getLong(c.getColumnIndexOrThrow("updated_at"))
    )

    private fun ClipboardEntry.toValues(): ContentValues = ContentValues().apply {
        put("id", id)
        put("kind", kind)
        put("content_hash", contentHash)
        put("text", text)
        put("image_path", imagePath)
        put("mime_type", mimeType)
        put("size_bytes", sizeBytes)
        put("source_device", sourceDevice)
        put("origin", origin)
        put("favorite", if (favorite) 1 else 0)
        put("pinned", if (pinned) 1 else 0)
        put("created_at", createdAt)
        put("updated_at", updatedAt)
    }

    companion object {
        fun sha256(bytes: ByteArray): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
            return digest.joinToString("") { "%02x".format(it) }
        }
    }
}
