import Foundation
import AVFoundation

/// Shared Silero VAD speech-activity detector powered by tinyasr's pure-Rust VAD engine.
/// Produces compact 32 ms per-chunk speech probabilities (quantized to 1 byte/chunk for storage/IPC)
/// and plans bounded VAD-valley chunks for draft transcription.
enum SpeechDetector {
    static let sampleRate: Double = 16_000.0
    static let chunkSamples: Int = 512
    static let hopSeconds: Double = Double(chunkSamples) / sampleRate // 0.032 s

    struct Result {
        let sourceID: String
        let probs: [Float]
        let hopSeconds: Double
        let duration: Double

        func encodeU8Data() -> Data {
            var data = Data(count: probs.count)
            data.withUnsafeMutableBytes { raw in
                guard let dst = raw.bindMemory(to: UInt8.self).baseAddress else { return }
                for i in 0..<probs.count {
                    let p = probs[i]
                    let clamped = p.isFinite ? max(0.0, min(1.0, p)) : 0.0
                    dst[i] = UInt8(clamped * 255.0 + 0.5)
                }
            }
            return data
        }

        func encodeU8Base64() -> String {
            encodeU8Data().base64EncodedString()
        }
    }

    struct TimeRange: Equatable {
        let start: Double
        let end: Double
    }

    private static let modelLock = NSLock()
    private static var cachedVadPath: String?
    private static var cachedVadHandle: OpaquePointer?

    static func locateSileroModelURL() -> URL? {
        let fm = FileManager.default
        if let envPath = ProcessInfo.processInfo.environment["TWOOFCOINS_SILERO_VAD_PATH"],
           !envPath.isEmpty, fm.isReadableFile(atPath: envPath) {
            return URL(fileURLWithPath: envPath)
        }
        var candidates = [URL]()
        if let res = Bundle.main.resourceURL {
            candidates.append(res.appendingPathComponent("models/silero_vad.onnx"))
            candidates.append(res.appendingPathComponent("silero_vad.onnx"))
        }
        if let url = Bundle.main.url(forResource: "silero_vad", withExtension: "onnx") {
            candidates.append(url)
        }
        if let exe = Bundle.main.executableURL?.deletingLastPathComponent() {
            candidates.append(exe.appendingPathComponent("models/silero_vad.onnx"))
            candidates.append(exe.appendingPathComponent("../Resources/models/silero_vad.onnx").standardizedFileURL)
        }
        return candidates.first { fm.isReadableFile(atPath: $0.path) }
    }

    static func isAvailable() -> Bool {
        locateSileroModelURL() != nil
    }

    private static func sharedVadHandle() throws -> OpaquePointer {
        guard let url = locateSileroModelURL() else {
            throw StudioError.message("The bundled speech detection model (silero_vad.onnx) is missing.")
        }
        let path = url.path
        modelLock.lock()
        defer { modelLock.unlock() }
        if let existing = cachedVadHandle, cachedVadPath == path {
            return existing
        }
        if let existing = cachedVadHandle {
            tinyasr_vad_free(existing)
            cachedVadHandle = nil
            cachedVadPath = nil
        }
        var errBuf = [CChar](repeating: 0, count: 512)
        guard let handle = path.withCString({ cPath in
            tinyasr_vad_load_file(cPath, &errBuf, errBuf.count)
        }) else {
            let reason = String(cString: errBuf)
            throw StudioError.message(reason.isEmpty ? "Could not load the speech detection model." : reason)
        }
        cachedVadHandle = handle
        cachedVadPath = path
        return handle
    }

    static func decodeU8Data(_ data: Data) -> [Float] {
        guard !data.isEmpty else { return [] }
        var out = [Float](repeating: 0, count: data.count)
        data.withUnsafeBytes { raw in
            guard let src = raw.bindMemory(to: UInt8.self).baseAddress else { return }
            for i in 0..<data.count {
                out[i] = Float(src[i]) / 255.0
            }
        }
        return out
    }

