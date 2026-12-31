import Combine
import Foundation
import SaydraLinkCore

/// App 级持有的局域网 WSS 长连接与重连状态机。
/// - 严格校验证书 SHA-256 指纹与 `hello.serverId`；
/// - 精准区分 4003 / `X-Saydra-Auth-Reason: revoked` 明确撤销、4001/4002 同设备替换、身份变更、普通 401 与网络抖动；
/// - 仅维持单个退避重连任务，通过 `connectionGeneration` 彻底屏蔽旧连接迟到回调。
@MainActor
public final class LanConnectionManager: ObservableObject {
    public enum ConnectionPhase: Equatable {
        case unpaired
        case disconnected(reason: String)
        case connecting(endpoint: String, attempt: Int)
        case connected(pcName: String, endpoint: String)
        case pausedByReplacement(message: String)
        case pausedByIdentityAlert(message: String)
        case revoked(message: String)

        public var isConnected: Bool {
            if case .connected = self { return true }
            return false
        }
    }

    public struct TextDeliveryFeedback: Equatable, Identifiable {
        public let id = UUID()
        public let msgId: String
        public let status: String
        public let message: String
        public let isSuccess: Bool
    }

    @Published public private(set) var pairedHosts: [PairedHostCredential] = []
    @Published public private(set) var activeHost: PairedHostCredential?
    @Published public private(set) var phase: ConnectionPhase = .unpaired
    @Published public private(set) var helloState: ServerHelloState?
    @Published public private(set) var lastTextFeedback: TextDeliveryFeedback?

    /// 供 `SystemMicController` 订阅服务端入站事件与断线通知
    public var onServerEvent: ((InboundServerEvent) -> Void)?
    public var onConnectionLost: ((ConnectionLossReason) -> Void)?
    public var onReconnectedAuthenticated: ((PairedHostCredential, ServerHelloState) -> Void)?

    public enum ConnectionLossReason: Equatable {
        case networkTransient
        case replacedByPeer
        case explicitlyRevoked
        case identityMismatch
        case manualDisconnect
    }

    private let keychain: KeychainCredentialStore
    private let diagnostics: DiagnosticStore
    private var urlSession: URLSession?
    private var webSocketTask: URLSessionWebSocketTask?
    private var connectionGeneration: UInt64 = 0
    private var reconnectTask: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?
    private var reconnectAttempt: Int = 0
    private var isManualDisconnect: Bool = false
    private var desiredWireMode: WirePhoneMode = .systemMic
    private var lockSystemMicWireMode: Bool = false
    private var textTracker = TextSubmissionTracker()
    private var pendingTextWaiters: [String: CheckedContinuation<TextDeliveryFeedback, Never>] = [:]

    public init(keychain: KeychainCredentialStore, diagnostics: DiagnosticStore) {
        self.keychain = keychain
        self.diagnostics = diagnostics
        reloadHostsFromKeychain()
    }

    public func reloadHostsFromKeychain() {
        let state = keychain.loadState()
        pairedHosts = state.hosts
        if let activeId = state.activeServerId,
           let matched = state.hosts.first(where: { $0.serverId == activeId }) {
            activeHost = matched
        } else {
            activeHost = state.hosts.first
        }
        if activeHost == nil {
            phase = .unpaired
        } else if phase == .unpaired {
            phase = .disconnected(reason: "尚未连接电脑")
        }
    }

    public func savePairedHostAndConnect(_ host: PairedHostCredential) {
        let state = keychain.upsertHost(host, makeActive: true)
        pairedHosts = state.hosts
        activeHost = host
        diagnostics.record(category: "pair_saved", code: "ok_fp_\(host.certShortCode)")
        connect(reasonTag: "after_pair")
    }

    public func selectHost(_ host: PairedHostCredential) {
        disconnect(reasonTag: "switch_host")
        var state = keychain.loadState()
        state.activeServerId = host.serverId
        keychain.saveState(state)
        activeHost = host
        connect(reasonTag: "select_host")
    }

