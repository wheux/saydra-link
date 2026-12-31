import Combine
import Foundation
import SaydraLinkCore

/// App 级持有的局域网 WSS 长连接与重连状态机。
/// - 严格校验证书 SHA-256 指纹与 `hello.serverId` / 显式整数 `protocolVersion == 1`；
/// - 握手阶段使用 `.handshaking`（`isConnected == false`），仅在合法 `hello` 到达后才切换为 `.connected`；
/// - 精准区分 4003 / `X-Saydra-Auth-Reason: revoked` 明确撤销、4001/4002 同设备替换、身份变更、普通 401、手动断开与网络抖动；
/// - 仅维持单个退避重连任务，通过 `connectionGeneration` 彻底屏蔽旧连接迟到回调与跨主机误发。
@MainActor
public final class LanConnectionManager: ObservableObject {
    public enum ConnectionPhase: Equatable {
        case unpaired
        case disconnected(reason: String)
        case connecting(endpoint: String, attempt: Int)
        case handshaking(pcName: String, endpoint: String)
        case connected(pcName: String, endpoint: String)
        case pausedByReplacement(message: String)
        case pausedByIdentityAlert(message: String)
        case revoked(message: String)

        public var isConnected: Bool {
            if case .connected = self { return true }
            return false
        }

        public var isHandshakingOrConnecting: Bool {
            switch self {
            case .connecting, .handshaking:
                return true
            default:
                return false
            }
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
    @Published private(set) var studyInfo: [String:String] = [:]
    private var studyRequest = ""
    private var studySource = ""
    private var studyTime = Date.distantPast
    func queryStudy(_ source: String, peek: String, check: Bool) {
        if studySource != source || Date().timeIntervalSince(studyTime) > 3 { studyInfo = [:] }
        studySource = source
        studyRequest = UUID().uuidString
        let body = ["type":"study.query","source":source,"peek":peek,"check":check ? "1":"0","id":studyRequest]
        if let data = try? JSONEncoder().encode(body), let text = String(data:data, encoding:.utf8) {
            _ = sendControlText(text, expectedGeneration: currentConnectionGeneration)
        }
    }

    @Published public private(set) var phase: ConnectionPhase = .unpaired
    @Published public private(set) var helloState: ServerHelloState?
    @Published public private(set) var lastTextFeedback: TextDeliveryFeedback?
    @Published public var lastKeychainErrorMessage: String?

    /// 供 `SystemMicController` 订阅服务端入站事件与断线通知
    var onVoiceAck: ((String, String) -> Void)?
    public var onServerEvent: ((InboundServerEvent) -> Void)?
    public var onConnectionLost: ((ConnectionLossReason) -> Void)?
    public var onReconnectedAuthenticated: ((PairedHostCredential, ServerHelloState) -> Void)?

    public enum ConnectionLossReason: Equatable {
        case networkTransient
        case replacedByPeer
        case explicitlyRevoked
        case identityMismatch
        case manualDisconnect
        case hostSwitched
    }

    /// 当前连接代际号：每次重建或断开连接都会单调递增，用于跨连接/跨主机发送隔离。
    public var currentConnectionGeneration: UInt64 {
        connectionGeneration
    }

    internal var isManualDisconnectActive: Bool {
        isManualDisconnect
    }

    private struct PendingTextWaiter {
        let token: UUID
        let continuation: CheckedContinuation<TextDeliveryFeedback, Never>
    }

    private let keychain: KeychainCredentialStore
    private let diagnostics: DiagnosticStore
    private let helloTimeoutNanoseconds: UInt64
    private let textAckTimeoutNanoseconds: UInt64

    private var urlSession: URLSession?
    private var webSocketTask: URLSessionWebSocketTask?
    private var connectionGeneration: UInt64 = 0
    private var currentConnectedIP: String = ""
    private var hasAuthenticatedInCurrentGeneration: Bool = false
    private var reconnectTask: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?
    private var helloTimeoutTask: Task<Void, Never>?
    private var reconnectAttempt: Int = 0
    private var isManualDisconnect: Bool = false
    private var desiredWireMode: WirePhoneMode = .systemMic
    private var lockSystemMicWireMode: Bool = false
    private var textTracker = TextSubmissionTracker()
    private var pendingTextWaiters: [String: [PendingTextWaiter]] = [:]

    /// 单测可注入拦截控制消息发送而不触达真实网络。
    internal var testControlSenderOverride: ((String) -> Bool)?

    public init(
        keychain: KeychainCredentialStore,
        diagnostics: DiagnosticStore,
        helloTimeoutNanoseconds: UInt64 = 5_000_000_000,
        textAckTimeoutNanoseconds: UInt64 = 8_000_000_000
    ) {
        self.keychain = keychain
        self.diagnostics = diagnostics
        self.helloTimeoutNanoseconds = helloTimeoutNanoseconds
        self.textAckTimeoutNanoseconds = textAckTimeoutNanoseconds
        reloadHostsFromKeychain()
    }

    public func reloadHostsFromKeychain() {
        switch keychain.loadStateResult() {
        case .success(let state):
            lastKeychainErrorMessage = nil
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
        case .failure(let error):
            // B11：Keychain 异常绝不视为空列表，不覆盖内存状态并明确告警
            lastKeychainErrorMessage = error.localizedDescription
            diagnostics.record(category: "keychain_read_err", code: "load_failed")
        }
    }

    @discardableResult
    public func savePairedHostAndConnect(_ host: PairedHostCredential) -> Bool {
        switch keychain.upsertHostResult(host, makeActive: true) {
        case .failure(let error):
            lastKeychainErrorMessage = error.localizedDescription
            diagnostics.record(category: "keychain_write_err", code: "upsert_failed")
            return false
        case .success(let state):
            lastKeychainErrorMessage = nil
            // B05：重新配对或更新地址/切换目标前，先终止旧连接上的通用麦会话，杜绝向新主机误推旧音频
            if webSocketTask != nil || phase.isConnected || phase.isHandshakingOrConnecting {
                onConnectionLost?(.hostSwitched)
                teardownCurrentSocket(markManual: false)
                helloState = nil
            }
            pairedHosts = state.hosts
            activeHost = host
            diagnostics.record(category: "pair_saved", code: "ok_fp_\(host.certShortCode)")
            connect(reasonTag: "after_pair")
            return true
        }
    }

    @discardableResult
    public func selectHost(_ host: PairedHostCredential) -> Bool {
        if activeHost?.serverId == host.serverId, phase.isConnected {
            return true
        }
        switch keychain.setActiveServerResult(host.serverId) {
        case .failure(let error):
            lastKeychainErrorMessage = error.localizedDescription
            diagnostics.record(category: "keychain_write_err", code: "select_failed")
            return false
        case .success(let state):
            lastKeychainErrorMessage = nil
            onConnectionLost?(.hostSwitched)
            teardownCurrentSocket(markManual: false)
            helloState = nil
            pairedHosts = state.hosts
            activeHost = state.hosts.first { $0.serverId == host.serverId } ?? host
            connect(reasonTag: "select_host")
            return true
        }
    }

    @discardableResult
    public func forgetHost(serverId: String) -> Bool {
        let deletingActiveHost = (activeHost?.serverId == serverId)

        switch keychain.removeHostResult(serverId: serverId) {
        case .failure(let error):
            lastKeychainErrorMessage = error.localizedDescription
            diagnostics.record(category: "keychain_write_err", code: "remove_failed")
            return false
        case .success(let state):
            lastKeychainErrorMessage = nil
            pairedHosts = state.hosts

            // B08：删除非当前活动电脑时，仅更新已授权列表，绝不中断当前活动连接、清空 helloState 或停止通用麦
            if deletingActiveHost {
                onConnectionLost?(.manualDisconnect)
                teardownCurrentSocket(markManual: true)
                helloState = nil
                activeHost = state.hosts.first { $0.serverId == state.activeServerId } ?? state.hosts.first
                phase = activeHost == nil ? .unpaired : .disconnected(reason: "已断开连接")
            } else if let currentActiveId = activeHost?.serverId,
                      let refreshed = state.hosts.first(where: { $0.serverId == currentActiveId }) {
                activeHost = refreshed
            }
            diagnostics.record(category: "pair_removed", code: deletingActiveHost ? "active_removed" : "inactive_removed")
            return true
        }
    }

    /// 通用麦处于启动/推流期间锁定线上模式为 `system_mic`，防止切页误发 `text`/`mic` 导致电脑端停止通用麦。
    public func setSystemMicModeLock(_ locked: Bool) {
        lockSystemMicWireMode = locked
        if locked {
            desiredWireMode = .systemMic
            if phase.isConnected {
                _ = sendControlText(OutboundControlMessage.modeState(.systemMic))
            }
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
        // B07：用户明确手动断开后，App 回前台绝不擅自重连
        guard activeHost != nil, !isManualDisconnect else { return }
        switch phase {
        case .connected, .connecting, .handshaking, .pausedByIdentityAlert, .pausedByReplacement, .revoked, .unpaired:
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
    public func sendControlText(
        _ jsonText: String,
        expectedGeneration: UInt64? = nil,
        onAsyncSendFailure: ((Error) -> Void)? = nil
    ) -> Bool {
        if let expected = expectedGeneration, expected != connectionGeneration {
            return false
        }
        guard phase.isConnected else { return false }

        if let override = testControlSenderOverride {
            return override(jsonText)
        }

        guard let task = webSocketTask else { return false }
        let sendGen = connectionGeneration
        task.send(.string(jsonText)) { [weak self] error in
            if let error {
                Task { @MainActor [weak self] in
                    guard let self, self.connectionGeneration == sendGen else { return }
                    self.diagnostics.record(category: "ws_ctrl_send_err", code: "send_failed")
                    onAsyncSendFailure?(error)
                }
            }
        }
        return true
    }

    public func sendBinaryAudioFrame(_ frameData: Data, expectedGeneration: UInt64? = nil) async -> Bool {
        if let expected = expectedGeneration, expected != connectionGeneration {
            return false
        }
        guard let task = webSocketTask, phase.isConnected else { return false }
        let sendGen = connectionGeneration
        do {
            try await task.send(.data(frameData))
            return self.connectionGeneration == sendGen
        } catch {
            diagnostics.record(category: "ws_audio_send_err", code: "send_failed")
            return false
        }
    }

    /// 发送文字到电脑端（带 `msgId` 幂等追踪、多等待者 token 隔离与 8 秒超时保护；超时保留原稿，未改稿重试沿用同一 `msgId`）。
    public func sendTextToPC(text: String, refine: String = "raw") async -> TextDeliveryFeedback {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return TextDeliveryFeedback(msgId: "", status: "empty", message: "发送内容不能为空", isSuccess: false)
        }
        guard phase.isConnected, (webSocketTask != nil || testControlSenderOverride != nil) else {
            return TextDeliveryFeedback(msgId: "", status: "offline", message: "当前未连接或尚未完成握手，原稿已保留", isSuccess: false)
        }

        let msgId = textTracker.prepareMsgId(for: trimmed, refine: refine)
        let waiterToken = UUID()
        let sendGen = connectionGeneration
        if !lockSystemMicWireMode {
            _ = sendControlText(OutboundControlMessage.modeState(.text), expectedGeneration: sendGen)
        }
        let payload = OutboundControlMessage.textSend(msgId: msgId, text: trimmed, refine: refine)

        let feedback = await withCheckedContinuation { (cont: CheckedContinuation<TextDeliveryFeedback, Never>) in
            pendingTextWaiters[msgId, default: []].append(PendingTextWaiter(token: waiterToken, continuation: cont))

            let accepted = sendControlText(payload, expectedGeneration: sendGen) { [weak self] _ in
                self?.resolveSingleTextWaiter(
                    msgId: msgId,
                    token: waiterToken,
                    feedback: TextDeliveryFeedback(
                        msgId: msgId,
                        status: "send_failed",
                        message: "发送文本到电脑失败，原稿已保留，可稍后重试",
                        isSuccess: false
                    )
                )
            }
            if !accepted {
                resolveSingleTextWaiter(
                    msgId: msgId,
                    token: waiterToken,
                    feedback: TextDeliveryFeedback(
                        msgId: msgId,
                        status: "offline",
                        message: "当前未连接电脑，原稿已保留",
                        isSuccess: false
                    )
                )
                return
            }

            let timeoutNs = textAckTimeoutNanoseconds
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: timeoutNs)
                guard let self else { return }
                self.resolveSingleTextWaiter(
                    msgId: msgId,
                    token: waiterToken,
                    feedback: TextDeliveryFeedback(
                        msgId: msgId,
                        status: "timeout",
                        message: "等待电脑确认超时，原稿已保留（未修改直接重试将自动防重）",
                        isSuccess: false
                    )
                )
            }
        }
        lastTextFeedback = feedback
        return feedback
    }

    // MARK: - 内部等待者管理（B10 多等待者 token 精准隔离）

    private func resolveSingleTextWaiter(msgId: String, token: UUID, feedback: TextDeliveryFeedback) {
        guard var list = pendingTextWaiters[msgId],
              let idx = list.firstIndex(where: { $0.token == token }) else {
            return
        }
        let waiter = list.remove(at: idx)
        if list.isEmpty {
            pendingTextWaiters.removeValue(forKey: msgId)
        } else {
            pendingTextWaiters[msgId] = list
        }
        waiter.continuation.resume(returning: feedback)
    }

    private func resolveAllTextWaiters(for msgId: String, feedback: TextDeliveryFeedback) -> Bool {
        guard let list = pendingTextWaiters.removeValue(forKey: msgId), !list.isEmpty else {
            return false
        }
        for waiter in list {
            waiter.continuation.resume(returning: feedback)
        }
        return true
    }

    private func failAllPendingTextWaiters(message: String) {
        let allWaiters = pendingTextWaiters
        pendingTextWaiters.removeAll()
        for (msgId, list) in allWaiters {
            let feedback = TextDeliveryFeedback(
                msgId: msgId,
                status: "disconnected",
                message: message,
                isSuccess: false
            )
            for waiter in list {
                waiter.continuation.resume(returning: feedback)
            }
        }
    }

    // MARK: - 内部 WebSocket 建立与代际隔离

    private func teardownCurrentSocket(markManual: Bool) {
        if markManual {
            isManualDisconnect = true
        }
        connectionGeneration &+= 1
        hasAuthenticatedInCurrentGeneration = false
        reconnectTask?.cancel()
        reconnectTask = nil
        heartbeatTask?.cancel()
        heartbeatTask = nil
        helloTimeoutTask?.cancel()
        helloTimeoutTask = nil

        let oldTask = webSocketTask
        let oldSession = urlSession
        webSocketTask = nil
        urlSession = nil

        oldTask?.cancel(with: .normalClosure, reason: nil)
        oldSession?.invalidateAndCancel()
        failAllPendingTextWaiters(message: "连接已中断，原稿已保留")
    }

    private func openSocket(for target: PairedHostCredential, candidateIndex: Int) {
        teardownCurrentSocket(markManual: false)
        let gen = connectionGeneration
        let candidateIPs = target.ips.isEmpty ? [target.activeIP] : target.ips
        let ip = candidateIndex == 0
            ? target.activeIP
            : candidateIPs[candidateIndex % candidateIPs.count]
        currentConnectedIP = ip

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
        config.networkServiceType = .voice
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
        currentConnectedIP = connectedIP
        hasAuthenticatedInCurrentGeneration = false
        // B09：刚建链进入 handshaking（isConnected == false），必须等待严格校验通过的 hello 后才切入 connected
        phase = .handshaking(pcName: target.pcName, endpoint: "\(connectedIP):\(target.port)")
        diagnostics.record(category: "ws_open", code: "handshaking")
        startHelloTimeout(generation: generation)
        startHeartbeat(generation: generation)
    }

    private func startHelloTimeout(generation: UInt64) {
        helloTimeoutTask?.cancel()
        let timeoutNs = helloTimeoutNanoseconds
        helloTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: timeoutNs)
            guard let self, !Task.isCancelled, self.connectionGeneration == generation else { return }
            if case .handshaking = self.phase {
                self.diagnostics.record(category: "ws_hello_timeout", code: "no_valid_hello")
                self.handleTransientDisconnect(message: "等待电脑端握手信息（hello）超时，正在重连…")
            }
        }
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
        guard generation == connectionGeneration else { return }
        if phase.isConnected, let state = try? JSONDecoder().decode([String:String].self,from:Data(rawText.utf8)),
           state["type"] == "study.state" {
            if state["id"] == studyRequest { studyInfo = state.merging(["source":studySource]) { _,new in new }; studyTime = Date() }
            return
        }
        if phase.isConnected, let ack = try? JSONDecoder().decode([String:String].self, from: Data(rawText.utf8)),
           ack["type"] == "voice.ack", let id = ack["id"], let error = ack["error"] {
            onVoiceAck?(id,error)
            return
        }
        guard let event = InboundServerEvent.parse(rawText: rawText, fallbackHost: target, strictHello: true) else {
            return
        }

