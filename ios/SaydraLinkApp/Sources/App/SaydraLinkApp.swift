import SwiftUI

@main
struct SaydraLinkApp: App {
    @StateObject private var environment = AppEnvironment()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootNavigationView(env: environment)
                .tint(SaydraTheme.primaryAccent)
                .onChange(of: scenePhase) { _, newPhase in
                    switch newPhase {
                    case .active:
                        // 回前台仅按需恢复 WebSocket 连接（遵循手动断开保护 B07），严禁自动无提示开麦
                        environment.lanManager.reconnectIfAppropriate(reasonTag: "app_foreground")
                    case .inactive, .background:
                        // B15：退后台前立即同步落盘拍题草稿、分享编辑文本与 AI 草稿输入缓冲，防止系统挂起丢稿
                        environment.captureStore.flushSaveNow()
                        environment.draftStore.flushSaveNow()
                    @unknown default:
                        break
                    }
                }
        }
    }
}
