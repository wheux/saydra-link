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
                    case .background:
                        environment.micController.noteBackground()
                    case .active:
                        environment.micController.noteForeground()
                        // 回前台仅按需恢复 WebSocket 连接（遵循手动断开保护 B07），严禁自动无提示开麦
                        environment.lanManager.reconnectIfAppropriate(reasonTag: "app_foreground")
                    default:
                        break
                    }
                }
        }
    }
}
