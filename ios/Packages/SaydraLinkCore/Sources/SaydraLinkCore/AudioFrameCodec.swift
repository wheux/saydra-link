import Foundation

/// 与 Windows 端 `desktop/src/main/lan/protocol.ts` 字节级对齐的二进制音频帧编解码器。
///
/// 固定 24 字节协议头：
/// - `[0..1]`  魔数 `0x53 0x4C` ("SL")
/// - `[2]`     协议版本 `0x01`
/// - `[3]`     标志位：`0x00` = PCM16LE，`0x01` = IMA-ADPCM 4:1 自同步块
/// - `[4..19]` `sessionId` 去连字符后的 16 字节原始十六进制顺序（避免 Windows GUID 混合端序）
/// - `[20..23]` 无符号大端帧序号 `seq` (`UInt32`)
/// - `[24..]`  音频载荷（48kHz 单声道 20ms PCM16LE 为 960 采样 = 1920 字节，整帧 1944 字节）
public enum AudioFrameCodec {
    public static let magicHigh: UInt8 = 0x53
    public static let magicLow: UInt8 = 0x4C
    public static let protocolVersion: UInt8 = 0x01
    public static let flagPCM16LE: UInt8 = 0x00
    public static let flagIMAADPCM: UInt8 = 0x01
    public static let headerByteCount: Int = 24

    public static let systemMicSampleRate: Int = 48_000
    public static let systemMicChannels: Int = 1
    public static let systemMicFrameMs: Int = 20
    public static let systemMicSamplesPerFrame: Int = (systemMicSampleRate * systemMicFrameMs) / 1000 // 960
    public static let systemMicPCMBytesPerFrame: Int = systemMicSamplesPerFrame * 2 // 1920
    public static let systemMicPacketBytes: Int = headerByteCount + systemMicPCMBytesPerFrame // 1944

    public enum CodecError: LocalizedError, Equatable {
        case invalidSessionUUID(String)
        case invalidPCMPayloadLength(Int)
        case invalidADPCMPayloadLength(Int)

        public var errorDescription: String? {
            switch self {
            case .invalidSessionUUID(let raw):
                return "无效的录音会话 UUID：\(raw)"
            case .invalidPCMPayloadLength(let len):
                return "PCM16LE 载荷字节长度必须为正偶数（当前 \(len)）"
            case .invalidADPCMPayloadLength(let len):
                return "IMA-ADPCM 载荷至少需要 5 字节（当前 \(len)）"
            }
        }
    }

    public struct DecodedFrame: Equatable, Sendable {
        public let version: UInt8
        public let flags: UInt8
        public let sessionId: String
        public let seq: UInt32
        public let payload: Data

        public var isIMAADPCM: Bool {
            (flags & AudioFrameCodec.flagIMAADPCM) != 0
        }
    }

    private static let imaIndexTable: [Int] = [
        -1, -1, -1, -1, 2, 4, 6, 8,
        -1, -1, -1, -1, 2, 4, 6, 8
    ]

    private static let imaStepTable: [Int] = [
        7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
        50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
        253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
        1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
        3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
        11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
    ]

    /// 将标准 UUID 字符串按去连字符的十六进制顺序转为 16 字节数组。
    public static func uuidToBytes(_ uuidString: String) throws -> [UInt8] {
        let trimmed = uuidString.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = trimmed.split(separator: "-", omittingEmptySubsequences: false)
        let expectedLengths = [8, 4, 4, 4, 12]
        guard parts.count == 5,
              zip(parts, expectedLengths).allSatisfy({ $0.0.count == $0.1 }) else {
            throw CodecError.invalidSessionUUID(uuidString)
        }
        let hex = parts.joined()
        var bytes: [UInt8] = []
        bytes.reserveCapacity(16)
        var idx = hex.startIndex
        for _ in 0..<16 {
            let nextIdx = hex.index(idx, offsetBy: 2)
            guard let byte = UInt8(hex[idx..<nextIdx], radix: 16) else {
                throw CodecError.invalidSessionUUID(uuidString)
            }
            bytes.append(byte)
            idx = nextIdx
        }
        return bytes
    }

    /// 将 16 字节还原为小写标准 UUID 字符串。
    public static func bytesToUUID(_ bytes: ArraySlice<UInt8>) -> String {
        precondition(bytes.count == 16)
        let hex = bytes.map { String(format: "%02x", $0) }.joined()
        let p0 = hex.prefix(8)
        let p1 = hex.dropFirst(8).prefix(4)
        let p2 = hex.dropFirst(12).prefix(4)
        let p3 = hex.dropFirst(16).prefix(4)
        let p4 = hex.dropFirst(20).prefix(12)
        return "\(p0)-\(p1)-\(p2)-\(p3)-\(p4)"
    }

