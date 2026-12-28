import Foundation
import AVFoundation

protocol NativeTranscribing: AnyObject {
    var eventHandler: ((String, [String: Any]) -> Void)? { get set }
    func handle(action: String, payload: [String: Any], completion: @escaping ([String: Any]?, Error?) -> Void) -> Bool
}

@main struct TranscriberParserTests {
    static func token(_ text: String, _ start: Double, _ end: Double) -> [String: Any] {
        ["text": text, "offsets": ["from": start, "to": end]]
    }
    static func parse(_ tokens: [[String: Any]], duration: Double = 10) throws -> [String: Any] {
        let json: [String: Any] = ["transcription": [["tokens": tokens]], "result": ["language": "zh"]]
        return try WhisperTranscript.parse(data: JSONSerialization.data(withJSONObject: json), duration: duration, sourceID: "test")
    }
    static func main() throws {
        try TranscriptionModelTests.run()
        if let index = CommandLine.arguments.firstIndex(of: "--http-smoke"), CommandLine.arguments.count > index + 1 { try TranscriptionModelTests.httpSmoke(CommandLine.arguments[index + 1]) }
        if CommandLine.arguments.contains("--download-smoke") { try TranscriptionModelTests.downloadSmoke() }
        let mixed = try parse([token("[_BEG_]", 0, 0), token("嗯", 100, 260), token("，", 260, 260),
                               token("today", 300, 560), token(" trans", 580, 730), token("cription", 730, 900),
                               token("很好", 1000, 1400), token("。", 1400, 1400), token(" Nice", 1600, 1800), token("!", 1800, 1800)])
        let words = mixed["words"] as! [[String: Any]]
        assert(words.map { $0["text"] as! String } == ["嗯，", "today", "transcription", "很好。", "Nice!"])
        assert(words[2]["start"] as! Double == 0.58)
        assert(words[2]["end"] as! Double == 0.9)
        assert((mixed["sentences"] as! [[String: Any]]).count == 2)
        let clipped = try parse([token(" one", 100, 500), token(" two", 400, 900), token(" three", 950, 1200)], duration: 1)
        let clippedWords = clipped["words"] as! [[String: Any]]
        assert(clippedWords[1]["start"] as! Double == 0.5)
        assert(clippedWords[2]["end"] as! Double == 1)
        let zero = try parse([token("um", 0, 0), token(" hello", 100, 200), token(" world", 200, 200)])
        assert((zero["words"] as! [[String: Any]])[0]["text"] as! String == "um hello world")
        do {
            _ = try parse([["text": "untimed"]]); fatalError("Untimed lexical tokens must fail.")
        } catch { }
        let silent = try parse([])
        assert((silent["words"] as! [[String: Any]]).isEmpty)
        let inverted = try parse([token(" we", 520, 270), token(" speak", 530, 700)])
        let repaired = inverted["words"] as! [[String: Any]]
        assert(repaired.count == 2 && repaired[0]["start"] as! Double == 0.27)
        // whisper.cpp can put the first two bytes of a Han character in one
        // JSON string and the final byte in the next.
        var split = Data(#"{"transcription":[{"tokens":[{"text":""#.utf8)
        split.append(contentsOf: "嗯".utf8.prefix(2))
        split.append(contentsOf: #"","offsets":{"from":0,"to":0}},{"text":""#.utf8)
        split.append(contentsOf: "嗯".utf8.suffix(1))
        split.append(contentsOf: #"","offsets":{"from":0,"to":250}}]}]}"#.utf8)
        let decoded = try WhisperTranscript.parse(data: split, duration: 1, sourceID: "bpe")
        assert((decoded["words"] as! [[String: Any]]).first?["text"] as? String == "嗯")
        // A 44.1 kHz stereo fixture catches channel/sample-rate/streaming errors.
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent("transcriber-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: temp) }
        let original = temp.appendingPathComponent("stereo.wav")
        let converted = temp.appendingPathComponent("converted.wav")
        let format = AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 2)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 44100)!
        buffer.frameLength = 44100
        for frame in 0..<44100 {
            let value = Float(sin(Double(frame) * 2 * Double.pi * 440 / 44100)) * 0.2
            buffer.floatChannelData![0][frame] = value
            buffer.floatChannelData![1][frame] = value
        }
        do {
            var settings = format.settings
            settings[AVLinearPCMIsNonInterleaved] = false
            let file = try AVAudioFile(forWriting: original, settings: settings)
            try file.write(from: buffer)
        }
        var progress: [Int] = []
        let seconds = try TranscriptionAudio.prepare(original, to: converted, checkCancellation: {}) { progress.append($0) }
        let audio = try AVAudioFile(forReading: converted)
        assert(abs(seconds - 1) < 0.001)
        assert(audio.fileFormat.sampleRate == 16000 && audio.fileFormat.channelCount == 1)
        assert(abs(Int(audio.length) - 16000) < 100)
        assert(progress.last == 100)
        var cancelled = false
        do {
            _ = try TranscriptionAudio.prepare(original, to: temp.appendingPathComponent("cancelled.wav"), checkCancellation: {
                throw NSError(domain: "test", code: NSUserCancelledError)
            }, progress: { _ in })
        } catch { cancelled = true }
        assert(cancelled)
        try testAlignment(in: temp)
        // Optional real CLI output can be fed to this harness after inference.
        if CommandLine.arguments.count == 3 && !CommandLine.arguments.contains("--http-smoke") {
            let file = URL(fileURLWithPath: CommandLine.arguments[1])
            let real = try WhisperTranscript.parse(data: Data(contentsOf: file), duration: Double(CommandLine.arguments[2])!, sourceID: "smoke")
            let realWords = real["words"] as! [[String: Any]]
            assert(!realWords.isEmpty)
            for pair in zip(realWords, realWords.dropFirst()) {
                assert((pair.0["end"] as! Double) <= (pair.1["start"] as! Double))
            }
            print("Real transcript:", realWords.map { $0["text"] as! String }.joined(separator: " "))
            print("Real word intervals:", realWords.count)
        }
        print("Transcriber parser tests passed.")
    }

    static func testAlignment(in directory: URL) throws {
        let wav = directory.appendingPathComponent("alignment.wav")
        let format = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 48_000)!
        buffer.frameLength = buffer.frameCapacity
        for i in 0..<Int(buffer.frameLength) {
            let t = Double(i) / 16000
            let active = (0.35..<0.56).contains(t) || (0.6..<0.84).contains(t) || (1.1..<1.5).contains(t)
            buffer.floatChannelData![0][i] = active ? 0.2 * Float(sin(2 * .pi * 300 * t)) : 0
        }
        do {
            var settings = format.settings
            settings[AVLinearPCMIsNonInterleaved] = false
            let file = try AVAudioFile(forWriting: wav, settings: settings)
            try file.write(from: buffer)
        }
        let aligner = try WordAligner(wav: wav) {}
        let tokens: [[String: Any]] = [
            ["text": "就是", "t_dtw": 65, "offsets": ["from": 1200, "to": 950]],
            ["text": "，", "t_dtw": 101], ["text": " pod", "t_dtw": 125],
            ["text": "cast", "t_dtw": 143], ["text": ".", "t_dtw": 190],
            ["text": " noise", "t_dtw": 265]
        ]
        let json = try JSONSerialization.data(withJSONObject: ["transcription": [["tokens": tokens]]])
        let tx = try WhisperTranscript.parse(data: json, duration: 3, sourceID: "fixture", aligner: aligner)
        let words = tx["words"] as! [[String: Any]]
        assert(words.map { $0["text"] as! String } == ["就", "是，", "podcast."])
        for (i, span) in [(0.35, 0.56), (0.6, 0.84), (1.1, 1.5)].enumerated() {
            assert(abs((words[i]["start"] as! Double) - span.0) <= 0.015)
            assert(abs((words[i]["end"] as! Double) - span.1) <= 0.015)
        }
        let sentence = (tx["sentences"] as! [[String: Any]])[0]
        assert(sentence["wordIds"] as! [String] == words.map { $0["id"] as! String })
        let spoken = ["一", "二", "三"].enumerated().map { index, text in
            WhisperTranscript.Word(text: text, start: 0, end: 0, lastAnchor: [0.5, 0.76, 1.4][index])
        }
        let echo = spoken.map { WhisperTranscript.Word(text: $0.text, start: 0, end: 0, lastAnchor: 1.5) }
        let deduped = try aligner.align(spoken + echo, duration: 3) {}
        assert(deduped.map(\.text) == ["一", "二", "三"])
        let repeated = try aligner.align(spoken + [spoken[2]], duration: 3) {}
        assert(repeated.map(\.text) == ["一", "二", "三", "三"])
        do {
            _ = try aligner.align([.init(text: "word", start: 0.4, end: 0.6)], duration: 3) {
                throw CancellationError()
            }
            fatalError("Alignment must honor cancellation")
        } catch is CancellationError {}

        // Verify TranscriptionAudio.prepare extracts only the requested channel for split-stereo sources
        let splitStereoURL = directory.appendingPathComponent("split-lr.wav")
        let stereoFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 44100, channels: 2, interleaved: false)!
        let stereoFrames = AVAudioFrameCount(44100 * 2)
        let stereoBuf = AVAudioPCMBuffer(pcmFormat: stereoFormat, frameCapacity: stereoFrames)!
        stereoBuf.frameLength = stereoFrames
        for i in 0..<Int(stereoFrames) {
            let t = Double(i) / 44100.0
            stereoBuf.floatChannelData![0][i] = t < 1.0 ? 0.3 * Float(sin(2 * .pi * 350 * t)) : 0
            stereoBuf.floatChannelData![1][i] = t >= 1.0 ? 0.3 * Float(sin(2 * .pi * 700 * t)) : 0
        }
        var stereoSettings = stereoFormat.settings
        stereoSettings[AVLinearPCMIsNonInterleaved] = false
        do { let f = try AVAudioFile(forWriting: splitStereoURL, settings: stereoSettings); try f.write(from: stereoBuf) }

        let prepL = directory.appendingPathComponent("prep-l.wav")
        let prepR = directory.appendingPathComponent("prep-r.wav")
        _ = try TranscriptionAudio.prepare(splitStereoURL, to: prepL, channelIndex: 0, checkCancellation: {}) { _ in }
        _ = try TranscriptionAudio.prepare(splitStereoURL, to: prepR, channelIndex: 1, checkCancellation: {}) { _ in }
        func wavRms(_ url: URL, from: Double, to: Double) throws -> Double {
            let f = try AVAudioFile(forReading: url)
            assert(f.processingFormat.sampleRate == 16000 && f.processingFormat.channelCount == 1)
            let b = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(f.length))!
            try f.read(into: b)
            let data = b.floatChannelData![0]
            let a = Int(from * 16000), z = min(Int(b.frameLength), Int(to * 16000))
            var sum = 0.0
            for i in a..<z { sum += Double(data[i] * data[i]) }
            return sqrt(sum / Double(max(1, z - a)))
        }
        let l0 = try wavRms(prepL, from: 0.2, to: 0.8)
        let l1 = try wavRms(prepL, from: 1.2, to: 1.8)
        let r0 = try wavRms(prepR, from: 0.2, to: 0.8)
        let r1 = try wavRms(prepR, from: 1.2, to: 1.8)
        assert(l0 > 0.15 && l1 < 0.005, "TranscriptionAudio Left channel leaked Right (l0=\(l0), l1=\(l1))")
        assert(r0 < 0.005 && r1 > 0.15, "TranscriptionAudio Right channel leaked Left (r0=\(r0), r1=\(r1))")