    public func forgetHost(serverId: String) {
        if activeHost?.serverId == serverId {
            onConnectionLost?(.manualDisconnect)
            teardownCurrentSocket(markManual: true)
        }
        let state = keychain.removeHost(serverId: serverId)
        pairedHosts = state.hosts
        activeHost = state.hosts.first { $0.serverId == state.activeServerId } ?? state.hosts.first
        helloState = nil
        phase = activeHost == nil ? .unpaired : .disconnected(reason: "已断开连接")
        diagnostics.record(category: "pair_removed", code: "user_forget")
    }

    /// 通用麦处于启动/推流期间锁定线上模式为 `system_mic`，防止切页误发 `text`/`mic` 导致电脑端停止通用麦。
    public func setSystemMicModeLock(_ locked: Bool) {
        lockSystemMicWireMode = locked
        if locked {
            desiredWireMode = .systemMic
            _ = sendControlText(OutboundControlMessage.modeState(.systemMic))
        }
    }

    public func updatePreferredWireMode(_ mode: WirePhoneMode) {
        if lockSystemMicWireMode && mode != .systemMic {
            return
        }
        desiredWireMode = mode
        if phase.isConnected {
            _ = sendControlText(OutboundControlMessage.modeState(mode))
        }
    }

    public func connect(reasonTag: String = "manual") {
        guard let target = activeHost else {
            phase = .unpaired
            return
        }
        isManualDisconnect = false
        reconnectAttempt = 0
        reconnectTask?.cancel()
        reconnectTask = nil
        diagnostics.record(category: "ws_connect", code: reasonTag)
        openSocket(for: target, candidateIndex: 0)
    }

    public func reconnectIfAppropriate(reasonTag: String) {
        guard activeHost != nil else { return }
        switch phase {
        case .connected, .connecting, .pausedByIdentityAlert, .pausedByReplacement, .revoked, .unpaired:
            return
        case .disconnected:
            connect(reasonTag: reasonTag)
        }
    }

    public func disconnect(reasonTag: String = "manual") {
        onConnectionLost?(.manualDisconnect)
        teardownCurrentSocket(markManual: true)
        helloState = nil
        if activeHost != nil {
            phase = .disconnected(reason: "已手动断开连接")
        } else {
            phase = .unpaired
        }
        diagnostics.record(category: "ws_disconnect", code: reasonTag)
    }

    @discardableResult
    public func sendControlText(_ jsonText: String) -> Bool {
        guard let task = webSocketTask, phase.isConnected else { return false }
        task.send(.string(jsonText)) { _ in }
        return true
    }

    public func sendBinaryAudioFrame(_ frameData: Data) async -> Bool {
        guard let task = webSocketTask, phase.isConnected else { return false }
        do {
            try await task.send(.data(frameData))
            return true
        } catch {
            return false
        }
    }

    /// 发送文字到电脑端（带 `msgId` 幂等追踪与 8 秒超时保护；超时保留原稿，未改稿重试沿用同一 `msgId`）。
    public func sendTextToPC(text: String, refine: String = "raw") async -> TextDeliveryFeedback {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return TextDeliveryFeedback(msgId: "", status: "empty", message: "发送内容不能为空", isSuccess: false)
        }
        guard phase.isConnected, webSocketTask != nil else {
            return TextDeliveryFeedback(msgId: "", status: "offline", message: "当前未连接电脑，原稿已保留", isSuccess: false)
        }

        let msgId = textTracker.prepareMsgId(for: trimmed, refine: refine)
        if !lockSystemMicWireMode {
            _ = sendControlText(OutboundControlMessage.modeState(.text))
        }
        let payload = OutboundControlMessage.textSend(msgId: msgId, text: trimmed, refine: refine)
        _ = sendControlText(payload)

