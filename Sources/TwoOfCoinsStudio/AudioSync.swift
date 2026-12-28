import Foundation
import AVFoundation
import Accelerate

/// Multi-speaker synchronization engine supporting:
/// 1. Simultaneous clap detection across speaker recordings.
/// 2. Reference cross-correlation (coarse 100 Hz log-RMS envelope + multi-window 1 ms / 8 kHz GCC-PHAT).
enum AudioSync {
    struct TrackInput {
        let id: String
        let name: String
        let path: String
        let channelIndex: Int?

        init(id: String, name: String, path: String, channelIndex: Int? = nil) {
            self.id = id
            self.name = name
            self.path = path
            self.channelIndex = channelIndex
        }
    }

    static func handle(payload: [String: Any], progress: ((String, Double) -> Void)? = nil) throws -> [String: Any] {
        guard let method = payload["method"] as? String else {
            throw StudioError.message("Missing sync method.")
        }
        guard let rawTracks = payload["tracks"] as? [[String: Any]], !rawTracks.isEmpty else {
            throw StudioError.message("Multi-speaker sync requires at least one speaker track.")
        }
        let tracks = try rawTracks.map { item -> TrackInput in
            guard let id = item["id"] as? String, !id.isEmpty,
                  let path = item["path"] as? String, !path.isEmpty else {
                throw StudioError.message("A speaker track is missing its audio file.")
            }
            let name = (item["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? URL(fileURLWithPath: path).lastPathComponent
            let channelIndex: Int?
            if let rawCh = item["channelIndex"] as? NSNumber, CFGetTypeID(rawCh) != CFBooleanGetTypeID() {
                let val = rawCh.doubleValue
                guard val.isFinite, floor(val) == val, val >= 0, val <= 31 else {
                    throw StudioError.message("A speaker track has an invalid channel index.")
                }
                channelIndex = Int(val)
            } else {
                channelIndex = nil
            }
            return TrackInput(id: id, name: name, path: path, channelIndex: channelIndex)
        }
        if method == "clap" {
            guard tracks.count >= 2 else {
                throw StudioError.message("Multi-speaker sync requires at least two speaker tracks.")
            }
            let searchWindow = (payload["searchWindowSeconds"] as? NSNumber)?.doubleValue ?? 600.0
            let manualTimes = payload["manualClapTimes"] as? [String: Double] ?? [:]
            return try alignByClap(tracks: tracks, searchWindowSeconds: searchWindow, manualClapTimes: manualTimes, progress: progress)
        } else if method == "zoom" {
            guard let refDict = payload["reference"] as? [String: Any],
                  let refId = refDict["id"] as? String, !refId.isEmpty,
                  let refPath = refDict["path"] as? String, !refPath.isEmpty else {
                throw StudioError.message("Zoom correlation sync requires a combined reference audio file.")
            }
            let refName = (refDict["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? URL(fileURLWithPath: refPath).lastPathComponent
            let reference = TrackInput(id: refId, name: refName, path: refPath)
            return try alignByReference(reference: reference, tracks: tracks, progress: progress)
        } else {
            throw StudioError.message("Unsupported sync method.")
        }
    }

    // MARK: - Path 1: Clap Detection

    static func alignByClap(
        tracks: [TrackInput],
        searchWindowSeconds: Double = 600.0,
        manualClapTimes: [String: Double] = [:],
        progress: ((String, Double) -> Void)? = nil
    ) throws -> [String: Any] {
        let clampedWindow = max(10.0, min(7200.0, searchWindowSeconds.isFinite ? searchWindowSeconds : 600.0))
        var detections = [(track: TrackInput, clapTime: Double, confidence: Double, lowConfidence: Bool, candidates: [[String: Any]])]()
        for (idx, track) in tracks.enumerated() {
            progress?("Scanning \(track.name) for clap…", Double(idx) / Double(tracks.count))
            let url = URL(fileURLWithPath: track.path)
            let result = try detectClaps(url: url, channelIndex: track.channelIndex, searchWindowSeconds: clampedWindow)
            let chosenTime: Double
            let chosenConfidence: Double
            let lowConfidence: Bool
            if let manual = manualClapTimes[track.id], manual.isFinite, manual >= 0 {
                chosenTime = manual
                chosenConfidence = 1.0
                lowConfidence = false
            } else if let best = result.candidates.first, let t = best["time"] as? Double {
                chosenTime = t
                chosenConfidence = best["confidence"] as? Double ?? 0.5
                lowConfidence = result.lowConfidence
            } else {
                chosenTime = 0
                chosenConfidence = 0
                lowConfidence = true
            }
            detections.append((track, chosenTime, chosenConfidence, lowConfidence, result.candidates))
        }
        progress?("Computing clap offsets…", 1.0)
        let anchorClap = detections.map(\.clapTime).max() ?? 0
        let alignments: [[String: Any]] = detections.map { d in
            [
                "sourceId": d.track.id,
                "name": d.track.name,
                "clapTime": d.clapTime,
                "syncOffset": max(0, anchorClap - d.clapTime),
                "confidence": d.confidence,
                "lowConfidence": d.lowConfidence,
                "candidates": d.candidates
            ]
        }
        return [
            "method": "clap",
            "anchorTime": anchorClap,
            "alignments": alignments
        ]
    }

    private struct ClapFrameSummary {
        let rms: [Float]
        let peak: [Float]
        let hfe: [Float]
        let globalPeak: Float
        let duration: Double
    }

    private static func detectClaps(url: URL, channelIndex: Int? = nil, searchWindowSeconds: Double) throws -> (candidates: [[String: Any]], lowConfidence: Bool) {
        let summary = try scanImpulseFrames(url: url, channelIndex: channelIndex, maxSeconds: searchWindowSeconds)
        let count = summary.rms.count
        guard count > 0 else { return ([], true) }
        let frameDur = 0.005 // 5 ms frames at 16 kHz (80 samples)
        var scores = [Double](repeating: 0, count: count)
        var durMsList = [Double](repeating: 0, count: count)
        var lowConfidence = false

        func scorePass(minPeak: Float, minPreRatio: Float, minPostRatio: Float, maxDurMs: Double) -> Bool {
            var any = false
            let pad = min(30, max(1, count / 6))
            for i in pad..<max(pad, count - pad) {
                let p = summary.peak[i]
                if p < minPeak { continue }
                let preSlice = summary.rms[max(0, i - 30)..<max(1, i - 4)]
                let midSlice = summary.rms[max(0, i - 2)..<min(count, i + 4)]
                let postSlice = summary.rms[min(count - 1, i + 10)..<min(count, i + 30)]
                let pre = preSlice.reduce(0, +) / Float(max(1, preSlice.count))
                let mid = midSlice.reduce(0, +) / Float(max(1, midSlice.count))
                let post = postSlice.reduce(0, +) / Float(max(1, postSlice.count))
                let preRatio = mid / max(pre, 1e-4)
                let postRatio = mid / max(post, 1e-4)
                if preRatio < minPreRatio || postRatio < minPostRatio { continue }
                let lo = max(0, i - 35), hi = min(count, i + 35)
                var above = 0
                let thresh = 0.2 * p
                for j in lo..<hi where summary.peak[j] > thresh { above += 1 }
                let durMs = Double(above) * 5.0
                if durMs > maxDurMs { continue }
                let hfRatio = Double(summary.hfe[i]) / Double(max(summary.rms[i], 1e-4))
                let score = Double(preRatio) * min(30.0, Double(postRatio)) * Double(p / max(summary.globalPeak, 1e-4)) * hfRatio / max(1.0, durMs / 20.0)
                scores[i] = score
                durMsList[i] = durMs
                any = true
            }
            return any
        }

        if !scorePass(minPeak: 0.05, minPreRatio: 3.5, minPostRatio: 2.2, maxDurMs: 90.0) {
            lowConfidence = true
            _ = scorePass(minPeak: 0.015, minPreRatio: 1.8, minPostRatio: 1.2, maxDurMs: 180.0)
        }

        var working = scores
        var rawCandidates = [(index: Int, score: Double, durMs: Double)]()
        let nmsFrames = 100 // ±0.5 s
        for _ in 0..<8 {
            guard let bestIdx = working.indices.max(by: { working[$0] < working[$1] }), working[bestIdx] > 0 else { break }
            rawCandidates.append((bestIdx, working[bestIdx], durMsList[bestIdx]))
            let lo = max(0, bestIdx - nmsFrames), hi = min(count, bestIdx + nmsFrames)
            for j in lo..<hi { working[j] = 0 }
        }

        // If still nothing found (e.g. totally silent), fall back to highest peak frame
        if rawCandidates.isEmpty, let pkIdx = summary.peak.indices.max(by: { summary.peak[$0] < summary.peak[$1] }) {
            lowConfidence = true
            rawCandidates.append((pkIdx, Double(summary.peak[pkIdx]), 5.0))
        }

        let topScore = max(1e-6, rawCandidates.first?.score ?? 1.0)
        let secondScore = rawCandidates.count > 1 ? rawCandidates[1].score : 0.0
        var candidates = [[String: Any]]()
        for (rank, cand) in rawCandidates.enumerated() {
            let approxTime = Double(cand.index) * frameDur
            let refined = (try? refineClapOnset(url: url, channelIndex: channelIndex, around: approxTime)) ?? approxTime
            let dominance = rank == 0 ? min(1.0, (topScore / max(secondScore, 1e-6)) / 5.0) : max(0.05, cand.score / topScore)
            let conf = lowConfidence ? min(0.45, dominance) : max(0.1, min(1.0, dominance))
            candidates.append([
                "time": refined,
                "score": cand.score,
                "peak": Double(summary.peak[cand.index]),
                "durMs": cand.durMs,
                "confidence": conf
            ])
        }
        return (candidates, lowConfidence)
    }

    private static func scanImpulseFrames(url: URL, channelIndex: Int? = nil, maxSeconds: Double) throws -> ClapFrameSummary {
        guard FileManager.default.fileExists(atPath: url.path) else {
            throw StudioError.message("Audio file not found: \(url.path)")
        }
        let asset = AVURLAsset(url: url)
        let duration = CMTimeGetSeconds(asset.duration)
        guard duration.isFinite, duration > 0, let track = asset.tracks(withMediaType: .audio).first else {
            throw StudioError.message("\(url.lastPathComponent) does not contain readable audio.")
        }
        let readDur = min(duration, maxSeconds)
        let reader = try AVAssetReader(asset: asset)
        reader.timeRange = CMTimeRange(start: .zero, duration: CMTime(seconds: readDur, preferredTimescale: 48_000))
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: floatSettings(sampleRate: 16_000, preserveChannels: channelIndex != nil))
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw StudioError.message("This audio format cannot be decoded.") }
        reader.add(output)
        guard reader.startReading() else { throw reader.error ?? StudioError.message("Could not read this audio file.") }

        let hop = 80 // 5 ms at 16 kHz
        var rms = [Float]()
        var peak = [Float]()
        var hfe = [Float]()
        rms.reserveCapacity(Int(readDur * 200) + 16)
        peak.reserveCapacity(Int(readDur * 200) + 16)
        hfe.reserveCapacity(Int(readDur * 200) + 16)

        var accumSq: Float = 0
        var accumDiffSq: Float = 0
        var accumPeak: Float = 0
        var accumCount = 0
        var prevSample: Float = 0
        var globalPeak: Float = 0

        while let sample = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
            let chCount: Int
            if let desc = CMSampleBufferGetFormatDescription(sample),
               let fmt = CMAudioFormatDescriptionGetStreamBasicDescription(desc) {
                chCount = max(1, Int(fmt.pointee.mChannelsPerFrame))
            } else {
                chCount = 1
            }
            if let chIdx = channelIndex, chIdx < 0 || chIdx >= chCount {
                reader.cancelReading()
                throw StudioError.message("This audio file does not contain channel \(chIdx + 1).")
            }
            let selectedCh = channelIndex ?? 0
            let frames = CMSampleBufferGetNumSamples(sample)
            var pointer: UnsafeMutablePointer<Int8>?
            var totalLength = 0
            guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLength, dataPointerOut: &pointer) == kCMBlockBufferNoErr,
                  let pointer else { continue }
            pointer.withMemoryRebound(to: Float.self, capacity: totalLength / 4) { samples in
                let safeFrames = min(frames, totalLength / 4 / chCount)
                for i in 0..<safeFrames {
                    let s = samples[i * chCount + selectedCh]
                    let clean = s.isFinite ? s : 0
                    let absVal = abs(clean)
                    let diff = clean - prevSample
                    prevSample = clean
                    accumSq += clean * clean
                    accumDiffSq += diff * diff
                    if absVal > accumPeak { accumPeak = absVal }
                    accumCount += 1
                    if accumCount == hop {
                        let r = sqrt(accumSq / Float(hop) + 1e-12)
                        let h = sqrt(accumDiffSq / Float(hop) + 1e-12)
                        rms.append(r)
                        peak.append(accumPeak)
                        hfe.append(h)
                        if accumPeak > globalPeak { globalPeak = accumPeak }
                        accumSq = 0; accumDiffSq = 0; accumPeak = 0; accumCount = 0
                    }
                }
            }
        }
        if reader.status == .failed { throw reader.error ?? StudioError.message("Audio decoding failed.") }
        return ClapFrameSummary(rms: rms, peak: peak, hfe: hfe, globalPeak: globalPeak, duration: duration)
    }

