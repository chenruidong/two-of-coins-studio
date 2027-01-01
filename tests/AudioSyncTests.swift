import Foundation
import AVFoundation

@main
enum AudioSyncTests {
    static func writeStereoWav(url: URL, sampleRate: Int, left: [Float], right: [Float]) throws {
        let frames = min(left.count, right.count)
        let byteCount = frames * 2 * 2
        var data = AudioEngine.wavHeader(dataSize: UInt32(byteCount), sampleRate: UInt32(sampleRate), channels: 2)
        data.reserveCapacity(44 + byteCount)
        for i in 0..<frames {
            let lClamped = max(-1.0, min(1.0, left[i]))
            let rClamped = max(-1.0, min(1.0, right[i]))
            var l16 = Int16((lClamped * 32_767.0).rounded()).littleEndian
            var r16 = Int16((rClamped * 32_767.0).rounded()).littleEndian
            withUnsafeBytes(of: &l16) { data.append(contentsOf: $0) }
            withUnsafeBytes(of: &r16) { data.append(contentsOf: $0) }
        }
        try data.write(to: url, options: .atomic)
    }

    static func writeWav(url: URL, sampleRate: Int, samples: [Float]) throws {
        let byteCount = samples.count * 2
        var data = AudioEngine.wavHeader(dataSize: UInt32(byteCount), sampleRate: UInt32(sampleRate), channels: 1)
        for sample in samples {
            let clamped = max(-1.0, min(1.0, sample))
            var int16 = Int16((clamped * 32_767.0).rounded()).littleEndian
            withUnsafeBytes(of: &int16) { data.append(contentsOf: $0) }
        }
        try data.write(to: url, options: .atomic)
    }

    static func deterministicNoise(_ seed: inout UInt64) -> Float {
        seed = seed &* 6364136223846793005 &+ 1442695040888963407
        let val = Double((seed >> 33) & 0x7FFFFFFF) / Double(0x7FFFFFFF)
        return Float(val * 2.0 - 1.0)
    }

    static func addClap(to samples: inout [Float], at time: Double, sampleRate: Int, amplitude: Float = 0.9) {
        let start = Int(time * Double(sampleRate))
        let len = Int(0.015 * Double(sampleRate))
        var seed: UInt64 = 0xCAFEBABE
        for i in 0..<len where start + i < samples.count {
            let env = exp(-Double(i) / (0.0035 * Double(sampleRate)))
            samples[start + i] += Float(env) * amplitude * deterministicNoise(&seed)
        }
    }

    static func addSpeechBurst(to samples: inout [Float], start: Double, duration: Double, freq: Double, sampleRate: Int, seedInit: UInt64) {
        let s0 = max(0, Int(start * Double(sampleRate)))
        let s1 = min(samples.count, Int((start + duration) * Double(sampleRate)))
        var seed = seedInit
        let modA = 3.1 + Double(seedInit % 7) * 0.7
        let modB = 5.3 + Double((seedInit / 7) % 5) * 0.9
        let phase = Double(seedInit % 13) * 0.5
        for i in s0..<s1 {
            let t = Double(i - s0) / Double(sampleRate)
            // Distinct syllable cadence and formants per utterance
            let syll = max(0.0, sin(2.0 * .pi * modA * t + phase) * 0.6 + sin(2.0 * .pi * modB * t) * 0.4)
            let env = 0.5 * (1.0 - cos(2.0 * .pi * t / duration)) * (0.2 + 0.8 * syll)
            let carrier = sin(2.0 * .pi * freq * t) + 0.5 * sin(2.0 * .pi * (freq * 2.13) * t) + 0.25 * Double(deterministicNoise(&seed))
            samples[i] += Float(0.32 * env * carrier)
        }
    }

