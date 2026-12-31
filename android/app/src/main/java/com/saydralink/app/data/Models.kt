package com.saydralink.app.data

/**
 * Android 端模式定义：保留三个语音/文字模式，并新增「剪贴板与互传」共用同一已配对局域网连接。
 */
enum class AppMode(val wireValue: String, val label: String, val shortLabel: String) {
    MIC("mic", "手机麦克风（Saydra 听写）", "听写"),
    SYSTEM_MIC("system_mic", "电脑通用麦克风（只传声音）", "通用麦"),
    TEXT("text", "传文字（学科转换 + 纯文本）", "传文字"),
    CLIPBOARD("clipboard", "万能剪贴板（历史、收藏、隐私与快传）", "剪贴板"),
    TRANSFER("transfer", "文件双向互传（图片 / PDF / ZIP）", "互传")
}

/**
 * 输出策略：仅适用于「手机麦克风」与「传文字」，默认原样输出；润色失败自动降级输出原文。
 */
enum class RefineMode(val wireValue: String, val label: String) {
    RAW("raw", "原样输出"),
    AI("ai", "AI 润色")
}

data class PairedHost(
    val serverId: String,
    val ips: List<String>,
    val activeIp: String,
    val port: Int,
    val certFingerprint: String,
    val deviceId: String,
    val deviceToken: String,
    val pcName: String
)

data class PairingQrPayload(
    val version: Int,
    val serverId: String,
    val ips: List<String>,
    val port: Int,
    val fingerprint: String,
    val code: String,
    val expiresAt: Long,
    val pcName: String
)

/**
 * 状态一：已授权的电脑状态（与网络连接、当前录音彻底解耦）。
 */
sealed class PairedAuthState {
    data object Unpaired : PairedAuthState()
    data class Authorized(val host: PairedHost) : PairedAuthState()
    data class ExplicitlyRevoked(val host: PairedHost, val reason: String) : PairedAuthState()
    data class IdentityChanged(val host: PairedHost, val reason: String) : PairedAuthState()
}

enum class DisconnectCategory(val label: String) {
    SERVER_UNREACHABLE("电脑接收器已关闭或不可达"),
    NETWORK_LOST("网络已断开"),
    TIMEOUT("连接超时"),
    AUTH_REJECTED_NON_REVOKED("鉴权未通过（非明确撤销）"),
    CERT_MISMATCH("证书身份不匹配"),
    REVOKED("电脑已撤销授权"),
    REPLACED_BY_PEER("已被新会话接管"),
    CLOSED_BY_SERVER("电脑端已停止服务"),
    CLIENT_DISCONNECT("本机主动断开")
}

/**
 * 状态二：当前网络连接状态（临时断网/电脑暂停接收只改变此状态，绝不清空已配对电脑）。
 */
sealed class ConnectionState {
    data object Idle : ConnectionState()
    data class Connecting(val hostLabel: String, val attempt: Int = 0) : ConnectionState()
    data class Discovering(val pcName: String) : ConnectionState()
    data class Connected(val pcName: String, val ip: String, val port: Int) : ConnectionState()
    data class Disconnected(
        val category: DisconnectCategory,
        val reason: String,
        val retryAttempt: Int = 0
    ) : ConnectionState()
}

data class PcHelloState(
    val serverId: String = "",
    val pcName: String = "",
    val micSelected: Boolean = true,
    val asrEngine: String = "local",
    val muteWhileDictating: Boolean = false,
    val virtualMicReady: Boolean = false,
    val virtualMicSinkLabel: String = "",
    val virtualMicInputLabel: String = "",
    val refineReady: Boolean = false,
    val refineModelLabel: String = "",
    val transferSupported: Boolean = false,
    val clipboardSyncEnabled: Boolean = false,
    val multiDeviceSupported: Boolean = false,
    val usbDirectSupported: Boolean = false,
    val ocrSupported: Boolean = false,
    val ocrReady: Boolean = false
)

data class OcrRecognizeResult(
    val ok: Boolean,
    val text: String,
    val deliveryStatus: String = "pasted",
    val modelUsed: String = "",
    val elapsedMs: Long = 0L,
    val error: String? = null
)

data class AudioSessionResult(
    val sessionId: String,
    val purpose: String,
    val status: String,
    val text: String?,
    val refined: Boolean = false,
    val refineFallback: String? = null,
    val reason: String?,
    val firstCaptionMs: Long?,
    val stopToFinalMs: Long?
)

data class TextSendResult(
    val msgId: String,
    val status: String,
    val text: String? = null,
    val refined: Boolean = false,
    val refineFallback: String? = null,
    val reason: String?
)

// ---------- 剪贴板与文件双向互传模型 ----------

enum class TransferDirection(val wireValue: String) {
    PC_TO_PHONE("pc_to_phone"),
    PHONE_TO_PC("phone_to_pc")
}

enum class TransferKind(val wireValue: String) {
    TEXT("text"),
    IMAGE("image"),
    FILE("file")
}

enum class TransferStatus(val wireValue: String) {
    PENDING("pending"),
    TRANSFERRING("transferring"),
    DONE("done"),
    ERROR("error")
}

data class TransferRecord(
    val id: String,
    val direction: TransferDirection,
    val kind: TransferKind,
    val status: TransferStatus,
    val createdAt: Long,
    val text: String? = null,
    val fileName: String? = null,
    val mimeType: String? = null,
    val size: Long = 0L,
    val transferredBytes: Long = 0L,
    val localPath: String? = null,       // 手机端已保存的本地绝对路径（供预览/保存相册/分享微信/重试）
    val sourceUri: String? = null,       // 手机发给电脑时的原始 content:// URI（供失败重试）
    val downloadPath: String? = null,    // 电脑端下载地址 /api/v1/transfer/download/<id>（供下载失败重试）
    val previewDataUrl: String? = null,  // 轻缩略图 data:image/...（仅用于列表秒开预览）
    val source: String = "manual",       // clipboard / manual / share
    val error: String? = null
)

// ---------- 应用内更新模型 ----------

data class RemoteReleaseInfo(
    val versionCode: Int,
    val versionName: String,
    val apkUrl: String,
    val apkFileName: String,
    val sha256: String? = null,
    val releaseNotes: List<String> = emptyList(),
    val htmlUrl: String = "https://github.com/wheux/saydra-link/releases/latest"
)

sealed class AppUpdateState {
    data object Idle : AppUpdateState()
    data object Checking : AppUpdateState()
    data class Latest(val currentVersion: String) : AppUpdateState()
    data class Available(val release: RemoteReleaseInfo) : AppUpdateState()
    data class Downloading(val release: RemoteReleaseInfo, val percent: Int) : AppUpdateState()
    data class ReadyToInstall(
        val release: RemoteReleaseInfo,
        val apkFilePath: String,
        val deferredReason: String? = null
    ) : AppUpdateState()
    data class Error(val message: String) : AppUpdateState()
}