    private static func refineClapOnset(url: URL, channelIndex: Int? = nil, around time: Double) throws -> Double {
        let sr = 16_000.0
        let winStart = max(0, time - 0.04)
        let pcm = try decodeMonoWindow(url: url, channelIndex: channelIndex, start: winStart, duration: 0.09, sampleRate: sr)
        guard !pcm.samples.isEmpty else { return time }
        var maxIdx = 0
        var maxVal: Float = 0
        for (i, v) in pcm.samples.enumerated() {
            let a = abs(v)
            if a > maxVal { maxVal = a; maxIdx = i }
        }
        let thresh = 0.2 * maxVal
        let searchStart = max(0, maxIdx - Int(0.025 * sr))
        var onsetIdx = maxIdx
        for i in searchStart...maxIdx {
            if abs(pcm.samples[i]) >= thresh {
                onsetIdx = i
                break
            }
        }
        return max(0, pcm.actualStart + Double(onsetIdx) / sr)
    }

    // MARK: - Path 2: Zoom Reference Correlation

    static func alignByReference(
        reference: TrackInput,
        tracks: [TrackInput],
        progress: ((String, Double) -> Void)? = nil
    ) throws -> [String: Any] {
        let totalSteps = Double(tracks.count * 2 + 1)
        progress?("Analyzing reference \(reference.name)…", 0.0)
        let refEnv = try extractEnvelope(url: URL(fileURLWithPath: reference.path), channelIndex: reference.channelIndex, sampleRate: 8000.0, hop: 80) // 100 Hz

        var rawResults = [(track: TrackInput, rawOffset: Double, coarseOffset: Double, confidence: Double, driftPpm: Double?, driftSeconds: Double?, windows: [[String: Any]])]()
        for (idx, track) in tracks.enumerated() {
            let baseProgress = Double(1 + idx * 2) / totalSteps
            progress?("Coarse aligning \(track.name)…", baseProgress)
            let url = URL(fileURLWithPath: track.path)
            let spkEnv = try extractEnvelope(url: url, channelIndex: track.channelIndex, sampleRate: 8000.0, hop: 80)
            let coarse = try correlate1D(a: spkEnv.logRms, b: refEnv.logRms, sampleRate: 100.0, minSeparationSeconds: 5.0)
            let coarseOffset = coarse.lagSeconds // ref_t - spk_t

            progress?("Refining alignment for \(track.name)…", (Double(2 + idx * 2)) / totalSteps)
            let overlapStart = max(0.0, -coarseOffset)
            let overlapEnd = min(spkEnv.duration, refEnv.duration - coarseOffset)
            var acceptedOffsets = [(center: Double, offset: Double, method: String, ratio: Double)]()
            var windowReports = [[String: Any]]()

            if overlapEnd - overlapStart >= 10.0 {
                let wSec = min(30.0, max(8.0, (overlapEnd - overlapStart) * 0.45))
                let candidates = selectActiveWindows(rms: spkEnv.rms, startSec: overlapStart, endSec: overlapEnd, windowSec: wSec, maxWindows: 7)
                let refURL = URL(fileURLWithPath: reference.path)
                let spkRequests = candidates.compactMap { wStart -> (start: Double, duration: Double)? in
                    let wDur = min(wSec, overlapEnd - wStart)
                    return wDur >= 6.0 ? (wStart, wDur) : nil
                }
                let refRequests = spkRequests.map { req -> (start: Double, duration: Double) in
                    let rStart = max(0.0, req.start + coarseOffset - 3.0)
                    let rEnd = min(refEnv.duration, req.start + coarseOffset + req.duration + 3.0)
                    return (rStart, max(0.0, rEnd - rStart))
                }
                let spkWindows = try extractLinearWindows(url: url, channelIndex: track.channelIndex, windows: spkRequests, sampleRate: 8000.0)
                let refWindows = try extractLinearWindows(url: refURL, channelIndex: reference.channelIndex, windows: refRequests, sampleRate: 8000.0)
                for i in spkRequests.indices {
                    let wDur = spkRequests[i].duration
                    let spkPCM = spkWindows[i]
                    let refPCM = refWindows[i]
                    if spkPCM.samples.count < 8000 || refPCM.samples.count < 8000 { continue }

                    let spkFineEnv = logRmsEnvelope(samples: spkPCM.samples, hop: 8) // 1 ms
                    let refFineEnv = logRmsEnvelope(samples: refPCM.samples, hop: 8)
                    let expectedEnvLag = (spkPCM.actualStart + coarseOffset) - refPCM.actualStart
                    let envCorr = try correlateWindowed(
                        a: spkFineEnv,
                        b: refFineEnv,
                        rate: 1000.0,
                        centerLagSeconds: expectedEnvLag,
                        searchRadiusSeconds: 1.5,
                        minSeparationSeconds: 0.05
                    )
                    let envOffset = (refPCM.actualStart - spkPCM.actualStart) + envCorr.lagSeconds

                    let expectedGccLag = (spkPCM.actualStart + envOffset) - refPCM.actualStart
                    let gcc = try gccPhatWindowed(
                        a: spkPCM.samples,
                        b: refPCM.samples,
                        sampleRate: 8000.0,
                        centerLagSeconds: expectedGccLag,
                        searchRadiusSeconds: 0.15,
                        minBandHz: 200.0,
                        maxBandHz: 3400.0
                    )
                    let gccOffset = (refPCM.actualStart - spkPCM.actualStart) + gcc.lagSeconds

                    var chosenOffset = envOffset
                    var chosenMethod = "envelope"
                    var chosenRatio = envCorr.ratio
                    var accepted = false
                    if gcc.ratio >= 2.5 {
                        chosenOffset = gccOffset
                        chosenMethod = "gcc-phat"
                        chosenRatio = gcc.ratio
                        accepted = true
                    } else if envCorr.ratio >= 1.25 {
                        accepted = true
                    }
                    let center = spkPCM.actualStart + wDur * 0.5
                    if accepted {
                        acceptedOffsets.append((center, chosenOffset, chosenMethod, chosenRatio))
                    }
                    windowReports.append([
                        "time": center,
                        "offset": chosenOffset,
                        "method": chosenMethod,
                        "ratio": chosenRatio,
                        "accepted": accepted
                    ])
                }
            }

            let finalOffset: Double
            let confidence: Double
            if !acceptedOffsets.isEmpty {
                let sortedOffsets = acceptedOffsets.map(\.offset).sorted()
                finalOffset = sortedOffsets[sortedOffsets.count / 2]
                confidence = max(coarse.ratio, acceptedOffsets.map(\.ratio).max() ?? coarse.ratio)
            } else {
                finalOffset = coarseOffset
                confidence = coarse.ratio
            }

            var driftPpm: Double? = nil
            var driftSeconds: Double? = nil
            if acceptedOffsets.count >= 3 {
                let span = (acceptedOffsets.map(\.center).max() ?? 0) - (acceptedOffsets.map(\.center).min() ?? 0)
                if span >= 300.0 {
                    let slope = theilSenSlope(points: acceptedOffsets.map { ($0.center, $0.offset) })
                    driftPpm = slope * 1_000_000.0
                    driftSeconds = slope * max(0, overlapEnd - overlapStart)
                }
            }
            rawResults.append((track, finalOffset, coarseOffset, confidence, driftPpm, driftSeconds, windowReports))
        }
        progress?("Finalizing multi-speaker offsets…", 1.0)

        let minOffset = min(0.0, rawResults.map(\.rawOffset).min() ?? 0.0)
        let refSyncOffset = -minOffset
        let alignments: [[String: Any]] = rawResults.map { r in
            var dict: [String: Any] = [
                "sourceId": r.track.id,
                "name": r.track.name,
                "rawOffset": r.rawOffset,
                "coarseOffset": r.coarseOffset,
                "syncOffset": max(0, r.rawOffset - minOffset),
                "referenceOffset": refSyncOffset,
                "confidence": r.confidence,
                "windows": r.windows
            ]
            if let ppm = r.driftPpm { dict["driftPpm"] = ppm }
            if let ds = r.driftSeconds { dict["driftSeconds"] = ds }
            return dict
        }
        return [
            "method": "zoom",
            "referenceId": reference.id,
            "referenceOffset": refSyncOffset,
            "alignments": alignments
        ]
    }

