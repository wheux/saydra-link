import Combine
import Foundation
import SaydraLinkCore

/// App 级脱敏诊断记录器：
/// - 仅保留最近 200 条时间、状态类别、错误码、音频路由与帧统计；
/// - 严禁记录任何题目图片、令牌、完整二维码、原始音频或口述正文。
@MainActor
public final class DiagnosticStore: ObservableObject {
    @Published public private(set) var entries: [DiagnosticEntry] = []
    private let maxEntries: Int

    public init(maxEntries: Int = 200) {
        self.maxEntries = max(20, maxEntries)
    }

    public func record(
        category: String,
        code: String,
        audioRoute: String? = nil,
        frameStats: String? = nil
    ) {
        let item = DiagnosticEntry(
            category: category,
            code: code,
            audioRoute: audioRoute,
            frameStats: frameStats
        )
        entries.insert(item, at: 0)
        if entries.count > maxEntries {
            entries.removeLast(entries.count - maxEntries)
        }
    }

    public func clear() {
        entries.removeAll()
    }

    public func exportPlainTextSummary(appVersion: String = "0.7.0") -> String {
        let formatter = ISO8601DateFormatter()
        var lines: [String] = [
            "Saydra Link iPadOS Diagnostic Summary (v\(appVersion))",
            "Privacy Notice: Redacted telemetry only (no tokens, QR codes, images, audio, or dictated text).",
            "Total Entries: \(entries.count)",
            "------------------------------------------------------------"
        ]
        for e in entries {
            let date = Date(timeIntervalSince1970: TimeInterval(e.timestampMs) / 1000.0)
            var row = "[\(formatter.string(from: date))] \(e.category) | code=\(e.code)"
            if let route = e.audioRoute, !route.isEmpty {
                row += " | route=\(route)"
            }
            if let stats = e.frameStats, !stats.isEmpty {
                row += " | frames=(\(stats))"
            }
            lines.append(row)
        }
        return lines.joined(separator: "\n")
    }
}
