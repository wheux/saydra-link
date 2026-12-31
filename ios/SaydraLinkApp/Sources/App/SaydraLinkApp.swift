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
                    if newPhase == .active {
                        // 回前台仅按需恢复 WebSocket 连接，严禁自动无提示开麦
                        environment.lanManager.reconnectIfAppropriate(reasonTag: "app_foreground")
                    }
                }
        }
    }
}
