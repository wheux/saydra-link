import CryptoKit
import Foundation

/// 局域网配对二维码解析、安全地址边界校验与 TLS 叶证书 SHA-256 指纹核验工具。
public struct PairingQRPayload: Codable, Equatable, Sendable {
    public let v: Int
    public let sid: String
    public let ips: [String]
    public let port: Int
    public let fp: String
    public let code: String
    public let exp: Int64
    public let name: String

    public init(
        v: Int = 1,
        sid: String,
        ips: [String],
        port: Int = 48765,
        fp: String,
        code: String,
        exp: Int64,
        name: String
    ) {
        self.v = v
        self.sid = sid
        self.ips = ips
        self.port = port
        self.fp = fp.lowercased()
        self.code = code
        self.exp = exp
        self.name = name
    }
}

public enum PairingValidationError: LocalizedError, Equatable {
    case invalidJSON
    case unsupportedVersion(Int)
    case emptyOrInvalidLanIPs
    case invalidPort(Int)
    case invalidFingerprint
    case invalidPairCode
    case expired
    case invalidShortCode
    case identityMismatch(String)

    public var errorDescription: String? {
        switch self {
        case .invalidJSON:
            return "二维码格式无效，请扫描 Saydra Link 电脑端「手机互联」生成的配对二维码"
        case .unsupportedVersion(let v):
            return "不支持的配对协议版本（v=\(v)），请确认双端均为 0.7.0 或兼容版本"
        case .emptyOrInvalidLanIPs:
            return "缺少合法的局域网 IPv4 地址（仅支持私有局域网、Tailscale 组网或本机回环地址）"
        case .invalidPort(let p):
            return "端口号无效（\(p)），合法范围为 1 ~ 65535"
        case .invalidFingerprint:
            return "电脑证书 SHA-256 指纹格式无效（必须为 64 位十六进制）"
        case .invalidPairCode:
            return "一次性配对码格式无效（必须为 6 位数字）"
        case .expired:
            return "配对二维码已过期（有效期 120 秒），请在电脑端点击「刷新」后重新扫码"
        case .invalidShortCode:
            return "请输入电脑端显示的 8 位证书校验短码（例如 A1B2-C3D4）"
        case .identityMismatch(let detail):
            return "电脑证书或身份校验未通过：\(detail)"
        }
    }
}

public enum PairingValidator {
    /// 解析并严格校验扫码得到的 JSON 字符串。
    public static func parseAndValidateQR(
        rawJSON: String,
        nowEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws -> PairingQRPayload {
        let trimmed = rawJSON.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let data = trimmed.data(using: .utf8),
              let rawObj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw PairingValidationError.invalidJSON
        }

        let version = (rawObj["v"] as? NSNumber)?.intValue ?? 0
        guard version == 1 else {
            throw PairingValidationError.unsupportedVersion(version)
        }

        let rawIPs = (rawObj["ips"] as? [Any])?.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) } ?? []
        let validIPs = rawIPs.filter { isAllowedLanOrOverlayIPv4($0) }
        guard !validIPs.isEmpty else {
            throw PairingValidationError.emptyOrInvalidLanIPs
        }

        let port = (rawObj["port"] as? NSNumber)?.intValue ?? 0
        guard (1...65535).contains(port) else {
            throw PairingValidationError.invalidPort(port)
        }

        let fp = ((rawObj["fp"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard isValidSHA256Hex(fp) else {
            throw PairingValidationError.invalidFingerprint
        }

        let code = ((rawObj["code"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidSixDigitCode(code) else {
            throw PairingValidationError.invalidPairCode
        }

        let exp = (rawObj["exp"] as? NSNumber)?.int64Value ?? 0
        if exp <= 0 || nowEpochMs > exp {
            throw PairingValidationError.expired
        }

        let sid = ((rawObj["sid"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let pcName = ((rawObj["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        return PairingQRPayload(
            v: version,
            sid: sid,
            ips: validIPs,
            port: port,
            fp: fp,
            code: code,
            exp: exp,
            name: pcName.isEmpty ? "Windows 电脑" : pcName
        )
    }

    /// 校验是否为允许直连的局域网 / USB 共享 / Tailscale CGNAT / 回环 IPv4 地址（拒绝公网任意主机与通配地址）。
    public static func isAllowedLanOrOverlayIPv4(_ host: String) -> Bool {
        let parts = host.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return false }
        var octets: [Int] = []
        octets.reserveCapacity(4)
        for p in parts {
            guard !p.isEmpty, p.allSatisfy(\.isNumber), let val = Int(p), (0...255).contains(val) else {
                return false
            }
            if p.count > 1 && p.first == "0" {
                return false
            }
            octets.append(val)
        }
        let a = octets[0]
        let b = octets[1]
        // 拒绝 0.0.0.0、广播 255.255.255.255 及链路本地 169.254.x.x
        if a == 0 || a == 255 { return false }
        if a == 169 && b == 254 { return false }
        // RFC 1918 私有局域网：10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
        if a == 10 { return true }
        if a == 172 && (16...31).contains(b) { return true }
        if a == 192 && b == 168 { return true }
        // Tailscale / ZeroTier CGNAT 异地组网段：100.64.0.0/10
        if a == 100 && (64...127).contains(b) { return true }
        // 本机回环 / USB 隧道：127.0.0.1
        if a == 127 && octets[1] == 0 && octets[2] == 0 && octets[3] == 1 { return true }
        return false
    }

    public static func isValidSHA256Hex(_ text: String) -> Bool {
        guard text.count == 64 else { return false }
        return text.utf8.allSatisfy { b in
            (b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x66) || (b >= 0x41 && b <= 0x46)
        }
    }

    public static func isValidSixDigitCode(_ code: String) -> Bool {
        code.count == 6 && code.utf8.allSatisfy { $0 >= 0x30 && $0 <= 0x39 }
    }

    /// 归一化用户输入的 8 位证书短码（例如 `"a1b2-c3d4"` -> `"A1B2C3D4"`）。
    public static func normalizeShortCode(_ raw: String) throws -> String {
        let cleaned = raw
            .replacingOccurrences(of: "-", with: "")
            .replacingOccurrences(of: " ", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .uppercased()
        guard cleaned.count == 8,
              cleaned.utf8.allSatisfy({ ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x46) }) else {
            throw PairingValidationError.invalidShortCode
        }
        return cleaned
    }

    /// 将完整指纹或 8 位前缀格式化为 `A1B2-C3D4` 展示形式。
    public static func formatShortCode(_ fingerprintOrPrefix: String) -> String {
        let cleaned = fingerprintOrPrefix
            .replacingOccurrences(of: "-", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .uppercased()
        guard cleaned.count >= 8 else { return cleaned }
        let p0 = cleaned.prefix(4)
        let p1 = cleaned.dropFirst(4).prefix(4)
        return "\(p0)-\(p1)"
    }

    /// 计算叶证书 DER 字节的 64 位小写 SHA-256 十六进制指纹。
    public static func sha256Hex(ofDER derData: Data) -> String {
        let digest = SHA256.hash(data: derData)
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    /// 常量时间比对两个十六进制指纹字符串，防止时序侧信道并确保大小写无关精确匹配。
    public static func constantTimeFingerprintEquals(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().utf8)
        let b = Array(rhs.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().utf8)
        guard a.count == 64, a.count == b.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<a.count {
            diff |= (a[i] ^ b[i])
        }
        return diff == 0
    }
}
