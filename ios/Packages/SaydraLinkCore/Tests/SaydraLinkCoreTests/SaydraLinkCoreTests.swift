import XCTest
@testable import SaydraLinkCore

final class SaydraLinkCoreTests: XCTestCase {

    // MARK: - 1. 48kHz 音频二进制帧协议字节级校验（交接书 4.2.4 硬性验收向量）

    func testAudioFrameHeaderExactVectorAtSeqZero() throws {
        let sessionId = "00112233-4455-6677-8899-aabbccddeeff"
        let silence = AudioFrameCodec.makeSilencePCM16LE()
        XCTAssertEqual(silence.count, 1920)

        let packet = try AudioFrameCodec.encodeFrame(sessionId: sessionId, seq: 0, pcm16LE: silence)
        XCTAssertEqual(packet.count, 1944)

        let headerHex = packet.prefix(24).map { String(format: "%02x", $0) }.joined(separator: " ")
        XCTAssertEqual(
            headerHex,
            "53 4c 01 00 00 11 22 33 44 55 66 77 88 99 aa bb cc dd ee ff 00 00 00 00"
        )
    }

    func testFiftyFramesSilenceEquals48000SamplesOneSecondAndOrderedSeq() throws {
        let sessionId = "00112233-4455-6677-8899-aabbccddeeff"
        let silence = AudioFrameCodec.makeSilencePCM16LE()
        var totalSamples = 0

        for seq in 0..<50 {
            let packet = try AudioFrameCodec.encodeFrame(
                sessionId: sessionId,
                seq: UInt32(seq),
                pcm16LE: silence
            )
            XCTAssertEqual(packet.count, 1944)
            let decoded = try XCTUnwrap(AudioFrameCodec.decodeFrame(packet))
            XCTAssertEqual(decoded.sessionId, sessionId)
            XCTAssertEqual(decoded.seq, UInt32(seq))
            XCTAssertEqual(decoded.flags, AudioFrameCodec.flagPCM16LE)
            XCTAssertEqual(decoded.payload.count, 1920)
            XCTAssertEqual(AudioFrameCodec.computeRMS(pcm16LE: decoded.payload), 0)
            totalSamples += decoded.payload.count / 2
        }

        XCTAssertEqual(totalSamples, 48_000)
    }

    func testIMAADPCMSelfContainedRoundTrip() throws {
        var sineSamples: [Int16] = []
        for i in 0..<960 {
            let v = sin(2.0 * Double.pi * 440.0 * Double(i) / 48_000.0) * 12000.0
            sineSamples.append(Int16(v))
        }
        let pcm = AudioFrameCodec.int16SamplesToPCMData(sineSamples)
        let packet = try AudioFrameCodec.encodeFrame(
            sessionId: "aabbccdd-1122-3344-5566-77889900aabb",
            seq: 42,
            pcm16LE: pcm,
            useIMAADPCM: true
        )
        let decoded = try XCTUnwrap(AudioFrameCodec.decodeFrame(packet))
        XCTAssertTrue(decoded.isIMAADPCM)
        XCTAssertEqual(decoded.seq, 42)
        let restored = AudioFrameCodec.decodeIMAADPCMFrame(decoded.payload)
        XCTAssertEqual(restored.count, 960)
        XCTAssertEqual(restored[0], sineSamples[0])
    }

    // MARK: - 2. 配对二维码与证书指纹校验（交接书 4.1 节）

    func testValidPairingQRPayloadAndExpirationCheck() throws {
        let validJSON = """
        {"v":1,"sid":"pc-id","ips":["192.168.1.20"],"port":48765,"fp":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","code":"012345","exp":1893456000000,"name":"Study PC"}
        """
        let parsed = try PairingValidator.parseAndValidateQR(rawJSON: validJSON, nowEpochMs: 1800000000000)
        XCTAssertEqual(parsed.sid, "pc-id")
        XCTAssertEqual(parsed.ips, ["192.168.1.20"])
        XCTAssertEqual(parsed.port, 48765)
        XCTAssertEqual(parsed.code, "012345")
        XCTAssertEqual(PairingValidator.formatShortCode(parsed.fp), "0123-4567")

        XCTAssertThrowsError(
            try PairingValidator.parseAndValidateQR(rawJSON: validJSON, nowEpochMs: 1893456000001)
        ) { err in
            XCTAssertEqual(err as? PairingValidationError, .expired)
        }
    }

    func testRejectsPublicIPWildcardAndMalformedCode() {
        let publicIPJSON = """
        {"v":1,"sid":"pc","ips":["8.8.8.8","0.0.0.0"],"port":48765,"fp":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","code":"012345","exp":1893456000000,"name":"PC"}
        """
        XCTAssertThrowsError(
            try PairingValidator.parseAndValidateQR(rawJSON: publicIPJSON, nowEpochMs: 1800000000000)
        ) { err in
            XCTAssertEqual(err as? PairingValidationError, .emptyOrInvalidLanIPs)
        }
    }

