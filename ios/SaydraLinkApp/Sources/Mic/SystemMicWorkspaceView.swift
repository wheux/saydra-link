import SwiftUI

/// 全局常驻通用麦状态横幅：
/// - 只要通用麦正在握手或向电脑供音，在「听写」「英语」「通用麦」「设置」任意页面顶部始终可见；
/// - 提供实时电平指示、一键「静音 / 取消静音」和「停止」，切换工作区绝不中断供音。
public struct GlobalMicBannerView: View {
    @ObservedObject var micController: SystemMicController

    public init(micController: SystemMicController) {
        self.micController = micController
    }

    public var body: some View {
        switch micController.status {
        case .idle, .notice:
            EmptyView()

        case .starting(let pcName, _):
            HStack(spacing: 10) {
                ProgressView()
                    .controlSize(.small)
                Text("正在请求向「\(pcName)」供音（等待电脑确认）…")
                    .font(.subheadline.weight(.medium))
                Spacer()
                Button("取消") {
                    micController.stopSystemMicByUser()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(SaydraTheme.liveBannerBackground)

        case .live(let pcName, _, let isMuted):
            HStack(spacing: 12) {
                Circle()
                    .fill(isMuted ? Color.orange : SaydraTheme.primaryAccent)
                    .frame(width: 10, height: 10)

                VStack(alignment: .leading, spacing: 2) {
                    Text(micController.dictationOnly ? "听写中 · 请在听写页结束或取消" : isMuted ? "已静音 · \(pcName)（持续发送静音零帧）" : "正在向「\(pcName)」供音")
                        .font(.subheadline.weight(.semibold))
                    Text("48 kHz · 20 ms · \(micController.currentInputRouteName)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }

                // 实时音量电平条
                GeometryReader { barGeo in
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(Color.primary.opacity(0.12))
                        Capsule()
                            .fill(isMuted ? Color.orange.opacity(0.4) : SaydraTheme.primaryAccent)
                            .frame(width: max(4, barGeo.size.width * CGFloat(isMuted ? 0 : micController.audioLevel)))
                    }
                }
                .frame(width: 72, height: 8)

                Spacer()

                Button {
                    micController.toggleMute()
                } label: {
                    Label(isMuted ? "取消静音" : "静音", systemImage: isMuted ? "mic.slash.fill" : "mic.fill")
                }
                .buttonStyle(.bordered)
                .tint(isMuted ? .orange : SaydraTheme.primaryAccent)
                .controlSize(.small)

                Button(role: .destructive) {
                    micController.stopSystemMicByUser()
                } label: {
                    Label(micController.dictationOnly ? "结束听写" : "停止", systemImage: "stop.fill")
                }
                .buttonStyle(.borderedProminent)
                .tint(.red)
                .controlSize(.small)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(isMuted ? SaydraTheme.mutedBannerBackground : SaydraTheme.liveBannerBackground)
            .overlay(alignment: .bottom) {
                Divider()
            }
        }
    }
}

/// 「通用麦」工作区：将 iPad 作为电脑的 48kHz 无线备用麦克风（可与 Android 手机同时在线协同）。
public struct SystemMicWorkspaceView: View {
    @ObservedObject var lanManager: LanConnectionManager
    @ObservedObject var micController: SystemMicController
    let onOpenPairingSettings: () -> Void

    public init(
        lanManager: LanConnectionManager,
        micController: SystemMicController,
        onOpenPairingSettings: @escaping () -> Void
    ) {
        self.lanManager = lanManager
        self.micController = micController
        self.onOpenPairingSettings = onOpenPairingSettings
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                connectionOverviewCard
                micPrimaryControlCard
                multiDeviceGuideCard
            }
            .padding(16)
            .frame(maxWidth: 820)
            .frame(maxWidth: .infinity)
        }
        .background(SaydraTheme.canvasBackground.ignoresSafeArea())
    }

    private var connectionOverviewCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("电脑连接与虚拟麦状态", systemImage: "desktopcomputer")
                    .font(.headline)
                Spacer()
                Button("配对与连接设置", action: onOpenPairingSettings)
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }

            switch lanManager.phase {
            case .unpaired:
                Text("尚未配对 Windows 电脑。如需把 iPad 当作电脑备用麦克风，请先扫码配对。")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Button("前往扫码或手动配对", action: onOpenPairingSettings)
                    .buttonStyle(SaydraPrimaryButtonStyle())

            case .connecting(let endpoint, let attempt):
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("正在连接 \(endpoint)\(attempt > 0 ? "（第 \(attempt) 次重试）" : "")…")
                        .font(.subheadline)
                }

            case .handshaking(let pcName, let endpoint):
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("正在与「\(pcName)」完成身份与能力握手（\(endpoint)）…")
                        .font(.subheadline)
                }