        // Verify TranscriptionAudio.preparePacked packs only active source intervals with silence separators
        // and WhisperTranscript.remapPackedResult maps packed timestamps accurately back to source time.
        let packedSrcURL = directory.appendingPathComponent("packed-src.wav")
        let packedFrames = AVAudioFrameCount(44100 * 10)
        let packedBuf = AVAudioPCMBuffer(pcmFormat: stereoFormat, frameCapacity: packedFrames)!
        packedBuf.frameLength = packedFrames
        for i in 0..<Int(packedFrames) {
            let t = Double(i) / 44100.0
            let leftActive = (t >= 1.0 && t < 2.5) || (t >= 6.0 && t < 8.0)
            packedBuf.floatChannelData![0][i] = leftActive ? 0.3 * Float(sin(2 * .pi * 440 * t)) : 0.05 * Float(sin(2 * .pi * 900 * t))
            packedBuf.floatChannelData![1][i] = leftActive ? 0.02 * Float(sin(2 * .pi * 440 * t)) : 0.35 * Float(sin(2 * .pi * 880 * t))
        }
        do { let f = try AVAudioFile(forWriting: packedSrcURL, settings: stereoSettings); try f.write(from: packedBuf) }

        let packedOutURL = directory.appendingPathComponent("packed-l.wav")
        var packedProgress: [Int] = []
        let prepared = try TranscriptionAudio.preparePacked(
            packedSrcURL,
            to: packedOutURL,
            channelIndex: 0,
            activeRanges: [ActiveSourceRange(start: 1.0, end: 2.5), ActiveSourceRange(start: 6.0, end: 8.0)],
            checkCancellation: {}
        ) { packedProgress.append($0) }
        assert(prepared.segments.count == 2, "Expected 2 packed segments, got \(prepared.segments.count)")
        // 0.2 lead + 1.5 seg0 + 0.5 sep + 2.0 seg1 + 0.2 trail = 4.4 s
        assert(abs(prepared.packedDuration - 4.4) < 0.03, "Unexpected packed duration \(prepared.packedDuration)")
        assert(packedProgress.last == 100)
        let seg0 = prepared.segments[0]
        let seg1 = prepared.segments[1]
        assert(abs(seg0.packedStart - 0.2) < 0.02 && abs(seg0.packedEnd - 1.7) < 0.02)
        assert(abs(seg1.packedStart - 2.2) < 0.02 && abs(seg1.packedEnd - 4.2) < 0.02)
        // Lead, separator, and trail silence pads must be quiet; active segments must carry full Left tone
        let pLead = try wavRms(packedOutURL, from: 0.0, to: 0.18)
        let pSeg0 = try wavRms(packedOutURL, from: 0.4, to: 1.5)
        let pSep = try wavRms(packedOutURL, from: 1.75, to: 2.15)
        let pSeg1 = try wavRms(packedOutURL, from: 2.4, to: 4.0)
        let pTrail = try wavRms(packedOutURL, from: 4.22, to: 4.38)
        assert(pLead < 0.001, "Expected quiet lead pad, got \(pLead)")
        assert(pSeg0 > 0.15, "Expected active seg0, got \(pSeg0)")
        assert(pSep < 0.001, "Expected quiet separator, got \(pSep)")
        assert(pSeg1 > 0.15, "Expected active seg1, got \(pSeg1)")
        assert(pTrail < 0.001, "Expected quiet trail pad, got \(pTrail)")

