import SwiftUI

struct VoiceStudyView: View {
    @ObservedObject var mic: SystemMicController
    @ObservedObject var lan: LanConnectionManager
    let study: Bool

    var body: some View {
        ScrollView {
            VStack(spacing: 18) {
                Text(study ? "英语精听" : "语音听写").font(.title2.bold())
                if !lan.phase.isConnected {
                    Label("请在设置中连接电脑", systemImage: "wifi.slash")
                }
                Group {
                    if study {
                        Text("在电脑托盘打开英语精听，选择音频和字幕。")
                        remote("重听本句", "repeat")
                        remote("播放 / 暂停", "play")
                        HStack { remote("上一句", "previous"); remote("下一句", "next") }
                        HStack { remote("减速", "slower"); remote("加速", "faster") }
                        remote("显示 / 隐藏原文", "reveal")
                    } else {
                        dictation
                    }
                }
                .disabled(!lan.phase.isConnected || mic.pendingAction != nil)
                .controlSize(.large)
                .buttonStyle(.bordered)
                if case .notice(let message, _) = mic.status { Text(message).font(.callout) }
                Text(mic.controlNotice).font(.callout).foregroundStyle(.secondary)
            }
            .frame(maxWidth: 420)
            .padding()
            .frame(maxWidth: .infinity)
        }
    }

    private func remote(_ title: String, _ command: String) -> some View {
        Button { mic.control(command) } label: {
            Text(title).frame(maxWidth: .infinity, minHeight: 44)
        }
    }

    @ViewBuilder private var dictation: some View {
        switch mic.status {
        case .idle, .notice:
            Text("电脑输入设备请选择手机麦克风（局域网），并将光标放到输入位置。")
            Button("开始听写") { Task { await mic.startSystemMic(dictate: true) } }
                .buttonStyle(.borderedProminent)
        case .starting:
            ProgressView("正在连接音频…")
        case .live(_, _, let muted):
            if muted { Text("麦克风已静音").foregroundStyle(.orange) }
            ProgressView(value: Double(max(0, min(1, mic.audioLevel))))
            if mic.dictationOnly {
                Button("结束听写并输入") { mic.stopSystemMicByUser() }
                Button("取消听写", role: .destructive) { mic.stopSystemMicByUser(cancel: true) }
            } else if mic.parallelToken != nil {
                Text("并行听写 · 通用麦继续供音")
                remote("结束听写并输入", "finish")
                remote("取消听写", "cancel")
            } else {
                Text("通用麦正在供音，其他使用虚拟麦的应用也能听到听写内容。")
                remote("开始并行听写", "begin").disabled(muted)
            }
        }
    }
}
