import Foundation
import SaydraLinkCore
import Security

/// 定向主机 TLS 握手叶证书 DER SHA-256 指纹钉扎委托（HTTPS 与 WSS 共用）。
/// - 仅对当前目标 `(expectedHost, expectedPort)` 生效，拒绝其他任何主机与跨主机 HTTP 重定向。
/// - 严禁全局关闭 TLS 校验。
public final class PinnedTLSSessionDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate, URLSessionWebSocketDelegate {
    public enum PinningMode {
        /// 完整比对 64 位小写 SHA-256 十六进制指纹（用于扫码配对及全部已配对 HTTPS / WSS 连接）
        case exactFingerprint(String)
        /// 手动配对第一步探测 `/api/v1/cert-info`：核对电脑显示的 8 位短码并捕获完整 64 位指纹
        case shortCodeProbe(expectedShortCode8: String, onCapturedFingerprint: (String) -> Void)
    }

    public struct WebSocketCallbacks {
        public var onOpen: ((String?) -> Void)?
        public var onClose: ((URLSessionWebSocketTask.CloseCode, Data?) -> Void)?
        public var onComplete: ((HTTPURLResponse?, Error?, Bool) -> Void)?

        public init(
            onOpen: ((String?) -> Void)? = nil,
            onClose: ((URLSessionWebSocketTask.CloseCode, Data?) -> Void)? = nil,
            onComplete: ((HTTPURLResponse?, Error?, Bool) -> Void)? = nil
        ) {
            self.onOpen = onOpen
            self.onClose = onClose
            self.onComplete = onComplete
        }
    }

    private let expectedHost: String
    private let expectedPort: Int
    private let pinningMode: PinningMode
    private let wsCallbacks: WebSocketCallbacks?
    private let lock = NSLock()
    private var _didFailCertificatePinning = false

    public var didFailCertificatePinning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _didFailCertificatePinning
    }

    public init(
        expectedHost: String,
        expectedPort: Int,
        pinningMode: PinningMode,
        wsCallbacks: WebSocketCallbacks? = nil
    ) {
        self.expectedHost = expectedHost.trimmingCharacters(in: .whitespacesAndNewlines)
        self.expectedPort = expectedPort
        self.pinningMode = pinningMode
        self.wsCallbacks = wsCallbacks
        super.init()
    }

    private func markPinningFailure() {
        lock.lock()
        _didFailCertificatePinning = true
        lock.unlock()
    }

    // MARK: - 拦截所有 HTTP 重定向（严禁跨主机跟随重定向泄露凭据）

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }

    // MARK: - TLS 叶证书 DER SHA-256 指纹核验

    public func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              space.host == expectedHost,
              space.port == expectedPort,
              let serverTrust = space.serverTrust,
              let certChain = SecTrustCopyCertificateChain(serverTrust),
              CFArrayGetCount(certChain) > 0,
              let firstCertPtr = CFArrayGetValueAtIndex(certChain, 0) else {
            markPinningFailure()
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }

        let leafCert = Unmanaged<SecCertificate>.fromOpaque(firstCertPtr).takeUnretainedValue()
        let derData = SecCertificateCopyData(leafCert) as Data
        let actualFingerprint = PairingValidator.sha256Hex(ofDER: derData)

        switch pinningMode {
        case .exactFingerprint(let expectedFp):
            if PairingValidator.constantTimeFingerprintEquals(actualFingerprint, expectedFp) {
                completionHandler(.useCredential, URLCredential(trust: serverTrust))
            } else {
                markPinningFailure()
                completionHandler(.cancelAuthenticationChallenge, nil)
            }

        case .shortCodeProbe(let expectedShortCode8, let onCaptured):
            let actualPrefix = String(actualFingerprint.prefix(8)).uppercased()
            if expectedShortCode8.count == 8 && actualPrefix == expectedShortCode8.uppercased() {
                onCaptured(actualFingerprint)
                completionHandler(.useCredential, URLCredential(trust: serverTrust))
            } else {
                markPinningFailure()
                completionHandler(.cancelAuthenticationChallenge, nil)
            }
        }
    }

    // MARK: - WebSocket 生命周期回调

    public func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        wsCallbacks?.onOpen?(`protocol`)
    }

    public func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        wsCallbacks?.onClose?(closeCode, reason)
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: Error?
    ) {
        let httpResponse = task.response as? HTTPURLResponse
        wsCallbacks?.onComplete?(httpResponse, error, didFailCertificatePinning)
    }
}
