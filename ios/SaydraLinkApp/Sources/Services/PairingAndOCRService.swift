import Foundation
import SaydraLinkCore
import UIKit

/// 局域网 HTTPS 配对、换 IP 同身份核验与可选电脑公式 OCR 客户端。
public enum PairingServiceError: LocalizedError {
    case invalidAddress(String)
    case tlsCertificateMismatch
    case serverError(status: Int, message: String)
    case identityMismatch(String)
    case ocrPayloadTooLarge(Int)
    case ocrFailed(String)

    public var errorDescription: String? {
        switch self {
        case .invalidAddress(let msg):
            return msg
        case .tlsCertificateMismatch:
            return "TLS 证书 SHA-256 指纹与目标电脑不一致，已阻止发送配对码与凭据"
        case .serverError(let status, let message):
            return "\(message)（HTTP \(status)）"
        case .identityMismatch(let detail):
            return "电脑身份核验失败：\(detail)"
        case .ocrPayloadTooLarge(let bytes):
            return "单页图片编码后超过 12 MiB 协议上限（当前 \(bytes / 1024) KiB），请先框选单题后再试"
        case .ocrFailed(let reason):
            return reason
        }
    }
}

public final class PairingAndOCRService {
    public static let maxOCRHttpBodyBytes = 12 * 1024 * 1024 // 12 MiB 硬上限
    public static let appVersionString = "0.7.0"

    public init() {}

    /// 1. 扫码配对（单次消费配对码，严禁循环试码；逐候选 IP 仅在网络不可达时尝试下一网卡，400/401/429 立即中止）。
    public func pairWithQRCode(
        payload: PairingQRPayload,
        deviceName: String
    ) async throws -> PairedHostCredential {
        var lastError: Error?

        for ip in payload.ips {
            do {
                return try await submitPairRequest(
                    ip: ip,
                    port: payload.port,
                    code: payload.code,
                    expectedFingerprint: payload.fp,
                    expectedServerId: payload.sid,
                    allIPs: payload.ips,
                    fallbackPCName: payload.name,
                    deviceName: deviceName
                )
            } catch let err as PairingServiceError {
                // 若已收到服务端明确鉴权失败（400/401/429）或身份不匹配，禁止继续对其他 IP 重复试码
                switch err {
                case .serverError, .identityMismatch, .tlsCertificateMismatch:
                    throw err
                default:
                    lastError = err
                }
            } catch {
                lastError = error
            }
        }

        throw lastError ?? PairingServiceError.invalidAddress("无法连接电脑，请确认 iPad 与电脑处于同一局域网且电脑端已开启接收器")
    }

