import Foundation
import AVFoundation
import Accelerate

/// Non-destructive streaming audio preprocessor:
/// 1. 80 Hz high-pass filter + STFT Ephraim-Malah Wiener spectral denoiser.
/// 2. EBU R128-style two-stage gated speech loudness measurement & cross-speaker equalization.
/// 3. Soft-knee peak limiter + 100 Hz waveform peak extraction + zero-latency WAV output.
enum AudioPreprocess {
    struct SourceInput {
        let id: String
        let name: String
        let path: String
        let role: String
        let channelIndex: Int?

        init(id: String, name: String, path: String, role: String, channelIndex: Int? = nil) {
            self.id = id
            self.name = name
            self.path = path
            self.role = role
            self.channelIndex = channelIndex
        }
    }

    struct Options {
        let denoise: Bool
        let denoiseStrength: Double
        let highPassHz: Double
        let equalizeLoudness: Bool
        let targetLufs: Double
    }

    private struct BiquadHPF {
        private let b0: Float
        private let b1: Float
        private let b2: Float
        private let a1: Float
        private let a2: Float
        private var z1: Float = 0
        private var z2: Float = 0

        init(sampleRate: Double, cutoffHz: Double) {
            if cutoffHz <= 0 || cutoffHz >= sampleRate * 0.45 {
                b0 = 1; b1 = 0; b2 = 0; a1 = 0; a2 = 0
                return
            }
            let omega = 2.0 * Double.pi * cutoffHz / sampleRate
            let sn = sin(omega)
            let cs = cos(omega)
            let q = 1.0 / sqrt(2.0)
            let alpha = sn / (2.0 * q)
            let a0 = 1.0 + alpha
            b0 = Float(((1.0 + cs) / 2.0) / a0)
            b1 = Float((-(1.0 + cs)) / a0)
            b2 = Float(((1.0 + cs) / 2.0) / a0)
            a1 = Float((-2.0 * cs) / a0)
            a2 = Float((1.0 - alpha) / a0)
        }

        mutating func process(_ x: Float) -> Float {
            let y = b0 * x + z1
            z1 = b1 * x - a1 * y + z2
            z2 = b2 * x - a2 * y
            return y
        }
    }

    private struct PeakLimiter {
        private let threshold: Float = 0.7079458 // -3 dBFS
        private let ceiling: Float = 0.8912509   // -1 dBFS
        private let attackCoeff: Float
        private let releaseCoeff: Float
        private var envelope: Float = 0

        init(sampleRate: Double) {
            attackCoeff = exp(-1.0 / Float(max(1.0, 0.001 * sampleRate)))
            releaseCoeff = exp(-1.0 / Float(max(1.0, 0.050 * sampleRate)))
        }

        mutating func process(_ x: Float) -> (sample: Float, reductionDb: Double) {
            let ax = abs(x)
            if ax > envelope {
                envelope = attackCoeff * envelope + (1 - attackCoeff) * ax
            } else {
                envelope = releaseCoeff * envelope + (1 - releaseCoeff) * ax
            }
            var gain: Float = 1
            if envelope > threshold {
                // Softly compress excess above threshold toward ceiling
                let excess = envelope - threshold
                let maxExcess = ceiling - threshold
                let compressed = threshold + maxExcess * tanh(excess / max(maxExcess, 1e-4))
                gain = compressed / max(envelope, 1e-6)
            }
            let out = max(-0.99, min(0.99, x * gain))
            let redDb = gain < 1 ? Double(-20.0 * log10(max(gain, 1e-4))) : 0.0
            return (out, redDb)
        }
    }

    private struct AnalysisResult {
        let sampleRate: Double
        let channels: Int
        let sourceChannels: Int
        let channelIndex: Int?
        let totalFrames: Int64
        let duration: Double
        let fftSize: Int
        let noisePSD: [Float]
        let noiseFloorDb: Double
        let measuredLufs: Double
        let speechDetected: Bool
    }

    static func handle(payload: [String: Any], progress: ((String, Double) -> Void)? = nil) throws -> [String: Any] {
        guard let rawSources = payload["sources"] as? [[String: Any]], !rawSources.isEmpty else {
            throw StudioError.message("Add audio sources before preprocessing.")
        }
        guard let outputDirPath = payload["outputDir"] as? String, !outputDirPath.isEmpty else {
            throw StudioError.message("Missing preprocessing output directory.")
        }
        let outputDir = URL(fileURLWithPath: outputDirPath, isDirectory: true)
        try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)

