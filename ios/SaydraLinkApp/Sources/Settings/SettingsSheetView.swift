import SaydraLinkCore
import SwiftUI
import UIKit

/// 设置与连接管理页：收纳扫码/手动配对、换 IP 同证书核验、已授权电脑管理、30s 短断恢复开关、隐私说明与脱敏诊断。
public struct SettingsSheetView: View {
    @ObservedObject var lanManager: LanConnectionManager
    @ObservedObject var micController: SystemMicController
    @ObservedObject var diagnostics: DiagnosticStore
    @Environment(\.dismiss) private var dismiss

    @AppStorage("saydra.ipad.deviceName") private var deviceName: String = "学习 iPad Pro"

    @State private var showQRScanner = false
    @State private var manualIP: String = ""
    @State private var manualPort: String = "48765"
    @State private var manualPairCode: String = ""
    @State private var manualShortCode: String = ""
    @State private var updateNewIP: String = ""
    @State private var updateNewPort: String = "48765"
    @State private var isPairingBusy = false
    @State private var feedbackMessage: String?
    @State private var isFeedbackError = false

    private let pairingService = PairingAndOCRService()

    public init(
        lanManager: LanConnectionManager,
        micController: SystemMicController,
        diagnostics: DiagnosticStore
    ) {
        self.lanManager = lanManager
        self.micController = micController
        self.diagnostics = diagnostics
    }

