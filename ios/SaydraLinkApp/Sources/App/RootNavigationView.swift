import Combine
import Foundation
import SwiftUI

public enum WorkspaceTab: String, CaseIterable, Identifiable {
    case capture = "拍题"
    case aiDraft = "AI 草稿"
    case systemMic = "通用麦"

    public var id: String { rawValue }

    public var accessibilityKey: String {
        switch self {
        case .capture: return "capture"
        case .aiDraft: return "ai_draft"
        case .systemMic: return "system_mic"
        }
    }

    public var iconName: String {
        switch self {
        case .capture:
            return "doc.viewfinder"
        case .aiDraft:
            return "sparkles.rectangle.stack"
        case .systemMic:
            return "mic.badge.waveform"
        }
    }
}

/// App 级根对象：独立持有音频仲裁器、通用麦、连接、拍题草稿、AI 草稿、配对凭据和脱敏诊断。
/// - 严禁由任何子视图持有或随页面切换销毁。
@MainActor
public final class AppEnvironment: ObservableObject {
    public let diagnostics: DiagnosticStore
    public let keychain: KeychainCredentialStore
    public let audioArbiter: AudioCaptureArbiter
    public let lanManager: LanConnectionManager
    public let micController: SystemMicController
    public let captureStore: QuestionCaptureStore
    public let draftStore: DraftWorkspaceStore

    @Published public var selectedTab: WorkspaceTab = .capture
    @Published public var showSettingsSheet: Bool = false

    public init(autoConnectOnLaunch: Bool = true) {
        let diag = DiagnosticStore()
        let kc = KeychainCredentialStore()
        let arbiter = AudioCaptureArbiter()
        let lan = LanConnectionManager(keychain: kc, diagnostics: diag)
        let mic = SystemMicController(lanManager: lan, diagnostics: diag, arbiter: arbiter)
        let capture = QuestionCaptureStore()
        let draft = DraftWorkspaceStore()

        self.diagnostics = diag
        self.keychain = kc
        self.audioArbiter = arbiter
        self.lanManager = lan
        self.micController = mic
        self.captureStore = capture
        self.draftStore = draft

        // 若本地已有已配对电脑，启动后尝试后台静默建立加密连接（不主动弹窗索要局域网权限，除非已保存目标电脑）
        if autoConnectOnLaunch, lan.activeHost != nil {
            lan.connect(reasonTag: "app_launch")
        }
    }

    public func selectTab(_ tab: WorkspaceTab) {
        guard selectedTab != tab else { return }
        selectedTab = tab
    }
}

/// 独立观测 `LanConnectionManager` 的实时连接状态圆点（B18：无需切页即可随连接状态实时变色）。
public struct ConnectionStatusDotView: View {
    @ObservedObject var lanManager: LanConnectionManager

    public init(lanManager: LanConnectionManager) {
        self.lanManager = lanManager
    }

    public var body: some View {
        Circle()
            .fill(dotColor)
            .frame(width: 8, height: 8)
            .accessibilityLabel(statusAccessibilityLabel)
    }

    private var dotColor: Color {
        switch lanManager.phase {
        case .connected:
            return SaydraTheme.primaryAccent
        case .connecting, .handshaking:
            return .orange
        case .pausedByIdentityAlert, .pausedByReplacement, .revoked:
            return .red
        case .unpaired, .disconnected:
            return Color.secondary.opacity(0.35)
        }
    }

    private var statusAccessibilityLabel: String {
        switch lanManager.phase {
        case .connected:
            return "已连接电脑"
        case .connecting, .handshaking:
            return "正在连接或握手"
        case .pausedByIdentityAlert, .pausedByReplacement, .revoked:
            return "连接异常需要处理"
        case .unpaired, .disconnected:
            return "未连接电脑"
        }
    }
}

/// 自适应主导航容器：
/// - 宽屏使用 `NavigationSplitView`（左栏采用确定性显式按钮列表，彻底修复 SwiftUI List(selection:) 可选 tag 类型错配导致切页无响应 A1）；
/// - 窄分屏自动切单列分段切换；
/// - 通过 ZStack 保活三个工作区视图，切换标签时 100% 保留滚动位置、编辑状态与通用麦推流会话。
public struct RootNavigationView: View {
    @ObservedObject var env: AppEnvironment
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var columnVisibility: NavigationSplitViewVisibility = .all

    public init(env: AppEnvironment) {
        self.env = env
    }

    public var body: some View {
        GeometryReader { geo in
            let useCompactSingleColumn = (horizontalSizeClass == .compact) || (geo.size.width < 680)
            VStack(spacing: 0) {
                // 所有页面顶部常驻通用麦供音横幅
                GlobalMicBannerView(micController: env.micController)

                if useCompactSingleColumn {
                    compactSingleColumnLayout
                } else {
                    wideSplitLayout
                }
            }
            .frame(width: geo.size.width, height: geo.size.height)
        }
        .sheet(isPresented: $env.showSettingsSheet) {
            SettingsSheetView(
                lanManager: env.lanManager,
                micController: env.micController,
                diagnostics: env.diagnostics
            )
        }
        // 外接键盘快捷键支持
        .background(keyboardShortcutsHiddenGroup)
    }

