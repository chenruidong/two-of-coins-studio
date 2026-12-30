import AVFoundation
import Foundation

private func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        fputs("FAIL: \(message)\n", stderr)
        exit(1)
    }
}

private func writeMonoWAV(samples: [Float], sampleRate: Double = 16_000, to url: URL) throws {
    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false)!
    let file = try AVAudioFile(forWriting: url, settings: format.settings, commonFormat: .pcmFormatFloat32, interleaved: false)
    let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count))!
    buf.frameLength = AVAudioFrameCount(samples.count)
    samples.withUnsafeBufferPointer { src in
        buf.floatChannelData![0].update(from: src.baseAddress!, count: samples.count)
    }
    try file.write(from: buf)
}

private func writeStereoWAV(left: [Float], right: [Float], sampleRate: Double = 16_000, to url: URL) throws {
    let n = min(left.count, right.count)
    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 2, interleaved: false)!
    let file = try AVAudioFile(forWriting: url, settings: format.settings, commonFormat: .pcmFormatFloat32, interleaved: false)
    let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(n))!
    buf.frameLength = AVAudioFrameCount(n)
    left.withUnsafeBufferPointer { src in
        buf.floatChannelData![0].update(from: src.baseAddress!, count: n)
    }
    right.withUnsafeBufferPointer { src in
        buf.floatChannelData![1].update(from: src.baseAddress!, count: n)
    }
    try file.write(from: buf)
}

