package com.saydralink.app.network

import android.content.Context
import android.net.Uri
import com.saydralink.app.data.PairedHost
import com.saydralink.app.data.TransferKind
import com.saydralink.app.data.TransferStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.net.URLEncoder

/**
 * 已配对局域网流式文件传输客户端（TLS 1.3 + 证书指纹钉扎 + Bearer Token）：
 * - 手机 → 电脑：流式上传图片、PDF、ZIP 等文件，实时进度，不占满内存；
 * - 电脑 → 手机：流式下载电脑截图或文件到 .part 临时文件，完成后原子重命名为同名不覆盖路径。
 */
object TransferHttpClient {
    private const val CHUNK_BYTES = 32 * 1024

    data class UploadResult(
        val id: String,
        val serverFileName: String,
        val size: Long,
        val duplicate: Boolean
    )

    data class DownloadResult(
        val localFile: File,
        val size: Long
    )

    suspend fun uploadFromUriOrFile(
        context: Context,
        host: PairedHost,
        transferId: String,
        fileName: String,
        mimeType: String,
        totalSize: Long,
        kind: TransferKind,
        source: String,
        sourceUri: Uri?,
        localFile: File?,
        onProgress: (transferred: Long, total: Long) -> Unit
    ): Result<UploadResult> = withContext(Dispatchers.IO) {
        runCatching {
            val client = PinnedTlsFactory.buildPinnedClient(host.certFingerprint, readTimeoutSec = 120)
            val encodedName = URLEncoder.encode(fileName, "UTF-8").replace("+", "%20")

            val openStream: () -> InputStream = {
                when {
                    localFile != null && localFile.exists() -> FileInputStream(localFile)
                    sourceUri != null -> context.contentResolver.openInputStream(sourceUri)
                        ?: error("无法读取所选文件，可能权限已过期，请重新选择")
                    else -> error("缺少待上传的文件来源")
                }
            }

            val body = object : RequestBody() {
                override fun contentType(): MediaType? = mimeType.toMediaTypeOrNull() ?: "application/octet-stream".toMediaTypeOrNull()
                override fun contentLength(): Long = if (totalSize > 0) totalSize else -1L
                override fun writeTo(sink: BufferedSink) {
                    var sent = 0L
                    var lastEmit = 0L
                    val buf = ByteArray(CHUNK_BYTES)
                    openStream().use { input ->
                        while (true) {
                            val read = input.read(buf)
                            if (read <= 0) break
                            sink.write(buf, 0, read)
                            sent += read
                            val now = System.currentTimeMillis()
                            if (now - lastEmit >= 120L) {
                                lastEmit = now
                                onProgress(sent, maxOf(totalSize, sent))
                            }
                        }
                    }
                    onProgress(sent, maxOf(totalSize, sent))
                }
            }

            val req = Request.Builder()
                .url("https://${host.activeIp}:${host.port}/api/v1/transfer/upload")
                .header("Authorization", "Bearer ${host.deviceToken}")
                .header("X-Device-Id", host.deviceId)
                .header("X-Transfer-Id", transferId)
                .header("X-File-Name", encodedName)
                .header("X-Mime-Type", mimeType)
                .header("X-File-Size", totalSize.toString())
                .header("X-Transfer-Kind", kind.wireValue)
                .header("X-Transfer-Source", source)
                .post(body)
                .build()

            client.newCall(req).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                val json = runCatching { JSONObject(raw) }.getOrNull()
                if (!resp.isSuccessful) {
                    val err = json?.optString("error")?.takeIf { it.isNotBlank() }
                        ?: "上传失败（HTTP ${resp.code}）"
                    error(err)
                }
                UploadResult(
                    id = json?.optString("id")?.takeIf { it.isNotBlank() } ?: transferId,
                    serverFileName = json?.optString("fileName")?.takeIf { it.isNotBlank() } ?: fileName,
                    size = json?.optLong("size", totalSize) ?: totalSize,
                    duplicate = json?.optBoolean("duplicate", false) ?: false
                )
            }
        }
    }

    suspend fun downloadToUniqueFile(
        host: PairedHost,
        downloadPath: String,
        targetDir: File,
        desiredFileName: String,
        expectedSize: Long,
        onProgress: (transferred: Long, total: Long) -> Unit
    ): Result<DownloadResult> = withContext(Dispatchers.IO) {
        runCatching {
            val client = PinnedTlsFactory.buildPinnedClient(host.certFingerprint, readTimeoutSec = 120)
            val normalizedPath = if (downloadPath.startsWith("/")) downloadPath else "/$downloadPath"
            val req = Request.Builder()
                .url("https://${host.activeIp}:${host.port}$normalizedPath")
                .header("Authorization", "Bearer ${host.deviceToken}")
                .header("X-Device-Id", host.deviceId)
                .get()
                .build()

            val targetFile = TransferStore.allocateUniqueFile(targetDir, desiredFileName)
            val partFile = File(targetFile.parentFile, "${targetFile.name}.part")

            try {
                client.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) {
                        error("下载失败（HTTP ${resp.code}）")
                    }
                    val body = resp.body ?: error("电脑端响应为空")
                    val total = body.contentLength().takeIf { it > 0 } ?: expectedSize
                    var received = 0L
                    var lastEmit = 0L
                    val buf = ByteArray(CHUNK_BYTES)

                    body.byteStream().use { input ->
                        FileOutputStream(partFile).use { out ->
                            while (true) {
                                val read = input.read(buf)
                                if (read <= 0) break
                                out.write(buf, 0, read)
                                received += read
                                val now = System.currentTimeMillis()
                                if (now - lastEmit >= 120L) {
                                    lastEmit = now
                                    onProgress(received, maxOf(total, received))
                                }
                            }
                            out.flush()
                        }
                    }

                    if (!partFile.renameTo(targetFile)) {
                        partFile.copyTo(targetFile, overwrite = false)
                        partFile.delete()
                    }
                    onProgress(received, maxOf(total, received))
                    DownloadResult(localFile = targetFile, size = received)
                }
            } catch (t: Throwable) {
                runCatching { if (partFile.exists()) partFile.delete() }
                throw t
            }
        }
    }
}
