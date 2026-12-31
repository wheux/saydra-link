import Combine
import Foundation
import SaydraLinkCore

/// App 级持有的分段 AI 草稿持久化仓库（保留未发送草稿、撤销历史与上一版手改预览）。
@MainActor
public final class DraftWorkspaceStore: ObservableObject {
    @Published public var model: DraftWorkspaceModel = DraftWorkspaceModel() {
        didSet { scheduleSave() }
    }
    @Published public var currentRole: DraftPartRole = .requirement
    @Published public var draftInputBuffer: String = ""
    @Published public var isCollectingSegments: Bool = false
    @Published public var showOriginalComparison: Bool = false
    @Published public var requestPCRefineWhenSending: Bool = false
    @Published public var toastMessage: String?

    private let storageURL: URL
    private var saveTask: Task<Void, Never>?
    private var isRestoring = false

    public init() {
        let baseDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let folder = baseDir.appendingPathComponent("SaydraAIDraftWorkspace", isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var res = URLResourceValues()
        res.isExcludedFromBackup = true
        var mutableFolder = folder
        try? mutableFolder.setResourceValues(res)

        self.storageURL = folder.appendingPathComponent("ai_draft_v1.json")
        restoreFromDisk()
    }

    public func commitInputBuffer() {
        let trimmed = draftInputBuffer.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        model.appendSegment(text: trimmed, role: currentRole)
        draftInputBuffer = ""
    }

    /// 接收一次口述完成文本：自动识别「撤回上一段」「暂停收集」口令，否则按当前角色标签追加新片段。
    public func handleDictatedSegment(_ rawText: String) {
        guard let directive = SpeechDraftEngine.classifyDictatedInput(rawText) else { return }
        switch directive {
        case .withdrawLastSegment:
            if model.withdrawLastSegment() {
                toastMessage = "已撤回上一段，可点「撤销」恢复"
            } else {
                toastMessage = "当前没有可撤回的片段"
            }
        case .pauseCollection:
            isCollectingSegments = false
            toastMessage = "已暂停分段收集"
        case .appendSegment(let content):
            model.appendSegment(text: content, role: currentRole)
        }
    }

    private func scheduleSave() {
        guard !isRestoring else { return }
        saveTask?.cancel()
        let snapshot = model
        let url = storageURL
        saveTask = Task {
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled, let data = try? JSONEncoder().encode(snapshot) else { return }
            try? data.write(to: url, options: .atomic)
        }
    }

    private func restoreFromDisk() {
        guard let data = try? Data(contentsOf: storageURL),
              let decoded = try? JSONDecoder().decode(DraftWorkspaceModel.self, from: data) else {
            return
        }
        isRestoring = true
        model = decoded
        isRestoring = false
    }
}