        // Remap packed words back to original source seconds (and drop hallucination in middle of separator silence)
        let rawPackedResult: [String: Any] = [
            "words": [
                ["id": "s-w0", "text": "你好", "start": seg0.packedStart + 0.3, "end": seg0.packedStart + 0.7],
                ["id": "s-w1", "text": "ghost", "start": seg0.packedEnd + 0.2, "end": seg0.packedEnd + 0.3],
                ["id": "s-w2", "text": "世界", "start": seg1.packedStart + 0.5, "end": seg1.packedStart + 1.1]
            ],
            "sentences": [],
            "language": "zh",
            "timing": "whisper-dtw-acoustic"
        ]
        let remapped = WhisperTranscript.remapPackedResult(rawPackedResult, segments: prepared.segments, sourceID: "srcL")
        let remappedWords = remapped["words"] as! [[String: Any]]
        assert(remappedWords.map { $0["text"] as! String } == ["你好", "世界"])
        assert(abs((remappedWords[0]["start"] as! Double) - 1.3) < 0.02)
        assert(abs((remappedWords[0]["end"] as! Double) - 1.7) < 0.02)
        assert(abs((remappedWords[1]["start"] as! Double) - 6.5) < 0.02)
        assert(abs((remappedWords[1]["end"] as! Double) - 7.1) < 0.02)
        assert((remapped["sentences"] as! [[String: Any]]).count == 2)

        // Full coverage (>= 95%) stays on direct 1:1 path with empty segments
        let fullPrep = try TranscriptionAudio.preparePacked(
            packedSrcURL,
            to: directory.appendingPathComponent("full-l.wav"),
            channelIndex: 0,
            activeRanges: [ActiveSourceRange(start: 0.0, end: 9.8)],
            checkCancellation: {},
            progress: { _ in }
        )
        assert(fullPrep.segments.isEmpty && abs(fullPrep.packedDuration - 10.0) < 0.02)
    }
}
