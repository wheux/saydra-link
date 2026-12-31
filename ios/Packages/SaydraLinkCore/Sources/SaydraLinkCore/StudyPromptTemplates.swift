import Foundation

/// 拍题页面预置与自定义学习提问模板（严格对齐交接规格书第 2 节表格）。
public struct StudyPromptTemplate: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var title: String
    public var body: String
    public var isBuiltIn: Bool

    public init(id: String, title: String, body: String, isBuiltIn: Bool = false) {
        self.id = id
        self.title = title
        self.body = body
        self.isBuiltIn = isBuiltIn
    }

    public static let defaultTemplateId = "check_process"

    public static let builtInTemplates: [StudyPromptTemplate] = [
        StudyPromptTemplate(
            id: "check_process",
            title: "检查我的过程",
            body: "按题号和小问逐步核对我的笔记，找出首次出错的位置，分别说明错误原因、正确改法和用到的知识。字迹不清处标为待辨认，不猜写。",
            isBuiltIn: true
        ),
        StudyPromptTemplate(
            id: "hint_only",
            title: "只给提示",
            body: "先指出哪个题干条件能提示下一步，只给一个提示，等我继续，不给最终答案。",
            isBuiltIn: true
        ),
        StudyPromptTemplate(
            id: "high_school_detail",
            title: "高中详解",
            body: "在高中范围内按小问作答。每一步先指出题干线索，再说明方法、适用条件、推导和用到的知识。",
            isBuiltIn: true
        ),
        StudyPromptTemplate(
            id: "review_gaps",
            title: "查漏补缺",
            body: "结合我的解法归纳易错概念、适用条件和本题用法。",
            isBuiltIn: true
        ),
        StudyPromptTemplate(
            id: "similar_variant",
            title: "同类变式",
            body: "根据我的错误出一道同类变式，先不附答案。",
            isBuiltIn: true
        )
    ]

    /// 将当前选中的模板文案、可选的提取题干参考文本与用户补充问题组合为一条完整的分享提问文本。
    public static func composeQuestion(
        templateBody: String,
        supplementalQuestion: String,
        optionalOCRReference: String? = nil
    ) -> String {
        var sections: [String] = []
        let cleanTemplate = templateBody.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanTemplate.isEmpty {
            sections.append(cleanTemplate)
        }
        let cleanQuestion = supplementalQuestion.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanQuestion.isEmpty {
            sections.append("补充问题：\n\(cleanQuestion)")
        }
        if let ocr = optionalOCRReference?.trimmingCharacters(in: .whitespacesAndNewlines), !ocr.isEmpty {
            sections.append("图中文字参考（含待辨认标记，以原图公式与手写为准）：\n\(ocr)")
        }
        return sections.joined(separator: "\n\n")
    }
}
