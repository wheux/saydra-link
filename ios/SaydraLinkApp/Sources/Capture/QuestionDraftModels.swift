import Combine
import CoreImage
import Foundation
import ImageIO
import PencilKit
import SaydraLinkCore
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import Vision

/// 归一化矩形 (`0.0 ... 1.0`)，用于持久化单题框选裁剪区域而不破坏底层彩色原图。
public struct NormalizedCropRect: Codable, Equatable, Sendable {
    public var x: CGFloat
    public var y: CGFloat
    public var width: CGFloat
    public var height: CGFloat

    public init(x: CGFloat, y: CGFloat, width: CGFloat, height: CGFloat) {
        self.x = min(0.95, max(0.0, x))
        self.y = min(0.95, max(0.0, y))
        self.width = min(1.0 - self.x, max(0.05, width))
        self.height = min(1.0 - self.y, max(0.05, height))
    }

    public init(cgRect: CGRect) {
        self.init(x: cgRect.origin.x, y: cgRect.origin.y, width: cgRect.size.width, height: cgRect.size.height)
    }

    public var cgRect: CGRect {
        CGRect(x: x, y: y, width: width, height: height)
    }

    public static let defaultSingleQuestionBox = NormalizedCropRect(x: 0.08, y: 0.12, width: 0.84, height: 0.72)
}

/// 页面增强模式：始终保留彩色原图，绝不二值化抹除红笔批改与铅笔演算痕迹，且随时可一键撤销切回原图。
public enum PageEnhancementMode: String, CaseIterable, Codable, Equatable, Sendable {
    case original = "原图"
    case softPaperClarify = "去阴影增强"
}

/// 单页题目模型（按页独立保存原图文件名、旋转、可撤销增强、单题裁剪框、Apple Pencil 笔迹与分享勾选状态）。
public struct QuestionPageItem: Identifiable, Codable, Equatable {
    public var id: UUID
    public var originalFileName: String
    public var quarterTurnsClockwise: Int
    public var enhancement: PageEnhancementMode
    public var cropRect: NormalizedCropRect?
    public var pencilDrawingData: Data?
    public var isSelectedForShare: Bool
    public var createdAt: Date

    public init(
        id: UUID = UUID(),
        originalFileName: String,
        quarterTurnsClockwise: Int = 0,
        enhancement: PageEnhancementMode = .original,
        cropRect: NormalizedCropRect? = nil,
        pencilDrawingData: Data? = nil,
        isSelectedForShare: Bool = true,
        createdAt: Date = Date()
    ) {
        self.id = id
        self.originalFileName = originalFileName
        self.quarterTurnsClockwise = ((quarterTurnsClockwise % 4) + 4) % 4
        self.enhancement = enhancement
        self.cropRect = cropRect
        self.pencilDrawingData = pencilDrawingData
        self.isSelectedForShare = isSelectedForShare
        self.createdAt = createdAt
    }

    public var hasEdits: Bool {
        quarterTurnsClockwise != 0 || enhancement != .original || cropRect != nil || (pencilDrawingData?.isEmpty == false)
    }
}

/// App 级持有的拍题与分享草稿仓库：
/// - 无需电脑、无需登录、无需局域网授权即可完整运作；
/// - 本地临时/缓存目录自动标记 `isExcludedFromBackup = true`（不进云备份）；
/// - 分享取消、目标不可用、切后台或重启 App 均保留未完成图片与问题；
/// - 导出分享副本使用 `ImageIO` 彻底剥离 GPS / EXIF 等隐私元数据。
@MainActor
public final class QuestionCaptureStore: ObservableObject {
    private struct PersistedDraftManifest: Codable {
        var pages: [QuestionPageItem]
        var activePageId: UUID?
        var templates: [StudyPromptTemplate]
        var selectedTemplateId: String
        var editableTemplateBody: String
        var supplementalQuestion: String
        var optionalOCRReference: String
    }

    @Published public var pages: [QuestionPageItem] = [] {
        didSet { scheduleSave() }
    }
    @Published public var activePageId: UUID? {
        didSet { scheduleSave() }
    }
    @Published public var templates: [StudyPromptTemplate] = StudyPromptTemplate.builtInTemplates {
        didSet { scheduleSave() }
    }
    @Published public var selectedTemplateId: String = StudyPromptTemplate.defaultTemplateId {
        didSet { scheduleSave() }
    }
    @Published public var editableTemplateBody: String = StudyPromptTemplate.builtInTemplates[0].body {
        didSet { scheduleSave() }
    }
    @Published public var supplementalQuestion: String = "" {
        didSet { scheduleSave() }
    }
    @Published public var optionalOCRReference: String = "" {
        didSet { scheduleSave() }
    }
    @Published public var includeOCRInShareText: Bool = false
    @Published public private(set) var questionUndoStack: [String] = []
    @Published public var statusBannerMessage: String?

