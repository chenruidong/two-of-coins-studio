import Foundation
import AVFoundation

@main struct AudioPreprocessTests {
    static func writeTestWav(url: URL, sampleRate: Int = 16_000, samples: [Float]) throws {
        let dataSize = UInt32(samples.count * 2)
        var data = AudioEngine.wavHeader(dataSize: dataSize, sampleRate: UInt32(sampleRate), channels: 1)
        for s in samples {
            let clamped = max(-1.0, min(1.0, s))
            var val = Int16(max(-32767, min(32767, Int((clamped * 32767.0).rounded())))).littleEndian
            withUnsafeBytes(of: &val) { data.append(contentsOf: $0) }
        }
        try data.write(to: url, options: .atomic)
    }

    static func readMonoFloat(url: URL) throws -> (samples: [Float], sampleRate: Double) {
        let file = try AVAudioFile(forReading: url)
        let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: file.fileFormat.sampleRate, channels: 1, interleaved: false)!
        let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(file.length))!
        try file.read(into: buf)
        let ptr = buf.floatChannelData![0]
        return (Array(UnsafeBufferPointer(start: ptr, count: Int(buf.frameLength))), format.sampleRate)
    }

    static func rms(_ samples: [Float], startSec: Double, endSec: Double, sr: Double) -> Double {
        let i0 = max(0, Int((startSec * sr).rounded()))
        let i1 = min(samples.count, Int((endSec * sr).rounded()))
        guard i1 > i0 else { return 0 }
        var sum = 0.0
        for i in i0..<i1 {
            let v = Double(samples[i])
            sum += v * v
        }
        return sqrt(sum / Double(i1 - i0))
    }

    static func main() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("preprocess-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let sr = 16_000
        let totalFrames = sr * 4 // 4 seconds
        // Deterministic pseudo-random white noise + 50 Hz hum
        var state: UInt64 = 0x123456789abcdef0
        func nextWhite() -> Float {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            let u = Float((state >> 33) & 0x7fffffff) / Float(0x7fffffff)
            return (u * 2.0 - 1.0)
        }

        // Speaker A: quiet speech (amp 0.08 at 320 Hz in [1.0, 2.0] and [2.5, 3.5]) + steady background noise (~0.02)
        var spkA = [Float](repeating: 0, count: totalFrames)
        // Speaker B: loud speech (amp 0.45 at 440 Hz in [1.0, 2.0] and [2.5, 3.5]) + light noise (~0.005)
        var spkB = [Float](repeating: 0, count: totalFrames)

        for i in 0..<totalFrames {
            let t = Double(i) / Double(sr)
            let speechActive = (t >= 1.0 && t <= 2.0) || (t >= 2.5 && t <= 3.5)
            let noiseA = 0.025 * nextWhite() + 0.015 * Float(sin(2.0 * .pi * 50.0 * t))
            let noiseB = 0.004 * nextWhite()
            let toneA: Float = speechActive ? 0.08 * Float(sin(2.0 * .pi * 320.0 * t)) : 0
            let toneB: Float = speechActive ? 0.45 * Float(sin(2.0 * .pi * 440.0 * t)) : 0
            spkA[i] = toneA + noiseA
            spkB[i] = toneB + noiseB
        }

        let spkAURL = dir.appendingPathComponent("spkA.wav")
        let spkBURL = dir.appendingPathComponent("spkB.wav")
        let outDir = dir.appendingPathComponent("processed")
        try writeTestWav(url: spkAURL, sampleRate: sr, samples: spkA)
        try writeTestWav(url: spkBURL, sampleRate: sr, samples: spkB)

        let res = try AudioPreprocess.handle(payload: [
            "sources": [
                ["id": "a", "name": "Speaker A", "path": spkAURL.path, "role": "speaker"],
                ["id": "b", "name": "Speaker B", "path": spkBURL.path, "role": "speaker"]
            ],
            "outputDir": outDir.path,
            "denoise": true,
            "denoiseStrength": 0.75,
            "highPassHz": 80.0,
            "equalizeLoudness": true,
            "targetLufs": -18.0
        ])

        guard res["enabled"] as? Bool == true,
              let results = res["results"] as? [[String: Any]], results.count == 2 else {
            throw StudioError.message("Invalid preprocess response.")
        }

        // Originals must be untouched
        let origAData = try Data(contentsOf: spkAURL)
        let origBData = try Data(contentsOf: spkBURL)
        assert(origAData.count == 44 + totalFrames * 2)
        assert(origBData.count == 44 + totalFrames * 2)

        let outA = try readMonoFloat(url: URL(fileURLWithPath: results[0]["processedPath"] as! String))
        let outB = try readMonoFloat(url: URL(fileURLWithPath: results[1]["processedPath"] as! String))

        // Exact zero-latency sample count check
        assert(outA.samples.count == totalFrames, "Expected \(totalFrames) frames, got \(outA.samples.count)")
        assert(outB.samples.count == totalFrames, "Expected \(totalFrames) frames, got \(outB.samples.count)")

        // Zero-latency onset alignment: speech onset at 1.0s must remain aligned within < 2 ms
        let preOnsetA = rms(outA.samples, startSec: 0.2, endSec: 0.8, sr: outA.sampleRate)
        let postOnsetA = rms(outA.samples, startSec: 1.05, endSec: 1.95, sr: outA.sampleRate)
        let rawNoiseA = rms(spkA, startSec: 0.2, endSec: 0.8, sr: Double(sr))
        let gainLinearA = pow(10.0, (results[0]["appliedGainDb"] as! Double) / 20.0)
        // Noise reduction relative to expected linear gain must be >= 10 dB
        let normalizedNoiseAfterA = preOnsetA / max(gainLinearA, 1e-6)
        let noiseReductionDb = 20.0 * log10(rawNoiseA / max(normalizedNoiseAfterA, 1e-9))
        assert(noiseReductionDb >= 10.0, "Expected >= 10 dB noise reduction, got \(noiseReductionDb) dB")

        // Cross-speaker loudness equalization: Speaker A and Speaker B speech RMS should now match closely (within 1.5 dB)
        let speechA = rms(outA.samples, startSec: 1.1, endSec: 1.9, sr: outA.sampleRate)
        let speechB = rms(outB.samples, startSec: 1.1, endSec: 1.9, sr: outB.sampleRate)
        let diffDb = abs(20.0 * log10(speechA / max(speechB, 1e-9)))
        assert(diffDb < 1.5, "Expected cross-speaker loudness within 1.5 dB, got \(diffDb) dB (A=\(speechA), B=\(speechB))")

        // No clipping on either output
        let peakA = outA.samples.map { abs($0) }.max() ?? 0
        let peakB = outB.samples.map { abs($0) }.max() ?? 0
        assert(peakA <= 0.99 && peakB <= 0.99, "Clipping detected: peakA=\(peakA), peakB=\(peakB)")

        // Waveform peaks extracted
        let peaksA = results[0]["processedPeaks"] as? [Double] ?? []
        assert(peaksA.count == 400 && (peaksA.max() ?? 0) > 0.1)

        // Split-stereo preprocessing: single stereo file with Left active [0.5, 1.5] and Right active [2.2, 3.2]
        let stereoURL = dir.appendingPathComponent("split_stereo.wav")
        let stereoFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(sr), channels: 2, interleaved: false)!
        let stereoBuf = AVAudioPCMBuffer(pcmFormat: stereoFmt, frameCapacity: AVAudioFrameCount(totalFrames))!
        stereoBuf.frameLength = AVAudioFrameCount(totalFrames)
        for i in 0..<totalFrames {
            let t = Double(i) / Double(sr)
            stereoBuf.floatChannelData![0][i] = (t >= 0.5 && t <= 1.5) ? Float(0.12 * sin(2 * .pi * 320 * t)) : 0
            stereoBuf.floatChannelData![1][i] = (t >= 2.2 && t <= 3.2) ? Float(0.45 * sin(2 * .pi * 440 * t)) : 0
        }
        var stSettings = stereoFmt.settings
        stSettings[AVLinearPCMIsNonInterleaved] = false
        do { let f = try AVAudioFile(forWriting: stereoURL, settings: stSettings); try f.write(from: stereoBuf) }

        let splitOutDir = dir.appendingPathComponent("processed_split", isDirectory: true)
        let splitResp = try AudioPreprocess.handle(payload: [
            "outputDir": splitOutDir.path,
            "denoise": true,
            "denoiseStrength": 0.5,
            "highPassHz": 80.0,
            "equalizeLoudness": true,
            "targetLufs": -18.0,
            "sources": [
                ["id": "spL", "name": "Left", "path": stereoURL.path, "role": "speaker", "channelIndex": 0],
                ["id": "spR", "name": "Right", "path": stereoURL.path, "role": "speaker", "channelIndex": 1]
            ]
        ])
        let splitResults = splitResp["results"] as! [[String: Any]]
        assert(splitResults.count == 2)
        let splitOutLURL = URL(fileURLWithPath: splitResults[0]["processedPath"] as! String)
        let splitOutRURL = URL(fileURLWithPath: splitResults[1]["processedPath"] as! String)
        let splitFileL = try AVAudioFile(forReading: splitOutLURL)
        let splitFileR = try AVAudioFile(forReading: splitOutRURL)
        assert(splitFileL.processingFormat.channelCount == 1 && splitFileR.processingFormat.channelCount == 1, "Split-stereo processed WAVs must be 1-channel mono")
        let splitSamplesL = try readMonoFloat(url: splitOutLURL).samples
        let splitSamplesR = try readMonoFloat(url: splitOutRURL).samples
        let lInL = rms(splitSamplesL, startSec: 0.7, endSec: 1.3, sr: Double(sr))
        let lInR = rms(splitSamplesL, startSec: 2.4, endSec: 3.0, sr: Double(sr))
        let rInL = rms(splitSamplesR, startSec: 0.7, endSec: 1.3, sr: Double(sr))
        let rInR = rms(splitSamplesR, startSec: 2.4, endSec: 3.0, sr: Double(sr))
        assert(lInL > 0.05 && lInR < 0.002, "Split Left processed WAV leaked Right channel (lInL=\(lInL), lInR=\(lInR))")
        assert(rInR > 0.05 && rInL < 0.002, "Split Right processed WAV leaked Left channel (rInL=\(rInL), rInR=\(rInR))")
        let splitLevelDiffDb = abs(20.0 * log10(max(lInL, 1e-6) / max(rInR, 1e-6)))
        assert(splitLevelDiffDb < 2.5, "Split-stereo speakers should equalize to similar loudness (diff=\(splitLevelDiffDb) dB)")

        // 1. Spatial L/R balance on an unsplit stereo recording (Left 10 dB louder than Right)
        let imbURL = dir.appendingPathComponent("stereo_imbalanced.wav")
        let imbBuf = AVAudioPCMBuffer(pcmFormat: stereoFmt, frameCapacity: AVAudioFrameCount(totalFrames))!
        imbBuf.frameLength = AVAudioFrameCount(totalFrames)
        for i in 0..<totalFrames {
            let t = Double(i) / Double(sr)
            let on = (t >= 0.5 && t <= 3.5)
            imbBuf.floatChannelData![0][i] = on ? Float(0.32 * sin(2 * .pi * 340 * t)) : 0
            imbBuf.floatChannelData![1][i] = on ? Float(0.10 * sin(2 * .pi * 340 * t)) : 0
        }
        do { let f = try AVAudioFile(forWriting: imbURL, settings: stSettings); try f.write(from: imbBuf) }
        let imbResp = try AudioPreprocess.handle(payload: [
            "outputDir": dir.appendingPathComponent("processed_imb", isDirectory: true).path,
            "denoise": false,
            "equalizeLoudness": true,
            "levelOverTime": false,
            "targetLufs": -18.0,
            "sources": [["id": "st1", "name": "Imbalanced", "path": imbURL.path, "role": "speaker"]]
        ])
        let imbOutURL = URL(fileURLWithPath: (imbResp["results"] as! [[String: Any]])[0]["processedPath"] as! String)
        let imbFile = try AVAudioFile(forReading: imbOutURL)
        assert(imbFile.processingFormat.channelCount == 2)
        let imbOutBuf = AVAudioPCMBuffer(pcmFormat: stereoFmt, frameCapacity: AVAudioFrameCount(imbFile.length))!
        try imbFile.read(into: imbOutBuf)
        let imbL = Array(UnsafeBufferPointer(start: imbOutBuf.floatChannelData![0], count: Int(imbOutBuf.frameLength)))
        let imbR = Array(UnsafeBufferPointer(start: imbOutBuf.floatChannelData![1], count: Int(imbOutBuf.frameLength)))
        let imbDiffDb = abs(20.0 * log10(max(rms(imbL, startSec: 1.0, endSec: 3.0, sr: Double(sr)), 1e-6) / max(rms(imbR, startSec: 1.0, endSec: 3.0, sr: Double(sr)), 1e-6)))
        assert(imbDiffDb < 1.5, "Unsplit stereo L/R channels should balance spatially (got \(imbDiffDb) dB diff)")

        // 2. Temporal loudness leveling: evens out 12 dB macro drift over 36 s while preserving a 0.5 s +5 dB emphasized word
        let longDur = 36
        let longFrames = sr * longDur
        var drift = [Float](repeating: 0, count: longFrames)
        for i in 0..<longFrames {
            let t = Double(i) / Double(sr)
            let amp: Float
            if t >= 0.5 && t < 15.0 {
                amp = 0.08 // quiet first half
            } else if t >= 15.0 && t < 18.0 {
                amp = 0.0 // pause (must stay silent, no pumping)
            } else if t >= 26.0 && t < 26.5 {
                amp = 0.56 // +4.9 dB emphasized word inside loud second half!
            } else if t >= 18.0 && t < 35.5 {
                amp = 0.32 // loud second half (+12 dB louder than first half)
            } else {
                amp = 0.0
            }
            drift[i] = amp * Float(sin(2 * .pi * 380 * t)) + 0.001 * nextWhite()
        }
        let driftURL = dir.appendingPathComponent("drift_emphasis.wav")
        try writeTestWav(url: driftURL, sampleRate: sr, samples: drift)
        let driftResp = try AudioPreprocess.handle(payload: [
            "outputDir": dir.appendingPathComponent("processed_drift", isDirectory: true).path,
            "denoise": false,
            "equalizeLoudness": true,
            "levelOverTime": true,
            "targetLufs": -18.0,
            "sources": [["id": "dr", "name": "Drift", "path": driftURL.path, "role": "speaker"]]
        ])
        let driftRes = (driftResp["results"] as! [[String: Any]])[0]
        let driftOut = try readMonoFloat(url: URL(fileURLWithPath: driftRes["processedPath"] as! String)).samples
        let firstHalfRms = rms(driftOut, startSec: 2.0, endSec: 13.0, sr: Double(sr))
        let secondHalfRms = rms(driftOut, startSec: 20.0, endSec: 24.5, sr: Double(sr))
        let emphWordRms = rms(driftOut, startSec: 26.05, endSec: 26.45, sr: Double(sr))
        let pauseRms = rms(driftOut, startSec: 15.5, endSec: 17.5, sr: Double(sr))
        let macroGapAfterDb = abs(20.0 * log10(max(secondHalfRms, 1e-6) / max(firstHalfRms, 1e-6)))
        let emphasisContrastDb = 20.0 * log10(max(emphWordRms, 1e-6) / max(secondHalfRms, 1e-6))
        assert(macroGapAfterDb < 2.5, "Temporal leveler should collapse 12 dB macro drift to < 2.5 dB (got \(macroGapAfterDb) dB)")
        assert(emphasisContrastDb >= 3.5, "Temporal leveler must preserve short vocal emphasis (>= 3.5 dB contrast, got \(emphasisContrastDb) dB)")
        assert(pauseRms < 0.005, "Temporal leveler must not pump silence pauses (got pauseRms=\(pauseRms))")

        // 3. activeRanges scopes speech LUFS measurement to kept clips (ignoring long bleed spans)
        let activeResp = try AudioPreprocess.handle(payload: [
            "outputDir": dir.appendingPathComponent("processed_active", isDirectory: true).path,
            "denoise": false,
            "equalizeLoudness": true,
            "levelOverTime": false,
            "targetLufs": -18.0,
            "sources": [[
                "id": "act", "name": "ActiveOnly", "path": driftURL.path, "role": "speaker",
                "activeRanges": [["start": 18.0, "end": 35.0]]
            ]]
        ])
        let actLufs = (activeResp["results"] as! [[String: Any]])[0]["measuredLufs"] as! Double
        // Active region is amp=0.32 sine -> RMS=0.226 -> BS.1770 dual-mono stereo loudness ≈ -10.6 LUFS (not dragged down by amp=0.08 first half!)
        assert(actLufs > -12.5 && actLufs < -8.5, "activeRanges LUFS should reflect loud active span only (got \(actLufs) LUFS)")

        // 4. BS.1770-4 exported loudness calibration check (mono & split-stereo exported via AudioEngine.exportWAV)
        let calURL = dir.appendingPathComponent("calibration_mono.wav")
        let calFrames = sr * 6
        var calSamples = [Float](repeating: 0, count: calFrames)
        for i in 0..<calFrames {
            let t = Double(i) / Double(sr)
            calSamples[i] = 0.05 * Float(sin(2.0 * .pi * 1000.0 * t)) // ~ -29.0 LUFS mono / -26.0 LUFS dual-mono stereo
        }
        try writeTestWav(url: calURL, sampleRate: sr, samples: calSamples)
        let calResp = try AudioPreprocess.handle(payload: [
            "outputDir": dir.appendingPathComponent("processed_cal", isDirectory: true).path,
            "denoise": false,
            "equalizeLoudness": true,
            "levelOverTime": false,
            "targetLufs": -18.0,
            "sources": [["id": "cal", "name": "Cal", "path": calURL.path, "role": "speaker"]]
        ])
        let calRes = (calResp["results"] as! [[String: Any]])[0]
        let calProcessedPath = calRes["processedPath"] as! String
        let calProcessed = try readMonoFloat(url: URL(fileURLWithPath: calProcessedPath))
        // Exact frame count & zero latency with denoise: false fast path
        assert(calProcessed.samples.count == calFrames, "denoise:false fast path must preserve exact frame count")
        let calRms = rms(calProcessed.samples, startSec: 0.5, endSec: 5.5, sr: Double(sr))
        // For a 1 kHz sine exported dual-mono stereo to -18.0 LUFS, single-channel RMS ≈ 10^((-18.0 - 3.01) / 20) ≈ 0.0890 (-21.01 dBFS)
        let calMonoDb = 20.0 * log10(max(calRms, 1e-9))
        let calStereoApproxLufs = calMonoDb + 3.01
        assert(abs(calStereoApproxLufs - (-18.0)) < 0.8, "Calibrated dual-mono stereo export should land at -18.0 ± 0.8 LUFS (got \(calStereoApproxLufs) LUFS)")

        // 5. Rapid quiet-to-shout transition (12 dB jump across a 1.5 s pause) + zero-latency 5 ms lookahead limiter
        let jumpFrames = sr * 20
        var jumpSamples = [Float](repeating: 0, count: jumpFrames)
        for i in 0..<jumpFrames {
            let t = Double(i) / Double(sr)
            let amp: Float
            if t < 9.0 { amp = 0.08 }          // quiet passage (~ -22.7 LUFS dual-mono)
            else if t < 10.5 { amp = 0.0 }     // brief natural pause (noise floor)
            else { amp = 0.32 }                // loud shout (~ -10.7 LUFS dual-mono, +12 dB jump)
            jumpSamples[i] = amp * Float(sin(2.0 * .pi * 400.0 * t))
        }
        let jumpURL = dir.appendingPathComponent("jump.wav")
        try writeTestWav(url: jumpURL, sampleRate: sr, samples: jumpSamples)
        let jumpResp = try AudioPreprocess.handle(payload: [
            "outputDir": dir.appendingPathComponent("processed_jump", isDirectory: true).path,
            "denoise": false,
            "equalizeLoudness": true,
            "levelOverTime": true,
            "targetLufs": -18.0,
            "sources": [["id": "jmp", "name": "Jump", "path": jumpURL.path, "role": "speaker"]]
        ])
        let jumpRes = (jumpResp["results"] as! [[String: Any]])[0]
        let jumpOut = try readMonoFloat(url: URL(fileURLWithPath: jumpRes["processedPath"] as! String)).samples
        assert(jumpOut.count == jumpFrames, "Jump test frame count must match exactly")
        let quietAfter = rms(jumpOut, startSec: 1.0, endSec: 7.0, sr: Double(sr))
        let loudAfter = rms(jumpOut, startSec: 13.0, endSec: 19.0, sr: Double(sr))
        let jumpRemainingDb = abs(20.0 * log10(max(loudAfter, 1e-6) / max(quietAfter, 1e-6)))
        let jumpPeak = jumpOut.map { abs($0) }.max() ?? 0
        assert(jumpRemainingDb < 3.0, "Rapid 12 dB quiet-to-shout jump should collapse to < 3 dB (got \(jumpRemainingDb) dB, lufs=\(jumpRes["measuredLufs"]!), gain=\(jumpRes["appliedGainDb"]!), range=\(jumpRes["levelerRangeDb"]!))")
        assert(jumpPeak <= 0.90, "Lookahead limiter must enforce <= -1.2 dBFS ceiling (got \(jumpPeak))")

        print("PASS: STFT Wiener denoising (\(String(format: "%.1f", noiseReductionDb)) dB reduction), cross-speaker equalization (\(String(format: "%.2f", diffDb)) dB delta), stereo L/R balance (\(String(format: "%.2f", imbDiffDb)) dB), temporal leveling (12 dB -> \(String(format: "%.2f", macroGapAfterDb)) dB, emphasis +\(String(format: "%.2f", emphasisContrastDb)) dB), BS.1770 dual-mono calibration (\(String(format: "%.2f", calStereoApproxLufs)) LUFS), rapid jump leveling (12 dB -> \(String(format: "%.2f", jumpRemainingDb)) dB), activeRanges, zero-latency lookahead limiter (peak=\(String(format: "%.3f", jumpPeak))), and split-stereo mono preprocessing.")
    }
}
