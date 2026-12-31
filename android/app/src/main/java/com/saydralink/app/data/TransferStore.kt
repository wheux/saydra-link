package com.saydralink.app.data

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream

/**
 * 手机端互传记录持久化、同名文件不覆盖命名、保存相册/下载目录与 FileProvider 安全分享工具。
 */
class TransferStore(context: Context) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences("saydra_link_transfers", Context.MODE_PRIVATE)
    val receiveDir: File = File(appContext.filesDir, "transfers/received").apply { mkdirs() }
    val outgoingCacheDir: File = File(appContext.filesDir, "transfers/outgoing").apply { mkdirs() }

    companion object {
        private const val MAX_ITEMS = 100

        fun sanitizeFileName(raw: String?, fallback: String = "file.bin"): String {
            val base = (raw ?: "").replace('\\', '/').substringAfterLast('/').trim()
            var cleaned = base
                .replace(Regex("[\\u0000-\\u001f<>:\"/\\\\|?*]"), "_")
                .trimStart('.')
                .trimEnd('.', ' ')
                .trim()
            if (cleaned.isEmpty()) cleaned = fallback
            if (cleaned.length > 140) {
                val dot = cleaned.lastIndexOf('.')
                cleaned = if (dot in 1 until cleaned.length) {
                    val ext = cleaned.substring(dot).take(20)
                    cleaned.substring(0, (140 - ext.length).coerceAtLeast(1)) + ext
                } else {
                    cleaned.take(140)
                }
            }
            return cleaned
        }

        /**
         * 并发安全的同名文件不覆盖原子分配：
         * 通过 @Synchronized + createNewFile() 原子排他占位，彻底杜绝多线程并发下载同名文件覆盖竞争。
         */
        @Synchronized
        fun allocateUniqueFileAtomic(dir: File, rawFileName: String): File {
            dir.mkdirs()
            val safe = sanitizeFileName(rawFileName)
            val dot = safe.lastIndexOf('.')
            val stem = if (dot > 0) safe.substring(0, dot) else safe
            val ext = if (dot > 0) safe.substring(dot) else ""

            for (i in 0 until 10_000) {
                val candidateName = if (i == 0) safe else "$stem ($i)$ext"
                val candidate = File(dir, candidateName)
                val part = File(dir, "$candidateName.part")
                if (!candidate.exists() && !part.exists()) {
                    if (runCatching { candidate.createNewFile() }.getOrDefault(false)) {
                        return candidate
                    }
                }
            }
            val fallback = File(dir, "${stem}_${System.currentTimeMillis()}$ext")
            runCatching { fallback.createNewFile() }
            return fallback
        }

        /**
         * 同名文件不覆盖分配：若 `doc.pdf` 或 `doc.pdf.part` 已存在，依次分配 `doc (1).pdf`、`doc (2).pdf`。
         */
        @Synchronized
        fun allocateUniqueFile(dir: File, rawFileName: String): File {
            dir.mkdirs()
            val safe = sanitizeFileName(rawFileName)
            val dot = safe.lastIndexOf('.')
            val stem = if (dot > 0) safe.substring(0, dot) else safe
            val ext = if (dot > 0) safe.substring(dot) else ""

            for (i in 0 until 10_000) {
                val candidateName = if (i == 0) safe else "$stem ($i)$ext"
                val candidate = File(dir, candidateName)
                val part = File(dir, "$candidateName.part")
                if (!candidate.exists() && !part.exists()) return candidate
            }
            return File(dir, "${stem}_${System.currentTimeMillis()}$ext")
        }

        fun guessMimeType(fileName: String, provided: String? = null): String {
            val p = provided?.trim()
            if (!p.isNullOrBlank() && p != "application/octet-stream") return p
            return when (fileName.substringAfterLast('.', "").lowercase()) {
                "png" -> "image/png"
                "jpg", "jpeg" -> "image/jpeg"
                "webp" -> "image/webp"
                "gif" -> "image/gif"
                "bmp" -> "image/bmp"
                "pdf" -> "application/pdf"
                "zip" -> "application/zip"
                "7z" -> "application/x-7z-compressed"
                "rar" -> "application/vnd.rar"
                "txt", "md" -> "text/plain"
                else -> p?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
            }
        }

        fun isImage(mimeType: String?, fileName: String?): Boolean {
            if (mimeType?.startsWith("image/", ignoreCase = true) == true) return true
            val ext = fileName?.substringAfterLast('.', "")?.lowercase() ?: ""
            return ext in setOf("png", "jpg", "jpeg", "webp", "gif", "bmp")
        }
    }

    @Synchronized
    fun loadAll(): List<TransferRecord> {
        val raw = prefs.getString("items", "[]") ?: "[]"
        val arr = runCatching { JSONArray(raw) }.getOrDefault(JSONArray())
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val dir = if (o.optString("direction") == "pc_to_phone") TransferDirection.PC_TO_PHONE else TransferDirection.PHONE_TO_PC
                val kind = when (o.optString("kind")) {
                    "text" -> TransferKind.TEXT
                    "image" -> TransferKind.IMAGE
                    else -> TransferKind.FILE
                }
                val rawStatus = when (o.optString("status")) {
                    "done" -> TransferStatus.DONE
                    "transferring" -> TransferStatus.ERROR
                    "pending" -> TransferStatus.ERROR
                    else -> TransferStatus.ERROR
                }
                val errMsg = o.optString("error").takeIf { it.isNotBlank() }
                    ?: if (o.optString("status") in setOf("transferring", "pending")) "上次未完成，可点击重试" else null
                add(
                    TransferRecord(
                        id = o.optString("id"),
                        direction = dir,
                        kind = kind,
                        status = rawStatus,
                        createdAt = o.optLong("createdAt"),
                        text = o.optString("text").takeIf { o.has("text") && !o.isNull("text") },
                        fileName = o.optString("fileName").takeIf { it.isNotBlank() },
                        mimeType = o.optString("mimeType").takeIf { it.isNotBlank() },
                        size = o.optLong("size", 0L),
                        transferredBytes = o.optLong("transferredBytes", 0L),
                        localPath = o.optString("localPath").takeIf { it.isNotBlank() },
                        sourceUri = o.optString("sourceUri").takeIf { it.isNotBlank() },
                        downloadPath = o.optString("downloadPath").takeIf { it.isNotBlank() },
                        previewDataUrl = o.optString("previewDataUrl").takeIf { it.isNotBlank() },
                        source = o.optString("source", "manual"),
                        error = errMsg
                    )
                )
            }
        }
    }

    @Synchronized
    fun saveAll(items: List<TransferRecord>) {
        val arr = JSONArray()
        items.take(MAX_ITEMS).forEach { it ->
            val o = JSONObject().apply {
                put("id", it.id)
                put("direction", it.direction.wireValue)
                put("kind", it.kind.wireValue)
                put("status", it.status.wireValue)
                put("createdAt", it.createdAt)
                if (it.text != null) put("text", it.text)
                if (it.fileName != null) put("fileName", it.fileName)
                if (it.mimeType != null) put("mimeType", it.mimeType)
                put("size", it.size)
                put("transferredBytes", it.transferredBytes)
                if (it.localPath != null) put("localPath", it.localPath)
                if (it.sourceUri != null) put("sourceUri", it.sourceUri)
                if (it.downloadPath != null) put("downloadPath", it.downloadPath)
                // 仅保留轻量缩略图，避免 SharedPreferences 膨胀
                if (it.previewDataUrl != null && it.previewDataUrl.length <= 100_000) {
                    put("previewDataUrl", it.previewDataUrl)
                }
                put("source", it.source)
                if (it.error != null) put("error", it.error)
            }
            arr.put(o)
        }
        prefs.edit().putString("items", arr.toString()).apply()
    }

    /**
     * 将已接收的图片保存到系统相册（Pictures/SaydraLink，Android 10+ 零权限弹窗）或普通文件保存到 Downloads/SaydraLink。
     */
    fun exportToPublicStorage(localFile: File, displayName: String, mimeType: String, asImage: Boolean): Result<String> {
        if (!localFile.exists()) return Result.failure(IllegalStateException("本地文件不存在"))
        return runCatching {
            val safeName = sanitizeFileName(displayName)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val collection = if (asImage) {
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                } else {
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI
                }
                val relPath = if (asImage) {
                    Environment.DIRECTORY_PICTURES + File.separator + "SaydraLink"
                } else {
                    Environment.DIRECTORY_DOWNLOADS + File.separator + "SaydraLink"
                }
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, safeName)
                    put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, relPath)
                    put(MediaStore.MediaColumns.IS_PENDING, 1)
                }
                val resolver = appContext.contentResolver
                val uri = resolver.insert(collection, values)
                    ?: error("系统媒体库拒绝创建目标文件")
                resolver.openOutputStream(uri)?.use { out ->
                    FileInputStream(localFile).use { input -> input.copyTo(out) }
                } ?: error("无法写入系统存储")
                values.clear()
                values.put(MediaStore.MediaColumns.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
                if (asImage) "已保存到相册 Pictures/SaydraLink" else "已保存到下载目录 Downloads/SaydraLink"
            } else {
                val base = appContext.getExternalFilesDir(
                    if (asImage) Environment.DIRECTORY_PICTURES else Environment.DIRECTORY_DOWNLOADS
                ) ?: receiveDir
                val target = allocateUniqueFile(File(base, "SaydraLink"), safeName)
                FileInputStream(localFile).use { input ->
                    FileOutputStream(target).use { out -> input.copyTo(out) }
                }
                "已保存到 ${target.absolutePath}"
            }
        }
    }

    /**
     * 构造通过 FileProvider 授权分享到微信等其他应用的 Intent。
     */
    fun buildShareIntent(localFile: File, mimeType: String, chooserTitle: String = "分享到微信或其他应用"): Intent {
        val uri = FileProvider.getUriForFile(appContext, "${appContext.packageName}.fileprovider", localFile)
        val share = Intent(Intent.ACTION_SEND).apply {
            type = mimeType.ifBlank { "*/*" }
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        return Intent.createChooser(share, chooserTitle).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }

    /**
     * 构造用系统已安装应用打开文件（如 PDF 阅读器、解压软件、图库）的 Intent。
     */
    fun buildOpenIntent(localFile: File, mimeType: String): Intent {
        val uri = FileProvider.getUriForFile(appContext, "${appContext.packageName}.fileprovider", localFile)
        return Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mimeType.ifBlank { "*/*" })
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }
}
