import CoreImage
import ImageIO
import PencilKit
import SaydraLinkCore
import Security
import UIKit
import XCTest
@testable import SaydraLink

/// 测试用内存 Keychain 后端，支持精准注入读写错误码（B11）。
private final class InMemoryKeychainBackend: KeychainStorageBackend {
    var storage: [String: Data] = [:]
    var forcedReadStatus: OSStatus?
    var forcedWriteStatus: OSStatus?
    var forcedDeleteStatus: OSStatus?

    private func key(_ service: String, _ account: String) -> String {
        "\(service)::\(account)"
    }

    func readData(service: String, account: String) -> (status: OSStatus, data: Data?) {
        if let forced = forcedReadStatus {
            return (forced, nil)
        }
        guard let data = storage[key(service, account)] else {
            return (errSecItemNotFound, nil)
        }
        return (errSecSuccess, data)
    }

    func writeData(_ data: Data, service: String, account: String) -> OSStatus {
        if let forced = forcedWriteStatus {
            return forced
        }
        storage[key(service, account)] = data
        return errSecSuccess
    }

    func deleteData(service: String, account: String) -> OSStatus {
        if let forced = forcedDeleteStatus {
            return forced
        }
        storage.removeValue(forKey: key(service, account))
        return errSecSuccess
    }
}

final class SaydraLinkAppTests: XCTestCase {

    private func makeHost(serverId: String, name: String, ip: String) -> PairedHostCredential {
        PairedHostCredential(
            serverId: serverId,
            pcName: name,
            ips: [ip],
            activeIP: ip,
            port: 48765,
            certFingerprint: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            deviceId: "dev-\(serverId)",
            deviceToken: "tok-\(serverId)"
        )
    }