    static func main() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("audio-sync-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let sr = 44_100
        let duration = 45.0
        let count = Int(duration * Double(sr))

        var sp0 = [Float](repeating: 0, count: count)
        var sp1 = [Float](repeating: 0, count: count)
        var sp2 = [Float](repeating: 0, count: count)

        // True timeline alignment relative to sp0 (offset=0):
        // sp0 starts at t=0.0, sp1 starts at t=3.5 (so sp1_t = t - 3.5), sp2 starts at t=-2.0 (so sp2_t = t + 2.0)
        // Simultaneous clap at timeline t=6.0 -> sp0_clap=6.0, sp1_clap=2.5, sp2_clap=8.0
        addClap(to: &sp0, at: 6.0, sampleRate: sr)
        addClap(to: &sp1, at: 2.5, sampleRate: sr)
        addClap(to: &sp2, at: 8.0, sampleRate: sr)

        // Add earlier sustained speech bursts so clap detector must ignore non-impulsive speech
        addSpeechBurst(to: &sp0, start: 1.5, duration: 1.8, freq: 240, sampleRate: sr, seedInit: 11)
        addSpeechBurst(to: &sp1, start: 0.4, duration: 1.4, freq: 310, sampleRate: sr, seedInit: 22)
        addSpeechBurst(to: &sp2, start: 3.0, duration: 2.0, freq: 195, sampleRate: sr, seedInit: 33)

        // Add distinct turn-taking speech across timeline t = 9..39s
        let turns: [(who: Int, t: Double, dur: Double, freq: Double, seed: UInt64)] = [
            (0, 9.0, 2.2, 230, 101),
            (1, 11.4, 2.5, 330, 202),
            (2, 14.1, 2.4, 185, 303),
            (0, 16.8, 2.0, 260, 404),
            (1, 19.0, 2.1, 350, 505),
            (2, 21.3, 2.3, 210, 606),
            (0, 24.0, 2.6, 245, 707),
            (1, 27.0, 1.9, 315, 808),
            (2, 29.2, 2.8, 175, 909),
            (0, 32.3, 2.1, 270, 1010),
            (1, 34.7, 2.4, 340, 1111),
            (2, 37.3, 2.2, 205, 1212)
        ]
        for turn in turns {
            switch turn.who {
            case 0: addSpeechBurst(to: &sp0, start: turn.t, duration: turn.dur, freq: turn.freq, sampleRate: sr, seedInit: turn.seed)
            case 1: addSpeechBurst(to: &sp1, start: turn.t - 3.5, duration: turn.dur, freq: turn.freq, sampleRate: sr, seedInit: turn.seed)
            default: addSpeechBurst(to: &sp2, start: turn.t + 2.0, duration: turn.dur, freq: turn.freq, sampleRate: sr, seedInit: turn.seed)
            }
        }

        let sp0URL = dir.appendingPathComponent("sp0.wav")
        let sp1URL = dir.appendingPathComponent("sp1.wav")
        let sp2URL = dir.appendingPathComponent("sp2.wav")
        try writeWav(url: sp0URL, sampleRate: sr, samples: sp0)
        try writeWav(url: sp1URL, sampleRate: sr, samples: sp1)
        try writeWav(url: sp2URL, sampleRate: sr, samples: sp2)

        // 1. Test 2-speaker clap sync
        let clap2 = try AudioSync.alignByClap(tracks: [
            .init(id: "sp0", name: "S0", path: sp0URL.path),
            .init(id: "sp1", name: "S1", path: sp1URL.path)
        ], searchWindowSeconds: 30)
        let al2 = clap2["alignments"] as! [[String: Any]]
        let off2_0 = al2[0]["syncOffset"] as! Double
        let off2_1 = al2[1]["syncOffset"] as! Double
        guard abs((off2_1 - off2_0) - 3.5) < 0.005 else {
            throw StudioError.message("2-speaker clap offset mismatch: \(off2_1 - off2_0) != 3.5")
        }

        // 2. Test 3-speaker clap sync
        let clap3 = try AudioSync.alignByClap(tracks: [
            .init(id: "sp0", name: "S0", path: sp0URL.path),
            .init(id: "sp1", name: "S1", path: sp1URL.path),
            .init(id: "sp2", name: "S2", path: sp2URL.path)
        ], searchWindowSeconds: 30)
        let al3 = clap3["alignments"] as! [[String: Any]]
        let cOff0 = al3[0]["syncOffset"] as! Double
        let cOff1 = al3[1]["syncOffset"] as! Double
        let cOff2 = al3[2]["syncOffset"] as! Double
        guard abs((cOff0 - cOff2) - 2.0) < 0.005, abs((cOff1 - cOff2) - 5.5) < 0.005 else {
            throw StudioError.message("3-speaker clap offset mismatch: \(cOff0), \(cOff1), \(cOff2)")
        }

        // 3. Build a 48 kHz AAC Zoom combined reference starting at timeline t=1.25s (without claps!)
        let zoomSr = 48_000
        let zoomDur = 40.0
        var zoomSamples = [Float](repeating: 0, count: Int(zoomDur * Double(zoomSr)))
        for turn in turns {
            addSpeechBurst(to: &zoomSamples, start: turn.t - 1.25, duration: turn.dur, freq: turn.freq, sampleRate: zoomSr, seedInit: turn.seed)
        }
        let zoomWavURL = dir.appendingPathComponent("zoom.wav")
        try writeWav(url: zoomWavURL, sampleRate: zoomSr, samples: zoomSamples)
        let zoomSrc = try AudioEngine.inspect(url: zoomWavURL)
        let zoomM4AURL = dir.appendingPathComponent("zoom.m4a")
        let sem = DispatchSemaphore(value: 0)
        var expErr: Error?
        AudioEngine.export(payload: [
            "sources": [zoomSrc],
            "clips": [["id": "z", "sourceId": zoomSrc["id"]!, "sourceStart": 0, "duration": zoomDur, "start": 0, "track": 0]]
        ], to: zoomM4AURL, format: "m4a", progress: { _ in }) { err in expErr = err; sem.signal() }
        guard sem.wait(timeout: .now() + 30) == .success, expErr == nil else {
            throw expErr ?? StudioError.message("Zoom M4A creation failed.")
        }

        // 4. Test 2-speaker & 3-speaker Zoom correlation sync (mixed 44.1k WAV vs 48k AAC M4A)
        let zoom2 = try AudioSync.alignByReference(
            reference: .init(id: "zoom", name: "Zoom", path: zoomM4AURL.path),
            tracks: [
                .init(id: "sp0", name: "S0", path: sp0URL.path),
                .init(id: "sp1", name: "S1", path: sp1URL.path)
            ]
        )
        let zAl2 = zoom2["alignments"] as! [[String: Any]]
        let z2_0 = zAl2[0]["syncOffset"] as! Double
        let z2_1 = zAl2[1]["syncOffset"] as! Double
        guard abs((z2_1 - z2_0) - 3.5) < 0.015 else {
            throw StudioError.message("2-speaker Zoom offset mismatch: \(z2_1 - z2_0) != 3.5")
        }

        let zoom3 = try AudioSync.alignByReference(
            reference: .init(id: "zoom", name: "Zoom", path: zoomM4AURL.path),
            tracks: [
                .init(id: "sp0", name: "S0", path: sp0URL.path),
                .init(id: "sp1", name: "S1", path: sp1URL.path),
                .init(id: "sp2", name: "S2", path: sp2URL.path)
            ]
        )
        let zAl3 = zoom3["alignments"] as! [[String: Any]]
        let z3_0 = zAl3[0]["syncOffset"] as! Double
        let z3_1 = zAl3[1]["syncOffset"] as! Double
        let z3_2 = zAl3[2]["syncOffset"] as! Double
        guard abs((z3_0 - z3_2) - 2.0) < 0.015, abs((z3_1 - z3_2) - 5.5) < 0.015 else {
            let debug = String(data: try JSONSerialization.data(withJSONObject: zoom3, options: [.prettyPrinted, .sortedKeys]), encoding: .utf8) ?? ""
            throw StudioError.message("3-speaker Zoom offset mismatch: \(z3_0), \(z3_1), \(z3_2)\n\(debug)")
        }

        // 5. Test single-track Zoom sync via AudioSync.handle (used when adding/replacing one voice track)
        let singleZoom = try AudioSync.handle(payload: [
            "method": "zoom",
            "reference": ["id": "zoom", "name": "Zoom", "path": zoomM4AURL.path],
            "tracks": [["id": "sp1", "name": "S1", "path": sp1URL.path]]
        ])
        let sAl = singleZoom["alignments"] as! [[String: Any]]
        let s1Raw = sAl[0]["rawOffset"] as! Double
        let z3_1Raw = zAl3[1]["rawOffset"] as! Double
        guard sAl.count == 1, abs(s1Raw - z3_1Raw) < 0.015 else {
            throw StudioError.message("Single-track Zoom handle rawOffset mismatch: \(s1Raw) vs \(z3_1Raw)")
        }
        var clapRejectedSingle = false
        do {
            _ = try AudioSync.handle(payload: [
                "method": "clap",
                "tracks": [["id": "sp1", "name": "S1", "path": sp1URL.path]]
            ])
        } catch {
            clapRejectedSingle = true
        }
        guard clapRejectedSingle else {
            throw StudioError.message("Clap sync should still require at least two tracks.")
        }

        // 6. Test auto-sync (method: "auto"):
        //    6a) Acoustic Zoom reference detection when Zoom file is renamed without "zoom"
        let renamedZoomURL = dir.appendingPathComponent("backup_recording.m4a")
        try FileManager.default.copyItem(at: zoomM4AURL, to: renamedZoomURL)
        let autoAcoustic = try AudioSync.handle(payload: [
            "method": "auto",
            "tracks": [
                ["id": "sp0", "name": "Alice.wav", "path": sp0URL.path],
                ["id": "sp1", "name": "Bob.wav", "path": sp1URL.path],
                ["id": "backup", "name": "backup_recording.m4a", "path": renamedZoomURL.path]
            ]
        ])
        guard (autoAcoustic["detectedMethod"] as? String) == "zoom",
              (autoAcoustic["zoomDetection"] as? String) == "acoustic",
              (autoAcoustic["referenceId"] as? String) == "backup" else {
            throw StudioError.message("Auto-sync failed to acoustically detect Zoom combined reference: \(autoAcoustic)")
        }
        let aaAl = autoAcoustic["alignments"] as! [[String: Any]]
        let aa0 = aaAl.first(where: { ($0["sourceId"] as? String) == "sp0" })!["syncOffset"] as! Double
        let aa1 = aaAl.first(where: { ($0["sourceId"] as? String) == "sp1" })!["syncOffset"] as! Double
        guard aaAl.count == 2, abs((aa1 - aa0) - 3.5) < 0.015 else {
            throw StudioError.message("Auto-sync acoustic Zoom offset mismatch: \(aa1 - aa0) != 3.5")
        }

        //    6b) Filename Zoom detection (GMT Zoom naming convention)
        let autoFilename = try AudioSync.handle(payload: [
            "method": "auto",
            "tracks": [
                ["id": "sp0", "name": "Alice.wav", "path": sp0URL.path],
                ["id": "sp1", "name": "Bob.wav", "path": sp1URL.path],
                ["id": "gmt", "name": "GMT20261228-140000_Recording.m4a", "path": renamedZoomURL.path]
            ]
        ])
        guard (autoFilename["detectedMethod"] as? String) == "zoom",
              (autoFilename["zoomDetection"] as? String) == "filename",
              (autoFilename["referenceId"] as? String) == "gmt" else {
            throw StudioError.message("Auto-sync failed to detect Zoom by filename: \(autoFilename)")
        }

        //    6c) 3 separate speaker tracks (no Zoom combined track) -> falls back to clap sync
        let autoClap = try AudioSync.handle(payload: [
            "method": "auto",
            "tracks": [
                ["id": "sp0", "name": "Alice.wav", "path": sp0URL.path],
                ["id": "sp1", "name": "Bob.wav", "path": sp1URL.path],
                ["id": "sp2", "name": "Carol.wav", "path": sp2URL.path]
            ]
        ])
        guard (autoClap["detectedMethod"] as? String) == "clap",
              (autoClap["zoomDetection"] as? String) == "none" else {
            throw StudioError.message("Auto-sync should fall back to clap for 3 independent speakers: \(autoClap)")
        }
        let acAl = autoClap["alignments"] as! [[String: Any]]
        let ac0 = acAl[0]["syncOffset"] as! Double
        let ac1 = acAl[1]["syncOffset"] as! Double
        let ac2 = acAl[2]["syncOffset"] as! Double
        guard acAl.count == 3, abs((ac0 - ac2) - 2.0) < 0.005, abs((ac1 - ac2) - 5.5) < 0.005 else {
            throw StudioError.message("Auto-sync clap fallback offset mismatch: \(ac0), \(ac1), \(ac2)")
        }

        //    6d) 3 speakers + renamed Zoom combined track (4 tracks total) -> acoustic Zoom detection
        let auto4 = try AudioSync.handle(payload: [
            "method": "auto",
            "tracks": [
                ["id": "sp0", "name": "Alice.wav", "path": sp0URL.path],
                ["id": "sp1", "name": "Bob.wav", "path": sp1URL.path],
                ["id": "sp2", "name": "Carol.wav", "path": sp2URL.path],
                ["id": "backup4", "name": "track_04.m4a", "path": renamedZoomURL.path]
            ]
        ])
        guard (auto4["detectedMethod"] as? String) == "zoom",
              (auto4["zoomDetection"] as? String) == "acoustic",
              (auto4["referenceId"] as? String) == "backup4" else {
            throw StudioError.message("Auto-sync failed to detect Zoom among 4 tracks: \(auto4)")
        }
        let a4Al = auto4["alignments"] as! [[String: Any]]
        let a4_0 = a4Al.first(where: { ($0["sourceId"] as? String) == "sp0" })!["syncOffset"] as! Double
        let a4_1 = a4Al.first(where: { ($0["sourceId"] as? String) == "sp1" })!["syncOffset"] as! Double
        let a4_2 = a4Al.first(where: { ($0["sourceId"] as? String) == "sp2" })!["syncOffset"] as! Double
        guard a4Al.count == 3, abs((a4_0 - a4_2) - 2.0) < 0.015, abs((a4_1 - a4_2) - 5.5) < 0.015 else {
            throw StudioError.message("Auto-sync 4-track acoustic Zoom offset mismatch: \(a4_0), \(a4_1), \(a4_2)")
        }

        //    6e) 2 speakers -> direct clap sync
        let auto2 = try AudioSync.handle(payload: [
            "method": "auto",
            "tracks": [
                ["id": "sp0", "name": "Alice.wav", "path": sp0URL.path],
                ["id": "sp1", "name": "Bob.wav", "path": sp1URL.path]
            ]
        ])
        guard (auto2["detectedMethod"] as? String) == "clap",
              (auto2["zoomDetection"] as? String) == "none" else {
            throw StudioError.message("Auto-sync should use clap for 2 speakers: \(auto2)")
        }
        let a2Al = auto2["alignments"] as! [[String: Any]]
        let a2_0 = a2Al[0]["syncOffset"] as! Double
        let a2_1 = a2Al[1]["syncOffset"] as! Double
        guard a2Al.count == 2, abs((a2_1 - a2_0) - 3.5) < 0.005 else {
            throw StudioError.message("Auto-sync 2-speaker clap offset mismatch: \(a2_1 - a2_0) != 3.5")
        }

        // 7. Test 2-device 4-channel room stereo sync + streaming PCM clock-drift compensation
        //    Synthesize a 60s room recording on iPad (2ch stereo) and iPhone (2ch stereo) where
        //    iPhone starts 1.25s later AND runs +350 ppm faster (driftPpm ~ -350 ppm, ~21 ms drift over 60s).
        let roomSR = 48_000
        let roomDur = 60.0
        let roomFrames = Int(roomDur * Double(roomSR))
        var roomMono = [Float](repeating: 0, count: roomFrames)
        for k in 0..<14 {
            let t = 2.0 + Double(k) * 4.0
            addSpeechBurst(to: &roomMono, start: t, duration: 2.3, freq: 210.0 + Double((k % 5) * 35), sampleRate: roomSR, seedInit: UInt64(5000 + k * 77))
        }
        let ipadL = roomMono
        let ipadR = roomMono.map { $0 * 0.72 }
        let ipadStereoURL = dir.appendingPathComponent("ipad_room_stereo.wav")
        try writeStereoWav(url: ipadStereoURL, sampleRate: roomSR, left: ipadL, right: ipadR)

        // Companion iPhone starts at anchor t = 1.25s and its clock runs faster by +350 ppm:
        // t_anchor = 1.25 + t_phone * (1 - 350e-6)
        let phoneStartOffset = 1.25
        let trueSlope = -350.0e-6
        let phoneFrames = Int(57.5 * Double(roomSR))
        var phoneL = [Float](repeating: 0, count: phoneFrames)
        var phoneR = [Float](repeating: 0, count: phoneFrames)
        for i in 0..<phoneFrames {
            let tPhone = Double(i) / Double(roomSR)
            let tAnchor = phoneStartOffset + tPhone * (1.0 + trueSlope)
            let fPos = tAnchor * Double(roomSR)
            let idx = Int(floor(fPos))
            if idx >= 0 && idx + 1 < roomFrames {
                let frac = Float(fPos - Double(idx))
                let s = roomMono[idx] * (1.0 - frac) + roomMono[idx + 1] * frac
                phoneL[i] = s * 0.65
                phoneR[i] = s * 0.85
            }
        }
        let iphoneStereoURL = dir.appendingPathComponent("iphone_room_stereo.wav")
        try writeStereoWav(url: iphoneStereoURL, sampleRate: roomSR, left: phoneL, right: phoneR)

        let driftCorrectedURL = dir.appendingPathComponent("iphone_room_stereo_synced.wav")
        let roomAlign = try AudioSync.alignRoomDevicePair(
            anchorURL: ipadStereoURL,
            companionURL: iphoneStereoURL,
            driftCorrectedOutputURL: driftCorrectedURL
        )
        guard roomAlign.driftCorrected else {
            throw StudioError.message("Room sync should apply PCM drift correction for 350 ppm / ~20 ms drift (got driftPpm=\(String(describing: roomAlign.driftPpm)), driftSec=\(String(describing: roomAlign.driftSeconds)))")
        }
        guard let measuredPpm = roomAlign.driftPpm, abs(measuredPpm - (-350.0)) < 25.0 else {
            throw StudioError.message("Room sync measured driftPpm out of tolerance: \(String(describing: roomAlign.driftPpm)) != -350")
        }
        guard abs(roomAlign.rawOffset - phoneStartOffset) < 0.008 else {
            throw StudioError.message("Room sync t=0 intercept offset mismatch: \(roomAlign.rawOffset) != \(phoneStartOffset)")
        }
        // Verify resampled companion WAV preserved 2 stereo channels and eliminated clock drift!
        let splitSynced = try AudioEngine.inspectSplitStereo(url: driftCorrectedURL)
        guard splitSynced.count == 2 else {
            throw StudioError.message("Drift-compensated companion WAV must preserve 2 stereo channels")
        }
        let verifyAlign = try AudioSync.alignRoomDevicePair(
            anchorURL: ipadStereoURL,
            companionURL: driftCorrectedURL,
            driftCorrectedOutputURL: nil
        )
        guard abs(verifyAlign.rawOffset - phoneStartOffset) < 0.005 else {
            throw StudioError.message("Post-resampling residual offset mismatch: \(verifyAlign.rawOffset) != \(phoneStartOffset)")
        }
        if let residualPpm = verifyAlign.driftPpm {
            guard abs(residualPpm) < 25.0 else {
                throw StudioError.message("Post-resampling residual drift should be near zero, got \(residualPpm) ppm")
            }
        }

        print("PASS: 2-speaker & 3-speaker clap sync (<5ms), single-track Zoom replacement sync (<15ms), Zoom AAC reference correlation (<15ms), auto-sync Zoom acoustic/filename detection + clap fallback, and 2-device 4-channel room stereo sync with streaming PCM clock-drift compensation.")
    }
}
