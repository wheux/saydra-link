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

    /// B14：将归一化裁剪框随图片同步顺时针旋转 90°（连续旋转 4 次精确还原）。
    public func rotated90Clockwise() -> NormalizedCropRect {
        let newX = 1.0 - (y + height)
        let newY = x
        let newW = height
        let newH = width
        return NormalizedCropRect(x: newX, y: newY, width: newW, height: newH)
    }

    public static let defaultSingleQuestionBox = NormalizedCropRect(x: 0.08, y: 0.12, width: 0.84, height: 0.72)
}

/// 页面增强模式：始终保留彩色原图，绝不二值化抹除红笔批改与铅笔演算痕迹，且随时可一键撤销切回原图。
public enum PageEnhancementMode: String, CaseIterable, Codable, Equatable, Sendable {
    case original = "原图"
    case softPaperClarify = "去阴影增强"
}

/// 单页题目模型（按页独立保存原图文件名、旋转、可撤销增强、单题裁剪框、Apple Pencil 笔迹、编辑修订号与分享勾选状态）。
/// - 向后兼容既有 `draft_manifest.json`（缺失 `editRevision` 时默认解码为 `0`）。
public struct QuestionPageItem: Identifiable, Codable, Equatable {
    public var id: UUID
    public var originalFileName: String
    public var quarterTurnsClockwise: Int
    public var enhancement: PageEnhancementMode
    public var cropRect: NormalizedCropRect?
    public var pencilDrawingData: Data?
    public var isSelectedForShare: Bool
    public var createdAt: Date
    public var editRevision: Int

    public init(
        id: UUID = UUID(),
        originalFileName: String,
        quarterTurnsClockwise: Int = 0,
        enhancement: PageEnhancementMode = .original,
        cropRect: NormalizedCropRect? = nil,
        pencilDrawingData: Data? = nil,
        isSelectedForShare: Bool = true,
        createdAt: Date = Date(),
        editRevision: Int = 0
    ) {
        self.id = id
        self.originalFileName = originalFileName
        self.quarterTurnsClockwise = ((quarterTurnsClockwise % 4) + 4) % 4
        self.enhancement = enhancement
        self.cropRect = cropRect
        self.pencilDrawingData = pencilDrawingData
        self.isSelectedForShare = isSelectedForShare
        self.createdAt = createdAt
        self.editRevision = editRevision
    }

    private enum CodingKeys: String, CodingKey {
        case id, originalFileName, quarterTurnsClockwise, enhancement
        case cropRect, pencilDrawingData, isSelectedForShare, createdAt, editRevision
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(UUID.self, forKey: .id)
        self.originalFileName = try c.decode(String.self, forKey: .originalFileName)
        let rawTurns = try c.decodeIfPresent(Int.self, forKey: .quarterTurnsClockwise) ?? 0
        self.quarterTurnsClockwise = ((rawTurns % 4) + 4) % 4
        self.enhancement = try c.decodeIfPresent(PageEnhancementMode.self, forKey: .enhancement) ?? .original
        self.cropRect = try c.decodeIfPresent(NormalizedCropRect.self, forKey: .cropRect)
        self.pencilDrawingData = try c.decodeIfPresent(Data.self, forKey: .pencilDrawingData)
        self.isSelectedForShare = try c.decodeIfPresent(Bool.self, forKey: .isSelectedForShare) ?? true
        self.createdAt = try c.decodeIfPresent(Date.self, forKey: .createdAt) ?? Date()
        self.editRevision = try c.decodeIfPresent(Int.self, forKey: .editRevision) ?? 0
    }

    public var hasEdits: Bool {
        quarterTurnsClockwise != 0 || enhancement != .original || cropRect != nil || (pencilDrawingData?.isEmpty == false)
    }
}

/// B06：去元数据批量导出结果报告，明确返回成功文件、失败页码（1-based）与预期总页数，严禁静默漏页。
public struct SanitizedExportReport: Equatable, Sendable {
    public let urls: [URL]
    public let failedPageIndices: [Int]
    public let requestedCount: Int

    public init(urls: [URL], failedPageIndices: [Int], requestedCount: Int) {
        self.urls = urls
        self.failedPageIndices = failedPageIndices
        self.requestedCount = requestedCount
    }

    public var isComplete: Bool {
        urls.count == requestedCount && failedPageIndices.isEmpty
    }
}