    private let draftDirectory: URL
    private let exportDirectory: URL
    private let manifestURL: URL
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private var saveWorkItem: Task<Void, Never>?
    private var isRestoring = false

    public init() {
        let baseTmp = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        self.draftDirectory = baseTmp.appendingPathComponent("SaydraQuestionDraft", isDirectory: true)
        self.exportDirectory = FileManager.default.temporaryDirectory.appendingPathComponent("SaydraShareCleanExports", isDirectory: true)
        self.manifestURL = draftDirectory.appendingPathComponent("draft_manifest.json")

        prepareDirectories()
        restoreDraftIfPresent()
    }

    // MARK: - 计算属性

    public var activePageIndex: Int? {
        guard let activePageId else { return pages.isEmpty ? nil : 0 }
        return pages.firstIndex(where: { $0.id == activePageId })
    }

    public var activePage: QuestionPageItem? {
        guard let idx = activePageIndex, pages.indices.contains(idx) else { return nil }
        return pages[idx]
    }

    public var selectedPagesForShare: [QuestionPageItem] {
        pages.filter(\.isSelectedForShare)
    }

    public var composedShareQuestionText: String {
        StudyPromptTemplate.composeQuestion(
            templateBody: editableTemplateBody,
            supplementalQuestion: supplementalQuestion,
            optionalOCRReference: includeOCRInShareText ? optionalOCRReference : nil
        )
    }

    // MARK: - 页面增删改查与排序

    public func appendImages(_ images: [UIImage], replacePageId: UUID? = nil) {
        guard !images.isEmpty else { return }
        prepareDirectories()

        if let replaceId = replacePageId,
           let idx = pages.firstIndex(where: { $0.id == replaceId }),
           let first = images.first,
           let fileName = saveNormalizedOriginalJPEG(first) {
            removeOriginalFile(named: pages[idx].originalFileName)
            pages[idx] = QuestionPageItem(
                id: replaceId,
                originalFileName: fileName,
                isSelectedForShare: pages[idx].isSelectedForShare
            )
            activePageId = replaceId
            return
        }

        var lastAddedId: UUID?
        for img in images {
            guard let fileName = saveNormalizedOriginalJPEG(img) else { continue }
            let item = QuestionPageItem(originalFileName: fileName)
            pages.append(item)
            lastAddedId = item.id
        }
        if let lastAddedId {
            activePageId = lastAddedId
        }
    }

    public func selectTemplate(id: String) {
        selectedTemplateId = id
        if let found = templates.first(where: { $0.id == id }) {
            editableTemplateBody = found.body
        }
    }

    public func saveEditedTemplateBodyToCurrent() {
        guard let idx = templates.firstIndex(where: { $0.id == selectedTemplateId }) else { return }
        templates[idx].body = editableTemplateBody
        statusBannerMessage = "已更新「\(templates[idx].title)」模板文案"
    }

    public func resetCurrentTemplateToDefault() {
        guard let builtIn = StudyPromptTemplate.builtInTemplates.first(where: { $0.id == selectedTemplateId }) else { return }
        editableTemplateBody = builtIn.body
        if let idx = templates.firstIndex(where: { $0.id == selectedTemplateId }) {
            templates[idx] = builtIn
        }
    }

