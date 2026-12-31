import Foundation
#if canImport(CoreFoundation)
import CoreFoundation
#endif

// MARK: - 已配对电脑凭据与能力状态

/// 保存在本机 Keychain (`ThisDeviceOnly`) 中的已配对电脑凭据。
public struct PairedHostCredential: Codable, Equatable, Identifiable, Sendable {
    public var id: String { serverId.isEmpty ? "\(activeIP):\(port)" : serverId }
    public var serverId: String
    public var pcName: String
    public var ips: [String]
    public var activeIP: String
    public var port: Int
    public var certFingerprint: String
    public var deviceId: String
    public var deviceToken: String
    public var pairedAtEpochMs: Int64

    public init(
        serverId: String,
        pcName: String,
        ips: [String],
        activeIP: String,
        port: Int,
        certFingerprint: String,
        deviceId: String,
        deviceToken: String,
        pairedAtEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.serverId = serverId
        self.pcName = pcName
        self.ips = ips
        self.activeIP = activeIP
        self.port = port
        self.certFingerprint = certFingerprint.lowercased()
        self.deviceId = deviceId
        self.deviceToken = deviceToken
        self.pairedAtEpochMs = pairedAtEpochMs
    }

    public var certShortCode: String {
        PairingValidator.formatShortCode(certFingerprint)
    }
}

/// 服务端 `GET /api/v1/cert-info` 响应。
public struct CertInfoResponse: Codable, Equatable, Sendable {
    public let serverId: String
    public let pcName: String?
    public let certFingerprint: String
    public let certShortCode: String?
    public let protocolVersion: Int?
    public let tlsVersion: String?
}

/// 客户端 `POST /api/v1/pair` 请求体（严格不携带 `androidVersion`）。
public struct PairRequestPayload: Codable, Equatable, Sendable {
    public let code: String
    public let deviceName: String
    public let appVersion: String

    public init(code: String, deviceName: String, appVersion: String) {
        self.code = code
        self.deviceName = deviceName
        self.appVersion = appVersion
    }
}

/// 服务端 `POST /api/v1/pair` 成功响应。
public struct PairResponsePayload: Codable, Equatable, Sendable {
    public let serverId: String
    public let deviceId: String
    public let deviceToken: String
    public let pcName: String?
    public let protocolVersion: Int?
    public let certFingerprint: String?
}

/// 服务端 `hello` 严格解码错误（禁止用本地缓存伪造缺失或非法身份字段）。
public enum ServerHelloDecodeError: LocalizedError, Equatable, Sendable {
    case missingOrEmptyServerId
    case missingOrInvalidProtocolVersion

    public var errorDescription: String? {
        switch self {
        case .missingOrEmptyServerId:
            return "电脑端 hello 缺少有效的 serverId，已拒绝建立会话"
        case .missingOrInvalidProtocolVersion:
            return "电脑端 hello 缺少合法的整数 protocolVersion，已拒绝建立会话"
        }
    }
}

/// WebSocket 首包 `hello` 所宣告的电脑端实时能力（未知字段自动忽略）。
public struct ServerHelloState: Codable, Equatable, Sendable {
    public var serverId: String
    public var pcName: String
    public var protocolVersion: Int
    public var multiDeviceSupported: Bool
    public var virtualMicReady: Bool
    public var virtualMicSinkLabel: String
    public var virtualMicInputLabel: String
    public var micSelected: Bool
    public var supportedSampleRates: [Int]
    public var supportedEncodings: [String]
    public var ocrSupported: Bool
    public var ocrReady: Bool
    public var refineReady: Bool
    public var refineModelLabel: String

