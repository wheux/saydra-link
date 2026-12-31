import PhotosUI
import SaydraLinkCore
import SwiftUI
import UIKit

/// 设置与连接管理页：收纳扫码/相册识码/手动配对、扫码目标确认卡片（A3）、换 IP 同证书核验、已授权电脑二次确认删除（B08）、
/// 30s 短断恢复开关、Keychain 异常告警（B11）、隐私说明与脱敏诊断。
public struct SettingsSheetView: View {
    @ObservedObject var lanManager: LanConnectionManager
    @ObservedObject var micController: SystemMicController
    @ObservedObject var diagnostics: DiagnosticStore
    @Environment(\.dismiss) private var dismiss

    @AppStorage("saydra.ipad.deviceName") private var deviceName: String = "学习 iPad Pro"

    @State private var showQRScanner = false
    @State private var qrPhotoPickerItem: PhotosPickerItem?
    @State private var pendingConfirmedQR: PairingQRPayload?
    @State private var hostPendingRemoval: PairedHostCredential?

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
                if let kcError = lanManager.lastKeychainErrorMessage {
                    Section {
                        Label(kcError, systemImage: "exclamationmark.shield.fill")
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }
                deviceIdentitySection
                if let pendingQR = pendingConfirmedQR {
                    scannedQRConfirmationSection(payload: pendingQR)
                }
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
                    ZStack(alignment: .bottom) {
                        IPadQRScannerSheet(
                            onCodeScanned: { raw in
                                showQRScanner = false
                                prepareQRConfirmation(rawJSON: raw, sourceTag: "camera")
                            },
                            onFailure: { err in
                                showQRScanner = false
                                setFeedback(err, isError: true)
                            },
                            onDiagnosticStage: { category, code in
                                diagnostics.record(category: category, code: code)
                            }
                        )
                        .ignoresSafeArea()

                        // A3：扫码取景页内提供「从相册/截图识码」与「改用手动配对」一键兜底
                        HStack(spacing: 12) {
                            PhotosPicker(selection: $qrPhotoPickerItem, matching: .images) {
                                Label("相册/截图识码", systemImage: "photo.on.rectangle")
                                    .font(.subheadline.weight(.medium))
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 10)
                                    .background(.ultraThinMaterial, in: Capsule())
                            }
                            .buttonStyle(.plain)

                            Button {
                                showQRScanner = false
                                setFeedback("请在下方的「手动输入配对码」区域填写电脑 IP、8 位证书短码和 6 位一次性配对码。", isError: false)
                            } label: {
                                Label("改用手动配对", systemImage: "keyboard")
                                    .font(.subheadline.weight(.medium))
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 10)
                                    .background(.ultraThinMaterial, in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.bottom, 28)
                    }
                    .navigationTitle("扫描电脑端「手机互联」配对二维码")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("关闭") { showQRScanner = false }
                        }
                    }
                }
            }
            .onChange(of: qrPhotoPickerItem) { _, newItem in
                guard let newItem else { return }
                Task {
                    await decodeQRFromPickedPhoto(newItem)
                    qrPhotoPickerItem = nil
                }
            }
            // B08：移除已授权电脑二次确认，且明确说明不会影响当前正在连接的其他电脑
            .confirmationDialog(
                "确认移除「\(hostPendingRemoval?.pcName ?? "")」的本机配对授权？",
                isPresented: Binding(
                    get: { hostPendingRemoval != nil },
                    set: { if !$0 { hostPendingRemoval = nil } }
                ),
                titleVisibility: .visible
            ) {
                Button("移除本机授权", role: .destructive) {
                    guard let host = hostPendingRemoval else { return }
                    hostPendingRemoval = nil
                    if micController.isOccupyingMicrophone && lanManager.activeHost?.serverId == host.serverId {
                        micController.stopSystemMicByUser()
                    }
                    if lanManager.forgetHost(serverId: host.serverId) {
                        setFeedback("已移除「\(host.pcName)」的本机授权", isError: false)
                    } else if let err = lanManager.lastKeychainErrorMessage {
                        setFeedback(err, isError: true)
                    }
                }
                Button("取消", role: .cancel) {
                    hostPendingRemoval = nil
                }
            } message: {
                if let host = hostPendingRemoval {
                    if lanManager.activeHost?.serverId == host.serverId {
                        Text("将断开与「\(host.pcName)」的当前连接并删除本地 Keychain 凭据。")
                    } else {
                        Text("仅删除「\(host.pcName)」的本地授权记录，不会中断当前正在连接的电脑或通用麦。")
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

    /// A3：扫码后先展示目标电脑名称、地址、8 位证书短码与倒计时，经用户确认后再提交消耗一次性配对码。
    private func scannedQRConfirmationSection(payload: PairingQRPayload) -> some View {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let remainSeconds = max(0, Int((payload.exp - nowMs) / 1000))
        let shortCode = PairingValidator.formatShortCode(payload.fp)

        return Section("请核对扫码目标电脑（尚未消费配对码）") {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Label(payload.name, systemImage: "desktopcomputer")
                        .font(.headline)
                    Spacer()
                    Text(remainSeconds > 0 ? "约剩 \(remainSeconds) 秒" : "已过期")
                        .font(.caption.monospacedDigit().weight(.semibold))
                        .foregroundStyle(remainSeconds > 0 ? SaydraTheme.primaryAccent : .red)
                }

                Text("目标地址：\(payload.ips.map { "\($0):\(payload.port)" }.joined(separator: " / "))")
                    .font(.caption.monospaced())
                Text("8 位证书短码：\(shortCode)")
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(SaydraTheme.primaryAccent)

                if micController.isOccupyingMicrophone {
                    Text("提示：当前通用麦正在供音，确认配对后会先安全停止当前供音并切换到新连接。")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }

                HStack(spacing: 12) {
                    Button {
                        Task { await confirmAndExecuteQRPairing(payload: payload) }
                    } label: {
                        Label(isPairingBusy ? "正在配对…" : "确认并配对", systemImage: "checkmark.shield.fill")
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(SaydraTheme.primaryAccent)
                    .disabled(isPairingBusy || remainSeconds == 0)

                    Button("取消", role: .cancel) {
                        pendingConfirmedQR = nil
                    }
                    .buttonStyle(.bordered)
                    .disabled(isPairingBusy)
                }
            }
            .padding(.vertical, 4)
        }
    }

    private var activePairingSection: some View {
        Section("电脑配对与连接（无需 iPhone）") {
            HStack(spacing: 12) {
                Button {
                    showQRScanner = true
                } label: {
                    Label(
                        isPairingBusy ? "正在验证证书并配对…" : "摄像头扫码配对（推荐）",
                        systemImage: "qrcode.viewfinder"
                    )
                }
                .disabled(isPairingBusy)

                Spacer()

                PhotosPicker(selection: $qrPhotoPickerItem, matching: .images) {
                    Label("相册识码", systemImage: "photo")
                        .font(.subheadline)
                }
                .disabled(isPairingBusy)
            }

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
                                if lanManager.phase.isConnected || lanManager.phase.isHandshakingOrConnecting {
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
                                    _ = lanManager.selectHost(host)
                                }
                                .font(.caption)
                            }

                            Spacer()

                            Button("移除本机授权", role: .destructive) {
                                hostPendingRemoval = host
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
            Text("默认关闭（断线重连仅恢复连接，不自动开麦）。开启后，仅当本应用处于前台、30 秒内重连同一已固定证书电脑且期间无手动停止、无其他设备接管时恢复供音；断网前处于静音态将保持静音恢复。")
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

    private func prepareQRConfirmation(rawJSON: String, sourceTag: String) {
        do {
            let qr = try PairingValidator.parseAndValidateQR(rawJSON: rawJSON)
            diagnostics.record(category: "qr_validated", code: "\(sourceTag)_ok")
            pendingConfirmedQR = qr
            setFeedback("已识别目标电脑「\(qr.name)」，请核对上方 8 位证书短码后点击「确认并配对」。", isError: false)
        } catch {
            diagnostics.record(category: "qr_validated", code: "\(sourceTag)_invalid")
            setFeedback(error.localizedDescription, isError: true)
        }
    }

    private func decodeQRFromPickedPhoto(_ item: PhotosPickerItem) async {
        showQRScanner = false
        guard let data = try? await item.loadTransferable(type: Data.self),
              let image = UIImage(data: data),
              let qrText = QRCodeImageDecoder.decodeQRString(from: image) else {
            diagnostics.record(category: "qr_detected", code: "photo_not_found")
            setFeedback("未在所选图片中识别到配对二维码，请确认二维码清晰完整或改用手动配对。", isError: true)
            return
        }
        diagnostics.record(category: "qr_detected", code: "photo_ok")
        prepareQRConfirmation(rawJSON: qrText, sourceTag: "photo")
    }

    private func confirmAndExecuteQRPairing(payload: PairingQRPayload) async {
        isPairingBusy = true
        defer { isPairingBusy = false }

        // B05：开始重新配对前先停止旧连接上的通用麦会话
        if micController.isOccupyingMicrophone {
            micController.stopSystemMicByUser()
        }

        do {
            let paired = try await pairingService.pairWithQRCode(payload: payload, deviceName: deviceName)
            diagnostics.record(category: "pair_http", code: "qr_ok")
            pendingConfirmedQR = nil
            if lanManager.savePairedHostAndConnect(paired) {
                setFeedback("已与「\(paired.pcName)」完成证书固定与配对（短码 \(paired.certShortCode)）", isError: false)
            } else if let err = lanManager.lastKeychainErrorMessage {
                setFeedback(err, isError: true)
            }
        } catch {
            diagnostics.record(category: "pair_http", code: "qr_failed")
            setFeedback(error.localizedDescription, isError: true)
        }
    }

    private func performManualPairing() async {
        isPairingBusy = true
        defer { isPairingBusy = false }
        let port = Int(manualPort.trimmingCharacters(in: .whitespaces)) ?? 48765

        if micController.isOccupyingMicrophone {
            micController.stopSystemMicByUser()
        }

        do {
            let paired = try await pairingService.pairManually(
                hostIP: manualIP,
                port: port,
                pairCode: manualPairCode,
                certShortCode: manualShortCode,
                deviceName: deviceName
            )
            diagnostics.record(category: "pair_http", code: "manual_ok")
            manualPairCode = ""
            if lanManager.savePairedHostAndConnect(paired) {
                setFeedback("手动配对成功：\(paired.pcName)（已固定完整 64 位证书指纹）", isError: false)
            } else if let err = lanManager.lastKeychainErrorMessage {
                setFeedback(err, isError: true)
            }
        } catch {
            diagnostics.record(category: "pair_http", code: "manual_failed")
            setFeedback(error.localizedDescription, isError: true)
        }
    }

    private func performAddressUpdate(existing: PairedHostCredential) async {
        isPairingBusy = true
        defer { isPairingBusy = false }
        let port = Int(updateNewPort.trimmingCharacters(in: .whitespaces)) ?? existing.port

        if micController.isOccupyingMicrophone {
            micController.stopSystemMicByUser()
        }

        do {
            let updated = try await pairingService.verifyExistingHostAtNewAddress(
                existing: existing,
                newIP: updateNewIP,
                newPort: port
            )
            updateNewIP = ""
            if lanManager.savePairedHostAndConnect(updated) {
                setFeedback("已核验同一电脑证书与 serverId，新地址 \(updated.activeIP):\(updated.port) 已生效", isError: false)
            } else if let err = lanManager.lastKeychainErrorMessage {
                setFeedback(err, isError: true)
            }
        } catch {
            setFeedback(error.localizedDescription, isError: true)
        }
    }
}