    /// 生成指定采样数的全零静音 PCM16LE 数据（默认 960 采样 = 1920 字节）。
    public static func makeSilencePCM16LE(sampleCount: Int = systemMicSamplesPerFrame) -> Data {
        Data(count: max(0, sampleCount) * 2)
    }

    /// 将小端 Int16 采样数组转为 PCM16LE `Data`。
    public static func int16SamplesToPCMData(_ samples: [Int16]) -> Data {
        var out = Data(capacity: samples.count * 2)
        for s in samples {
            let u = UInt16(bitPattern: s)
            out.append(UInt8(u & 0xFF))
            out.append(UInt8((u >> 8) & 0xFF))
        }
        return out
    }

    /// 封装单帧二进制 WebSocket 消息（24 字节头 + PCM16LE 或 IMA-ADPCM 载荷）。
    public static func encodeFrame(
        sessionId: String,
        seq: UInt32,
        pcm16LE: Data,
        useIMAADPCM: Bool = false
    ) throws -> Data {
        guard !pcm16LE.isEmpty, pcm16LE.count % 2 == 0 else {
            throw CodecError.invalidPCMPayloadLength(pcm16LE.count)
        }
        let uuidBytes = try uuidToBytes(sessionId)
        let payload = useIMAADPCM ? try encodeIMAADPCMFrame(pcm16LE: pcm16LE) : pcm16LE
        let flags = useIMAADPCM ? flagIMAADPCM : flagPCM16LE
        if useIMAADPCM && payload.count < 5 {
            throw CodecError.invalidADPCMPayloadLength(payload.count)
        }

        var packet = Data(capacity: headerByteCount + payload.count)
        packet.append(magicHigh)
        packet.append(magicLow)
        packet.append(protocolVersion)
        packet.append(flags)
        packet.append(contentsOf: uuidBytes)
        packet.append(UInt8((seq >> 24) & 0xFF))
        packet.append(UInt8((seq >> 16) & 0xFF))
        packet.append(UInt8((seq >> 8) & 0xFF))
        packet.append(UInt8(seq & 0xFF))
        packet.append(payload)
        return packet
    }

    /// 解码单帧二进制音频包（用于本地协议自检与单元测试对照）。
    public static func decodeFrame(_ raw: Data) -> DecodedFrame? {
        guard raw.count > headerByteCount else { return nil }
        let bytes = [UInt8](raw)
        guard bytes[0] == magicHigh, bytes[1] == magicLow else { return nil }
        let version = bytes[2]
        guard version == protocolVersion else { return nil }
        let flags = bytes[3]
        let payloadLen = bytes.count - headerByteCount
        let isAdpcm = (flags & flagIMAADPCM) != 0
        if !isAdpcm && payloadLen % 2 != 0 { return nil }
        if isAdpcm && payloadLen < 5 { return nil }

        let sessionId = bytesToUUID(bytes[4..<20])
        let seq = (UInt32(bytes[20]) << 24)
            | (UInt32(bytes[21]) << 16)
            | (UInt32(bytes[22]) << 8)
            | UInt32(bytes[23])
        let payload = raw.subdata(in: headerByteCount..<raw.count)
        return DecodedFrame(
            version: version,
            flags: flags,
            sessionId: sessionId,
            seq: seq,
            payload: payload
        )
    }