    /// 2. 手动配对：先通过 `GET /api/v1/cert-info` 核对 8 位证书短码并捕获完整 64 位指纹，再固定完整指纹提交配对码。
    public func pairManually(
        hostIP: String,
        port: Int,
        pairCode: String,
        certShortCode: String,
        deviceName: String
    ) async throws -> PairedHostCredential {
        let ip = hostIP.trimmingCharacters(in: .whitespacesAndNewlines)
        guard PairingValidator.isAllowedLanOrOverlayIPv4(ip) else {
            throw PairingValidationError.emptyOrInvalidLanIPs
        }
        guard (1...65535).contains(port) else {
            throw PairingValidationError.invalidPort(port)
        }
        let cleanCode = pairCode.replacingOccurrences(of: " ", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard PairingValidator.isValidSixDigitCode(cleanCode) else {
            throw PairingValidationError.invalidPairCode
        }
        let shortCode8 = try PairingValidator.normalizeShortCode(certShortCode)

        var capturedFingerprint = ""
        let probeDelegate = PinnedTLSSessionDelegate(
            expectedHost: ip,
            expectedPort: port,
            pinningMode: .shortCodeProbe(expectedShortCode8: shortCode8) { fp in
                capturedFingerprint = fp
            }
        )
        let probeSession = makeEphemeralSession(delegate: probeDelegate, timeout: 8)
        defer { probeSession.finishTasksAndInvalidate() }

        guard let certURL = URL(string: "https://\(ip):\(port)/api/v1/cert-info") else {
            throw PairingServiceError.invalidAddress("电脑地址格式无效")
        }

        let (certData, certResp) = try await performRequest(
            session: probeSession,
            request: URLRequest(url: certURL),
            delegate: probeDelegate
        )
        guard (200..<300).contains(certResp.statusCode) else {
            throw PairingServiceError.serverError(status: certResp.statusCode, message: "读取电脑证书信息失败")
        }
        let certInfo = try JSONDecoder().decode(CertInfoResponse.self, from: certData)
        guard !capturedFingerprint.isEmpty,
              PairingValidator.constantTimeFingerprintEquals(capturedFingerprint, certInfo.certFingerprint) else {
            throw PairingServiceError.identityMismatch("TLS 握手证书与接口报告指纹不一致，已中止配对")
        }

        return try await submitPairRequest(
            ip: ip,
            port: port,
            code: cleanCode,
            expectedFingerprint: capturedFingerprint,
            expectedServerId: certInfo.serverId,
            allIPs: [ip],
            fallbackPCName: certInfo.pcName ?? "Windows 电脑",
            deviceName: deviceName
        )
    }

    /// 3. 电脑换 IP 后复用原授权：必须通过原固定 64 位证书指纹 + 原 `serverId` 双重核验。
    public func verifyExistingHostAtNewAddress(
        existing: PairedHostCredential,
        newIP: String,
        newPort: Int
    ) async throws -> PairedHostCredential {
        let ip = newIP.trimmingCharacters(in: .whitespacesAndNewlines)
        guard PairingValidator.isAllowedLanOrOverlayIPv4(ip) else {
            throw PairingValidationError.emptyOrInvalidLanIPs
        }
        guard (1...65535).contains(newPort) else {
            throw PairingValidationError.invalidPort(newPort)
        }

        let delegate = PinnedTLSSessionDelegate(
            expectedHost: ip,
            expectedPort: newPort,
            pinningMode: .exactFingerprint(existing.certFingerprint)
        )
        let session = makeEphemeralSession(delegate: delegate, timeout: 6)
        defer { session.finishTasksAndInvalidate() }

        guard let url = URL(string: "https://\(ip):\(newPort)/api/v1/cert-info") else {
            throw PairingServiceError.invalidAddress("目标地址格式无效")
        }

        let (data, resp) = try await performRequest(
            session: session,
            request: URLRequest(url: url),
            delegate: delegate
        )
        guard (200..<300).contains(resp.statusCode) else {
            throw PairingServiceError.serverError(status: resp.statusCode, message: "新地址证书核验失败")
        }

        let certInfo = try JSONDecoder().decode(CertInfoResponse.self, from: data)
        if !existing.serverId.isEmpty && !certInfo.serverId.isEmpty && existing.serverId != certInfo.serverId {
            throw PairingServiceError.identityMismatch("新地址上的电脑 serverId 与已配对电脑不同，如需连接新电脑请重新扫码配对")
        }
        if !PairingValidator.constantTimeFingerprintEquals(certInfo.certFingerprint, existing.certFingerprint) {
            throw PairingServiceError.tlsCertificateMismatch
        }

        var updated = existing
        updated.activeIP = ip
        updated.port = newPort
        updated.pcName = certInfo.pcName ?? existing.pcName
        if !updated.ips.contains(ip) {
            updated.ips.insert(ip, at: 0)
        }
        return updated
    }

    /// 4. 可选电脑公式 OCR（走 HTTPS `POST /api/v1/ocr/recognize`, `delivery: "preview_only"`，预检请求体 < 12 MiB）。
    public func recognizeFormulaOnPC(
        host: PairedHostCredential,
        image: UIImage,
        subject: String = "auto",
        format: String = "markdown"
    ) async throws -> String {
        let requestBodyData = try buildBoundedOCRRequestJSON(image: image, subject: subject, format: format)

        let delegate = PinnedTLSSessionDelegate(
            expectedHost: host.activeIP,
            expectedPort: host.port,
            pinningMode: .exactFingerprint(host.certFingerprint)
        )
        let session = makeEphemeralSession(delegate: delegate, timeout: 35)
        defer { session.finishTasksAndInvalidate() }

        guard let url = URL(string: "https://\(host.activeIP):\(host.port)/api/v1/ocr/recognize") else {
            throw PairingServiceError.invalidAddress("OCR 服务地址无效")
        }

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(host.deviceToken)", forHTTPHeaderField: "Authorization")
        req.setValue(host.deviceId, forHTTPHeaderField: "X-Device-Id")
        req.httpBody = requestBodyData

        let (data, resp) = try await performRequest(session: session, request: req, delegate: delegate)
        let jsonObj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        let ok = (jsonObj["ok"] as? Bool) ?? false
        let text = (jsonObj["text"] as? String) ?? ""
        let errMsg = (jsonObj["error"] as? String) ?? "电脑端识别服务未返回文本（HTTP \(resp.statusCode)）"

        if (200..<300).contains(resp.statusCode), ok, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return text
        }
        throw PairingServiceError.ocrFailed(errMsg)
    }

    // MARK: - 内部辅助