    // MARK: - Envelope & Active-Window Helpers

    private struct EnvelopeData {
        let rms: [Float]
        let logRms: [Float]
        let duration: Double
    }

    private static func extractEnvelope(url: URL, channelIndex: Int? = nil, sampleRate: Double, hop: Int) throws -> EnvelopeData {
        guard FileManager.default.fileExists(atPath: url.path) else {
            throw StudioError.message("Audio file not found: \(url.path)")
        }
        let asset = AVURLAsset(url: url)
        let duration = CMTimeGetSeconds(asset.duration)
        guard duration.isFinite, duration > 0, let track = asset.tracks(withMediaType: .audio).first else {
            throw StudioError.message("\(url.lastPathComponent) does not contain readable audio.")
        }
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: floatSettings(sampleRate: sampleRate, preserveChannels: channelIndex != nil))
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw StudioError.message("This audio format cannot be decoded.") }
        reader.add(output)
        guard reader.startReading() else { throw reader.error ?? StudioError.message("Could not read this audio file.") }

        var rms = [Float]()
        var logRms = [Float]()
        let est = Int(duration * sampleRate / Double(hop)) + 16
        rms.reserveCapacity(est)
        logRms.reserveCapacity(est)

        var accumSq: Float = 0
        var accumCount = 0
        while let sample = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
            let chCount: Int
            if let desc = CMSampleBufferGetFormatDescription(sample),
               let fmt = CMAudioFormatDescriptionGetStreamBasicDescription(desc) {
                chCount = max(1, Int(fmt.pointee.mChannelsPerFrame))
            } else {
                chCount = 1
            }
            if let chIdx = channelIndex, chIdx < 0 || chIdx >= chCount {
                reader.cancelReading()
                throw StudioError.message("This audio file does not contain channel \(chIdx + 1).")
            }
            let selectedCh = channelIndex ?? 0
            let frames = CMSampleBufferGetNumSamples(sample)
            var pointer: UnsafeMutablePointer<Int8>?
            var totalLength = 0
            guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLength, dataPointerOut: &pointer) == kCMBlockBufferNoErr,
                  let pointer else { continue }
            pointer.withMemoryRebound(to: Float.self, capacity: totalLength / 4) { samples in
                let safeFrames = min(frames, totalLength / 4 / chCount)
                for i in 0..<safeFrames {
                    let s = samples[i * chCount + selectedCh]
                    let clean = s.isFinite ? s : 0
                    accumSq += clean * clean
                    accumCount += 1
                    if accumCount == hop {
                        let r = sqrt(accumSq / Float(hop) + 1e-12)
                        rms.append(r)
                        logRms.append(log1p(r * 50.0))
                        accumSq = 0
                        accumCount = 0
                    }
                }
            }
        }
        if reader.status == .failed { throw reader.error ?? StudioError.message("Audio decoding failed.") }
        return EnvelopeData(rms: rms, logRms: logRms, duration: duration)
    }

    private static func selectActiveWindows(rms: [Float], startSec: Double, endSec: Double, windowSec: Double, maxWindows: Int) -> [Double] {
        let rate = 100.0
        let wFrames = Int(windowSec * rate)
        let i0 = max(0, Int(startSec * rate))
        let i1 = min(rms.count, Int(endSec * rate))
        guard i1 - i0 >= wFrames else { return [startSec] }
        var segments = [(start: Double, level: Float)]()
        var cursor = i0
        while cursor + wFrames <= i1 {
            let slice = rms[cursor..<(cursor + wFrames)]
            let mean = slice.reduce(0, +) / Float(wFrames)
            segments.append((Double(cursor) / rate, mean))
            cursor += wFrames
        }
        guard !segments.isEmpty else { return [startSec] }
        let sortedLevels = segments.map(\.level).sorted()
        let p90 = sortedLevels[min(sortedLevels.count - 1, Int(Double(sortedLevels.count) * 0.9))]
        let minActive = p90 * 0.2
        if segments.count <= maxWindows {
            return segments.filter { $0.level >= minActive * 0.5 }.map(\.start)
        }
        var chosen = [Double]()
        for q in 0..<maxWindows {
            let lo = q * segments.count / maxWindows
            let hi = max(lo + 1, (q + 1) * segments.count / maxWindows)
            if let best = segments[lo..<hi].max(by: { $0.level < $1.level }), best.level >= minActive {
                chosen.append(best.start)
            }
        }
        if chosen.isEmpty, let best = segments.max(by: { $0.level < $1.level }) {
            chosen.append(best.start)
        }
        return chosen
    }

    private static func logRmsEnvelope(samples: [Float], hop: Int) -> [Float] {
        let count = samples.count / hop
        var out = [Float](repeating: 0, count: count)
        for i in 0..<count {
            var sumSq: Float = 0
            let base = i * hop
            vDSP_svesq(Array(samples[base..<(base + hop)]), 1, &sumSq, vDSP_Length(hop))
            let r = sqrt(sumSq / Float(hop) + 1e-12)
            out[i] = log1p(r * 50.0)
        }
        return out
    }

    private static func extractLinearWindows(
        url: URL,
        channelIndex: Int? = nil,
        windows: [(start: Double, duration: Double)],
        sampleRate: Double
    ) throws -> [(samples: [Float], actualStart: Double)] {
        guard !windows.isEmpty else { return [] }
        let asset = AVURLAsset(url: url)
        guard let track = asset.tracks(withMediaType: .audio).first else {
            throw StudioError.message("Cannot read audio in \(url.lastPathComponent).")
        }
        let assetDuration = CMTimeGetSeconds(asset.duration)
        let ranges = windows.map { w -> (startSample: Int64, endSample: Int64, actualStart: Double) in
            let s = max(0.0, min(assetDuration, w.start))
            let d = max(0.0, min(w.duration, assetDuration - s))
            let sIdx = Int64((s * sampleRate).rounded())
            let eIdx = sIdx + Int64((d * sampleRate).rounded())
            return (sIdx, eIdx, Double(sIdx) / sampleRate)
        }
        let maxEndSample = ranges.map(\.endSample).max() ?? 0
        var buffers = ranges.map { r -> [Float] in
            var arr = [Float]()
            arr.reserveCapacity(max(0, Int(r.endSample - r.startSample)))
            return arr
        }
        guard maxEndSample > 0 else {
            return ranges.map { ([], $0.actualStart) }
        }
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: floatSettings(sampleRate: sampleRate, preserveChannels: channelIndex != nil))
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw StudioError.message("This audio format cannot be decoded.") }
        reader.add(output)
        guard reader.startReading() else { throw reader.error ?? StudioError.message("Could not read this audio file.") }

        var cursor: Int64 = 0
        while cursor < maxEndSample, let sample = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
            let chCount: Int
            if let desc = CMSampleBufferGetFormatDescription(sample),
               let fmt = CMAudioFormatDescriptionGetStreamBasicDescription(desc) {
                chCount = max(1, Int(fmt.pointee.mChannelsPerFrame))
            } else {
                chCount = 1
            }
            if let chIdx = channelIndex, chIdx < 0 || chIdx >= chCount {
                reader.cancelReading()
                throw StudioError.message("This audio file does not contain channel \(chIdx + 1).")
            }
            let selectedCh = channelIndex ?? 0
            let frames = CMSampleBufferGetNumSamples(sample)
            var pointer: UnsafeMutablePointer<Int8>?
            var totalLength = 0
            guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLength, dataPointerOut: &pointer) == kCMBlockBufferNoErr,
                  let pointer else { continue }
            let safeFrames = min(frames, totalLength / 4 / chCount)
            let bufStart = cursor
            let bufEnd = cursor + Int64(safeFrames)
            pointer.withMemoryRebound(to: Float.self, capacity: totalLength / 4) { samples in
                for (wIdx, r) in ranges.enumerated() where r.endSample > bufStart && r.startSample < bufEnd {
                    let lo = Int(max(bufStart, r.startSample) - bufStart)
                    let hi = Int(min(bufEnd, r.endSample) - bufStart)
                    for i in lo..<hi {
                        let s = samples[i * chCount + selectedCh]
                        buffers[wIdx].append(s.isFinite ? s : 0)
                    }
                }
            }
            cursor = bufEnd
        }
        if cursor >= maxEndSample && reader.status == .reading {
            reader.cancelReading()
        } else if reader.status == .failed {
            throw reader.error ?? StudioError.message("Audio decoding failed.")
        }
        return zip(buffers, ranges).map { ($0, $1.actualStart) }
    }

    private static func decodeMonoWindow(url: URL, channelIndex: Int? = nil, start: Double, duration: Double, sampleRate: Double) throws -> (samples: [Float], actualStart: Double) {
        let res = try extractLinearWindows(url: url, channelIndex: channelIndex, windows: [(start, duration)], sampleRate: sampleRate)
        return res.first ?? ([], start)
    }

    private static func floatSettings(sampleRate: Double, preserveChannels: Bool) -> [String: Any] {
        var settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: sampleRate,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false
        ]
        if !preserveChannels {
            settings[AVNumberOfChannelsKey] = 1
        }
        return settings
    }

    // MARK: - Accelerate vDSP Correlation & GCC-PHAT

    private static func zeroMeanNormalized(_ x: [Float]) -> (data: [Float], norm: Float) {
        guard !x.isEmpty else { return ([], 1) }
        var mean: Float = 0
        vDSP_meanv(x, 1, &mean, vDSP_Length(x.count))
        var negMean = -mean
        var centered = [Float](repeating: 0, count: x.count)
        vDSP_vsadd(x, 1, &negMean, &centered, 1, vDSP_Length(x.count))
        var sumSq: Float = 0
        vDSP_svesq(centered, 1, &sumSq, vDSP_Length(centered.count))
        return (centered, sqrt(sumSq) + 1e-9)
    }

    private static func withCrossSpectrumFFT(
        a: [Float],
        b: [Float],
        combine: (_ ar: UnsafePointer<Float>, _ ai: UnsafePointer<Float>,
                  _ br: UnsafePointer<Float>, _ bi: UnsafePointer<Float>,
                  _ cr: UnsafeMutablePointer<Float>, _ ci: UnsafeMutablePointer<Float>,
                  _ halfN: Int, _ n: Int) -> Void
    ) throws -> (out: [Float], n: Int) {
        let minLen = a.count + b.count - 1
        var log2n = vDSP_Length(ceil(log2(Double(max(2, minLen)))))
        if log2n < 2 { log2n = 2 }
        let n = 1 << Int(log2n)
        let halfN = n / 2
        guard let setup = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2)) else {
            throw StudioError.message("Could not initialize FFT for audio alignment.")
        }
        defer { vDSP_destroy_fftsetup(setup) }

        var padA = [Float](repeating: 0, count: n)
        var padB = [Float](repeating: 0, count: n)
        padA.replaceSubrange(0..<a.count, with: a)
        padB.replaceSubrange(0..<b.count, with: b)

        let ar = UnsafeMutablePointer<Float>.allocate(capacity: halfN); ar.initialize(repeating: 0, count: halfN)
        let ai = UnsafeMutablePointer<Float>.allocate(capacity: halfN); ai.initialize(repeating: 0, count: halfN)
        let br = UnsafeMutablePointer<Float>.allocate(capacity: halfN); br.initialize(repeating: 0, count: halfN)
        let bi = UnsafeMutablePointer<Float>.allocate(capacity: halfN); bi.initialize(repeating: 0, count: halfN)
        let cr = UnsafeMutablePointer<Float>.allocate(capacity: halfN); cr.initialize(repeating: 0, count: halfN)
        let ci = UnsafeMutablePointer<Float>.allocate(capacity: halfN); ci.initialize(repeating: 0, count: halfN)
        defer {
            ar.deallocate(); ai.deallocate()
            br.deallocate(); bi.deallocate()
            cr.deallocate(); ci.deallocate()
        }

        var splitA = DSPSplitComplex(realp: ar, imagp: ai)
        var splitB = DSPSplitComplex(realp: br, imagp: bi)
        var splitC = DSPSplitComplex(realp: cr, imagp: ci)

        padA.withUnsafeBytes { raw in
            let ptr = raw.bindMemory(to: DSPComplex.self).baseAddress!
            vDSP_ctoz(ptr, 2, &splitA, 1, vDSP_Length(halfN))
        }
        padB.withUnsafeBytes { raw in
            let ptr = raw.bindMemory(to: DSPComplex.self).baseAddress!
            vDSP_ctoz(ptr, 2, &splitB, 1, vDSP_Length(halfN))
        }

        vDSP_fft_zrip(setup, &splitA, 1, log2n, FFTDirection(kFFTDirection_Forward))
        vDSP_fft_zrip(setup, &splitB, 1, log2n, FFTDirection(kFFTDirection_Forward))
        combine(ar, ai, br, bi, cr, ci, halfN, n)
        vDSP_fft_zrip(setup, &splitC, 1, log2n, FFTDirection(kFFTDirection_Inverse))

        var out = [Float](repeating: 0, count: n)
        out.withUnsafeMutableBytes { raw in
            let ptr = raw.bindMemory(to: DSPComplex.self).baseAddress!
            vDSP_ztoc(&splitC, 1, ptr, 2, vDSP_Length(halfN))
        }
        return (out, n)
    }

    private static func fftCrossCorrelationRaw(a: [Float], b: [Float]) throws -> (cc: [Float], n: Int) {
        var (out, n) = try withCrossSpectrumFFT(a: a, b: b) { ar, ai, br, bi, cr, ci, halfN, _ in
            // Bin 0 packs DC (realp[0]) and Nyquist (imagp[0]) as two real scalars.
            cr[0] = ar[0] * br[0]
            ci[0] = ai[0] * bi[0]
            for k in 1..<halfN {
                cr[k] = ar[k] * br[k] + ai[k] * bi[k]
                ci[k] = ar[k] * bi[k] - ai[k] * br[k]
            }
        }
        // vDSP forward+inverse scale is 2 * N.
        var scale = Float(1.0 / (2.0 * Double(n)))
        vDSP_vsmul(out, 1, &scale, &out, 1, vDSP_Length(n))
        return (out, n)
    }

    private static func correlate1D(a: [Float], b: [Float], sampleRate: Double, minSeparationSeconds: Double) throws -> (lagSeconds: Double, peak: Double, ratio: Double) {
        let (a0, normA) = zeroMeanNormalized(a)
        let (b0, normB) = zeroMeanNormalized(b)
        let (cc, n) = try fftCrossCorrelationRaw(a: a0, b: b0)
        let denom = Double(normA) * Double(normB)

        // Valid lags: -(a.count - 1) ... (b.count - 1)
        let minLag = -(a.count - 1)
        let maxLag = b.count - 1
        var bestLag = 0
        var bestVal = -Double.infinity
        for lag in minLag...maxLag {
            let idx = lag >= 0 ? lag : n + lag
            let val = Double(cc[idx]) / denom
            if val > bestVal {
                bestVal = val
                bestLag = lag
            }
        }
        let sepFrames = Int(minSeparationSeconds * sampleRate)
        var secondVal = 0.0
        for lag in minLag...maxLag where abs(lag - bestLag) > sepFrames {
            let idx = lag >= 0 ? lag : n + lag
            let val = Double(cc[idx]) / denom
            if val > secondVal { secondVal = val }
        }
        return (Double(bestLag) / sampleRate, bestVal, bestVal / max(secondVal, 1e-6))
    }

    private static func correlateWindowed(a: [Float], b: [Float], rate: Double, centerLagSeconds: Double, searchRadiusSeconds: Double, minSeparationSeconds: Double) throws -> (lagSeconds: Double, peak: Double, ratio: Double) {
        let (a0, normA) = zeroMeanNormalized(a)
        let (b0, normB) = zeroMeanNormalized(b)
        let (cc, n) = try fftCrossCorrelationRaw(a: a0, b: b0)
        let denom = Double(normA) * Double(normB)

        let centerLag = Int((centerLagSeconds * rate).rounded())
        let radius = Int((searchRadiusSeconds * rate).rounded())
        let lo = max(-(a.count - 1), centerLag - radius)
        let hi = min(b.count - 1, centerLag + radius)
        guard lo <= hi else { return (centerLagSeconds, 0, 0) }

        var bestLag = lo
        var bestVal = -Double.infinity
        for lag in lo...hi {
            let idx = lag >= 0 ? lag : n + lag
            let val = Double(cc[idx]) / denom
            if val > bestVal { bestVal = val; bestLag = lag }
        }
        let sepFrames = Int(minSeparationSeconds * rate)
        var secondVal = 0.0
        for lag in lo...hi where abs(lag - bestLag) > sepFrames {
            let idx = lag >= 0 ? lag : n + lag
            let val = Double(cc[idx]) / denom
            if val > secondVal { secondVal = val }
        }
        return (Double(bestLag) / rate, bestVal, bestVal / max(secondVal, 1e-6))
    }

    private static func gccPhatWindowed(
        a: [Float],
        b: [Float],
        sampleRate: Double,
        centerLagSeconds: Double,
        searchRadiusSeconds: Double,
        minBandHz: Double,
        maxBandHz: Double
    ) throws -> (lagSeconds: Double, peak: Double, ratio: Double) {
        var activeBins = 0
        let (out, n) = try withCrossSpectrumFFT(a: a, b: b) { ar, ai, br, bi, cr, ci, halfN, fftN in
            cr[0] = 0
            ci[0] = 0
            let df = sampleRate / Double(fftN)
            for k in 1..<halfN {
                let freq = Double(k) * df
                if freq < minBandHz || freq > maxBandHz {
                    cr[k] = 0
                    ci[k] = 0
                    continue
                }
                let rr = ar[k] * br[k] + ai[k] * bi[k]
                let ri = ar[k] * bi[k] - ai[k] * br[k]
                let mag = sqrt(rr * rr + ri * ri) + 1e-9
                cr[k] = rr / mag
                ci[k] = ri / mag
                activeBins += 1
            }
        }

        let norm = Double(max(1, activeBins)) * 4.0
        let centerLag = Int((centerLagSeconds * sampleRate).rounded())
        let radius = Int((searchRadiusSeconds * sampleRate).rounded())
        let lo = max(-(a.count - 1), centerLag - radius)
        let hi = min(b.count - 1, centerLag + radius)
        guard lo <= hi else { return (centerLagSeconds, 0, 0) }

        var bestLag = lo
        var bestVal = -Double.infinity
        for lag in lo...hi {
            let idx = lag >= 0 ? lag : n + lag
            let val = Double(out[idx]) / norm
            if val > bestVal { bestVal = val; bestLag = lag }
        }
        let sepSamples = Int(0.005 * sampleRate) // 5 ms
        var secondVal = 0.0
        for lag in lo...hi where abs(lag - bestLag) > sepSamples {
            let idx = lag >= 0 ? lag : n + lag
            let val = Double(out[idx]) / norm
            if val > secondVal { secondVal = val }
        }
        return (Double(bestLag) / sampleRate, bestVal, bestVal / max(secondVal, 1e-6))
    }

    private static func theilSenSlope(points: [(x: Double, y: Double)]) -> Double {
        var slopes = [Double]()
        for i in 0..<points.count {
            for j in (i + 1)..<points.count {
                let dx = points[j].x - points[i].x
                if abs(dx) > 1.0 {
                    slopes.append((points[j].y - points[i].y) / dx)
                }
            }
        }
        guard !slopes.isEmpty else { return 0 }
        slopes.sort()
        return slopes[slopes.count / 2]
    }
}
