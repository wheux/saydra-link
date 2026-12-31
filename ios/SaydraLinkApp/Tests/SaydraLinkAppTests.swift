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

    private func makeSampleImage(size: CGSize = CGSize(width: 400, height: 300), color: UIColor = .red) -> UIImage {
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        return renderer.image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            color.setFill()
            ctx.fill(CGRect(x: 40, y: 40, width: size.width * 0.3, height: size.height * 0.2))
        }
    }

    private func makeTempDir(_ suffix: String) -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("SaydraAppTests_\(suffix)_\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    // MARK: - 原有测试：无 GPS 元数据导出

    @MainActor
    func testExportedImageStripsGPSAndEXIFMetadata() throws {
        let draftDir = makeTempDir("gps_draft")
        let exportDir = makeTempDir("gps_export")
        defer {
            try? FileManager.default.removeItem(at: draftDir)
            try? FileManager.default.removeItem(at: exportDir)
        }

        let store = QuestionCaptureStore(draftDirectory: draftDir, exportDirectory: exportDir)
        store.appendImages([makeSampleImage()])
        XCTAssertEqual(store.pages.count, 1)

        let report = try store.exportSanitizedSelectedImageReport()
        XCTAssertTrue(report.isComplete)
        XCTAssertEqual(report.urls.count, 1)

        let src = try XCTUnwrap(CGImageSourceCreateWithURL(report.urls[0] as CFURL, nil))
        let props = (CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any]) ?? [:]
        XCTAssertNil(props[kCGImagePropertyGPSDictionary], "导出图片必须彻底去除 GPS 隐私元数据")
    }

    // MARK: - A1：主导航标签切换保活与状态不丢失

    @MainActor
    func testNavigationTabSwitchingPreservesAppEnvironmentState() {
        let env = AppEnvironment(autoConnectOnLaunch: false)
        env.captureStore.supplementalQuestion = "第二问为什么受静摩擦力？"
        env.draftStore.draftInputBuffer = "未提交草稿"

        env.selectTab(.aiDraft)
        XCTAssertEqual(env.selectedTab, .aiDraft)
        env.selectTab(.systemMic)
        XCTAssertEqual(env.selectedTab, .systemMic)
        env.selectTab(.capture)
        XCTAssertEqual(env.selectedTab, .capture)

        XCTAssertEqual(env.captureStore.supplementalQuestion, "第二问为什么受静摩擦力？")
        XCTAssertEqual(env.draftStore.draftInputBuffer, "未提交草稿")
    }

    // MARK: - A3：离线二维码图片识别 + 配对协议校验闭环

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

    // MARK: - B06：去元数据导出完整性报告拦截缺页

    @MainActor
    func testExportSanitizedReportDetectsMissingFileAndBlocksSilentDrop() throws {
        let draftDir = makeTempDir("b06_draft")
        let exportDir = makeTempDir("b06_export")
        defer {
            try? FileManager.default.removeItem(at: draftDir)
            try? FileManager.default.removeItem(at: exportDir)
        }

        let store = QuestionCaptureStore(draftDirectory: draftDir, exportDirectory: exportDir)
        store.appendImages([makeSampleImage(color: .red), makeSampleImage(color: .blue)])
        XCTAssertEqual(store.pages.count, 2)

        // 人为删除第 2 页底层图片模拟导出失败
        let missingFile = draftDir.appendingPathComponent(store.pages[1].originalFileName)
        try FileManager.default.removeItem(at: missingFile)

        let report = try store.exportSanitizedSelectedImageReport()
        XCTAssertFalse(report.isComplete)
        XCTAssertEqual(report.requestedCount, 2)
        XCTAssertEqual(report.urls.count, 1)
        XCTAssertEqual(report.failedPageIndices, [2])
    }

    // MARK: - B07：手动断开后回前台不擅自自动重连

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

    // MARK: - B12：本地听写尾词缓冲与轮次隔离

    @MainActor
    func testLocalSpeechDictatorTailGraceDeliveryAndStaleRoundIsolation() async {
        let arbiter = AudioCaptureArbiter()
        let dictator = LocalSpeechDictator(arbiter: arbiter, tailGraceNanoseconds: 250_000_000)

        var delivered: [String] = []
        guard let round1 = dictator.beginSimulatedRoundForTesting(onSegmentFinished: { delivered.append($0) }) else {
            XCTFail("启动模拟听写轮次失败")
            return
        }

        // 说话中途部分结果
        dictator.handleRecognitionCallback(roundId: round1, transcript: "求第三题加速度", isFinal: false, hasError: false)
        // 点击完成本段：进入尾词缓冲等待 isFinal
        dictator.finishSimulatedRoundForTesting(waitForFinal: true) { delivered.append($0) }
        XCTAssertTrue(dictator.isFinalizingTail)
        XCTAssertEqual(delivered, [])

        // 80ms 后系统识别器补齐末尾数字/单位并返回 isFinal
        try? await Task.sleep(nanoseconds: 80_000_000)
        dictator.handleRecognitionCallback(roundId: round1, transcript: "求第三题加速度 9.8 米每二次方秒", isFinal: true, hasError: false)

        XCTAssertEqual(delivered, ["求第三题加速度 9.8 米每二次方秒"])
        XCTAssertEqual(arbiter.owner, .none)

        // 开启第 2 轮，验证第 1 轮迟到回调绝不污染第 2 轮
        guard let round2 = dictator.beginSimulatedRoundForTesting(onSegmentFinished: { delivered.append($0) }) else {
            XCTFail("启动第 2 轮失败")
            return
        }
        dictator.handleRecognitionCallback(roundId: round1, transcript: "旧轮迟到垃圾文本", isFinal: true, hasError: false)
        XCTAssertEqual(dictator.liveTranscript, "")
        XCTAssertTrue(dictator.isListening)
        dictator.handleRecognitionCallback(roundId: round2, transcript: "第二轮正常内容", isFinal: true, hasError: false)
        XCTAssertEqual(delivered.last, "第二轮正常内容")
    }

    // MARK: - B14：旋转 90° 同步保持裁剪框与 Pencil 笔迹几何对齐

    @MainActor
    func testRotate90ClockwiseTransformsCropRectAndPencilDrawingRoundTrip() throws {
        let draftDir = makeTempDir("b14_draft")
        let exportDir = makeTempDir("b14_export")
        defer {
            try? FileManager.default.removeItem(at: draftDir)
            try? FileManager.default.removeItem(at: exportDir)
        }

        let store = QuestionCaptureStore(draftDirectory: draftDir, exportDirectory: exportDir)
        store.appendImages([makeSampleImage(size: CGSize(width: 400, height: 200))])

        let initialCrop = NormalizedCropRect(x: 0.10, y: 0.20, width: 0.30, height: 0.40)
        store.updateActivePageCropBox(initialCrop)

        // 构造一条从 (50, 40) 到 (150, 40) 的 Apple Pencil 矢量笔迹
        let p0 = PKStrokePoint(location: CGPoint(x: 50, y: 40), timeOffset: 0, size: CGSize(width: 4, height: 4), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        let p1 = PKStrokePoint(location: CGPoint(x: 150, y: 40), timeOffset: 0.1, size: CGSize(width: 4, height: 4), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        let path = PKStrokePath(controlPoints: [p0, p1], creationDate: Date())
        let stroke = PKStroke(ink: PKInk(.pen, color: .red), path: path)
        let initialDrawing = PKDrawing(strokes: [stroke])
        store.updateActivePagePencilDrawing(initialDrawing.dataRepresentation())

        // 旋转 1 次：裁剪框不丢失且精确旋转
        store.rotateActivePageClockwise()
        let rotatedCrop = try XCTUnwrap(store.activePage?.cropRect)
        XCTAssertEqual(rotatedCrop.x, 0.40, accuracy: 0.001)
        XCTAssertEqual(rotatedCrop.y, 0.10, accuracy: 0.001)
        XCTAssertEqual(rotatedCrop.width, 0.40, accuracy: 0.001)
        XCTAssertEqual(rotatedCrop.height, 0.30, accuracy: 0.001)

        // 旋转后笔迹起点 (50, 40) -> (160, 50)，终点 (150, 40) -> (160, 150)（PencilKit 通过 stroke.transform 表达几何变换）
        let rotatedDrawingData = try XCTUnwrap(store.activePage?.pencilDrawingData)
        let rotatedDrawing = try PKDrawing(data: rotatedDrawingData)
        let rotatedStroke = try XCTUnwrap(rotatedDrawing.strokes.first)
        let firstPoint = try XCTUnwrap(rotatedStroke.path.first?.location.applying(rotatedStroke.transform))
        XCTAssertEqual(firstPoint.x, 160, accuracy: 1.5)
        XCTAssertEqual(firstPoint.y, 50, accuracy: 1.5)
        XCTAssertEqual(rotatedDrawing.bounds.midX, 160, accuracy: 3.0)
        XCTAssertEqual(rotatedDrawing.bounds.midY, 100, accuracy: 3.0)

        // 再旋转 3 次回到 360°，裁剪框与笔迹起点精确还原
        store.rotateActivePageClockwise()
        store.rotateActivePageClockwise()
        store.rotateActivePageClockwise()

        let finalCrop = try XCTUnwrap(store.activePage?.cropRect)
        XCTAssertEqual(finalCrop.x, initialCrop.x, accuracy: 0.001)
        XCTAssertEqual(finalCrop.y, initialCrop.y, accuracy: 0.001)
        XCTAssertEqual(finalCrop.width, initialCrop.width, accuracy: 0.001)
        XCTAssertEqual(finalCrop.height, initialCrop.height, accuracy: 0.001)

        let finalDrawing = try PKDrawing(data: try XCTUnwrap(store.activePage?.pencilDrawingData))
        let finalStroke = try XCTUnwrap(finalDrawing.strokes.first)
        let restoredStart = try XCTUnwrap(finalStroke.path.first?.location.applying(finalStroke.transform))
        XCTAssertEqual(restoredStart.x, 50, accuracy: 1.5)
        XCTAssertEqual(restoredStart.y, 40, accuracy: 1.5)
    }

    // MARK: - B15：AI 草稿输入缓冲、旧版 JSON 兼容及分享编辑文本同步持久化

    @MainActor
    func testPersistenceOfDraftInputBufferLegacyCompatAndSharePreviewText() throws {
        let dir = makeTempDir("b15_persist")
        defer { try? FileManager.default.removeItem(at: dir) }

        // 1. 测试旧版纯 DraftWorkspaceModel JSON 向后兼容恢复
        let draftFile = dir.appendingPathComponent("ai_draft_v1.json")
        var legacy = DraftWorkspaceModel()
        legacy.appendSegment(text: "旧版已保存片段", role: .requirement)
        let legacyData = try JSONEncoder().encode(legacy)
        try legacyData.write(to: draftFile)

        let store1 = DraftWorkspaceStore(storageURL: draftFile)
        XCTAssertEqual(store1.model.segments.count, 1)
        XCTAssertEqual(store1.model.segments.first?.text, "旧版已保存片段")

        // 2. 写入未提交输入缓冲与角色标签并同步落盘
        store1.currentRole = .constraint
        store1.draftInputBuffer = "尚未点击加入片段的缓冲草稿"
        store1.flushSaveNow()

        let store2 = DraftWorkspaceStore(storageURL: draftFile)
        XCTAssertEqual(store2.currentRole, .constraint)
        XCTAssertEqual(store2.draftInputBuffer, "尚未点击加入片段的缓冲草稿")

        // 3. 测试拍题分享确认弹窗手改文本持久化
        let capDir = dir.appendingPathComponent("capture", isDirectory: true)
        let expDir = dir.appendingPathComponent("export", isDirectory: true)
        let cap1 = QuestionCaptureStore(draftDirectory: capDir, exportDirectory: expDir)
        cap1.customSharePreviewText = "分享前最终微调文本（不可丢失）"
        cap1.flushSaveNow()

        let cap2 = QuestionCaptureStore(draftDirectory: capDir, exportDirectory: expDir)
        XCTAssertEqual(cap2.customSharePreviewText, "分享前最终微调文本（不可丢失）")
        XCTAssertEqual(cap2.effectiveSharePreviewText, "分享前最终微调文本（不可丢失）")
    }

    // MARK: - B17：重拍多页返回剩余页面不静默丢弃

    @MainActor
    func testRetakeWithMultipleImagesReturnsExtraPagesForUserPrompt() {
        let draftDir = makeTempDir("b17_draft")
        let exportDir = makeTempDir("b17_export")
        defer {
            try? FileManager.default.removeItem(at: draftDir)
            try? FileManager.default.removeItem(at: exportDir)
        }

        let store = QuestionCaptureStore(draftDirectory: draftDir, exportDirectory: exportDir)
        store.appendImages([makeSampleImage(color: .red)])
        let originalId = store.pages[0].id
        let originalRevision = store.pages[0].editRevision

        let extras = store.appendImages(
            [makeSampleImage(color: .green), makeSampleImage(color: .blue), makeSampleImage(color: .orange)],
            replacePageId: originalId
        )
        XCTAssertEqual(store.pages.count, 1)
        XCTAssertEqual(store.pages[0].id, originalId)
        XCTAssertEqual(store.pages[0].editRevision, originalRevision + 1)
        XCTAssertEqual(extras.count, 2, "重拍返回多页时必须把剩余页面返回给 UI 询问是否追加，绝不静默丢弃")
    }
}
