import SaydraLinkCore
import SwiftUI
import UIKit

/// 分段 AI 草稿工作区（对齐 `Saydra-Link-AI-preview.png` 与交接规格书第 3 / 4.3 节）。
/// - 每次听写或键入追加一段，不靠长录音跨越长时间思考；
/// - 接入 App 级 `AudioCaptureArbiter`，与拍题口述及通用麦统一互斥（B04）；
/// - 整框点击获焦并稳定保持输入焦点，不因切页或尺寸变化丢失输入缓冲（A2 / B15）。
public struct AIDraftWorkspaceView: View {
    private enum DraftInputFocus: Hashable {
        case segmentBuffer
        case manualPreview
    }

    @ObservedObject var store: DraftWorkspaceStore
    @ObservedObject var lanManager: LanConnectionManager
    @ObservedObject var micController: SystemMicController
    @StateObject private var speechDictator: LocalSpeechDictator
    let isActiveTab: Bool

    @FocusState private var focusedField: DraftInputFocus?
    @State private var showClearConfirmation = false
    @State private var showSendToPCConfirmation = false
    @State private var isSendingToPC = false
    @State private var pendingShareItems: [Any]?

    public init(
        store: DraftWorkspaceStore,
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
            let isWide = geo.size.width >= 760
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    headerSection
                    collectionHintBanner

                    if isWide {
                        HStack(alignment: .top, spacing: 16) {
                            segmentsColumn
                                .frame(maxWidth: .infinity)
                            previewColumn
                                .frame(maxWidth: .infinity)
                        }
                    } else {
                        VStack(spacing: 16) {
                            segmentsColumn
                            previewColumn
                        }
                    }
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(SaydraTheme.canvasBackground.ignoresSafeArea())
        .onChange(of: isActiveTab) { _, active in
            if !active {
                focusedField = nil
            }
        }
        .confirmationDialog(
            "确定清空全部口述片段与当前指令预览吗？",
            isPresented: $showClearConfirmation,
            titleVisibility: .visible
        ) {
            Button("清空草稿（可点撤销恢复）", role: .destructive) {
                store.model.clearAll()
                store.draftInputBuffer = ""
            }
            Button("取消", role: .cancel) {}
        }
        .alert("确认将当前预览文本发送到已连接电脑？", isPresented: $showSendToPCConfirmation) {
            Button("确认发送到电脑") {
                Task { await sendPreviewToConnectedPC() }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("将通过加密通道发送给「\(lanManager.activeHost?.pcName ?? "Windows 电脑")」。送达电脑输入框或剪贴板不代表 AI 对话已发送，请在电脑端确认。")
        }
    }

    // MARK: - 顶部标题与收集状态提示

    private var headerSection: some View {
        HStack(alignment: .center) {
            VStack(alignment: .leading, spacing: 4) {
                Text("AI 草稿")
                    .font(.title2.bold())
                Text("分段口述或键入，整理成一次结构清晰的完整指令。")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Button {
                if speechDictator.isListening || speechDictator.isFinalizingTail {
                    speechDictator.finishCurrentSegment { seg in
                        store.handleDictatedSegment(seg)
                    }
                }
                store.isCollectingSegments.toggle()
            } label: {
                Text(store.isCollectingSegments ? "暂停收集" : "收集口述")
                    .font(.subheadline.weight(.semibold))
                    .padding(.horizontal, 16)
                    .padding(.vertical, 9)
                    .background(
                        Capsule()
                            .fill(store.isCollectingSegments ? Color.primary : SaydraTheme.primaryAccent)
                    )
                    .foregroundStyle(Color(UIColor.systemBackground))
            }
            .buttonStyle(.plain)
        }
    }

    private var collectionHintBanner: some View {
        HStack(spacing: 8) {
            Image(systemName: store.isCollectingSegments ? "waveform.circle.fill" : "sparkles")
                .foregroundStyle(SaydraTheme.primaryAccent)
            Text(
                store.isCollectingSegments
                    ? "收集中 · 每次点「说下一段」或用键盘听写说完一段加入列表。可单独说「撤回上一段」或「暂停收集」。"
                    : "用键盘听写或打字逐段记录想法，标记要求、限制与问题，右侧实时纠错预览，确认后再复制或分享。"
            )
            .font(.footnote)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(SaydraTheme.liveBannerBackground.opacity(store.isCollectingSegments ? 1.0 : 0.55), in: RoundedRectangle(cornerRadius: 12))
    }

    // MARK: - 左栏：口述片段管理

    private var segmentsColumn: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("口述片段 · \(store.model.segments.count)")
                    .font(.headline)
                Spacer()
                Button("撤销") {
                    store.model.undo()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!store.model.canUndo)

                Button("清空") {
                    showClearConfirmation = true
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(
                    store.model.segments.isEmpty
                        && store.model.manualEditedPreview == nil
                        && store.draftInputBuffer.isEmpty
                )
            }

            // 5 种角色标签
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(DraftPartRole.allCases, id: \.self) { role in
                        let chosen = (store.currentRole == role)
                        Button {
                            store.currentRole = role
                        } label: {
                            Text(role.rawValue)
                                .font(.subheadline.weight(chosen ? .semibold : .regular))
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(
                                    Capsule()
                                        .fill(chosen ? SaydraTheme.primaryAccent : SaydraTheme.canvasBackground)
                                )
                                .foregroundStyle(chosen ? Color.white : Color.primary)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            // A2：整框可点获焦的多行输入容器，避免仅点击第一行才响应焦点
            ZStack(alignment: .topLeading) {
                TextField("写下想法、点击键盘麦克风听写，或粘贴补充材料…", text: $store.draftInputBuffer, axis: .vertical)
                    .lineLimit(3...6)
                    .textFieldStyle(.plain)
                    .focused($focusedField, equals: .segmentBuffer)
                    .frame(maxWidth: .infinity, minHeight: 74, alignment: .topLeading)
            }
            .padding(10)
            .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 10))
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .stroke(focusedField == .segmentBuffer ? SaydraTheme.primaryAccent : Color.clear, lineWidth: 1.5)
            )
            .contentShape(Rectangle())
            .onTapGesture {
                focusedField = .segmentBuffer
            }

            if (speechDictator.isListening || speechDictator.isFinalizingTail) && !speechDictator.liveTranscript.isEmpty {
                Text("正在识别：\(speechDictator.liveTranscript)")
                    .font(.caption)
                    .foregroundStyle(SaydraTheme.primaryAccent)
            }

            HStack(spacing: 8) {
                Button {
                    store.commitInputBuffer()
                } label: {
                    Label("加入片段", systemImage: "plus.circle.fill")
                }
                .buttonStyle(.borderedProminent)
                .tint(SaydraTheme.primaryAccent)
                .controlSize(.small)
                .disabled(store.draftInputBuffer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                Button {
                    Task {
                        store.isCollectingSegments = true
                        await speechDictator.toggleSegmentDictation(
                            isSystemMicOccupying: micController.isOccupyingMicrophone
                        ) { segment in
                            store.handleDictatedSegment(segment)
                        }
                    }
                } label: {
                    Label(
                        speechDictator.isListening
                            ? "完成本段"
                            : (speechDictator.isFinalizingTail ? "收尾中…" : "说下一段"),
                        systemImage: speechDictator.isListening ? "stop.circle.fill" : "mic"
                    )
                }
                .buttonStyle(.bordered)
                .tint(speechDictator.isListening ? .red : SaydraTheme.primaryAccent)
                .controlSize(.small)
            }

            if let msg = speechDictator.statusMessage ?? store.toastMessage {
                Text(msg)
                    .font(.caption)
                    .foregroundStyle(SaydraTheme.primaryAccent)
            }

            // 已收集片段卡片列表
            ForEach(Array(store.model.segments.enumerated()), id: \.element.id) { idx, segment in
                SegmentEditorCard(
                    index: idx,
                    total: store.model.segments.count,
                    segment: segment,
                    onMoveUp: { store.model.moveSegment(from: idx, delta: -1) },
                    onMoveDown: { store.model.moveSegment(from: idx, delta: 1) },
                    onRemove: { store.model.removeSegment(id: segment.id) },
                    onChangeRole: { newRole in
                        store.model.updateSegment(id: segment.id, text: segment.text, role: newRole)
                    },
                    onChangeText: { newText in
                        store.model.updateSegment(id: segment.id, text: newText)
                    }
                )
            }
        }
        .padding(16)
        .background(SaydraTheme.cardBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(SaydraTheme.subtleBorder, lineWidth: 1)
        )
    }

    // MARK: - 右栏：发送前预览、模板切换、手改保护与输出

    private var previewColumn: some View {
        let previewBinding = Binding<String>(
            get: { store.model.effectivePreview },
            set: { newValue in store.model.updateManualPreview(newValue) }
        )

        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("发送前预览")
                    .font(.headline)
                Spacer()
                Toggle(
                    "改口纠错",
                    isOn: Binding(
                        get: { store.model.cleanEnabled },
                        set: { store.model.setCleanEnabled($0) }
                    )
                )
                .toggleStyle(.switch)
                .labelsHidden()
                Text("改口纠错")
                    .font(.subheadline)
            }

            // 模板按钮：直接提问 / 先讨论 / 交给 Codex
            HStack(spacing: 8) {
                ForEach(DraftComposeGoal.allCases, id: \.self) { goal in
                    let active = (store.model.goal == goal)
                    Button {
                        store.model.setGoal(goal)
                    } label: {
                        Text(goal.rawValue)
                            .font(.subheadline.weight(active ? .semibold : .regular))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .background(
                                Capsule()
                                    .fill(active ? Color.primary : SaydraTheme.canvasBackground)
                            )
                            .foregroundStyle(active ? Color(UIColor.systemBackground) : Color.primary)
                    }
                    .buttonStyle(.plain)
                }
            }

            ZStack(alignment: .topLeading) {
                TextEditor(text: previewBinding)
                    .font(.body)
                    .focused($focusedField, equals: .manualPreview)
                    .frame(minHeight: 220)
                    .padding(8)
                    .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 12))

