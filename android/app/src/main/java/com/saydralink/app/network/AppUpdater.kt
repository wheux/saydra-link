package com.saydralink.app.network

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import com.saydralink.app.data.RemoteReleaseInfo
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.URI
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * Saydra Link Android 应用内更新客户端：
 * - 仅从 Saydra Link 自己的 HTTPS 发布源（GitHub Releases: wheux/saydra-link）检查与下载；
 * - 优先读取 Release 附带的 android-update.json（含精确 versionCode 与 SHA-256），缺失时回退解析 Release 资产；
 * - 校验 SHA-256 后经 FileProvider 交给 Android 系统包安装器确认安装。
 */
object AppUpdater {
    const val REPO_OWNER = "wheux"
    const val REPO_NAME = "saydra-link"
    const val LATEST_RELEASE_API = "https://api.github.com/repos/$REPO_OWNER/$REPO_NAME/releases/latest"
    const val RELEASES_PAGE_URL = "https://github.com/$REPO_OWNER/$REPO_NAME/releases/latest"

    private val ALLOWED_DOWNLOAD_HOSTS = setOf(
        "github.com",
        "api.github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "github-releases.githubusercontent.com"
    )

    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()
    }

    /**
     * 校验更新 URL 必须为 HTTPS 且属于白名单发布域名（允许测试时传入显式测试地址）。
     */
    fun isAllowedHttpsUrl(url: String, allowLocalTest: Boolean = false): Boolean {
        val uri = runCatching { URI(url) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        val host = uri.host?.lowercase() ?: return false
        if (allowLocalTest && (host == "127.0.0.1" || host == "localhost")) return scheme == "https" || scheme == "http"
        if (scheme != "https") return false
        return ALLOWED_DOWNLOAD_HOSTS.any { allowed -> host == allowed || host.endsWith(".$allowed") }
    }

    /**
     * 比较远程版本是否高于当前已安装版本（先比 versionCode，若远程未给 versionCode 再比 semver）。
     */
    fun isNewer(
        currentVersionCode: Int,
        currentVersionName: String,
        remoteVersionCode: Int,
        remoteVersionName: String
    ): Boolean {
        if (remoteVersionCode > 0 && currentVersionCode > 0 && remoteVersionCode != currentVersionCode) {
            return remoteVersionCode > currentVersionCode
        }
        return compareSemver(remoteVersionName, currentVersionName) > 0
    }

    fun compareSemver(a: String, b: String): Int {
        val pa = parseSemverCore(a)
        val pb = parseSemverCore(b)
        for (i in 0 until 3) {
            if (pa[i] != pb[i]) return pa[i].compareTo(pb[i])
        }
        return 0
    }

    private fun parseSemverCore(v: String): IntArray {
        val core = v.trim().removePrefix("v").removePrefix("V").substringBefore('-')
        val parts = core.split('.')
        return IntArray(3) { idx -> parts.getOrNull(idx)?.toIntOrNull() ?: 0 }
    }

    /**
     * 解析 android-update.json 清单内容（供实机和单元测试共用）。
     */
    fun parseManifestJson(raw: String, fallbackHtmlUrl: String = RELEASES_PAGE_URL): RemoteReleaseInfo? {
        val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return null
        val versionName = obj.optString("versionName").trim()
        val versionCode = obj.optInt("versionCode", 0)
        val apkUrl = obj.optString("apkUrl").trim()
        val apkName = obj.optString("apkFileName").trim().ifBlank { "SaydraLink-$versionName-release.apk" }
        if (versionName.isBlank() || apkUrl.isBlank()) return null
        val sha256 = obj.optString("sha256").trim().lowercase()
            .takeIf { Regex("^[0-9a-f]{64}$").matches(it) }
            ?: return null
        val notesArr = obj.optJSONArray("notes") ?: JSONArray()
        val notes = buildList {
            for (i in 0 until notesArr.length()) {
                val line = notesArr.optString(i).trim()
                if (line.isNotBlank()) add(line)
            }
        }
        return RemoteReleaseInfo(
            versionCode = versionCode,
            versionName = versionName,
            apkUrl = apkUrl,
            apkFileName = apkName,
            sha256 = sha256,
            releaseNotes = notes,
            htmlUrl = obj.optString("htmlUrl", fallbackHtmlUrl).ifBlank { fallbackHtmlUrl }
        )
    }

    /**
     * 解析 GitHub Releases API JSON（支持优先拉取 android-update.json 或直接匹配 release APK 资产）。
     */
    fun parseGitHubReleaseJson(raw: String): Pair<RemoteReleaseInfo?, String?> {
        val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return null to null
        val tag = obj.optString("tag_name").trim().removePrefix("v").removePrefix("V")
        val htmlUrl = obj.optString("html_url", RELEASES_PAGE_URL).ifBlank { RELEASES_PAGE_URL }
        val body = obj.optString("body", "")
        val assets = obj.optJSONArray("assets") ?: JSONArray()

        var manifestUrl: String? = null
        var apkUrl: String? = null
        var apkName: String? = null
        for (i in 0 until assets.length()) {
            val a = assets.optJSONObject(i) ?: continue
            val name = a.optString("name")
            val dl = a.optString("browser_download_url")
            if (name.equals("android-update.json", ignoreCase = true)) {
                manifestUrl = dl
            } else if (name.endsWith("-release.apk", ignoreCase = true) || (apkUrl == null && name.endsWith(".apk", ignoreCase = true))) {
                apkUrl = dl
                apkName = name
            }
        }

        val shaFromBody = apkName?.let { name ->
            Regex("${Regex.escape(name)}[^\\n]*?([0-9a-fA-F]{64})").find(body)?.groupValues?.getOrNull(1)?.lowercase()
        }
        val notes = body.lines()
            .map { it.trim().removePrefix("-").removePrefix("*").trim() }
            .filter { it.isNotBlank() && !it.startsWith("#") && !it.startsWith("|") && !it.startsWith(">") }
            .take(6)

        val fallback = if (!apkUrl.isNullOrBlank() && !apkName.isNullOrBlank() && tag.isNotBlank()) {
            RemoteReleaseInfo(
                versionCode = 0,
                versionName = tag,
                apkUrl = apkUrl,
                apkFileName = apkName,
                sha256 = shaFromBody,
                releaseNotes = notes,
                htmlUrl = htmlUrl
            )
        } else {
            null
        }
        return fallback to manifestUrl
    }

    suspend fun checkLatestRelease(apiUrl: String = LATEST_RELEASE_API): Result<RemoteReleaseInfo> = withContext(Dispatchers.IO) {
        runCatching {
            require(isAllowedHttpsUrl(apiUrl)) { "拒绝非法的更新源地址" }
            val req = Request.Builder()
                .url(apiUrl)
                .header("Accept", "application/vnd.github+json")
                .header("User-Agent", "SaydraLink-Android-Updater")
                .get()
                .build()

            val releaseJson = httpClient.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) error("检查更新失败（HTTP ${resp.code}）")
                resp.body?.string().orEmpty()
            }

            val (fallback, manifestUrl) = parseGitHubReleaseJson(releaseJson)
            if (!manifestUrl.isNullOrBlank() && isAllowedHttpsUrl(manifestUrl)) {
                val mReq = Request.Builder()
                    .url(manifestUrl)
                    .header("User-Agent", "SaydraLink-Android-Updater")
                    .get()
                    .build()
                val manifestRaw = runCatching {
                    httpClient.newCall(mReq).execute().use { r ->
                        if (r.isSuccessful) r.body?.string() else null
                    }
                }.getOrNull()
                if (!manifestRaw.isNullOrBlank()) {
                    val parsed = parseManifestJson(manifestRaw, fallback?.htmlUrl ?: RELEASES_PAGE_URL)
                    if (parsed != null && isAllowedHttpsUrl(parsed.apkUrl)) {
                        return@runCatching parsed
                    }
                }
            }
            fallback ?: error("发布页暂未包含 Android 安装包")
        }
    }

    suspend fun downloadApk(
        context: Context,
        release: RemoteReleaseInfo,
        onProgress: (percent: Int) -> Unit
    ): Result<File> = withContext(Dispatchers.IO) {
        runCatching {
            require(isAllowedHttpsUrl(release.apkUrl)) { "拒绝非法的 APK 下载地址" }
            val expectedSha = release.sha256?.trim()?.lowercase().orEmpty()
            // 安全加固（修复风险 2）：发布清单缺少合法 64 位 SHA-256 时必须拒绝下载安装
            require(expectedSha.matches(Regex("^[0-9a-f]{64}$"))) {
                "更新源缺少有效的 SHA-256 完整性校验值，已拒绝下载安装以保障安全"
            }
            val dir = File(context.cacheDir, "updates").apply { mkdirs() }
            // 清理旧缓存 APK
            dir.listFiles()?.forEach { if (it.name.endsWith(".apk") || it.name.endsWith(".part")) it.delete() }

            val finalFile = File(dir, release.apkFileName.ifBlank { "SaydraLink-${release.versionName}.apk" })
            val partFile = File(dir, "${finalFile.name}.part")

            val req = Request.Builder()
                .url(release.apkUrl)
                .header("User-Agent", "SaydraLink-Android-Updater")
                .get()
                .build()

            try {
                httpClient.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) error("下载安装包失败（HTTP ${resp.code}）")
                    val body = resp.body ?: error("安装包响应为空")
                    val total = body.contentLength()
                    val digest = MessageDigest.getInstance("SHA-256")
                    var received = 0L
                    var lastPct = -1
                    val buf = ByteArray(32 * 1024)

                    body.byteStream().use { input ->
                        FileOutputStream(partFile).use { out ->
                            while (true) {
                                val read = input.read(buf)
                                if (read <= 0) break
                                out.write(buf, 0, read)
                                digest.update(buf, 0, read)
                                received += read
                                if (total > 0) {
                                    val pct = ((received * 100L) / total).toInt().coerceIn(0, 100)
                                    if (pct != lastPct) {
                                        lastPct = pct
                                        onProgress(pct)
                                    }
                                }
                            }
                            out.flush()
                        }
                    }

                    val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                    if (!actualSha.equals(expectedSha, ignoreCase = true)) {
                        error("安装包 SHA-256 校验失败，已中止安装")
                    }
                    if (!partFile.renameTo(finalFile)) {
                        partFile.copyTo(finalFile, overwrite = true)
                        partFile.delete()
                    }
                    onProgress(100)
                    finalFile
                }
            } catch (t: Throwable) {
                runCatching { if (partFile.exists()) partFile.delete() }
                throw t
            }
        }
    }

    fun buildInstallApkIntent(context: Context, apkFile: File): Intent {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apkFile)
        return Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }
}
