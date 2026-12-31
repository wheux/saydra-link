import AVFAudio
import Combine
import Foundation
import Speech

/// 本地单段辅助口述识别器（用于「拍题」补充问题与「AI 草稿」分段口述）。
/// - 优先推荐用户直接使用 iPad 键盘自带听写；
/// - 通过 App 级 `AudioCaptureArbiter` 与通用麦及其他工作区严格互斥，杜绝双击竞态与多路抢占；
/// - 每轮听写绑定唯一 `roundId`，主动结束本段时立即停录并保留最长 400ms 尾词缓冲，避免截断末尾数字/单位；
/// - 仅输出识别文字供本地编辑，绝不保存或向外发送任何原始音频。
@MainActor
public final class LocalSpeechDictator: ObservableObject {
    @Published public private(set) var isListening: Bool = false
    @Published public private(set) var isFinalizingTail: Bool = false
    @Published public private(set) var liveTranscript: String = ""
    @Published public private(set) var supportsOnDeviceOffline: Bool = false
    @Published public var statusMessage: String?

    private let recognizer: SFSpeechRecognizer? = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
    private let arbiter: AudioCaptureArbiter?
    private let tailGraceNanoseconds: UInt64

    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var tailGraceTask: Task<Void, Never>?

    private var activeRoundId: UUID?
    private var activeArbiterToken: UUID?
    private var pendingFinishHandler: ((String) -> Void)?
    private var committedDelivered = false

    public init(
        arbiter: AudioCaptureArbiter? = nil,
        tailGraceNanoseconds: UInt64 = 400_000_000
    ) {
        self.arbiter = arbiter
        self.tailGraceNanoseconds = tailGraceNanoseconds
        self.supportsOnDeviceOffline = recognizer?.supportsOnDeviceRecognition ?? false
    }

    public func toggleSegmentDictation(
        isSystemMicOccupying: Bool,
        onSegmentFinished: @escaping (String) -> Void
    ) async {
        if isListening || isFinalizingTail {
            finishCurrentSegment(onSegmentFinished: onSegmentFinished)
            return
        }
        await startSegmentDictation(isSystemMicOccupying: isSystemMicOccupying, onSegmentFinished: onSegmentFinished)
    }

    public func startSegmentDictation(
        isSystemMicOccupying: Bool,
        onSegmentFinished: @escaping (String) -> Void
    ) async {
        // 防止正在启动/听写/收尾时连点重入
        guard activeRoundId == nil, !isListening, !isFinalizingTail else {
            return
        }

        // 交接书 2.3 & B04：通用麦占用录音或其它工作区正在本地听写时，严禁第二路录音抢占
        if isSystemMicOccupying || (arbiter?.isSystemMicOccupying == true) {
            statusMessage = "通用麦正在向电脑供音，为防止抢占麦克风，请直接使用键盘输入，或先在顶部横幅停止供音。"
            return
        }
        if arbiter?.isLocalDictationOccupying == true {
            statusMessage = "另一处本地口述正在进行中，请先完成或取消当前段落。"
            return
        }

        guard let recognizer, recognizer.isAvailable else {
            statusMessage = "当前设备语音识别不可用，请直接使用键盘听写或打字输入。"
            return
        }

        // 在任何 await 之前先向 App 级仲裁器申请独占租约，彻底阻断双击与权限弹窗期间的并发竞态
        let leaseToken: UUID?
        if let arbiter {
            guard let acquired = arbiter.tryAcquireLocalDictation() else {
                statusMessage = arbiter.isSystemMicOccupying
                    ? "通用麦正在向电脑供音，为防止抢占麦克风，请直接使用键盘输入，或先在顶部横幅停止供音。"
                    : "麦克风正被其他口述任务占用，请稍后再试。"
                return
            }
            leaseToken = acquired
        } else {
            leaseToken = nil
        }

        let roundId = UUID()
        activeRoundId = roundId
        activeArbiterToken = leaseToken
        pendingFinishHandler = onSegmentFinished
        committedDelivered = false

        let speechAuth = await requestSpeechAuthorization()
        guard activeRoundId == roundId, arbiter == nil || arbiter?.isOwner(leaseToken) == true else {
            releaseArbiterIfNeeded(leaseToken)
            return
        }
        guard speechAuth == .authorized else {
            teardownRound(roundId: roundId, releaseAudioSession: false)
            statusMessage = "未开启语音识别权限。你可直接点键盘上的麦克风图标使用系统键盘听写，或在系统设置中开启权限。"
            return
        }

        let micGranted = await requestMicPermission()
        guard activeRoundId == roundId, arbiter == nil || arbiter?.isOwner(leaseToken) == true else {
            releaseArbiterIfNeeded(leaseToken)
            return
        }
        guard micGranted else {
            teardownRound(roundId: roundId, releaseAudioSession: false)
            statusMessage = "未开启麦克风权限，无法进行应用内口述，请使用键盘输入。"
            return
        }

        // await 权限弹窗返回后再次复核通用麦状态，防止期间状态反转
        if isSystemMicOccupying || (arbiter?.isSystemMicOccupying == true) {
            teardownRound(roundId: roundId, releaseAudioSession: false)
            statusMessage = "通用麦已占用麦克风，请使用键盘输入或先停止供音。"
            return
        }

        supportsOnDeviceOffline = recognizer.supportsOnDeviceRecognition
        liveTranscript = ""
        statusMessage = supportsOnDeviceOffline
            ? "正在听写本段（支持本机离线识别，说完点「完成本段」）…"
            : "正在听写本段（当前语种可能使用系统在线识别，说完点「完成本段」）…"

        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .measurement, options: [.duckOthers])
            try session.setActive(true, options: .notifyOthersOnDeactivation)