                if store.model.effectivePreview.isEmpty {
                    Text("片段会按顺序汇总到这里，可直接编辑。")
                        .font(.body)
                        .foregroundStyle(.tertiary)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 16)
                        .allowsHitTesting(false)
                }
            }

            // 主操作按钮组：复制指令 / 分享给 Orca 或 ChatGPT / 还原预览
            WrapActionButtons

            if lanManager.phase.isConnected {
                connectedPCTextDeliveryBar
            }

            if store.model.previousSavedPreview != nil {
                Button {
                    store.model.swapWithSavedPreview()
                } label: {
                    Label("切回上一版手改预览", systemImage: "clock.arrow.circlepath")
                        .font(.caption)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }

            Text("调整左侧片段或切换模板会重建本地纠错预览，并自动保留你上一版的手改内容。AI 草稿仅负责重组指令，不会替你执行或自动发送。")
                .font(.caption)
                .foregroundStyle(.secondary)

            Button {
                store.showOriginalComparison.toggle()
            } label: {
                Text(store.showOriginalComparison ? "收起原文" : "对照原文")
                    .font(.subheadline)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 10))
            }
            .buttonStyle(.plain)
            .disabled(store.model.segments.isEmpty)

            if store.showOriginalComparison && !store.model.segments.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("未纠错原始片段对照")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text(store.model.rawOriginalJoined)
                        .font(.footnote.monospaced())
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(10)
                .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 10))
            }
        }
        .padding(16)
        .background(SaydraTheme.cardBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(SaydraTheme.subtleBorder, lineWidth: 1)
        )
    }

    private var WrapActionButtons: some View {
        let outputText = store.model.effectivePreview.trimmingCharacters(in: .whitespacesAndNewlines)
        return HStack(spacing: 10) {
            Button {
                UIPasteboard.general.string = outputText
                store.toastMessage = "已复制指令，可粘贴到 Orca / ChatGPT 对话框"
            } label: {
                Label("复制指令", systemImage: "doc.on.doc.fill")
            }
            .buttonStyle(SaydraPrimaryButtonStyle())
            .disabled(outputText.isEmpty)

            Button {
                pendingShareItems = [outputText]
            } label: {
                Label("系统分享", systemImage: "square.and.arrow.up")
            }
            .buttonStyle(.bordered)
            .disabled(outputText.isEmpty)
            .background(
                AnchoredShareTriggerView(pendingItemsToShare: $pendingShareItems) { completed in
                    store.toastMessage = completed
                        ? "已完成系统分享移交，请在目标应用中确认并发送"
                        : "已取消分享，当前草稿与预览内容完整保留"
                }
            )

            Button("还原预览") {
                store.model.restoreAutoPreview()
            }
            .buttonStyle(.bordered)
            .disabled(store.model.manualEditedPreview == nil)
        }
    }

    private var connectedPCTextDeliveryBar: some View {
        let outputText = store.model.effectivePreview.trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading, spacing: 8) {
            Divider()
            HStack(spacing: 10) {
                Button {
                    showSendToPCConfirmation = true
                } label: {
                    Label(
                        isSendingToPC ? "正在发往电脑…" : "发到电脑（\(lanManager.activeHost?.pcName ?? "已连接")）",
                        systemImage: "desktopcomputer.and.arrow.down"
                    )
                }
                .buttonStyle(.bordered)
                .disabled(outputText.isEmpty || isSendingToPC)

                if lanManager.helloState?.refineReady == true {
                    Toggle("电脑模型润色", isOn: $store.requestPCRefineWhenSending)
                        .font(.caption)
                }
            }

            if let fb = lanManager.lastTextFeedback {
                Text(fb.message)
                    .font(.caption)
                    .foregroundStyle(fb.isSuccess ? SaydraTheme.primaryAccent : .red)
            }
        }
    }

    private func sendPreviewToConnectedPC() async {
        let text = store.model.effectivePreview.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        isSendingToPC = true
        defer { isSendingToPC = false }
        let refineMode = (lanManager.helloState?.refineReady == true && store.requestPCRefineWhenSending) ? "ai" : "raw"
        _ = await lanManager.sendTextToPC(text: text, refine: refineMode)
    }
}

private struct SegmentEditorCard: View {
    let index: Int
    let total: Int
    let segment: DraftSegment
    let onMoveUp: () -> Void
    let onMoveDown: () -> Void
    let onRemove: () -> Void
    let onChangeRole: (DraftPartRole) -> Void
    let onChangeText: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Menu {
                    ForEach(DraftPartRole.allCases, id: \.self) { r in
                        Button(r.rawValue) { onChangeRole(r) }
                    }
                } label: {
                    Text(String(format: "%02d · %@", index + 1, segment.role.rawValue))
                        .font(.caption.weight(.bold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(SaydraTheme.cardBackground, in: Capsule())
                }

                Spacer()

                Button("上移", action: onMoveUp)
                    .font(.caption)
                    .disabled(index == 0)

                Button("下移", action: onMoveDown)
                    .font(.caption)
                    .disabled(index >= total - 1)

                Button("移除", role: .destructive, action: onRemove)
                    .font(.caption)
            }

            TextField(
                "编辑片段",
                text: Binding(get: { segment.text }, set: { onChangeText($0) }),
                axis: .vertical
            )
            .lineLimit(2...6)
            .font(.subheadline)
        }
        .padding(10)
        .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}