        switch event {
        case .helloInvalid(let err):
            helloTimeoutTask?.cancel()
            helloTimeoutTask = nil
            diagnostics.record(category: "ws_hello_invalid", code: "strict_rejected")
            handleIdentityAlert(message: err.localizedDescription)

        case .hello(let hello):
            if hello.protocolVersion != 1 {
                handleIdentityAlert(message: "电脑端协议版本不兼容（v=\(hello.protocolVersion)），已停止发送")
                return
            }
            if !target.serverId.isEmpty && target.serverId != hello.serverId {
                handleIdentityAlert(message: "电脑身份（serverId）发生变化，已阻止发送凭据与音频，请复核电脑身份")
                return
            }

            helloTimeoutTask?.cancel()
            helloTimeoutTask = nil
            helloState = hello
            let epIP = currentConnectedIP.isEmpty ? target.activeIP : currentConnectedIP
            phase = .connected(pcName: hello.pcName, endpoint: "\(epIP):\(target.port)")

            // 同一连接代际内仅在首次通过严格 hello 校验时触发一次认证回调与初始模式同步
            if !hasAuthenticatedInCurrentGeneration {
                hasAuthenticatedInCurrentGeneration = true
                diagnostics.record(category: "ws_hello", code: "ok_v\(hello.protocolVersion)")
                _ = sendControlText(
                    OutboundControlMessage.modeState(lockSystemMicWireMode ? .systemMic : desiredWireMode),
                    expectedGeneration: generation
                )
                onReconnectedAuthenticated?(target, hello)
            }
            onServerEvent?(event)

        case .textAck(let msgId, let status, let reason, _):
            if status == "pasted" || status == "manual_copy" {
                textTracker.markCompleted(msgId: msgId)
            }
            let feedback = describeTextAck(msgId: msgId, status: status, reason: reason)
            if !resolveAllTextWaiters(for: msgId, feedback: feedback) {
                lastTextFeedback = feedback
            }
            onServerEvent?(event)

        case .remoteTrigger(let triggerId, let action, _):
            let ack = OutboundControlMessage.remoteAck(
                triggerId: triggerId,
                action: action,
                ok: false,
                reason: "ipad_phase1_not_enabled",
                detail: "iPad 端首版未启用电脑远程触发独立听写；开启通用麦供音期间，电脑端快捷键可直接从 48kHz 音频流分流听写"
            )
            _ = sendControlText(ack, expectedGeneration: generation)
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
            switch keychain.removeHostResult(serverId: sid) {
            case .success(let state):
                pairedHosts = state.hosts
                activeHost = state.hosts.first
            case .failure(let error):
                lastKeychainErrorMessage = error.localizedDescription
            }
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
        guard !isManualDisconnect, activeHost != nil else { return }
        onConnectionLost?(.networkTransient)
        teardownCurrentSocket(markManual: false)
        helloState = nil
        phase = .disconnected(reason: message)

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
    }

    // MARK: - 单元测试专用内部入口（仅用于状态机与协议回归验证）

    internal func simulateSocketOpenedHandshakingForTesting(target: PairedHostCredential, ip: String? = nil) {
        activeHost = target
        connectionGeneration &+= 1
        handleSocketOpened(generation: connectionGeneration, target: target, connectedIP: ip ?? target.activeIP)
    }

    internal func simulateInboundRawTextForTesting(_ rawText: String) {
        guard let target = activeHost else { return }
        processInboundText(rawText, target: target, generation: connectionGeneration)
    }
}