    public var body: some View {
        NavigationStack {
            Form {
                deviceIdentitySection
                activePairingSection
                manualPairDisclosureSection
                if let current = lanManager.activeHost {
                    updateHostIPSection(current: current)
                }
                micRecoveryPolicySection
                privacySummarySection
                diagnosticsSection
            }
            .navigationTitle("设置 · 配对与隐私诊断")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .sheet(isPresented: $showQRScanner) {
                NavigationStack {
                    IPadQRScannerSheet(
                        onCodeScanned: { raw in
                            showQRScanner = false
                            Task { await performQRPairing(rawJSON: raw) }
                        },
                        onFailure: { err in
                            showQRScanner = false
                            setFeedback(err, isError: true)
                        }
                    )
                    .ignoresSafeArea()
                    .navigationTitle("扫描电脑端「手机互联」配对二维码")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("关闭") { showQRScanner = false }
                        }
                    }
                }
            }
        }
    }

    private var deviceIdentitySection: some View {
        Section("本机展示名称") {
            TextField("例如：学习 iPad Pro", text: $deviceName)
            Text("配对后显示在 Windows 电脑首页的在线设备切换列表中。每台设备独立签发本机专属 Keychain 令牌，切勿从 Android 复制凭据。")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var activePairingSection: some View {
        Section("电脑配对与连接（无需 iPhone）") {
            Button {
                showQRScanner = true
            } label: {
                Label(
                    isPairingBusy ? "正在验证证书并配对…" : "用 iPad 摄像头扫码配对（推荐）",
                    systemImage: "qrcode.viewfinder"
                )
            }
            .disabled(isPairingBusy)

            if let msg = feedbackMessage {
                Text(msg)
                    .font(.footnote)
                    .foregroundStyle(isFeedbackError ? .red : SaydraTheme.primaryAccent)
            }

            if lanManager.pairedHosts.isEmpty {
                Text("当前没有已保存的电脑授权。拒绝局域网权限或未配对电脑时，仍可完整使用本地拍题与系统分享。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(lanManager.pairedHosts) { host in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(host.pcName)
                                .font(.subheadline.weight(.semibold))
                            if lanManager.activeHost?.serverId == host.serverId {
                                Text("当前目标")
                                    .font(.caption2.weight(.bold))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(SaydraTheme.liveBannerBackground, in: Capsule())
                            }
                            Spacer()
                            Text("\(host.activeIP):\(host.port)")
                                .font(.caption.monospaced())
                                .foregroundStyle(.secondary)
                        }
                        Text("证书短码：\(host.certShortCode) · 设备 ID：\(host.deviceId)")
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)

                        HStack(spacing: 12) {
                            if lanManager.activeHost?.serverId == host.serverId {
                                if lanManager.phase.isConnected {
                                    Button("断开连接") {
                                        if micController.isOccupyingMicrophone {
                                            micController.stopSystemMicByUser()
                                        }
                                        lanManager.disconnect(reasonTag: "settings_disconnect")
                                    }
                                    .font(.caption)
                                } else {
                                    Button("立即连接") {
                                        lanManager.connect(reasonTag: "settings_connect")
                                    }
                                    .font(.caption)
                                }
                            } else {
                                Button("切换到此电脑") {
                                    if micController.isOccupyingMicrophone {
                                        micController.stopSystemMicByUser()
                                    }
                                    lanManager.selectHost(host)
                                }
                                .font(.caption)
                            }

                            Spacer()

                            Button("移除本机授权", role: .destructive) {
                                if micController.isOccupyingMicrophone && lanManager.activeHost?.serverId == host.serverId {
                                    micController.stopSystemMicByUser()
                                }
                                lanManager.forgetHost(serverId: host.serverId)
                            }
                            .font(.caption)
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
        }
    }

    private var manualPairDisclosureSection: some View {
        Section("手动输入配对码（摄像头不便扫码时）") {
            TextField("电脑局域网 IP（如 192.168.1.20）", text: $manualIP)
                .keyboardType(.numbersAndPunctuation)
                .autocorrectionDisabled()
            TextField("端口（默认 48765）", text: $manualPort)
                .keyboardType(.numberPad)
            TextField("电脑显示的 8 位证书短码（如 A1B2-C3D4）", text: $manualShortCode)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
            TextField("一次性 6 位数字配对码", text: $manualPairCode)
                .keyboardType(.numberPad)

            Button("核验 8 位短码并配对") {
                Task { await performManualPairing() }
            }
            .disabled(isPairingBusy || manualIP.isEmpty || manualPairCode.isEmpty || manualShortCode.isEmpty)
        }
    }

    private func updateHostIPSection(current: PairedHostCredential) -> some View {
        Section("路由器换 IP 后更新电脑地址（复用原授权）") {
            TextField("电脑新局域网 IP", text: $updateNewIP)
                .keyboardType(.numbersAndPunctuation)
            TextField("端口", text: $updateNewPort)
                .keyboardType(.numberPad)
            Button("用已固定证书和 serverId 核验并重连") {
                Task { await performAddressUpdate(existing: current) }
            }
            .disabled(isPairingBusy || updateNewIP.trimmingCharacters(in: .whitespaces).isEmpty)
            Text("仅当新地址上的 TLS 完整证书指纹与原电脑 serverId 完全一致时才更新地址，绝不泄露令牌给陌生主机。")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var micRecoveryPolicySection: some View {
        Section("通用麦连接恢复策略") {
            Toggle("30 秒内前台网络短断自动恢复供音", isOn: $micController.autoResumeWithin30sEnabled)
            Text("默认关闭（断线重连仅恢复连接，不自动开麦）。开启后，仅当本应用处于前台、30 秒内重连同一已固定证书电脑且期间无手动停止、无其他设备接管时恢复供音。")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var privacySummarySection: some View {
        Section("权限与隐私边界") {
            Text("• 拍题图片仅存本机沙盒并排除云备份；通过分享面板或导出文件时自动重新编码剥离 GPS 与 EXIF 拍摄信息。")
            Text("• 配对令牌仅存于本机 Keychain（ThisDeviceOnly），不在日志、剪贴板或截图中暴露。")
            Text("• 电脑公式 OCR 仅在你在拍题页主动点选并确认弹窗后按页发送，默认绝不调用。")
        }
        .font(.caption)
        .foregroundStyle(.secondary)
    }

    private var diagnosticsSection: some View {
        Section("脱敏运行诊断（共 \(diagnostics.entries.count) 条）") {
            HStack {
                Button("复制诊断摘要") {
                    UIPasteboard.general.string = diagnostics.exportPlainTextSummary()
                    setFeedback("已复制脱敏诊断摘要（不含任何题目、口述正文、二维码或令牌）", isError: false)
                }
                Spacer()
                Button("清空记录", role: .destructive) {
                    diagnostics.clear()
                }
                .disabled(diagnostics.entries.isEmpty)
            }

            ForEach(diagnostics.entries.prefix(25)) { item in
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(item.category) · \(item.code)")
                        .font(.caption.monospaced().weight(.medium))
                    HStack {
                        Text(Date(timeIntervalSince1970: TimeInterval(item.timestampMs) / 1000.0).formatted(date: .omitted, time: .standard))
                        if let r = item.audioRoute { Text("route=\(r)") }
                        if let f = item.frameStats { Text(f) }
                    }
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                }
            }
        }
    }

    // MARK: - 配对动作

    private func setFeedback(_ msg: String, isError: Bool) {
        feedbackMessage = msg
        isFeedbackError = isError
    }

    private func performQRPairing(rawJSON: String) async {
        isPairingBusy = true
        defer { isPairingBusy = false }
        do {
            let qr = try PairingValidator.parseAndValidateQR(rawJSON: rawJSON)
            let paired = try await pairingService.pairWithQRCode(payload: qr, deviceName: deviceName)
            lanManager.savePairedHostAndConnect(paired)
            setFeedback("已与「\(paired.pcName)」完成证书固定与配对（短码 \(paired.certShortCode)）", isError: false)
        } catch {
            setFeedback(error.localizedDescription, isError: true)
        }
    }

    private func performManualPairing() async {
        isPairingBusy = true
        defer { isPairingBusy = false }
        let port = Int(manualPort.trimmingCharacters(in: .whitespaces)) ?? 48765
        do {
            let paired = try await pairingService.pairManually(
                hostIP: manualIP,
                port: port,
                pairCode: manualPairCode,
                certShortCode: manualShortCode,
                deviceName: deviceName
            )
            manualPairCode = ""
            lanManager.savePairedHostAndConnect(paired)
            setFeedback("手动配对成功：\(paired.pcName)（已固定完整 64 位证书指纹）", isError: false)
        } catch {
            setFeedback(error.localizedDescription, isError: true)
        }
    }

    private func performAddressUpdate(existing: PairedHostCredential) async {
        isPairingBusy = true
        defer { isPairingBusy = false }
        let port = Int(updateNewPort.trimmingCharacters(in: .whitespaces)) ?? existing.port
        do {
            let updated = try await pairingService.verifyExistingHostAtNewAddress(
                existing: existing,
                newIP: updateNewIP,
                newPort: port
            )
            updateNewIP = ""
            lanManager.savePairedHostAndConnect(updated)
            setFeedback("已核验同一电脑证书与 serverId，新地址 \(updated.activeIP):\(updated.port) 已生效", isError: false)
        } catch {
            setFeedback(error.localizedDescription, isError: true)
        }
    }
}
