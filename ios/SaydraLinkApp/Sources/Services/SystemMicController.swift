import AVFAudio
import Combine
import Foundation
import SaydraLinkCore
import UIKit

/// 音频线程 O(1) 无阻塞入队、拥塞自动丢旧帧（drop-oldest）的有界发送队列（严防累积秒级延迟）。
final class BoundedAudioFrameQueue {
    private let capacity: Int
    private let lock = NSLock()
    private var ring: [Data] = []
    private var continuation: CheckedContinuation<Data?, Never>?
    private var closed = false
    private(set) var droppedFramesCount: Int = 0

    init(capacity: Int = 16) {
        self.capacity = max(4, capacity)
        self.ring.reserveCapacity(self.capacity)
    }

    /// 供实时音频采集回调调用：永不阻塞，满载时丢弃最旧帧。
    func enqueueDropOldest(_ packet: Data) -> Bool {
        var waiterToResume: CheckedContinuation<Data?, Never>?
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
            ring.append(packet)
        }
        lock.unlock()

        waiterToResume?.resume(returning: packet)
        return dropped
    }

    func dequeueNext() async -> Data? {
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

    func closeAndClear() {
        var waiter: CheckedContinuation<Data?, Never>?
        lock.lock()
        closed = true
        ring.removeAll(keepingCapacity: false)
        waiter = continuation
        continuation = nil
        lock.unlock()
        waiter?.resume(returning: nil)
    }
}

