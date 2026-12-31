import PhotosUI
import SaydraLinkCore
import SwiftUI
import UniformTypeIdentifiers

/// 首要交付工作区：「拍题 → 框选/Pencil 标注 → 补充问题 → 预览并分享给 Orca / ChatGPT」。
/// - 完全离线可用，不依赖电脑配对、登录或局域网权限；
/// - 修复 A2（整框点击聚焦、文本聚焦自动关闭 Pencil 批注、离页释放 FirstResponder）；
/// - 修复 A4（1.0x 不拦截外层滚动、切页/复位同步归零手势基线）、B06（缺页拦截与取消诚实反馈）、B13（OCR 请求绑定页/修订号/清空代际）、B17（重拍多页询问追加）。
public struct CaptureWorkspaceView: View {
    private enum CaptureFieldFocus: Hashable {
        case templateBody
        case supplementalQuestion
        case ocrReference
    }

    private struct OCRBindingToken: Equatable {
        let requestId: UUID
        let draftEpoch: UInt64
        let pageId: UUID
        let editRevision: Int
    }

    @ObservedObject var store: QuestionCaptureStore
    @ObservedObject var lanManager: LanConnectionManager
    @ObservedObject var micController: SystemMicController
    @StateObject private var speechDictator: LocalSpeechDictator
    let isActiveTab: Bool

    @FocusState private var focusedField: CaptureFieldFocus?

    @State private var showDocumentScanner = false
    @State private var showColorCamera = false
    @State private var replaceTargetPageId: UUID?
    @State private var pendingExtraRetakeImages: [UIImage] = []
    @State private var showExtraRetakePagesAlert = false

    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var showFileImporter = false
    @State private var showClearConfirmation = false
    @State private var showSharePreviewModal = false
    @State private var showPCOCRConfirmAlert = false
    @State private var isEditingTemplateBody = false
    @State private var isEditingPencilInk = false
    @State private var allowFingerInk = false
    @State private var zoomScale: CGFloat = 1.0
    @State private var panOffset: CGSize = .zero
    @State private var viewportResetCounter: Int = 0

    @State private var isRunningVisionOCR = false
    @State private var isRunningPCOCR = false
    @State private var latestOCRToken: OCRBindingToken?
    @State private var quickShareItems: [Any]?
    @State private var isPreparingQuickShare = false

    private let pairingOCRService = PairingAndOCRService()

    public init(
        store: QuestionCaptureStore,
        lanManager: LanConnectionManager,
        micController: SystemMicController,
        audioArbiter: AudioCaptureArbiter? = nil,
        isActiveTab: Bool = true
    ) {
        self.store = store
        self.lanManager = lanManager
        self.micController = micController
        self._speechDictator = StateObject(wrappedValue: LocalSpeechDictator(arbiter: audioArbiter))
        self.isActiveTab = isActiveTab
    }