        let denoise = (payload["denoise"] as? Bool) ?? true
        let denoiseStrength = max(0.0, min(1.0, (payload["denoiseStrength"] as? NSNumber)?.doubleValue ?? 0.65))
        let highPassHz = max(0.0, min(300.0, (payload["highPassHz"] as? NSNumber)?.doubleValue ?? 80.0))
        let equalizeLoudness = (payload["equalizeLoudness"] as? Bool) ?? true
        let targetLufs = max(-36.0, min(-6.0, (payload["targetLufs"] as? NSNumber)?.doubleValue ?? -18.0))
        let options = Options(denoise: denoise, denoiseStrength: denoiseStrength, highPassHz: highPassHz, equalizeLoudness: equalizeLoudness, targetLufs: targetLufs)

        let sources = try rawSources.map { item -> SourceInput in
            guard let id = item["id"] as? String, !id.isEmpty,
                  let path = item["path"] as? String, !path.isEmpty else {
                throw StudioError.message("A source is missing its audio file path.")
            }
            let name = (item["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? URL(fileURLWithPath: path).lastPathComponent
            let role = (item["role"] as? String) ?? "speaker"
            let channelIndex: Int?
            if let rawCh = item["channelIndex"] as? NSNumber, CFGetTypeID(rawCh) != CFBooleanGetTypeID() {
                let val = rawCh.doubleValue
                guard val.isFinite, floor(val) == val, val >= 0, val <= 31 else {
                    throw StudioError.message("A source has an invalid channel index.")
                }
                channelIndex = Int(val)
            } else {
                channelIndex = nil
            }
            return SourceInput(id: id, name: name, path: path, role: role, channelIndex: channelIndex)
        }

        let totalSteps = Double(sources.count * 2)
        var analyses = [AnalysisResult]()
        analyses.reserveCapacity(sources.count)

        for (index, src) in sources.enumerated() {
            progress?("Analyzing \(src.name)…", Double(index) / totalSteps)
            let url = URL(fileURLWithPath: src.path)
            analyses.append(try analyzeSource(url: url, channelIndex: src.channelIndex, options: options))
        }

        var results = [[String: Any]]()
        results.reserveCapacity(sources.count)
        for (index, src) in sources.enumerated() {
            let analysis = analyses[index]
            let gainDb: Double
            if options.equalizeLoudness && analysis.speechDetected {
                gainDb = max(-18.0, min(24.0, options.targetLufs - analysis.measuredLufs))
            } else {
                gainDb = 0.0
            }
            let outURL = outputDir.appendingPathComponent("\(src.id).wav")
            progress?("Cleaning & leveling \(src.name)…", Double(sources.count + index) / totalSteps)
            let renderStats = try renderProcessedWAV(
                sourceURL: URL(fileURLWithPath: src.path),
                destinationURL: outURL,
                analysis: analysis,
                options: options,
                gainDb: gainDb
            )
            results.append([
                "sourceId": src.id,
                "processedPath": outURL.path,
                "measuredLufs": analysis.measuredLufs,
                "targetLufs": options.targetLufs,
                "appliedGainDb": gainDb,
                "noiseFloorDb": analysis.noiseFloorDb,
                "peakReductionDb": renderStats.peakReductionDb,
                "processedPeaks": renderStats.peaks
            ])
        }
        progress?("Audio preprocessing complete.", 1.0)
        return [
            "enabled": true,
            "denoise": options.denoise,
            "denoiseStrength": options.denoiseStrength,
            "highPassHz": options.highPassHz,
            "equalizeLoudness": options.equalizeLoudness,
            "targetLufs": options.targetLufs,
            "results": results
        ]
    }

    // MARK: - Pass 1: Streaming Noise Spectrum & Gated Speech Loudness

    private static func analyzeSource(url: URL, channelIndex: Int? = nil, options: Options) throws -> AnalysisResult {
        guard FileManager.default.fileExists(atPath: url.path) else {
            throw StudioError.message("Audio file not found: \(url.path)")
        }
        let asset = AVURLAsset(url: url)
        let duration = CMTimeGetSeconds(asset.duration)
        guard duration.isFinite, duration > 0, let track = asset.tracks(withMediaType: .audio).first else {
            throw StudioError.message("\(url.lastPathComponent) does not contain readable audio.")
        }

        let reader = try AVAssetReader(asset: asset)
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false
        ]
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: settings)
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw StudioError.message("This audio format cannot be decoded.") }
        reader.add(output)
        guard reader.startReading() else { throw reader.error ?? StudioError.message("Could not read this audio file.") }

        var sampleRate = 48_000.0
        var channels = 1
        var totalFrames: Int64 = 0
        var hpf: BiquadHPF?
        var fftSize = 1024
        var hop = 512
        var halfN = 512
        var log2n = vDSP_Length(10)
        var fftSetup: FFTSetup?
        var window = [Float]()

        var stftBuffer = [Float]()
        var frameEnergySamples = [(energy: Float, power: [Float])]()
        var blockEnergies = [Double]()
        var blockSumSq = 0.0
        var blockCount = 0
        var blockSize = 4800 // 100 ms

        defer { if let fftSetup { vDSP_destroy_fftsetup(fftSetup) } }

        func initFormat(sr: Double, ch: Int) throws {
            sampleRate = sr
            channels = max(1, ch)
            hpf = BiquadHPF(sampleRate: sr, cutoffHz: options.highPassHz > 0 ? options.highPassHz : 80.0)
            fftSize = sr > 24_000 ? 1024 : 512
            hop = fftSize / 2
            halfN = fftSize / 2
            log2n = vDSP_Length(round(log2(Double(fftSize))))
            guard let setup = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2)) else {
                throw StudioError.message("Could not initialize FFT for audio preprocessing.")
            }
            fftSetup = setup
            window = sqrtHannWindow(length: fftSize)
            stftBuffer = [Float](repeating: 0, count: hop) // zero pre-pad for zero-latency alignment
            blockSize = max(1, Int((sr * 0.1).rounded()))
        }

        while let sample = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sample),
                  let description = CMSampleBufferGetFormatDescription(sample),
                  let format = CMAudioFormatDescriptionGetStreamBasicDescription(description) else { continue }
            if hpf == nil {
                let fileCh = Int(format.pointee.mChannelsPerFrame)
                if let chIdx = channelIndex, chIdx < 0 || chIdx >= fileCh {
                    reader.cancelReading()
                    throw StudioError.message("This audio file does not contain channel \(chIdx + 1).")
                }
                try initFormat(sr: format.pointee.mSampleRate, ch: fileCh)
            }
            let ch = channels
            let frames = CMSampleBufferGetNumSamples(sample)
            var pointer: UnsafeMutablePointer<Int8>?
            var totalLength = 0
            guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLength, dataPointerOut: &pointer) == kCMBlockBufferNoErr,
                  let pointer else { continue }

            let safeFrames = min(frames, totalLength / 4 / max(1, ch))
            totalFrames += Int64(safeFrames)

            pointer.withMemoryRebound(to: Float.self, capacity: totalLength / 4) { samples in
                for f in 0..<safeFrames {
                    let mono: Float
                    if let chIdx = channelIndex {
                        let s = samples[f * ch + chIdx]
                        mono = s.isFinite ? s : 0
                    } else {
                        var sum: Float = 0
                        for c in 0..<ch {
                            let s = samples[f * ch + c]
                            sum += s.isFinite ? s : 0
                        }
                        mono = sum / Float(ch)
                    }
                    let filtered = hpf!.process(mono)
                    let d = Double(filtered)
                    blockSumSq += d * d
                    blockCount += 1
                    if blockCount == blockSize {
                        blockEnergies.append(blockSumSq / Double(blockSize))
                        blockSumSq = 0
                        blockCount = 0
                    }
                    stftBuffer.append(filtered)
                    if stftBuffer.count >= fftSize {
                        let frameSlice = Array(stftBuffer.prefix(fftSize))
                        stftBuffer.removeFirst(hop)
                        if let setup = fftSetup {
                            let power = framePowerSpectrum(frame: frameSlice, window: window, fftSize: fftSize, halfN: halfN, log2n: log2n, setup: setup)
                            var sumSq: Float = 0
                            vDSP_svesq(frameSlice, 1, &sumSq, vDSP_Length(fftSize))
                            let energy = sumSq / Float(fftSize)
                            if energy > 1e-10 {
                                if frameEnergySamples.count < 2400 {
                                    frameEnergySamples.append((energy, power))
                                } else {
                                    // Deterministic thinning reservoir
                                    let idx = Int(totalFrames / Int64(hop)) % 2400
                                    if idx >= 0 && idx < frameEnergySamples.count {
                                        frameEnergySamples[idx] = (energy, power)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if reader.status == .failed { throw reader.error ?? StudioError.message("Audio decoding failed.") }
        if blockCount > 0 {
            blockEnergies.append(blockSumSq / Double(blockCount))
        }

        // Compute stationary noise PSD from quietest frames
        var noisePSD = [Float](repeating: 0, count: halfN + 1)
        var noiseFloorDb = -90.0
        var meanQuietEnergy = 0.0
        if !frameEnergySamples.isEmpty {
            let sortedByEnergy = frameEnergySamples.sorted { $0.energy < $1.energy }
            let p10 = sortedByEnergy[min(sortedByEnergy.count - 1, max(0, Int(Double(sortedByEnergy.count) * 0.10)))].energy
            let p90 = sortedByEnergy[min(sortedByEnergy.count - 1, max(0, Int(Double(sortedByEnergy.count) * 0.90)))].energy
            let quietCount = max(1, min(sortedByEnergy.count, Int(ceil(Double(sortedByEnergy.count) * 0.20))))
            let quietFrames = sortedByEnergy.prefix(quietCount)
            for k in 0...halfN {
                let vals = quietFrames.map { $0.power[k] }.sorted()
                let medianVal = vals[vals.count / 2]
                // Guard against over-subtracting continuous signals with zero pauses
                let scale: Float = (p90 / max(p10, 1e-12) < 2.0) ? 0.15 : 1.0
                noisePSD[k] = medianVal * scale
            }
            meanQuietEnergy = Double(quietFrames.reduce(0) { $0 + $1.energy }) / Double(quietFrames.count)
            noiseFloorDb = 10.0 * log10(max(meanQuietEnergy, 1e-12))
        }

        // Compute two-stage gated LUFS approximation above stationary noise floor
        let absGated = blockEnergies.filter { (-0.691 + 10.0 * log10(max($0, 1e-12))) > -70.0 }
        let speechCandidates = absGated.filter { $0 > meanQuietEnergy * 3.0 }
        let gatePool = speechCandidates.isEmpty ? absGated : speechCandidates
        let measuredLufs: Double
        let speechDetected: Bool
        if !gatePool.isEmpty {
            let zAbs = gatePool.reduce(0, +) / Double(gatePool.count)
            let relGate = -0.691 + 10.0 * log10(max(zAbs, 1e-12)) - 10.0
            let relGated = gatePool.filter { (-0.691 + 10.0 * log10(max($0, 1e-12))) > relGate }
            let finalBlocks = relGated.isEmpty ? gatePool : relGated
            let zRel = finalBlocks.reduce(0, +) / Double(finalBlocks.count)
            measuredLufs = -0.691 + 10.0 * log10(max(zRel, 1e-12))
            speechDetected = measuredLufs > -65.0
        } else {
            measuredLufs = -70.0
            speechDetected = false
        }

        return AnalysisResult(
            sampleRate: sampleRate,
            channels: channelIndex == nil ? channels : 1,
            sourceChannels: channels,
            channelIndex: channelIndex,
            totalFrames: totalFrames,
            duration: duration,
            fftSize: fftSize,
            noisePSD: noisePSD,
            noiseFloorDb: noiseFloorDb,
            measuredLufs: measuredLufs,
            speechDetected: speechDetected
        )
    }

    // MARK: - Pass 2: Streaming Denoise + Gain + Limiter -> Atomic WAV

    private static func renderProcessedWAV(
        sourceURL: URL,
        destinationURL: URL,
        analysis: AnalysisResult,
        options: Options,
        gainDb: Double
    ) throws -> (peaks: [Double], peakReductionDb: Double) {
        let asset = AVURLAsset(url: sourceURL)
        guard let track = asset.tracks(withMediaType: .audio).first else {
            throw StudioError.message("\(sourceURL.lastPathComponent) does not contain readable audio.")
        }
        let reader = try AVAssetReader(asset: asset)
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false
        ]
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: settings)
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw StudioError.message("This audio format cannot be decoded.") }
        reader.add(output)
        guard reader.startReading() else { throw reader.error ?? StudioError.message("Could not read this audio file.") }

        let sr = analysis.sampleRate
        let ch = analysis.channels
        let fftSize = analysis.fftSize
        let hop = fftSize / 2
        let halfN = fftSize / 2
        let log2n = vDSP_Length(round(log2(Double(fftSize))))
        guard let fftSetup = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2)) else {
            throw StudioError.message("Could not initialize FFT for audio preprocessing.")
        }
        defer { vDSP_destroy_fftsetup(fftSetup) }

        let window = sqrtHannWindow(length: fftSize)
        let totalFrames = analysis.totalFrames
        let frameSize = ch * 2
        let expectedDataSize = totalFrames * Int64(frameSize)
        guard expectedDataSize < Int64(UInt32.max) - 36 else {
            throw StudioError.message("Processed audio exceeds the 4 GB WAV limit.")
        }

        let tempURL = destinationURL.deletingLastPathComponent().appendingPathComponent(".\(UUID().uuidString).wav")
        guard FileManager.default.createFile(
            atPath: tempURL.path,
            contents: AudioEngine.wavHeader(dataSize: UInt32(expectedDataSize), sampleRate: UInt32(sr.rounded()), channels: UInt16(ch))
        ) else {
            throw StudioError.message("Cannot create preprocessed audio file.")
        }

        let peakCount = max(1, min(360_000, Int(ceil(analysis.duration * 100))))
        var peaks = [Float](repeating: 0, count: peakCount)
        var maxReductionDb = 0.0

        do {
            let file = try FileHandle(forWritingTo: tempURL)
            defer { try? file.close() }
            try file.seekToEnd()

            let linearGain = Float(pow(10.0, gainDb / 20.0))
            let alpha: Float = 0.92
            let beta = Float(1.0 + 1.5 * options.denoiseStrength)
            let floorGain = Float(pow(10.0, -(6.0 + 18.0 * options.denoiseStrength) / 20.0))

            var hpfs = (0..<ch).map { _ in BiquadHPF(sampleRate: sr, cutoffHz: options.denoise && options.highPassHz > 0 ? options.highPassHz : 0) }
            var limiters = (0..<ch).map { _ in PeakLimiter(sampleRate: sr) }
            var inQueues = Array(repeating: [Float](repeating: 0, count: hop), count: ch)
            var olaAccums = Array(repeating: [Float](repeating: 0, count: fftSize), count: ch)
            var prevGains = Array(repeating: [Float](repeating: 1, count: halfN + 1), count: ch)
            var prevPostSNRs = Array(repeating: [Float](repeating: 1, count: halfN + 1), count: ch)

            // We pre-padded `hop` zeros before sample 0. Frame -1 outputs indices [-hop ..< hop];
            // its first `hop` samples are discarded so output index 0 aligns exactly with input index 0.
            var skippedInitialPad = false
            var writtenFrames: Int64 = 0

            func emitFrames(_ perChannel: [[Float]], count: Int) throws {
                let toWrite = Int(min(Int64(count), totalFrames - writtenFrames))
                guard toWrite > 0 else { return }
                var pcmData = Data(count: toWrite * frameSize)
                pcmData.withUnsafeMutableBytes { raw in
                    let outPtr = raw.bindMemory(to: Int16.self).baseAddress!
                    for f in 0..<toWrite {
                        let globalFrame = writtenFrames + Int64(f)
                        let peakIndex = min(peakCount - 1, max(0, Int(Double(globalFrame) / Double(max(1, totalFrames)) * Double(peakCount))))
                        var framePeak: Float = 0
                        for c in 0..<ch {
                            let gained = perChannel[c][f] * linearGain
                            let limited = limiters[c].process(gained)
                            if limited.reductionDb > maxReductionDb { maxReductionDb = limited.reductionDb }
                            framePeak = max(framePeak, abs(limited.sample))
                            let clamped = max(-1.0, min(1.0, limited.sample))
                            let intVal = Int16(max(-32767, min(32767, Int((clamped * 32767.0).rounded()))))
                            outPtr[f * ch + c] = intVal.littleEndian
                        }
                        peaks[peakIndex] = max(peaks[peakIndex], min(1, framePeak))
                    }
                }
                try file.write(contentsOf: pcmData)
                writtenFrames += Int64(toWrite)
            }

            func processAvailableHops() throws {
                while inQueues[0].count >= fftSize {
                    var readyToEmit = Array(repeating: [Float](repeating: 0, count: hop), count: ch)
                    for c in 0..<ch {
                        let frame = Array(inQueues[c].prefix(fftSize))
                        inQueues[c].removeFirst(hop)
                        let outFrame: [Float]
                        if options.denoise {
                            outFrame = denoiseFrame(
                                frame: frame,
                                window: window,
                                noisePSD: analysis.noisePSD,
                                prevGain: &prevGains[c],
                                prevPostSNR: &prevPostSNRs[c],
                                alpha: alpha,
                                beta: beta,
                                floorGain: floorGain,
                                fftSize: fftSize,
                                halfN: halfN,
                                log2n: log2n,
                                setup: fftSetup
                            )
                        } else {
                            // Exact unity pass-through with sqrt-Hann COLA
                            var windowed = [Float](repeating: 0, count: fftSize)
                            vDSP_vmul(frame, 1, window, 1, &windowed, 1, vDSP_Length(fftSize))
                            vDSP_vmul(windowed, 1, window, 1, &windowed, 1, vDSP_Length(fftSize))
                            outFrame = windowed
                        }
                        for i in 0..<fftSize {
                            olaAccums[c][i] += outFrame[i]
                        }
                        readyToEmit[c] = Array(olaAccums[c].prefix(hop))
                        olaAccums[c].removeFirst(hop)
                        olaAccums[c].append(contentsOf: repeatElement(0, count: hop))
                    }
                    if !skippedInitialPad {
                        skippedInitialPad = true
                    } else {
                        try emitFrames(readyToEmit, count: hop)
                    }
                }
            }

            let fileCh = analysis.sourceChannels
            while let sample = output.copyNextSampleBuffer() {
                guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
                let frames = CMSampleBufferGetNumSamples(sample)
                var pointer: UnsafeMutablePointer<Int8>?
                var totalLength = 0
                guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLength, dataPointerOut: &pointer) == kCMBlockBufferNoErr,
                      let pointer else { continue }
                let safeFrames = min(frames, totalLength / 4 / max(1, fileCh))
                pointer.withMemoryRebound(to: Float.self, capacity: totalLength / 4) { samples in
                    if let chIdx = analysis.channelIndex {
                        for f in 0..<safeFrames {
                            let s = samples[f * fileCh + chIdx]
                            let clean = s.isFinite ? s : 0
                            let filtered = (options.denoise && options.highPassHz > 0) ? hpfs[0].process(clean) : clean
                            inQueues[0].append(filtered)
                        }
                    } else {
                        for f in 0..<safeFrames {
                            for c in 0..<ch {
                                let s = samples[f * fileCh + c]
                                let clean = s.isFinite ? s : 0
                                let filtered = (options.denoise && options.highPassHz > 0) ? hpfs[c].process(clean) : clean
                                inQueues[c].append(filtered)
                            }
                        }
                    }
                }
                try processAvailableHops()
            }
            if reader.status == .failed { throw reader.error ?? StudioError.message("Audio decoding failed.") }

            // Flush remaining buffered samples
            while writtenFrames < totalFrames {
                for c in 0..<ch { inQueues[c].append(contentsOf: repeatElement(0, count: hop)) }
                try processAvailableHops()
            }
            try file.synchronize()
        } catch {
            try? FileManager.default.removeItem(at: tempURL)
            throw error
        }

        if FileManager.default.fileExists(atPath: destinationURL.path) {
            _ = try FileManager.default.replaceItemAt(destinationURL, withItemAt: tempURL)
        } else {
            try FileManager.default.moveItem(at: tempURL, to: destinationURL)
        }
        return (peaks.map { Double($0) }, maxReductionDb)
    }

    // MARK: - vDSP STFT & Spectral Wiener Helpers

    private static func sqrtHannWindow(length: Int) -> [Float] {
        var win = [Float](repeating: 0, count: length)
        let denom = Double(length)
        for i in 0..<length {
            let hann = 0.5 * (1.0 - cos(2.0 * Double.pi * Double(i) / denom))
            win[i] = Float(sqrt(max(0.0, hann)))
        }
        return win
    }

    private static func framePowerSpectrum(
        frame: [Float],
        window: [Float],
        fftSize: Int,
        halfN: Int,
        log2n: vDSP_Length,
        setup: FFTSetup
    ) -> [Float] {
        var windowed = [Float](repeating: 0, count: fftSize)
        vDSP_vmul(frame, 1, window, 1, &windowed, 1, vDSP_Length(fftSize))

        let ar = UnsafeMutablePointer<Float>.allocate(capacity: halfN)
        let ai = UnsafeMutablePointer<Float>.allocate(capacity: halfN)
        defer { ar.deallocate(); ai.deallocate() }
        var split = DSPSplitComplex(realp: ar, imagp: ai)
        windowed.withUnsafeBytes { raw in
            let ptr = raw.bindMemory(to: DSPComplex.self).baseAddress!
            vDSP_ctoz(ptr, 2, &split, 1, vDSP_Length(halfN))
        }
        vDSP_fft_zrip(setup, &split, 1, log2n, FFTDirection(kFFTDirection_Forward))

        var power = [Float](repeating: 0, count: halfN + 1)
        power[0] = ar[0] * ar[0]
        power[halfN] = ai[0] * ai[0]
        for k in 1..<halfN {
            power[k] = ar[k] * ar[k] + ai[k] * ai[k]
        }
        return power
    }

    private static func denoiseFrame(
        frame: [Float],
        window: [Float],
        noisePSD: [Float],
        prevGain: inout [Float],
        prevPostSNR: inout [Float],
        alpha: Float,
        beta: Float,
        floorGain: Float,
        fftSize: Int,
        halfN: Int,
        log2n: vDSP_Length,
        setup: FFTSetup
    ) -> [Float] {
        var windowed = [Float](repeating: 0, count: fftSize)
        vDSP_vmul(frame, 1, window, 1, &windowed, 1, vDSP_Length(fftSize))

        let ar = UnsafeMutablePointer<Float>.allocate(capacity: halfN)
        let ai = UnsafeMutablePointer<Float>.allocate(capacity: halfN)
        defer { ar.deallocate(); ai.deallocate() }
        var split = DSPSplitComplex(realp: ar, imagp: ai)
        windowed.withUnsafeBytes { raw in
            let ptr = raw.bindMemory(to: DSPComplex.self).baseAddress!
            vDSP_ctoz(ptr, 2, &split, 1, vDSP_Length(halfN))
        }
        vDSP_fft_zrip(setup, &split, 1, log2n, FFTDirection(kFFTDirection_Forward))

        var rawGains = [Float](repeating: 1, count: halfN + 1)
        var postSNRs = [Float](repeating: 1, count: halfN + 1)
        for k in 0...halfN {
            let p: Float
            if k == 0 { p = ar[0] * ar[0] }
            else if k == halfN { p = ai[0] * ai[0] }
            else { p = ar[k] * ar[k] + ai[k] * ai[k] }
            let nPsd = max(noisePSD[k], 1e-12)
            let postSNR = p / nPsd
            let priori = alpha * (prevGain[k] * prevGain[k]) * prevPostSNR[k] + (1 - alpha) * max(postSNR - beta, 0)
            let g = max(floorGain, min(1.0, priori / (priori + 1.0)))
            rawGains[k] = g
            postSNRs[k] = postSNR
        }

        // 3-bin frequency smoothing to suppress musical noise
        var gains = rawGains
        if halfN >= 2 {
            for k in 1..<halfN {
                gains[k] = 0.15 * rawGains[k - 1] + 0.70 * rawGains[k] + 0.15 * rawGains[k + 1]
            }
        }
        prevGain = gains
        prevPostSNR = postSNRs

        ar[0] *= gains[0]
        ai[0] *= gains[halfN]
        for k in 1..<halfN {
            ar[k] *= gains[k]
            ai[k] *= gains[k]
        }

        vDSP_fft_zrip(setup, &split, 1, log2n, FFTDirection(kFFTDirection_Inverse))
        var out = [Float](repeating: 0, count: fftSize)
        out.withUnsafeMutableBytes { raw in
            let ptr = raw.bindMemory(to: DSPComplex.self).baseAddress!
            vDSP_ztoc(&split, 1, ptr, 2, vDSP_Length(halfN))
        }
        var scale = Float(1.0 / (2.0 * Double(fftSize)))
        vDSP_vsmul(out, 1, &scale, &out, 1, vDSP_Length(fftSize))
        vDSP_vmul(out, 1, window, 1, &out, 1, vDSP_Length(fftSize))
        return out
    }
}