    // MARK: - 3. 主麦切换 primary_changed 与迟到旧回执隔离（交接书 4.2.6）

    func testAudioSessionGuardHandlesPrimaryChangedAndIgnoresLateOldSessionEvents() {
        var guardState = AudioSessionGuard()
        let oldSid = "11111111-2222-3333-4444-555555555555"
        let newSid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

        guardState.beginSession(sessionId: oldSid)
        let ackAction = guardState.handleServerEvent(
            .audioAck(sessionId: oldSid, purpose: "system_mic", status: "recording", sampleRate: 48_000, encoding: "pcm_s16le")
        )
        XCTAssertEqual(ackAction, .startStreaming(sessionId: oldSid, initialMuted: false))
        XCTAssertTrue(guardState.isOccupyingMicrophone)

        // 电脑切换到另一台设备，下发 primary_changed
        let switched = guardState.handleServerEvent(
            .audioResult(sessionId: oldSid, purpose: "system_mic", status: "stopped", reason: "primary_changed", text: nil)
        )
        XCTAssertEqual(switched, .stopCaptureDueToPrimaryChanged(sessionId: oldSid))
        XCTAssertFalse(guardState.isOccupyingMicrophone)

        // 用户随后开启新会话，迟到的旧会话回执绝不能关闭当前新会话
        guardState.beginSession(sessionId: newSid)
        _ = guardState.handleServerEvent(
            .audioAck(sessionId: newSid, purpose: "system_mic", status: "recording", sampleRate: 48_000, encoding: "pcm_s16le")
        )
        let staleAction = guardState.handleServerEvent(
            .audioResult(sessionId: oldSid, purpose: "system_mic", status: "stopped", reason: "primary_changed", text: nil)
        )
        XCTAssertEqual(staleAction, .none)
        XCTAssertEqual(guardState.activeSessionId, newSid)
    }

    // MARK: - 4. 文本发送幂等 msgId 与学习模板（交接书 2 & 4.3）

    func testTextSubmissionTrackerReusesMsgIdUntilEdited() {
        var tracker = TextSubmissionTracker()
        let id1 = tracker.prepareMsgId(for: "第二问有什么问题？")
        let id2 = tracker.prepareMsgId(for: "第二问有什么问题？")
        XCTAssertEqual(id1, id2, "超时重试未修改文本必须复用同一 msgId")

        let id3 = tracker.prepareMsgId(for: "第二问为什么不能用机械能守恒？")
        XCTAssertNotEqual(id1, id3, "修改文本后必须新建 msgId")
    }

    func testBuiltInStudyTemplatesMatchSpecification() {
        XCTAssertEqual(StudyPromptTemplate.builtInTemplates.count, 5)
        XCTAssertEqual(StudyPromptTemplate.builtInTemplates.first?.title, "检查我的过程")
    }

    // MARK: - 5. AI 草稿分段纠错与否定/基因型/数值保护（交接书第 3 节）

    func testOralSelfCorrectionAndNegationPreservation() {
        XCTAssertEqual(
            SpeechDraftEngine.applySelfCorrection("明天下午三点，不对，四点"),
            "明天下午四点"
        )
        XCTAssertEqual(
            SpeechDraftEngine.applySelfCorrection("保存到 C 盘，啊不对，D 盘"),
            "保存到 D 盘"
        )
        XCTAssertEqual(
            SpeechDraftEngine.applySelfCorrection("明天下午三点，不对，四点，说错了，五点"),
            "明天下午五点"
        )
        XCTAssertEqual(
            SpeechDraftEngine.applySelfCorrection("第二问选A，不对，选B"),
            "第二问选B"
        )
        XCTAssertEqual(
            SpeechDraftEngine.applySelfCorrection("周三，不对，周四"),
            "周四"
        )

        // 严禁误改正常否定、基因型、双位数、负数
        XCTAssertEqual(
            SpeechDraftEngine.tidySegmentText("这个结论不对，所以选 B"),
            "这个结论不对，所以选 B"
        )
        XCTAssertEqual(
            SpeechDraftEngine.tidySegmentText("不是 A 而是 B"),
            "不是 A 而是 B"
        )
        XCTAssertEqual(
            SpeechDraftEngine.tidySegmentText("AA、11、−3.2 和 -3.2 都保留"),
            "AA、11、−3.2 和 -3.2 都保留"
        )
        XCTAssertEqual(
            SpeechDraftEngine.deduplicateStutter(SpeechDraftEngine.cleanOralFillers("嗯，呃，我们我们需要其其他功能")),
            "我们需要其他功能"
        )
    }

