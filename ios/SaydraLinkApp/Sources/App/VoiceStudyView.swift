import SwiftUI

struct VoiceStudyView: View {
    @ObservedObject var mic: SystemMicController
    @ObservedObject var lan: LanConnectionManager
    let study: Bool
    @AppStorage("study.daily") private var daily = false

    @AppStorage("study.single") private var single = true
    private var prefix: String { daily && single ? "single." : "" }

    @GestureState private var heldMode = ""
    @State private var peek = ""
    @State private var answer = ""
    @State private var checked = false
    @State private var filter = 0
    @State private var showTools = false
    @Environment(\.scenePhase) private var scene
    private var info: [String:String] { lan.phase.isConnected && lan.studyInfo["source"] == source ? lan.studyInfo : [:] }
    private var reasons: [String] { ["未分类","连读","弱读","生词","熟词生音","语速","发音","句子结构","句意理解"] }
    private var source: String { daily ? (single ? "single" : "daily") : "study" }
    private func refresh() {
        guard study && lan.phase.isConnected && scene == .active else { return }
        lan.queryStudy(source, peek: peek, check: checked)
    }
    var body: some View {
        ScrollView {
            VStack(spacing: 14) {
                HStack {
                    Text(study ? "英语精听" : "语音听写").font(.title2.bold())
                    Spacer()
                    Label(lan.phase.isConnected ? "已连接" : "请在设置中连接电脑", systemImage: "wifi")
                        .font(.caption).foregroundStyle(lan.phase.isConnected ? Color.teal : Color.secondary)
                }
                if study {
                    Picker("播放器", selection: $daily) {
                        Text("Saydra 精听").tag(false)
                        Text("每日英语").tag(true)
                    }.pickerStyle(.segmented)
                    if daily {
                        Picker("电脑当前页面", selection: $single) {
                            Text("单句精听").tag(true)
                            Text("阅读").tag(false)
                        }.pickerStyle(.segmented)
                    }
                    panel
                    Text(mic.controlNotice).font(.callout).foregroundStyle(.secondary)
                    Group {
                        transport
                        captions
                        if !daily { tools }
                    }.disabled(!lan.phase.isConnected || mic.pendingAction != nil || (daily && info["mode"] == "off"))
                } else {
                    dictation.disabled(!lan.phase.isConnected || mic.pendingAction != nil)
                    Text(mic.controlNotice).font(.callout)
                }
                if case .notice(let message, _) = mic.status { Text(message).font(.footnote) }
            }.buttonStyle(.bordered).tint(.teal)
            .frame(maxWidth: study ? 710 : 420).padding().frame(maxWidth: .infinity)
        }
        .task(id: source) {
            peek = ""; checked = false; answer = ""
            while !Task.isCancelled {
                refresh()
                try? await Task.sleep(nanoseconds: 850_000_000)
            }
        }
        .onChange(of: info["cue"]) { _,_ in checked = false; answer = ""; peek = "" }
        .onChange(of: heldMode) { _,value in peek = value; refresh() }
        .onChange(of: scene) { _,p in if p != .active { peek = ""; checked = false } }
        .onDisappear { peek = ""; checked = false; refresh() }
    }
    private var panel: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(info["status"] ?? (daily ? "请在电脑托盘启用遥控，并选中电脑当前页面" : "在电脑托盘打开英语精听，导入音频和字幕"))
                .font(.headline).monospacedDigit()
            if let summary = info["summary"] { Text(summary).font(.subheadline) }
            if !daily, let text = info["caption"], !text.isEmpty {
                Text(text).font(.title3).textSelection(.enabled)
            }
            if let note = info["note"], !note.isEmpty { Text(note).font(.footnote) }
        }.frame(maxWidth: .infinity, alignment: .leading).padding()
        .background(.teal.opacity(0.09), in: RoundedRectangle(cornerRadius: 18))
    }
    private var limited: Bool { daily && info["mode"] == "background" }
    private var transport: some View {
        VStack(spacing: 8) {
            HStack {
                remote("上一句","previous").disabled(limited)
                remote(info["playing"] == "1" ? "暂停" : (info["playing"] == "0" ? "播放" : "播放 / 暂停"),"play").buttonStyle(.borderedProminent)
                remote("下一句","next").disabled(limited)
            }
            HStack {
                remote("退 5 秒","back")
                if !daily { remote("重听","repeat") }
                remote("进 5 秒","forward")
            }.disabled(limited)
            if daily {
                HStack { remote("减速","slower"); remote("加速","faster") }.disabled(limited)
            } else {
                HStack {
                    remote("−","slower")
                    ForEach([75,100,125,150], id:\.self) { n in
                        remote(String(format:"%g×", Double(n)/100), "rate.\(n)", info["rate"] == String(n))
                    }
                    remote("＋","faster")
                }.controlSize(.small)
            }
        }
    }
    private var captions: some View {
        VStack(spacing: 8) {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 125))]) {
                ForEach(["none","original","translated","both"],id:\.self) { mode in
                    remote(["none":"全隐藏","original":"仅原文","translated":"仅译文","both":"双语"][mode]!, prefix + mode, info["modeCaption"] == mode)
                }
            }
            if daily {
                HStack { remote("切换原文","reveal"); remote("切换译文","translation") }
            } else {
                HStack { hold("按住看原文","original"); hold("按住看译文","translated") }
            }
        }.disabled(limited)
    }
    private func hold(_ label:String, _ mode:String) -> some View {
        Text(label).frame(maxWidth:.infinity,minHeight:46)
            .background(.teal.opacity(peek == mode ? 0.24 : 0.08), in: RoundedRectangle(cornerRadius: 12))
            .gesture(DragGesture(minimumDistance:0)
                .updating($heldMode) { _,value,_ in value = mode })
    }
    private var tools: some View {
        VStack(spacing: 10) {
            HStack {
                Menu("循环 · " + (info["loop"] ?? "1") + "次") {
                    ForEach([1,2,3,5,0],id:\.self) { n in
                        Button(n == 0 ? "无限" : "\(n) 次") { mic.control("loop.\(n)") }
                    }
                }
                Menu("间隔 " + (info["gap"] ?? "1") + " 秒") {
                    ForEach([0,1,2,3,5],id:\.self) { n in Button("\(n) 秒") { mic.control("gap.\(n)") } }
                }
                remote(info["flow"] == "1" ? "停止流程" : "渐进精听","flow")
            }
            HStack { remote("设 A","markA"); remote("设 B","markB"); remote("清除区间","unmark") }
            Text(info["stats"] ?? "").font(.footnote).foregroundStyle(.secondary)
            notebook
            DisclosureGroup("听写核对",isExpanded:$showTools) {
                TextField("输入听到的英文",text:$answer,axis:.vertical)
                    .autocorrectionDisabled().textFieldStyle(.roundedBorder)
                Button(checked ? "收起答案" : "核对本句") { checked.toggle(); refresh() }
                if checked, let ref = info["answer"], !ref.isEmpty {
                    Text(clean(answer) == clean(ref) ? "正确" : "请对照原文").bold()
                    Text(ref).textSelection(.enabled)
                } else if checked {
                    Text("等待核对，请确认本句有独立英文字幕。").font(.footnote)
                }
            }
            DisclosureGroup("回声跟读") {
                Text("请先开启通用麦。录音在电脑切句时清除。").font(.footnote)
                HStack { remote("听后跟读","echo"); remote("结束录音","done") }
                HStack { remote("播放录音","mine"); remote("连续对比","compare") }
            }
        }
    }
    private var notebook: some View {
        VStack {
            HStack {
                remote(info["star"] == "1" ? "取消收藏" : "收藏","star")
                Menu("标记错因") {
                    ForEach(reasons.indices,id:\.self) { n in Button(reasons[n]) { mic.control("reason.\(n)") } }
                }
                remote("复习","review")
            }
            DisclosureGroup("本课错句本 · " + (info["stars"] ?? "0") + " 句") {
                Picker("按错因筛选",selection:$filter) {
                    Text("全部").tag(0)
                    ForEach(reasons.indices,id:\.self) { n in Text(reasons[n]).tag(n+1) }
                }.onChange(of:filter) { _,value in mic.control("filter.\(value)") }
                HStack { remote("到期复习","due"); remote("记住了","known"); remote("再练","again") }
                Text(info["reason"] ?? "").font(.footnote)
            }
        }
    }
    private func clean(_ text:String) -> String {
        text.lowercased().filter { $0 != "'" && $0 != "’" }
            .split(whereSeparator: { !$0.isLetter && !$0.isNumber }).joined(separator: " ")
    }
    private func remote(_ title: String, _ command: String, _ selected:Bool = false) -> some View {
        Button { mic.control(study && daily ? "daily." + command : command) } label: {
            Text(title).frame(maxWidth: .infinity, minHeight: 38).minimumScaleFactor(0.72)
        }.background(.teal.opacity(selected ? 0.19 : 0),in:RoundedRectangle(cornerRadius:10))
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