    public init(
        serverId: String = "",
        pcName: String = "Windows 电脑",
        protocolVersion: Int = 1,
        multiDeviceSupported: Bool = true,
        virtualMicReady: Bool = false,
        virtualMicSinkLabel: String = "",
        virtualMicInputLabel: String = "",
        micSelected: Bool = false,
        supportedSampleRates: [Int] = [16000, 24000, 48000],
        supportedEncodings: [String] = ["pcm_s16le", "ima_adpcm"],
        ocrSupported: Bool = false,
        ocrReady: Bool = false,
        refineReady: Bool = false,
        refineModelLabel: String = ""
    ) {
        self.serverId = serverId
        self.pcName = pcName
        self.protocolVersion = protocolVersion
        self.multiDeviceSupported = multiDeviceSupported
        self.virtualMicReady = virtualMicReady
        self.virtualMicSinkLabel = virtualMicSinkLabel
        self.virtualMicInputLabel = virtualMicInputLabel
        self.micSelected = micSelected
        self.supportedSampleRates = supportedSampleRates
        self.supportedEncodings = supportedEncodings
        self.ocrSupported = ocrSupported
        self.ocrReady = ocrReady
        self.refineReady = refineReady
        self.refineModelLabel = refineModelLabel
    }

    public static func decode(from jsonDict: [String: Any], fallbackHost: PairedHostCredential?) -> ServerHelloState {
        let rates = (jsonDict["supportedSampleRates"] as? [Any])?.compactMap { ($0 as? NSNumber)?.intValue } ?? [16000, 24000, 48000]
        let encodings = (jsonDict["supportedEncodings"] as? [Any])?.compactMap { $0 as? String } ?? ["pcm_s16le"]
        return ServerHelloState(
            serverId: (jsonDict["serverId"] as? String) ?? fallbackHost?.serverId ?? "",
            pcName: (jsonDict["pcName"] as? String) ?? fallbackHost?.pcName ?? "Windows 电脑",
            protocolVersion: (jsonDict["protocolVersion"] as? NSNumber)?.intValue ?? 1,
            multiDeviceSupported: (jsonDict["multiDeviceSupported"] as? Bool) ?? false,
            virtualMicReady: (jsonDict["virtualMicReady"] as? Bool) ?? false,
            virtualMicSinkLabel: (jsonDict["virtualMicSinkLabel"] as? String) ?? "",
            virtualMicInputLabel: (jsonDict["virtualMicInputLabel"] as? String) ?? "",
            micSelected: (jsonDict["micSelected"] as? Bool) ?? false,
            supportedSampleRates: rates,
            supportedEncodings: encodings,
            ocrSupported: (jsonDict["ocrSupported"] as? Bool) ?? false,
            ocrReady: (jsonDict["ocrReady"] as? Bool) ?? false,
            refineReady: (jsonDict["refineReady"] as? Bool) ?? false,
            refineModelLabel: (jsonDict["refineModelLabel"] as? String) ?? ""
        )
    }