    func testDraftWorkspacePreservesManualEditWhenSegmentsChange() {
        var workspace = DraftWorkspaceModel()
        workspace.appendSegment(text: "先检查第二问受力分析", role: .requirement)
        workspace.setGoal(.discussFirst)
        XCTAssertTrue(workspace.effectivePreview.contains("请先讨论可选方案和取舍"))

        workspace.updateManualPreview("我手动微调后的专属提问稿")
        XCTAssertEqual(workspace.effectivePreview, "我手动微调后的专属提问稿")

        workspace.appendSegment(text: "不要超纲用大学微积分", role: .constraint)
        XCTAssertEqual(workspace.previousSavedPreview, "我手动微调后的专属提问稿", "重建本地预览时必须保留上一版手改结果")
        workspace.swapWithSavedPreview()
        XCTAssertEqual(workspace.effectivePreview, "我手动微调后的专属提问稿")
    }

    // MARK: - 6. 诊断脱敏校验（交接书 4.3）

    func testDiagnosticRedactorStripsSecretsAndImagePayloads() {
        let entry = DiagnosticEntry(
            category: "ws_auth",
            code: "Authorization: Bearer secret_token_12345 fp=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef data:image/jpeg;base64,AAAA"
        )
        XCTAssertFalse(entry.code.contains("secret_token_12345"))
        XCTAssertFalse(entry.code.contains("0123456789abcdef0123456789abcdef"))
        XCTAssertFalse(entry.code.contains("data:image/jpeg"))
    }

    // MARK: - 7. B01 静音态跨握手与 30s 自动恢复保持 + B09 严格 hello 校验

    func testAudioSessionGuardPreservesInitialMutedAcrossHandshakeAndTerminate() {
        var guardState = AudioSessionGuard()
        let sid = "12345678-1111-2222-3333-abcdefabcdef"

        guardState.beginSession(sessionId: sid, initialMuted: true)
        XCTAssertTrue(guardState.isMuted)

        let action = guardState.handleServerEvent(
            .audioAck(sessionId: sid, purpose: "system_mic", status: "recording", sampleRate: 48_000, encoding: "pcm_s16le")
        )
        XCTAssertEqual(action, .startStreaming(sessionId: sid, initialMuted: true))
        XCTAssertTrue(guardState.isMuted)

        let terminated = guardState.terminateLocally()
        XCTAssertEqual(terminated?.sessionId, sid)
        XCTAssertEqual(terminated?.wasStreaming, true)
        XCTAssertEqual(terminated?.wasMuted, true)
    }

    func testStrictServerHelloRejectsMissingOrInvalidFields() {
        // 缺少 serverId
        let missingServerId = InboundServerEvent.parse(
            rawText: #"{"type":"hello","protocolVersion":1,"pcName":"PC"}"#,
            strictHello: true
        )
        XCTAssertEqual(missingServerId, .helloInvalid(.missingOrEmptyServerId))

        // 空 serverId
        let emptyServerId = InboundServerEvent.parse(
            rawText: #"{"type":"hello","serverId":"   ","protocolVersion":1}"#,
            strictHello: true
        )
        XCTAssertEqual(emptyServerId, .helloInvalid(.missingOrEmptyServerId))

        // 缺少 protocolVersion
        let missingVersion = InboundServerEvent.parse(
            rawText: #"{"type":"hello","serverId":"pc-01"}"#,
            strictHello: true
        )
        XCTAssertEqual(missingVersion, .helloInvalid(.missingOrInvalidProtocolVersion))

        // JSON 布尔 true 绝不能被 NSNumber 误当作 protocolVersion == 1
        let boolVersion = InboundServerEvent.parse(
            rawText: #"{"type":"hello","serverId":"pc-01","protocolVersion":true}"#,
            strictHello: true
        )
        XCTAssertEqual(boolVersion, .helloInvalid(.missingOrInvalidProtocolVersion))

        // 字符串版本拒绝
        let stringVersion = InboundServerEvent.parse(
            rawText: #"{"type":"hello","serverId":"pc-01","protocolVersion":"1"}"#,
            strictHello: true
        )
        XCTAssertEqual(stringVersion, .helloInvalid(.missingOrInvalidProtocolVersion))

        // 合法 hello 通过
        let validHello = InboundServerEvent.parse(
            rawText: #"{"type":"hello","serverId":"pc-01","pcName":"Study PC","protocolVersion":1,"virtualMicReady":true}"#,
            strictHello: true
        )
        if case .hello(let state) = validHello {
            XCTAssertEqual(state.serverId, "pc-01")
            XCTAssertEqual(state.protocolVersion, 1)
            XCTAssertEqual(state.pcName, "Study PC")
            XCTAssertTrue(state.virtualMicReady)
        } else {
            XCTFail("期望解码出合法 hello，实际为 \(String(describing: validHello))")
        }
    }
}
