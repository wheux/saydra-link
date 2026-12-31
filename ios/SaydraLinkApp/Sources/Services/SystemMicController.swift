import AVFAudio
import Combine
import Foundation
import SaydraLinkCore
import UIKit

/// 音频线程 O(1) 无阻塞入队、拥塞自动丢旧帧（drop-oldest）且支持静音瞬间原地零帧清洗的有界发送队列。
final class BoundedAudioFrameQueue {
    struct QueuedPacket {
        var data: Data
        let muteGeneration: UInt64
    }

    private let capacity: Int
    private let lock = NSLock()
    private var ring: [QueuedPacket] = []
    private var continuation: CheckedContinuation<QueuedPacket?, Never>?
    private var closed = false
    private(set) var droppedFramesCount: Int = 0

    init(capacity: Int = 16) {
        self.capacity = max(4, capacity)
        self.ring.reserveCapacity(self.capacity)
    }

    /// 供实时音频采集回调调用：永不阻塞，满载时丢弃最旧帧。
    func enqueueDropOldest(_ packet: Data, muteGeneration: UInt64 = 0) -> Bool {
        let item = QueuedPacket(data: packet, muteGeneration: muteGeneration)
        var waiterToResume: CheckedContinuation<QueuedPacket?, Never>?
        var dropped = false

        lock.lock()
        if closed {
            lock.unlock()
            return false
        }
        if let waiter = continuation {
            continuation = nil
            waiterToResume = waiter
        } else {
            if ring.count >= capacity {
                ring.removeFirst()
                droppedFramesCount += 1
                dropped = true
            }
            ring.append(item)
        }
        lock.unlock()

        waiterToResume?.resume(returning: item)
        return dropped
    }

    func dequeueNext() async -> QueuedPacket? {
        await withCheckedContinuation { cont in
            lock.lock()
            if !ring.isEmpty {
                let item = ring.removeFirst()
                lock.unlock()
                cont.resume(returning: item)
            } else if closed {
                lock.unlock()
                cont.resume(returning: nil)
            } else {
                continuation = cont
                lock.unlock()
            }
        }
    }

    /// B02：用户点击静音瞬间，原地将所有已入队未发的 PCM16LE 帧载荷清零（保留 24 字节协议头与连续 seq），杜绝残留人声漏出。
    func scrubAllQueuedFramesToSilence() {
        lock.lock()
        for i in ring.indices {
            ring[i].data = Self.zeroOutPCM16LEPayload(in: ring[i].data)
        }
        lock.unlock()
    }

    /// 将单帧二进制音频包的 PCM16LE 载荷原地置零（保留 24 字节头含 `sessionId` 和 `seq`）。
    static func zeroOutPCM16LEPayload(in packet: Data) -> Data {
        guard packet.count > AudioFrameCodec.headerByteCount else { return packet }
        var copy = packet
        let headerLen = AudioFrameCodec.headerByteCount
        let payloadLen = copy.count - headerLen
        copy.replaceSubrange(headerLen..<copy.count, with: Data(count: payloadLen))
        return copy
    }

    func closeAndClear() {
        var waiter: CheckedContinuation<QueuedPacket?, Never>?
        lock.lock()
        closed = true
        ring.removeAll(keepingCapacity: false)
        waiter = continuation
        continuation = nil
        lock.unlock()
        waiter?.resume(returning: nil)
    }

    internal func snapshotQueuedPacketsForTesting() -> [Data] {
        lock.lock()
        let result = ring.map(\.data)
        lock.unlock()
        return result
    }
}

/// App 级单例持有的 48kHz 单声道 20ms PCM16LE 通用麦克风控制器。
/// - 与页面视图生命周期彻底隔离：切换到英语、听写、设置、分屏或分享面板绝不关闭通用麦；
/// - 严格执行 `mode.state` -> `audio.start` -> 等待匹配 `sessionId` 的 `audio.ack` -> 推流时序；
/// - 通过 `AudioCaptureArbiter` 与本地听写统一互斥，通过 `(serverId, connectionGeneration, sessionId)` 严格隔离跨主机/重连帧；
/// - 支持 B01（30s 自动恢复保留原静音态）、B02（静音立即清洗残余缓冲与队列）、B03（发送失败彻底收口释放硬件）。
@MainActor
public final class SystemMicController: ObservableObject {
    public enum MicCaptureScene: String, CaseIterable, Identifiable {
        case voiceChat = "语音降噪"
        case studioRaw = "原声直通"
        public var id: String { rawValue }
    }