    private var wideSplitLayout: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 10) {
                    SaydraWaveformBadge(size: 30)
                    Text("Saydra")
                        .font(.title3.bold())
                }
                .padding(.horizontal, 14)
                .padding(.top, 12)
                .padding(.bottom, 8)

                // A1：显式确定性导航行，整行可点击、选中态高亮明确，避免 List(selection:) Optional<Optional<T>> 错配
                ScrollView {
                    VStack(spacing: 6) {
                        ForEach(WorkspaceTab.allCases) { tab in
                            sidebarNavigationRow(for: tab)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                }

                Spacer(minLength: 8)

                Divider()

                Button {
                    env.showSettingsSheet = true
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "gearshape")
                        Text("设置")
                        Spacer()
                        ConnectionStatusDotView(lanManager: env.lanManager)
                    }
                    .font(.body)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("sidebar_settings_button")
            }
            .navigationSplitViewColumnWidth(min: 175, ideal: 195, max: 230)
        } detail: {
            keptAliveWorkspacesStack
        }
    }

    private func sidebarNavigationRow(for tab: WorkspaceTab) -> some View {
        let isSelected = (env.selectedTab == tab)
        return Button {
            env.selectTab(tab)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: tab.iconName)
                    .font(.body.weight(isSelected ? .semibold : .regular))
                    .frame(width: 22)
                Text(tab.rawValue)
                    .font(.body.weight(isSelected ? .semibold : .regular))
                Spacer()
                if tab == .systemMic && env.micController.status.isActiveOrStarting {
                    Circle()
                        .fill(env.micController.isMuted ? Color.orange : SaydraTheme.primaryAccent)
                        .frame(width: 8, height: 8)
                }
            }
            .foregroundStyle(isSelected ? SaydraTheme.primaryAccent : Color.primary)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(isSelected ? SaydraTheme.primaryAccent.opacity(0.14) : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
        .accessibilityIdentifier("sidebar_tab_\(tab.accessibilityKey)")
    }

    private var compactSingleColumnLayout: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                SaydraWaveformBadge(size: 24)
                Picker("工作区", selection: $env.selectedTab) {
                    ForEach(WorkspaceTab.allCases) { tab in
                        Text(tab.rawValue).tag(tab)
                    }
                }
                .pickerStyle(.segmented)

                Button {
                    env.showSettingsSheet = true
                } label: {
                    ZStack(alignment: .topTrailing) {
                        Image(systemName: "gearshape")
                            .font(.body.weight(.medium))
                            .padding(7)
                        ConnectionStatusDotView(lanManager: env.lanManager)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("设置与配对")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(SaydraTheme.cardBackground)

            Divider()

            keptAliveWorkspacesStack
        }
    }

    /// 三个工作区并存保活，仅控制透明度与命中测试，同时传入 `isActiveTab` 便于非活动页释放 PencilKit 焦点（A2）。
    private var keptAliveWorkspacesStack: some View {
        ZStack {
            CaptureWorkspaceView(
                store: env.captureStore,
                lanManager: env.lanManager,
                micController: env.micController,
                audioArbiter: env.audioArbiter,
                isActiveTab: env.selectedTab == .capture
            )
            .opacity(env.selectedTab == .capture ? 1 : 0)
            .allowsHitTesting(env.selectedTab == .capture)
            .accessibilityHidden(env.selectedTab != .capture)

            AIDraftWorkspaceView(
                store: env.draftStore,
                lanManager: env.lanManager,
                micController: env.micController,
                audioArbiter: env.audioArbiter,
                isActiveTab: env.selectedTab == .aiDraft
            )
            .opacity(env.selectedTab == .aiDraft ? 1 : 0)
            .allowsHitTesting(env.selectedTab == .aiDraft)
            .accessibilityHidden(env.selectedTab != .aiDraft)

            SystemMicWorkspaceView(
                lanManager: env.lanManager,
                micController: env.micController,
                onOpenPairingSettings: { env.showSettingsSheet = true }
            )
            .opacity(env.selectedTab == .systemMic ? 1 : 0)
            .allowsHitTesting(env.selectedTab == .systemMic)
            .accessibilityHidden(env.selectedTab != .systemMic)
        }
    }

    private var keyboardShortcutsHiddenGroup: some View {
        Group {
            Button("") { env.selectTab(.capture) }
                .keyboardShortcut("1", modifiers: [.command])
            Button("") { env.selectTab(.aiDraft) }
                .keyboardShortcut("2", modifiers: [.command])
            Button("") { env.selectTab(.systemMic) }
                .keyboardShortcut("3", modifiers: [.command])
            Button("") { env.showSettingsSheet = true }
                .keyboardShortcut(",", modifiers: [.command])
        }
        .opacity(0)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
