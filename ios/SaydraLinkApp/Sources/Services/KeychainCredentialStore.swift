import Foundation
import SaydraLinkCore
import Security

/// Keychain 读写错误分类：显式区分「无记录」与「读取/解码/写入失败」，防止异常读取后覆盖已有配对主机。
public enum KeychainStoreError: LocalizedError, Equatable {
    case readFailed(OSStatus)
    case decodeFailed
    case encodeFailed
    case writeFailed(OSStatus)
    case deleteFailed(OSStatus)

    public var errorDescription: String? {
        switch self {
        case .readFailed(let status):
            return "读取本机安全凭据失败（Keychain 错误码 \(status)），已中止修改以保护现有配对"
        case .decodeFailed:
            return "解析本机安全凭据失败，已中止覆盖写入以保护现有配对"
        case .encodeFailed:
            return "序列化配对凭据失败，未能保存"
        case .writeFailed(let status):
            return "保存配对凭据到 Keychain 失败（错误码 \(status)）"
        case .deleteFailed(let status):
            return "清理本机 Keychain 凭据失败（错误码 \(status)）"
        }
    }
}

/// 可注入的底层存储接口：生产环境使用 iPadOS Keychain (`ThisDeviceOnly`)，单测可注入内存/故障桩。
public protocol KeychainStorageBackend {
    func readData(service: String, account: String) -> (status: OSStatus, data: Data?)
    func writeData(_ data: Data, service: String, account: String) -> OSStatus
    func deleteData(service: String, account: String) -> OSStatus
}

public final class SystemKeychainStorageBackend: KeychainStorageBackend {
    public init() {}

    public func readData(service: String, account: String) -> (status: OSStatus, data: Data?) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecSuccess {
            return (status, item as? Data)
        }
        return (status, nil)
    }

    public func writeData(_ data: Data, service: String, account: String) -> OSStatus {
        let matchQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]

        let attributesToSave: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]

        let existingStatus = SecItemCopyMatching(matchQuery as CFDictionary, nil)
        if existingStatus == errSecSuccess {
            return SecItemUpdate(matchQuery as CFDictionary, attributesToSave as CFDictionary)
        } else if existingStatus == errSecItemNotFound {
            var addQuery = matchQuery
            for (k, v) in attributesToSave {
                addQuery[k] = v
            }
            return SecItemAdd(addQuery as CFDictionary, nil)
        } else {
            return existingStatus
        }
    }

    public func deleteData(service: String, account: String) -> OSStatus {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        let status = SecItemDelete(query as CFDictionary)
        return (status == errSecItemNotFound) ? errSecSuccess : status
    }
}

/// 基于 iPadOS Keychain (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`) 的配对凭据保险箱。
/// - 凭据仅限本机解锁状态下访问，不进入 iCloud 同步、iTunes 未加密备份、剪贴板或诊断日志；
/// - 严格保留既有 `serviceName = "com.saydralink.ipad.credentials"` 与 `accountKey = "paired_hosts_v1"`，确保升级覆盖安装无缝复用原配对数据。
public final class KeychainCredentialStore {
    public let serviceName: String
    public let accountKey: String
    private let backend: KeychainStorageBackend

    public init(
        serviceName: String = "com.saydralink.ipad.credentials",
        accountKey: String = "paired_hosts_v1",
        backend: KeychainStorageBackend = SystemKeychainStorageBackend()
    ) {
        self.serviceName = serviceName
        self.accountKey = accountKey
        self.backend = backend
    }

    public struct PersistedPairingState: Codable, Equatable {
        public var hosts: [PairedHostCredential]
        public var activeServerId: String?

        public init(hosts: [PairedHostCredential] = [], activeServerId: String? = nil) {
            self.hosts = hosts
            self.activeServerId = activeServerId
        }
    }

    /// 严格读取 Keychain：仅 `errSecItemNotFound` 视为空集合，其他错误与损坏显式返回 `.failure`，严禁误当空列表。
    public func loadStateResult() -> Result<PersistedPairingState, KeychainStoreError> {
        let (status, data) = backend.readData(service: serviceName, account: accountKey)
        if status == errSecItemNotFound {
            return .success(PersistedPairingState())
        }
        guard status == errSecSuccess else {
            return .failure(.readFailed(status))
        }
        guard let data,
              let decoded = try? JSONDecoder().decode(PersistedPairingState.self, from: data) else {
            return .failure(.decodeFailed)
        }
        return .success(decoded)
    }

    public func saveStateResult(_ state: PersistedPairingState) -> Result<Void, KeychainStoreError> {
        guard let encoded = try? JSONEncoder().encode(state) else {
            return .failure(.encodeFailed)
        }
        let status = backend.writeData(encoded, service: serviceName, account: accountKey)
        guard status == errSecSuccess else {
            return .failure(.writeFailed(status))
        }
        return .success(())
    }

    public func upsertHostResult(_ host: PairedHostCredential, makeActive: Bool = true) -> Result<PersistedPairingState, KeychainStoreError> {
        switch loadStateResult() {
        case .failure(let error):
            return .failure(error)
        case .success(var state):
            if let idx = state.hosts.firstIndex(where: { $0.serverId == host.serverId }) {
                state.hosts[idx] = host
            } else {
                state.hosts.insert(host, at: 0)
            }
            if makeActive || state.activeServerId == nil {
                state.activeServerId = host.serverId
            }
            switch saveStateResult(state) {
            case .success:
                return .success(state)
            case .failure(let err):
                return .failure(err)
            }
        }
    }

    public func setActiveServerResult(_ serverId: String?) -> Result<PersistedPairingState, KeychainStoreError> {
        switch loadStateResult() {
        case .failure(let error):
            return .failure(error)
        case .success(var state):
            state.activeServerId = serverId
            switch saveStateResult(state) {
            case .success:
                return .success(state)
            case .failure(let err):
                return .failure(err)
            }
        }
    }

    public func removeHostResult(serverId: String) -> Result<PersistedPairingState, KeychainStoreError> {
        switch loadStateResult() {
        case .failure(let error):
            return .failure(error)
        case .success(var state):
            state.hosts.removeAll { $0.serverId == serverId }
            if state.activeServerId == serverId {
                state.activeServerId = state.hosts.first?.serverId
            }
            switch saveStateResult(state) {
            case .success:
                return .success(state)
            case .failure(let err):
                return .failure(err)
            }
        }
    }

    @discardableResult
    public func clearAllResult() -> Result<Void, KeychainStoreError> {
        let status = backend.deleteData(service: serviceName, account: accountKey)
        guard status == errSecSuccess else {
            return .failure(.deleteFailed(status))
        }
        return .success(())
    }

    // MARK: - 兼容旧调用的便捷方法

    public func loadState() -> PersistedPairingState {
        (try? loadStateResult().get()) ?? PersistedPairingState()
    }

    @discardableResult
    public func saveState(_ state: PersistedPairingState) -> Bool {
        if case .success = saveStateResult(state) { return true }
        return false
    }

    public func upsertHost(_ host: PairedHostCredential, makeActive: Bool = true) -> PersistedPairingState {
        (try? upsertHostResult(host, makeActive: makeActive).get()) ?? loadState()
    }

    public func removeHost(serverId: String) -> PersistedPairingState {
        (try? removeHostResult(serverId: serverId).get()) ?? loadState()
    }

    public func clearAll() {
        _ = clearAllResult()
    }
}
