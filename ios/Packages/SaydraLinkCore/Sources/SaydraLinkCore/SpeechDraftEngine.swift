import Foundation

/// 分段 AI 草稿角色标签（严格对齐桌面端 `Conversation.tsx` 与交接书第 3 节）。
public enum DraftPartRole: String, CaseIterable, Codable, Equatable, Sendable {
    case requirement = "要求"
    case background = "背景"
    case constraint = "限制"
    case acceptance = "验收"
    case question = "问题"
}

/// 分段 AI 草稿整理目标模板。
public enum DraftComposeGoal: String, CaseIterable, Codable, Equatable, Sendable {
    case directQuestion = "直接提问"
    case discussFirst = "先讨论"
    case handoffToCodex = "交给 Codex"

    public var headingLine: String {
        switch self {
        case .directQuestion:
            return ""
        case .discussFirst:
            return "请先讨论可选方案和取舍，暂时不要执行。"
        case .handoffToCodex:
            return "请按以下要求修改并验证，完成后说明改动和验证结果。"
        }
    }
}

public struct DraftSegment: Identifiable, Codable, Equatable, Sendable {
    public var id: UUID
    public var role: DraftPartRole
    public var text: String

    public init(id: UUID = UUID(), role: DraftPartRole = .requirement, text: String) {
        self.id = id
        self.role = role
        self.text = text
    }
}

/// 口述收集口令检测结果。
public enum DraftVoiceDirective: Equatable, Sendable {
    case withdrawLastSegment
    case pauseCollection
    case appendSegment(String)
}

/// 与 `desktop/src/shared/speech-engine.ts` 及 `Conversation.tsx` 行为对齐的本地口语清理、改口纠错与草稿组装引擎。
public enum SpeechDraftEngine {
    private struct ProperNounRule: Decodable {
        let from: [String]
        let to: String
    }

    private struct SharedRulesContainer: Decodable {
        let properNouns: [ProperNounRule]
    }

    private static let loadedProperNouns: [ProperNounRule] = {
        guard let url = Bundle.module.url(forResource: "subject-rules", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(SharedRulesContainer.self, from: data) else {
            return [
                ProperNounRule(from: ["chat gpt", "chatgpt"], to: "ChatGPT"),
                ProperNounRule(from: ["codex", "code x"], to: "Codex"),
                ProperNounRule(from: ["github", "git hub"], to: "GitHub"),
                ProperNounRule(from: ["latex", "la tex"], to: "LaTeX"),
                ProperNounRule(from: ["markdown", "mark down"], to: "Markdown")
            ]
        }
        return decoded.properNouns
    }()

    /// 解析单次口述输入是否命中「撤回上一段」或「暂停收集/结束收集」口令。
    public static func classifyDictatedInput(_ raw: String) -> DraftVoiceDirective? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let normalizedCommand = trimmed.replacingOccurrences(
            of: #"[。！!？?，,]+$"#,
            with: "",
            options: .regularExpression
        )
        switch normalizedCommand {
        case "撤回上一段":
            return .withdrawLastSegment
        case "暂停收集", "结束收集":
            return .pauseCollection
        default:
            return .appendSegment(trimmed)
        }
    }