    public func appendDictatedQuestionSegment(_ segment: String) {
        let trimmed = segment.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        questionUndoStack.append(supplementalQuestion)
        if supplementalQuestion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            supplementalQuestion = trimmed
        } else {
            supplementalQuestion += "\n" + trimmed
        }
    }

    public func undoLastQuestionAppend() {
        guard let prev = questionUndoStack.popLast() else { return }
        supplementalQuestion = prev
    }

    public func clearSupplementalQuestionWithUndo() {
        let trimmed = supplementalQuestion.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        questionUndoStack.append(supplementalQuestion)
        supplementalQuestion = ""
    }

    public func rotateActivePageClockwise() {
        guard let idx = activePageIndex else { return }
        pages[idx].quarterTurnsClockwise = (pages[idx].quarterTurnsClockwise + 1) % 4
        // 旋转后重置旧裁剪框与画布以避免坐标失配（原图完全无损）
        pages[idx].cropRect = nil
    }

    public func setActivePageEnhancement(_ mode: PageEnhancementMode) {
        guard let idx = activePageIndex else { return }
        pages[idx].enhancement = mode
    }

    public func toggleActivePageCropBox() {
        guard let idx = activePageIndex else { return }
        if pages[idx].cropRect == nil {
            pages[idx].cropRect = .defaultSingleQuestionBox
        } else {
            pages[idx].cropRect = nil
        }
    }

    public func updateActivePageCropBox(_ rect: NormalizedCropRect?) {
        guard let idx = activePageIndex else { return }
        pages[idx].cropRect = rect
    }

    public func updateActivePagePencilDrawing(_ data: Data?) {
        guard let idx = activePageIndex else { return }
        pages[idx].pencilDrawingData = data
    }

    public func revertActivePageToOriginal() {
        guard let idx = activePageIndex else { return }
        pages[idx].quarterTurnsClockwise = 0
        pages[idx].enhancement = .original
        pages[idx].cropRect = nil
        pages[idx].pencilDrawingData = nil
    }

    public func toggleShareSelection(for pageId: UUID) {
        guard let idx = pages.firstIndex(where: { $0.id == pageId }) else { return }
        pages[idx].isSelectedForShare.toggle()
    }

    public func movePage(fromOffsets source: IndexSet, toOffset destination: Int) {
        pages.move(fromOffsets: source, toOffset: destination)
    }

    public func movePage(id: UUID, delta: Int) {
        guard let idx = pages.firstIndex(where: { $0.id == id }) else { return }
        let dest = idx + delta
        guard pages.indices.contains(dest) else { return }
        let item = pages.remove(at: idx)
        pages.insert(item, at: dest)
    }

    public func deletePage(id: UUID) {
        guard let idx = pages.firstIndex(where: { $0.id == id }) else { return }
        let removed = pages.remove(at: idx)
        removeOriginalFile(named: removed.originalFileName)
        if activePageId == id {
            activePageId = pages.indices.contains(idx) ? pages[idx].id : pages.last?.id
        }
    }

    public func clearAllDraftAfterConfirmation() {
        for p in pages {
            removeOriginalFile(named: p.originalFileName)
        }
        pages.removeAll()
        activePageId = nil
        supplementalQuestion = ""
        optionalOCRReference = ""
        includeOCRInShareText = false
        questionUndoStack.removeAll()
        cleanTemporaryExports()
    }

    // MARK: - 非破坏性渲染与无 GPS 元数据干净导出

    public func loadOriginalImage(for page: QuestionPageItem) -> UIImage? {
        let url = draftDirectory.appendingPathComponent(page.originalFileName)
        guard let data = try? Data(contentsOf: url) else { return nil }
        return UIImage(data: data)
    }

    /// 渲染经过「旋转 + 可撤销增强`（保留红笔/铅笔色彩）`」后的画布底图（未裁切前，供框选与 Pencil 叠加显示）。
    public func renderBaseCanvasImage(for page: QuestionPageItem) -> UIImage? {
        guard let raw = loadOriginalImage(for: page) else { return nil }
        let rotated = applyQuarterTurns(to: raw, turns: page.quarterTurnsClockwise)
        switch page.enhancement {
        case .original:
            return rotated
        case .softPaperClarify:
            return applySoftPaperClarifyPreservingInkColors(to: rotated)
        }
    }

    /// 渲染最终导出页图像（旋转 + 增强 + Apple Pencil 矢量笔迹合成 + 单题框选裁剪）。
    public func renderFinalCompositeImage(for page: QuestionPageItem) -> UIImage? {
        guard let base = renderBaseCanvasImage(for: page) else { return nil }
        let size = base.size
        guard size.width > 1, size.height > 1 else { return base }

        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1.0
        format.opaque = true

        let withPencil = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            UIColor.white.setFill()
            UIRectFill(CGRect(origin: .zero, size: size))
            base.draw(in: CGRect(origin: .zero, size: size))

            if let drawingData = page.pencilDrawingData,
               !drawingData.isEmpty,
               let drawing = try? PKDrawing(data: drawingData),
               !drawing.bounds.isEmpty {
                let inkImage = drawing.image(from: CGRect(origin: .zero, size: size), scale: 1.0)
                inkImage.draw(in: CGRect(origin: .zero, size: size))
            }
        }

        guard let crop = page.cropRect, let cg = withPencil.cgImage else {
            return withPencil
        }

        let pixelRect = CGRect(
            x: floor(crop.x * CGFloat(cg.width)),
            y: floor(crop.y * CGFloat(cg.height)),
            width: max(16, floor(crop.width * CGFloat(cg.width))),
            height: max(16, floor(crop.height * CGFloat(cg.height)))
        ).intersection(CGRect(x: 0, y: 0, width: cg.width, height: cg.height))

        guard !pixelRect.isEmpty, let croppedCG = cg.cropping(to: pixelRect) else {
            return withPencil
        }
        return UIImage(cgImage: croppedCG, scale: 1.0, orientation: .up)
    }

    /// 导出选中页至临时目录，并使用 `ImageIO` 仅写入纯净像素，彻底剔除 GPS、拍摄时间、设备型号等全部 EXIF 元数据。
    public func exportSanitizedSelectedImageURLs() throws -> [URL] {
        cleanTemporaryExports()
        try FileManager.default.createDirectory(at: exportDirectory, withIntermediateDirectories: true)

        let targets = selectedPagesForShare
        var urls: [URL] = []
        urls.reserveCapacity(targets.count)

        for (index, page) in targets.enumerated() {
            guard let finalImage = renderFinalCompositeImage(for: page),
                  let normalizedUp = normalizeOrientationUp(finalImage),
                  let cgImage = normalizedUp.cgImage else {
                continue
            }
            let fileName = String(format: "Saydra-Question-%02d.jpg", index + 1)
            let fileURL = exportDirectory.appendingPathComponent(fileName)

            guard let destination = CGImageDestinationCreateWithURL(
                fileURL as CFURL,
                UTType.jpeg.identifier as CFString,
                1,
                nil
            ) else {
                continue
            }
            // 仅设置压缩质量，不拷贝原图任何 EXIF / GPS / TIFF 属性字典
            let cleanProperties: [CFString: Any] = [
                kCGImageDestinationLossyCompressionQuality: 0.92
            ]
            CGImageDestinationAddImage(destination, cgImage, cleanProperties as CFDictionary)
            if CGImageDestinationFinalize(destination) {
                urls.append(fileURL)
            }
        }
        return urls
    }

    // MARK: - 可选本地 Vision 文本识别（低置信度自动标「待辨认」）

    public func recognizeActivePageTextWithVision() async -> String {
        guard let page = activePage,
              let composite = renderFinalCompositeImage(for: page),
              let cgImage = normalizeOrientationUp(composite)?.cgImage else {
            return ""
        }

        return await Task.detached(priority: .userInitiated) {
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.recognitionLanguages = ["zh-Hans", "en-US"]
            request.usesLanguageCorrection = true

            let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
            do {
                try handler.perform([request])
            } catch {
                return ""
            }

            let observations = request.results ?? []
            var lines: [String] = []
            for obs in observations {
                guard let top = obs.topCandidates(1).first else { continue }
                let str = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !str.isEmpty else { continue }
                if top.confidence < 0.55 {
                    lines.append("\(str)【待辨认】")
                } else {
                    lines.append(str)
                }
            }
            return lines.joined(separator: "\n")
        }.value
    }

    // MARK: - 内部图像处理与本地持久化

    private func prepareDirectories() {
        try? FileManager.default.createDirectory(at: draftDirectory, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutableDir = draftDirectory
        try? mutableDir.setResourceValues(values)
    }

    private func cleanTemporaryExports() {
        try? FileManager.default.removeItem(at: exportDirectory)
    }

    private func saveNormalizedOriginalJPEG(_ image: UIImage) -> String? {
        guard let up = normalizeOrientationUp(image),
              let cg = up.cgImage else { return nil }
        let fileName = "orig_\(UUID().uuidString.lowercased()).jpg"
        let destURL = draftDirectory.appendingPathComponent(fileName)
        guard let dest = CGImageDestinationCreateWithURL(destURL as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        let cleanProps: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: 0.94]
        CGImageDestinationAddImage(dest, cg, cleanProps as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }

        var resValues = URLResourceValues()
        resValues.isExcludedFromBackup = true
        var mutableFile = destURL
        try? mutableFile.setResourceValues(resValues)
        return fileName
    }

    private func removeOriginalFile(named fileName: String) {
        guard !fileName.isEmpty else { return }
        let url = draftDirectory.appendingPathComponent(fileName)
        try? FileManager.default.removeItem(at: url)
    }

    private func normalizeOrientationUp(_ image: UIImage) -> UIImage? {
        if image.imageOrientation == .up && image.cgImage != nil {
            return image
        }
        let pixelSize = CGSize(
            width: max(1, floor(image.size.width * image.scale)),
            height: max(1, floor(image.size.height * image.scale))
        )
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1.0
        format.opaque = true
        return UIGraphicsImageRenderer(size: pixelSize, format: format).image { _ in
            UIColor.white.setFill()
            UIRectFill(CGRect(origin: .zero, size: pixelSize))
            image.draw(in: CGRect(origin: .zero, size: pixelSize))
        }
    }

    private func applyQuarterTurns(to image: UIImage, turns: Int) -> UIImage {
        let normalizedTurns = ((turns % 4) + 4) % 4
        guard normalizedTurns != 0 else { return image }
        let srcSize = CGSize(
            width: max(1, floor(image.size.width * image.scale)),
            height: max(1, floor(image.size.height * image.scale))
        )
        let dstSize = (normalizedTurns % 2 == 1)
            ? CGSize(width: srcSize.height, height: srcSize.width)
            : srcSize

        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1.0
        format.opaque = true
        return UIGraphicsImageRenderer(size: dstSize, format: format).image { ctx in
            let cgCtx = ctx.cgContext
            cgCtx.translateBy(x: dstSize.width / 2, y: dstSize.height / 2)
            cgCtx.rotate(by: CGFloat(normalizedTurns) * (.pi / 2))
            image.draw(in: CGRect(
                x: -srcSize.width / 2,
                y: -srcSize.height / 2,
                width: srcSize.width,
                height: srcSize.height
            ))
        }
    }

    /// 柔和纸面提亮与阴影抑制（保留完整 RGB 饱和度，确保红笔批改痕迹与浅色铅笔草稿清晰可辨）。
    private func applySoftPaperClarifyPreservingInkColors(to image: UIImage) -> UIImage {
        guard let cg = image.cgImage else { return image }
        let input = CIImage(cgImage: cg)

        let shadowFilter = CIFilter(name: "CIHighlightShadowAdjust")
        shadowFilter?.setValue(input, forKey: kCIInputImageKey)
        shadowFilter?.setValue(0.85, forKey: "inputHighlightAmount")
        shadowFilter?.setValue(0.45, forKey: "inputShadowAmount")

        let colorFilter = CIFilter(name: "CIColorControls")
        colorFilter?.setValue(shadowFilter?.outputImage ?? input, forKey: kCIInputImageKey)
        colorFilter?.setValue(1.14, forKey: kCIInputContrastKey)
        colorFilter?.setValue(0.03, forKey: kCIInputBrightnessKey)
        colorFilter?.setValue(1.08, forKey: kCIInputSaturationKey) // 轻微增强红笔/蓝笔色彩区分度

        guard let output = colorFilter?.outputImage,
              let outCG = ciContext.createCGImage(output, from: input.extent) else {
            return image
        }
        return UIImage(cgImage: outCG, scale: 1.0, orientation: .up)
    }

    private func scheduleSave() {
        guard !isRestoring else { return }
        saveWorkItem?.cancel()
        let snapshot = PersistedDraftManifest(
            pages: pages,
            activePageId: activePageId,
            templates: templates,
            selectedTemplateId: selectedTemplateId,
            editableTemplateBody: editableTemplateBody,
            supplementalQuestion: supplementalQuestion,
            optionalOCRReference: optionalOCRReference
        )
        let targetURL = manifestURL
        saveWorkItem = Task {
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled, let data = try? JSONEncoder().encode(snapshot) else { return }
            try? data.write(to: targetURL, options: .atomic)
        }
    }

    private func restoreDraftIfPresent() {
        guard let data = try? Data(contentsOf: manifestURL),
              let decoded = try? JSONDecoder().decode(PersistedDraftManifest.self, from: data) else {
            return
        }
        isRestoring = true
        defer { isRestoring = false }

        let existingPages = decoded.pages.filter {
            FileManager.default.fileExists(atPath: draftDirectory.appendingPathComponent($0.originalFileName).path)
        }
        self.pages = existingPages
        self.activePageId = decoded.activePageId ?? existingPages.first?.id
        if !decoded.templates.isEmpty {
            self.templates = decoded.templates
        }
        self.selectedTemplateId = decoded.selectedTemplateId
        self.editableTemplateBody = decoded.editableTemplateBody
        self.supplementalQuestion = decoded.supplementalQuestion
        self.optionalOCRReference = decoded.optionalOCRReference
    }
}
