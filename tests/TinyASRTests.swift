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

private func runAllTests() throws {
    let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("tinyasr-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tmpDir) }

    // 1. Model store catalog, backup exclusion, partial download status, and verification failure handling
    do {
        let storeDir = tmpDir.appendingPathComponent("models_store", isDirectory: true)
        let store = TinyASRModelStore(directory: storeDir)
        try store.ensureDirectory()
        let vals = try storeDir.resourceValues(forKeys: [.isExcludedFromBackupKey])
        check(vals.isExcludedFromBackup == true, "TinyASR model directory must be excluded from iCloud/iTunes backup")

        let transcriber = TinyASRTranscriber(store: store)
        var initial: [String: Any] = [:]
        transcriber.handle(action: "modelStatus", payload: [:]) { res, err in
            check(err == nil, "modelStatus returned error: \(String(describing: err))")
            initial = res ?? [:]
        }
        check((initial["supported"] as? Bool) == true, "TinyASR status must report supported=true")
        check((initial["engine"] as? String) == "tinyasr", "TinyASR status must report engine=tinyasr")
        check((initial["quality"] as? String) == "draft", "TinyASR status must report quality=draft")
        check((initial["installed"] as? Bool) == false, "Fresh store must report installed=false")
        check((initial["model"] as? String) == "tinyasr-bilingual", "Default iPad model must be tinyasr-bilingual")
        let models = initial["models"] as? [[String: Any]] ?? []
        check(models.count == 3, "Catalog must expose 3 models (bilingual, zh, en)")

        // Incomplete download rejected by verifyAndInstallArtifact
        let badPartial = tmpDir.appendingPathComponent("incomplete.gz.download")
        try Data("not-enough-bytes".utf8).write(to: badPartial)
        var threwIncomplete = false
        do {
            try store.verifyAndInstallArtifact(badPartial, artifact: TinyASRModel.lidArtifact) {}
        } catch {
            threwIncomplete = true
        }
        check(threwIncomplete, "Incomplete download must be rejected by verifyAndInstallArtifact")

        // Wrong SHA-256 of exact compressedBytes rejected by verifyAndInstallArtifact
        let fakeArt = TinyASRArtifact(
            filename: "fake.bin",
            downloadURL: URL(string: "https://example.com/fake.bin.gz")!,
            compressedBytes: 16,
            compressedSHA256: "0000000000000000000000000000000000000000000000000000000000000000"
        )
        let badHashFile = tmpDir.appendingPathComponent("bad_hash.gz.download")
        try Data(repeating: 0xAB, count: 16).write(to: badHashFile)
        var threwHash = false
        do {
            try store.verifyAndInstallArtifact(badHashFile, artifact: fakeArt) {}
        } catch {
            threwHash = true
        }
        check(threwHash, "Mismatched SHA-256 must be rejected by verifyAndInstallArtifact")
        print("PASS: TinyASRModelStore catalog, backup exclusion, and integrity checks")
    }

    // 2. Real-audio offline transcription using scratch models & the exact 30 s JACKY_L 3770..3800 s slice
    //    where upstream tinyasr file.rs drops 95 words after "Good Samaritan" at its 20 s cap!
    let scratchBase = "/Users/rc/.gemini/antigravity/brain/45bb4648-e5e7-47d6-810d-f9508d3845e8/scratch"
    let modelsSrcDir = ProcessInfo.processInfo.environment["TWOOFCOINS_TINYASR_TEST_MODELS"] ?? "\(scratchBase)/models_raw"
    let slicePath = ProcessInfo.processInfo.environment["TWOOFCOINS_REAL_SPEECH_F32"] ?? "\(scratchBase)/out/slice_L_3770_3800.f32"

    let zhSrc = URL(fileURLWithPath: modelsSrcDir).appendingPathComponent("zh.tzf")
    let enSrc = URL(fileURLWithPath: modelsSrcDir).appendingPathComponent("en-ru-uk.tzf")
    let lidSrc = URL(fileURLWithPath: modelsSrcDir).appendingPathComponent("tinylid.bin")

    if FileManager.default.isReadableFile(atPath: zhSrc.path)
        && FileManager.default.isReadableFile(atPath: enSrc.path)
        && FileManager.default.isReadableFile(atPath: lidSrc.path)
        && FileManager.default.isReadableFile(atPath: slicePath) {
        let isolatedModels = tmpDir.appendingPathComponent("isolated_tinyasr_models", isDirectory: true)
        let store = TinyASRModelStore(directory: isolatedModels)
        try store.installPrebuiltArtifact(at: zhSrc, artifact: TinyASRModel.zhArtifact)
        try store.installPrebuiltArtifact(at: enSrc, artifact: TinyASRModel.enArtifact)
        try store.installPrebuiltArtifact(at: lidSrc, artifact: TinyASRModel.lidArtifact)
        let bilingualModel = store.model("tinyasr-bilingual")!
        check(store.installed(bilingualModel), "Seeded store must report tinyasr-bilingual installed")

        // Write 30 s JACKY_L 3770..3800 s slice to WAV
        let f32Data = try Data(contentsOf: URL(fileURLWithPath: slicePath))
        let nSamples = f32Data.count / MemoryLayout<Float>.size
        let pcm: [Float] = f32Data.withUnsafeBytes { raw in
            Array(raw.bindMemory(to: Float.self).prefix(nSamples))
        }
        let sliceWav = tmpDir.appendingPathComponent("jacky_L_3770_3800.wav")
        try writeMonoWAV(samples: pcm, to: sliceWav)

        let transcriber = TinyASRTranscriber(store: store)
        var progressEvents = 0
        transcriber.eventHandler = { name, _ in
            if name == "transcriptionProgress" { progressEvents += 1 }
        }

        // A) Full 30 s auto-bilingual transcription (tests tinylid + VAD-valley <=12s chunking + GCD parallel-for)
        let t0 = Date()
        var done1 = false
        var outResult: [String: Any]?
        var outError: Error?
        transcriber.handle(action: "transcribe", payload: [
            "model": "tinyasr-bilingual",
            "source": [
                "id": "jacky-L-slice",
                "name": "JACKY_L_3770_3800.wav",
                "path": sliceWav.path,
                "duration": Double(nSamples) / 16_000.0
            ]
        ]) { result, error in
            outResult = result
            outError = error
            done1 = true
        }
        while !done1 {
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
        }
        let elapsed = Date().timeIntervalSince(t0)

        check(outError == nil, "TinyASRTranscriber failed: \(String(describing: outError))")
        guard let res = outResult else {
            check(false, "Missing transcription result")
            return
        }
        check(progressEvents >= 3, "Expected transcription progress events, got \(progressEvents)")
        check((res["engine"] as? String) == "tinyasr", "Expected engine=tinyasr, got \(String(describing: res["engine"]))")
        check((res["quality"] as? String) == "draft", "Expected quality=draft, got \(String(describing: res["quality"]))")
        check((res["language"] as? String) == "zh-Hans", "tinylid must auto-detect Mandarin (zh-Hans) on JACKY_L, got \(String(describing: res["language"]))")
        check((res["model"] as? String) == "tinyasr-zh", "Resolved bilingual model must be tinyasr-zh")

        let words = res["words"] as? [[String: Any]] ?? []
        check(words.count >= 40, "Expected rich Mandarin transcript across 30 s continuous speech, got \(words.count) words")
        let lastWordEnd = words.compactMap { $0["end"] as? Double }.max() ?? 0
        let wordsAfter20s = words.filter { ($0["start"] as? Double ?? 0) >= 19.5 }
        check(wordsAfter20s.count >= 10, "VAD-valley <=12 s chunking MUST recover speech past t=20s (upstream file.rs dropped everything here!), got \(wordsAfter20s.count) words after 19.5s")
        check(lastWordEnd > 24.0 && lastWordEnd <= 30.2, "Last word should extend near end of 30 s speech (got \(lastWordEnd)s)")
        // Verify monotonic timestamps
        var prevStart = -1.0
        for w in words {
            let s = w["start"] as? Double ?? -1
            let e = w["end"] as? Double ?? -1
            check(s >= prevStart - 0.001 && e > s, "Word timestamps must be monotonic and valid (got \(s)..\(e) after \(prevStart))")
            prevStart = s
        }
        check(elapsed < 15.0, "GCD parallel transcription of 30 s audio must not stall (took \(String(format: "%.2f", elapsed)) s)")
        let preview = words.prefix(12).compactMap { $0["text"] as? String }.joined()
        let tailPreview = wordsAfter20s.prefix(12).compactMap { $0["text"] as? String }.joined()
        print("PASS: Real-audio TinyASR (bilingual->zh-Hans) decoded \(words.count) words (\(wordsAfter20s.count) after 19.5s) in \(String(format: "%.2f", elapsed))s (\(String(format: "%.1f", 30.0 / max(0.01, elapsed)))x RT) | head=\"\(preview)\" | >20s=\"\(tailPreview)\"")

        // B) activeRanges filtering: only transcribe [0..10s]
        var done2 = false
        var out2: [String: Any]?
        var err2: Error?
        transcriber.handle(action: "transcribe", payload: [
            "model": "tinyasr-zh",
            "source": [
                "id": "jacky-L-slice",
                "name": "JACKY_L_3770_3800.wav",
                "path": sliceWav.path,
                "duration": Double(nSamples) / 16_000.0
            ],
            "activeRanges": [["start": 0.0, "end": 10.0]]
        ]) { result, error in
            out2 = result
            err2 = error
            done2 = true
        }
        while !done2 {
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
        }
        check(err2 == nil, "activeRanges transcription failed: \(String(describing: err2))")
        let words2 = out2?["words"] as? [[String: Any]] ?? []
        check(words2.count >= 10, "activeRanges [0..10s] must return words")
        let maxEnd2 = words2.compactMap { $0["end"] as? Double }.max() ?? 0
        check(maxEnd2 <= 10.5, "activeRanges [0..10s] must not emit words beyond 10s (got \(maxEnd2)s)")
        print("PASS: TinyASR activeRanges [0..10s] returned \(words2.count) words bounded to \(String(format: "%.2f", maxEnd2))s")
    } else {
        print("SKIP: Offline real-audio TinyASR check (models or slice not present at \(modelsSrcDir))")
    }

    print("ALL TinyASRTests PASSED")
}

@main
enum TinyASRTestsMain {
    static func main() {
        do {
            try runAllTests()
        } catch {
            fputs("FAIL: Uncaught error: \(error)\n", stderr)
            exit(1)
        }
    }
}