    /// 1. 口语填充词与呼吸标记清理（保留“嗯哼”“呃逆”“那个点”“额外”等正常语义）。
    public static func cleanOralFillers(_ text: String) -> String {
        var out = regexReplace(
            text,
            pattern: #"(?:【(?:呼吸声|吸气声|喘气声)】|\[(?:呼吸声|吸气声|喘气声|breath(?:ing)?|inhale)\])"#,
            template: "",
            caseInsensitive: true
        )
        let trimmedCheck = out.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedCheck.range(of: #"^嗯+[。！!]?$"#, options: .regularExpression) != nil {
            return trimmedCheck
        }

        out = regexReplace(out, pattern: #"(?:[嗯呃]+)(?![哼逆])(?=[，,。！？!?、…\s]|$)"#, template: "")
        out = regexReplace(
            out,
            pattern: #"(^|[，,。！？!?、…\n \t])(?:[嗯呃](?![哼逆])|[啊额](?=[，,。！？!?、…\s]|$)|(?:那个|就是说|然后呢)(?=[，,、…\s]))"#,
            template: "$1"
        )
        out = regexReplace(out, pattern: #"([，,])\s*(?:就是|那个|就是说|然后呢|对吧)\s*(?=[，,])"#, template: "")

        if out != text {
            out = regexReplace(out, pattern: #"^[。…，,、 \t]+"#, template: "")
            out = regexReplace(out, pattern: #"[，,、… \t]+(?=[。！？，,!?])"#, template: "")
            out = regexReplace(out, pattern: #"([。！？!?])[。，,、… \t]+"#, template: "$1")
            out = regexReplace(out, pattern: #"[,，、… \t]+$"#, template: "")
        }

        out = regexReplace(out, pattern: #"我想那个[，,\s]*(?:就是)?"#, template: "我想")
        out = regexReplace(out, pattern: #"就是我想(?:那个)?[，,\s]*(?:就是)?"#, template: "我想")
        out = regexReplace(out, pattern: #"([想问看说做写改把])\s*那个[，,\s]+(?:就是)?"#, template: "$1")
        out = regexReplace(out, pattern: #"^[，,、\s]+"#, template: "")
        out = regexReplace(out, pattern: #"[，,]{2,}"#, template: "，")
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// 2. 口吃与连续重复短语去重（严格保护 `AA`、`aa`、`11`、`-3.2`、`看看`、`是是非非`）。
    public static func deduplicateStutter(_ text: String) -> String {
        var out = text
        out = regexReplace(out, pattern: #"([\u4e00-\u9fff]{2,6})[，,\s]+\1"#, template: "$1")
        out = regexReplace(out, pattern: #"(不要|这个|那个|就是|应该|可以|帮我|看一下|要做的)\s*\1"#, template: "$1")
        out = out.replacingOccurrences(of: "其其他", with: "其他")
        out = regexReplace(out, pattern: #"(需要|我们|能不能|想要|然后)\1"#, template: "$1")

        // 处理单字口吃「我我觉得」「就就先」「把把」，同时保护「是是非非」
        if let re = try? NSRegularExpression(pattern: #"(我|就|把|让|给|是)\1(?=[\u4e00-\u9fff])"#) {
            let ns = out as NSString
            let matches = re.matches(in: out, range: NSRange(location: 0, length: ns.length)).reversed()
            for m in matches {
                let ch = ns.substring(with: m.range(at: 1))
                let afterIdx = m.range.location + m.range.length
                let tailLen = min(2, ns.length - afterIdx)
                let tail = tailLen > 0 ? ns.substring(with: NSRange(location: afterIdx, length: tailLen)) : ""
                if ch == "是" && tail.hasPrefix("非") {
                    continue
                }
                out = (out as NSString).replacingCharacters(in: m.range, with: ch)
            }
        }
        return out
    }

    /// 3. 明确改口纠错：仅在同类槽位主动改口时采用最后确认值；严格保留正常否定、推理、公式、题号、基因型与负数。
    public static func applySelfCorrection(_ text: String) -> String {
        var out = text
        let cue = #"[，,、 ]+(?:啊|哦|噢|嗯|呃)?(?:不对|说错了|我刚才说错了|改成|算了)[，,、 ]*(?:应该是|还是|是|改成)?\s*"#
        let slots = [
            #"(?:安装到|保存到|放到|发送到|切换到)?\s*[A-Za-z]\s*盘"#,
            #"[一二三四五六七八九十两\d]{1,3}点(?:半|[一二三四五六七八九十两\d]+分)?"#,
            #"选[项]?\s*[A-D]"#,
            #"(?:周|星期)[一二三四五六日天]"#
        ]

        let leadingVerbs = ["安装到", "保存到", "放到", "发送到", "切换到"]

        for slot in slots {
            guard let rule = try? NSRegularExpression(pattern: "(\(slot))\(cue)(\(slot))") else { continue }
            for _ in 0..<6 {
                let ns = out as NSString
                guard let match = rule.firstMatch(in: out, range: NSRange(location: 0, length: ns.length)) else {
                    break
                }
                let beforeRaw = ns.substring(with: match.range(at: 1))
                let afterTrimmed = ns.substring(with: match.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines)
                let matchedVerb = leadingVerbs.first { beforeRaw.trimmingCharacters(in: .whitespaces).hasPrefix($0) }

                let replacement: String
                if let verb = matchedVerb,
                   let firstScalar = afterTrimmed.unicodeScalars.first,
                   CharacterSet.letters.contains(firstScalar),
                   firstScalar.isASCII {
                    // 保留与原盘符表达一致的中英文空格习惯（如「保存到 D 盘」或「保存到D 盘」）
                    let hadSpaceAfterVerb = beforeRaw.contains("\(verb) ")
                    replacement = hadSpaceAfterVerb ? "\(verb) \(afterTrimmed)" : "\(verb)\(afterTrimmed)"
                } else {
                    replacement = afterTrimmed
                }
                let next = ns.replacingCharacters(in: match.range, with: replacement)
                if next == out { break }
                out = next
            }
        }

        // 选项字母改口：「选项 A，不对，B」->「选项 B」
        out = regexReplace(
            out,
            pattern: #"(选项?\s*)[A-D][，, ]+(?:啊|哦)?(?:不对|说错了|改成)[，, ]*(?:应该是|是)?([A-D])(?![A-Za-z0-9])"#,
            template: "$1$2"
        )

        // 题号 / 小问 / 步骤改口：「第三题，哦不对，是第四题」->「第四题」
        out = regexReplace(
            out,
            pattern: #"(第[一二三四五六七八九十\d]+[题问步项条个])[，,\s]*(?:哦|噢|嗯|呃)?(?:不对|不是|讲错了|说错了)[，,\s]*(?:应该是|是|改成)?\s*(第[一二三四五六七八九十\d]+[题问步项条个])"#,
            template: "$2"
        )

        // 算术或数值改口：「加三，不对，加五」->「加五」
        if let numRule = try? NSRegularExpression(
            pattern: #"([加减乘除到为成选改])\s*([负一二三四五六七八九十百千万点两\d]+(?:[盘点个次项题问米秒元块%]|次方)?)[，,\s]*(?:哦|噢|嗯)?(?:不对|不是|说错了|算了)[，,\s]*(?:还是|应该是|改成|是)?\s*([加减乘除到为成选改]?\s*[负一二三四五六七八九十百千万点两\d]+(?:[盘点个次项题问米秒元块%]|次方)?)"#
        ) {
            for _ in 0..<4 {
                let ns = out as NSString
                guard let m = numRule.firstMatch(in: out, range: NSRange(location: 0, length: ns.length)) else { break }
                let op = ns.substring(with: m.range(at: 1))
                let cleanedNext = ns.substring(with: m.range(at: 3)).trimmingCharacters(in: .whitespacesAndNewlines)
                let startsWithOp = cleanedNext.range(of: #"^[加减乘除到为成选改]"#, options: .regularExpression) != nil
                let rep = startsWithOp ? cleanedNext : "\(op)\(cleanedNext)"
                out = ns.replacingCharacters(in: m.range, with: rep)
            }
        }

        // 日期 / 时段改口：「明天，不对，后天」「上午，不对，下午」
        out = regexReplace(
            out,
            pattern: #"(今天|明天|后天|昨天|周[一二三四五六日天]|星期[一二三四五六日天]|上午|下午|晚上)[，,\s]*(?:哦|噢)?(?:不对|不是|说错了)[，,\s]*(?:应该是|是)?\s*(今天|明天|后天|昨天|周[一二三四五六日天]|星期[一二三四五六日天]|上午|下午|晚上)"#,
            template: "$2"
        )

        return out
    }

    /// 4. 专有名词大小写规范化（基于 `shared-rules/subject-rules.json`，保护 URL 与文件路径）。
    public static func normalizeProperNouns(_ text: String) -> String {
        var out = text
        for item in loadedProperNouns {
            for alias in item.from {
                let isASCII = alias.utf8.allSatisfy { $0 < 128 }
                let escaped = NSRegularExpression.escapedPattern(for: alias)
                let pattern = isASCII
                    ? "(?<![A-Za-z0-9_./-])\(escaped)(?![A-Za-z0-9_./-])"
                    : escaped
                out = regexReplace(out, pattern: pattern, template: item.to, caseInsensitive: true)
            }
        }
        return out
    }

    /// 对单个口述片段依次执行口语清理、去重、改口纠错与专有名词规范化。
    public static func tidySegmentText(_ raw: String, enableCleanAndCorrection: Bool = true) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        guard enableCleanAndCorrection else { return trimmed }
        return normalizeProperNouns(
            applySelfCorrection(
                deduplicateStutter(
                    cleanOralFillers(trimmed)
                )
            )
        )
    }

    /// 按分段顺序、角色标签和目标模板生成本地指令预览。
    public static func composeLocalPreview(
        segments: [DraftSegment],
        goal: DraftComposeGoal,
        enableCleanAndCorrection: Bool = true
    ) -> String {
        let cleanedLines: [(role: DraftPartRole, text: String)] = segments.compactMap { seg in
            let text = tidySegmentText(seg.text, enableCleanAndCorrection: enableCleanAndCorrection)
            return text.isEmpty ? nil : (seg.role, text)
        }
        guard !cleanedLines.isEmpty else { return "" }

        var outputLines: [String] = []
        let heading = goal.headingLine
        if !heading.isEmpty {
            outputLines.append(heading)
        }
        for (idx, item) in cleanedLines.enumerated() {
            let prefixNum = cleanedLines.count > 1 ? "\(idx + 1). " : ""
            let roleTag = item.role == .requirement ? "" : "【\(item.role.rawValue)】"
            outputLines.append("\(prefixNum)\(roleTag)\(item.text)")
        }
        return outputLines.joined(separator: "\n")
    }

    private static func regexReplace(
        _ input: String,
        pattern: String,
        template: String,
        caseInsensitive: Bool = false
    ) -> String {
        let opts: NSRegularExpression.Options = caseInsensitive ? [.caseInsensitive] : []
        guard let re = try? NSRegularExpression(pattern: pattern, options: opts) else {
            return input
        }
        let range = NSRange(input.startIndex..<input.endIndex, in: input)
        return re.stringByReplacingMatches(in: input, options: [], range: range, withTemplate: template)
    }
}

/// 分段 AI 草稿工作区状态模型（内置撤销栈、手改预览保留与原文对照，严防意外覆盖用户编辑）。
public struct DraftWorkspaceModel: Codable, Equatable, Sendable {
    public var segments: [DraftSegment]
    public var goal: DraftComposeGoal
    public var cleanEnabled: Bool
    public var manualEditedPreview: String?
    public var previousSavedPreview: String?
    private var undoSnapshot: UndoSnapshot?

    private struct UndoSnapshot: Codable, Equatable, Sendable {
        let segments: [DraftSegment]
        let goal: DraftComposeGoal
        let cleanEnabled: Bool
    }

    public init(
        segments: [DraftSegment] = [],
        goal: DraftComposeGoal = .directQuestion,
        cleanEnabled: Bool = true
    ) {
        self.segments = segments
        self.goal = goal
        self.cleanEnabled = cleanEnabled
    }

    public var canUndo: Bool {
        undoSnapshot != nil
    }

    public var localPreview: String {
        SpeechDraftEngine.composeLocalPreview(
            segments: segments,
            goal: goal,
            enableCleanAndCorrection: cleanEnabled
        )
    }

    public var effectivePreview: String {
        manualEditedPreview ?? localPreview
    }

    public var rawOriginalJoined: String {
        segments.map(\.text).joined(separator: "\n")
    }

    private mutating func recordUndoAndPreserveManualPreview() {
        undoSnapshot = UndoSnapshot(segments: segments, goal: goal, cleanEnabled: cleanEnabled)
        if let edited = manualEditedPreview {
            previousSavedPreview = edited
            manualEditedPreview = nil
        }
    }

    public mutating func appendSegment(text: String, role: DraftPartRole) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        recordUndoAndPreserveManualPreview()
        segments.append(DraftSegment(role: role, text: trimmed))
    }

    public mutating func updateSegment(id: UUID, text: String, role: DraftPartRole? = nil) {
        guard let idx = segments.firstIndex(where: { $0.id == id }) else { return }
        recordUndoAndPreserveManualPreview()
        segments[idx].text = text
        if let role {
            segments[idx].role = role
        }
    }

    public mutating func moveSegment(from index: Int, delta: Int) {
        let target = index + delta
        guard segments.indices.contains(index), segments.indices.contains(target) else { return }
        recordUndoAndPreserveManualPreview()
        let item = segments.remove(at: index)
        segments.insert(item, at: target)
    }

    public mutating func removeSegment(id: UUID) {
        guard segments.contains(where: { $0.id == id }) else { return }
        recordUndoAndPreserveManualPreview()
        segments.removeAll { $0.id == id }
    }

    public mutating func withdrawLastSegment() -> Bool {
        guard !segments.isEmpty else { return false }
        recordUndoAndPreserveManualPreview()
        _ = segments.removeLast()
        return true
    }

    public mutating func setGoal(_ newGoal: DraftComposeGoal) {
        guard goal != newGoal else { return }
        recordUndoAndPreserveManualPreview()
        goal = newGoal
    }

    public mutating func setCleanEnabled(_ enabled: Bool) {
        guard cleanEnabled != enabled else { return }
        recordUndoAndPreserveManualPreview()
        cleanEnabled = enabled
    }

    public mutating func updateManualPreview(_ editedText: String) {
        manualEditedPreview = editedText
    }

    public mutating func restoreAutoPreview() {
        if let edited = manualEditedPreview {
            previousSavedPreview = edited
        }
        manualEditedPreview = nil
    }

    public mutating func swapWithSavedPreview() {
        guard let saved = previousSavedPreview else { return }
        let current = effectivePreview
        manualEditedPreview = saved
        previousSavedPreview = current
    }

    public mutating func undo() {
        guard let snap = undoSnapshot else { return }
        let nextUndo = UndoSnapshot(segments: segments, goal: goal, cleanEnabled: cleanEnabled)
        segments = snap.segments
        goal = snap.goal
        cleanEnabled = snap.cleanEnabled
        if let edited = manualEditedPreview {
            previousSavedPreview = edited
            manualEditedPreview = nil
        }
        undoSnapshot = nextUndo
    }

    public mutating func clearAll() {
        guard !segments.isEmpty || manualEditedPreview != nil else { return }
        recordUndoAndPreserveManualPreview()
        segments.removeAll()
        manualEditedPreview = nil
    }
}
