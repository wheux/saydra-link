import SwiftUI
import UIKit

/// Saydra Link iPadOS 视觉规范：
/// - 浅灰绿画布背景、深绿主操作、高对比黑白正文；
/// - 完整支持深色模式（Dark Mode）、系统增强对比度与动态字号（Dynamic Type）。
public enum SaydraTheme {
    public static let canvasBackground = Color(UIColor { traits in
        if traits.userInterfaceStyle == .dark {
            return UIColor(red: 0.067, green: 0.094, blue: 0.082, alpha: 1.0) // #111815
        } else {
            return UIColor(red: 0.937, green: 0.957, blue: 0.941, alpha: 1.0) // #EFF4F0 浅灰绿
        }
    })

    public static let cardBackground = Color(UIColor { traits in
        if traits.userInterfaceStyle == .dark {
            return UIColor(red: 0.106, green: 0.145, blue: 0.125, alpha: 1.0) // #1B2520
        } else {
            return UIColor.white
        }
    })

    public static let primaryAccent = Color(UIColor { traits in
        let highContrast = traits.accessibilityContrast == .high
        if traits.userInterfaceStyle == .dark {
            return highContrast
                ? UIColor(red: 0.32, green: 0.84, blue: 0.56, alpha: 1.0)
                : UIColor(red: 0.22, green: 0.65, blue: 0.43, alpha: 1.0)
        } else {
            return highContrast
                ? UIColor(red: 0.06, green: 0.30, blue: 0.19, alpha: 1.0)
                : UIColor(red: 0.098, green: 0.369, blue: 0.247, alpha: 1.0) // #195E3F 深绿主操作
        }
    })

    public static let liveBannerBackground = Color(UIColor { traits in
        if traits.userInterfaceStyle == .dark {
            return UIColor(red: 0.10, green: 0.27, blue: 0.19, alpha: 1.0)
        } else {
            return UIColor(red: 0.86, green: 0.94, blue: 0.89, alpha: 1.0)
        }
    })

    public static let mutedBannerBackground = Color(UIColor { traits in
        if traits.userInterfaceStyle == .dark {
            return UIColor(red: 0.24, green: 0.20, blue: 0.11, alpha: 1.0)
        } else {
            return UIColor(red: 0.98, green: 0.94, blue: 0.84, alpha: 1.0)
        }
    })

    public static let subtleBorder = Color(UIColor { traits in
        if traits.accessibilityContrast == .high {
            return traits.userInterfaceStyle == .dark
                ? UIColor.white.withAlphaComponent(0.45)
                : UIColor.black.withAlphaComponent(0.35)
        }
        return traits.userInterfaceStyle == .dark
            ? UIColor.white.withAlphaComponent(0.12)
            : UIColor.black.withAlphaComponent(0.08)
    })
}

/// 深绿高对比主操作按钮样式。
public struct SaydraPrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .foregroundStyle(Color.white)
            .padding(.horizontal, 16)
            .padding(.vertical, 11)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(SaydraTheme.primaryAccent)
                    .opacity(!isEnabled ? 0.42 : (configuration.isPressed ? 0.82 : 1.0))
            )
    }
}

/// 与 `desktop/resources/icon.png` 一致的五柱声波矢量标识（白底黑色声波）。
public struct SaydraWaveformBadge: View {
    public var size: CGFloat = 28

    public init(size: CGFloat = 28) {
        self.size = size
    }

    public var body: some View {
        let barHeights: [CGFloat] = [0.28, 0.56, 0.82, 0.56, 0.28]
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                .fill(Color.white)
                .overlay(
                    RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                        .stroke(Color.black.opacity(0.12), lineWidth: 1)
                )

            HStack(spacing: size * 0.085) {
                ForEach(0..<5, id: \.self) { idx in
                    Capsule(style: .continuous)
                        .fill(Color.black)
                        .frame(width: size * 0.10, height: size * barHeights[idx])
                }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}