    public enum StreamingStatus: Equatable {
        case idle
        case starting(pcName: String, sessionId: String)
        case live(pcName: String, sessionId: String, isMuted: Bool)
        case notice(message: String, isError: Bool)

        public var isActiveOrStarting: Bool {
            switch self {
            case .starting, .live:
                return true
            case .idle, .notice:
                return false
            }
        }
    }

    @Published public private(set) var status: StreamingStatus = .idle
    @Published public private(set) var audioLevel: Float = 0
    @Published public private(set) var currentInputRouteName: String = "内置麦克风"
    @Published public private(set) var sentFrames: Int = 0
    @Published public private(set) var droppedLocalFrames: Int = 0
    @Published public var captureScene: MicCaptureScene = .voiceChat
    /// 可选的 30 秒前台短时断网自动恢复供音开关（默认关闭，需用户明确启用）
    @Published public var autoResumeWithin30sEnabled: Bool = false {
        didSet {
            UserDefaults.standard.set(autoResumeWithin30sEnabled, forKey: "saydra.mic.autoResume30s")
        }
    }

    public var isOccupyingMicrophone: Bool {
        sessionGuard.isOccupyingMicrophone || activeArbiterToken != nil
    }

    public var isMuted: Bool {
        sessionGuard.isMuted
    }

    internal struct AutoResumeTicket: Equatable {
        let serverId: String
        let certFingerprint: String
        let lostAt: Date
        let wasMuted: Bool
    }

    private let lanManager: LanConnectionManager
    private let diagnostics: DiagnosticStore
    private let arbiter: AudioCaptureArbiter

    private var sessionGuard = AudioSessionGuard()
    private var audioEngine: AVAudioEngine?
    private var frameQueue: BoundedAudioFrameQueue?
    private var senderTask: Task<Void, Never>?
    private var ackTimeoutTask: Task<Void, Never>?
    private var autoResumeTicket: AutoResumeTicket?
    private var notificationObservers: [NSObjectProtocol] = []

    private var activeArbiterToken: UUID?
    private var boundServerId: String?
    private var boundConnectionGeneration: UInt64?

    // 实时音频线程专用状态（通过 lock 同步静音位、代际号与停止标志）
    private final class CaptureRuntimeBox {
        let lock = NSLock()
        var isMuted: Bool
        var muteGeneration: UInt64 = 0
        var canEmitFrames: Bool = false
        var nextSeq: UInt32 = 0
        var pcmAccumulator: [Int16] = []

        init(initialMuted: Bool = false) {
            self.isMuted = initialMuted
        }
    }
    private var runtimeBox: CaptureRuntimeBox?

    public init(
        lanManager: LanConnectionManager,
        diagnostics: DiagnosticStore,
        arbiter: AudioCaptureArbiter? = nil
    ) {
        self.lanManager = lanManager
        self.diagnostics = diagnostics
        self.arbiter = arbiter ?? AudioCaptureArbiter()
        self.autoResumeWithin30sEnabled = UserDefaults.standard.bool(forKey: "saydra.mic.autoResume30s")
        refreshInputRouteLabel()
        bindLanCallbacks()
        registerAudioSessionNotifications()
    }

    deinit {
        for obs in notificationObservers {
            NotificationCenter.default.removeObserver(obs)
        }
    }

    // MARK: - 用户操作入口


    @Published private(set) var dictationOnly = false
    @Published private(set) var parallelToken: String?
    @Published private(set) var pendingAction: String?
    @Published private(set) var controlNotice = ""
    private var pendingId: String?
    private var controlTimeout: Task<Void, Never>?
    private var resultId: String?