    static func encodeU8Base64(from raw: Any?) -> String? {
        if let data = raw as? Data, !data.isEmpty {
            return data.base64EncodedString()
        }
        if let floats = raw as? [Float], !floats.isEmpty {
            var bytes = Data(count: floats.count)
            bytes.withUnsafeMutableBytes { outBuf in
                guard let dst = outBuf.bindMemory(to: UInt8.self).baseAddress else { return }
                for i in 0..<floats.count {
                    let v = floats[i]
                    let c = v.isFinite ? max(0.0, min(1.0, v)) : 0.0
                    dst[i] = UInt8(c * 255.0 + 0.5)
                }
            }
            return bytes.base64EncodedString()
        }
        if let doubles = raw as? [Double], !doubles.isEmpty {
            var bytes = Data(count: doubles.count)
            bytes.withUnsafeMutableBytes { outBuf in
                guard let dst = outBuf.bindMemory(to: UInt8.self).baseAddress else { return }
                for i in 0..<doubles.count {
                    let v = doubles[i]
                    let c = v.isFinite ? max(0.0, min(1.0, v)) : 0.0
                    dst[i] = UInt8(c * 255.0 + 0.5)
                }
            }
            return bytes.base64EncodedString()
        }
        if let nums = raw as? [NSNumber], !nums.isEmpty {
            var bytes = Data(count: nums.count)
            bytes.withUnsafeMutableBytes { outBuf in
                guard let dst = outBuf.bindMemory(to: UInt8.self).baseAddress else { return }
                for i in 0..<nums.count {
                    let v = nums[i].doubleValue
                    let c = v.isFinite ? max(0.0, min(1.0, v)) : 0.0
                    dst[i] = UInt8(c * 255.0 + 0.5)
                }
            }
            return bytes.base64EncodedString()
        }
        return nil
    }

    static func evaluatePCM(_ pcm: [Float], checkCancellation: () throws -> Void = {}) throws -> [Float] {
        let vad = try sharedVadHandle()
        guard let state = tinyasr_vad_state_new() else {
            throw StudioError.message("Could not initialize speech detector state.")
        }
        defer { tinyasr_vad_state_free(state) }

        let totalChunks = pcm.count / chunkSamples
        let rem = pcm.count % chunkSamples
        let outCount = totalChunks + (rem >= 64 ? 1 : 0)
        guard outCount > 0 else { return [] }
        var probs = [Float](repeating: 0, count: outCount)

        let batchChunks = 512 // ~16.4 s per batch
        var done = 0
        while done < totalChunks {
            try checkCancellation()
            let n = min(batchChunks, totalChunks - done)
            let rc: Int32 = pcm.withUnsafeBufferPointer { pcmBuf in
                probs.withUnsafeMutableBufferPointer { probBuf in
                    tinyasr_vad_eval_chunks(
                        vad,
                        state,
                        pcmBuf.baseAddress!.advanced(by: done * chunkSamples),
                        n,
                        probBuf.baseAddress!.advanced(by: done)
                    )
                }
            }
            guard rc == 0 else {
                throw StudioError.message("Speech detection failed while evaluating audio chunks.")
            }
            done += n
        }
        if rem >= 64 {
            var tail = [Float](repeating: 0, count: chunkSamples)
            for i in 0..<rem { tail[i] = pcm[totalChunks * chunkSamples + i] }
            var tailProb: Float = 0
            let rc = tail.withUnsafeBufferPointer { buf in
                tinyasr_vad_eval_chunks(vad, state, buf.baseAddress!, 1, &tailProb)
            }
            guard rc == 0 else {
                throw StudioError.message("Speech detection failed on final audio chunk.")
            }
            probs[totalChunks] = tailProb
        }
        return probs
    }

