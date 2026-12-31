import Combine
import Foundation
import SwiftUI

public enum WorkspaceTab: String, CaseIterable, Identifiable {
    case capture = "拍题"
    case aiDraft = "AI 草稿"
    case systemMic = "通用麦"

    public var id: String { rawValue }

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

/// App 级根对象：独立持有音频、连接、拍题草稿、AI 草稿、配对凭据和脱敏诊断。
/// - 严禁由任何子视图持有或随页面切换销毁。
@MainActor
public final class AppEnvironment: ObservableObject {
    public let diagnostics: DiagnosticStore
    public let keychain: KeychainCredentialStore
    public let lanManager: LanConnectionManager
    public let micController: SystemMicController
    public let captureStore: QuestionCaptureStore
    public let draftStore: DraftWorkspaceStore

    @Published public var selectedTab: WorkspaceTab = .capture
    @Published public var showSettingsSheet: Bool = false

    public init() {
        let diag = DiagnosticStore()
        let kc = KeychainCredentialStore()
        let lan = LanConnectionManager(keychain: kc, diagnostics: diag)
        let mic = SystemMicController(lanManager: lan, diagnostics: diag)
        let capture = QuestionCaptureStore()
        let draft = DraftWorkspaceStore()

        self.diagnostics = diag
        self.keychain = kc
        self.lanManager = lan
        self.micController = mic
        self.captureStore = capture
        self.draftStore = draft

        // 若本地已有已配对电脑，启动后尝试后台静默建立加密连接（不主动弹窗索要局域网权限，除非已保存目标电脑）
        if lan.activeHost != nil {
            lan.connect(reasonTag: "app_launch")
        }
    }
}

/// 自适应主导航容器：
/// - 宽屏使用 `NavigationSplitView`（左栏三项导航「拍题」「AI 草稿」「通用麦」与底部「设置」），窄分屏自动切单列；
/// - 不按设备名称写死尺寸；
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

                List(WorkspaceTab.allCases, selection: Binding<WorkspaceTab?>(
                    get: { env.selectedTab },
                    set: { if let tab = $0 { env.selectedTab = tab } }
                )) { tab in
                    Label(tab.rawValue, systemImage: tab.iconName)
                        .tag(Optional(tab))
                }
                .listStyle(.sidebar)

                Divider()

                Button {
                    env.showSettingsSheet = true
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "gearshape")
                        Text("设置")
                        Spacer()
                        connectionDot
                    }
                    .font(.body)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .navigationSplitViewColumnWidth(min: 175, ideal: 195, max: 230)
        } detail: {
            keptAliveWorkspacesStack
        }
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
                        connectionDot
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

    /// 三个工作区并存保活，仅控制透明度与命中测试，确保每个工作区的滚动位置与输入焦点不因切页丢失，也不触发任何销毁回调。
    private var keptAliveWorkspacesStack: some View {
        ZStack {
            CaptureWorkspaceView(
                store: env.captureStore,
                lanManager: env.lanManager,
                micController: env.micController
            )
            .opacity(env.selectedTab == .capture ? 1 : 0)
            .allowsHitTesting(env.selectedTab == .capture)
            .accessibilityHidden(env.selectedTab != .capture)

            AIDraftWorkspaceView(
                store: env.draftStore,
                lanManager: env.lanManager,
                micController: env.micController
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

    private var connectionDot: some View {
        Circle()
            .fill(env.lanManager.phase.isConnected ? SaydraTheme.primaryAccent : Color.secondary.opacity(0.35))
            .frame(width: 8, height: 8)
    }

    private var keyboardShortcutsHiddenGroup: some View {
        Group {
            Button("") { env.selectedTab = .capture }
                .keyboardShortcut("1", modifiers: [.command])
            Button("") { env.selectedTab = .aiDraft }
                .keyboardShortcut("2", modifiers: [.command])
            Button("") { env.selectedTab = .systemMic }
                .keyboardShortcut("3", modifiers: [.command])
            Button("") { env.showSettingsSheet = true }
                .keyboardShortcut(",", modifiers: [.command])
        }
        .opacity(0)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
