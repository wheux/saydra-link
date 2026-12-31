package com.saydralink.app.network

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import com.saydralink.app.data.OcrRecognizeResult
import com.saydralink.app.data.PairedHost
import com.saydralink.app.data.TransferKind
import com.saydralink.app.data.TransferStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.net.URLEncoder
import java.security.MessageDigest

/**
 * 已配对局域网流式文件传输客户端（TLS 1.3 + 证书指纹钉扎 + Bearer Token）：
 * - 修复风险 5：并发安全排他占位避免同名文件覆盖
 * - 修复风险 6：上传与下载均执行独立文件大小与 SHA-256 完整性校验
 * - 修复风险 8：支持双向大文件断点续传，严格比对原文件身份指纹（size:sha256）防止拼接错误断点
 */
object TransferHttpClient {
    private const val CHUNK_BYTES = 32 * 1024

    data class UploadResult(
        val id: String,
        val serverFileName: String,
        val size: Long,
        val sha256: String,
        val duplicate: Boolean
    )

    data class DownloadResult(
        val localFile: File,
        val size: Long,
        val sha256: String
    )

    private fun computeStreamSha256(openStream: () -> InputStream): Pair<String, Long> {
        val digest = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(CHUNK_BYTES)
        var total = 0L
        openStream().use { input ->
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                digest.update(buf, 0, n)
                total += n
            }
        }
        val hex = digest.digest().joinToString("") { "%02x".format(it) }
        return hex to total
    }

    private fun computeFileSha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(CHUNK_BYTES)
        FileInputStream(file).use { input ->
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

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

            // 预先流式计算原文件 SHA-256 与准确字节数，用于完整性校验与断点续传身份绑定
            val (sha256, exactSize) = computeStreamSha256(openStream)
            val effectiveSize = if (exactSize > 0) exactSize else totalSize
            val fingerprint = "$effectiveSize:$sha256"

            // 查询服务端断点续传状态（仅当断点与原文件身份指纹完全一致时才续传）
            var uploadOffset = 0L
            runCatching {
                val statusReq = Request.Builder()
                    .url("https://${host.activeIp}:${host.port}/api/v1/transfer/upload-status/${URLEncoder.encode(transferId, "UTF-8")}")
                    .header("Authorization", "Bearer ${host.deviceToken}")
                    .header("X-Device-Id", host.deviceId)
                    .get()
                    .build()
                client.newCall(statusReq).execute().use { resp ->
                    if (resp.isSuccessful) {
                        val js = JSONObject(resp.body?.string().orEmpty())
                        if (js.optBoolean("completed", false)) {
                            return@runCatching UploadResult(
                                id = transferId,
                                serverFileName = js.optString("fileName", fileName),
                                size = effectiveSize,
                                sha256 = sha256,
                                duplicate = true
                            )
                        }
                        val remoteFp = js.optString("fingerprint", "")
                        val remoteOffset = js.optLong("offset", 0L)
                        if (remoteFp == fingerprint && remoteOffset in 1L until effectiveSize) {
                            uploadOffset = remoteOffset
                        }
                    }
                }
            }

            val remainingBytes = (effectiveSize - uploadOffset).coerceAtLeast(0L)
            val body = object : RequestBody() {
                override fun contentType(): MediaType? = mimeType.toMediaTypeOrNull() ?: "application/octet-stream".toMediaTypeOrNull()
                override fun contentLength(): Long = remainingBytes
                override fun writeTo(sink: BufferedSink) {
                    var sent = uploadOffset
                    var lastEmit = 0L
                    val buf = ByteArray(CHUNK_BYTES)
                    openStream().use { input ->
                        // 精确跳过已上传字节
                        var toSkip = uploadOffset
                        while (toSkip > 0L) {
                            val skipped = input.skip(toSkip)
                            if (skipped <= 0L) {
                                val r = input.read(buf, 0, minOf(buf.size.toLong(), toSkip).toInt())
                                if (r <= 0) break
                                toSkip -= r
                            } else {
                                toSkip -= skipped
                            }
                        }
                        while (true) {
                            val read = input.read(buf)
                            if (read <= 0) break
                            sink.write(buf, 0, read)
                            sent += read
                            val now = System.currentTimeMillis()
                            if (now - lastEmit >= 180L) {
                                lastEmit = now
                                onProgress(sent, effectiveSize)
                            }
                        }
                    }
                    onProgress(sent, effectiveSize)
                }
            }

            val req = Request.Builder()
                .url("https://${host.activeIp}:${host.port}/api/v1/transfer/upload")
                .header("Authorization", "Bearer ${host.deviceToken}")
                .header("X-Device-Id", host.deviceId)
                .header("X-Transfer-Id", transferId)
                .header("X-File-Name", encodedName)
                .header("X-Mime-Type", mimeType)
                .header("X-File-Size", effectiveSize.toString())
                .header("X-File-Sha256", sha256)
                .header("X-File-Fingerprint", fingerprint)
                .header("X-Upload-Offset", uploadOffset.toString())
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
                val serverSha = json?.optString("sha256").orEmpty()
                if (serverSha.isNotBlank() && !serverSha.equals(sha256, ignoreCase = true)) {
                    error("服务端校验哈希与源文件不一致，请重试上传")
                }
                UploadResult(
                    id = json?.optString("id")?.takeIf { it.isNotBlank() } ?: transferId,
                    serverFileName = json?.optString("fileName")?.takeIf { it.isNotBlank() } ?: fileName,
                    size = json?.optLong("size", effectiveSize) ?: effectiveSize,
                    sha256 = sha256,
                    duplicate = json?.optBoolean("duplicate", false) ?: false
                )
            }
        }
    }

    suspend fun downloadToUniqueFile(
        host: PairedHost,
        transferId: String,
        downloadPath: String,
        targetDir: File,
        desiredFileName: String,
        expectedSize: Long,
        onProgress: (transferred: Long, total: Long) -> Unit
    ): Result<DownloadResult> = withContext(Dispatchers.IO) {
        runCatching {
            val client = PinnedTlsFactory.buildPinnedClient(host.certFingerprint, readTimeoutSec = 120)
            val normalizedPath = if (downloadPath.startsWith("/")) downloadPath else "/$downloadPath"
            targetDir.mkdirs()

            // 使用按 transferId 绑定的断点文件与身份元数据，支持断点续传并防并发冲突
            val safeId = transferId.replace(Regex("[^A-Za-z0-9_-]"), "_").ifBlank { "dl_${System.currentTimeMillis()}" }
            val resumePart = File(targetDir, ".resume_$safeId.part")
            val resumeMeta = File(targetDir, ".resume_$safeId.meta")

            var resumeOffset = 0L
            var expectedFingerprint = ""
            if (resumePart.exists() && resumeMeta.exists()) {
                val meta = runCatching { JSONObject(resumeMeta.readText(Charsets.UTF_8)) }.getOrNull()
                val fp = meta?.optString("fingerprint").orEmpty()
                val partLen = resumePart.length()
                if (fp.isNotBlank() && partLen > 0L) {
                    resumeOffset = partLen
                    expectedFingerprint = fp
                } else {
                    resumePart.delete()
                    resumeMeta.delete()
                }
            }

            fun buildRequest(offset: Long, fp: String): Request {
                val b = Request.Builder()
                    .url("https://${host.activeIp}:${host.port}$normalizedPath")
                    .header("Authorization", "Bearer ${host.deviceToken}")
                    .header("X-Device-Id", host.deviceId)
                    .get()
                if (offset > 0L && fp.isNotBlank()) {
                    b.header("Range", "bytes=$offset-")
                    b.header("X-Expected-Fingerprint", fp)
                }
                return b.build()
            }

            var resp = client.newCall(buildRequest(resumeOffset, expectedFingerprint)).execute()
            // 若服务端提示 409（原文件已变动）或 416（偏移越界），清理旧断点并从 0 重新下载
            if (resp.code == 409 || resp.code == 416) {
                resp.close()
                resumePart.delete()
                resumeMeta.delete()
                resumeOffset = 0L
                expectedFingerprint = ""
                resp = client.newCall(buildRequest(0L, "")).execute()
            }

            resp.use { r ->
                if (!r.isSuccessful) {
                    error("下载失败（HTTP ${r.code}）")
                }
                val isPartial = r.code == 206 && resumeOffset > 0L
                if (!isPartial && resumeOffset > 0L) {
                    // 服务端返回了 200 全量流，重置偏移从头写
                    resumeOffset = 0L
                }
                val body = r.body ?: error("电脑端响应为空")
                val remoteTotalSize = r.header("X-File-Size")?.toLongOrNull()?.takeIf { it >= 0L }
                    ?: if (isPartial) resumeOffset + body.contentLength().coerceAtLeast(0L) else body.contentLength().takeIf { it >= 0L }
                    ?: expectedSize
                val remoteSha256 = r.header("X-File-Sha256")?.trim()?.lowercase().orEmpty()
                val remoteFp = r.header("X-File-Fingerprint")?.trim().orEmpty().ifBlank {
                    if (remoteSha256.isNotBlank()) "$remoteTotalSize:$remoteSha256" else ""
                }

                // 持久化断点身份元数据，供中途断线重试时核对是否仍为同一原文件
                if (remoteFp.isNotBlank()) {
                    val metaObj = JSONObject().apply {
                        put("transferId", transferId)
                        put("fingerprint", remoteFp)
                        put("size", remoteTotalSize)
                        put("sha256", remoteSha256)
                    }
                    runCatching { resumeMeta.writeText(metaObj.toString(), Charsets.UTF_8) }
                }

                var received = resumeOffset
                var lastEmit = 0L
                val buf = ByteArray(CHUNK_BYTES)

                body.byteStream().use { input ->
                    FileOutputStream(resumePart, isPartial).use { out ->
                        while (true) {
                            val read = input.read(buf)
                            if (read <= 0) break
                            out.write(buf, 0, read)
                            received += read
                            val now = System.currentTimeMillis()
                            if (now - lastEmit >= 180L) {
                                lastEmit = now
                                onProgress(received, maxOf(remoteTotalSize, received))
                            }
                        }
                        out.flush()
                    }
                }

                // 独立完整性校验 1：字节大小校验
                val actualLen = resumePart.length()
                if (remoteTotalSize > 0L && actualLen != remoteTotalSize) {
                    error("下载未完整（已收到 $actualLen/$remoteTotalSize 字节），点击重试可断点续传")
                }

                // 独立完整性校验 2：重算本地文件 SHA-256 与服务端声明值比对
                val actualSha = computeFileSha256(resumePart)
                if (remoteSha256.isNotBlank() && !actualSha.equals(remoteSha256, ignoreCase = true)) {
                    resumePart.delete()
                    resumeMeta.delete()
                    error("下载文件 SHA-256 完整性校验失败，已清理损坏缓存，请重试")
                }

                // 原子分配最终不重名文件路径并落盘
                val finalTarget = TransferStore.allocateUniqueFileAtomic(targetDir, desiredFileName)
                if (!resumePart.renameTo(finalTarget)) {
                    resumePart.copyTo(finalTarget, overwrite = true)
                    resumePart.delete()
                }
                resumeMeta.delete()
                onProgress(actualLen, maxOf(remoteTotalSize, actualLen))
                DownloadResult(localFile = finalTarget, size = actualLen, sha256 = actualSha)
            }
        }
    }

    /**
     * v0.6.0 手机拍题 / 选图多模态 OCR + 数理化生 LaTeX 公式识别直传电脑：
     * 自动将高像素相机照片按最长边 <= 1600px 等比缩放压缩为清晰 JPEG DataURL，经指纹钉扎 TLS 1.3 发往电脑端提取并粘贴。
     */
    suspend fun recognizeStemOcrFromUri(
        context: Context,
        host: PairedHost,
        imageUri: Uri,
        subject: String,
        format: String,
        delivery: String = "paste"
    ): Result<OcrRecognizeResult> = withContext(Dispatchers.IO) {
        runCatching {
            val rawBytes = context.contentResolver.openInputStream(imageUri)?.use { it.readBytes() }
                ?: error("无法读取所选题目图片")
            if (rawBytes.isEmpty()) error("题目图片内容为空")

            val decoded = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size)
                ?: error("无法解码该图片格式，请选择 JPG / PNG / WebP 图片")
            val maxSide = maxOf(decoded.width, decoded.height)
            val scaled = if (maxSide > 1600) {
                val ratio = 1600f / maxSide.toFloat()
                val nw = (decoded.width * ratio).toInt().coerceAtLeast(1)
                val nh = (decoded.height * ratio).toInt().coerceAtLeast(1)
                Bitmap.createScaledBitmap(decoded, nw, nh, true)
            } else {
                decoded
            }
            val jpegOut = java.io.ByteArrayOutputStream()
            scaled.compress(Bitmap.CompressFormat.JPEG, 86, jpegOut)
            if (scaled !== decoded) scaled.recycle()
            decoded.recycle()

            val b64 = Base64.encodeToString(jpegOut.toByteArray(), Base64.NO_WRAP)
            val dataUrl = "data:image/jpeg;base64,$b64"

            val payload = JSONObject().apply {
                put("imageDataUrl", dataUrl)
                put("subject", subject)
                put("format", format)
                put("delivery", delivery)
            }.toString()

            val client = PinnedTlsFactory.buildPinnedClient(host.certFingerprint, readTimeoutSec = 45)
            val req = Request.Builder()
                .url("https://${host.activeIp}:${host.port}/api/v1/ocr/recognize")
                .header("Authorization", "Bearer ${host.deviceToken}")
                .header("X-Device-Id", host.deviceId)
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
                .build()

            client.newCall(req).execute().use { resp ->
                val bodyStr = resp.body?.string().orEmpty()
                val js = runCatching { JSONObject(bodyStr) }.getOrDefault(JSONObject())
                val ok = resp.isSuccessful && js.optBoolean("ok", false)
                if (!ok) {
                    val errMsg = js.optString("error").ifBlank { "识别未成功（HTTP ${resp.code}）" }
                    error(errMsg)
                }
                OcrRecognizeResult(
                    ok = true,
                    text = js.optString("text", ""),
                    deliveryStatus = js.optString("deliveryStatus", delivery),
                    modelUsed = js.optString("modelUsed", ""),
                    elapsedMs = js.optLong("elapsedMs", 0L)
                )
            }
        }
    }
}