    @MainActor
    func testNavigationTabSwitchingPreservesAppEnvironmentState() {
        let env = AppEnvironment(autoConnectOnLaunch: false)
        let mic = env.micController
        XCTAssertEqual(env.selectedTab, .dictation)
        for tab in WorkspaceTab.allCases {
            env.selectTab(tab)
            XCTAssertTrue(env.micController === mic)
        }
    }
    func testDictationPurposeDoesNotRequestVirtualMic() throws {
        for dictate in [false, true] {
            let raw = OutboundControlMessage.systemMicAudioStart(sessionId: "SESSION", dictate: dictate)
            let data = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String:Any])
            XCTAssertEqual(data["purpose"] as? String, dictate ? "dictate" : "system_mic")
            XCTAssertEqual(data["sampleRate"] as? Int, 48000)
        }
    }

    func testQRCodeImageDecoderOfflineDecodingAndPairingValidation() throws {
        let qrJSON = """
        {"v":1,"sid":"pc-qr-1","ips":["192.168.1.33"],"port":48765,"fp":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","code":"654321","exp":1893456000000,"name":"Study iPad Host"}
        """
        guard let filter = CIFilter(name: "CIQRCodeGenerator") else {
            XCTFail("缺少 CIQRCodeGenerator 滤镜")
            return
        }
        filter.setValue(qrJSON.data(using: .utf8), forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        let scaled = try XCTUnwrap(filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 10, y: 10)))
        let ciCtx = CIContext()
        let cgImg = try XCTUnwrap(ciCtx.createCGImage(scaled, from: scaled.extent))
        let uiImg = UIImage(cgImage: cgImg)

        let decodedText = try XCTUnwrap(QRCodeImageDecoder.decodeQRString(from: uiImg))
        let validated = try PairingValidator.parseAndValidateQR(rawJSON: decodedText, nowEpochMs: 1800000000000)
        XCTAssertEqual(validated.sid, "pc-qr-1")
        XCTAssertEqual(validated.name, "Study iPad Host")
        XCTAssertEqual(validated.code, "654321")
    }

    // MARK: - B02：静音瞬间原地清零待发队列（保留 seq，零人声残留）

    func testBoundedAudioFrameQueueScrubsVoicedFramesToZeroPreservingSeq() throws {
        let queue = BoundedAudioFrameQueue(capacity: 16)
        let sid = "00112233-4455-6677-8899-aabbccddeeff"
        let voicedSamples = [Int16](repeating: 12_000, count: AudioFrameCodec.systemMicSamplesPerFrame)
        let voicedPCM = AudioFrameCodec.int16SamplesToPCMData(voicedSamples)

        for seq: UInt32 in 0..<4 {
            let pkt = try AudioFrameCodec.encodeFrame(sessionId: sid, seq: seq, pcm16LE: voicedPCM)
            _ = queue.enqueueDropOldest(pkt, muteGeneration: 0)
        }

        queue.scrubAllQueuedFramesToSilence()

        let packets = queue.snapshotQueuedPacketsForTesting()
        XCTAssertEqual(packets.count, 4)
        for (idx, pkt) in packets.enumerated() {
            XCTAssertEqual(pkt.count, AudioFrameCodec.systemMicPacketBytes)
            let decoded = try XCTUnwrap(AudioFrameCodec.decodeFrame(pkt))
            XCTAssertEqual(decoded.sessionId, sid)
            XCTAssertEqual(decoded.seq, UInt32(idx))
            XCTAssertEqual(AudioFrameCodec.computeRMS(pcm16LE: decoded.payload), 0, "静音清洗后所有排队帧必须全零无残留声音")
        }
    }

    // MARK: - B04：统一音频仲裁互斥 & 断网不误杀本地听写

    @MainActor
    func testAudioCaptureArbiterEnforcesExclusiveOwnershipAndNoCrossKillOnDisconnect() {
        let arbiter = AudioCaptureArbiter()
        let backend = InMemoryKeychainBackend()
        let kc = KeychainCredentialStore(backend: backend)
        let diag = DiagnosticStore()
        let lan = LanConnectionManager(keychain: kc, diagnostics: diag)
        let mic = SystemMicController(lanManager: lan, diagnostics: diag, arbiter: arbiter)

        let dictationToken = arbiter.tryAcquireLocalDictation()
        XCTAssertNotNil(dictationToken)
        XCTAssertTrue(arbiter.isLocalDictationOccupying)
        // 通用麦不能抢占正在进行的本地听写
        XCTAssertNil(arbiter.tryAcquireSystemMic())

        // 局域网断线回调：通用麦此时未占用音频硬件，绝不能误杀本地听写租约
        mic.handleConnectionLost(reason: .networkTransient)
        XCTAssertTrue(arbiter.isOwner(dictationToken), "通用麦未占麦时断网绝不能释放本地听写的占用权")

        arbiter.release(token: dictationToken)
        let micToken = arbiter.tryAcquireSystemMic()
        XCTAssertNotNil(micToken)
        XCTAssertNil(arbiter.tryAcquireLocalDictation())
        arbiter.release(token: micToken)
        XCTAssertEqual(arbiter.owner, .none)
    }

    @MainActor
    func testManualDisconnectBlocksForegroundAutoReconnect() {
        let backend = InMemoryKeychainBackend()
        let kc = KeychainCredentialStore(backend: backend)
        let host = makeHost(serverId: "pc-b07", name: "PC-B07", ip: "192.168.1.50")
        _ = kc.upsertHostResult(host, makeActive: true)

        let lan = LanConnectionManager(keychain: kc, diagnostics: DiagnosticStore())
        lan.disconnect(reasonTag: "user_manual")
        XCTAssertTrue(lan.isManualDisconnectActive)

        let genBefore = lan.currentConnectionGeneration
        lan.reconnectIfAppropriate(reasonTag: "app_foreground")
        XCTAssertEqual(lan.currentConnectionGeneration, genBefore, "手动断开后回前台绝不能自动触发重连")
        if case .disconnected = lan.phase {
            // expected
        } else {
            XCTFail("期望保持 disconnected，实际为 \(lan.phase)")
        }
    }

    // MARK: - B08：删除非活动电脑不影响当前活动连接与 helloState

    @MainActor
    func testForgetInactiveHostPreservesActiveConnectionAndHelloState() {
        let backend = InMemoryKeychainBackend()
        let kc = KeychainCredentialStore(backend: backend)
        let hostA = makeHost(serverId: "pc-A", name: "主机 A", ip: "192.168.1.10")
        let hostB = makeHost(serverId: "pc-B", name: "主机 B", ip: "192.168.1.11")
        _ = kc.upsertHostResult(hostB, makeActive: false)
        _ = kc.upsertHostResult(hostA, makeActive: true)

        let lan = LanConnectionManager(keychain: kc, diagnostics: DiagnosticStore())
        lan.simulateSocketOpenedHandshakingForTesting(target: hostA)
        lan.simulateInboundRawTextForTesting(
            #"{"type":"hello","serverId":"pc-A","pcName":"主机 A","protocolVersion":1,"virtualMicReady":true}"#
        )
        XCTAssertTrue(lan.phase.isConnected)
        XCTAssertEqual(lan.helloState?.serverId, "pc-A")

        let genBefore = lan.currentConnectionGeneration
        let removed = lan.forgetHost(serverId: "pc-B")
        XCTAssertTrue(removed)
        XCTAssertEqual(lan.pairedHosts.map(\.serverId), ["pc-A"])
        XCTAssertEqual(lan.activeHost?.serverId, "pc-A")
        XCTAssertTrue(lan.phase.isConnected, "删除非活动电脑绝不能重置当前活动连接")
        XCTAssertEqual(lan.helloState?.serverId, "pc-A")
        XCTAssertEqual(lan.currentConnectionGeneration, genBefore)
    }

    // MARK: - B09：严格 hello 握手门控 + 同一代际单次认证回调

    @MainActor
    func testStrictHelloHandshakeGatesConnectedPhaseAndRejectsInvalidHello() {
        let backend = InMemoryKeychainBackend()
        let kc = KeychainCredentialStore(backend: backend)
        let host = makeHost(serverId: "pc-b09", name: "主机 B09", ip: "192.168.1.60")
        _ = kc.upsertHostResult(host, makeActive: true)

        let lan = LanConnectionManager(keychain: kc, diagnostics: DiagnosticStore())
        var authCount = 0
        lan.onReconnectedAuthenticated = { _, _ in authCount += 1 }

        // 1. 刚打开 WebSocket 仅处于 handshaking，isConnected 必须为 false
        lan.simulateSocketOpenedHandshakingForTesting(target: host)
        XCTAssertFalse(lan.phase.isConnected)
        XCTAssertTrue(lan.phase.isHandshakingOrConnecting)

        // 2. 收到缺少 serverId 的畸形 hello -> 必须进入身份告警并断开
        lan.simulateInboundRawTextForTesting(#"{"type":"hello","protocolVersion":1}"#)
        if case .pausedByIdentityAlert = lan.phase {
            // expected
        } else {
            XCTFail("缺少 serverId 的 hello 必须触发 pausedByIdentityAlert，实际为 \(lan.phase)")
        }
        XCTAssertEqual(authCount, 0)

        // 3. 重新建链并收到合法 hello -> 才切为 connected，且同一代际重复 hello 只触发一次认证回调
        lan.simulateSocketOpenedHandshakingForTesting(target: host)
        let validHello = #"{"type":"hello","serverId":"pc-b09","pcName":"主机 B09","protocolVersion":1,"virtualMicReady":true}"#
        lan.simulateInboundRawTextForTesting(validHello)
        XCTAssertTrue(lan.phase.isConnected)
        XCTAssertEqual(authCount, 1)

        lan.simulateInboundRawTextForTesting(validHello)
        XCTAssertEqual(authCount, 1, "同一连接代际内重复 hello 不得重复触发 onReconnectedAuthenticated")
    }

    // MARK: - B10：同 msgId 并发发送多等待者不覆盖不挂起

    @MainActor
    func testDuplicateMsgIdConcurrentSendTextWaitersBothResolveCleanly() async {
        let backend = InMemoryKeychainBackend()
        let kc = KeychainCredentialStore(backend: backend)
        let host = makeHost(serverId: "pc-b10", name: "主机 B10", ip: "192.168.1.70")
        _ = kc.upsertHostResult(host, makeActive: true)

        let lan = LanConnectionManager(
            keychain: kc,
            diagnostics: DiagnosticStore(),
            textAckTimeoutNanoseconds: 2_000_000_000
        )
        var capturedMsgIds: [String] = []
        lan.testControlSenderOverride = { raw in
            if let data = raw.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               (obj["type"] as? String) == "text.send",
               let msgId = obj["msgId"] as? String {
                capturedMsgIds.append(msgId)
            }
            return true
        }

        lan.simulateSocketOpenedHandshakingForTesting(target: host)
        lan.simulateInboundRawTextForTesting(
            #"{"type":"hello","serverId":"pc-b10","pcName":"主机 B10","protocolVersion":1}"#
        )

        let task1 = Task { await lan.sendTextToPC(text: "重复发送同一段问题") }
        let task2 = Task { await lan.sendTextToPC(text: "重复发送同一段问题") }

        // 等待两个发送任务入队
        try? await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(capturedMsgIds.count, 2)
        XCTAssertEqual(capturedMsgIds[0], capturedMsgIds[1], "未改稿重试应复用同一 msgId")

        let msgId = capturedMsgIds[0]
        lan.simulateInboundRawTextForTesting(
            #"{"type":"text.ack","msgId":"\#(msgId)","status":"pasted","refined":false}"#
        )

        let fb1 = await task1.value
        let fb2 = await task2.value
        XCTAssertTrue(fb1.isSuccess)
        XCTAssertTrue(fb2.isSuccess)
        XCTAssertEqual(fb1.msgId, msgId)
        XCTAssertEqual(fb2.msgId, msgId)
    }

    // MARK: - B11：Keychain 异常读取绝不覆盖现有配对主机

    func testKeychainReadErrorDoesNotOverwriteExistingHosts() throws {
        let backend = InMemoryKeychainBackend()
        let kc = KeychainCredentialStore(backend: backend)
        let host1 = makeHost(serverId: "pc-1", name: "主机 1", ip: "192.168.1.21")
        let host2 = makeHost(serverId: "pc-2", name: "主机 2", ip: "192.168.1.22")
        let host3 = makeHost(serverId: "pc-3", name: "主机 3", ip: "192.168.1.23")

        _ = try kc.upsertHostResult(host1).get()
        _ = try kc.upsertHostResult(host2).get()

        // 模拟设备锁屏/权限异常导致读取失败
        backend.forcedReadStatus = errSecInteractionNotAllowed
        let failedUpsert = kc.upsertHostResult(host3)
        if case .failure(.readFailed(errSecInteractionNotAllowed)) = failedUpsert {
            // expected
        } else {
            XCTFail("读取出错时必须返回失败并拒绝写入")
        }

        // 恢复可读后，原 2 台电脑必须完整无损
        backend.forcedReadStatus = nil
        let restored = try kc.loadStateResult().get()
        XCTAssertEqual(restored.hosts.count, 2)
        XCTAssertTrue(restored.hosts.contains(where: { $0.serverId == "pc-1" }))
        XCTAssertTrue(restored.hosts.contains(where: { $0.serverId == "pc-2" }))
    }
}
