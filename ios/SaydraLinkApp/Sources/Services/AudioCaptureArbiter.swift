import Combine
import Foundation

/// App 级唯一音频采集仲裁器：
/// - 统一裁决「通用麦供音」与各工作区「本地分段听写」之间的互斥占用权；
/// - 在任何 `await` 权限弹窗或异步初始化前即刻发放独占租约，彻底避免双击竞态与多实例抢占 `AVAudioSession`。
@MainActor
public final class AudioCaptureArbiter: ObservableObject {
    public enum Owner: Equatable {
        case none
        case systemMic(token: UUID)
        case localDictation(token: UUID)

        public var token: UUID? {
            switch self {
            case .none:
                return nil
            case .systemMic(let t), .localDictation(let t):
                return t
            }
        }
    }

    @Published public private(set) var owner: Owner = .none

    public init() {}

    public var isSystemMicOccupying: Bool {
        if case .systemMic = owner { return true }
        return false
    }

    public var isLocalDictationOccupying: Bool {
        if case .localDictation = owner { return true }
        return false
    }

    public var isAnyOccupying: Bool {
        owner != .none
    }

    /// 尝试申请通用麦采集独占租约；若当前已被通用麦或本地听写占用则拒绝返回 nil。
    public func tryAcquireSystemMic() -> UUID? {
        guard owner == .none else { return nil }
        let token = UUID()
        owner = .systemMic(token: token)
        return token
    }

    /// 尝试申请本地分段听写独占租约；若通用麦正在占用或已有另一路本地听写则拒绝返回 nil。
    public func tryAcquireLocalDictation() -> UUID? {
        guard owner == .none else { return nil }
        let token = UUID()
        owner = .localDictation(token: token)
        return token
    }

    public func isOwner(_ token: UUID?) -> Bool {
        guard let token else { return false }
        return owner.token == token
    }

    /// 仅当传入的 token 仍为当前持有者时释放租约，避免旧任务延迟结束误删新会话的占用权。
    public func release(token: UUID?) {
        guard let token, owner.token == token else { return }
        owner = .none
    }
}
