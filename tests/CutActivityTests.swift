import Foundation
import AVFoundation

@main struct CutActivityTests {
    static func main() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("cut-activity-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let rate = 48000.0
        let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 2, interleaved: false)!
        for mode in ["right-only", "opposite-phase"] {
            let url = root.appendingPathComponent("\(mode).wav")
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 192000)!
            buffer.frameLength = buffer.frameCapacity
            for i in 0..<Int(buffer.frameLength) {
                let t = Double(i) / rate, value: Float = t >= 1 && t < 1.4 ? Float(0.2 * sin(2 * .pi * 300 * t)) : 0
                buffer.floatChannelData![0][i] = mode == "right-only" ? 0 : -value
                buffer.floatChannelData![1][i] = value
            }
            var settings = format.settings; settings[AVLinearPCMIsNonInterleaved] = false
            do { let file = try AVAudioFile(forWriting: url, settings: settings); try file.write(from: buffer) }
            let result = try CutActivity.analyze(payload: ["path": url.path, "ranges": [["start": 0.5, "end": 0.9], ["start": 1.0, "end": 1.4]]])
            let windows = result["windows"] as! [[String: Any]], samples = windows[0]["rms"] as! [Double]
            assert(samples[99] == 0 && samples[100] > 0.13 && samples[139] > 0.13 && samples[140] == 0)
            assert(windows.count == 2 && windows[0]["step"] as! Double == 0.01)
            if mode == "right-only" {
                try testSplice(url)
                // Channel-isolated cut activity: Left channel (0) is digital silence, Right channel (1) has the tone
                let ch0 = try CutActivity.analyze(payload: ["path": url.path, "channelIndex": 0, "ranges": [["start": 1.0, "end": 1.4]]])
                let ch0Rms = ((ch0["windows"] as! [[String: Any]])[0]["rms"] as! [Double])
                assert((ch0Rms.max() ?? 1) == 0, "Left channel should be silent on right-only stereo file")
                let ch1 = try CutActivity.analyze(payload: ["path": url.path, "channelIndex": 1, "ranges": [["start": 1.0, "end": 1.4]]])
                let ch1Rms = ((ch1["windows"] as! [[String: Any]])[0]["rms"] as! [Double])
                assert(ch1Rms[100] > 0.13 && ch1Rms[139] > 0.13, "Right channel should retain tone activity")
            }
            for bad in [["start": -1.0, "end": 1.0], ["start": 1.0, "end": 1.0], ["start": 0.0, "end": 5.0], ["start": Double.nan, "end": 1.0]] {
                do { _ = try CutActivity.analyze(payload: ["path": url.path, "ranges": [bad]]); fatalError("Invalid source timing accepted") }
                catch { }
            }
        }
        if CommandLine.arguments.count == 3 {
            let result = try CutActivity.analyze(payload: ["path": CommandLine.arguments[1], "ranges": [
                ["start": 17.28, "end": 17.89], ["start": 26.43, "end": 27.03],
                ["start": 18.65, "end": 20.39], ["start": 27.23, "end": 27.95]
            ]])
            try JSONSerialization.data(withJSONObject: result).write(to: URL(fileURLWithPath: CommandLine.arguments[2]))
        }
        print("PASS: native source activity, source clock, digital silence, right-only and opposite-phase stereo, invalid timing.")
    }

    static func testSplice(_ url: URL) throws {
        let source = ["id": "s", "path": url.path]
        let left: [String: Any] = ["sourceId": "s", "start": 0, "sourceStart": 1, "duration": 0.1]
        func render(_ start: Double, _ offset: Double, track: Int = 0, fade: Double = 0) throws -> StudioRender {
            let right: [String: Any] = ["sourceId": "s", "start": start, "sourceStart": offset,
                                        "duration": 0.1, "track": track, "fadeIn": fade]
            return try AudioEngine.render(payload: ["sources": [source], "clips": [left, right]])
        }
        let splice = try render(0.1, 1.2)
        assert(splice.envelopes[0].clip.fadeOut == 0.005 && splice.envelopes[1].clip.fadeIn == 0.005)
        assert(splice.envelopes[0].clip.fadeIn == 0 && splice.envelopes[1].clip.fadeOut == 0)
        assert(abs(CMTimeGetSeconds(splice.composition.duration) - 0.2) < 1e-6)
        for unchanged in try [render(0.1, 1.1), render(0.15, 1.2), render(0.1, 1.2, track: 1)] {
            assert(unchanged.envelopes.allSatisfy { $0.clip.fadeIn == 0 && $0.clip.fadeOut == 0 })
        }
        let explicit = try render(0.1, 1.2, fade: 0.03)
        assert(explicit.envelopes[0].clip.fadeOut == 0 && explicit.envelopes[1].clip.fadeIn == 0.03)
    }
}
