import AVFAudio
import Combine
import Foundation
import Speech

/// 本地单段辅助口述识别器（用于「拍题」补充问题与「AI 草稿」分段口述）。
/// - 优先推荐用户直接使用 iPad 键盘自带听写；
/// - 当通用麦正在向电脑供音时，严格禁止启动第二路录音抢占，引导用户键入或先停止供音；
/// - 仅输出识别文字供本地编辑，绝不保存或向外发送任何原始音频。
@MainActor
public final class LocalSpeechDictator: ObservableObject {
    @Published public private(set) var isListening: Bool = false
    @Published public private(set) var liveTranscript: String = ""
    @Published public private(set) var supportsOnDeviceOffline: Bool = false
    @Published public var statusMessage: String?

    private let recognizer: SFSpeechRecognizer? = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var committedDelivered = false

    public init() {
        supportsOnDeviceOffline = recognizer?.supportsOnDeviceRecognition ?? false
    }

    public func toggleSegmentDictation(
        isSystemMicOccupying: Bool,
        onSegmentFinished: @escaping (String) -> Void
    ) async {
        if isListening {
            finishCurrentSegment(onSegmentFinished: onSegmentFinished)
            return
        }
        await startSegmentDictation(isSystemMicOccupying: isSystemMicOccupying, onSegmentFinished: onSegmentFinished)
    }

    public func startSegmentDictation(
        isSystemMicOccupying: Bool,
        onSegmentFinished: @escaping (String) -> Void
    ) async {
        // 交接书 2.3：通用麦占用录音时，严禁第二路录音抢占
        guard !isSystemMicOccupying else {
            statusMessage = "通用麦正在向电脑供音，为防止抢占麦克风，请直接使用键盘输入，或先在顶部横幅停止供音。"
            return
        }
        guard let recognizer, recognizer.isAvailable else {
            statusMessage = "当前设备语音识别不可用，请直接使用键盘听写或打字输入。"
            return
        }

        let speechAuth = await requestSpeechAuthorization()
        guard speechAuth == .authorized else {
            statusMessage = "未开启语音识别权限。你可直接点键盘上的麦克风图标使用系统键盘听写，或在系统设置中开启权限。"
            return
        }
        let micGranted = await requestMicPermission()
        guard micGranted else {
            statusMessage = "未开启麦克风权限，无法进行应用内口述，请使用键盘输入。"
            return
        }

        stopEngineCleanupOnly()
        supportsOnDeviceOffline = recognizer.supportsOnDeviceRecognition
        liveTranscript = ""
        committedDelivered = false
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
                    if let result {
                        self.liveTranscript = result.bestTranscription.formattedString
                        if result.isFinal && !self.committedDelivered {
                            self.committedDelivered = true
                            let finalStr = self.liveTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
                            self.stopEngineCleanupOnly()
                            if !finalStr.isEmpty {
                                onSegmentFinished(finalStr)
                            }
                            self.statusMessage = nil
                        }
                    } else if error != nil && self.isListening {
                        let fallback = self.liveTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
                        self.stopEngineCleanupOnly()
                        if !self.committedDelivered && !fallback.isEmpty {
                            self.committedDelivered = true
                            onSegmentFinished(fallback)
                        }
                        self.statusMessage = nil
                    }
                }
            }
        } catch {
            stopEngineCleanupOnly()
            statusMessage = "启动分段听写失败：\(error.localizedDescription)"
        }
    }

    public func finishCurrentSegment(onSegmentFinished: (String) -> Void) {
        let captured = liveTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        recognitionRequest?.endAudio()
        if !committedDelivered {
            committedDelivered = true
            stopEngineCleanupOnly()
            if !captured.isEmpty {
                onSegmentFinished(captured)
            }
        } else {
            stopEngineCleanupOnly()
        }
        statusMessage = nil
    }

    public func cancelListening() {
        committedDelivered = true
        stopEngineCleanupOnly()
        liveTranscript = ""
        statusMessage = nil
    }

    private func stopEngineCleanupOnly() {
        isListening = false
        if let engine = audioEngine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        audioEngine = nil
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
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