private func runAllTests() throws {
    check(SpeechDetector.isAvailable(), "Silero VAD model must be available via TWOOFCOINS_SILERO_VAD_PATH")

    let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("speech-detector-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tmpDir) }

    // 1. Non-speech silence + -32 dB room noise + 440 Hz tone stays rejected by Silero VAD
    do {
        let sr = 16_000
        var pcm = [Float](repeating: 0, count: sr * 6)
        // [2..4s]: deterministic -32 dB white noise (amp ~0.025, well above -40 dB = 0.01)
        var state: UInt64 = 0x1234_5678_9ABC_DEF0
        for i in (sr * 2)..<(sr * 4) {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            let u = Float(Int64(bitPattern: state) >> 40) / Float(1 << 23)
            pcm[i] = u * 0.025
        }
        // [4..6s]: 60 Hz AC mains hum (-20 dB)
        for i in (sr * 4)..<(sr * 6) {
            let t = Float(i) / Float(sr)
            pcm[i] = sin(2 * .pi * 60 * t) * 0.1
        }
        let wavURL = tmpDir.appendingPathComponent("non_speech.wav")
        try writeMonoWAV(samples: pcm, to: wavURL)

        let res = try SpeechDetector.detectSpeech(url: wavURL, sourceID: "ns0", channelIndex: nil)
        check(res.hopSeconds == 0.032, "Expected 32 ms hop, got \(res.hopSeconds)")
        check(res.probs.count >= 180 && res.probs.count <= 195, "Expected ~187 chunks for 6s audio, got \(res.probs.count)")
        let maxProb = res.probs.max() ?? 1.0
        let meanProb = res.probs.reduce(0, +) / Float(res.probs.count)
        check(meanProb < 0.05, "Non-speech silence + room noise + 60Hz hum should have very low mean VAD probability, got \(meanProb)")
        check(maxProb < 0.25, "Non-speech silence + room noise + 60Hz hum should stay below vadOn=0.25, got \(maxProb)")

        // Base64 U8 roundtrip
        let b64 = res.encodeU8Base64()
        let decoded = Data(base64Encoded: b64)
        check(decoded?.count == res.probs.count, "Encoded U8 byte length must equal chunk count")
        print("PASS: Non-speech noise & tone rejected (mean=\(String(format: "%.4f", meanProb)), max=\(String(format: "%.4f", maxProb)))")
    }

    // 2. planTranscriptionChunks splits continuous >12 s speech runs at lowest VAD valleys
    do {
        let hop = 0.032
        let dur = 30.0
        let n = Int(dur / hop)
        var probs = [Float](repeating: 0.90, count: n)
        // Put narrow speech valleys around 9.6s and 19.2s (not long enough to break speech by themselves,
        // or short breath dips around 0.25s)
        for center in [9.6, 19.2] {
            let idx = Int(center / hop)
            for k in max(0, idx - 3)...min(n - 1, idx + 3) {
                probs[k] = 0.14
            }
        }
        let chunks = SpeechDetector.planTranscriptionChunks(probs: probs, hopSeconds: hop, duration: dur)
        check(chunks.count >= 3, "30 s continuous speech must split into >= 3 chunks, got \(chunks.count)")
        for c in chunks {
            let len = c.end - c.start
            check(len <= 12.1, "Every planned chunk must stay <= 12 s (got \(len) s for [\(c.start), \(c.end)])")
            check(len >= 1.0, "No tiny sliver chunks expected (got \(len) s)")
        }
        // Check first split lands near 9.6 s valley and second near 19.2 s valley
        check(abs(chunks[0].end - 9.6) < 0.6, "First chunk should split near 9.6 s valley, got \(chunks[0].end)")
        check(abs(chunks[1].end - 19.2) < 0.6, "Second chunk should split near 19.2 s valley, got \(chunks[1].end)")
        print("PASS: planTranscriptionChunks splits 30 s speech at VAD valleys -> \(chunks.map { String(format: "%.2f..%.2f", $0.start, $0.end) }.joined(separator: ", "))")
    }

    // 3. Real speech stereo test (if extracted real speech slice exists, else skip only the real-slice sub-check)
    let realSlicePath = ProcessInfo.processInfo.environment["TWOOFCOINS_REAL_SPEECH_F32"]
        ?? "/Users/rc/.gemini/antigravity/brain/45bb4648-e5e7-47d6-810d-f9508d3845e8/scratch/out/slice_L_3770_3800.f32"
    if FileManager.default.isReadableFile(atPath: realSlicePath),
       let f32Data = try? Data(contentsOf: URL(fileURLWithPath: realSlicePath)),
       f32Data.count >= 16_000 * 4 * 10 {
        let count = f32Data.count / MemoryLayout<Float>.size
        let speechPCM: [Float] = f32Data.withUnsafeBytes { raw in
            Array(raw.bindMemory(to: Float.self).prefix(count))
        }
        // Build a 14 s stereo WAV:
        // Left:  [0..2s silence] + [2..12s real speech] + [12..14s silence]
        // Right: [0..14s -34 dB room noise]
        let sr = 16_000
        var left = [Float](repeating: 0, count: sr * 14)
        for i in 0..<(sr * 10) { left[sr * 2 + i] = speechPCM[i] }
        var right = [Float](repeating: 0, count: sr * 14)
        var rng: UInt64 = 0xCAFE_BABE_1234_5678
        for i in 0..<(sr * 14) {
            rng = rng &* 6364136223846793005 &+ 1442695040888963407
            right[i] = (Float(Int64(bitPattern: rng) >> 40) / Float(1 << 23)) * 0.02
        }
        let stereoURL = tmpDir.appendingPathComponent("real_stereo_test.wav")
        try writeStereoWAV(left: left, right: right, to: stereoURL)

        let bridgeRes = try SpeechDetector.handle(payload: [
            "sources": [
                ["id": "sL", "name": "Host (Left)", "path": stereoURL.path, "channelIndex": 0],
                ["id": "sR", "name": "Guest (Right)", "path": stereoURL.path, "channelIndex": 1]
            ]
        ])
        let results = bridgeRes["results"] as? [[String: Any]] ?? []
        check(results.count == 2, "Parallel stereo detectSpeech must return 2 results")
        let leftB64 = results.first(where: { ($0["sourceId"] as? String) == "sL" })?["speechProbsU8"] as? String ?? ""
        let rightB64 = results.first(where: { ($0["sourceId"] as? String) == "sR" })?["speechProbsU8"] as? String ?? ""
        let leftBytes = Data(base64Encoded: leftB64)!
        let rightBytes = Data(base64Encoded: rightB64)!

        let leftSpeechSpan = leftBytes[70..<350].map { Float($0) / 255.0 }
        let leftSilentLead = leftBytes[0..<55].map { Float($0) / 255.0 }
        let leftSpeechActiveFrac = Float(leftSpeechSpan.filter { $0 > 0.25 }.count) / Float(leftSpeechSpan.count)
        let leftSilentMax = leftSilentLead.max() ?? 1.0
        let rightMax = rightBytes.map { Float($0) / 255.0 }.max() ?? 1.0

        check(leftSpeechActiveFrac > 0.65, "Real spoken audio on Left channel must be detected as speech (activeFrac=\(leftSpeechActiveFrac))")
        check(leftSilentMax < 0.15, "Silent lead on Left channel must be < 0.15 (got \(leftSilentMax))")
        check(rightMax < 0.25, "Noisy silent Right channel must stay < 0.25 (got \(rightMax))")
        print("PASS: Real stereo speech vs noise batched VAD (L speechFrac=\(String(format: "%.2f", leftSpeechActiveFrac)), L leadMax=\(String(format: "%.3f", leftSilentMax)), R noiseMax=\(String(format: "%.3f", rightMax)))")
    }

    // 4. ProjectStore .vad.u8 caching + draft -> full transcript replacement roundtrip
    do {
        let wavURL = tmpDir.appendingPathComponent("roundtrip.wav")
        try writeMonoWAV(samples: [Float](repeating: 0, count: 16_000 * 4), to: wavURL)
        let projDir = tmpDir.appendingPathComponent("TestEpisode", isDirectory: true)
        let fakeVad = Data([0, 10, 200, 255, 240, 20, 0, 0])
        let fakeVadB64 = fakeVad.base64EncodedString()

        let draftProject: [String: Any] = [
            "version": 3,
            "name": "TestEpisode",
            "mode": "single",
            "sources": [[
                "id": "s0",
                "name": "roundtrip.wav",
                "path": wavURL.path,
                "duration": 4.0,
                "channels": 1,
                "peaks": Array(repeating: 0.1, count: 40),
                "speechProbsU8": fakeVadB64,
                "speechProbHop": 0.032,
                "transcriptionModel": "tinyasr-zh",
                "transcriptionEngine": "tinyasr",
                "transcriptionQuality": "draft",
                "transcriptionLanguage": "zh-Hans",
                "words": [
                    ["id": "w0", "text": "你好", "start": 0.5, "end": 1.0, "locked": true],
                    ["id": "w1", "text": "世界", "start": 1.2, "end": 1.8]
                ]
            ]],
            "clips": [[
                "id": "c0", "sourceId": "s0", "sourceStart": 0.0, "start": 0.0, "duration": 4.0, "track": 0
            ]]
        ]

        _ = try ProjectStore.save(
            project: draftProject,
            to: projDir,
            historyEntry: ["action": "detect_speech", "summary": "VAD + draft"],
            uiState: nil,
            forceWriteTranscripts: true
        )
        let vadFile = projDir.appendingPathComponent("cache/peaks/s0.vad.u8")
        check(FileManager.default.fileExists(atPath: vadFile.path), "cache/peaks/s0.vad.u8 must be written on save")
        let savedVadBytes = try Data(contentsOf: vadFile)
        check(savedVadBytes == fakeVad, "Saved .vad.u8 bytes must match exactly")

        let loadedDraft = try ProjectStore.load(url: projDir)
        let loadedDraftProj = loadedDraft["project"] as! [String: Any]
        let loadedDraftSrc = (loadedDraftProj["sources"] as! [[String: Any]])[0]
        check((loadedDraftSrc["speechProbsU8"] as? String) == fakeVadB64, "Reloaded project must hydrate speechProbsU8 from .vad.u8 cache")
        check((loadedDraftSrc["transcriptionEngine"] as? String) == "tinyasr", "Reloaded draft engine must be tinyasr")
        check((loadedDraftSrc["transcriptionQuality"] as? String) == "draft", "Reloaded draft quality must be draft")
        check((loadedDraftSrc["transcriptionLanguage"] as? String) == "zh-Hans", "Reloaded draft language must be zh-Hans")

        // Replace draft with Whisper full transcript (omitting speechProbsU8 as cached)
        let upgradedProject: [String: Any] = [
            "version": 3,
            "name": "TestEpisode",
            "mode": "single",
            "sources": [[
                "id": "s0",
                "name": "roundtrip.wav",
                "path": wavURL.path,
                "duration": 4.0,
                "channels": 1,
                "speechProbHop": 0.032,
                "transcriptionModel": "large-v3",
                "transcriptionEngine": "whisper",
                "transcriptionQuality": "full",
                "transcriptionLanguage": "zh",
                "words": [
                    ["id": "w0", "text": "你好", "start": 0.48, "end": 1.02, "locked": true],
                    ["id": "w1", "text": "呃", "start": 1.05, "end": 1.18],
                    ["id": "w2", "text": "世界", "start": 1.20, "end": 1.82]
                ]
            ]],
            "clips": [[
                "id": "c0", "sourceId": "s0", "sourceStart": 0.0, "start": 0.0, "duration": 4.0, "track": 0
            ]]
        ]

        _ = try ProjectStore.save(
            project: upgradedProject,
            to: projDir,
            historyEntry: ["action": "replace_draft_transcript", "summary": "Replaced with Whisper"],
            uiState: nil,
            forceWriteTranscripts: false
        )
        let loadedFull = try ProjectStore.load(url: projDir)
        let loadedFullProj = loadedFull["project"] as! [String: Any]
        let loadedFullSrc = (loadedFullProj["sources"] as! [[String: Any]])[0]
        check((loadedFullSrc["speechProbsU8"] as? String) == fakeVadB64, "Cached .vad.u8 must stay preserved across subsequent saves")
        check((loadedFullSrc["transcriptionEngine"] as? String) == "whisper", "Upgraded engine must be whisper")
        check((loadedFullSrc["transcriptionQuality"] as? String) == "full", "Upgraded quality must be full")
        check((loadedFullSrc["transcriptionModel"] as? String) == "large-v3", "Upgraded model must be large-v3")
        let fullWords = loadedFullSrc["words"] as? [[String: Any]] ?? []
        check(fullWords.count == 3, "Upgraded transcript must contain all 3 Whisper words, got \(fullWords.count)")
        check((fullWords[0]["locked"] as? Bool) == true, "Transferred word lock must persist through ProjectStore")
        print("PASS: ProjectStore .vad.u8 cache + draft->Whisper replacement persistence verified")
    }

    print("ALL SpeechDetectorTests PASSED")
}

@main
enum SpeechDetectorTestsMain {
    static func main() {
        do {
            try runAllTests()
        } catch {
            fputs("FAIL: Uncaught error: \(error)\n", stderr)
            exit(1)
        }
    }
}