        let feedback = await withCheckedContinuation { (cont: CheckedContinuation<TextDeliveryFeedback, Never>) in
            pendingTextWaiters[msgId] = cont
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 8_000_000_000)
                guard let self, let waiter = self.pendingTextWaiters.removeValue(forKey: msgId) else { return }
                let timeoutRes = TextDeliveryFeedback(
                    msgId: msgId,
                    status: "timeout",
                    message: "等待电脑确认超时，原稿已保留（未修改直接重试将自动防重）",
                    isSuccess: false
                )
                waiter.resume(returning: timeoutRes)
            }
        }
        lastTextFeedback = feedback
        return feedback
    }

    // MARK: - 内部 WebSocket 建立与代际隔离

    private func teardownCurrentSocket(markManual: Bool) {
        if markManual {
            isManualDisconnect = true
        }
        connectionGeneration &+= 1
        reconnectTask?.cancel()
        reconnectTask = nil
        heartbeatTask?.cancel()
        heartbeatTask = nil

        let oldTask = webSocketTask
        let oldSession = urlSession
        webSocketTask = nil
        urlSession = nil

        oldTask?.cancel(with: .normalClosure, reason: nil)
        oldSession?.invalidateAndCancel()
        failAllPendingTextWaiters(message: "连接已中断，原稿已保留")
    }

    private func failAllPendingTextWaiters(message: String) {
        let waiters = pendingTextWaiters
        pendingTextWaiters.removeAll()
        for (msgId, waiter) in waiters {
            waiter.resume(returning: TextDeliveryFeedback(
                msgId: msgId,
                status: "disconnected",
                message: message,
                isSuccess: false
            ))
        }
    }

    private func openSocket(for target: PairedHostCredential, candidateIndex: Int) {
        teardownCurrentSocket(markManual: false)
        let gen = connectionGeneration
        let candidateIPs = target.ips.isEmpty ? [target.activeIP] : target.ips
        let ip = candidateIndex == 0
            ? target.activeIP
            : candidateIPs[candidateIndex % candidateIPs.count]

        let endpoint = "\(ip):\(target.port)"
        phase = .connecting(endpoint: endpoint, attempt: reconnectAttempt)

        guard let wsURL = URL(string: "wss://\(ip):\(target.port)/ws/v1") else {
            phase = .disconnected(reason: "连接地址无效")
            return
        }

        let callbacks = PinnedTLSSessionDelegate.WebSocketCallbacks(
            onOpen: { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.handleSocketOpened(generation: gen, target: target, connectedIP: ip)
                }
            },
            onClose: { [weak self] closeCode, reasonData in
                let reasonStr = reasonData.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                Task { @MainActor [weak self] in
                    self?.handleSocketClosed(generation: gen, code: closeCode.rawValue, reason: reasonStr)
                }
            },
            onComplete: { [weak self] httpResp, err, certFailed in
                Task { @MainActor [weak self] in
                    self?.handleSocketCompleted(
                        generation: gen,
                        target: target,
                        httpResponse: httpResp,
                        error: err,
                        certPinningFailed: certFailed
                    )
                }
            }
        )

        let delegate = PinnedTLSSessionDelegate(
            expectedHost: ip,
            expectedPort: target.port,
            pinningMode: .exactFingerprint(target.certFingerprint),
            wsCallbacks: callbacks
        )

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.httpShouldSetCookies = false
        config.urlCache = nil

        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        var req = URLRequest(url: wsURL)
        req.setValue("Bearer \(target.deviceToken)", forHTTPHeaderField: "Authorization")
        req.setValue(target.deviceId, forHTTPHeaderField: "X-Device-Id")

        let task = session.webSocketTask(with: req)
        self.urlSession = session
        self.webSocketTask = task
        task.resume()
        receiveLoop(generation: gen, task: task, target: target)
    }

    private func handleSocketOpened(generation: UInt64, target: PairedHostCredential, connectedIP: String) {
        guard generation == connectionGeneration else { return }
        reconnectAttempt = 0
        phase = .connected(pcName: target.pcName, endpoint: "\(connectedIP):\(target.port)")
        diagnostics.record(category: "ws_open", code: "ok")
        _ = sendControlText(OutboundControlMessage.modeState(lockSystemMicWireMode ? .systemMic : desiredWireMode))
        startHeartbeat(generation: generation)
    }

    private func startHeartbeat(generation: UInt64) {
        heartbeatTask?.cancel()
        heartbeatTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 15_000_000_000)
                guard let self, self.connectionGeneration == generation, let task = self.webSocketTask else { return }
                task.sendPing { [weak self] error in
                    if error != nil {
                        Task { @MainActor [weak self] in
                            guard let self, self.connectionGeneration == generation else { return }
                            self.diagnostics.record(category: "ws_ping_timeout", code: "dead_socket")
                            self.handleTransientDisconnect(message: "连接心跳超时，正在重连…")
                        }
                    }
                }
            }
        }
    }

    private func receiveLoop(generation: UInt64, task: URLSessionWebSocketTask, target: PairedHostCredential) {
        task.receive { [weak self] result in
            Task { @MainActor [weak self] in
                guard let self, self.connectionGeneration == generation else { return }
                switch result {
                case .success(let message):
                    if case .string(let text) = message {
                        self.processInboundText(text, target: target, generation: generation)
                    }
                    self.receiveLoop(generation: generation, task: task, target: target)
                case .failure:
                    // 具体错误与 HTTP 响应头交由 didCompleteWithError / didCloseWith 统一分类处理
                    break
                }
            }
        }
    }

    private func processInboundText(_ rawText: String, target: PairedHostCredential, generation: UInt64) {
        guard generation == connectionGeneration,
              let event = InboundServerEvent.parse(rawText: rawText, fallbackHost: target) else {
            return
        }

        switch event {
        case .hello(let hello):
            if hello.protocolVersion != 1 {
                handleIdentityAlert(message: "电脑端协议版本不兼容（v=\(hello.protocolVersion)），已停止发送")
                return
            }
            if !target.serverId.isEmpty && !hello.serverId.isEmpty && target.serverId != hello.serverId {
                handleIdentityAlert(message: "电脑身份（serverId）发生变化，已阻止发送凭据与音频，请复核电脑身份")
                return
            }
            let wasFirstHello = (helloState == nil)
            helloState = hello
            phase = .connected(pcName: hello.pcName, endpoint: "\(target.activeIP):\(target.port)")
            if wasFirstHello {
                onReconnectedAuthenticated?(target, hello)
            }
            onServerEvent?(event)

        case .textAck(let msgId, let status, let reason, _):
            if status == "pasted" || status == "manual_copy" {
                textTracker.markCompleted(msgId: msgId)
            }
            let feedback = describeTextAck(msgId: msgId, status: status, reason: reason)
            if let waiter = pendingTextWaiters.removeValue(forKey: msgId) {
                waiter.resume(returning: feedback)
            } else {
                lastTextFeedback = feedback
            }
            onServerEvent?(event)

        case .remoteTrigger(let triggerId, let action, _):
            // 交接书 4.2.8：独立远程触发听写属下一阶段，必须诚实返回 ok=false 与清晰原因，严禁假装已开始
            let ack = OutboundControlMessage.remoteAck(
                triggerId: triggerId,
                action: action,
                ok: false,
                reason: "ipad_phase1_not_enabled",
                detail: "iPad 端首版未启用电脑远程触发独立听写；开启通用麦供音期间，电脑端快捷键可直接从 48kHz 音频流分流听写"
            )
            _ = sendControlText(ack)
            diagnostics.record(category: "remote_trigger", code: "nack_\(action)")

        default:
            onServerEvent?(event)
        }
    }

    private func describeTextAck(msgId: String, status: String, reason: String?) -> TextDeliveryFeedback {
        switch status {
        case "pasted":
            return TextDeliveryFeedback(
                msgId: msgId,
                status: status,
                message: "已送达电脑输入框（注：送达电脑不代表目标对话已发送，请在电脑端确认）",
                isSuccess: true
            )
        case "manual_copy":
            return TextDeliveryFeedback(
                msgId: msgId,
                status: status,
                message: "已写入电脑剪贴板，请在电脑端按 Ctrl+V 粘贴确认",
                isSuccess: true
            )
        default:
            return TextDeliveryFeedback(
                msgId: msgId,
                status: status,
                message: "电脑未能接收文本：\(reason ?? status)（本地原稿已完整保留）",
                isSuccess: false
            )
        }
    }

    private func handleSocketClosed(generation: UInt64, code: Int, reason: String) {
        guard generation == connectionGeneration else { return }
        diagnostics.record(category: "ws_closed", code: "code_\(code)")

        if code == 4003 {
            handleExplicitRevocation(message: "电脑端已撤销本 iPad 的配对授权，已立即停止采集并移除本地凭据")
            return
        }
        if code == 4001 || code == 4002 {
            // 同设备新连接替换旧连接：暂停抢连，保留配对
            onConnectionLost?(.replacedByPeer)
            teardownCurrentSocket(markManual: false)
            helloState = nil
            phase = .pausedByReplacement(message: "连接已被同一设备的新会话替换（已暂停自动抢连，点击「重新连接」可恢复）")
            return
        }
        if !isManualDisconnect {
            let msg = code == 1001
                ? "电脑端已暂停局域网接收器（保留原配对，正在等待恢复）"
                : "连接已断开（\(code)），正在尝试恢复连接"
            handleTransientDisconnect(message: msg)
        }
    }

    private func handleSocketCompleted(
        generation: UInt64,
        target: PairedHostCredential,
        httpResponse: HTTPURLResponse?,
        error: Error?,
        certPinningFailed: Bool
    ) {
        guard generation == connectionGeneration else { return }

        if certPinningFailed {
            handleIdentityAlert(message: "目标地址 \(target.activeIP):\(target.port) 的 TLS 证书与已配对电脑不匹配（可能路由器更换了 IP 或电脑重装），已阻止连接并保留记录供复核")
            return
        }

        if let http = httpResponse {
            let authReason = (http.value(forHTTPHeaderField: "X-Saydra-Auth-Reason") ?? "").lowercased()
            let remoteServerId = http.value(forHTTPHeaderField: "X-Saydra-Server-Id") ?? ""

            if (http.statusCode == 403 || http.statusCode == 401) && authReason == "revoked" {
                handleExplicitRevocation(message: "电脑端已明确撤销本 iPad 的授权，已停止录音并清除对应凭据")
                return
            }

            if !target.serverId.isEmpty && !remoteServerId.isEmpty && target.serverId != remoteServerId {
                handleIdentityAlert(message: "目标地址上的电脑 serverId 已变更，已阻止发送凭据，请在设置中核验或重新配对")
                return
            }

            if http.statusCode == 401 {
                // 非明确撤销的 401：绝不自动删除本地配对，也不死循环刷请求
                onConnectionLost?(.networkTransient)
                teardownCurrentSocket(markManual: false)
                helloState = nil
                diagnostics.record(category: "ws_auth_401", code: authReason.isEmpty ? "non_revoked" : authReason)
                phase = .pausedByReplacement(
                    message: "电脑拒绝了当前凭据（未标记撤销，本地配对已保留；请检查电脑接收器或重新配对）"
                )
                return
            }
        }

        if error != nil && !isManualDisconnect {
            handleTransientDisconnect(message: "无法连接 \(target.pcName)（网络波动或接收器未开启，正在重试）")
        }
    }

    private func handleExplicitRevocation(message: String) {
        let revokedId = activeHost?.serverId
        onConnectionLost?(.explicitlyRevoked)
        teardownCurrentSocket(markManual: true)
        helloState = nil
        if let sid = revokedId {
            let state = keychain.removeHost(serverId: sid)
            pairedHosts = state.hosts
            activeHost = state.hosts.first
        }
        diagnostics.record(category: "auth_revoked", code: "removed_credential")
        phase = .revoked(message: message)
    }

    private func handleIdentityAlert(message: String) {
        onConnectionLost?(.identityMismatch)
        teardownCurrentSocket(markManual: false)
        helloState = nil
        diagnostics.record(category: "identity_alert", code: "blocked")
        phase = .pausedByIdentityAlert(message: message)
    }

    private func handleTransientDisconnect(message: String) {
        guard !isManualDisconnect, let target = activeHost else { return }
        onConnectionLost?(.networkTransient)
        teardownCurrentSocket(markManual: false)
        helloState = nil
        phase = .disconnected(reason: message)

        // 1、2、4、8 秒指数退避 + 0~350ms 随机抖动，仅维持唯一一个重连任务
        let shift = min(reconnectAttempt, 3)
        let baseSeconds = Double(1 << shift)
        let jitterSeconds = Double.random(in: 0.0...0.35)
        let attemptIndex = reconnectAttempt + 1
        reconnectAttempt = attemptIndex

        reconnectTask = Task { @MainActor [weak self] in
            let nanos = UInt64((baseSeconds + jitterSeconds) * 1_000_000_000)
            try? await Task.sleep(nanoseconds: nanos)
            guard let self, !Task.isCancelled, !self.isManualDisconnect, let host = self.activeHost else { return }
            self.openSocket(for: host, candidateIndex: attemptIndex)
        }
        _ = target
    }
}