    func control(_ action: String) {
        guard pendingId == nil else { return }
        var sid = ""
        if case .live(_, let id, _) = status { sid = id }
        let id = UUID().uuidString
        let token = action == "begin" ? id : (parallelToken ?? "")
        let payload = ["type":"voice.control","action":action,"id":id,"session":sid,"token":token]
        guard let data = try? JSONEncoder().encode(payload), let json = String(data:data,encoding:.utf8),
              lanManager.sendControlText(json, expectedGeneration: lanManager.currentConnectionGeneration) else {
            controlNotice = "请先连接电脑"
            return
        }
        pendingId = id
        pendingAction = action
        controlNotice = "等待电脑确认…"
        controlTimeout = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: action.hasPrefix("daily.") ? 9_000_000_000 : 4_000_000_000)
            guard !Task.isCancelled, let self, self.pendingId == id else { return }
            self.pendingId = nil
            self.pendingAction = nil
            if action == "begin" {
                self.parallelToken = token
                self.control("cancel")
            }
            self.controlNotice = "电脑未确认，请检查版本和连接。听写状态不明时请取消。"
        }
    }

    private func receiveAck(_ id: String, _ error: String) {
        guard pendingId == id else { return }
        controlTimeout?.cancel()
        defer { pendingId = nil; pendingAction = nil }
        if pendingAction == "finish" || pendingAction == "cancel" {
            if error.isEmpty || error.contains("已结束") { parallelToken = nil }
        }
        guard error.isEmpty else { controlNotice = error; return }
        if pendingAction == "begin" { parallelToken = id }
        controlNotice = pendingAction == "finish" ? "已交给电脑处理，请核对输入结果" : "电脑已接收"
    }

    public func startSystemMic(initialMuted: Bool = false, dictate: Bool = false) async {
        autoResumeTicket = nil
        guard !sessionGuard.isOccupyingMicrophone, activeArbiterToken == nil else { return }

        guard lanManager.phase.isConnected, let host = lanManager.activeHost else {
            status = .notice(message: "请先在设置中配对并连接 Windows 电脑", isError: true)
            return
        }
        guard let hello = lanManager.helloState else {
            status = .notice(message: "正在等待电脑端握手信息（hello），请稍候再试", isError: true)
            return
        }
        guard dictate || hello.virtualMicReady else {
            status = .notice(
                message: "电脑端尚未就绪虚拟麦克风输出（例如 VB-CABLE 的 CABLE Input），请先在电脑端配置虚拟声卡",
                isError: true
            )
            return
        }

        // B04：在任何 await 权限前先取得独占租约，防连点重入与本地听写并发抢占
        guard let leaseToken = arbiter.tryAcquireSystemMic() else {
            status = .notice(
                message: "麦克风正在启动或已有录音任务",
                isError: true
            )
            return
        }
        activeArbiterToken = leaseToken

        let startGeneration = lanManager.currentConnectionGeneration
        let startServerId = host.serverId

        let granted = await requestMicrophonePermissionIfNeeded()
        guard arbiter.isOwner(leaseToken) else { return }
        guard granted else {
            releaseArbiterLease()
            status = .notice(message: "需要麦克风权限才能向电脑供音，请在系统设置中允许麦克风访问", isError: true)
            diagnostics.record(category: "mic_perm", code: "denied")
            return
        }

        // B04 & B05：权限弹窗返回后复查连接状态、代际与目标主机是否仍然一致
        guard lanManager.phase.isConnected,
              lanManager.currentConnectionGeneration == startGeneration,
              lanManager.activeHost?.serverId == startServerId,
              let latestHello = lanManager.helloState,
              dictate || latestHello.virtualMicReady,
              !sessionGuard.isOccupyingMicrophone else {
            releaseArbiterLease()
            status = .notice(message: "连接状态在等待麦克风权限期间发生变化，请重新点击开始供音", isError: true)
            return
        }

        let sessionId = UUID().uuidString.lowercased()
        resultId = nil
        controlNotice = ""
        let box = CaptureRuntimeBox(initialMuted: initialMuted)
        let queue = BoundedAudioFrameQueue(capacity: 16)

        do {
            try setupAndStartAudioEngine(sessionId: sessionId, box: box, queue: queue)
        } catch {
            releaseLocalCaptureHardware()
            releaseArbiterLease()
            status = .notice(message: "启动音频采集失败：\(error.localizedDescription)", isError: true)
            diagnostics.record(category: "mic_engine_err", code: "start_failed", audioRoute: currentInputRouteName)
            return
        }

        dictationOnly = dictate
        runtimeBox = box
        frameQueue = queue
        boundServerId = startServerId
        boundConnectionGeneration = startGeneration
        sentFrames = 0
        droppedLocalFrames = 0
        sessionGuard.beginSession(sessionId: sessionId, initialMuted: initialMuted)
        lanManager.setSystemMicModeLock(!dictate)
        status = .starting(pcName: latestHello.pcName.isEmpty ? host.pcName : latestHello.pcName, sessionId: sessionId)

        // 严格按协议时序：先发 mode.state，再发 audio.start，均绑定代际并监控异步发送错误（B03 / B05）
        _ = lanManager.sendControlText(
            OutboundControlMessage.modeState(dictate ? .mic : .systemMic),
            expectedGeneration: startGeneration
        )
        let startMsg = OutboundControlMessage.systemMicAudioStart(
            sessionId: sessionId,
            encoding: "pcm_s16le",
            sampleRate: AudioFrameCodec.systemMicSampleRate,
            channels: AudioFrameCodec.systemMicChannels,
            frameMs: AudioFrameCodec.systemMicFrameMs,
            dictate: dictate
        )
        let sentOK = lanManager.sendControlText(
            startMsg,
            expectedGeneration: startGeneration,
            onAsyncSendFailure: { [weak self] _ in
                guard let self, self.sessionGuard.activeSessionId == sessionId else { return }
                self.abortSessionLocallyAndNotifyCancel(
                    reason: "ws_send_failed",
                    userNotice: "发送开麦请求失败，已自动释放麦克风"
                )
            }
        )
        if !sentOK {
            abortSessionLocallyAndNotifyCancel(reason: "ws_send_failed", userNotice: "网络发送失败，已释放麦克风")
            return
        }

        diagnostics.record(
            category: "mic_start_req",
            code: initialMuted ? "48k_pcm16le_20ms_muted" : "48k_pcm16le_20ms",
            audioRoute: currentInputRouteName
        )

        // 5 秒内未收到匹配 sessionId 的 audio.ack 则超时取消并回待机
        ackTimeoutTask?.cancel()
        ackTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard let self, !Task.isCancelled else { return }
            if case .awaitingAck(let waitingSid, _) = self.sessionGuard.phase, waitingSid == sessionId {
                self.abortSessionLocallyAndNotifyCancel(
                    reason: "ack_timeout",
                    userNotice: "等待电脑端确认开麦超时，已取消并释放采集"
                )
            }
        }
    }

    /// 用户主动停止供音：立即关闭本地采集与队列（零尾音），随后发送 `audio.end`。
    public func stopSystemMicByUser(cancel: Bool = false) {
        let wasDictation = dictationOnly
        autoResumeTicket = nil
        ackTimeoutTask?.cancel()
        ackTimeoutTask = nil

        let sendGeneration = boundConnectionGeneration
        let totalDropped = frameQueue?.droppedFramesCount ?? droppedLocalFrames
        releaseLocalCaptureHardware()
        releaseArbiterLease()
        boundServerId = nil
        boundConnectionGeneration = nil
        lanManager.setSystemMicModeLock(false)

        if let terminated = sessionGuard.terminateLocally() {
            if terminated.wasStreaming && !cancel {
                if wasDictation { resultId = terminated.sessionId; controlNotice = "等待电脑处理…" }
                let totalSamples = terminated.sentFrames * AudioFrameCodec.systemMicSamplesPerFrame
                _ = lanManager.sendControlText(
                    OutboundControlMessage.audioEnd(
                        sessionId: terminated.sessionId,
                        totalFrames: terminated.sentFrames,
                        totalSamples: totalSamples
                    ),
                    expectedGeneration: sendGeneration
                )
            } else {
                _ = lanManager.sendControlText(
                    OutboundControlMessage.audioCancel(sessionId: terminated.sessionId, reason: "user_cancel"),
                    expectedGeneration: sendGeneration
                )
            }
            diagnostics.record(
                category: "mic_stop_user",
                code: "ok",
                audioRoute: currentInputRouteName,
                frameStats: "sent=\(terminated.sentFrames),dropped=\(totalDropped)"
            )
        }

        status = .idle
        audioLevel = 0
    }

    /// 切换静音：会话 ID 不变，静音瞬间清空残留采样并原地清零待发队列，持续发送等长全零 1920 字节 PCM 帧（B02）。
    public func toggleMute() {
        setMuted(!isMuted)
    }

    public func setMuted(_ muted: Bool) {
        guard sessionGuard.isOccupyingMicrophone else { return }
        sessionGuard.setMuted(muted)

        if let box = runtimeBox {
            box.lock.lock()
            box.isMuted = muted
            box.muteGeneration &+= 1
            // 清空尚未凑满 20ms 的半帧人声缓冲，杜绝切换静音后残留半帧人声漏出
            box.pcmAccumulator.removeAll(keepingCapacity: true)
            box.lock.unlock()
        }

        if muted {
            // B02：立即将发送队列里所有待发送的音频帧负载原地置零（保留 seq）
            frameQueue?.scrubAllQueuedFramesToSilence()
            audioLevel = 0
        }

        if case .live(let pcName, let sid, _) = status {
            status = .live(pcName: pcName, sessionId: sid, isMuted: muted)
        }
        diagnostics.record(category: "mic_mute", code: muted ? "muted" : "unmuted", audioRoute: currentInputRouteName)
    }

    // MARK: - 服务端事件与断线/切换处理

    private func bindLanCallbacks() {
        lanManager.onVoiceAck = { [weak self] id, error in self?.receiveAck(id,error) }
        lanManager.onServerEvent = { [weak self] event in
            guard let self else { return }
            self.handleInboundServerEvent(event)
        }

        lanManager.onConnectionLost = { [weak self] lossReason in
            guard let self else { return }
            self.handleConnectionLost(reason: lossReason)
        }

        lanManager.onReconnectedAuthenticated = { [weak self] host, hello in
            guard let self else { return }
            self.tryAutoResumeIfEligible(host: host, hello: hello)
        }
    }

    private func handleInboundServerEvent(_ event: InboundServerEvent) {
        if case .audioResult(let sid, _, let state, let reason, _) = event, sid == resultId {
            resultId = nil
            controlNotice = reason ?? "电脑处理结果：\(state)"
        }
        let action = sessionGuard.handleServerEvent(event)
        switch action {
        case .none:
            break

        case .startStreaming(let sid, let initialMuted):
            ackTimeoutTask?.cancel()
            ackTimeoutTask = nil
            guard let box = runtimeBox, let queue = frameQueue, let gen = boundConnectionGeneration else { return }
            box.lock.lock()
            box.isMuted = initialMuted
            box.canEmitFrames = true
            box.lock.unlock()

            let pcName = lanManager.helloState?.pcName ?? lanManager.activeHost?.pcName ?? "Windows 电脑"
            status = .live(pcName: pcName, sessionId: sid, isMuted: initialMuted)
            if initialMuted {
                audioLevel = 0
            }
            startFrameSenderLoop(sessionId: sid, queue: queue, connectionGeneration: gen)
            diagnostics.record(
                category: "mic_ack_live",
                code: initialMuted ? "streaming_muted" : "streaming",
                audioRoute: currentInputRouteName
            )

        case .stopCaptureDueToRejection(_, let reason):
            autoResumeTicket = nil
            ackTimeoutTask?.cancel()
            ackTimeoutTask = nil
            releaseLocalCaptureHardware()
            releaseArbiterLease()
            boundServerId = nil
            boundConnectionGeneration = nil
            lanManager.setSystemMicModeLock(false)
            let friendly = reason.contains("已有")
                ? "\(reason)。请先在电脑端首页切换到本 iPad 后再点开始（不会自动抢占）"
                : "电脑端拒绝录音：\(reason)"
            status = .notice(message: friendly, isError: true)
            diagnostics.record(category: "mic_rejected", code: "server_reject")

        case .stopCaptureDueToPrimaryChanged:
            autoResumeTicket = nil
            ackTimeoutTask?.cancel()
            ackTimeoutTask = nil
            releaseLocalCaptureHardware()
            releaseArbiterLease()
            boundServerId = nil
            boundConnectionGeneration = nil
            lanManager.setSystemMicModeLock(false)
            status = .notice(message: "电脑端已将主麦克风切换至其他设备，本机供音已停止", isError: false)
            diagnostics.record(category: "mic_primary_changed", code: "stopped_cleanly")

        case .stopCaptureDueToServerEnded(_, let st, let reason):
            autoResumeTicket = nil
            ackTimeoutTask?.cancel()
            ackTimeoutTask = nil
            releaseLocalCaptureHardware()
            releaseArbiterLease()
            boundServerId = nil
            boundConnectionGeneration = nil
            lanManager.setSystemMicModeLock(false)
            if st == "stopped" {
                status = .idle
            } else {
                status = .notice(message: "供音会话已结束（\(reason ?? st)）", isError: false)
            }
            diagnostics.record(category: "mic_server_end", code: reason ?? st)
        }
    }

    internal func handleConnectionLost(reason: LanConnectionManager.ConnectionLossReason) {
        ackTimeoutTask?.cancel()
        ackTimeoutTask = nil
        let mayResume = !dictationOnly
        resetControl()
        let wasActive = sessionGuard.terminateLocally()
        let ownedAudioResources = (wasActive != nil) || (audioEngine != nil) || (activeArbiterToken != nil)

        // B04：若通用麦当前并未占用麦克风或硬件，绝不调用 AVAudioSession.setActive(false)，避免误杀正在进行的本地听写
        guard ownedAudioResources else { return }

        releaseLocalCaptureHardware()
        releaseArbiterLease()
        boundServerId = nil
        boundConnectionGeneration = nil
        lanManager.setSystemMicModeLock(false)

        guard let activeSnapshot = wasActive else { return }

        // B01 & B05：仅纯网络短断、开启 30s 开关且处于前台时记录票据，并保存断网前静音状态；换主机/重配/手动/撤销绝不自动恢复
        if mayResume, reason == .networkTransient,
           autoResumeWithin30sEnabled,
           UIApplication.shared.applicationState == .active,
           let host = lanManager.activeHost {
            autoResumeTicket = AutoResumeTicket(
                serverId: host.serverId,
                certFingerprint: host.certFingerprint,
                lostAt: Date(),
                wasMuted: activeSnapshot.wasMuted
            )
            status = .notice(
                message: activeSnapshot.wasMuted
                    ? "网络短时中断，已释放录音（30 秒内前台恢复连接将保持静音态恢复）"
                    : "网络短时中断，已释放录音（30 秒内前台恢复连接将尝试恢复供音）",
                isError: true
            )
        } else {
            autoResumeTicket = nil
            let noticeText = (reason == .hostSwitched)
                ? "已切换或更新配对电脑，原供音会话已停止；连接成功后请按需手动重新开麦"
                : "连接中断，已立即释放麦克风采集"
            status = .notice(message: noticeText, isError: reason != .hostSwitched)
        }
        diagnostics.record(category: "mic_conn_lost", code: "\(reason)")
    }

    private func tryAutoResumeIfEligible(host: PairedHostCredential, hello: ServerHelloState) {
        guard let ticket = autoResumeTicket else { return }
        autoResumeTicket = nil

        let within30s = Date().timeIntervalSince(ticket.lostAt) <= 30.0
        let isForeground = UIApplication.shared.applicationState == .active
        let sameIdentity = (ticket.serverId == host.serverId)
            && PairingValidator.constantTimeFingerprintEquals(ticket.certFingerprint, host.certFingerprint)

        guard autoResumeWithin30sEnabled,
              within30s,
              isForeground,
              sameIdentity,
              hello.virtualMicReady,
              !sessionGuard.isOccupyingMicrophone else {
            return
        }

        diagnostics.record(category: "mic_autoresume_30s", code: ticket.wasMuted ? "triggered_muted" : "triggered")
        Task { @MainActor [weak self] in
            // B01：严格继承断网前的静音状态，杜绝自动恢复开麦泄音
            await self?.startSystemMic(initialMuted: ticket.wasMuted)
        }
    }

    private func abortSessionLocallyAndNotifyCancel(reason: String, userNotice: String) {
        autoResumeTicket = nil
        ackTimeoutTask?.cancel()
        ackTimeoutTask = nil
        let sendGen = boundConnectionGeneration
        releaseLocalCaptureHardware()
        releaseArbiterLease()
        boundServerId = nil
        boundConnectionGeneration = nil
        lanManager.setSystemMicModeLock(false)
        if let terminated = sessionGuard.terminateLocally() {
            _ = lanManager.sendControlText(
                OutboundControlMessage.audioCancel(sessionId: terminated.sessionId, reason: reason),
                expectedGeneration: sendGen
            )
        }
        status = .notice(message: userNotice, isError: true)
        diagnostics.record(category: "mic_cancel", code: reason, audioRoute: currentInputRouteName)
    }

    /// B03：推流期间发送二进制帧失败时统一收口，立刻停机释放麦克风并明确通知用户，绝不留下「假活红灯」。
    private func handleStreamingSendFailure(sessionId: String) {
        guard sessionGuard.activeSessionId == sessionId else { return }
        abortSessionLocallyAndNotifyCancel(
            reason: "stream_send_failed",
            userNotice: "向电脑发送音频帧失败，已自动停止供音并释放麦克风"
        )
    }

    private func releaseArbiterLease() {
        let token = activeArbiterToken
        activeArbiterToken = nil
        arbiter.release(token: token)
    }

    // MARK: - AVAudioEngine 48kHz 20ms PCM16LE 采集与重采样管线

    private func requestMicrophonePermissionIfNeeded() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            return true
        case .denied:
            return false
        case .undetermined:
            return await AVAudioApplication.requestRecordPermission()
        @unknown default:
            return false
        }
    }

    private func setupAndStartAudioEngine(
        sessionId: String,
        box: CaptureRuntimeBox,
        queue: BoundedAudioFrameQueue
    ) throws {
        if audioEngine != nil { releaseLocalCaptureHardware() }

        let audioSession = AVAudioSession.sharedInstance()
        let mode: AVAudioSession.Mode = (captureScene == .voiceChat) ? .voiceChat : .measurement
        try audioSession.setCategory(.playAndRecord, mode: mode, options: [.allowBluetooth, .defaultToSpeaker])
        try? audioSession.setPreferredSampleRate(Double(AudioFrameCodec.systemMicSampleRate))
        try? audioSession.setPreferredIOBufferDuration(0.02)
        try audioSession.setActive(true, options: [])
        refreshInputRouteLabel()

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let hwFormat = inputNode.outputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
            throw NSError(domain: "SaydraAudio", code: -1, userInfo: [NSLocalizedDescriptionKey: "未检测到可用麦克风输入通道"])
        }

        guard let targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: Double(AudioFrameCodec.systemMicSampleRate),
            channels: AVAudioChannelCount(AudioFrameCodec.systemMicChannels),
            interleaved: true
        ), let converter = AVAudioConverter(from: hwFormat, to: targetFormat) else {
            throw NSError(domain: "SaydraAudio", code: -2, userInfo: [NSLocalizedDescriptionKey: "初始化 48kHz PCM 转换器失败"])
        }

        let tapBufferFrames = AVAudioFrameCount(max(512, Int(hwFormat.sampleRate * 0.02)))
        let samplesPerPacket = AudioFrameCodec.systemMicSamplesPerFrame // 960

        inputNode.installTap(onBus: 0, bufferSize: tapBufferFrames, format: hwFormat) { [weak self] pcmBuffer, _ in
            let ratio = targetFormat.sampleRate / hwFormat.sampleRate
            let estimatedOutCapacity = AVAudioFrameCount(Double(pcmBuffer.frameLength) * ratio + 64)
            guard let convertedBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: estimatedOutCapacity) else {
                return
            }

            var consumedInput = false
            var convError: NSError?
            let convStatus = converter.convert(to: convertedBuffer, error: &convError) { _, outStatus in
                if consumedInput {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                consumedInput = true
                outStatus.pointee = .haveData
                return pcmBuffer
            }

            guard convStatus != .error,
                  convError == nil,
                  convertedBuffer.frameLength > 0,
                  let chPtr = convertedBuffer.int16ChannelData?[0] else {
                return
            }

            let count = Int(convertedBuffer.frameLength)
            var packetsToEnqueue: [(Data, UInt64)] = []
            var latestRMS: Float = 0

            box.lock.lock()
            let canEmit = box.canEmitFrames
            let muted = box.isMuted
            let muteGen = box.muteGeneration
            if canEmit {
                box.pcmAccumulator.append(contentsOf: UnsafeBufferPointer(start: chPtr, count: count))
                while box.pcmAccumulator.count >= samplesPerPacket {
                    let slice = Array(box.pcmAccumulator.prefix(samplesPerPacket))
                    box.pcmAccumulator.removeFirst(samplesPerPacket)
                    let seq = box.nextSeq
                    box.nextSeq &+= 1

                    let payloadData: Data
                    if muted {
                        payloadData = AudioFrameCodec.makeSilencePCM16LE(sampleCount: samplesPerPacket)
                        latestRMS = 0
                    } else {
                        payloadData = AudioFrameCodec.int16SamplesToPCMData(slice)
                        latestRMS = AudioFrameCodec.computeRMS(pcm16LE: payloadData)
                    }
                    if let encoded = try? AudioFrameCodec.encodeFrame(
                        sessionId: sessionId,
                        seq: seq,
                        pcm16LE: payloadData
                    ) {
                        packetsToEnqueue.append((encoded, muteGen))
                    }
                }
            }
            box.lock.unlock()

            guard !packetsToEnqueue.isEmpty else { return }
            var hadDrop = false
            for (pkt, gen) in packetsToEnqueue {
                if queue.enqueueDropOldest(pkt, muteGeneration: gen) {
                    hadDrop = true
                }
            }

            let droppedSnapshot = queue.droppedFramesCount
            Task { @MainActor [weak self] in
                guard let self, self.sessionGuard.activeSessionId == sessionId else { return }
                self.audioLevel = self.sessionGuard.isMuted ? 0 : min(1.0, latestRMS * 5.5)
                if hadDrop {
                    self.droppedLocalFrames = droppedSnapshot
                }
            }
        }

        engine.prepare()
        try engine.start()
        self.audioEngine = engine
    }

    private func startFrameSenderLoop(
        sessionId: String,
        queue: BoundedAudioFrameQueue,
        connectionGeneration: UInt64
    ) {
        senderTask?.cancel()
        senderTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let queued = await queue.dequeueNext() else { break }
                guard let self,
                      self.sessionGuard.activeSessionId == sessionId,
                      self.boundConnectionGeneration == connectionGeneration else {
                    break
                }

                // B02 二次静音兜底检查：若发送瞬间已处于静音态或 muteGeneration 已推进至静音，强制将帧载荷置零再发
                var packetToSend = queued.data
                if self.sessionGuard.isMuted {
                    packetToSend = BoundedAudioFrameQueue.zeroOutPCM16LEPayload(in: packetToSend)
                }

                let ok = await self.lanManager.sendBinaryAudioFrame(
                    packetToSend,
                    expectedGeneration: connectionGeneration
                )
                guard !Task.isCancelled, self.sessionGuard.activeSessionId == sessionId,
                      self.boundConnectionGeneration == connectionGeneration else { break }
                if ok {
                    self.sessionGuard.recordFrameSent()
                    self.sentFrames += 1
                } else {
                    // B03：发送失败立刻清理采集硬件并提示用户，不再静默挂起
                    self.handleStreamingSendFailure(sessionId: sessionId)
                    break
                }
            }
        }
    }

    private func resetControl() {
        controlTimeout?.cancel()
        pendingId = nil
        pendingAction = nil
        parallelToken = nil
        controlNotice = ""
        resultId = nil
    }

    private func releaseLocalCaptureHardware() {
        resetControl()
        dictationOnly = false
        backgroundProbe?.cancel()
        senderTask?.cancel()
        senderTask = nil
        frameQueue?.closeAndClear()
        frameQueue = nil

        if let box = runtimeBox {
            box.lock.lock()
            box.canEmitFrames = false
            box.pcmAccumulator.removeAll(keepingCapacity: false)
            box.lock.unlock()
        }
        runtimeBox = nil

        if let engine = audioEngine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        audioEngine = nil
        audioLevel = 0
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }

    // MARK: - 系统音频中断（来电/闹钟）与路由热插拔监听

    private func registerAudioSessionNotifications() {
        let nc = NotificationCenter.default
        let intObs = nc.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            let typeVal = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            Task { @MainActor [weak self] in
                guard let self else { return }
                if typeVal == AVAudioSession.InterruptionType.began.rawValue,
                   self.sessionGuard.isOccupyingMicrophone {
                    self.abortSessionLocallyAndNotifyCancel(
                        reason: "mic_interrupted",
                        userNotice: "系统音频被来电或其他应用打断，已自动停止供音并释放麦克风"
                    )
                }
            }
        }

        let routeObs = nc.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.refreshInputRouteLabel()
                self.diagnostics.record(category: "audio_route", code: "changed", audioRoute: self.currentInputRouteName)
            }
        }
        notificationObservers = [intObs, routeObs]
    }

    // Only observe an existing session. Never acquire the mic or switch devices after lock.
    private var backgroundProbe: Task<Void, Never>?
    private var backgroundSession: String?

    func noteBackground() {
        guard case .live(_, let sid, _) = status, !dictationOnly else { return }
        backgroundSession = sid
        recordContinuity("background")
        backgroundProbe?.cancel()
        backgroundProbe = Task { @MainActor [weak self] in
            for seconds in [5, 25, 90] {
                try? await Task.sleep(nanoseconds: UInt64(seconds) * 1_000_000_000)
                guard !Task.isCancelled, let self, self.sessionGuard.activeSessionId == sid else { return }
                self.recordContinuity("probe")
            }
        }
    }

    func noteForeground() {
        backgroundProbe?.cancel()
        guard let sid = backgroundSession else { return }
        backgroundSession = nil
        recordContinuity(sessionGuard.activeSessionId == sid ? "foreground" : "session_lost")
    }

    private func recordContinuity(_ code: String) {
        let running = audioEngine?.isRunning == true
        let connected = lanManager.phase.isConnected
        diagnostics.record(category: "mic_continuity", code: code,
            frameStats: "engine=\(running),lan=\(connected),sent=\(sentFrames),dropped=\(droppedLocalFrames)")
    }

    public func refreshInputRouteLabel() {
        let inputs = AVAudioSession.sharedInstance().currentRoute.inputs
        if let first = inputs.first {
            currentInputRouteName = first.portName
        } else if let avail = AVAudioSession.sharedInstance().availableInputs?.first {
            currentInputRouteName = avail.portName
        } else {
            currentInputRouteName = "内置麦克风"
        }
    }

    // MARK: - 单元测试辅助（仅内部可见）

    internal var currentAutoResumeTicketForTesting: AutoResumeTicket? {
        autoResumeTicket
    }
}