/// 纯无状态图像渲染与去元数据导出辅助（可安全在后台线程执行，支撑 B14 / B16）。
public enum QuestionImagePipeline {
    /// B14：将 Apple Pencil 矢量笔迹同步顺时针旋转 90°（坐标系由 `oldSize` 映射到 `(oldSize.height, oldSize.width)`）。
    public static func rotateDrawing90Clockwise(_ drawingData: Data, oldCanvasSize: CGSize) -> Data? {
        guard !drawingData.isEmpty,
              oldCanvasSize.width > 0,
              oldCanvasSize.height > 0,
              let drawing = try? PKDrawing(data: drawingData),
              !drawing.bounds.isEmpty else {
            return drawingData.isEmpty ? nil : drawingData
        }
        // (x, y) -> (H - y, x)
        let transform = CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: oldCanvasSize.height, ty: 0)
        let rotated = drawing.transformed(using: transform)
        return rotated.dataRepresentation()
    }

    public static func normalizeOrientationUp(_ image: UIImage) -> UIImage? {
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

    public static func applyQuarterTurns(to image: UIImage, turns: Int) -> UIImage {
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

    public static func applySoftPaperClarifyPreservingInkColors(to image: UIImage, ciContext: CIContext) -> UIImage {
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
        colorFilter?.setValue(1.08, forKey: kCIInputSaturationKey)

        guard let output = colorFilter?.outputImage,
              let outCG = ciContext.createCGImage(output, from: input.extent) else {
            return image
        }
        return UIImage(cgImage: outCG, scale: 1.0, orientation: .up)
    }

    public static func renderBaseCanvasImage(
        for page: QuestionPageItem,
        draftDirectory: URL,
        ciContext: CIContext
    ) -> UIImage? {
        let url = draftDirectory.appendingPathComponent(page.originalFileName)
        guard let data = try? Data(contentsOf: url),
              let raw = UIImage(data: data) else {
            return nil
        }
        let rotated = applyQuarterTurns(to: raw, turns: page.quarterTurnsClockwise)
        switch page.enhancement {
        case .original:
            return rotated
        case .softPaperClarify:
            return applySoftPaperClarifyPreservingInkColors(to: rotated, ciContext: ciContext)
        }
    }

    public static func renderFinalCompositeImage(
        for page: QuestionPageItem,
        draftDirectory: URL,
        ciContext: CIContext
    ) -> UIImage? {
        guard let base = renderBaseCanvasImage(for: page, draftDirectory: draftDirectory, ciContext: ciContext) else {
            return nil
        }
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

    public static func downscaleThumbnail(_ image: UIImage, maxDimension: CGFloat = 240) -> UIImage {
        let size = image.size
        let longest = max(size.width, size.height)
        guard longest > maxDimension, longest > 0 else { return image }
        let scale = maxDimension / longest
        let target = CGSize(width: max(1, floor(size.width * scale)), height: max(1, floor(size.height * scale)))
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1.0
        format.opaque = true
        return UIGraphicsImageRenderer(size: target, format: format).image { _ in
            UIColor.white.setFill()
            UIRectFill(CGRect(origin: .zero, size: target))
            image.draw(in: CGRect(origin: .zero, size: target))
        }
    }

    /// 离线无状态去元数据导出：逐页检查结果并记录失败页码（B06 / B16）。
    public static func exportSanitizedImages(
        pages: [QuestionPageItem],
        draftDirectory: URL,
        exportDirectory: URL,
        ciContext: CIContext
    ) throws -> SanitizedExportReport {
        try? FileManager.default.removeItem(at: exportDirectory)
        try FileManager.default.createDirectory(at: exportDirectory, withIntermediateDirectories: true)

        var urls: [URL] = []
        var failedIndices: [Int] = []
        urls.reserveCapacity(pages.count)

        for (index, page) in pages.enumerated() {
            guard let finalImage = renderFinalCompositeImage(for: page, draftDirectory: draftDirectory, ciContext: ciContext),
                  let normalizedUp = normalizeOrientationUp(finalImage),
                  let cgImage = normalizedUp.cgImage else {
                failedIndices.append(index + 1)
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
                failedIndices.append(index + 1)
                continue
            }
            let cleanProperties: [CFString: Any] = [
                kCGImageDestinationLossyCompressionQuality: 0.92
            ]
            CGImageDestinationAddImage(destination, cgImage, cleanProperties as CFDictionary)
            if CGImageDestinationFinalize(destination) {
                urls.append(fileURL)
            } else {
                failedIndices.append(index + 1)
            }
        }
        return SanitizedExportReport(urls: urls, failedPageIndices: failedIndices, requestedCount: pages.count)
    }
}

/// App 级持有的拍题与分享草稿仓库：
/// - 无需电脑、无需登录、无需局域网授权即可完整运作；
/// - 本地临时/缓存目录自动标记 `isExcludedFromBackup = true`（不进云备份）；
/// - B06 导出完整性报告、B13 清空代际追踪、B14 旋转同步保持裁剪与笔迹、B15 分享编辑文本持久化与退后台同步落盘、B16 缓存与异步导出。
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
        var includeOCRInShareText: Bool?
        var customSharePreviewText: String?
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
    @Published public var includeOCRInShareText: Bool = false {
        didSet { scheduleSave() }
    }
    /// B15：持久化分享确认弹窗内用户手动微调后的最终文本，关闭弹窗或退后台重开不丢失。
    @Published public var customSharePreviewText: String? {
        didSet { scheduleSave() }
    }
    @Published public private(set) var questionUndoStack: [String] = []
    @Published public var statusBannerMessage: String?

    /// B13：每次清空全部草稿自增，供异步 OCR 回调校验草稿代际。
    public private(set) var draftEpoch: UInt64 = 0

    private let draftDirectory: URL
    private let exportDirectory: URL
    private let manifestURL: URL
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private let baseCanvasCache = NSCache<NSString, UIImage>()
    private let thumbnailCache = NSCache<NSString, UIImage>()
    private var saveWorkItem: Task<Void, Never>?
    private var isRestoring = false

    public init(draftDirectory: URL? = nil, exportDirectory: URL? = nil) {
        let baseTmp = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        self.draftDirectory = draftDirectory ?? baseTmp.appendingPathComponent("SaydraQuestionDraft", isDirectory: true)
        self.exportDirectory = exportDirectory ?? FileManager.default.temporaryDirectory.appendingPathComponent("SaydraShareCleanExports", isDirectory: true)
        self.manifestURL = self.draftDirectory.appendingPathComponent("draft_manifest.json")

        self.baseCanvasCache.countLimit = 8
        self.thumbnailCache.countLimit = 32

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

    /// 分享弹窗应显示的最终文本：若有用户持久化的手改文本则优先恢复，否则返回自动组合文本。
    public var effectiveSharePreviewText: String {
        if let custom = customSharePreviewText {
            return custom
        }
        return composedShareQuestionText
    }

    // MARK: - 页面增删改查与排序

    /// 追加图片或替换指定页；若 `replacePageId != nil` 且传入多张图，仅用首张替换目标页并返回剩余未处理的图片供调用方提示是否追加（B17）。
    @discardableResult
    public func appendImages(_ images: [UIImage], replacePageId: UUID? = nil) -> [UIImage] {
        guard !images.isEmpty else { return [] }
        prepareDirectories()

        if let replaceId = replacePageId,
           let idx = pages.firstIndex(where: { $0.id == replaceId }),
           let first = images.first,
           let fileName = saveNormalizedOriginalJPEG(first) {
            removeOriginalFile(named: pages[idx].originalFileName)
            let nextRevision = pages[idx].editRevision + 1
            pages[idx] = QuestionPageItem(
                id: replaceId,
                originalFileName: fileName,
                isSelectedForShare: pages[idx].isSelectedForShare,
                editRevision: nextRevision
            )
            invalidateCaches()
            activePageId = replaceId
            return Array(images.dropFirst())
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
        return []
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

    /// B14：顺时针旋转 90° 时同步对单题裁剪框和 Apple Pencil 矢量笔迹执行精确 90° 几何变换，绝不丢弃裁剪框或导致笔迹错位。
    public func rotateActivePageClockwise() {
        guard let idx = activePageIndex else { return }
        let oldPage = pages[idx]
        let oldCanvasSize = currentCanvasPixelSize(for: oldPage)

        var updated = oldPage
        updated.quarterTurnsClockwise = (oldPage.quarterTurnsClockwise + 1) % 4
        if let crop = oldPage.cropRect {
            updated.cropRect = crop.rotated90Clockwise()
        }
        if let drawingData = oldPage.pencilDrawingData,
           let oldCanvasSize,
           let rotatedDrawing = QuestionImagePipeline.rotateDrawing90Clockwise(drawingData, oldCanvasSize: oldCanvasSize) {
            updated.pencilDrawingData = rotatedDrawing
        }
        updated.editRevision += 1
        pages[idx] = updated
        invalidateCaches()
    }

    public func setActivePageEnhancement(_ mode: PageEnhancementMode) {
        guard let idx = activePageIndex else { return }
        guard pages[idx].enhancement != mode else { return }
        pages[idx].enhancement = mode
        pages[idx].editRevision += 1
        invalidateCaches()
    }

    public func toggleActivePageCropBox() {
        guard let idx = activePageIndex else { return }
        if pages[idx].cropRect == nil {
            pages[idx].cropRect = .defaultSingleQuestionBox
        } else {
            pages[idx].cropRect = nil
        }
        pages[idx].editRevision += 1
        invalidateCaches()
    }

    public func updateActivePageCropBox(_ rect: NormalizedCropRect?) {
        guard let idx = activePageIndex else { return }
        pages[idx].cropRect = rect
        pages[idx].editRevision += 1
        invalidateThumbnailCache()
    }

    public func updateActivePagePencilDrawing(_ data: Data?) {
        guard let idx = activePageIndex else { return }
        pages[idx].pencilDrawingData = data
        pages[idx].editRevision += 1
        invalidateThumbnailCache()
    }

    public func revertActivePageToOriginal() {
        guard let idx = activePageIndex else { return }
        pages[idx].quarterTurnsClockwise = 0
        pages[idx].enhancement = .original
        pages[idx].cropRect = nil
        pages[idx].pencilDrawingData = nil
        pages[idx].editRevision += 1
        invalidateCaches()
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
        invalidateCaches()
        if activePageId == id {
            activePageId = pages.indices.contains(idx) ? pages[idx].id : pages.last?.id
        }
    }

    public func clearAllDraftAfterConfirmation() {
        draftEpoch &+= 1
        for p in pages {
            removeOriginalFile(named: p.originalFileName)
        }
        pages.removeAll()
        activePageId = nil
        supplementalQuestion = ""
        optionalOCRReference = ""
        includeOCRInShareText = false
        customSharePreviewText = nil
        questionUndoStack.removeAll()
        invalidateCaches()
        cleanTemporaryExports()
        flushSaveNow()
    }

    /// B15：App 进后台前立即同步落盘。
    public func flushSaveNow() {
        guard !isRestoring else { return }
        saveWorkItem?.cancel()
        saveWorkItem = nil
        let snapshot = makePersistedManifest()
        if let data = try? JSONEncoder().encode(snapshot) {
            try? data.write(to: manifestURL, options: .atomic)
        }
    }

    // MARK: - 非破坏性缓存渲染与无 GPS 元数据干净导出（B06 / B16）

    public func loadOriginalImage(for page: QuestionPageItem) -> UIImage? {
        let url = draftDirectory.appendingPathComponent(page.originalFileName)
        guard let data = try? Data(contentsOf: url) else { return nil }
        return UIImage(data: data)
    }

    /// 获取当前旋转态对应的像素尺寸（轻量读取 ImageIO 头部，供 B14 精确坐标变换）。
    public func currentCanvasPixelSize(for page: QuestionPageItem) -> CGSize? {
        let url = draftDirectory.appendingPathComponent(page.originalFileName)
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let pw = props[kCGImagePropertyPixelWidth] as? CGFloat,
              let ph = props[kCGImagePropertyPixelHeight] as? CGFloat,
              pw > 0, ph > 0 else {
            return renderBaseCanvasImage(for: page)?.size
        }
        if page.quarterTurnsClockwise % 2 == 1 {
            return CGSize(width: ph, height: pw)
        }
        return CGSize(width: pw, height: ph)
    }

    /// B16：带内存缓存的底图渲染（仅当页面旋转/增强/原图变更时重新计算，避免 SwiftUI 每次刷新卡顿）。
    public func renderBaseCanvasImage(for page: QuestionPageItem) -> UIImage? {
        let cacheKey = "\(page.id.uuidString)_\(page.originalFileName)_t\(page.quarterTurnsClockwise)_e\(page.enhancement.rawValue)" as NSString
        if let cached = baseCanvasCache.object(forKey: cacheKey) {
            return cached
        }
        guard let rendered = QuestionImagePipeline.renderBaseCanvasImage(
            for: page,
            draftDirectory: draftDirectory,
            ciContext: ciContext
        ) else {
            return nil
        }
        baseCanvasCache.setObject(rendered, forKey: cacheKey)
        return rendered
    }

    /// B16：带缓存的降采样缩略图渲染（避免底部缩略图条每次重绘全尺寸合成）。
    public func renderThumbnailImage(for page: QuestionPageItem) -> UIImage? {
        let cacheKey = "thumb_\(page.id.uuidString)_r\(page.editRevision)" as NSString
        if let cached = thumbnailCache.object(forKey: cacheKey) {
            return cached
        }
        guard let full = renderFinalCompositeImage(for: page) else { return nil }
        let thumb = QuestionImagePipeline.downscaleThumbnail(full, maxDimension: 260)
        thumbnailCache.setObject(thumb, forKey: cacheKey)
        return thumb
    }

    /// 渲染最终导出页图像（旋转 + 增强 + Apple Pencil 矢量笔迹合成 + 单题框选裁剪）。
    public func renderFinalCompositeImage(for page: QuestionPageItem) -> UIImage? {
        QuestionImagePipeline.renderFinalCompositeImage(
            for: page,
            draftDirectory: draftDirectory,
            ciContext: ciContext
        )
    }

    /// B06：同步导出并返回完整性报告（列出失败页码，绝不静默漏页）。
    public func exportSanitizedSelectedImageReport() throws -> SanitizedExportReport {
        try QuestionImagePipeline.exportSanitizedImages(
            pages: selectedPagesForShare,
            draftDirectory: draftDirectory,
            exportDirectory: exportDirectory,
            ciContext: ciContext
        )
    }

    /// B06 & B16：后台线程异步批量导出无元数据副本，避免多页大图阻塞主线程。
    public func exportSanitizedSelectedImageReportAsync() async throws -> SanitizedExportReport {
        let targets = selectedPagesForShare
        let draftDir = draftDirectory
        let exportDir = exportDirectory
        return try await Task.detached(priority: .userInitiated) {
            let localCI = CIContext(options: [.useSoftwareRenderer: false])
            return try QuestionImagePipeline.exportSanitizedImages(
                pages: targets,
                draftDirectory: draftDir,
                exportDirectory: exportDir,
                ciContext: localCI
            )
        }.value
    }

    /// 兼容旧接口：返回成功导出的无元数据图片 URL 列表。
    public func exportSanitizedSelectedImageURLs() throws -> [URL] {
        try exportSanitizedSelectedImageReport().urls
    }

    // MARK: - 可选本地 Vision 文本识别（低置信度自动标「待辨认」）

    public func recognizePageTextWithVision(for page: QuestionPageItem) async -> String {
        guard let composite = renderFinalCompositeImage(for: page),
              let cgImage = QuestionImagePipeline.normalizeOrientationUp(composite)?.cgImage else {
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

    public func recognizeActivePageTextWithVision() async -> String {
        guard let page = activePage else { return "" }
        return await recognizePageTextWithVision(for: page)
    }

    // MARK: - 内部缓存与本地持久化

    private func invalidateCaches() {
        baseCanvasCache.removeAllObjects()
        thumbnailCache.removeAllObjects()
    }

    private func invalidateThumbnailCache() {
        thumbnailCache.removeAllObjects()
    }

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
        guard let up = QuestionImagePipeline.normalizeOrientationUp(image),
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

    private func makePersistedManifest() -> PersistedDraftManifest {
        PersistedDraftManifest(
            pages: pages,
            activePageId: activePageId,
            templates: templates,
            selectedTemplateId: selectedTemplateId,
            editableTemplateBody: editableTemplateBody,
            supplementalQuestion: supplementalQuestion,
            optionalOCRReference: optionalOCRReference,
            includeOCRInShareText: includeOCRInShareText,
            customSharePreviewText: customSharePreviewText
        )
    }

    private func scheduleSave() {
        guard !isRestoring else { return }
        saveWorkItem?.cancel()
        let snapshot = makePersistedManifest()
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
        self.includeOCRInShareText = decoded.includeOCRInShareText ?? false
        self.customSharePreviewText = decoded.customSharePreviewText
    }
}