            case .connected(let pcName, let endpoint):
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.seal.fill")
                        .foregroundStyle(SaydraTheme.primaryAccent)
                    Text("已加密连接：\(pcName)（\(endpoint) · 证书 \(lanManager.activeHost?.certShortCode ?? "")）")
                        .font(.subheadline.weight(.medium))
                }
                if let hello = lanManager.helloState {
                    HStack(spacing: 14) {
                        Label(
                            hello.virtualMicReady
                                ? "虚拟声卡已就绪：\(hello.virtualMicSinkLabel.isEmpty ? "CABLE Input" : hello.virtualMicSinkLabel)"
                                : "电脑未就绪虚拟声卡（请安装/选择 VB-CABLE）",
                            systemImage: hello.virtualMicReady ? "speaker.wave.2.circle.fill" : "exclamationmark.triangle.fill"
                        )
                        .font(.caption)
                        .foregroundStyle(hello.virtualMicReady ? SaydraTheme.primaryAccent : .orange)
                    }
                }

            case .disconnected(let reason):
                Text(reason)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Button("立即重新连接") {
                    lanManager.connect(reasonTag: "mic_page_manual")
                }
                .buttonStyle(.bordered)

            case .pausedByReplacement(let message), .pausedByIdentityAlert(let message), .revoked(let message):
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(.red)
                HStack(spacing: 10) {
                    if lanManager.activeHost != nil {
                        Button("重新连接") {
                            lanManager.connect(reasonTag: "manual_resume")
                        }
                        .buttonStyle(.bordered)
                    }
                    Button("打开配对管理", action: onOpenPairingSettings)
                        .buttonStyle(.bordered)
                }
            }
        }
        .padding(18)
        .background(SaydraTheme.cardBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(SaydraTheme.subtleBorder, lineWidth: 1)
        )
    }

    private var micPrimaryControlCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("电脑通用麦克风（48 kHz 单声道低延迟 PCM）")
                    .font(.headline)
                Spacer()
                Text("输入源：\(micController.currentInputRouteName)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            // 收音场景选择（开麦前可切换）
            HStack(spacing: 10) {
                Text("收音模式：")
                    .font(.subheadline)
                ForEach(SystemMicController.MicCaptureScene.allCases) { scene in
                    let active = (micController.captureScene == scene)
                    Button {
                        micController.captureScene = scene
                    } label: {
                        Text(scene.rawValue)
                            .font(.subheadline.weight(active ? .semibold : .regular))
                    }
                    .buttonStyle(.bordered)
                    .tint(active ? SaydraTheme.primaryAccent : .secondary)
                    .disabled(micController.isOccupyingMicrophone)
                }
            }

            if case .notice(let msg, let isErr) = micController.status {
                Label(msg, systemImage: isErr ? "exclamationmark.circle.fill" : "info.circle.fill")
                    .font(.footnote)
                    .foregroundStyle(isErr ? Color.red : SaydraTheme.primaryAccent)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(SaydraTheme.canvasBackground, in: RoundedRectangle(cornerRadius: 10))
            }

            HStack(spacing: 12) {
                if !micController.status.isActiveOrStarting {
                    Button {
                        Task { await micController.startSystemMic() }
                    } label: {
                        Label("开始向电脑供音", systemImage: "mic.circle.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(SaydraPrimaryButtonStyle())
                    .disabled(!lanManager.phase.isConnected)
                } else {
                    Button {
                        micController.toggleMute()
                    } label: {
                        Label(
                            micController.isMuted ? "取消静音" : "静音（传零帧）",
                            systemImage: micController.isMuted ? "mic.slash.fill" : "mic.fill"
                        )
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .tint(micController.isMuted ? .orange : SaydraTheme.primaryAccent)

                    Button(role: .destructive) {
                        micController.stopSystemMicByUser()
                    } label: {
                        Label(micController.dictationOnly ? "结束听写并输入" : "停止供音", systemImage: "stop.circle.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.red)
                }
            }

            if micController.status.isActiveOrStarting {
                HStack(spacing: 18) {
                    Text("已发送帧：\(micController.sentFrames)（20 ms/帧）")
                    Text("拥塞丢旧帧：\(micController.droppedLocalFrames)")
                }
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
            }
        }
        .padding(18)
        .background(SaydraTheme.cardBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(SaydraTheme.subtleBorder, lineWidth: 1)
        )
    }

    private var multiDeviceGuideCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("与 Android 手机双设备同时在线协同说明", systemImage: "ipad.and.iphone")
                .font(.subheadline.weight(.semibold))

            Text("1. iPad 与 Android 手机各自使用独立配对身份，可同时在线且互不踢下线。")
            Text("2. 若手机正在推流或失效：可在 Windows 电脑首页将主麦克风切换到本 iPad（旧手机会自动收到 primary_changed 停止供音），随后在 iPad 点击「开始向电脑供音」。")
            Text("3. 供音期间切换到「拍题」「AI 草稿」、分屏或打开系统分享面板，通用麦均会持续保持连接与推流。")
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(SaydraTheme.cardBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(SaydraTheme.subtleBorder, lineWidth: 1)
        )
    }
}