    public var body: some View {
        GeometryReader { geo in
            let isWideLayout = geo.size.width >= 760
            Group {
                if isWideLayout {
                    HStack(spacing: 16) {
                        previewAndThumbnailColumn
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                        questionAndShareColumn
                            .frame(width: min(400, max(320, geo.size.width * 0.36)))
                    }
                    .padding(16)
                } else {
                    ScrollView {
                        VStack(spacing: 16) {
                            previewAndThumbnailColumn
                                .frame(minHeight: 440)
                            questionAndShareColumn
                        }
                        .padding(14)
                    }
                    .scrollDismissesKeyboard(.interactively)
                }
            }
        }
        .background(SaydraTheme.canvasBackground.ignoresSafeArea())
        // A2：文本框获焦时自动关闭 PencilKit 批注，杜绝画布反抢键盘焦点
        .onChange(of: focusedField) { _, newFocus in
            if newFocus != nil && isEditingPencilInk {
                isEditingPencilInk = false
            }
        }
        // A2：离开拍题标签页时自动退出 PencilKit 与输入焦点，防止跨标签抢焦点
        .onChange(of: isActiveTab) { _, active in
            if !active {
                isEditingPencilInk = false
                focusedField = nil
            }
        }
        .sheet(isPresented: $showDocumentScanner) {
            DocumentCameraScannerSheet(
                onScannedImages: { imgs in
                    let target = replaceTargetPageId
                    replaceTargetPageId = nil
                    showDocumentScanner = false
                    handleCapturedImages(imgs, replaceTargetId: target)
                },
                onCancel: {
                    replaceTargetPageId = nil
                    showDocumentScanner = false
                },
                onError: { msg in
                    replaceTargetPageId = nil
                    showDocumentScanner = false
                    store.statusBannerMessage = "文档相机出错：\(msg)"
                }
            )
            .ignoresSafeArea()
        }
        .sheet(isPresented: $showColorCamera) {
            ColorCameraPickerSheet(
                onCaptured: { img in
                    let target = replaceTargetPageId
                    replaceTargetPageId = nil
                    showColorCamera = false
                    handleCapturedImages([img], replaceTargetId: target)
                },
                onCancel: {
                    replaceTargetPageId = nil
                    showColorCamera = false
                }
            )
            .ignoresSafeArea()
        }
        .sheet(isPresented: $showSharePreviewModal) {
            SharePreviewModalView(store: store)
        }
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.image],
            allowsMultipleSelection: true
        ) { result in
            handleImportedFiles(result)
        }
        .onChange(of: selectedPhotoItems) { _, newItems in
            guard !newItems.isEmpty else { return }
            Task {
                await loadPickedPhotos(newItems)
                selectedPhotoItems.removeAll()
            }
        }
        .alert("重拍扫描到多张页面", isPresented: $showExtraRetakePagesAlert) {
            Button("追加剩余 \(pendingExtraRetakeImages.count) 页到末尾") {
                let extras = pendingExtraRetakeImages
                pendingExtraRetakeImages.removeAll()
                store.appendImages(extras)
                store.statusBannerMessage = "已替换目标页，并追加了其余 \(extras.count) 页"
            }
            Button("仅保留已替换的当前页", role: .cancel) {
                pendingExtraRetakeImages.removeAll()
            }
        } message: {
            Text("已用第 1 张替换当前页。本次扫描还多出 \(pendingExtraRetakeImages.count) 张图片，是否将其追加到题目草稿末尾？")
        }
        .confirmationDialog(
            "确定要清空当前拍题图片与未发送的问题草稿吗？",
            isPresented: $showClearConfirmation,
            titleVisibility: .visible
        ) {
            Button("清空全部草稿", role: .destructive) {
                latestOCRToken = nil
                store.clearAllDraftAfterConfirmation()
                resetViewport()
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("清空后本地临时图片将被删除。")
        }
        .alert("使用电脑端公式识别？", isPresented: $showPCOCRConfirmAlert) {
            Button("发送当前页识别") {
                Task { await runOptionalPCFormulaOCR() }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("将把当前选中页图片经局域网加密通道发送给已配对电脑所配置的多模态识别服务（单页上限 12 MiB），仅在 iPad 预览识别文字，不会在电脑端自动粘贴。")
        }
    }

    // MARK: - 左侧：图片预览、单题框选、Pencil 标注与多页缩略图

    private var previewAndThumbnailColumn: some View {
        VStack(spacing: 12) {
            previewHeaderBar
            mainCanvasArea
            pageEditToolbar
            thumbnailStripBar
        }
        .padding(14)
        .background(SaydraTheme.cardBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(SaydraTheme.subtleBorder, lineWidth: 1)
        )
    }

    private var previewHeaderBar: some View {
        HStack(spacing: 10) {
            if let idx = store.activePageIndex, !store.pages.isEmpty {
                Label("第 \(idx + 1) 页 / 共 \(store.pages.count) 页", systemImage: "doc.viewfinder")
                    .font(.headline)
                Text("已勾选 \(store.selectedPagesForShare.count) 页用于分享")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Label("拍题工作区（离线可用）", systemImage: "camera.viewfinder")
                    .font(.headline)
            }
            Spacer()
            if !store.pages.isEmpty {
                Button(role: .destructive) {
                    showClearConfirmation = true
                } label: {
                    Label("清空", systemImage: "trash")
                        .font(.subheadline)
                }
                .buttonStyle(.bordered)
            }
        }
    }

    @ViewBuilder
    private var mainCanvasArea: some View {
        if let page = store.activePage, let canvasImage = store.renderBaseCanvasImage(for: page) {
            InteractiveQuestionCanvas(
                page: page,
                baseImage: canvasImage,
                isWorkspaceActive: isActiveTab,
                viewportResetCounter: viewportResetCounter,
                isEditingInk: $isEditingPencilInk,
                allowFingerInk: $allowFingerInk,
                zoomScale: $zoomScale,
                panOffset: $panOffset,
                onUpdateCrop: { rect in store.updateActivePageCropBox(rect) },
                onUpdateInk: { data in store.updateActivePagePencilDrawing(data) }
            )
            .frame(maxWidth: .infinity, minHeight: 280, maxHeight: .infinity)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        } else {
            emptyCaptureDropZone
                .frame(maxWidth: .infinity, minHeight: 280, maxHeight: .infinity)
        }
    }

    private var emptyCaptureDropZone: some View {
        VStack(spacing: 16) {
            Image(systemName: "doc.text.viewfinder")
                .font(.system(size: 46))
                .foregroundStyle(SaydraTheme.primaryAccent)
            Text("拍摄试卷或导入错题截图（完整保留红笔与铅笔痕迹）")
                .font(.headline)
                .multilineTextAlignment(.center)
            Text("无需连接电脑或开启局域网权限。支持多页连续扫描、单题框选、Apple Pencil 圈注及拖入另一侧分屏图片。")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 460)

            WrapHStackButtons
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(style: StrokeStyle(lineWidth: 1.5, dash: [7, 5]))
                .foregroundStyle(SaydraTheme.primaryAccent.opacity(0.45))
        )
        .dropDestination(for: Data.self) { items, _ in
            let imgs = items.compactMap { UIImage(data: $0) }
            guard !imgs.isEmpty else { return false }
            store.appendImages(imgs)
            return true
        }
    }

    private var WrapHStackButtons: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) { captureSourceButtons }
            VStack(spacing: 8) {
                HStack(spacing: 10) { primaryCameraButtons }
                HStack(spacing: 10) { secondaryImportButtons }
            }
        }
    }

    @ViewBuilder
    private var captureSourceButtons: some View {
        primaryCameraButtons
        secondaryImportButtons
    }

    @ViewBuilder
    private var primaryCameraButtons: some View {
        Button {
            replaceTargetPageId = nil
            if DocumentCameraScannerSheet.isSupportedOnDevice {
                showDocumentScanner = true
            } else {
                store.statusBannerMessage = "当前环境不支持文档相机，请使用相册或文件导入"
            }
        } label: {
            Label("多页文档扫描", systemImage: "doc.viewfinder.fill")
        }
        .buttonStyle(SaydraPrimaryButtonStyle())

        if ColorCameraPickerSheet.isCameraAvailable {
            Button {
                replaceTargetPageId = nil
                showColorCamera = true
            } label: {
                Label("彩色原图拍照", systemImage: "camera")
            }
            .buttonStyle(.bordered)
        }
    }

    @ViewBuilder
    private var secondaryImportButtons: some View {
        PhotosPicker(selection: $selectedPhotoItems, maxSelectionCount: 12, matching: .images) {
            Label("相册选图", systemImage: "photo.on.rectangle")
        }
        .buttonStyle(.bordered)

        Button {
            showFileImporter = true
        } label: {
            Label("文件导入", systemImage: "folder")
        }
        .buttonStyle(.bordered)

        Button {
            pasteImagesFromClipboard()
        } label: {
            Label("粘贴截图", systemImage: "doc.on.clipboard")
        }
        .buttonStyle(.bordered)
    }

    @ViewBuilder
    private var pageEditToolbar: some View {
        if let page = store.activePage {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(PageEnhancementMode.allCases, id: \.self) { mode in
                        Button {
                            store.setActivePageEnhancement(mode)
                        } label: {
                            Text(mode.rawValue)
                                .font(.subheadline.weight(page.enhancement == mode ? .semibold : .regular))
                        }
                        .buttonStyle(.bordered)
                        .tint(page.enhancement == mode ? SaydraTheme.primaryAccent : .secondary)
                    }

                    Button {
                        isEditingPencilInk = false
                        store.toggleActivePageCropBox()
                    } label: {
                        Label(page.cropRect == nil ? "裁剪单题" : "取消裁剪", systemImage: "crop")
                    }
                    .buttonStyle(.bordered)
                    .tint(page.cropRect != nil ? SaydraTheme.primaryAccent : .secondary)

                    Button {
                        focusedField = nil
                        isEditingPencilInk.toggle()
                    } label: {
                        Label(isEditingPencilInk ? "完成批注" : "Pencil 圈注", systemImage: "pencil.tip.crop.circle")
                    }
                    .buttonStyle(.bordered)
                    .tint(isEditingPencilInk ? SaydraTheme.primaryAccent : .secondary)

                    if isEditingPencilInk {
                        Toggle("允许手指画线", isOn: $allowFingerInk)
                            .toggleStyle(.button)
                            .font(.caption)
                    }

                    Button {
                        store.rotateActivePageClockwise()
                        resetViewport()
                    } label: {
                        Label("旋转", systemImage: "rotate.right")
                    }
                    .buttonStyle(.bordered)

                    if zoomScale != 1.0 || panOffset != .zero {
                        Button("复位视图") {
                            resetViewport()
                        }
                        .buttonStyle(.bordered)
                    }

                    if page.hasEdits {
                        Button("撤销本页修改") {
                            store.revertActivePageToOriginal()
                            resetViewport()
                        }
                        .buttonStyle(.bordered)
                    }
                }
                .padding(.vertical, 2)
            }
        }
    }

    private var thumbnailStripBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(Array(store.pages.enumerated()), id: \.element.id) { index, page in
                    ThumbnailPageCell(
                        index: index,
                        totalCount: store.pages.count,
                        page: page,
                        isActive: store.activePage?.id == page.id,
                        thumbnail: store.renderThumbnailImage(for: page),
                        onSelect: {
                            store.activePageId = page.id
                            resetViewport()
                        },
                        onToggleCheck: { store.toggleShareSelection(for: page.id) },
                        onMoveLeft: { store.movePage(id: page.id, delta: -1) },
                        onMoveRight: { store.movePage(id: page.id, delta: 1) },
                        onRetake: {
                            replaceTargetPageId = page.id
                            if DocumentCameraScannerSheet.isSupportedOnDevice {
                                showDocumentScanner = true
                            } else if ColorCameraPickerSheet.isCameraAvailable {
                                showColorCamera = true
                            }
                        },
                        onDelete: { store.deletePage(id: page.id) }
                    )
                }

                if !store.pages.isEmpty {
                    Menu {
                        Button {
                            replaceTargetPageId = nil
                            showDocumentScanner = true
                        } label: {
                            Label("继续扫描新页", systemImage: "doc.viewfinder")
                        }
                        if ColorCameraPickerSheet.isCameraAvailable {
                            Button {
                                replaceTargetPageId = nil
                                showColorCamera = true
                            } label: {
                                Label("彩色相机加拍", systemImage: "camera")
                            }
                        }
                        Button {
                            showFileImporter = true
                        } label: {
                            Label("从文件导入", systemImage: "folder")
                        }
                        Button {
                            pasteImagesFromClipboard()
                        } label: {
                            Label("从剪贴板粘贴", systemImage: "doc.on.clipboard")
                        }
                    } label: {
                        VStack(spacing: 4) {
                            Image(systemName: "plus")
                                .font(.title3.weight(.semibold))
                            Text("加页")
                                .font(.caption2)
                        }
                        .frame(width: 64, height: 76)
                        .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 10))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10)
                                .stroke(SaydraTheme.subtleBorder, lineWidth: 1)
                        )
                    }
                    .accessibilityLabel("添加更多题目页")

                    PhotosPicker(selection: $selectedPhotoItems, maxSelectionCount: 12, matching: .images) {
                        VStack(spacing: 4) {
                            Image(systemName: "photo.badge.plus")
                                .font(.title3)
                            Text("相册")
                                .font(.caption2)
                        }
                        .frame(width: 64, height: 76)
                        .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 10))
                    }
                }
            }
            .padding(.vertical, 2)
        }
    }

    // MARK: - 右侧：想问什么、学习模板、补充口述、可选 OCR 与预览分享

    private var questionAndShareColumn: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("想问什么")
                .font(.title3.bold())

            templatePickerSection
            supplementalInputSection
            optionalOCRSection

            if let msg = speechDictator.statusMessage ?? store.statusBannerMessage {
                Text(msg)
                    .font(.caption)
                    .foregroundStyle(SaydraTheme.primaryAccent)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 8))
            }

            Spacer(minLength: 4)
            primaryActionButtons
        }
        .padding(16)
        .background(SaydraTheme.cardBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(SaydraTheme.subtleBorder, lineWidth: 1)
        )
    }

    private var templatePickerSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Menu {
                    ForEach(store.templates) { tpl in
                        Button {
                            store.selectTemplate(id: tpl.id)
                        } label: {
                            HStack {
                                Text(tpl.title)
                                if tpl.id == store.selectedTemplateId {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                    }
                } label: {
                    HStack {
                        Text(store.templates.first(where: { $0.id == store.selectedTemplateId })?.title ?? "检查我的过程")
                            .font(.subheadline.weight(.semibold))
                        Image(systemName: "chevron.down")
                            .font(.caption)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 10))
                }

                Spacer()

                Button(isEditingTemplateBody ? "收起模板" : "编辑模板") {
                    isEditingTemplateBody.toggle()
                }
                .font(.caption)
                .buttonStyle(.bordered)
            }

            if isEditingTemplateBody {
                TextEditor(text: $store.editableTemplateBody)
                    .font(.footnote)
                    .focused($focusedField, equals: .templateBody)
                    .frame(minHeight: 78, maxHeight: 110)
                    .padding(6)
                    .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 10))

                HStack {
                    Button("保存为模板默认") {
                        store.saveEditedTemplateBodyToCurrent()
                    }
                    .font(.caption)
                    .buttonStyle(.bordered)

                    Button("恢复初始文案") {
                        store.resetCurrentTemplateToDefault()
                    }
                    .font(.caption)
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                }
            } else {
                Text(store.editableTemplateBody)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(3)
            }
        }
    }

    private var supplementalInputSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("补充问题（支持键盘听写或分段口述）")
                .font(.subheadline.weight(.medium))

            // A2：整框可点获焦容器，点击框内任何区域均自动退出 Pencil 批注并唤起键盘
            ZStack(alignment: .topLeading) {
                TextField(
                    "例如：第二问，为什么受力分析不能漏掉静摩擦力？",
                    text: $store.supplementalQuestion,
                    axis: .vertical
                )
                .lineLimit(4...8)
                .textFieldStyle(.plain)
                .focused($focusedField, equals: .supplementalQuestion)
                .frame(maxWidth: .infinity, minHeight: 82, alignment: .topLeading)
            }
            .padding(10)
            .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 10))
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .stroke(focusedField == .supplementalQuestion ? SaydraTheme.primaryAccent : Color.clear, lineWidth: 1.5)
            )
            .contentShape(Rectangle())
            .onTapGesture {
                isEditingPencilInk = false
                focusedField = .supplementalQuestion
            }

            if (speechDictator.isListening || speechDictator.isFinalizingTail) && !speechDictator.liveTranscript.isEmpty {
                Text("实时口述：\(speechDictator.liveTranscript)")
                    .font(.caption)
                    .foregroundStyle(SaydraTheme.primaryAccent)
            }

            HStack(spacing: 8) {
                Button {
                    isEditingPencilInk = false
                    Task {
                        await speechDictator.toggleSegmentDictation(
                            isSystemMicOccupying: micController.isOccupyingMicrophone
                        ) { segment in
                            store.appendDictatedQuestionSegment(segment)
                        }
                    }
                } label: {
                    Label(
                        speechDictator.isListening
                            ? "完成本段"
                            : (speechDictator.isFinalizingTail ? "收尾中…" : "追加口述"),
                        systemImage: speechDictator.isListening ? "stop.circle.fill" : "mic.badge.plus"
                    )
                }
                .buttonStyle(.bordered)
                .tint(speechDictator.isListening ? .red : SaydraTheme.primaryAccent)

                Button {
                    store.undoLastQuestionAppend()
                } label: {
                    Label("撤销", systemImage: "arrow.uturn.backward")
                }
                .buttonStyle(.bordered)
                .disabled(store.questionUndoStack.isEmpty)

                if !store.supplementalQuestion.isEmpty {
                    Button("清空补充") {
                        store.clearSupplementalQuestionWithUndo()
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
            }
        }
    }

    @ViewBuilder
    private var optionalOCRSection: some View {
        if store.activePage != nil {
            DisclosureGroup("可选文字提取（不替代原图公式与手写）") {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        Button {
                            Task { await runLocalVisionOCR() }
                        } label: {
                            Label(isRunningVisionOCR ? "识别中…" : "本机识字", systemImage: "text.viewfinder")
                        }
                        .buttonStyle(.bordered)
                        .disabled(isRunningVisionOCR)

                        if lanManager.phase.isConnected, lanManager.helloState?.ocrReady == true {
                            Button {
                                showPCOCRConfirmAlert = true
                            } label: {
                                Label(isRunningPCOCR ? "请求电脑中…" : "电脑识公式", systemImage: "function")
                            }
                            .buttonStyle(.bordered)
                            .disabled(isRunningPCOCR)
                        }
                    }

                    if !store.optionalOCRReference.isEmpty {
                        TextEditor(text: $store.optionalOCRReference)
                            .font(.caption)
                            .focused($focusedField, equals: .ocrReference)
                            .frame(minHeight: 72, maxHeight: 120)
                            .padding(6)
                            .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 8))

                        Toggle("附在分享问题末尾作为可编辑参考", isOn: $store.includeOCRInShareText)
                            .font(.caption)
                    }
                }
                .padding(.top, 6)
            }
            .font(.footnote)
        }
    }

    private var primaryActionButtons: some View {
        VStack(spacing: 10) {
            Button {
                isEditingPencilInk = false
                focusedField = nil
                showSharePreviewModal = true
            } label: {
                Label("预览并分享（Orca / ChatGPT）", systemImage: "square.and.arrow.up")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(SaydraPrimaryButtonStyle())
            .keyboardShortcut(.return, modifiers: [.command])
            .disabled(store.selectedPagesForShare.isEmpty && store.composedShareQuestionText.isEmpty)

            HStack(spacing: 10) {
                Button {
                    UIPasteboard.general.string = store.effectiveSharePreviewText
                    store.statusBannerMessage = "已复制完整问题文本，可粘贴至任意对话窗口"
                } label: {
                    Label("复制问题", systemImage: "doc.on.doc")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(store.effectiveSharePreviewText.isEmpty)

                if !store.selectedPagesForShare.isEmpty {
                    Button {
                        Task { await copyQuestionAndQuickShareImagesOnly() }
                    } label: {
                        Label(
                            isPreparingQuickShare ? "正在打包图片…" : "复制问题＋只传图",
                            systemImage: "photo.on.rectangle.angled"
                        )
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .disabled(isPreparingQuickShare)
                    .background(
                        AnchoredShareTriggerView(pendingItemsToShare: $quickShareItems) { completed in
                            store.statusBannerMessage = completed
                                ? "问题已在剪贴板且图片已移交系统分享，请在目标 App 打开后粘贴并确认发送"
                                : "已取消图片分享（问题文本已保留在剪贴板，原稿完整保留）"
                        }
                    )
                }
            }
        }
    }

    // MARK: - 辅助动作

    private func resetViewport() {
        zoomScale = 1.0
        panOffset = .zero
        viewportResetCounter &+= 1
    }

    private func handleCapturedImages(_ images: [UIImage], replaceTargetId: UUID?) {
        let remaining = store.appendImages(images, replacePageId: replaceTargetId)
        if replaceTargetId != nil && !remaining.isEmpty {
            // B17：重拍返回多页时不再静默丢弃剩余页面，明确询问用户是否追加
            pendingExtraRetakeImages = remaining
            showExtraRetakePagesAlert = true
        }
    }

    private func pasteImagesFromClipboard() {
        if let imgs = UIPasteboard.general.images, !imgs.isEmpty {
            store.appendImages(imgs)
            store.statusBannerMessage = "已从剪贴板导入 \(imgs.count) 张图片"
        } else if let single = UIPasteboard.general.image {
            store.appendImages([single])
            store.statusBannerMessage = "已从剪贴板导入截图"
        } else {
            store.statusBannerMessage = "剪贴板中当前没有图片或截图"
        }
    }

    private func loadPickedPhotos(_ items: [PhotosPickerItem]) async {
        var loaded: [UIImage] = []
        for item in items {
            if let data = try? await item.loadTransferable(type: Data.self),
               let img = UIImage(data: data) {
                loaded.append(img)
            }
        }
        if !loaded.isEmpty {
            store.appendImages(loaded)
        }
    }

    private func handleImportedFiles(_ result: Result<[URL], Error>) {
        guard case .success(let urls) = result else { return }
        var loaded: [UIImage] = []
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            if let data = try? Data(contentsOf: url), let img = UIImage(data: data) {
                loaded.append(img)
            }
        }
        if !loaded.isEmpty {
            store.appendImages(loaded)
        }
    }

    private func isOCRTokenStillValid(_ token: OCRBindingToken) -> Bool {
        guard latestOCRToken == token,
              store.draftEpoch == token.draftEpoch,
              let currentPage = store.activePage,
              currentPage.id == token.pageId,
              currentPage.editRevision == token.editRevision else {
            return false
        }
        return true
    }

    private func runLocalVisionOCR() async {
        guard let page = store.activePage else { return }
        let token = OCRBindingToken(
            requestId: UUID(),
            draftEpoch: store.draftEpoch,
            pageId: page.id,
            editRevision: page.editRevision
        )
        latestOCRToken = token
        isRunningVisionOCR = true
        defer {
            if latestOCRToken == token {
                isRunningVisionOCR = false
            }
        }

        let extracted = await store.recognizePageTextWithVision(for: page)
        // B13：切页、修改、重拍或清空草稿后到达的旧 OCR 结果必须丢弃，杜绝串页污染
        guard isOCRTokenStillValid(token) else { return }
        if extracted.isEmpty {
            store.statusBannerMessage = "未识别出清晰文字，可直接随原图分享公式与手写"
        } else {
            store.optionalOCRReference = extracted
            store.statusBannerMessage = "已提取可编辑文字（不确定处已标「待辨认」，请核对）"
        }
    }

    private func runOptionalPCFormulaOCR() async {
        guard let host = lanManager.activeHost,
              let page = store.activePage,
              let img = store.renderFinalCompositeImage(for: page) else {
            return
        }
        let token = OCRBindingToken(
            requestId: UUID(),
            draftEpoch: store.draftEpoch,
            pageId: page.id,
            editRevision: page.editRevision
        )
        latestOCRToken = token
        isRunningPCOCR = true
        defer {
            if latestOCRToken == token {
                isRunningPCOCR = false
            }
        }

        do {
            let markdown = try await pairingOCRService.recognizeFormulaOnPC(host: host, image: img)
            guard isOCRTokenStillValid(token) else { return }
            store.optionalOCRReference = markdown
            store.statusBannerMessage = "电脑端公式识别完成（仅本机预览，原图已保留）"
        } catch {
            guard isOCRTokenStillValid(token) else { return }
            store.statusBannerMessage = "电脑识别未成功（已完整保留原图）：\(error.localizedDescription)"
        }
    }

    private func copyQuestionAndQuickShareImagesOnly() async {
        isPreparingQuickShare = true
        defer { isPreparingQuickShare = false }
        UIPasteboard.general.string = store.effectiveSharePreviewText
        do {
            let report = try await store.exportSanitizedSelectedImageReportAsync()
            // B06：如有任意勾选页导出失败，阻断默认分享并明确告知失败页码
            guard report.isComplete else {
                let failedText = report.failedPageIndices.map { "第 \($0) 页" }.joined(separator: "、")
                store.statusBannerMessage = "导出未完整（\(failedText) 失败），已阻止缺页分享，请重试或检查原图"
                return
            }
            if !report.urls.isEmpty {
                quickShareItems = report.urls
            }
        } catch {
            store.statusBannerMessage = "准备导出图片失败：\(error.localizedDescription)"
        }
    }
}

// MARK: - 互动预览画布（A4：仅放大时启用拖拽平移，切页/复位同步归零 lastZoom 与 lastPan）

private struct InteractiveQuestionCanvas: View {
    let page: QuestionPageItem
    let baseImage: UIImage
    let isWorkspaceActive: Bool
    let viewportResetCounter: Int
    @Binding var isEditingInk: Bool
    @Binding var allowFingerInk: Bool
    @Binding var zoomScale: CGFloat
    @Binding var panOffset: CGSize
    let onUpdateCrop: (NormalizedCropRect?) -> Void
    let onUpdateInk: (Data?) -> Void

    @State private var lastZoom: CGFloat = 1.0
    @State private var lastPan: CGSize = .zero

    private var shouldEnablePanGesture: Bool {
        !isEditingInk && page.cropRect == nil && zoomScale > 1.02
    }

    var body: some View {
        GeometryReader { geo in
            let fittedRect = aspectFitRect(imageSize: baseImage.size, in: geo.size)
            ZStack {
                Color.black.opacity(0.04)

                ZStack {
                    Image(uiImage: baseImage)
                        .resizable()
                        .frame(width: fittedRect.width, height: fittedRect.height)

                    PencilAnnotationOverlay(
                        canvasPixelSize: baseImage.size,
                        drawingData: page.pencilDrawingData,
                        allowFingerDrawing: allowFingerInk,
                        isEditingInk: isEditingInk,
                        isWorkspaceActive: isWorkspaceActive,
                        onDrawingChanged: onUpdateInk
                    )
                    .frame(width: fittedRect.width, height: fittedRect.height)

                    if let crop = page.cropRect {
                        CropBoxInteractiveOverlay(
                            crop: crop,
                            canvasSize: fittedRect.size,
                            onChange: onUpdateCrop
                        )
                        .frame(width: fittedRect.width, height: fittedRect.height)
                    }
                }
                .scaleEffect(zoomScale)
                .offset(panOffset)
            }
            .frame(width: geo.size.width, height: geo.size.height)
            .contentShape(Rectangle())
            .gesture(
                MagnificationGesture()
                    .onChanged { val in
                        guard !isEditingInk else { return }
                        zoomScale = min(4.5, max(1.0, lastZoom * val))
                    }
                    .onEnded { _ in
                        lastZoom = zoomScale
                        if zoomScale <= 1.01 {
                            zoomScale = 1.0
                            lastZoom = 1.0
                            panOffset = .zero
                            lastPan = .zero
                        }
                    }
            )
            // A4：1.0x 默认缩放不挂接平移 DragGesture，彻底消除窄分屏纵向滚动被画布吞掉的问题
            .simultaneousGesture(
                DragGesture()
                    .onChanged { val in
                        guard shouldEnablePanGesture else { return }
                        panOffset = CGSize(
                            width: lastPan.width + val.translation.width,
                            height: lastPan.height + val.translation.height
                        )
                    }
                    .onEnded { _ in
                        guard shouldEnablePanGesture else { return }
                        lastPan = panOffset
                    },
                including: shouldEnablePanGesture ? .all : .subviews
            )
            // A4：换页或外部复位时同步归零 lastZoom / lastPan，防止下次缩放或拖拽瞬间跳变
            .onChange(of: page.id) { _, _ in
                lastZoom = 1.0
                lastPan = .zero
            }
            .onChange(of: viewportResetCounter) { _, _ in
                lastZoom = 1.0
                lastPan = .zero
            }
        }
    }

    private func aspectFitRect(imageSize: CGSize, in container: CGSize) -> CGRect {
        guard imageSize.width > 0, imageSize.height > 0, container.width > 0, container.height > 0 else {
            return CGRect(origin: .zero, size: container)
        }
        let scale = min(container.width / imageSize.width, container.height / imageSize.height)
        let w = imageSize.width * scale
        let h = imageSize.height * scale
        return CGRect(x: (container.width - w) / 2, y: (container.height - h) / 2, width: w, height: h)
    }
}

/// 可拖动四角调整范围的单题归一化裁剪框覆盖层。
private struct CropBoxInteractiveOverlay: View {
    let crop: NormalizedCropRect
    let canvasSize: CGSize
    let onChange: (NormalizedCropRect) -> Void

    @State private var dragStartCrop: NormalizedCropRect?

    var body: some View {
        let boxRect = CGRect(
            x: crop.x * canvasSize.width,
            y: crop.y * canvasSize.height,
            width: crop.width * canvasSize.width,
            height: crop.height * canvasSize.height
        )

        ZStack(alignment: .topLeading) {
            Path { path in
                path.addRect(CGRect(origin: .zero, size: canvasSize))
                path.addRect(boxRect)
            }
            .fill(Color.black.opacity(0.42), style: FillStyle(eoFill: true))
            .allowsHitTesting(false)

            Rectangle()
                .stroke(SaydraTheme.primaryAccent, lineWidth: 2.5)
                .background(Color.white.opacity(0.001))
                .frame(width: boxRect.width, height: boxRect.height)
                .position(x: boxRect.midX, y: boxRect.midY)
                .gesture(
                    DragGesture()
                        .onChanged { g in
                            let base = dragStartCrop ?? crop
                            if dragStartCrop == nil { dragStartCrop = crop }
                            let dx = g.translation.width / max(1, canvasSize.width)
                            let dy = g.translation.height / max(1, canvasSize.height)
                            let nx = min(1.0 - base.width, max(0.0, base.x + dx))
                            let ny = min(1.0 - base.height, max(0.0, base.y + dy))
                            onChange(NormalizedCropRect(x: nx, y: ny, width: base.width, height: base.height))
                        }
                        .onEnded { _ in dragStartCrop = nil }
                )

            cornerHandle
                .position(x: boxRect.minX, y: boxRect.minY)
                .gesture(
                    DragGesture()
                        .onChanged { g in
                            let base = dragStartCrop ?? crop
                            if dragStartCrop == nil { dragStartCrop = crop }
                            let dx = g.translation.width / max(1, canvasSize.width)
                            let dy = g.translation.height / max(1, canvasSize.height)
                            let maxX = base.x + base.width - 0.08
                            let maxY = base.y + base.height - 0.08
                            let nx = min(maxX, max(0.0, base.x + dx))
                            let ny = min(maxY, max(0.0, base.y + dy))
                            onChange(NormalizedCropRect(
                                x: nx,
                                y: ny,
                                width: (base.x + base.width) - nx,
                                height: (base.y + base.height) - ny
                            ))
                        }
                        .onEnded { _ in dragStartCrop = nil }
                )

            cornerHandle
                .position(x: boxRect.maxX, y: boxRect.maxY)
                .gesture(
                    DragGesture()
                        .onChanged { g in
                            let base = dragStartCrop ?? crop
                            if dragStartCrop == nil { dragStartCrop = crop }
                            let dx = g.translation.width / max(1, canvasSize.width)
                            let dy = g.translation.height / max(1, canvasSize.height)
                            let nw = min(1.0 - base.x, max(0.08, base.width + dx))
                            let nh = min(1.0 - base.y, max(0.08, base.height + dy))
                            onChange(NormalizedCropRect(x: base.x, y: base.y, width: nw, height: nh))
                        }
                        .onEnded { _ in dragStartCrop = nil }
                )
        }
    }

    private var cornerHandle: some View {
        Circle()
            .fill(Color.white)
            .frame(width: 22, height: 22)
            .overlay(Circle().stroke(SaydraTheme.primaryAccent, lineWidth: 3))
            .shadow(radius: 2)
    }
}

// MARK: - 缩略图条目（支持勾选、跨窗口拖拽、排序、重拍与删除）

private struct ThumbnailPageCell: View {
    let index: Int
    let totalCount: Int
    let page: QuestionPageItem
    let isActive: Bool
    let thumbnail: UIImage?
    let onSelect: () -> Void
    let onToggleCheck: () -> Void
    let onMoveLeft: () -> Void
    let onMoveRight: () -> Void
    let onRetake: () -> Void
    let onDelete: () -> Void

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Button(action: onSelect) {
                ZStack(alignment: .bottomLeading) {
                    if let thumbnail {
                        Image(uiImage: thumbnail)
                            .resizable()
                            .scaledToFill()
                            .frame(width: 66, height: 76)
                            .clipped()
                    } else {
                        Color.gray.opacity(0.15)
                            .frame(width: 66, height: 76)
                    }

                    HStack(spacing: 3) {
                        Text("\(index + 1)")
                            .font(.caption2.bold())
                        if page.cropRect != nil {
                            Image(systemName: "crop")
                                .font(.system(size: 9, weight: .bold))
                        }
                    }
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(.ultraThinMaterial, in: Capsule())
                    .padding(4)
                }
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(isActive ? SaydraTheme.primaryAccent : SaydraTheme.subtleBorder, lineWidth: isActive ? 2.5 : 1)
                )
            }
            .buttonStyle(.plain)
            .onDrag {
                if let thumbnail {
                    return NSItemProvider(object: thumbnail)
                }
                return NSItemProvider()
            }
            .contextMenu {
                Button(page.isSelectedForShare ? "取消勾选分享" : "勾选加入分享", action: onToggleCheck)
                if index > 0 {
                    Button("向前移一页", action: onMoveLeft)
                }
                if index < totalCount - 1 {
                    Button("向后移一页", action: onMoveRight)
                }
                Button("重拍替换本页", action: onRetake)
                Button("删除本页", role: .destructive, action: onDelete)
            }

            Button(action: onToggleCheck) {
                Image(systemName: page.isSelectedForShare ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 18))
                    .foregroundStyle(page.isSelectedForShare ? SaydraTheme.primaryAccent : .secondary)
                    .background(Circle().fill(Color.white))
            }
            .buttonStyle(.plain)
            .offset(x: 4, y: -4)
        }
    }
}