    private func submitPairRequest(
        ip: String,
        port: Int,
        code: String,
        expectedFingerprint: String,
        expectedServerId: String,
        allIPs: [String],
        fallbackPCName: String,
        deviceName: String
    ) async throws -> PairedHostCredential {
        let delegate = PinnedTLSSessionDelegate(
            expectedHost: ip,
            expectedPort: port,
            pinningMode: .exactFingerprint(expectedFingerprint)
        )
        let session = makeEphemeralSession(delegate: delegate, timeout: 8)
        defer { session.finishTasksAndInvalidate() }

        guard let pairURL = URL(string: "https://\(ip):\(port)/api/v1/pair") else {
            throw PairingServiceError.invalidAddress("配对地址无效")
        }

        let trimmedName = deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        let payload = PairRequestPayload(
            code: code,
            deviceName: trimmedName.isEmpty ? "学习 iPad Pro" : String(trimmedName.prefix(60)),
            appVersion: Self.appVersionString
        )

        var req = URLRequest(url: pairURL)
        req.httpMethod = "POST"
        req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(payload)

        let (data, resp) = try await performRequest(session: session, request: req, delegate: delegate)
        guard (200..<300).contains(resp.statusCode) else {
            let errObj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])
            let serverMsg = (errObj?["error"] as? String) ?? "配对被电脑拒绝"
            throw PairingServiceError.serverError(status: resp.statusCode, message: serverMsg)
        }

        let decoded = try JSONDecoder().decode(PairResponsePayload.self, from: data)
        if let proto = decoded.protocolVersion, proto != 1 {
            throw PairingServiceError.identityMismatch("不支持的电脑端协议版本（v=\(proto)）")
        }
        if !expectedServerId.isEmpty && decoded.serverId != expectedServerId {
            throw PairingServiceError.identityMismatch("电脑返回的 serverId 与扫码身份不一致")
        }
        if let reportedFp = decoded.certFingerprint,
           !reportedFp.isEmpty,
           !PairingValidator.constantTimeFingerprintEquals(reportedFp, expectedFingerprint) {
            throw PairingServiceError.tlsCertificateMismatch
        }

        return PairedHostCredential(
            serverId: decoded.serverId,
            pcName: (decoded.pcName?.isEmpty == false ? decoded.pcName! : fallbackPCName),
            ips: allIPs,
            activeIP: ip,
            port: port,
            certFingerprint: expectedFingerprint,
            deviceId: decoded.deviceId,
            deviceToken: decoded.deviceToken
        )
    }

    private func buildBoundedOCRRequestJSON(image: UIImage, subject: String, format: String) throws -> Data {
        // 渐进调整分辨率上限与 JPEG 压缩率，确保包含 Base64 和 JSON 包装后严格小于 12 MiB
        let maxDimensions: [CGFloat] = [2400, 1800, 1400]
        let qualities: [CGFloat] = [0.85, 0.72, 0.58]

        for maxDim in maxDimensions {
            let resized = downscaleIfNeeded(image: image, maxDimension: maxDim)
            for q in qualities {
                guard let jpeg = resized.jpegData(compressionQuality: q) else { continue }
                let dataURL = "data:image/jpeg;base64,\(jpeg.base64EncodedString())"
                let dict: [String: Any] = [
                    "imageDataUrl": dataURL,
                    "subject": subject,
                    "format": format,
                    "delivery": "preview_only"
                ]
                if let body = try? JSONSerialization.data(withJSONObject: dict),
                   body.count < Self.maxOCRHttpBodyBytes - 32_768 {
                    return body
                }
            }
        }
        throw PairingServiceError.ocrPayloadTooLarge(Self.maxOCRHttpBodyBytes)
    }

    private func downscaleIfNeeded(image: UIImage, maxDimension: CGFloat) -> UIImage {
        let size = image.size
        let longest = max(size.width, size.height)
        guard longest > maxDimension, longest > 0 else { return image }
        let ratio = maxDimension / longest
        let targetSize = CGSize(width: floor(size.width * ratio), height: floor(size.height * ratio))
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1.0
        format.opaque = true
        return UIGraphicsImageRenderer(size: targetSize, format: format).image { _ in
            UIColor.white.setFill()
            UIRectFill(CGRect(origin: .zero, size: targetSize))
            image.draw(in: CGRect(origin: .zero, size: targetSize))
        }
    }

    private func makeEphemeralSession(delegate: PinnedTLSSessionDelegate, timeout: TimeInterval) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout + 5
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }

    private func performRequest(
        session: URLSession,
        request: URLRequest,
        delegate: PinnedTLSSessionDelegate
    ) async throws -> (Data, HTTPURLResponse) {
        do {
            let (data, response) = try await session.data(for: request)
            guard let httpResp = response as? HTTPURLResponse else {
                throw PairingServiceError.invalidAddress("无效的 HTTP 响应")
            }
            return (data, httpResp)
        } catch {
            if delegate.didFailCertificatePinning {
                throw PairingServiceError.tlsCertificateMismatch
            }
            throw error
        }
    }
}