            let engine = AVAudioEngine()
            let req = SFSpeechAudioBufferRecognitionRequest()
            req.shouldReportPartialResults = true
            if recognizer.supportsOnDeviceRecognition {
                req.requiresOnDeviceRecognition = true
            }

            let inputNode = engine.inputNode
            let format = inputNode.outputFormat(forBus: 0)
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
                req.append(buffer)
            }

            engine.prepare()
            try engine.start()

            self.audioEngine = engine
            self.recognitionRequest = req
            self.isListening = true

            self.recognitionTask = recognizer.recognitionTask(with: req) { [weak self] result, error in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.handleRecognitionCallback(
                        roundId: roundId,
                        transcript: result?.bestTranscription.formattedString,
                        isFinal: result?.isFinal ?? false,
                        hasError: error != nil
                    )
                }
            }
        } catch {
            teardownRound(roundId: roundId, releaseAudioSession: true)
            statusMessage = "启动分段听写失败：\(error.localizedDescription)"
        }
    }

    /// 结束当前口述段：先立刻停止录音硬件，调用 `endAudio()` 并给予最长 400ms 的 `isFinal` 尾词缓冲，严防吞掉末尾数字/单位。
    public func finishCurrentSegment(onSegmentFinished: @escaping (String) -> Void) {
        guard let roundId = activeRoundId else { return }
        pendingFinishHandler = onSegmentFinished

        // 如果已经在等待尾词收尾，再次点击则立即以当前最新转写交付
        if isFinalizingTail {
            commitAndTeardown(roundId: roundId)
            return
        }

        // 1. 立即停止本地麦克风采集，不再录制任何新声音
        stopAudioEngineOnly()
        isListening = false
        isFinalizingTail = true
        statusMessage = "正在收尾识别末尾词句…"

        // 2. 通知识别器音频流结束，触发最终结果刷新
        recognitionRequest?.endAudio()

        // 3. 若没有正在运行的识别任务（或测试模式直接收尾），立刻交付
        guard recognitionTask != nil else {
            commitAndTeardown(roundId: roundId)
            return
        }

        tailGraceTask?.cancel()
        tailGraceTask = Task { @MainActor [weak self] in
            guard let self else { return }
            try? await Task.sleep(nanoseconds: self.tailGraceNanoseconds)
            guard !Task.isCancelled, self.activeRoundId == roundId else { return }
            self.commitAndTeardown(roundId: roundId)
        }
    }

    public func cancelListening() {
        let roundId = activeRoundId
        committedDelivered = true
        if let roundId {
            teardownRound(roundId: roundId, releaseAudioSession: true)
        } else {
            stopEngineAndTasksCleanup(releaseAudioSession: false)
        }
        liveTranscript = ""
        statusMessage = nil
    }

    // MARK: - 轮次隔离回调与尾词交付（internal 供单元测试精准验证 B12）

    internal func beginSimulatedRoundForTesting(
        onSegmentFinished: @escaping (String) -> Void
    ) -> UUID? {
        guard activeRoundId == nil else { return nil }
        let leaseToken = arbiter?.tryAcquireLocalDictation()
        if arbiter != nil && leaseToken == nil { return nil }
        let roundId = UUID()
        activeRoundId = roundId
        activeArbiterToken = leaseToken
        pendingFinishHandler = onSegmentFinished
        committedDelivered = false
        liveTranscript = ""
        isListening = true
        isFinalizingTail = false
        return roundId
    }

    internal func finishSimulatedRoundForTesting(
        waitForFinal: Bool,
        onSegmentFinished: @escaping (String) -> Void
    ) {
        guard let roundId = activeRoundId else { return }
        pendingFinishHandler = onSegmentFinished
        isListening = false
        isFinalizingTail = true
        if !waitForFinal {
            commitAndTeardown(roundId: roundId)
            return
        }
        tailGraceTask?.cancel()
        tailGraceTask = Task { @MainActor [weak self] in
            guard let self else { return }
            try? await Task.sleep(nanoseconds: self.tailGraceNanoseconds)
            guard !Task.isCancelled, self.activeRoundId == roundId else { return }
            self.commitAndTeardown(roundId: roundId)
        }
    }

    internal func handleRecognitionCallback(
        roundId: UUID,
        transcript: String?,
        isFinal: Bool,
        hasError: Bool
    ) {
        // 严格屏蔽上一轮延迟到达的识别回调，防止污染新一轮转写或误关闭新会话
        guard activeRoundId == roundId else { return }

        if let transcript {
            liveTranscript = transcript
            if isFinal {
                commitAndTeardown(roundId: roundId)
            }
        } else if hasError && (isListening || isFinalizingTail) {
            commitAndTeardown(roundId: roundId)
        }
    }

    private func commitAndTeardown(roundId: UUID) {
        guard activeRoundId == roundId else { return }
        let captured = liveTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        let handler = pendingFinishHandler
        let shouldDeliver = !committedDelivered && !captured.isEmpty
        committedDelivered = true

        teardownRound(roundId: roundId, releaseAudioSession: true)
        statusMessage = nil

        if shouldDeliver {
            handler?(captured)
        }
    }

    private func teardownRound(roundId: UUID, releaseAudioSession: Bool) {
        guard activeRoundId == roundId else { return }
        activeRoundId = nil
        pendingFinishHandler = nil
        tailGraceTask?.cancel()
        tailGraceTask = nil
        stopEngineAndTasksCleanup(releaseAudioSession: releaseAudioSession)
        let token = activeArbiterToken
        activeArbiterToken = nil
        releaseArbiterIfNeeded(token)
    }

    private func stopAudioEngineOnly() {
        if let engine = audioEngine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        audioEngine = nil
    }

    private func stopEngineAndTasksCleanup(releaseAudioSession: Bool) {
        isListening = false
        isFinalizingTail = false
        stopAudioEngineOnly()
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        if releaseAudioSession {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private func releaseArbiterIfNeeded(_ token: UUID?) {
        arbiter?.release(token: token)
    }

    private func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        let current = SFSpeechRecognizer.authorizationStatus()
        if current != .notDetermined {
            return current
        }
        return await withCheckedContinuation { cont in
            SFSpeechRecognizer.requestAuthorization { status in
                cont.resume(returning: status)
            }
        }
    }

    private func requestMicPermission() async -> Bool {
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
}
