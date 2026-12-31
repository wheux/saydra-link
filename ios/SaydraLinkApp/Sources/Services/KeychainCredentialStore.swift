import Foundation
import SaydraLinkCore
import Security

/// 基于 iPadOS Keychain (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`) 的配对凭据保险箱。
/// - 凭据仅限本机解锁状态下访问，不进入 iCloud 同步、iTunes 未加密备份、剪贴板或诊断日志。
public final class KeychainCredentialStore {
    private let serviceName: String
    private let accountKey = "paired_hosts_v1"

    public init(serviceName: String = "com.saydralink.ipad.credentials") {
        self.serviceName = serviceName
    }

    public struct PersistedPairingState: Codable, Equatable {
        public var hosts: [PairedHostCredential]
        public var activeServerId: String?

        public init(hosts: [PairedHostCredential] = [], activeServerId: String? = nil) {
            self.hosts = hosts
            self.activeServerId = activeServerId
        }
    }

    public func loadState() -> PersistedPairingState {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: serviceName,
            kSecAttrAccount as String: accountKey,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess,
              let data = item as? Data,
              let decoded = try? JSONDecoder().decode(PersistedPairingState.self, from: data) else {
            return PersistedPairingState()
        }
        return decoded
    }

    @discardableResult
    public func saveState(_ state: PersistedPairingState) -> Bool {
        guard let encoded = try? JSONEncoder().encode(state) else { return false }

        let matchQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: serviceName,
            kSecAttrAccount as String: accountKey
        ]

        let attributesToSave: [String: Any] = [
            kSecValueData as String: encoded,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]

        let existingStatus = SecItemCopyMatching(matchQuery as CFDictionary, nil)
        if existingStatus == errSecSuccess {
            return SecItemUpdate(matchQuery as CFDictionary, attributesToSave as CFDictionary) == errSecSuccess
        } else {
            var addQuery = matchQuery
            for (k, v) in attributesToSave {
                addQuery[k] = v
            }
            return SecItemAdd(addQuery as CFDictionary, nil) == errSecSuccess
        }
    }

    public func upsertHost(_ host: PairedHostCredential, makeActive: Bool = true) -> PersistedPairingState {
        var state = loadState()
        if let idx = state.hosts.firstIndex(where: { $0.serverId == host.serverId }) {
            state.hosts[idx] = host
        } else {
            state.hosts.insert(host, at: 0)
        }
        if makeActive || state.activeServerId == nil {
            state.activeServerId = host.serverId
        }
        saveState(state)
        return state
    }

    public func removeHost(serverId: String) -> PersistedPairingState {
        var state = loadState()
        state.hosts.removeAll { $0.serverId == serverId }
        if state.activeServerId == serverId {
            state.activeServerId = state.hosts.first?.serverId
        }
        saveState(state)
        return state
    }

    public func clearAll() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: serviceName,
            kSecAttrAccount as String: accountKey
        ]
        SecItemDelete(query as CFDictionary)
    }
}