/// App 级单例持有的 48kHz 单声道 20ms PCM16LE 通用麦克风控制器。
/// - 与页面视图生命周期彻底隔离：切换到拍题、草稿、设置、分屏或分享面板绝不关闭通用麦；
/// - 严格执行 `mode.state` -> `audio.start` -> 等待匹配 `sessionId` 的 `audio.ack` -> 推流时序；
/// - 主动停止先关本地采集零尾音再发 `audio.end`，异常中断发 `audio.cancel`（严格二选一）；
/// - 响应电脑切换主麦 `primary_changed`，清空队列并释放采集，严禁自动抢回。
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
        sessionGuard.isOccupyingMicrophone
    }

    public var isMuted: Bool {
        sessionGuard.isMuted
    }

    private struct AutoResumeTicket {
        let serverId: String
        let certFingerprint: String
        let lostAt: Date
    }

    private let lanManager: LanConnectionManager
    private let diagnostics: DiagnosticStore
    private var sessionGuard = AudioSessionGuard()
    private var audioEngine: AVAudioEngine?
    private var frameQueue: BoundedAudioFrameQueue?
    private var senderTask: Task<Void, Never>?
    private var ackTimeoutTask: Task<Void, Never>?
    private var autoResumeTicket: AutoResumeTicket?
    private var notificationObservers: [NSObjectProtocol] = []

    // 实时音频线程专用状态（通过 captureLock 同步静音位与停止标志）
    private final class CaptureRuntimeBox {
        let lock = NSLock()
        var isMuted: Bool = false
        var canEmitFrames: Bool = false
        var nextSeq: UInt32 = 0
        var pcmAccumulator: [Int16] = []
    }
    private var runtimeBox: CaptureRuntimeBox?

    public init(lanManager: LanConnectionManager, diagnostics: DiagnosticStore) {
        self.lanManager = lanManager
        self.diagnostics = diagnostics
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

    public func startSystemMic() async {
        autoResumeTicket = nil
        guard !sessionGuard.isOccupyingMicrophone else { return }

        guard lanManager.phase.isConnected, let host = lanManager.activeHost else {
            status = .notice(message: "请先在设置中配对并连接 Windows 电脑", isError: true)
            return
        }
        guard let hello = lanManager.helloState else {
            status = .notice(message: "正在等待电脑端握手信息（hello），请稍候再试", isError: true)
            return
        }
        guard hello.virtualMicReady else {
            status = .notice(
                message: "电脑端尚未就绪虚拟麦克风输出（例如 VB-CABLE 的 CABLE Input），请先在电脑端配置虚拟声卡",
                isError: true
            )
            return
        }

        let granted = await requestMicrophonePermissionIfNeeded()
        guard granted else {
            status = .notice(message: "需要麦克风权限才能向电脑供音，请在系统设置中允许麦克风访问", isError: true)
            diagnostics.record(category: "mic_perm", code: "denied")
            return
        }

        let sessionId = UUID().uuidString.lowercased()
        let box = CaptureRuntimeBox()
        let queue = BoundedAudioFrameQueue(capacity: 16)

        do {
            try setupAndStartAudioEngine(sessionId: sessionId, box: box, queue: queue)
        } catch {
            releaseLocalCaptureHardware()
            status = .notice(message: "启动音频采集失败：\(error.localizedDescription)", isError: true)
            diagnostics.record(category: "mic_engine_err", code: "start_failed", audioRoute: currentInputRouteName)
            return
        }

        runtimeBox = box
        frameQueue = queue
        sentFrames = 0
        droppedLocalFrames = 0
        sessionGuard.beginSession(sessionId: sessionId)
        lanManager.setSystemMicModeLock(true)
        status = .starting(pcName: hello.pcName.isEmpty ? host.pcName : hello.pcName, sessionId: sessionId)

        // 严格按协议时序：先发 mode.state，再发 audio.start
        _ = lanManager.sendControlText(OutboundControlMessage.modeState(.systemMic))
        let startMsg = OutboundControlMessage.systemMicAudioStart(
            sessionId: sessionId,
            encoding: "pcm_s16le",
            sampleRate: AudioFrameCodec.systemMicSampleRate,
            channels: AudioFrameCodec.systemMicChannels,
            frameMs: AudioFrameCodec.systemMicFrameMs
        )
        let sentOK = lanManager.sendControlText(startMsg)
        if !sentOK {
            abortSessionLocallyAndNotifyCancel(reason: "ws_send_failed", userNotice: "网络发送失败，已释放麦克风")
            return
        }

        diagnostics.record(
            category: "mic_start_req",
            code: "48k_pcm16le_20ms",
            audioRoute: currentInputRouteName
        )

        // 5 秒内未收到匹配 sessionId 的 audio.ack 则超时取消并回待机
        ackTimeoutTask?.cancel()
        ackTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard let self, !Task.isCancelled else { return }
            if case .awaitingAck(let waitingSid) = self.sessionGuard.phase, waitingSid == sessionId {
                self.abortSessionLocallyAndNotifyCancel(
                    reason: "ack_timeout",
                    userNotice: "等待电脑端确认开麦超时，已取消并释放采集"
                )
            }
        }
    }

    /// 用户主动停止供音：立即关闭本地采集与队列（零尾音），随后发送 `audio.end`。
    public func stopSystemMicByUser() {
        autoResumeTicket = nil
        ackTimeoutTask?.cancel()
        ackTimeoutTask = nil

        // 1. 先立即关闭本地采集硬件与发送队列，不等待网络
        let totalDropped = frameQueue?.droppedFramesCount ?? droppedLocalFrames
        releaseLocalCaptureHardware()
        lanManager.setSystemMicModeLock(false)

        // 2. 取出活动会话快照，按阶段决定发 audio.end 或 audio.cancel（严格二选一）
        if let terminated = sessionGuard.terminateLocally() {
            if terminated.wasStreaming {
                let totalSamples = terminated.sentFrames * AudioFrameCodec.systemMicSamplesPerFrame
                _ = lanManager.sendControlText(
                    OutboundControlMessage.audioEnd(
                        sessionId: terminated.sessionId,
                        totalFrames: terminated.sentFrames,
                        totalSamples: totalSamples
                    )
                )
            } else {
                _ = lanManager.sendControlText(
                    OutboundControlMessage.audioCancel(sessionId: terminated.sessionId, reason: "user_cancel")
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

    /// 切换静音：会话 ID 不变，静音期间持续发送等长全零 1920 字节 PCM 帧。
    public func toggleMute() {
        setMuted(!isMuted)
    }

    public func setMuted(_ muted: Bool) {
        guard case .live(let pcName, let sid, _) = status else { return }
        sessionGuard.setMuted(muted)
        if let box = runtimeBox {
            box.lock.lock()
            box.isMuted = muted
            box.lock.unlock()
        }
        if muted {
            audioLevel = 0
        }
        status = .live(pcName: pcName, sessionId: sid, isMuted: muted)
        diagnostics.record(category: "mic_mute", code: muted ? "muted" : "unmuted", audioRoute: currentInputRouteName)
    }

    // MARK: - 服务端事件与断线/切换处理

    private func bindLanCallbacks() {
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
        let action = sessionGuard.handleServerEvent(event)
        switch action {
        case .none:
            break

        case .startStreaming(let sid):
            ackTimeoutTask?.cancel()
            ackTimeoutTask = nil
            guard let box = runtimeBox, let queue = frameQueue else { return }
            box.lock.lock()
            box.canEmitFrames = true
            box.lock.unlock()

            let pcName = lanManager.helloState?.pcName ?? lanManager.activeHost?.pcName ?? "Windows 电脑"
            status = .live(pcName: pcName, sessionId: sid, isMuted: false)
            startFrameSenderLoop(sessionId: sid, queue: queue)
            diagnostics.record(category: "mic_ack_live", code: "streaming", audioRoute: currentInputRouteName)

        case .stopCaptureDueToRejection(_, let reason):
            autoResumeTicket = nil
            ackTimeoutTask?.cancel()
            ackTimeoutTask = nil
            releaseLocalCaptureHardware()
            lanManager.setSystemMicModeLock(false)
            let friendly = reason.contains("已有")
                ? "\(reason)。请先在电脑端首页切换到本 iPad 后再点开始（不会自动抢占）"
                : "电脑端拒绝开启通用麦：\(reason)"
            status = .notice(message: friendly, isError: true)
            diagnostics.record(category: "mic_rejected", code: "server_reject")

        case .stopCaptureDueToPrimaryChanged:
            // 电脑切换主麦克风设备：立即清空队列、释放录音，禁止自动抢回
            autoResumeTicket = nil
            ackTimeoutTask?.cancel()
            ackTimeoutTask = nil
            releaseLocalCaptureHardware()
            lanManager.setSystemMicModeLock(false)
            status = .notice(message: "电脑端已将主麦克风切换至其他设备，本机供音已停止", isError: false)
            diagnostics.record(category: "mic_primary_changed", code: "stopped_cleanly")

        case .stopCaptureDueToServerEnded(_, let st, let reason):
            autoResumeTicket = nil
            ackTimeoutTask?.cancel()
            ackTimeoutTask = nil
            releaseLocalCaptureHardware()
            lanManager.setSystemMicModeLock(false)
            if st == "stopped" {
                status = .idle
            } else {
                status = .notice(message: "供音会话已结束（\(reason ?? st)）", isError: false)
            }
            diagnostics.record(category: "mic_server_end", code: reason ?? st)
        }
    }

    private func handleConnectionLost(reason: LanConnectionManager.ConnectionLossReason) {
        ackTimeoutTask?.cancel()
        ackTimeoutTask = nil
        let wasActive = sessionGuard.terminateLocally()
        releaseLocalCaptureHardware()
        lanManager.setSystemMicModeLock(false)

        guard wasActive != nil else { return }

        // 仅当用户明确开启、处于前台、纯网络短断（非手动、非撤销、非替换、非身份变化）时记录 30s 恢复票据
        if reason == .networkTransient,
           autoResumeWithin30sEnabled,
           UIApplication.shared.applicationState == .active,
           let host = lanManager.activeHost {
            autoResumeTicket = AutoResumeTicket(
                serverId: host.serverId,
                certFingerprint: host.certFingerprint,
                lostAt: Date()
            )
            status = .notice(message: "网络短时中断，已释放录音（30 秒内前台恢复连接将尝试恢复供音）", isError: true)
        } else {
            autoResumeTicket = nil
            status = .notice(message: "连接中断，已立即释放麦克风采集", isError: true)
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

        diagnostics.record(category: "mic_autoresume_30s", code: "triggered")
        Task { @MainActor [weak self] in
            await self?.startSystemMic()
        }
    }

    private func abortSessionLocallyAndNotifyCancel(reason: String, userNotice: String) {
        autoResumeTicket = nil
        ackTimeoutTask?.cancel()
        ackTimeoutTask = nil
        releaseLocalCaptureHardware()
        lanManager.setSystemMicModeLock(false)
        if let terminated = sessionGuard.terminateLocally() {
            _ = lanManager.sendControlText(
                OutboundControlMessage.audioCancel(sessionId: terminated.sessionId, reason: reason)
            )
        }
        status = .notice(message: userNotice, isError: true)
        diagnostics.record(category: "mic_cancel", code: reason, audioRoute: currentInputRouteName)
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
        releaseLocalCaptureHardware()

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
            var packetsToEnqueue: [Data] = []
            var latestRMS: Float = 0

            box.lock.lock()
            let canEmit = box.canEmitFrames
            let muted = box.isMuted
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
                        packetsToEnqueue.append(encoded)
                    }
                }
            }
            box.lock.unlock()

            guard !packetsToEnqueue.isEmpty else { return }
            var hadDrop = false
            for pkt in packetsToEnqueue {
                if queue.enqueueDropOldest(pkt) {
                    hadDrop = true
                }
            }

            let droppedSnapshot = queue.droppedFramesCount
            Task { @MainActor [weak self] in
                guard let self, self.sessionGuard.activeSessionId == sessionId else { return }
                self.audioLevel = min(1.0, latestRMS * 5.5)
                if hadDrop {
                    self.droppedLocalFrames = droppedSnapshot
                }
            }
        }

        engine.prepare()
        try engine.start()
        self.audioEngine = engine
    }

    private func startFrameSenderLoop(sessionId: String, queue: BoundedAudioFrameQueue) {
        senderTask?.cancel()
        senderTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let packet = await queue.dequeueNext() else { break }
                guard let self, self.sessionGuard.activeSessionId == sessionId else { break }
                let ok = await self.lanManager.sendBinaryAudioFrame(packet)
                if ok {
                    self.sessionGuard.recordFrameSent()
                    self.sentFrames += 1
                } else {
                    break
                }
            }
        }
    }

    private func releaseLocalCaptureHardware() {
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
}