    /// 严格解码 `hello`：必须显式包含非空 `serverId` 与合法整数 `protocolVersion`（排除 Bool / 浮点 / 缺失）。
    public static func decodeStrict(
        from jsonDict: [String: Any],
        fallbackPCName: String? = nil
    ) -> Result<ServerHelloState, ServerHelloDecodeError> {
        guard let rawServerId = jsonDict["serverId"] as? String else {
            return .failure(.missingOrEmptyServerId)
        }
        let serverId = rawServerId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !serverId.isEmpty else {
            return .failure(.missingOrEmptyServerId)
        }

        guard let versionNumber = jsonDict["protocolVersion"] as? NSNumber,
              CFGetTypeID(versionNumber) != CFBooleanGetTypeID() else {
            return .failure(.missingOrInvalidProtocolVersion)
        }
        let doubleVal = versionNumber.doubleValue
        let intVal = versionNumber.intValue
        guard doubleVal.isFinite, doubleVal == Double(intVal) else {
            return .failure(.missingOrInvalidProtocolVersion)
        }

        let rates = (jsonDict["supportedSampleRates"] as? [Any])?.compactMap { num -> Int? in
            guard let n = num as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
            return n.intValue
        } ?? [16000, 24000, 48000]
        let encodings = (jsonDict["supportedEncodings"] as? [Any])?.compactMap { $0 as? String } ?? ["pcm_s16le"]
        let rawName = (jsonDict["pcName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let pcName = (rawName?.isEmpty == false ? rawName! : nil) ?? fallbackPCName ?? "Windows 电脑"

        return .success(ServerHelloState(
            serverId: serverId,
            pcName: pcName,
            protocolVersion: intVal,
            multiDeviceSupported: (jsonDict["multiDeviceSupported"] as? Bool) ?? false,
            virtualMicReady: (jsonDict["virtualMicReady"] as? Bool) ?? false,
            virtualMicSinkLabel: (jsonDict["virtualMicSinkLabel"] as? String) ?? "",
            virtualMicInputLabel: (jsonDict["virtualMicInputLabel"] as? String) ?? "",
            micSelected: (jsonDict["micSelected"] as? Bool) ?? false,
            supportedSampleRates: rates,
            supportedEncodings: encodings,
            ocrSupported: (jsonDict["ocrSupported"] as? Bool) ?? false,
            ocrReady: (jsonDict["ocrReady"] as? Bool) ?? false,
            refineReady: (jsonDict["refineReady"] as? Bool) ?? false,
            refineModelLabel: (jsonDict["refineModelLabel"] as? String) ?? ""
        ))
    }
}

// MARK: - 控制消息编码与入站解析

public enum WirePhoneMode: String, Codable, Sendable {
    case mic
    case systemMic = "system_mic"
    case text
    case transfer
}

public enum OutboundControlMessage {
    public static func modeState(_ mode: WirePhoneMode) -> String {
        encodeJSON(["type": "mode.state", "mode": mode.rawValue])
    }

    public static func systemMicAudioStart(
        sessionId: String,
        encoding: String = "pcm_s16le",
        sampleRate: Int = 48_000,
        channels: Int = 1,
        frameMs: Int = 20,
        dictate: Bool = false
    ) -> String {
        encodeJSON([
            "type": "audio.start",
            "sessionId": sessionId.lowercased(),
            "purpose": dictate ? "dictate" : "system_mic",
            "encoding": encoding,
            "sampleRate": sampleRate,
            "channels": channels,
            "frameMs": frameMs
        ])
    }

    public static func audioEnd(sessionId: String, totalFrames: Int, totalSamples: Int) -> String {
        encodeJSON([
            "type": "audio.end",
            "sessionId": sessionId.lowercased(),
            "totalFrames": totalFrames,
            "totalSamples": totalSamples
        ])
    }

    public static func audioCancel(sessionId: String, reason: String) -> String {
        encodeJSON([
            "type": "audio.cancel",
            "sessionId": sessionId.lowercased(),
            "reason": reason
        ])
    }

    public static func textSend(
        msgId: String,
        text: String,
        refine: String = "raw",
        createdAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> String {
        encodeJSON([
            "type": "text.send",
            "msgId": msgId.lowercased(),
            "text": text,
            "refine": refine,
            "createdAt": createdAtMs
        ])
    }

    public static func remoteAck(
        triggerId: String,
        action: String,
        ok: Bool,
        reason: String,
        detail: String
    ) -> String {
        encodeJSON([
            "type": "remote.ack",
            "triggerId": triggerId,
            "action": action,
            "ok": ok,
            "reason": reason,
            "detail": detail
        ])
    }

    private static func encodeJSON(_ dict: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
              let str = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return str
    }
}

public enum InboundServerEvent: Equatable, Sendable {
    case hello(ServerHelloState)
    case helloInvalid(ServerHelloDecodeError)
    case audioAck(sessionId: String, purpose: String, status: String, sampleRate: Int, encoding: String)
    case audioRejected(sessionId: String, reason: String)
    case audioResult(sessionId: String, purpose: String, status: String, reason: String?, text: String?)
    case textAck(msgId: String, status: String, reason: String?, refined: Bool)
    case remoteTrigger(triggerId: String, action: String, reason: String)
    case pong
    case ignored(type: String)

    public static func parse(
        rawText: String,
        fallbackHost: PairedHostCredential? = nil,
        strictHello: Bool = false
    ) -> InboundServerEvent? {
        guard let data = rawText.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else {
            return nil
        }

        switch type {
        case "hello":
            if strictHello {
                switch ServerHelloState.decodeStrict(from: obj, fallbackPCName: fallbackHost?.pcName) {
                case .success(let state):
                    return .hello(state)
                case .failure(let err):
                    return .helloInvalid(err)
                }
            }
            return .hello(ServerHelloState.decode(from: obj, fallbackHost: fallbackHost))
        case "audio.ack":
            return .audioAck(
                sessionId: ((obj["sessionId"] as? String) ?? "").lowercased(),
                purpose: (obj["purpose"] as? String) ?? "system_mic",
                status: (obj["status"] as? String) ?? "",
                sampleRate: (obj["sampleRate"] as? NSNumber)?.intValue ?? 48_000,
                encoding: (obj["encoding"] as? String) ?? "pcm_s16le"
            )
        case "audio.rejected":
            return .audioRejected(
                sessionId: ((obj["sessionId"] as? String) ?? "").lowercased(),
                reason: (obj["reason"] as? String) ?? "电脑端拒绝开启麦克风"
            )
        case "audio.result":
            return .audioResult(
                sessionId: ((obj["sessionId"] as? String) ?? "").lowercased(),
                purpose: (obj["purpose"] as? String) ?? "dictate",
                status: (obj["status"] as? String) ?? "",
                reason: obj["reason"] as? String,
                text: obj["text"] as? String
            )
        case "text.ack":
            return .textAck(
                msgId: ((obj["msgId"] as? String) ?? "").lowercased(),
                status: (obj["status"] as? String) ?? "",
                reason: obj["reason"] as? String,
                refined: (obj["refined"] as? Bool) ?? false
            )
        case "remote.trigger":
            return .remoteTrigger(
                triggerId: (obj["triggerId"] as? String) ?? "",
                action: (obj["action"] as? String) ?? "",
                reason: (obj["reason"] as? String) ?? ""
            )
        case "pong":
            return .pong
        default:
            return .ignored(type: type)
        }
    }
}

// MARK: - 通用麦会话隔离状态机（严防迟到旧回执误关新会话）

public struct AudioSessionGuard: Equatable, Sendable {
    public enum Phase: Equatable, Sendable {
        case idle
        case awaitingAck(sessionId: String, initialMuted: Bool)
        case streaming(sessionId: String, muted: Bool, sentFrames: Int)
    }

    public enum TransitionAction: Equatable, Sendable {
        case none
        case startStreaming(sessionId: String, initialMuted: Bool)
        case stopCaptureDueToRejection(sessionId: String, reason: String)
        case stopCaptureDueToPrimaryChanged(sessionId: String)
        case stopCaptureDueToServerEnded(sessionId: String, status: String, reason: String?)
    }

    public private(set) var phase: Phase = .idle

    public init() {}

    public var activeSessionId: String? {
        switch phase {
        case .idle:
            return nil
        case .awaitingAck(let sid, _), .streaming(let sid, _, _):
            return sid
        }
    }

    public var isOccupyingMicrophone: Bool {
        activeSessionId != nil
    }

    public var isMuted: Bool {
        switch phase {
        case .idle:
            return false
        case .awaitingAck(_, let initialMuted):
            return initialMuted
        case .streaming(_, let muted, _):
            return muted
        }
    }

    public mutating func beginSession(sessionId: String, initialMuted: Bool = false) {
        phase = .awaitingAck(sessionId: sessionId.lowercased(), initialMuted: initialMuted)
    }

    public mutating func setMuted(_ muted: Bool) {
        switch phase {
        case .idle:
            break
        case .awaitingAck(let sid, _):
            phase = .awaitingAck(sessionId: sid, initialMuted: muted)
        case .streaming(let sid, _, let frames):
            phase = .streaming(sessionId: sid, muted: muted, sentFrames: frames)
        }
    }

    public mutating func recordFrameSent() {
        if case .streaming(let sid, let muted, let frames) = phase {
            phase = .streaming(sessionId: sid, muted: muted, sentFrames: frames + 1)
        }
    }

    /// 本地主动停止或异常中断：立即重置为 idle 并返回刚结束的会话快照（含当时静音态）。
    public mutating func terminateLocally() -> (sessionId: String, sentFrames: Int, wasStreaming: Bool, wasMuted: Bool)? {
        switch phase {
        case .idle:
            return nil
        case .awaitingAck(let sid, let initialMuted):
            phase = .idle
            return (sid, 0, false, initialMuted)
        case .streaming(let sid, let muted, let frames):
            phase = .idle
            return (sid, frames, true, muted)
        }
    }

    /// 处理服务端入站消息：严格匹配当前活动 `sessionId`，忽略任何旧会话迟到回执。
    public mutating func handleServerEvent(_ event: InboundServerEvent) -> TransitionAction {
        guard let currentSid = activeSessionId else {
            return .none
        }

        switch event {
        case .audioAck(let sid, _, let status, _, _):
            guard sid == currentSid, case .awaitingAck(_, let initialMuted) = phase, status == "recording" else {
                return .none
            }
            phase = .streaming(sessionId: currentSid, muted: initialMuted, sentFrames: 0)
            return .startStreaming(sessionId: currentSid, initialMuted: initialMuted)

        case .audioRejected(let sid, let reason):
            guard sid == currentSid else { return .none }
            phase = .idle
            return .stopCaptureDueToRejection(sessionId: currentSid, reason: reason)

        case .audioResult(let sid, _, let status, let reason, _):
            guard sid == currentSid else { return .none }
            phase = .idle
            if reason == "primary_changed" {
                return .stopCaptureDueToPrimaryChanged(sessionId: currentSid)
            }
            return .stopCaptureDueToServerEnded(sessionId: currentSid, status: status, reason: reason)

        default:
            return .none
        }
    }
}

// MARK: - 文本发送幂等追踪器（未改稿重试复用同一 msgId，编辑后新建 msgId）

public struct TextSubmissionTracker: Equatable, Sendable {
    public private(set) var lastText: String?
    public private(set) var activeMsgId: String?

    public init() {}

    public mutating func prepareMsgId(for text: String, refine: String = "raw") -> String {
        let key = "\(refine)::\(text)"
        if let existingKey = lastText, existingKey == key, let existingId = activeMsgId {
            return existingId
        }
        let freshId = UUID().uuidString.lowercased()
        lastText = key
        activeMsgId = freshId
        return freshId
    }

    public mutating func markCompleted(msgId: String) {
        if activeMsgId == msgId.lowercased() {
            lastText = nil
            activeMsgId = nil
        }
    }
}

// MARK: - 隐私安全诊断记录器（严禁记录题目、令牌、二维码、音频或口述正文）

public struct DiagnosticEntry: Identifiable, Equatable, Codable, Sendable {
    public let id: UUID
    public let timestampMs: Int64
    public let category: String
    public let code: String
    public let audioRoute: String?
    public let frameStats: String?

    public init(
        id: UUID = UUID(),
        timestampMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        category: String,
        code: String,
        audioRoute: String? = nil,
        frameStats: String? = nil
    ) {
        self.id = id
        self.timestampMs = timestampMs
        self.category = DiagnosticRedactor.sanitize(category)
        self.code = DiagnosticRedactor.sanitize(code)
        self.audioRoute = audioRoute.map(DiagnosticRedactor.sanitize)
        self.frameStats = frameStats.map(DiagnosticRedactor.sanitize)
    }
}

public enum DiagnosticRedactor {
    private static let forbiddenPatterns: [NSRegularExpression] = [
        // 拦截 Bearer Token / Base64URL 长凭据 / 完整二维码 JSON / data:image
        try? NSRegularExpression(pattern: #"Bearer\s+[A-Za-z0-9._~+/=-]+"#, options: [.caseInsensitive]),
        try? NSRegularExpression(pattern: #"data:image/[^\s]+"#, options: [.caseInsensitive]),
        try? NSRegularExpression(pattern: #"\"(?:deviceToken|code|fp|ips)\"\s*:\s*\"[^\"]*\""#, options: [.caseInsensitive]),
        try? NSRegularExpression(pattern: #"\b[0-9a-f]{64}\b"#, options: [.caseInsensitive])
    ].compactMap { $0 }

    public static func sanitize(_ raw: String) -> String {
        var out = raw
        for regex in forbiddenPatterns {
            let range = NSRange(out.startIndex..<out.endIndex, in: out)
            out = regex.stringByReplacingMatches(in: out, options: [], range: range, withTemplate: "[REDACTED]")
        }
        if out.count > 160 {
            out = String(out.prefix(160))
        }
        return out
    }
}