// MARK: - 分享前最终确认与多路兼容投递弹窗（B06 完整性校验 + 诚实取消反馈、B15 编辑持久化、B16 异步导出）

private struct SharePreviewModalView: View {
    @ObservedObject var store: QuestionCaptureStore
    @Environment(\.dismiss) private var dismiss

    @State private var editableFinalText: String = ""
    @State private var exportReport = SanitizedExportReport(urls: [], failedPageIndices: [], requestedCount: 0)
    @State private var isExportingImages = false
    @State private var exportErrorMessage: String?
    @State private var pendingSharePayload: [Any]?
    @State private var showFileExportPicker = false
    @State private var feedbackNotice: String?

    private var canShareSelectedImagesSafely: Bool {
        if store.selectedPagesForShare.isEmpty { return true }
        return !isExportingImages && exportErrorMessage == nil && exportReport.isComplete
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    summaryImagesSection
                    finalQuestionEditorSection
                    deliveryButtonsSection

                    if let feedbackNotice {
                        Label(feedbackNotice, systemImage: "info.circle.fill")
                            .font(.footnote)
                            .foregroundStyle(SaydraTheme.primaryAccent)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 10))
                    }
                }
                .padding(20)
            }
            .background(SaydraTheme.canvasBackground)
            .navigationTitle("核对并分享给 Orca / ChatGPT")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("返回编辑") {
                        persistEditedText()
                        dismiss()
                    }
                }
            }
            .task {
                editableFinalText = store.effectiveSharePreviewText
                await runAsyncSanitizedExport()
            }
            .onChange(of: editableFinalText) { _, newValue in
                persistEditedText(value: newValue)
            }
            .sheet(isPresented: $showFileExportPicker) {
                FileExportDocumentPickerSheet(urls: exportReport.urls) { ok in
                    showFileExportPicker = false
                    feedbackNotice = ok
                        ? "已导出无 GPS 元数据的图片到「文件」App（当前草稿仍保留）"
                        : "已取消导出到「文件」App（当前草稿仍保留）"
                }
            }
        }
    }

    private var summaryImagesSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                if isExportingImages {
                    ProgressView().controlSize(.small)
                    Text("正在生成无 GPS / EXIF 元数据的干净图片…")
                        .font(.subheadline.weight(.semibold))
                } else {
                    Text("将分享的图片 · 共 \(exportReport.urls.count)/\(store.selectedPagesForShare.count) 页（已去除 GPS 与拍摄元数据）")
                        .font(.subheadline.weight(.semibold))
                }
                Spacer()
                if !store.selectedPagesForShare.isEmpty && !isExportingImages && (!exportReport.isComplete || exportErrorMessage != nil) {
                    Button("重新导出") {
                        Task { await runAsyncSanitizedExport() }
                    }
                    .font(.caption)
                    .buttonStyle(.bordered)
                }
            }

            if let exportErrorMessage {
                Label("导出失败：\(exportErrorMessage)", systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.red)
            } else if !isExportingImages && !exportReport.failedPageIndices.isEmpty {
                let failedLabels = exportReport.failedPageIndices.map { "第 \($0) 页" }.joined(separator: "、")
                Label("以下页面导出失败（\(failedLabels)），已阻止默认整组分享以防漏页，请点击「重新导出」或返回检查原图。", systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.red)
            }

            if store.selectedPagesForShare.isEmpty {
                Text("当前未勾选图片，将仅分享下方问题文字。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 12) {
                        ForEach(Array(store.selectedPagesForShare.enumerated()), id: \.element.id) { idx, page in
                            VStack(spacing: 4) {
                                if let img = store.renderThumbnailImage(for: page) {
                                    Image(uiImage: img)
                                        .resizable()
                                        .scaledToFit()
                                        .frame(height: 130)
                                        .clipShape(RoundedRectangle(cornerRadius: 8))
                                        .onDrag {
                                            NSItemProvider(object: store.renderFinalCompositeImage(for: page) ?? img)
                                        }
                                }
                                Text("第 \(idx + 1) 张\(page.cropRect != nil ? " · 已框选" : "")")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                Text("提示：分屏模式下可直接长按上方缩略图拖入另一侧的 Orca 或 ChatGPT 窗口。")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .background(SaydraTheme.cardBackground, in: RoundedRectangle(cornerRadius: 14))
    }

    private var finalQuestionEditorSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("最终问题文本（微调后自动保存，重开不丢失）")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if store.customSharePreviewText != nil {
                    Button("还原自动组合") {
                        store.customSharePreviewText = nil
                        editableFinalText = store.composedShareQuestionText
                    }
                    .font(.caption)
                }
            }

            TextEditor(text: $editableFinalText)
                .font(.body)
                .frame(minHeight: 150)
                .padding(8)
                .background(SaydraTheme.cardBackground, in: RoundedRectangle(cornerRadius: 12))
        }
    }

    private var deliveryButtonsSection: some View {
        VStack(spacing: 10) {
            Button {
                var items: [Any] = exportReport.urls
                let text = editableFinalText.trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty {
                    items.append(text)
                }
                pendingSharePayload = items
            } label: {
                Label("打开系统分享面板（图片 ＋ 问题文本）", systemImage: "square.and.arrow.up.fill")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(SaydraPrimaryButtonStyle())
            .disabled(!canShareSelectedImagesSafely || (exportReport.urls.isEmpty && editableFinalText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
            .background(
                AnchoredShareTriggerView(pendingItemsToShare: $pendingSharePayload) { completed in
                    // B06：严格区分分享完成与用户取消，绝不误报已移交/送达
                    feedbackNotice = completed
                        ? "已完成系统分享移交。目标 App 打开后请确认内容并点击发送（本页草稿仍保留以防未成功接收）。"
                        : "已取消分享，原图与问题草稿均完整保留。"
                }
            )

            HStack(spacing: 10) {
                if !store.selectedPagesForShare.isEmpty {
                    Button {
                        UIPasteboard.general.string = editableFinalText
                        pendingSharePayload = exportReport.urls
                        feedbackNotice = "问题已复制到剪贴板，正在打开纯图片分享（适用于不接受图文混合分享的目标应用）"
                    } label: {
                        Label("复制问题＋只分享图片", systemImage: "photo.badge.arrow.down")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .disabled(!canShareSelectedImagesSafely || exportReport.urls.isEmpty)
                }

                Button {
                    UIPasteboard.general.string = editableFinalText
                    feedbackNotice = "已复制最终问题文本到剪贴板"
                } label: {
                    Label("仅复制问题", systemImage: "doc.on.doc")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
            }

            if !store.selectedPagesForShare.isEmpty {
                Button {
                    showFileExportPicker = true
                } label: {
                    Label("存入「文件」App", systemImage: "folder.badge.plus")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(!canShareSelectedImagesSafely || exportReport.urls.isEmpty)
            }
        }
    }

    private func persistEditedText(value: String? = nil) {
        let current = value ?? editableFinalText
        if current == store.composedShareQuestionText {
            store.customSharePreviewText = nil
        } else {
            store.customSharePreviewText = current
        }
    }

    private func runAsyncSanitizedExport() async {
        isExportingImages = true
        exportErrorMessage = nil
        defer { isExportingImages = false }
        do {
            exportReport = try await store.exportSanitizedSelectedImageReportAsync()
        } catch {
            exportReport = SanitizedExportReport(urls: [], failedPageIndices: [], requestedCount: store.selectedPagesForShare.count)
            exportErrorMessage = error.localizedDescription
        }
    }
}