    /// Streams audio from disk in bounded chunks (constant RAM) and evaluates Silero VAD
    /// on one or more channel selections sharing the same file in a single decode pass.
    static func detectFile(
        url: URL,
        channels: [(sourceID: String, channelIndex: Int?)],
        checkCancellation: () throws -> Void = {},
        progress: ((Double) -> Void)? = nil
    ) throws -> [Result] {
        guard !channels.isEmpty else { return [] }
        let vad = try sharedVadHandle()
        let input = try AVAudioFile(forReading: url)
        let inputRate = input.processingFormat.sampleRate
        let totalFrames = input.length
        let duration = Double(totalFrames) / inputRate
        guard duration.isFinite, duration > 0 else {
            throw StudioError.message("The audio file has no playable samples.")
        }
        let inChannels = Int(input.processingFormat.channelCount)
        for ch in channels {
            if let idx = ch.channelIndex, idx < 0 || idx >= inChannels {
                throw StudioError.message("This audio file does not contain channel \(idx + 1).")
            }
        }

        guard let outFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false),
              let monoInFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: inputRate, channels: 1, interleaved: false),
              let readBuffer = AVAudioPCMBuffer(pcmFormat: input.processingFormat, frameCapacity: 65_536) else {
            throw StudioError.message("This audio format cannot be decoded for speech detection.")
        }

        let streamCount = channels.count
        var converters = [AVAudioConverter]()
        var states = [OpaquePointer]()
        var pendings = Array(repeating: [Float](), count: streamCount)
        var outputs = Array(repeating: [Float](), count: streamCount)
        let estChunks = max(1, Int(ceil(duration / hopSeconds)))

        defer {
            for st in states { tinyasr_vad_state_free(st) }
        }
        for i in 0..<streamCount {
            let convInFmt = (channels[i].channelIndex != nil && inChannels > 1) ? monoInFormat : input.processingFormat
            guard let conv = AVAudioConverter(from: convInFmt, to: outFormat),
                  let st = tinyasr_vad_state_new() else {
                throw StudioError.message("Could not initialize speech detector pipeline.")
            }
            converters.append(conv)
            states.append(st)
            pendings[i].reserveCapacity(chunkSamples * 64)
            outputs[i].reserveCapacity(estChunks)
        }

        let batchThreshold = chunkSamples * 64 // ~2.05 s per VAD batch

        func evalPendingStreams(flushTail: Bool) throws {
            var evalErr: Error?
            let errLock = NSLock()
            let runOne: (Int) -> Void = { idx in
                var p = pendings[idx]
                let wholeChunks = p.count / chunkSamples
                if wholeChunks > 0 {
                    var batchProbs = [Float](repeating: 0, count: wholeChunks)
                    let rc: Int32 = p.withUnsafeBufferPointer { pcmBuf in
                        batchProbs.withUnsafeMutableBufferPointer { probBuf in
                            tinyasr_vad_eval_chunks(vad, states[idx], pcmBuf.baseAddress!, wholeChunks, probBuf.baseAddress!)
                        }
                    }
                    if rc != 0 {
                        errLock.lock()
                        evalErr = StudioError.message("Speech detection failed while scanning audio.")
                        errLock.unlock()
                        return
                    }
                    outputs[idx].append(contentsOf: batchProbs)
                    p.removeFirst(wholeChunks * chunkSamples)
                }
                if flushTail && p.count >= 64 {
                    p.append(contentsOf: repeatElement(0, count: chunkSamples - p.count))
                    var tailProb: Float = 0
                    let rc = p.withUnsafeBufferPointer { pcmBuf in
                        tinyasr_vad_eval_chunks(vad, states[idx], pcmBuf.baseAddress!, 1, &tailProb)
                    }
                    if rc != 0 {
                        errLock.lock()
                        evalErr = StudioError.message("Speech detection failed on trailing audio.")
                        errLock.unlock()
                        return
                    }
                    outputs[idx].append(tailProb)
                    p.removeAll(keepingCapacity: false)
                }
                pendings[idx] = p
            }

            if streamCount > 1 {
                DispatchQueue.concurrentPerform(iterations: streamCount, execute: runOne)
            } else {
                runOne(0)
            }
            if let evalErr { throw evalErr }
        }

        var lastProgress = -1.0
        while input.framePosition < totalFrames {
            try checkCancellation()
            let toRead = AVAudioFrameCount(min(Int64(readBuffer.frameCapacity), totalFrames - input.framePosition))
            readBuffer.frameLength = 0
            try input.read(into: readBuffer, frameCount: toRead)
            let frames = Int(readBuffer.frameLength)
            if frames == 0 { break }

            // Convert each requested channel selection into 16 kHz mono float32
            for idx in 0..<streamCount {
                let chOpt = channels[idx].channelIndex
                let feedBuf: AVAudioPCMBuffer
                if let chIdx = chOpt, inChannels > 1 {
                    guard let mono = AVAudioPCMBuffer(pcmFormat: monoInFormat, frameCapacity: readBuffer.frameLength),
                          let srcCh = readBuffer.floatChannelData,
                          let dstCh = mono.floatChannelData else {
                        throw StudioError.message("Could not extract speaker channel for speech detection.")
                    }
                    mono.frameLength = readBuffer.frameLength
                    memcpy(dstCh[0], srcCh[chIdx], frames * MemoryLayout<Float>.size)
                    feedBuf = mono
                } else {
                    feedBuf = readBuffer
                }

                let estOutFrames = AVAudioFrameCount(ceil(Double(frames) * sampleRate / inputRate)) + 64
                guard let outBuf = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: max(1024, estOutFrames)) else {
                    throw StudioError.message("Could not allocate speech detection buffer.")
                }
                var fed = false
                while true {
                    var convErr: NSError?
                    let status = converters[idx].convert(to: outBuf, error: &convErr) { _, outStatus in
                        if fed {
                            outStatus.pointee = .noDataNow
                            return nil
                        }
                        fed = true
                        outStatus.pointee = .haveData
                        return feedBuf
                    }
                    if let convErr { throw convErr }
                    if outBuf.frameLength > 0, let ptr = outBuf.floatChannelData?[0] {
                        pendings[idx].append(contentsOf: UnsafeBufferPointer(start: ptr, count: Int(outBuf.frameLength)))
                    }
                    if status == .inputRanDry || status == .endOfStream { break }
                    if status == .error { throw StudioError.message("Audio resampling failed during speech detection.") }
                }
            }

            if pendings[0].count >= batchThreshold {
                try evalPendingStreams(flushTail: false)
            }

            let frac = min(1.0, Double(input.framePosition) / Double(max(1, totalFrames)))
            if frac - lastProgress >= 0.02 {
                lastProgress = frac
                progress?(frac)
            }
        }

        // Drain resamplers & evaluate trailing chunks
        for idx in 0..<streamCount {
            guard let outBuf = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: 4096) else { continue }
            while true {
                var convErr: NSError?
                let status = converters[idx].convert(to: outBuf, error: &convErr) { _, outStatus in
                    outStatus.pointee = .endOfStream
                    return nil
                }
                if let convErr { throw convErr }
                if outBuf.frameLength > 0, let ptr = outBuf.floatChannelData?[0] {
                    pendings[idx].append(contentsOf: UnsafeBufferPointer(start: ptr, count: Int(outBuf.frameLength)))
                }
                if status == .endOfStream || outBuf.frameLength == 0 { break }
            }
        }
        try evalPendingStreams(flushTail: true)
        progress?(1.0)

        return (0..<streamCount).map { idx in
            Result(sourceID: channels[idx].sourceID, probs: outputs[idx], hopSeconds: hopSeconds, duration: duration)
        }
    }

    static func detectSpeech(
        url: URL,
        sourceID: String = "",
        channelIndex: Int? = nil,
        checkCancellation: () throws -> Void = {},
        progress: ((Double) -> Void)? = nil
    ) throws -> Result {
        let list = try detectFile(url: url, channels: [(sourceID, channelIndex)], checkCancellation: checkCancellation, progress: progress)
        guard let first = list.first else {
            throw StudioError.message("Speech detection produced no output.")
        }
        return first
    }

    /// Plans bounded transcription windows (<= maxChunkSec) from active intervals by splitting long
    /// continuous runs at the lowest Silero VAD probability valley in [minChunkSec, maxChunkSec].
    /// Eliminates tinyasr's 20 s continuous-speech chunk dropout bug without cutting mid-syllable.
    static func planTranscriptionChunks(
        probs: [Float],
        hopSeconds: Double = SpeechDetector.hopSeconds,
        duration: Double,
        activeRanges: [TimeRange]? = nil,
        maxChunkSec: Double = 12.0,
        minChunkSec: Double = 6.0
    ) -> [TimeRange] {
        guard duration.isFinite, duration > 0 else { return [] }
        let baseRanges: [TimeRange]
        if let activeRanges, !activeRanges.isEmpty {
            let clamped = activeRanges.compactMap { r -> TimeRange? in
                let a = max(0.0, min(duration, r.start))
                let b = max(a, min(duration, r.end))
                return b - a >= 0.05 ? TimeRange(start: a, end: b) : nil
            }.sorted { $0.start < $1.start || ($0.start == $1.start && $0.end < $1.end) }
            var merged = [TimeRange]()
            for r in clamped {
                if let last = merged.last, r.start <= last.end + 0.15 {
                    merged[merged.count - 1] = TimeRange(start: last.start, end: max(last.end, r.end))
                } else {
                    merged.append(r)
                }
            }
            baseRanges = merged
        } else {
            baseRanges = [TimeRange(start: 0.0, end: duration)]
        }

        var chunks = [TimeRange]()
        for range in baseRanges {
            var cur = range.start
            while range.end - cur > maxChunkSec + 0.5 {
                let searchStart = cur + minChunkSec
                let searchEnd = min(range.end - 1.0, cur + maxChunkSec)
                if searchEnd <= searchStart {
                    break
                }
                let cutTime: Double
                if !probs.isEmpty && hopSeconds > 0 {
                    let i0 = max(0, min(probs.count - 1, Int(floor(searchStart / hopSeconds))))
                    let i1 = max(i0, min(probs.count - 1, Int(ceil(searchEnd / hopSeconds))))
                    var bestIdx = i1
                    var bestScore = Double.infinity
                    for idx in i0...i1 {
                        // 5-chunk (~160 ms) smoothed probability favors genuine inter-phrase pauses
                        let lo = max(0, idx - 2)
                        let hi = min(probs.count - 1, idx + 2)
                        var sum = 0.0
                        for k in lo...hi { sum += Double(probs[k]) }
                        let meanP = sum / Double(hi - lo + 1)
                        // Slight preference for longer balanced chunks when probabilities tie
                        let frac = Double(idx - i0) / Double(max(1, i1 - i0))
                        let score = meanP - 0.02 * frac
                        if score < bestScore {
                            bestScore = score
                            bestIdx = idx
                        }
                    }
                    cutTime = min(searchEnd, max(searchStart, (Double(bestIdx) + 0.5) * hopSeconds))
                } else {
                    cutTime = cur + maxChunkSec
                }
                chunks.append(TimeRange(start: cur, end: cutTime))
                cur = cutTime
            }
            if range.end - cur >= 0.05 {
                chunks.append(TimeRange(start: cur, end: range.end))
            }
        }
        return chunks
    }

    /// Native bridge handler for `detectSpeech`: batches stereo L/R sources sharing the same path
    /// so stereo episodes decode once and run Left & Right VAD in parallel.
    static func handle(payload: [String: Any], progress: ((String, Double) -> Void)? = nil) throws -> [String: Any] {
        guard let rawSources = payload["sources"] as? [[String: Any]], !rawSources.isEmpty else {
            throw StudioError.message("Add audio sources before detecting speech.")
        }
        struct Item {
            let id: String
            let name: String
            let path: String
            let channelIndex: Int?
        }
        let items: [Item] = try rawSources.map { dict in
            guard let id = dict["id"] as? String, !id.isEmpty,
                  let path = dict["path"] as? String, !path.isEmpty else {
                throw StudioError.message("A source is missing its audio file path.")
            }
            guard FileManager.default.isReadableFile(atPath: path) else {
                throw StudioError.message("The source audio is missing or unreadable: \(URL(fileURLWithPath: path).lastPathComponent)")
            }
            let name = (dict["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? URL(fileURLWithPath: path).lastPathComponent
            let channelIndex: Int?
            if let rawCh = dict["channelIndex"] as? NSNumber, CFGetTypeID(rawCh) != CFBooleanGetTypeID() {
                let val = rawCh.doubleValue
                guard val.isFinite, floor(val) == val, val >= 0, val <= 31 else {
                    throw StudioError.message("A source has an invalid channel index.")
                }
                channelIndex = Int(val)
            } else {
                channelIndex = nil
            }
            return Item(id: id, name: name, path: path, channelIndex: channelIndex)
        }

        // Group sources sharing the exact same file path (e.g. split stereo L/R) to decode once
        var pathOrder = [String]()
        var byPath = [String: [Item]]()
        for item in items {
            if byPath[item.path] == nil { pathOrder.append(item.path) }
            byPath[item.path, default: []].append(item)
        }

        var resultDicts = [[String: Any]]()
        resultDicts.reserveCapacity(items.count)
        let totalGroups = Double(max(1, pathOrder.count))
        for (gIdx, path) in pathOrder.enumerated() {
            let group = byPath[path] ?? []
            let label = group.count > 1
                ? URL(fileURLWithPath: path).lastPathComponent
                : (group.first?.name ?? URL(fileURLWithPath: path).lastPathComponent)
            let groupResults = try detectFile(
                url: URL(fileURLWithPath: path),
                channels: group.map { ($0.id, $0.channelIndex) },
                progress: { frac in
                    let overall = (Double(gIdx) + frac) / totalGroups
                    progress?("Detecting speech in \(label)…", overall)
                }
            )
            for res in groupResults {
                resultDicts.append([
                    "sourceId": res.sourceID,
                    "speechProbsU8": res.encodeU8Base64(),
                    "speechProbHop": res.hopSeconds,
                    "duration": res.duration
                ])
            }
        }
        progress?("Speech detection complete.", 1.0)
        return [
            "engine": "silero-vad",
            "hopSeconds": hopSeconds,
            "results": resultDicts
        ]
    }
}
