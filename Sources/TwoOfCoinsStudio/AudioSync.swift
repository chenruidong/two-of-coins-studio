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
        } else if method == "auto" {
            guard tracks.count >= 2 else {
                throw StudioError.message("Multi-speaker sync requires at least two speaker tracks.")
            }
            let searchWindow = (payload["searchWindowSeconds"] as? NSNumber)?.doubleValue ?? 600.0
            return try alignAuto(tracks: tracks, searchWindowSeconds: searchWindow, progress: progress)
        } else if method == "room" {
            guard tracks.count >= 2 else {
                throw StudioError.message("Multi-speaker sync requires at least two speaker tracks.")
            }
            let anchor = tracks[0]
            let others = Array(tracks.dropFirst())
            var res = try alignByReferenceImpl(
                reference: anchor,
                tracks: others,
                precomputedEnvelopes: [:],
                minDriftSpanSeconds: 20.0,
                maxWindows: 9,
                progress: progress
            )
            let refOff = (res["referenceOffset"] as? Double) ?? 0.0
            var allAligns = (res["alignments"] as? [[String: Any]]) ?? []
            allAligns.insert([
                "sourceId": anchor.id,
                "name": anchor.name,
                "rawOffset": 0.0,
                "coarseOffset": 0.0,
                "syncOffset": refOff,
                "referenceOffset": refOff,
                "confidence": 10.0
            ], at: 0)
            res["method"] = "room"
            res["alignments"] = allAligns
            return res
        } else {
            throw StudioError.message("Unsupported sync method.")
        }
    }

    // MARK: - Path 0: Auto-Detect Zoom Combined Reference or Fall Back to Clap

    private static func zoomFilenameScore(_ name: String) -> Double {
        let lower = name.lowercased()
        let base = (lower as NSString).deletingPathExtension
        let strongPatterns = [
            "(?:^|[^a-z0-9])zoom(?:[^a-z0-9]|$)",
            "zoom[\\s_-]?\\d",
            "^gmt\\d{8}[-_]\\d{6}",
            "^audio\\d{8,}"
        ]
        let secondaryPatterns = [
            "(?:^|[^a-z0-9])(combined|reference|ref|mix|master)(?:[^a-z0-9]|$)",
            "合轨|混合|参考|会议"
        ]
        var score = 0.0
        for pat in strongPatterns {
            if base.range(of: pat, options: .regularExpression) != nil || lower.range(of: pat, options: .regularExpression) != nil {
                score = 3.0
                break
            }
        }
        if score == 0.0 {
            for pat in secondaryPatterns {
                if base.range(of: pat, options: .regularExpression) != nil || lower.range(of: pat, options: .regularExpression) != nil {
                    score = 2.0
                    break
                }
            }
        }
        if score > 0.0 && (lower.hasSuffix(".m4a") || lower.hasSuffix(".mp4")) {
            score += 0.25
        }
        return score
    }

    static func alignAuto(
        tracks: [TrackInput],
        searchWindowSeconds: Double = 600.0,
        progress: ((String, Double) -> Void)? = nil
    ) throws -> [String: Any] {
        guard tracks.count >= 2 else {
            throw StudioError.message("Multi-speaker sync requires at least two speaker tracks.")
        }
        if tracks.count == 2 {
            var res = try alignByClap(tracks: tracks, searchWindowSeconds: searchWindowSeconds, progress: progress)
            res["detectedMethod"] = "clap"
            res["zoomDetection"] = "none"
            return res
        }

        // Stage 1: Filename detection when >= 3 tracks are provided
        var bestFilenameIdx: Int? = nil
        var bestFilenameScore = 0.0
        var filenameTied = false
        for (idx, t) in tracks.enumerated() {
            let sc = zoomFilenameScore(t.name)
            if sc <= 0 { continue }
            if sc > bestFilenameScore + 1e-6 {
                bestFilenameIdx = idx
                bestFilenameScore = sc
                filenameTied = false
            } else if abs(sc - bestFilenameScore) <= 1e-6 {
                filenameTied = true
            }
        }
        if let refIdx = bestFilenameIdx, !filenameTied {
            let ref = tracks[refIdx]
            let speakers = tracks.enumerated().filter { $0.offset != refIdx }.map(\.element)
            var res = try alignByReference(reference: ref, tracks: speakers, progress: progress)
            res["detectedMethod"] = "zoom"
            res["referenceName"] = ref.name
            res["zoomDetection"] = "filename"
            return res
        }

        // Stage 2: Acoustic Zoom combined-track detection (superset active coverage + fine waveform/envelope verification)
        progress?("Detecting Zoom combined track…", 0.05)
        var envelopes = [EnvelopeData]()
        var envById = [String: EnvelopeData]()
        envelopes.reserveCapacity(tracks.count)
        for (idx, t) in tracks.enumerated() {
            progress?("Analyzing \(t.name)…", 0.05 + 0.15 * Double(idx) / Double(tracks.count))
            let env = try extractEnvelope(url: URL(fileURLWithPath: t.path), channelIndex: t.channelIndex, sampleRate: 8000.0, hop: 80)
            envelopes.append(env)
            envById[t.id] = env
        }

        let n = tracks.count
        let masks = envelopes.map { activeEnvelopeMask(rms: $0.rms) }
        // lagFromTo[a][b] = t_b - t_a
        var lagFromTo = Array(repeating: Array(repeating: 0.0, count: n), count: n)
        for i in 0..<n {
            for j in (i + 1)..<n {
                let c = try correlate1D(a: envelopes[i].logRms, b: envelopes[j].logRms, sampleRate: 100.0, minSeparationSeconds: 5.0)
                lagFromTo[i][j] = c.lagSeconds
                lagFromTo[j][i] = -c.lagSeconds
            }
        }

        struct ZoomCandidate {
            let idx: Int
            let minContains: Double
            let meanContains: Double
            let minAsymmetry: Double
            let meanAsymmetry: Double
        }

        var candidates = [ZoomCandidate]()
        for i in 0..<n {
            var minC = Double.infinity
            var sumC = 0.0
            var minAsym = Double.infinity
            var sumAsym = 0.0
            var validOverlap = true
            for j in 0..<n where j != i {
                let stats = containmentStats(
                    spkMask: masks[j],
                    refMask: masks[i],
                    coarseOffsetSeconds: lagFromTo[j][i],
                    rate: 100.0
                )
                if stats.overlapSeconds < 4.0 {
                    validOverlap = false
                    break
                }
                let asym = stats.spkInRef - stats.refInSpk
                minC = min(minC, stats.spkInRef)
                sumC += stats.spkInRef
                minAsym = min(minAsym, asym)
                sumAsym += asym
            }
            guard validOverlap else { continue }
            let meanC = sumC / Double(n - 1)
            let meanAsym = sumAsym / Double(n - 1)
            // A Zoom combined track contains every speaker's active speech AND has extra speech from the other speaker(s).
            if minC >= 0.50 && meanAsym >= 0.08 && minAsym >= -0.05 {
                candidates.append(ZoomCandidate(
                    idx: i,
                    minContains: minC,
                    meanContains: meanC,
                    minAsymmetry: minAsym,
                    meanAsymmetry: meanAsym
                ))
            }
        }
        candidates.sort { a, b in
            let sa = a.minContains + a.meanAsymmetry
            let sb = b.minContains + b.meanAsymmetry
            return sa > sb
        }

        // Verify top superset candidate(s) with fine 1 ms envelope + 200-3400 Hz GCC-PHAT against every other track
        var verifiedBest: (idx: Int, score: Double)? = nil
        for cand in candidates.prefix(2) {
            progress?("Verifying \(tracks[cand.idx].name)…", 0.22)
            var allMatched = true
            var minScore = Double.infinity
            for j in 0..<n where j != cand.idx {
                let v = try verifyReferenceAcousticMatch(
                    reference: tracks[cand.idx],
                    refEnv: envelopes[cand.idx],
                    track: tracks[j],
                    spkEnv: envelopes[j],
                    coarseOffset: lagFromTo[j][cand.idx]
                )
                if !v.matched {
                    allMatched = false
                    break
                }
                minScore = min(minScore, v.score)
            }
            if allMatched {
                let totalScore = minScore + cand.meanAsymmetry * 2.0
                if verifiedBest == nil || totalScore > verifiedBest!.score {
                    verifiedBest = (cand.idx, totalScore)
                }
            }
        }

        if let best = verifiedBest {
            let ref = tracks[best.idx]
            let speakers = tracks.enumerated().filter { $0.offset != best.idx }.map(\.element)
            var res = try alignByReferenceImpl(
                reference: ref,
                tracks: speakers,
                precomputedEnvelopes: envById,
                progress: { msg, p in progress?(msg, 0.25 + 0.75 * p) }
            )
            res["detectedMethod"] = "zoom"
            res["referenceName"] = ref.name
            res["zoomDetection"] = "acoustic"
            return res
        }

        var res = try alignByClap(
            tracks: tracks,
            searchWindowSeconds: searchWindowSeconds,
            progress: { msg, p in progress?(msg, 0.25 + 0.75 * p) }
        )
        res["detectedMethod"] = "clap"
        res["zoomDetection"] = "none"
        return res
    }

    private static func activeEnvelopeMask(rms: [Float]) -> [Bool] {
        guard !rms.isEmpty else { return [] }
        let maxRms = rms.max() ?? 0
        guard maxRms > 1e-4 else { return [Bool](repeating: false, count: rms.count) }
        let floorCut = max(Float(0.001), maxRms * 0.02)
        let activeVals = rms.filter { $0 >= floorCut }.sorted()
        guard !activeVals.isEmpty else { return [Bool](repeating: false, count: rms.count) }
        let p90 = activeVals[min(activeVals.count - 1, Int(Double(activeVals.count) * 0.90))]
        let threshold = max(Float(0.002), p90 * 0.20)
        return rms.map { $0 >= threshold }
    }

    private static func containmentStats(
        spkMask: [Bool],
        refMask: [Bool],
        coarseOffsetSeconds: Double,
        rate: Double
    ) -> (spkInRef: Double, refInSpk: Double, overlapSeconds: Double) {
        let lagFrames = Int((coarseOffsetSeconds * rate).rounded()) // refIdx = spkIdx + lagFrames
        let spkStart = max(0, -lagFrames)
        let spkEnd = min(spkMask.count, refMask.count - lagFrames)
        let overlapFrames = spkEnd - spkStart
        guard overlapFrames > 0 else { return (0, 0, 0) }

        var refPrefix = [Int](repeating: 0, count: refMask.count + 1)
        for i in 0..<refMask.count { refPrefix[i + 1] = refPrefix[i] + (refMask[i] ? 1 : 0) }
        var spkPrefix = [Int](repeating: 0, count: spkMask.count + 1)
        for i in 0..<spkMask.count { spkPrefix[i + 1] = spkPrefix[i] + (spkMask[i] ? 1 : 0) }

        let tol = Int((0.15 * rate).rounded()) // ±150 ms tolerance around coarse lag
        var spkActive = 0
        var spkInRef = 0
        var refActive = 0
        var refInSpk = 0
        for sIdx in spkStart..<spkEnd {
            let rIdx = sIdx + lagFrames
            if spkMask[sIdx] {
                spkActive += 1
                let lo = max(0, rIdx - tol)
                let hi = min(refMask.count, rIdx + tol + 1)
                if refPrefix[hi] - refPrefix[lo] > 0 { spkInRef += 1 }
            }
            if refMask[rIdx] {
                refActive += 1
                let lo = max(0, sIdx - tol)
                let hi = min(spkMask.count, sIdx + tol + 1)
                if spkPrefix[hi] - spkPrefix[lo] > 0 { refInSpk += 1 }
            }
        }
        let sInR = spkActive > 0 ? Double(spkInRef) / Double(spkActive) : 0.0
        let rInS = refActive > 0 ? Double(refInSpk) / Double(refActive) : 0.0
        return (sInR, rInS, Double(overlapFrames) / rate)
    }

    private static func verifyReferenceAcousticMatch(
        reference: TrackInput,
        refEnv: EnvelopeData,
        track: TrackInput,
        spkEnv: EnvelopeData,
        coarseOffset: Double
    ) throws -> (matched: Bool, score: Double) {
        let overlapStart = max(0.0, -coarseOffset)
        let overlapEnd = min(spkEnv.duration, refEnv.duration - coarseOffset)
        let overlapDur = overlapEnd - overlapStart
        guard overlapDur >= 4.0 else { return (false, 0) }

        let wSec = min(15.0, max(4.0, overlapDur * 0.4))
        // Prefer active windows in the first 15 minutes of overlap to keep detection fast on long podcasts
        let fastEnd = min(overlapEnd, overlapStart + 900.0)
        var candidates = selectActiveWindows(rms: spkEnv.rms, startSec: overlapStart, endSec: fastEnd, windowSec: wSec, maxWindows: 3)
        if candidates.isEmpty && fastEnd < overlapEnd {
            candidates = selectActiveWindows(rms: spkEnv.rms, startSec: overlapStart, endSec: overlapEnd, windowSec: wSec, maxWindows: 3)
        }
        let spkRequests = candidates.compactMap { wStart -> (start: Double, duration: Double)? in
            let wDur = min(wSec, overlapEnd - wStart)
            return wDur >= 3.0 ? (wStart, wDur) : nil
        }
        guard !spkRequests.isEmpty else { return (false, 0) }

        let refRequests = spkRequests.map { req -> (start: Double, duration: Double) in
            let rStart = max(0.0, req.start + coarseOffset - 2.0)
            let rEnd = min(refEnv.duration, req.start + coarseOffset + req.duration + 2.0)
            return (rStart, max(0.0, rEnd - rStart))
        }
        let spkWindows = try extractLinearWindows(url: URL(fileURLWithPath: track.path), channelIndex: track.channelIndex, windows: spkRequests, sampleRate: 8000.0)
        let refWindows = try extractLinearWindows(url: URL(fileURLWithPath: reference.path), channelIndex: reference.channelIndex, windows: refRequests, sampleRate: 8000.0)

        var matchedCount = 0
        var bestScore = 0.0
        for i in spkRequests.indices {
            let spkPCM = spkWindows[i]
            let refPCM = refWindows[i]
            if spkPCM.samples.count < 4000 || refPCM.samples.count < 4000 { continue }

            let spkFineEnv = logRmsEnvelope(samples: spkPCM.samples, hop: 8) // 1 ms
            let refFineEnv = logRmsEnvelope(samples: refPCM.samples, hop: 8)
            let expectedEnvLag = (spkPCM.actualStart + coarseOffset) - refPCM.actualStart
            let envCorr = try correlateWindowed(
                a: spkFineEnv,
                b: refFineEnv,
                rate: 1000.0,
                centerLagSeconds: expectedEnvLag,
                searchRadiusSeconds: 1.5,
                minSeparationSeconds: 0.40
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
            let lagAgreement = abs(gccOffset - envOffset) <= 0.025
            if gcc.ratio >= 2.2 {
                matchedCount += 1
                bestScore = max(bestScore, gcc.ratio)
            } else if gcc.ratio >= 1.45 && lagAgreement && envCorr.ratio >= 1.35 {
                matchedCount += 1
                bestScore = max(bestScore, max(gcc.ratio, envCorr.ratio))
            } else if envCorr.ratio >= 1.50 && envCorr.peak >= 0.45 {
                matchedCount += 1
                bestScore = max(bestScore, envCorr.ratio)
            }
        }
        return (matchedCount >= 1, bestScore)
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
        return try alignByReferenceImpl(reference: reference, tracks: tracks, precomputedEnvelopes: [:], progress: progress)
    }

    private static func alignByReferenceImpl(
        reference: TrackInput,
        tracks: [TrackInput],
        precomputedEnvelopes: [String: EnvelopeData],
        minDriftSpanSeconds: Double = 300.0,
        maxWindows: Int = 7,
        progress: ((String, Double) -> Void)? = nil
    ) throws -> [String: Any] {
        let totalSteps = Double(tracks.count * 2 + 1)
        progress?("Analyzing reference \(reference.name)…", 0.0)
        let refEnv: EnvelopeData
        if let cached = precomputedEnvelopes[reference.id] {
            refEnv = cached
        } else {
            refEnv = try extractEnvelope(url: URL(fileURLWithPath: reference.path), channelIndex: reference.channelIndex, sampleRate: 8000.0, hop: 80) // 100 Hz
        }

        var rawResults = [(track: TrackInput, rawOffset: Double, interceptOffset: Double?, coarseOffset: Double, confidence: Double, driftPpm: Double?, driftSeconds: Double?, windows: [[String: Any]])]()
        for (idx, track) in tracks.enumerated() {
            let baseProgress = Double(1 + idx * 2) / totalSteps
            progress?("Coarse aligning \(track.name)…", baseProgress)
            let url = URL(fileURLWithPath: track.path)
            let spkEnv: EnvelopeData
            if let cached = precomputedEnvelopes[track.id] {
                spkEnv = cached
            } else {
                spkEnv = try extractEnvelope(url: url, channelIndex: track.channelIndex, sampleRate: 8000.0, hop: 80)
            }
            let coarse = try correlate1D(a: spkEnv.logRms, b: refEnv.logRms, sampleRate: 100.0, minSeparationSeconds: 5.0)
            let coarseOffset = coarse.lagSeconds // ref_t - spk_t

            progress?("Refining alignment for \(track.name)…", (Double(2 + idx * 2)) / totalSteps)
            let overlapStart = max(0.0, -coarseOffset)
            let overlapEnd = min(spkEnv.duration, refEnv.duration - coarseOffset)
            var acceptedOffsets = [(center: Double, offset: Double, method: String, ratio: Double)]()
            var windowReports = [[String: Any]]()

            if overlapEnd - overlapStart >= 6.0 {
                let wSec = min(30.0, max(4.0, (overlapEnd - overlapStart) / Double(max(3, maxWindows))))
                let candidates = selectActiveWindows(rms: spkEnv.rms, startSec: overlapStart, endSec: overlapEnd, windowSec: wSec, maxWindows: maxWindows)
                let refURL = URL(fileURLWithPath: reference.path)
                let spkRequests = candidates.compactMap { wStart -> (start: Double, duration: Double)? in
                    let wDur = min(wSec, overlapEnd - wStart)
                    return wDur >= 3.5 ? (wStart, wDur) : nil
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
            var interceptOffset: Double? = nil
            if acceptedOffsets.count >= 3 {
                let span = (acceptedOffsets.map(\.center).max() ?? 0) - (acceptedOffsets.map(\.center).min() ?? 0)
                if span >= minDriftSpanSeconds {
                    let slope = theilSenSlope(points: acceptedOffsets.map { ($0.center, $0.offset) })
                    driftPpm = slope * 1_000_000.0
                    driftSeconds = slope * max(0, overlapEnd - overlapStart)
                    let intercepts = acceptedOffsets.map { $0.offset - slope * $0.center }.sorted()
                    interceptOffset = intercepts[intercepts.count / 2]
                }
            }
            rawResults.append((track, finalOffset, interceptOffset, coarseOffset, confidence, driftPpm, driftSeconds, windowReports))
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
            if let intercept = r.interceptOffset { dict["interceptOffset"] = intercept }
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

    // MARK: - Path 3: Multi-Device Room Sync + Clock Drift Compensation

    struct RoomPairAlignment {
        let rawOffset: Double           // anchor_t - companion_t (at t=0 after drift correction if applied)
        let anchorSyncOffset: Double    // >= 0 timeline offset for anchor device
        let companionSyncOffset: Double // >= 0 timeline offset for companion device
        let confidence: Double
        let driftPpm: Double?
        let driftSeconds: Double?
        let driftCorrected: Bool
        let alignedCompanionURL: URL
    }

    /// Aligns a companion room-mic recording (e.g., iPhone stereo WAV) against an anchor room-mic
    /// recording (e.g., iPad stereo WAV) using acoustic envelope + multi-window GCC-PHAT correlation.
    /// When significant linear clock drift is measured across the recording, resamples the companion
    /// WAV into `driftCorrectedOutputURL` so both L & R channels stay phase-locked from start to finish.
    static func alignRoomDevicePair(
        anchorURL: URL,
        companionURL: URL,
        driftCorrectedOutputURL: URL? = nil,
        minDriftPpmForResample: Double = 5.0,
        minDriftSecondsForResample: Double = 0.015,
        progress: ((String, Double) -> Void)? = nil
    ) throws -> RoomPairAlignment {
        let res = try alignByReferenceImpl(
            reference: TrackInput(id: "anchor", name: anchorURL.lastPathComponent, path: anchorURL.path),
            tracks: [TrackInput(id: "companion", name: companionURL.lastPathComponent, path: companionURL.path)],
            precomputedEnvelopes: [:],
            minDriftSpanSeconds: 20.0,
            maxWindows: 9,
            progress: progress
        )
        let aligns = (res["alignments"] as? [[String: Any]]) ?? []
        let first = aligns.first ?? [:]
        let medianOffset = (first["rawOffset"] as? Double) ?? 0.0
        let interceptOffset = first["interceptOffset"] as? Double
        let confidence = (first["confidence"] as? Double) ?? 0.0
        let driftPpm = first["driftPpm"] as? Double
        let driftSeconds = first["driftSeconds"] as? Double

        var finalOffset = medianOffset
        var alignedURL = companionURL
        var corrected = false

        if let outURL = driftCorrectedOutputURL,
           let ppm = driftPpm, ppm.isFinite, abs(ppm) >= minDriftPpmForResample, abs(ppm) <= 500.0,
           let ds = driftSeconds, ds.isFinite, abs(ds) >= minDriftSecondsForResample {
            progress?("Compensating clock drift (\(String(format: "%+.1f", ppm)) ppm)…", 0.92)
            try resampleForClockDrift(inputURL: companionURL, outputURL: outURL, driftPpm: ppm)
            alignedURL = outURL
            corrected = true
            if let interceptOffset, interceptOffset.isFinite {
                finalOffset = interceptOffset
            }
        }

        let minOff = min(0.0, finalOffset)
        let anchorSync = max(0.0, -minOff)
        let companionSync = max(0.0, finalOffset - minOff)
        return RoomPairAlignment(
            rawOffset: finalOffset,
            anchorSyncOffset: anchorSync,
            companionSyncOffset: companionSync,
            confidence: confidence,
            driftPpm: driftPpm,
            driftSeconds: driftSeconds,
            driftCorrected: corrected,
            alignedCompanionURL: alignedURL
        )
    }

    /// Streaming multi-channel Catmull-Rom cubic PCM resampler that compensates linear clock drift
    /// (`driftPpm = slope * 1e6`, where `t_ref(t_in) = offset0 + t_in * (1 + slope)`).
    /// Preserves all channels (e.g., stereo L/R phase lock) using < 2 MB RAM even on multi-hour WAVs.
    static func resampleForClockDrift(inputURL: URL, outputURL: URL, driftPpm: Double) throws {
        guard driftPpm.isFinite, abs(driftPpm) <= 1000.0 else {
            throw StudioError.message("Invalid clock drift correction factor.")
        }
        let slope = driftPpm / 1_000_000.0
        let scale = 1.0 + slope // t_out = t_in * scale -> srcFrame = outFrame / scale
        guard scale > 0.99 && scale < 1.01 else {
            throw StudioError.message("Clock drift correction exceeds safe bounds.")
        }

        let asset = AVURLAsset(url: inputURL)
        guard let track = asset.tracks(withMediaType: .audio).first else {
            throw StudioError.message("Cannot read audio in \(inputURL.lastPathComponent).")
        }
        var nativeSR = 48_000.0
        var nativeChannels = 1
        if let desc = track.formatDescriptions.first {
            let fmt = desc as! CMAudioFormatDescription
            if let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(fmt)?.pointee {
                if asbd.mSampleRate > 0 { nativeSR = asbd.mSampleRate }
                if asbd.mChannelsPerFrame > 0 { nativeChannels = min(8, Int(asbd.mChannelsPerFrame)) }
            }
        }
        let sampleRate = UInt32(nativeSR.rounded())
        let channels = nativeChannels

        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: Double(sampleRate),
            AVNumberOfChannelsKey: channels,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false
        ])
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw StudioError.message("This audio format cannot be decoded.") }
        reader.add(output)
        guard reader.startReading() else { throw reader.error ?? StudioError.message("Could not read this audio file.") }

        let fm = FileManager.default
        try fm.createDirectory(at: outputURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let tempURL = outputURL.deletingLastPathComponent().appendingPathComponent(".\(UUID().uuidString).wav.tmp")
        defer { try? fm.removeItem(at: tempURL) }

        fm.createFile(atPath: tempURL.path, contents: AudioEngine.wavHeader(dataSize: 0, sampleRate: sampleRate, channels: UInt16(channels)))
        let handle = try FileHandle(forWritingTo: tempURL)
        defer { try? handle.close() }
        try handle.seekToEnd()

        var buffer = [Float]() // interleaved float samples starting at `bufferStartFrame`
        var bufferStartFrame: Int64 = 0
        var outFrame: Int64 = 0
        var totalOutputBytes: Int64 = 0
        var pcmChunk = Data()
        pcmChunk.reserveCapacity(65_536)

        @inline(__always)
        func sampleAt(_ frameIdx: Int64, channel ch: Int, maxFrame: Int64) -> Float {
            let clamped = max(bufferStartFrame, min(maxFrame - 1, frameIdx))
            let local = Int(clamped - bufferStartFrame)
            return buffer[local * channels + ch]
        }

        func drainAvailable(eof: Bool) throws {
            let bufferedFrames = Int64(buffer.count / channels)
            let availableEndFrame = bufferStartFrame + bufferedFrames
            guard bufferedFrames > 0 else { return }
            let safeLimit: Double = eof ? Double(availableEndFrame - 1) : Double(availableEndFrame - 3)
            let invScale = 1.0 / scale

            while true {
                let srcPos = Double(outFrame) * invScale
                if eof {
                    if srcPos > Double(availableEndFrame - 1) + 1e-6 { break }
                } else {
                    if srcPos > safeLimit { break }
                }
                let i1 = Int64(floor(srcPos))
                let t = Float(srcPos - Double(i1))
                let t2 = t * t
                let t3 = t2 * t
                for ch in 0..<channels {
                    let y0 = sampleAt(i1 - 1, channel: ch, maxFrame: availableEndFrame)
                    let y1 = sampleAt(i1, channel: ch, maxFrame: availableEndFrame)
                    let y2 = sampleAt(i1 + 1, channel: ch, maxFrame: availableEndFrame)
                    let y3 = sampleAt(i1 + 2, channel: ch, maxFrame: availableEndFrame)
                    // Catmull-Rom cubic interpolation
                    let a0 = -0.5 * y0 + 1.5 * y1 - 1.5 * y2 + 0.5 * y3
                    let a1 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3
                    let a2 = -0.5 * y0 + 0.5 * y2
                    let a3 = y1
                    let val = ((a0 * t3) + (a1 * t2) + (a2 * t) + a3)
                    let clamped = max(-1.0, min(1.0, val.isFinite ? val : 0.0))
                    var s16 = Int16((clamped * 32_767.0).rounded()).littleEndian
                    withUnsafeBytes(of: &s16) { pcmChunk.append(contentsOf: $0) }
                }
                outFrame += 1
                if pcmChunk.count >= 65_536 {
                    try handle.write(contentsOf: pcmChunk)
                    totalOutputBytes += Int64(pcmChunk.count)
                    pcmChunk.removeAll(keepingCapacity: true)
                }
            }

            if !eof {
                let nextNeeded = Int64(floor(Double(outFrame) * invScale)) - 2
                let dropFrames = max(0, nextNeeded - bufferStartFrame)
                if dropFrames > 4096 && dropFrames < bufferedFrames {
                    buffer.removeFirst(Int(dropFrames) * channels)
                    bufferStartFrame += dropFrames
                }
            }
        }

        while let sample = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
            let frames = CMSampleBufferGetNumSamples(sample)
            var pointer: UnsafeMutablePointer<Int8>?
            var totalLength = 0
            guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLength, dataPointerOut: &pointer) == kCMBlockBufferNoErr,
                  let pointer else { continue }
            let safeFloats = min(frames * channels, totalLength / 4)
            pointer.withMemoryRebound(to: Float.self, capacity: safeFloats) { ptr in
                buffer.append(contentsOf: UnsafeBufferPointer(start: ptr, count: safeFloats))
            }
            try drainAvailable(eof: false)
        }
        if reader.status == .failed {
            throw reader.error ?? StudioError.message("Audio decoding failed.")
        }
        try drainAvailable(eof: true)
        if !pcmChunk.isEmpty {
            try handle.write(contentsOf: pcmChunk)
            totalOutputBytes += Int64(pcmChunk.count)
            pcmChunk.removeAll()
        }
        guard totalOutputBytes <= Int64(UInt32.max - 44) else {
            throw StudioError.message("Resampled audio exceeds the 4 GB WAV limit.")
        }
        try handle.seek(toFileOffset: 0)
        try handle.write(contentsOf: AudioEngine.wavHeader(dataSize: UInt32(totalOutputBytes), sampleRate: sampleRate, channels: UInt16(channels)))
        try handle.close()

        if fm.fileExists(atPath: outputURL.path) {
            _ = try fm.replaceItemAt(outputURL, withItemAt: tempURL)
        } else {
            try fm.moveItem(at: tempURL, to: outputURL)
        }
        var mutableOut = outputURL
        var vals = URLResourceValues()
        vals.isExcludedFromBackup = true
        try? mutableOut.setResourceValues(vals)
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