    /// 将一帧 PCM16LE 编码为自同步 IMA-ADPCM 4:1 数据块（每帧独立 4 字节预测头，丢包不串帧）。
    public static func encodeIMAADPCMFrame(pcm16LE: Data, initialStepIndex: Int = 0) throws -> Data {
        guard !pcm16LE.isEmpty, pcm16LE.count % 2 == 0 else {
            throw CodecError.invalidPCMPayloadLength(pcm16LE.count)
        }
        let bytes = [UInt8](pcm16LE)
        let sampleCount = bytes.count / 2
        let firstU16 = UInt16(bytes[0]) | (UInt16(bytes[1]) << 8)
        var predictor = Int(Int16(bitPattern: firstU16))
        var stepIndex = min(88, max(0, initialStepIndex))
        let remaining = sampleCount - 1
        let bodyBytes = max(1, (remaining + 1) / 2)

        var out = [UInt8]()
        out.reserveCapacity(4 + bodyBytes)
        let predU16 = UInt16(bitPattern: Int16(clamping: predictor))
        out.append(UInt8(predU16 & 0xFF))
        out.append(UInt8((predU16 >> 8) & 0xFF))
        out.append(UInt8(stepIndex))
        out.append(UInt8(remaining & 1))

        if remaining == 0 {
            out.append(0)
            return Data(out)
        }

        var lowNibble: Int = -1
        for i in 1..<sampleCount {
            let u16 = UInt16(bytes[i * 2]) | (UInt16(bytes[i * 2 + 1]) << 8)
            let sample = Int(Int16(bitPattern: u16))
            let step = imaStepTable[stepIndex]
            var diff = sample - predictor
            var nibble = 0
            if diff < 0 {
                nibble = 8
                diff = -diff
            }
            var vpdiff = step >> 3
            if diff >= step {
                nibble |= 4
                diff -= step
                vpdiff += step
            }
            if diff >= (step >> 1) {
                nibble |= 2
                diff -= (step >> 1)
                vpdiff += (step >> 1)
            }
            if diff >= (step >> 2) {
                nibble |= 1
                vpdiff += (step >> 2)
            }

            if (nibble & 8) != 0 {
                predictor -= vpdiff
            } else {
                predictor += vpdiff
            }
            predictor = min(32767, max(-32768, predictor))
            stepIndex = min(88, max(0, stepIndex + imaIndexTable[nibble]))

            if lowNibble < 0 {
                lowNibble = nibble & 0x0F
            } else {
                let packed = UInt8(lowNibble | ((nibble & 0x0F) << 4))
                out.append(packed)
                lowNibble = -1
            }
        }
        if lowNibble >= 0 {
            out.append(UInt8(lowNibble))
        }
        return Data(out)
    }

    /// 解码自同步 IMA-ADPCM 数据块为 Int16 采样数组。
    public static func decodeIMAADPCMFrame(_ adpcm: Data) -> [Int16] {
        guard adpcm.count >= 4 else { return [] }
        let bytes = [UInt8](adpcm)
        let firstU16 = UInt16(bytes[0]) | (UInt16(bytes[1]) << 8)
        var predictor = Int(Int16(bitPattern: firstU16))
        var stepIndex = min(88, max(0, Int(bytes[2])))
        let hasOddTail = (bytes[3] & 1) == 1
        let dataBytes = bytes.count - 4
        let remaining = dataBytes == 0 ? 0 : (dataBytes * 2 - (hasOddTail ? 1 : 0))
        let totalSamples = 1 + max(0, remaining)

        var samples: [Int16] = []
        samples.reserveCapacity(totalSamples)
        samples.append(Int16(clamping: predictor))

        for b in 4..<bytes.count where samples.count < totalSamples {
            let packed = Int(bytes[b])
            for shift in stride(from: 0, through: 4, by: 4) {
                if samples.count >= totalSamples { break }
                let nibble = (packed >> shift) & 0x0F
                let step = imaStepTable[stepIndex]
                var vpdiff = step >> 3
                if (nibble & 4) != 0 { vpdiff += step }
                if (nibble & 2) != 0 { vpdiff += (step >> 1) }
                if (nibble & 1) != 0 { vpdiff += (step >> 2) }
                if (nibble & 8) != 0 {
                    predictor -= vpdiff
                } else {
                    predictor += vpdiff
                }
                predictor = min(32767, max(-32768, predictor))
                stepIndex = min(88, max(0, stepIndex + imaIndexTable[nibble]))
                samples.append(Int16(clamping: predictor))
            }
        }
        return samples
    }

    /// 计算 PCM16LE 数据的归一化音量均方根 RMS (`0.0 ... 1.0`)。
    public static func computeRMS(pcm16LE: Data) -> Float {
        let sampleCount = pcm16LE.count / 2
        guard sampleCount > 0 else { return 0 }
        var sumSq: Double = 0
        pcm16LE.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
            for i in 0..<sampleCount {
                let lo = UInt16(base[i * 2])
                let hi = UInt16(base[i * 2 + 1])
                let sample = Double(Int16(bitPattern: lo | (hi << 8))) / 32768.0
                sumSq += sample * sample
            }
        }
        let rms = sqrt(sumSq / Double(sampleCount))
        return Float(min(1.0, max(0.0, rms)))
    }
}
