import Foundation
import AVFoundation
import MediaToolbox

enum StudioError: LocalizedError {
    case message(String)
    var errorDescription: String? { if case let .message(message) = self { return message }; return nil }
}

struct StudioSource {
    let id: String
    let path: String
    let processedPath: String?
    let useProcessed: Bool
    let channelIndex: Int?
    var effectivePath: String {
        if useProcessed, let processedPath, !processedPath.isEmpty, FileManager.default.fileExists(atPath: processedPath) {
            return processedPath
        }
        return path
    }
    var effectiveChannelIndex: Int? {
        if useProcessed, let processedPath, !processedPath.isEmpty, FileManager.default.fileExists(atPath: processedPath) {
            // Preprocessed files for split-stereo sources are already single-channel mono WAVs.
            return nil
        }
        return channelIndex
    }
    init(_ data: [String: Any]) throws {
        guard let id = data["id"] as? String, let path = data["path"] as? String else {
            throw StudioError.message("This audio source has no file path. Import the audio again.")
        }
        self.id = id
        self.path = path
        self.processedPath = data["processedPath"] as? String
        self.useProcessed = (data["useProcessed"] as? Bool) ?? false
        if let rawCh = data["channelIndex"] as? NSNumber, CFGetTypeID(rawCh) != CFBooleanGetTypeID() {
            let val = rawCh.doubleValue
            guard val.isFinite, floor(val) == val, val >= 0, val <= 31 else {
                throw StudioError.message("An audio source has an invalid channel index.")
            }
            self.channelIndex = Int(val)
        } else {
            self.channelIndex = nil
        }
    }
}

struct StudioVolumeRegion {
    let start: Double
    let end: Double
    let gain: Double
    let ramp: Double

    init(_ data: [String: Any]) throws {
        guard let s = (data["start"] as? NSNumber)?.doubleValue,
              let e = (data["end"] as? NSNumber)?.doubleValue,
              let g = (data["gain"] as? NSNumber)?.doubleValue,
              s.isFinite, e.isFinite, g.isFinite,
              s >= 0, e > s + 0.000001, (0...4).contains(g) else {
            throw StudioError.message("A local volume region has invalid timing or level.")
        }
        let r = (data["ramp"] as? NSNumber)?.doubleValue ?? 0.05
        guard r.isFinite, (0.005...1.0).contains(r) else {
            throw StudioError.message("A local volume region has an invalid edge crossfade.")
        }
        start = s; end = e; gain = g; ramp = r
    }

    func multiplier(at time: Double) -> Double {
        if time < start || time > end { return 1.0 }
        let dur = end - start
        if dur <= 0.000001 { return 1.0 }
        let r = min(ramp, dur / 2.0)
        var w = 1.0
        if r > 0.000001 {
            if time - start < r {
                let u = max(0.0, min(1.0, (time - start) / r))
                w = min(w, 0.5 * (1.0 - cos(.pi * u)))
            }
            if end - time < r {
                let u = max(0.0, min(1.0, (end - time) / r))
                w = min(w, 0.5 * (1.0 - cos(.pi * u)))
            }
        }
        return 1.0 + w * (gain - 1.0)
    }
}

struct StudioTrackVolume {
    let track: Int
    let gain: Double
    let timeOffset: Double
    let regions: [StudioVolumeRegion]

    init(_ data: [String: Any]) throws {
        guard let rawTrack = (data["id"] as? NSNumber)?.intValue else {
            throw StudioError.message("A track volume configuration is missing its track id.")
        }
        let g = (data["gain"] as? NSNumber)?.doubleValue ?? 1.0
        guard g.isFinite, (0...4).contains(g) else {
            throw StudioError.message("Track volume must be between 0% and 400%.")
        }
        let offset = (data["timeOffset"] as? NSNumber)?.doubleValue ?? 0.0
        guard offset.isFinite else {
            throw StudioError.message("Track volume time offset is invalid.")
        }
        let rawRegions = data["volumeRegions"] as? [[String: Any]] ?? []
        let parsedRegions = try rawRegions.map { try StudioVolumeRegion($0) }.sorted { $0.start < $1.start }
        track = rawTrack
        gain = g
        timeOffset = offset
        regions = parsedRegions
    }

    var needsTap: Bool {
        abs(gain - 1.0) > 1e-6 || !regions.isEmpty
    }

    func gainAt(time: Double) -> Float {
        var mul = 1.0
        for r in regions {
            if r.start > time { break }
            if time <= r.end {
                mul *= r.multiplier(at: time)
            }
        }
        return Float(gain * mul)
    }
}

@inline(__always)
private func studioSoftLimit(_ value: Float) -> Float {
    let ax = abs(value)
    if ax <= 0.92 { return value }
    let shaped = Float(0.92) + Float(0.07) * tanh((ax - Float(0.92)) / Float(0.07))
    return value >= 0 ? shaped : -shaped
}

private final class TrackVolumeTapContext {
    struct ClipBoost {
        let start: Double
        let end: Double
        let boost: Double
    }

    let volume: StudioTrackVolume
    let clipBoosts: [ClipBoost]
    let sourceChannel: Int?
    var sampleRate: Double = 48_000.0
    var channels: Int = 2
    var isFloat: Bool = true
    var isNonInterleaved: Bool = true
    var bytesPerSample: Int = 4

    init(_ volume: StudioTrackVolume, clipBoosts: [ClipBoost] = [], sourceChannel: Int? = nil) {
        self.volume = volume
        self.clipBoosts = clipBoosts.sorted { $0.start < $1.start }
        self.sourceChannel = sourceChannel
    }

    private func clipBoostAt(compositionTime t: Double) -> Float {
        guard !clipBoosts.isEmpty else { return 1.0 }
        var lo = 0
        var hi = clipBoosts.count
        while lo < hi {
            let mid = (lo + hi) >> 1
            if clipBoosts[mid].start <= t {
                lo = mid + 1
            } else {
                hi = mid
            }
        }
        let idx = lo - 1
        if idx >= 0 {
            let b = clipBoosts[idx]
            if t >= b.start && t < b.end { return Float(b.boost) }
        }
        return 1.0
    }

    func apply(to bufferList: UnsafeMutablePointer<AudioBufferList>, frames: Int, startTime: Double, frameStep: Double? = nil) {
        guard frames > 0, isFloat, bytesPerSample == 4 else { return }
        let sr = max(1.0, sampleRate)
        let step = frameStep.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? (1.0 / sr)
        let list = UnsafeMutableAudioBufferListPointer(bufferList)

        @inline(__always)
        func shapeSample(_ value: Float, gain: Float) -> Float {
            let scaled = value * gain
            if gain <= 1.000001 { return scaled }
            return studioSoftLimit(scaled)
        }

        if isNonInterleaved {
            if let chIdx = sourceChannel, list.count > 1, chIdx >= 0, chIdx < list.count,
               let srcData = list[chIdx].mData {
                let srcCount = min(frames, Int(list[chIdx].mDataByteSize) / 4)
                let srcPtr = srcData.assumingMemoryBound(to: Float.self)
                var dstPtrs = [UnsafeMutablePointer<Float>?](repeating: nil, count: list.count)
                var count = srcCount
                for bufIndex in 0..<list.count {
                    if let mData = list[bufIndex].mData {
                        dstPtrs[bufIndex] = mData.assumingMemoryBound(to: Float.self)
                        count = min(count, Int(list[bufIndex].mDataByteSize) / 4)
                    }
                }
                for f in 0..<count {
                    let t = startTime + Double(f) * step
                    let compTime = t - volume.timeOffset
                    let g = volume.gainAt(time: t) * clipBoostAt(compositionTime: compTime)
                    let out = shapeSample(srcPtr[f], gain: g)
                    for bufIndex in 0..<list.count {
                        dstPtrs[bufIndex]?[f] = out
                    }
                }
            } else {
                var ptrs = [UnsafeMutablePointer<Float>?](repeating: nil, count: list.count)
                var count = frames
                for bufIndex in 0..<list.count {
                    if let mData = list[bufIndex].mData {
                        ptrs[bufIndex] = mData.assumingMemoryBound(to: Float.self)
                        count = min(count, Int(list[bufIndex].mDataByteSize) / 4)
                    }
                }
                for f in 0..<count {
                    let t = startTime + Double(f) * step
                    let compTime = t - volume.timeOffset
                    let g = volume.gainAt(time: t) * clipBoostAt(compositionTime: compTime)
                    for bufIndex in 0..<list.count {
                        guard let ptr = ptrs[bufIndex] else { continue }
                        ptr[f] = shapeSample(ptr[f], gain: g)
                    }
                }
            }
        } else if let mData = list[0].mData {
            let ch = max(1, Int(list[0].mNumberChannels))
            let count = min(frames, Int(list[0].mDataByteSize) / (4 * ch))
            let ptr = mData.assumingMemoryBound(to: Float.self)
            if let chIdx = sourceChannel, ch > 1, chIdx >= 0, chIdx < ch {
                for f in 0..<count {
                    let t = startTime + Double(f) * step
                    let compTime = t - volume.timeOffset
                    let g = volume.gainAt(time: t) * clipBoostAt(compositionTime: compTime)
                    let base = f * ch
                    let out = shapeSample(ptr[base + chIdx], gain: g)
                    for c in 0..<ch {
                        ptr[base + c] = out
                    }
                }
            } else {
                for f in 0..<count {
                    let t = startTime + Double(f) * step
                    let compTime = t - volume.timeOffset
                    let g = volume.gainAt(time: t) * clipBoostAt(compositionTime: compTime)
                    let base = f * ch
                    for c in 0..<ch {
                        ptr[base + c] = shapeSample(ptr[base + c], gain: g)
                    }
                }
            }
        }
    }
}

private func makeTrackVolumeTap(context: TrackVolumeTapContext) throws -> MTAudioProcessingTap {
    var callbacks = MTAudioProcessingTapCallbacks(
        version: kMTAudioProcessingTapCallbacksVersion_0,
        clientInfo: Unmanaged.passRetained(context).toOpaque(),
        init: { _, clientInfo, tapStorageOut in
            tapStorageOut.pointee = clientInfo
        },
        finalize: { tap in
            let storage = MTAudioProcessingTapGetStorage(tap)
            Unmanaged<TrackVolumeTapContext>.fromOpaque(storage).release()
        },
        prepare: { tap, _, processingFormat in
            let ctx = Unmanaged<TrackVolumeTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue()
            let fmt = processingFormat.pointee
            ctx.sampleRate = fmt.mSampleRate > 0 ? fmt.mSampleRate : 48_000.0
            ctx.channels = max(1, Int(fmt.mChannelsPerFrame))
            ctx.isFloat = (fmt.mFormatFlags & kAudioFormatFlagIsFloat) != 0
            ctx.isNonInterleaved = (fmt.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
            ctx.bytesPerSample = max(1, Int(fmt.mBitsPerChannel) / 8)
        },
        unprepare: nil,
        process: { tap, numberFrames, _, bufferListInOut, numberFramesOut, flagsOut in
            var sourceFrames: CMItemCount = 0
            var timeRange = CMTimeRange.zero
            let status = MTAudioProcessingTapGetSourceAudio(tap, numberFrames, bufferListInOut, flagsOut, &timeRange, &sourceFrames)
            guard status == noErr else {
                numberFramesOut.pointee = 0
                return
            }
            numberFramesOut.pointee = sourceFrames
            let ctx = Unmanaged<TrackVolumeTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue()
            let rawStart = CMTimeGetSeconds(timeRange.start)
            guard rawStart.isFinite else { return }
            let startSec = rawStart + ctx.volume.timeOffset
            let rawDur = CMTimeGetSeconds(timeRange.duration)
            let frameStep: Double? = (rawDur.isFinite && rawDur > 0 && sourceFrames > 0) ? (rawDur / Double(sourceFrames)) : nil
            ctx.apply(to: bufferListInOut, frames: Int(sourceFrames), startTime: startSec, frameStep: frameStep)
        }
    )
    var tap: MTAudioProcessingTap?
    let status = MTAudioProcessingTapCreate(kCFAllocatorDefault, &callbacks, kMTAudioProcessingTapCreationFlag_PostEffects, &tap)
    guard status == noErr, let tap else {
        throw StudioError.message("Could not initialize track volume processor.")
    }
    return tap
}

struct StudioClip {
    let id: String
    let sourceID: String
    let sourceStart: Double
    let duration: Double
    let start: Double
    let track: Int
    let isSilence: Bool
    var fadeIn: Double
    var fadeOut: Double
    let gain: Double
    init(_ data: [String: Any]) throws {
        isSilence = data["kind"] as? String == "silence"
        guard isSilence || data["sourceId"] is String else { throw StudioError.message("A clip has no source audio.") }
        id = data["id"] as? String ?? UUID().uuidString
        sourceID = data["sourceId"] as? String ?? ""
        sourceStart = (data["sourceStart"] as? NSNumber)?.doubleValue ?? 0
        duration = (data["duration"] as? NSNumber)?.doubleValue ?? 0
        start = (data["start"] as? NSNumber)?.doubleValue ?? 0
        track = (data["track"] as? NSNumber)?.intValue ?? 0
        guard [sourceStart, duration, start].allSatisfy({ $0.isFinite }), sourceStart >= 0, start >= 0, duration >= 1 / 48_000.0,
              start + duration < Double(Int64.max / 48_000), sourceStart + duration < Double(Int64.max / 48_000) else {
            throw StudioError.message("An audio clip has invalid timing.")
        }
        let incoming = (data["fadeIn"] as? NSNumber)?.doubleValue ?? 0
        let outgoing = (data["fadeOut"] as? NSNumber)?.doubleValue ?? 0
        gain = (data["gain"] as? NSNumber)?.doubleValue ?? 1
        guard [incoming, outgoing, gain].allSatisfy({ $0.isFinite }), incoming >= 0, outgoing >= 0, (0...4).contains(gain) else {
            throw StudioError.message("A clip has invalid fade or volume settings.")
        }
        let boundedIn = min(duration, incoming), boundedOut = min(duration, outgoing)
        let scale = min(1, duration / max(duration, boundedIn + boundedOut))
        fadeIn = boundedIn * scale; fadeOut = boundedOut * scale
    }
}

struct StudioRender {
    let composition: AVMutableComposition
    let audioMix: AVMutableAudioMix
    typealias Envelope = (clip: StudioClip, duration: Double, track: AVCompositionTrack, sourceChannel: Int?)
    let envelopes: [Envelope]
    let trackVolumes: [Int: StudioTrackVolume]
}

private final class StudioSilenceSource {
    let url: URL
    let asset: AVURLAsset
    let track: AVAssetTrack
    static let duration = 10.0

    init() throws {
        url = FileManager.default.temporaryDirectory.appendingPathComponent("podcast-studio-silence-\(UUID().uuidString).wav")
        let byteCount = Int(Self.duration * 48_000) * 2
        var bytes = AudioEngine.wavHeader(dataSize: UInt32(byteCount), sampleRate: 48_000, channels: 1)
        bytes.append(Data(repeating: 0, count: byteCount))
        try bytes.write(to: url, options: .atomic)
        asset = AVURLAsset(url: url)
        guard let audioTrack = asset.tracks(withMediaType: .audio).first else {
            try? FileManager.default.removeItem(at: url)
            throw StudioError.message("Cannot create silent audio.")
        }
        track = audioTrack
    }

    deinit { try? FileManager.default.removeItem(at: url) }
}

struct StudioMixPlan {
    static let sampleRate: Double = 48_000.0
    static let sampleRateInt: Int = 48_000

    struct PlannedClip {
        var clip: StudioClip
        let sourceKey: String
        let sourcePath: String
        let sourceChannel: Int?
        let duration: Double
        let startFrame: Int64
        let endFrame: Int64
        let sourceStartFrame: Int64
    }

    struct Lane {
        let track: Int
        let sourceKey: String
        let sourcePath: String
        let sourceChannel: Int?
        let clips: [PlannedClip]
    }

    let lanes: [Lane]
    let trackVolumes: [Int: StudioTrackVolume]
    let totalDuration: Double
    let totalFrames: Int64

    init(payload: [String: Any]) throws {
        let sources = try (payload["sources"] as? [[String: Any]] ?? []).map { try StudioSource($0) }
        let rawClips = try (payload["clips"] as? [[String: Any]] ?? []).map { try StudioClip($0) }
        let clips = rawClips.enumerated().sorted { lhs, rhs in
            if lhs.element.start != rhs.element.start { return lhs.element.start < rhs.element.start }
            return lhs.offset < rhs.offset
        }.map(\.element)
        let parsedTrackVolumes = try (payload["tracks"] as? [[String: Any]] ?? []).map { try StudioTrackVolume($0) }
        var trackVolumeMap = [Int: StudioTrackVolume]()
        for tv in parsedTrackVolumes { trackVolumeMap[tv.track] = tv }
        guard !clips.isEmpty else { throw StudioError.message("Add some audio to the timeline first.") }

        var sourceMap = [String: StudioSource]()
        for source in sources { sourceMap[source.id] = source }
        var assetDurations = [String: Double]()

        var planned = [PlannedClip]()
        planned.reserveCapacity(clips.count)
        var trackLastIndex = [Int: Int]()
        var maxEnd = 0.0

        for var clip in clips {
            let actualDuration: Double
            let sourceKey: String
            let sourcePath: String
            let sourceChannel: Int?
            if clip.isSilence {
                actualDuration = clip.duration
                sourceKey = "__silence__"
                sourcePath = ""
                sourceChannel = nil
            } else {
                guard let source = sourceMap[clip.sourceID] else {
                    throw StudioError.message("A clip's source file is missing from the project.")
                }
                let path = source.effectivePath
                let assetDuration: Double
                if let cached = assetDurations[source.id] {
                    assetDuration = cached
                } else {
                    let loaded = try AudioEngine.cachedAudioAsset(at: path)
                    assetDuration = loaded.duration
                    assetDurations[source.id] = assetDuration
                }
                guard clip.sourceStart < assetDuration else {
                    throw StudioError.message("A clip begins past the end of its source audio.")
                }
                actualDuration = min(clip.duration, assetDuration - clip.sourceStart)
                sourceKey = source.id
                sourcePath = path
                sourceChannel = source.effectiveChannelIndex
            }
            if let previous = trackLastIndex[clip.track], !clip.isSilence, !planned[previous].clip.isSilence {
                let left = planned[previous]
                if abs(left.clip.start + left.duration - clip.start) < 0.000001 {
                    let continuous = left.clip.sourceID == clip.sourceID &&
                        abs(left.clip.sourceStart + left.duration - clip.sourceStart) < 0.000001
                    if !continuous && left.clip.fadeOut == 0 && clip.fadeIn == 0 {
                        planned[previous].clip.fadeOut = max(0, min(0.005, left.duration / 2, left.duration - left.clip.fadeIn))
                        clip.fadeIn = max(0, min(0.005, actualDuration / 2, actualDuration - clip.fadeOut))
                    }
                }
            }
            if !clip.isSilence {
                if let previous = trackLastIndex[clip.track] {
                    let prevEnd = planned[previous].clip.start + planned[previous].duration
                    if clip.start + actualDuration >= prevEnd - 0.000001 {
                        trackLastIndex[clip.track] = planned.count
                    }
                } else {
                    trackLastIndex[clip.track] = planned.count
                }
            }
            let startFrame = Int64((clip.start * Self.sampleRate).rounded())
            let endFrame = max(startFrame + 1, Int64(((clip.start + actualDuration) * Self.sampleRate).rounded()))
            let sourceStartFrame = Int64((clip.sourceStart * Self.sampleRate).rounded())
            maxEnd = max(maxEnd, clip.start + actualDuration)
            planned.append(PlannedClip(
                clip: clip,
                sourceKey: sourceKey,
                sourcePath: sourcePath,
                sourceChannel: sourceChannel,
                duration: actualDuration,
                startFrame: startFrame,
                endFrame: endFrame,
                sourceStartFrame: sourceStartFrame
            ))
        }

        // Rescale fade lengths against actualDuration after de-click updates.
        for i in 0..<planned.count {
            let dur = planned[i].duration
            let boundedIn = min(dur, max(0, planned[i].clip.fadeIn))
            let boundedOut = min(dur, max(0, planned[i].clip.fadeOut))
            let scale = min(1.0, dur / max(dur, boundedIn + boundedOut))
            planned[i].clip.fadeIn = boundedIn * scale
            planned[i].clip.fadeOut = boundedOut * scale
        }

        var laneBuilders = [(track: Int, sourceKey: String, sourcePath: String, sourceChannel: Int?, endFrame: Int64, clips: [PlannedClip])]()
        for pc in planned where !pc.clip.isSilence {
            if let idx = laneBuilders.firstIndex(where: { $0.track == pc.clip.track && $0.sourceKey == pc.sourceKey && $0.endFrame <= pc.startFrame }) {
                laneBuilders[idx].clips.append(pc)
                laneBuilders[idx].endFrame = pc.endFrame
            } else {
                laneBuilders.append((pc.clip.track, pc.sourceKey, pc.sourcePath, pc.sourceChannel, pc.endFrame, [pc]))
            }
        }
        lanes = laneBuilders.map { Lane(track: $0.track, sourceKey: $0.sourceKey, sourcePath: $0.sourcePath, sourceChannel: $0.sourceChannel, clips: $0.clips) }
        trackVolumes = trackVolumeMap
        totalDuration = maxEnd
        totalFrames = maxEnd > 0 ? max(1, Int64((maxEnd * Self.sampleRate).rounded())) : 0
    }
}

final class StudioSourceReader {
    private static let fastBufferCapacity: AVAudioFrameCount = 8192
    private static let maxSequentialSkipFrames: Int64 = 12_000

    private let path: String
    private let sourceChannel: Int?
    private let sampleRate: Double = StudioMixPlan.sampleRate

    // Fast path: 48 kHz linear PCM via AVAudioFile
    private var audioFile: AVAudioFile?
    private var pcmBuffer: AVAudioPCMBuffer?
    private var audioFileLength: Int64 = 0
    private var audioFileChannels: Int = 0

    // General streaming path: AVAssetReader on single-file AVURLAsset
    private var asset: AVURLAsset?
    private var track: AVAssetTrack?
    private var nativeChannels: Int = 2
    private var reader: AVAssetReader?
    private var output: AVAssetReaderTrackOutput?
    private var stagingL = [Float]()
    private var stagingR = [Float]()
    private var stagingOffset = 0
    private var stagingCount = 0
    private var stagingStartFrame: Int64 = 0
    private var nextDecodedFrame: Int64 = 0
    private var readerEOF = false
    private var awaitingFirstBuffer = false
    private var copyScratch = [Float]()

    init(path: String, sourceChannel: Int?) throws {
        self.path = path
        self.sourceChannel = sourceChannel
        let url = URL(fileURLWithPath: path)

        if let af = try? AVAudioFile(forReading: url) {
            let fileFmt = af.fileFormat
            let procFmt = af.processingFormat
            let ch = Int(fileFmt.channelCount)
            let isPCM = fileFmt.streamDescription.pointee.mFormatID == kAudioFormatLinearPCM
            let is48k = abs(fileFmt.sampleRate - sampleRate) < 0.5 && abs(procFmt.sampleRate - sampleRate) < 0.5
            let isFloatNonInterleaved = procFmt.commonFormat == .pcmFormatFloat32 && !procFmt.isInterleaved
            let channelOK = (sourceChannel != nil && sourceChannel! >= 0 && sourceChannel! < ch) ||
                (sourceChannel == nil && ch >= 1 && ch <= 2)
            if isPCM && is48k && isFloatNonInterleaved && channelOK,
               let buf = AVAudioPCMBuffer(pcmFormat: procFmt, frameCapacity: Self.fastBufferCapacity) {
                audioFile = af
                pcmBuffer = buf
                audioFileLength = max(0, af.length)
                audioFileChannels = ch
                return
            }
        }

        let loaded = try AudioEngine.cachedAudioAsset(at: path)
        asset = loaded.asset
        track = loaded.track
        if let desc = loaded.track.formatDescriptions.first {
            let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(desc as! CMAudioFormatDescription)
            nativeChannels = max(1, Int(asbd?.pointee.mChannelsPerFrame ?? 2))
        }
        if let ch = sourceChannel, ch < 0 || ch >= nativeChannels {
            throw StudioError.message("This audio file does not contain channel \(ch + 1).")
        }
    }

    deinit {
        reader?.cancelReading()
    }

    func read(fromFrame: Int64, count: Int, intoLeft left: inout [Float], intoRight right: inout [Float]) {
        guard count > 0 else { return }
        if left.count < count { left = [Float](repeating: 0, count: count) }
        if right.count < count { right = [Float](repeating: 0, count: count) }
        for i in 0..<count {
            left[i] = 0
            right[i] = 0
        }
        guard fromFrame >= 0 else { return }
        if let af = audioFile, let buf = pcmBuffer {
            readFromAudioFile(af, buffer: buf, fromFrame: fromFrame, count: count, intoLeft: &left, intoRight: &right)
        } else {
            readFromAssetReader(fromFrame: fromFrame, count: count, intoLeft: &left, intoRight: &right)
        }
    }

    private func readFromAudioFile(
        _ af: AVAudioFile,
        buffer: AVAudioPCMBuffer,
        fromFrame: Int64,
        count: Int,
        intoLeft left: inout [Float],
        intoRight right: inout [Float]
    ) {
        guard fromFrame < audioFileLength else { return }
        if af.framePosition != fromFrame {
            af.framePosition = fromFrame
        }
        var written = 0
        let remainingTotal = min(Int64(count), audioFileLength - fromFrame)
        while written < Int(remainingTotal) {
            let want = AVAudioFrameCount(min(Int64(Self.fastBufferCapacity), remainingTotal - Int64(written)))
            buffer.frameLength = 0
            do {
                try af.read(into: buffer, frameCount: want)
            } catch {
                break
            }
            let got = Int(buffer.frameLength)
            guard got > 0, let channels = buffer.floatChannelData else { break }
            let availCh = min(audioFileChannels, Int(buffer.format.channelCount))
            guard availCh >= 1 else { break }
            if let ch = sourceChannel, ch >= 0, ch < availCh {
                let src = channels[ch]
                for i in 0..<got {
                    let s = src[i]
                    left[written + i] = s
                    right[written + i] = s
                }
            } else if availCh == 1 {
                let src = channels[0]
                for i in 0..<got {
                    let s = src[i]
                    left[written + i] = s
                    right[written + i] = s
                }
            } else {
                let srcL = channels[0]
                let srcR = channels[1]
                for i in 0..<got {
                    left[written + i] = srcL[i]
                    right[written + i] = srcR[i]
                }
            }
            written += got
        }
    }

    private func openAssetReader(at frame: Int64) {
        reader?.cancelReading()
        reader = nil
        output = nil
        stagingL.removeAll(keepingCapacity: true)
        stagingR.removeAll(keepingCapacity: true)
        stagingOffset = 0
        stagingCount = 0
        stagingStartFrame = frame
        nextDecodedFrame = frame
        readerEOF = false
        awaitingFirstBuffer = true

        guard let asset, let track else {
            readerEOF = true
            return
        }
        do {
            let r = try AVAssetReader(asset: asset)
            r.timeRange = CMTimeRange(start: CMTime(value: max(0, frame), timescale: 48_000), duration: .positiveInfinity)
            var settings: [String: Any] = [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVSampleRateKey: sampleRate,
                AVLinearPCMBitDepthKey: 32,
                AVLinearPCMIsFloatKey: true,
                AVLinearPCMIsBigEndianKey: false,
                AVLinearPCMIsNonInterleaved: false
            ]
            if sourceChannel == nil && nativeChannels > 2 {
                settings[AVNumberOfChannelsKey] = 2
            }
            let out = AVAssetReaderTrackOutput(track: track, outputSettings: settings)
            out.alwaysCopiesSampleData = false
            guard r.canAdd(out) else {
                readerEOF = true
                return
            }
            r.add(out)
            guard r.startReading() else {
                readerEOF = true
                return
            }
            reader = r
            output = out
        } catch {
            readerEOF = true
        }
    }

    private func pullNextBuffer(requestedFrame: Int64) -> Bool {
        guard let output, !readerEOF else { return false }
        while let sb = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sb),
                  let desc = CMSampleBufferGetFormatDescription(sb),
                  let format = CMAudioFormatDescriptionGetStreamBasicDescription(desc) else { continue }
            let chCount = max(1, Int(format.pointee.mChannelsPerFrame))
            var totalLength = 0
            var lengthAtOffset = 0
            var rawPtr: UnsafeMutablePointer<Int8>?
            let ptrStatus = CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: &lengthAtOffset, totalLengthOut: &totalLength, dataPointerOut: &rawPtr)
            guard totalLength >= 4 * chCount else { continue }
            let floatCount = totalLength / 4
            let frames = floatCount / chCount
            guard frames > 0 else { continue }

            var trimFront = 0
            var padFront = 0
            if awaitingFirstBuffer {
                let ptsSec = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sb))
                let ptsFrame = ptsSec.isFinite ? Int64((ptsSec * sampleRate).rounded()) : requestedFrame
                if ptsFrame < requestedFrame {
                    let skip = requestedFrame - ptsFrame
                    if skip >= Int64(frames) {
                        continue
                    }
                    trimFront = Int(skip)
                } else if ptsFrame > requestedFrame {
                    padFront = Int(min(Int64(48_000 * 10), ptsFrame - requestedFrame))
                }
                awaitingFirstBuffer = false
                stagingStartFrame = requestedFrame
                nextDecodedFrame = requestedFrame
            } else {
                stagingStartFrame = nextDecodedFrame
            }

            let copyFrames = frames - trimFront
            let totalOut = padFront + copyFrames
            stagingL.removeAll(keepingCapacity: true)
            stagingR.removeAll(keepingCapacity: true)
            stagingL.reserveCapacity(totalOut)
            stagingR.reserveCapacity(totalOut)
            if padFront > 0 {
                stagingL.append(contentsOf: repeatElement(0, count: padFront))
                stagingR.append(contentsOf: repeatElement(0, count: padFront))
            }

            func appendInterleaved(_ samples: UnsafePointer<Float>) {
                if let ch = sourceChannel, ch >= 0, ch < chCount {
                    for f in trimFront..<frames {
                        let v = samples[f * chCount + ch]
                        stagingL.append(v)
                        stagingR.append(v)
                    }
                } else if chCount == 1 {
                    for f in trimFront..<frames {
                        let v = samples[f]
                        stagingL.append(v)
                        stagingR.append(v)
                    }
                } else {
                    for f in trimFront..<frames {
                        let base = f * chCount
                        stagingL.append(samples[base])
                        stagingR.append(samples[base + 1])
                    }
                }
            }

            if ptrStatus == kCMBlockBufferNoErr, lengthAtOffset >= totalLength, let rawPtr {
                rawPtr.withMemoryRebound(to: Float.self, capacity: floatCount) { samples in
                    appendInterleaved(samples)
                }
            } else {
                if copyScratch.count < floatCount { copyScratch = [Float](repeating: 0, count: floatCount) }
                let copyStatus = copyScratch.withUnsafeMutableBytes { dest in
                    CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: totalLength, destination: dest.baseAddress!)
                }
                if copyStatus != kCMBlockBufferNoErr {
                    readerEOF = true
                    return false
                }
                copyScratch.withUnsafeBufferPointer { buf in
                    appendInterleaved(buf.baseAddress!)
                }
            }

            stagingOffset = 0
            stagingCount = stagingL.count
            nextDecodedFrame = stagingStartFrame + Int64(stagingCount)
            return true
        }
        readerEOF = true
        return false
    }

    private func readFromAssetReader(
        fromFrame: Int64,
        count: Int,
        intoLeft left: inout [Float],
        intoRight right: inout [Float]
    ) {
        let curFrame = stagingStartFrame + Int64(stagingOffset)
        let stagedEnd = stagingStartFrame + Int64(stagingCount)
        if reader == nil || fromFrame < curFrame || fromFrame > stagedEnd + Self.maxSequentialSkipFrames {
            openAssetReader(at: fromFrame)
        } else if fromFrame > curFrame {
            var remainingSkip = fromFrame - curFrame
            while remainingSkip > 0 {
                let avail = stagingCount - stagingOffset
                if avail > 0 {
                    let take = min(Int64(avail), remainingSkip)
                    stagingOffset += Int(take)
                    remainingSkip -= take
                } else {
                    if !pullNextBuffer(requestedFrame: fromFrame) {
                        return
                    }
                    let newCur = stagingStartFrame + Int64(stagingOffset)
                    if newCur > fromFrame {
                        return
                    }
                    remainingSkip = max(0, fromFrame - newCur)
                }
            }
        }

        var written = 0
        while written < count {
            let avail = stagingCount - stagingOffset
            if avail <= 0 {
                if !pullNextBuffer(requestedFrame: fromFrame + Int64(written)) {
                    break
                }
                continue
            }
            let take = min(avail, count - written)
            for i in 0..<take {
                left[written + i] = stagingL[stagingOffset + i]
                right[written + i] = stagingR[stagingOffset + i]
            }
            stagingOffset += take
            written += take
        }
    }
}

final class StudioTimelineRenderer {
    private final class TrackScratch {
        var left: [Float]
        var right: [Float]
        var maxClipGain: [Float]
        init(capacity: Int) {
            left = [Float](repeating: 0, count: capacity)
            right = [Float](repeating: 0, count: capacity)
            maxClipGain = [Float](repeating: 0, count: capacity)
        }
        func ensureCapacity(_ capacity: Int) {
            if left.count < capacity {
                left = [Float](repeating: 0, count: capacity)
                right = [Float](repeating: 0, count: capacity)
                maxClipGain = [Float](repeating: 0, count: capacity)
            }
        }
    }

    let plan: StudioMixPlan
    private var clipCursors: [Int]
    private var readers: [StudioSourceReader?]
    private var readerInitFailed: [Bool]
    private var mixL: [Float]
    private var mixR: [Float]
    private var clipL: [Float]
    private var clipR: [Float]
    private var trackScratches = [Int: TrackScratch]()
    private var activeTracks = [Int]()
    private var activeTrackSet = Set<Int>()
    private var activeRegions = [StudioVolumeRegion]()

    init(plan: StudioMixPlan, initialCapacity: Int = 4096) {
        self.plan = plan
        clipCursors = [Int](repeating: 0, count: plan.lanes.count)
        readers = [StudioSourceReader?](repeating: nil, count: plan.lanes.count)
        readerInitFailed = [Bool](repeating: false, count: plan.lanes.count)
        let cap = max(1, initialCapacity)
        mixL = [Float](repeating: 0, count: cap)
        mixR = [Float](repeating: 0, count: cap)
        clipL = [Float](repeating: 0, count: cap)
        clipR = [Float](repeating: 0, count: cap)
    }

    func seek(toFrame frame: Int64) {
        for laneIdx in 0..<plan.lanes.count {
            let clips = plan.lanes[laneIdx].clips
            var lo = 0
            var hi = clips.count
            while lo < hi {
                let mid = (lo + hi) >> 1
                if clips[mid].endFrame <= frame {
                    lo = mid + 1
                } else {
                    hi = mid
                }
            }
            clipCursors[laneIdx] = lo
        }
    }

    private func readerForLane(_ laneIdx: Int) -> StudioSourceReader? {
        if let existing = readers[laneIdx] { return existing }
        if readerInitFailed[laneIdx] { return nil }
        let lane = plan.lanes[laneIdx]
        do {
            let r = try StudioSourceReader(path: lane.sourcePath, sourceChannel: lane.sourceChannel)
            readers[laneIdx] = r
            return r
        } catch {
            readerInitFailed[laneIdx] = true
            return nil
        }
    }

    private func scratchForTrack(_ track: Int, frameCount: Int) -> TrackScratch {
        if let existing = trackScratches[track] {
            existing.ensureCapacity(frameCount)
            return existing
        }
        let created = TrackScratch(capacity: max(4096, frameCount))
        trackScratches[track] = created
        return created
    }

    func renderBlock(startFrame: Int64, frameCount: Int) -> (left: [Float], right: [Float]) {
        var outL = mixL
        var outR = mixR
        renderBlock(startFrame: startFrame, frameCount: frameCount, intoLeft: &outL, intoRight: &outR)
        mixL = outL
        mixR = outR
        return (outL, outR)
    }

    func renderBlock(startFrame: Int64, frameCount: Int, intoLeft outL: inout [Float], intoRight outR: inout [Float]) {
        guard frameCount > 0 else { return }
        if outL.count < frameCount { outL = [Float](repeating: 0, count: frameCount) }
        if outR.count < frameCount { outR = [Float](repeating: 0, count: frameCount) }
        if clipL.count < frameCount { clipL = [Float](repeating: 0, count: frameCount) }
        if clipR.count < frameCount { clipR = [Float](repeating: 0, count: frameCount) }
        for i in 0..<frameCount {
            outL[i] = 0
            outR[i] = 0
        }

        let blockEndFrame = startFrame + Int64(frameCount)
        activeTracks.removeAll(keepingCapacity: true)
        activeTrackSet.removeAll(keepingCapacity: true)

        for laneIdx in 0..<plan.lanes.count {
            let clips = plan.lanes[laneIdx].clips
            var cursor = clipCursors[laneIdx]
            while cursor < clips.count && clips[cursor].endFrame <= startFrame {
                cursor += 1
            }
            clipCursors[laneIdx] = cursor
            var idx = cursor
            while idx < clips.count && clips[idx].startFrame < blockEndFrame {
                let pc = clips[idx]
                let a = max(startFrame, pc.startFrame)
                let b = min(blockEndFrame, pc.endFrame)
                let n = Int(b - a)
                if n > 0, let reader = readerForLane(laneIdx) {
                    let srcStart = pc.sourceStartFrame + (a - pc.startFrame)
                    reader.read(fromFrame: srcStart, count: n, intoLeft: &clipL, intoRight: &clipR)
                    let scratch = scratchForTrack(pc.clip.track, frameCount: frameCount)
                    if activeTrackSet.insert(pc.clip.track).inserted {
                        activeTracks.append(pc.clip.track)
                        for i in 0..<frameCount {
                            scratch.left[i] = 0
                            scratch.right[i] = 0
                            scratch.maxClipGain[i] = 0
                        }
                    }
                    let dstBase = Int(a - startFrame)
                    let fadeIn = pc.clip.fadeIn
                    let fadeOut = pc.clip.fadeOut
                    let duration = pc.duration
                    let baseClipGain = pc.clip.gain
                    if fadeIn == 0 && fadeOut == 0 {
                        let g = Float(baseClipGain)
                        for i in 0..<n {
                            let d = dstBase + i
                            scratch.left[d] += clipL[i] * g
                            scratch.right[d] += clipR[i] * g
                            if g > scratch.maxClipGain[d] { scratch.maxClipGain[d] = g }
                        }
                    } else {
                        let localStartFrame = a - pc.startFrame
                        let invSR = 1.0 / StudioMixPlan.sampleRate
                        for i in 0..<n {
                            let localT = Double(localStartFrame + Int64(i)) * invSR
                            let incoming = fadeIn > 0 ? min(1.0, max(0.0, localT / fadeIn)) : 1.0
                            let outgoing = fadeOut > 0 ? min(1.0, max(0.0, (duration - localT) / fadeOut)) : 1.0
                            let g = Float(baseClipGain * min(incoming, outgoing))
                            let d = dstBase + i
                            scratch.left[d] += clipL[i] * g
                            scratch.right[d] += clipR[i] * g
                            if g > scratch.maxClipGain[d] { scratch.maxClipGain[d] = g }
                        }
                    }
                }
                idx += 1
            }
        }

        let invSR = 1.0 / StudioMixPlan.sampleRate
        for trackID in activeTracks {
            guard let scratch = trackScratches[trackID] else { continue }
            let tv = plan.trackVolumes[trackID]
            let baseGain = tv?.gain ?? 1.0
            let timeOffset = tv?.timeOffset ?? 0.0
            let blockStartSec = Double(startFrame) * invSR + timeOffset
            let blockEndSec = Double(blockEndFrame) * invSR + timeOffset

            activeRegions.removeAll(keepingCapacity: true)
            if let regions = tv?.regions, !regions.isEmpty {
                for r in regions {
                    if r.start > blockEndSec { break }
                    if r.end >= blockStartSec {
                        activeRegions.append(r)
                    }
                }
            }

            if activeRegions.isEmpty {
                let tg = Float(baseGain)
                for i in 0..<frameCount {
                    var l = scratch.left[i] * tg
                    var r = scratch.right[i] * tg
                    if scratch.maxClipGain[i] * tg > 1.000001 {
                        l = studioSoftLimit(l)
                        r = studioSoftLimit(r)
                    }
                    outL[i] += l
                    outR[i] += r
                }
            } else {
                for i in 0..<frameCount {
                    let t = Double(startFrame + Int64(i)) * invSR + timeOffset
                    var mul = 1.0
                    for reg in activeRegions {
                        mul *= reg.multiplier(at: t)
                    }
                    let tg = Float(baseGain * mul)
                    var l = scratch.left[i] * tg
                    var r = scratch.right[i] * tg
                    if scratch.maxClipGain[i] * tg > 1.000001 {
                        l = studioSoftLimit(l)
                        r = studioSoftLimit(r)
                    }
                    outL[i] += l
                    outR[i] += r
                }
            }
        }

        for i in 0..<frameCount {
            let l = outL[i]
            let r = outR[i]
            outL[i] = l.isFinite ? max(-1.0, min(1.0, l)) : 0
            outR[i] = r.isFinite ? max(-1.0, min(1.0, r)) : 0
        }
    }
}

final class AudioEngine {
    private static let silenceSource = Result { try StudioSilenceSource() }
    private static let streamFormat = AVAudioFormat(standardFormatWithSampleRate: StudioMixPlan.sampleRate, channels: 2)!
    private static let initialChunkFrames = 2048
    private static let chunkFrames = 4096
    private static let targetLookaheadBuffers = 8

    private final class StreamSession {
        let token = UUID()
        let generation: UUID
        let playbackID: String
        let renderer: StudioTimelineRenderer
        let totalFrames: Int64
        let lock = NSLock()
        var nextFrame: Int64
        var queuedBuffers = 0
        var finishedScheduling = false
        var sampleL = [Float](repeating: 0, count: chunkFrames)
        var sampleR = [Float](repeating: 0, count: chunkFrames)

        init(generation: UUID, playbackID: String, renderer: StudioTimelineRenderer, startFrame: Int64) {
            self.generation = generation
            self.playbackID = playbackID
            self.renderer = renderer
            self.totalFrames = renderer.plan.totalFrames
            self.nextFrame = startFrame
        }
    }

    var eventHandler: ((String, [String: Any]) -> Void)?
    private var engine: AVAudioEngine?
    private var playerNode: AVAudioPlayerNode?
    private var timePitchNode: AVAudioUnitTimePitch?
    private let playbackQueue = DispatchQueue(label: "studio.audio.playback", qos: .userInteractive)
    private let playbackLock = NSLock()
    private var activeStream: StreamSession?
    private var configChangeObserver: NSObjectProtocol?
    private var playbackTimer: Timer?
    private var activePlan: StudioMixPlan?
    private var activeDuration = 0.0
    private var isPlaying = false
    private var playbackAnchorTime = 0.0
    private var lastKnownTime = 0.0
    private var streamStartHostTime: UInt64 = 0
    private var requestedRate: Float = 1
    private var playbackGeneration = UUID()
    private var activePlaybackID = ""
    private var testAudioTap: ((AVAudioPCMBuffer, AVAudioTime) -> Void)?
    private var testAudioTapInstalled = false
    var mutedForTesting = false
    #if os(iOS)
    private var interruptionObserver: NSObjectProtocol?
    private var routeChangeObserver: NSObjectProtocol?
    private var audioSessionConfigured = false
    #endif

    init() {
        #if os(iOS)
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            guard let self,
                  let info = notification.userInfo,
                  let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: rawType),
                  type == .began else { return }
            self.pause()
        }
        routeChangeObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            guard let self,
                  let info = notification.userInfo,
                  let rawReason = info[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason),
                  reason == .oldDeviceUnavailable else { return }
            self.pause()
        }
        #endif
    }

    deinit {
        playbackTimer?.invalidate()
        playbackLock.lock()
        activeStream = nil
        playerNode?.stop()
        playbackLock.unlock()
        if testAudioTapInstalled {
            timePitchNode?.removeTap(onBus: 0)
            testAudioTapInstalled = false
        }
        engine?.stop()
        if let configChangeObserver { NotificationCenter.default.removeObserver(configChangeObserver) }
        #if os(iOS)
        if let interruptionObserver { NotificationCenter.default.removeObserver(interruptionObserver) }
        if let routeChangeObserver { NotificationCenter.default.removeObserver(routeChangeObserver) }
        #endif
    }

    func installTestAudioTap(_ handler: @escaping (AVAudioPCMBuffer, AVAudioTime) -> Void) {
        testAudioTap = handler
        if let tp = timePitchNode, !testAudioTapInstalled {
            tp.installTap(onBus: 0, bufferSize: 2048, format: Self.streamFormat) { [weak self] buffer, time in
                self?.testAudioTap?(buffer, time)
            }
            testAudioTapInstalled = true
        }
    }

    func removeTestAudioTap() {
        testAudioTap = nil
        if testAudioTapInstalled {
            timePitchNode?.removeTap(onBus: 0)
            testAudioTapInstalled = false
        }
    }

    private func ensureEngineReady() throws -> (engine: AVAudioEngine, playerNode: AVAudioPlayerNode, timePitchNode: AVAudioUnitTimePitch) {
        if let engine, let playerNode, let timePitchNode {
            engine.mainMixerNode.outputVolume = mutedForTesting ? 0.0 : 1.0
            if let _ = testAudioTap, !testAudioTapInstalled {
                timePitchNode.installTap(onBus: 0, bufferSize: 2048, format: Self.streamFormat) { [weak self] buffer, time in
                    self?.testAudioTap?(buffer, time)
                }
                testAudioTapInstalled = true
            }
            if !engine.isRunning {
                try engine.start()
            }
            return (engine, playerNode, timePitchNode)
        }
        let eng = AVAudioEngine()
        let node = AVAudioPlayerNode()
        let tp = AVAudioUnitTimePitch()
        eng.attach(node)
        eng.attach(tp)
        eng.connect(node, to: tp, format: Self.streamFormat)
        eng.connect(tp, to: eng.mainMixerNode, format: Self.streamFormat)
        eng.mainMixerNode.outputVolume = mutedForTesting ? 0.0 : 1.0
        if let _ = testAudioTap {
            tp.installTap(onBus: 0, bufferSize: 2048, format: Self.streamFormat) { [weak self] buffer, time in
                self?.testAudioTap?(buffer, time)
            }
            testAudioTapInstalled = true
        }
        if let configChangeObserver { NotificationCenter.default.removeObserver(configChangeObserver) }
        configChangeObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: eng,
            queue: .main
        ) { [weak self] _ in
            guard let self, self.isPlaying, let plan = self.activePlan else { return }
            let resumeTime = self.currentPlaybackTime()
            do {
                try self.startStreaming(plan: plan, startTime: resumeTime, generation: self.playbackGeneration, playbackID: self.activePlaybackID)
            } catch {
                self.pause()
            }
        }
        try eng.start()
        engine = eng
        playerNode = node
        timePitchNode = tp
        return (eng, node, tp)
    }

    private func currentPlaybackTime() -> Double {
        guard isPlaying, let node = playerNode,
              let nodeTime = node.lastRenderTime,
              nodeTime.isSampleTimeValid,
              nodeTime.isHostTimeValid,
              nodeTime.hostTime >= streamStartHostTime,
              let pt = node.playerTime(forNodeTime: nodeTime),
              pt.sampleRate > 0 else {
            return min(activeDuration, max(0, lastKnownTime))
        }
        let elapsed = Double(pt.sampleTime) / pt.sampleRate
        guard elapsed.isFinite, elapsed >= 0 else {
            return min(activeDuration, max(0, lastKnownTime))
        }
        let computed = min(activeDuration, max(0, playbackAnchorTime + elapsed))
        lastKnownTime = computed
        return computed
    }

    #if os(iOS)
    private func activateAudioSessionIfNeeded() {
        guard !mutedForTesting else { return }
        let session = AVAudioSession.sharedInstance()
        if !audioSessionConfigured {
            try? session.setCategory(.playback, mode: .spokenAudio, options: [.allowAirPlay])
            audioSessionConfigured = true
        }
        try? session.setActive(true)
    }
    #endif

    static func inspect(url: URL, channelIndex: Int? = nil, progress: ((Double) -> Void)? = nil) throws -> [String: Any] {
        let asset = AVURLAsset(url: url)
        guard let track = asset.tracks(withMediaType: .audio).first else { throw StudioError.message("\(url.lastPathComponent) does not contain readable audio.") }
        let duration = CMTimeGetSeconds(asset.duration)
        guard duration.isFinite, duration > 0 else { throw StudioError.message("The audio file is empty or its duration cannot be read.") }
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
        let peakCount = max(1, min(360_000, Int(ceil(duration * 100))))
        var peaks = [Float](repeating: 0, count: peakCount)
        var sampleRate = 48_000.0
        var channels = 1
        var lastProgress = -1.0
        while let sample = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sample),
                  let description = CMSampleBufferGetFormatDescription(sample),
                  let format = CMAudioFormatDescriptionGetStreamBasicDescription(description) else { continue }
            sampleRate = format.pointee.mSampleRate
            channels = Int(format.pointee.mChannelsPerFrame)
            if let chIdx = channelIndex, chIdx < 0 || chIdx >= channels {
                reader.cancelReading()
                throw StudioError.message("This audio file does not contain channel \(chIdx + 1).")
            }
            let frames = CMSampleBufferGetNumSamples(sample)
            let timestamp = max(0, CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample)))
            var pointer: UnsafeMutablePointer<Int8>?
            var totalLength = 0
            let status = CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLength, dataPointerOut: &pointer)
            if status == kCMBlockBufferNoErr, let pointer = pointer {
                pointer.withMemoryRebound(to: Float.self, capacity: totalLength / 4) { samples in
                    let safeFrames = min(frames, totalLength / 4 / max(1, channels))
                    for frame in 0..<safeFrames {
                        let peakIndex = min(peakCount - 1, max(0, Int((timestamp + Double(frame) / sampleRate) / duration * Double(peakCount))))
                        let value: Float
                        if let chIdx = channelIndex {
                            value = abs(samples[frame * channels + chIdx])
                        } else {
                            var peakVal: Float = 0
                            for channel in 0..<channels { peakVal = max(peakVal, abs(samples[frame * channels + channel])) }
                            value = peakVal
                        }
                        peaks[peakIndex] = max(peaks[peakIndex], value.isFinite ? min(1, value) : 0)
                    }
                }
            }
            let fraction = min(1, timestamp / duration)
            if fraction - lastProgress >= 0.025 { progress?(fraction); lastProgress = fraction }
        }
        if reader.status == .failed { throw reader.error ?? StudioError.message("Audio decoding failed.") }
        progress?(1)
        var result: [String: Any] = [
            "id": UUID().uuidString, "name": url.lastPathComponent, "path": url.path,
            "duration": duration, "sampleRate": sampleRate, "channels": channelIndex == nil ? channels : 1,
            "peaks": peaks.map { Double($0) }
        ]
        if let chIdx = channelIndex {
            result["channelIndex"] = chIdx
            result["sourceChannels"] = channels
        }
        return result
    }

    static func inspectSplitStereo(url: URL, displayName: String? = nil, progress: ((Double) -> Void)? = nil) throws -> [[String: Any]] {
        let asset = AVURLAsset(url: url)
        guard let track = asset.tracks(withMediaType: .audio).first else { throw StudioError.message("\(url.lastPathComponent) does not contain readable audio.") }
        let duration = CMTimeGetSeconds(asset.duration)
        guard duration.isFinite, duration > 0 else { throw StudioError.message("The audio file is empty or its duration cannot be read.") }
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
        let peakCount = max(1, min(360_000, Int(ceil(duration * 100))))
        var leftPeaks = [Float](repeating: 0, count: peakCount)
        var rightPeaks = [Float](repeating: 0, count: peakCount)
        var sampleRate = 48_000.0
        var channels = 0
        var lastProgress = -1.0
        while let sample = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sample),
                  let description = CMSampleBufferGetFormatDescription(sample),
                  let format = CMAudioFormatDescriptionGetStreamBasicDescription(description) else { continue }
            sampleRate = format.pointee.mSampleRate
            channels = Int(format.pointee.mChannelsPerFrame)
            if channels < 2 {
                reader.cancelReading()
                throw StudioError.message("This audio file is mono (1 channel) and cannot be split into left and right speaker tracks.")
            }
            let frames = CMSampleBufferGetNumSamples(sample)
            let timestamp = max(0, CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample)))
            var pointer: UnsafeMutablePointer<Int8>?
            var totalLength = 0
            let status = CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLength, dataPointerOut: &pointer)
            if status == kCMBlockBufferNoErr, let pointer = pointer {
                pointer.withMemoryRebound(to: Float.self, capacity: totalLength / 4) { samples in
                    let safeFrames = min(frames, totalLength / 4 / max(1, channels))
                    for frame in 0..<safeFrames {
                        let peakIndex = min(peakCount - 1, max(0, Int((timestamp + Double(frame) / sampleRate) / duration * Double(peakCount))))
                        let lVal = abs(samples[frame * channels])
                        let rVal = abs(samples[frame * channels + 1])
                        leftPeaks[peakIndex] = max(leftPeaks[peakIndex], lVal.isFinite ? min(1, lVal) : 0)
                        rightPeaks[peakIndex] = max(rightPeaks[peakIndex], rVal.isFinite ? min(1, rVal) : 0)
                    }
                }
            }
            let fraction = min(1, timestamp / duration)
            if fraction - lastProgress >= 0.025 { progress?(fraction); lastProgress = fraction }
        }
        if reader.status == .failed { throw reader.error ?? StudioError.message("Audio decoding failed.") }
        guard channels >= 2 else {
            throw StudioError.message("This audio file is mono (1 channel) and cannot be split into left and right speaker tracks.")
        }
        progress?(1)
        let rawBase = (displayName?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? url.lastPathComponent
        let stem = URL(fileURLWithPath: rawBase).deletingPathExtension().lastPathComponent
        let baseName = stem.isEmpty ? rawBase : stem
        return [
            [
                "id": UUID().uuidString, "name": "\(baseName) (Left)", "path": url.path,
                "duration": duration, "sampleRate": sampleRate, "channels": 1,
                "sourceChannels": channels, "channelIndex": 0,
                "peaks": leftPeaks.map { Double($0) }
            ],
            [
                "id": UUID().uuidString, "name": "\(baseName) (Right)", "path": url.path,
                "duration": duration, "sampleRate": sampleRate, "channels": 1,
                "sourceChannels": channels, "channelIndex": 1,
                "peaks": rightPeaks.map { Double($0) }
            ]
        ]
    }

    private struct CachedAudioAsset {
        let size: Int64
        let mtime: TimeInterval
        let asset: AVURLAsset
        let track: AVAssetTrack
        let duration: Double
    }
    private static let assetCacheLock = NSLock()
    private static var assetCache = [String: CachedAudioAsset]()

    fileprivate static func cachedAudioAsset(at path: String) throws -> (asset: AVURLAsset, track: AVAssetTrack, duration: Double) {
        let fm = FileManager.default
        guard fm.fileExists(atPath: path) else { throw StudioError.message("Audio file not found: \(path)") }
        let attrs = try? fm.attributesOfItem(atPath: path)
        let size = (attrs?[.size] as? NSNumber)?.int64Value ?? -1
        let mtime = (attrs?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? -1
        let key = URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path
        assetCacheLock.lock()
        if let hit = assetCache[key], hit.size == size, hit.mtime == mtime {
            assetCacheLock.unlock()
            return (hit.asset, hit.track, hit.duration)
        }
        assetCacheLock.unlock()
        let asset = AVURLAsset(url: URL(fileURLWithPath: path))
        guard let audioTrack = asset.tracks(withMediaType: .audio).first else {
            throw StudioError.message("Cannot read audio in \(URL(fileURLWithPath: path).lastPathComponent).")
        }
        let duration = CMTimeGetSeconds(asset.duration)
        if size >= 0 {
            assetCacheLock.lock()
            if assetCache.count > 64 { assetCache.removeAll() }
            assetCache[key] = CachedAudioAsset(size: size, mtime: mtime, asset: asset, track: audioTrack, duration: duration)
            assetCacheLock.unlock()
        }
        return (asset, audioTrack, duration)
    }

    static func composition(payload: [String: Any]) throws -> AVMutableComposition {
        try render(payload: payload).composition
    }

    static func render(payload: [String: Any], buildMix: Bool = true) throws -> StudioRender {
        let sources = try (payload["sources"] as? [[String: Any]] ?? []).map { try StudioSource($0) }
        let clips = try (payload["clips"] as? [[String: Any]] ?? []).map { try StudioClip($0) }.sorted { $0.start < $1.start }
        let parsedTrackVolumes = try (payload["tracks"] as? [[String: Any]] ?? []).map { try StudioTrackVolume($0) }
        var trackVolumeMap = [Int: StudioTrackVolume]()
        for tv in parsedTrackVolumes { trackVolumeMap[tv.track] = tv }
        guard !clips.isEmpty else { throw StudioError.message("Add some audio to the timeline first.") }
        var sourceMap = [String: StudioSource]()
        for source in sources { sourceMap[source.id] = source }
        var assets = [String: (asset: AVURLAsset, track: AVAssetTrack, duration: Double)]()
        let composition = AVMutableComposition()
        var lanes = [(track: Int, sourceKey: String, end: Double, cmEnd: CMTime, compositionTrack: AVMutableCompositionTrack)]()
        var trackLastEnvelope = [Int: Int]()
        var envelopes = [StudioRender.Envelope]()
        envelopes.reserveCapacity(clips.count)
        for var clip in clips {
            let sourceTrack: AVAssetTrack
            let actualDuration: Double
            let sourceKey: String
            let sourceChannel: Int?
            if clip.isSilence {
                sourceTrack = try silenceSource.get().track
                actualDuration = clip.duration
                sourceKey = "__silence__"
                sourceChannel = nil
            } else {
                guard let source = sourceMap[clip.sourceID] else { throw StudioError.message("A clip's source file is missing from the project.") }
                let loaded: (asset: AVURLAsset, track: AVAssetTrack, duration: Double)
                if let existing = assets[source.id] {
                    loaded = existing
                } else {
                    loaded = try cachedAudioAsset(at: source.effectivePath)
                    assets[source.id] = loaded
                }
                let assetDuration = loaded.duration
                guard clip.sourceStart < assetDuration else { throw StudioError.message("A clip begins past the end of its source audio.") }
                sourceTrack = loaded.track
                actualDuration = min(clip.duration, assetDuration - clip.sourceStart)
                sourceKey = source.id
                sourceChannel = source.effectiveChannelIndex
            }
            // Keep each composition lane homogeneous in source/format so
            // MTAudioProcessingTap never hits a mid-track codec or sample-rate switch.
            let index: Int
            if let available = lanes.firstIndex(where: { $0.track == clip.track && $0.sourceKey == sourceKey && $0.end <= clip.start + 0.000001 }) {
                index = available
            } else {
                guard let newTrack = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else {
                    throw StudioError.message("Cannot create an audio track.")
                }
                lanes.append((clip.track, sourceKey, 0, .zero, newTrack)); index = lanes.count - 1
            }
            let cmStart = CMTime(seconds: clip.start, preferredTimescale: 48_000)
            let laneEnd = lanes[index].cmEnd
            let insertBase: CMTime
            if CMTimeCompare(laneEnd, cmStart) > 0, CMTimeGetSeconds(CMTimeSubtract(laneEnd, cmStart)) <= 2.0 / 48_000.0 {
                insertBase = laneEnd
            } else {
                insertBase = cmStart
            }
            if clip.isSilence {
                // A real zero-PCM segment is necessary: AVFoundation drops empty
                // ranges at the end and cannot export an entirely empty track.
                var offset = 0.0
                var cursorCM = insertBase
                while offset < actualDuration - 0.5 / 48_000 {
                    let length = min(StudioSilenceSource.duration, actualDuration - offset)
                    let durCM = CMTime(seconds: length, preferredTimescale: 48_000)
                    let range = CMTimeRange(start: .zero, duration: durCM)
                    try lanes[index].compositionTrack.insertTimeRange(range, of: sourceTrack, at: cursorCM)
                    cursorCM = CMTimeAdd(cursorCM, durCM)
                    offset += length
                }
                lanes[index].cmEnd = cursorCM
            } else {
                let durCM = CMTime(seconds: actualDuration, preferredTimescale: 48_000)
                let range = CMTimeRange(start: CMTime(seconds: clip.sourceStart, preferredTimescale: 48_000), duration: durCM)
                try lanes[index].compositionTrack.insertTimeRange(range, of: sourceTrack, at: insertBase)
                lanes[index].cmEnd = CMTimeAdd(insertBase, durCM)
            }
            // De-click discontinuous, abutting edits without moving the splice
            // or changing an explicit fade. Leave continuous source splits alone.
            if let previous = trackLastEnvelope[clip.track], !clip.isSilence, !envelopes[previous].clip.isSilence {
                let left = envelopes[previous]
                if abs(left.clip.start + left.duration - clip.start) < 0.000001 {
                    let continuous = left.clip.sourceID == clip.sourceID &&
                        abs(left.clip.sourceStart + left.duration - clip.sourceStart) < 0.000001
                    if !continuous && left.clip.fadeOut == 0 && clip.fadeIn == 0 {
                        envelopes[previous].clip.fadeOut = max(0, min(0.005, left.duration / 2, left.duration - left.clip.fadeIn))
                        clip.fadeIn = max(0, min(0.005, actualDuration / 2, actualDuration - clip.fadeOut))
                    }
                }
            }
            if !clip.isSilence {
                if let previous = trackLastEnvelope[clip.track] {
                    let prevEnd = envelopes[previous].clip.start + envelopes[previous].duration
                    if clip.start + actualDuration >= prevEnd - 0.000001 {
                        trackLastEnvelope[clip.track] = envelopes.count
                    }
                } else {
                    trackLastEnvelope[clip.track] = envelopes.count
                }
            }
            envelopes.append((clip, actualDuration, lanes[index].compositionTrack, sourceChannel))
            lanes[index].end = clip.start + actualDuration
        }
        let audioMix = buildMix ? try mixStarting(at: 0, envelopes: envelopes, trackVolumes: trackVolumeMap) : AVMutableAudioMix()
        return StudioRender(composition: composition, audioMix: audioMix, envelopes: envelopes, trackVolumes: trackVolumeMap)
    }

    private static func mixStarting(at position: Double, rendered: StudioRender) throws -> AVMutableAudioMix {
        try mixStarting(at: position, envelopes: rendered.envelopes, trackVolumes: rendered.trackVolumes)
    }

    private struct LaneEnvelopeState {
        var volume: Float
        /// Start time of an open bare `setVolume(_:at:)` point hold (no trailing ramp).
        /// `AVAssetReaderAudioMixOutput` linearly interpolates out of a bare `setVolume`
        /// point toward any later different volume unless closed by a constant ramp.
        var flatStart: CMTime?
    }

    private static func mixStarting(at position: Double, envelopes: [StudioRender.Envelope], trackVolumes: [Int: StudioTrackVolume]) throws -> AVMutableAudioMix {
        var parameters = [CMPersistentTrackID: AVMutableAudioMixInputParameters]()
        var laneLogicalTrack = [CMPersistentTrackID: Int]()
        var laneSourceChannel = [CMPersistentTrackID: Int]()
        var laneBoosts = [CMPersistentTrackID: [TrackVolumeTapContext.ClipBoost]]()
        var laneState = [CMPersistentTrackID: LaneEnvelopeState]()
        for envelope in envelopes where envelope.clip.start + envelope.duration > position {
            let id = envelope.track.trackID
            let initialize = parameters[id] == nil
            if initialize {
                parameters[id] = AVMutableAudioMixInputParameters(track: envelope.track)
                laneLogicalTrack[id] = envelope.clip.track
                if let ch = envelope.sourceChannel { laneSourceChannel[id] = ch }
            }
            if envelope.clip.gain > 1.0 {
                laneBoosts[id, default: []].append(TrackVolumeTapContext.ClipBoost(
                    start: envelope.clip.start,
                    end: envelope.clip.start + envelope.duration,
                    boost: envelope.clip.gain
                ))
            }
            laneState[id] = applyEnvelope(
                clip: envelope.clip,
                duration: envelope.duration,
                parameters: parameters[id]!,
                startingAt: position,
                initialize: initialize,
                previousState: laneState[id]
            )
        }
        for (compTrackID, params) in parameters {
            let logicalTrack = laneLogicalTrack[compTrackID]
            let tv = logicalTrack.flatMap { trackVolumes[$0] }
            let boosts = laneBoosts[compTrackID] ?? []
            let sourceChannel = laneSourceChannel[compTrackID]
            if tv?.needsTap == true || !boosts.isEmpty || sourceChannel != nil {
                let effectiveTV = try tv ?? StudioTrackVolume(["id": logicalTrack ?? 0, "gain": 1.0])
                params.audioTapProcessor = try makeTrackVolumeTap(context: TrackVolumeTapContext(effectiveTV, clipBoosts: boosts, sourceChannel: sourceChannel))
            }
        }
        let mix = AVMutableAudioMix()
        mix.inputParameters = Array(parameters.values)
        return mix
    }

    @discardableResult
    private static func applyEnvelope(
        clip: StudioClip,
        duration: Double,
        parameters: AVMutableAudioMixInputParameters,
        startingAt position: Double = 0,
        initialize: Bool = false,
        previousState: LaneEnvelopeState? = nil
    ) -> LaneEnvelopeState {
        let scale = min(1, duration / max(duration, clip.fadeIn + clip.fadeOut))
        let fadeIn = clip.fadeIn * scale, fadeOut = clip.fadeOut * scale
        func time(_ offset: Double) -> CMTime { CMTime(seconds: clip.start + offset, preferredTimescale: 48_000) }
        let gain = Float(min(1.0, clip.gain))
        let offset = max(0, position - clip.start)
        let hasFadeIn = fadeIn > offset
        let hasFadeOut = fadeOut > 0 && offset < duration
        func volume(_ localTime: Double) -> Float {
            let incoming = fadeIn > 0 ? min(1, localTime / fadeIn) : 1
            let outgoing = fadeOut > 0 ? min(1, max(0, duration - localTime) / fadeOut) : 1
            return gain * Float(min(incoming, outgoing))
        }
        let startVol = volume(offset)
        let startTime = time(offset)
        // Skip redundant flat-volume keyframes on fragmented timelines: AVFoundation's
        // sorted volume ramp array scales superlinearly with thousands of no-op points.
        if !initialize && !hasFadeIn && !hasFadeOut, let prev = previousState, abs(startVol - prev.volume) < 1e-6 {
            return prev
        }
        // Close any open point-setVolume span with a flat ramp before changing level so
        // AVAssetReaderAudioMixOutput does not linearly attenuate preceding clips.
        if let prev = previousState, let flatStart = prev.flatStart,
           abs(startVol - prev.volume) >= 1e-6,
           CMTimeCompare(startTime, flatStart) > 0 {
            parameters.setVolumeRamp(
                fromStartVolume: prev.volume,
                toEndVolume: prev.volume,
                timeRange: CMTimeRange(start: flatStart, end: startTime)
            )
        }
        // AVFoundation can restart a ramp when its playback/read range begins
        // inside it. Anchor its interpolated level explicitly at each seek.
        var flatStart: CMTime? = nil
        if initialize {
            parameters.setVolume(startVol, at: .zero)
            if hasFadeIn || hasFadeOut {
                parameters.setVolume(startVol, at: startTime)
            } else {
                flatStart = .zero
            }
        } else if previousState == nil || abs(startVol - previousState!.volume) >= 1e-6 {
            parameters.setVolume(startVol, at: startTime)
            if !hasFadeIn && !hasFadeOut {
                flatStart = startTime
            }
        } else if !hasFadeIn && !hasFadeOut {
            flatStart = previousState?.flatStart
        }
        var endVol = startVol
        if hasFadeIn {
            parameters.setVolumeRamp(fromStartVolume: startVol, toEndVolume: gain, timeRange: CMTimeRange(start: startTime, end: time(fadeIn)))
            endVol = gain
        }
        if hasFadeOut {
            let beginning = max(offset, duration - fadeOut)
            parameters.setVolumeRamp(fromStartVolume: volume(beginning), toEndVolume: 0, timeRange: CMTimeRange(start: time(beginning), end: time(duration)))
            endVol = 0
        }
        return LaneEnvelopeState(volume: endVol, flatStart: flatStart)
    }

    private func startPlaybackTimer(generation: UUID, playbackID: String) {
        playbackTimer?.invalidate()
        let timer = Timer(timeInterval: 1.0 / 30.0, repeats: true) { [weak self] t in
            guard let self, self.isPlaying, self.playbackGeneration == generation else {
                t.invalidate()
                return
            }
            let current = self.currentPlaybackTime()
            let currentRate = Double(self.requestedRate)
            self.eventHandler?("playback", [
                "time": current,
                "playing": true,
                "rate": currentRate,
                "playbackId": playbackID
            ])
        }
        RunLoop.main.add(timer, forMode: .common)
        playbackTimer = timer
    }

    private func renderChunkBuffer(session: StreamSession, count: Int) -> (buffer: AVAudioPCMBuffer, isFinal: Bool)? {
        let remaining = session.totalFrames - session.nextFrame
        guard remaining > 0 else {
            session.finishedScheduling = true
            return nil
        }
        let n = Int(min(Int64(count), remaining))
        let start = session.nextFrame
        session.renderer.renderBlock(startFrame: start, frameCount: n, intoLeft: &session.sampleL, intoRight: &session.sampleR)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: Self.streamFormat, frameCapacity: AVAudioFrameCount(n)) else {
            return nil
        }
        buffer.frameLength = AVAudioFrameCount(n)
        if let dstL = buffer.floatChannelData?[0], let dstR = buffer.floatChannelData?[1] {
            session.sampleL.withUnsafeBufferPointer { srcL in
                dstL.update(from: srcL.baseAddress!, count: n)
            }
            session.sampleR.withUnsafeBufferPointer { srcR in
                dstR.update(from: srcR.baseAddress!, count: n)
            }
        }
        session.nextFrame += Int64(n)
        let isFinal = session.nextFrame >= session.totalFrames
        if isFinal {
            session.finishedScheduling = true
        }
        return (buffer, isFinal)
    }

    private func fillLookahead(for session: StreamSession, firstChunk: Bool = false) {
        let target = Self.targetLookaheadBuffers
        while true {
            playbackLock.lock()
            let isCurrent = activeStream?.token == session.token
            playbackLock.unlock()
            guard isCurrent else { return }

            session.lock.lock()
            let shouldSchedule = !session.finishedScheduling && session.queuedBuffers < target
            let chunkCount = firstChunk ? Self.initialChunkFrames : Self.chunkFrames
            if !shouldSchedule {
                session.lock.unlock()
                return
            }
            let rendered = renderChunkBuffer(session: session, count: chunkCount)
            if rendered != nil {
                session.queuedBuffers += 1
            }
            session.lock.unlock()

            guard let (buffer, isFinal) = rendered else { return }
            let token = session.token
            let generation = session.generation
            let playbackID = session.playbackID

            playbackLock.lock()
            guard activeStream?.token == token, let node = playerNode else {
                playbackLock.unlock()
                return
            }
            if isFinal {
                node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                    session.lock.lock()
                    session.queuedBuffers = max(0, session.queuedBuffers - 1)
                    session.lock.unlock()
                    DispatchQueue.main.async { [weak self] in
                        guard let self else { return }
                        self.playbackLock.lock()
                        let stillCurrent = self.activeStream?.token == token
                        if stillCurrent {
                            self.activeStream = nil
                            self.playerNode?.stop()
                        }
                        self.playbackLock.unlock()
                        guard stillCurrent, self.playbackGeneration == generation else { return }
                        self.playbackTimer?.invalidate()
                        self.playbackTimer = nil
                        self.isPlaying = false
                        self.lastKnownTime = self.activeDuration
                        self.engine?.pause()
                        self.eventHandler?("playback", [
                            "time": self.activeDuration,
                            "playing": false,
                            "rate": 0.0,
                            "playbackId": playbackID
                        ])
                    }
                }
            } else {
                node.scheduleBuffer(buffer, completionCallbackType: .dataConsumed) { [weak self] _ in
                    session.lock.lock()
                    session.queuedBuffers = max(0, session.queuedBuffers - 1)
                    session.lock.unlock()
                    self?.playbackQueue.async { [weak self] in
                        self?.fillLookahead(for: session)
                    }
                }
            }
            playbackLock.unlock()
            if firstChunk { return }
        }
    }

    private func startStreaming(plan: StudioMixPlan, startTime: Double, generation: UUID, playbackID: String) throws {
        let (_, node, tp) = try ensureEngineReady()
        tp.rate = requestedRate
        tp.bypass = abs(requestedRate - 1.0) < 1e-4

        let startFrame = max(0, min(plan.totalFrames, Int64((startTime * StudioMixPlan.sampleRate).rounded())))
        let renderer = StudioTimelineRenderer(plan: plan)
        renderer.seek(toFrame: startFrame)
        let session = StreamSession(generation: generation, playbackID: playbackID, renderer: renderer, startFrame: startFrame)

        playbackLock.lock()
        activeStream = session
        node.stop()
        playbackLock.unlock()

        playbackAnchorTime = startTime
        lastKnownTime = startTime
        isPlaying = true

        // Render and schedule the opening chunk synchronously for crisp startup, then fill lookahead asynchronously.
        fillLookahead(for: session, firstChunk: true)
        playbackQueue.async { [weak self] in
            self?.fillLookahead(for: session)
        }
        streamStartHostTime = mach_absolute_time()
        playbackLock.lock()
        if activeStream?.token == session.token {
            node.play()
        }
        playbackLock.unlock()
    }

    func play(payload: [String: Any]) throws -> [String: Any] {
        #if os(iOS)
        activateAudioSessionIfNeeded()
        #endif
        let plan = try StudioMixPlan(payload: payload)
        pause()
        let generation = UUID()
        playbackGeneration = generation
        let playbackID = payload["playbackId"] as? String ?? UUID().uuidString
        activePlaybackID = playbackID
        activeDuration = plan.totalDuration
        activePlan = plan
        requestedRate = Float(max(0.5, min(2.0, (payload["rate"] as? NSNumber)?.doubleValue ?? 1.0)))
        let requestedTime = (payload["time"] as? NSNumber)?.doubleValue ?? 0
        let startTime = min(activeDuration, max(0, requestedTime.isFinite ? requestedTime : 0))
        if plan.totalFrames == 0 || startTime >= activeDuration - 1.0 / 96_000.0 {
            lastKnownTime = activeDuration
            isPlaying = false
            eventHandler?("playback", ["time": activeDuration, "playing": false, "rate": 0.0, "playbackId": playbackID])
            return ["duration": activeDuration, "time": activeDuration, "playing": false, "rate": 0.0, "playbackId": playbackID]
        }
        try startStreaming(plan: plan, startTime: startTime, generation: generation, playbackID: playbackID)
        eventHandler?("playback", ["time": startTime, "playing": true, "rate": Double(requestedRate), "playbackId": playbackID])
        startPlaybackTimer(generation: generation, playbackID: playbackID)
        return ["duration": activeDuration, "time": startTime, "playing": true, "rate": Double(requestedRate), "playbackId": playbackID]
    }

    @discardableResult func pause() -> [String: Any] {
        let time = currentPlaybackTime()
        playbackGeneration = UUID()
        playbackTimer?.invalidate()
        playbackTimer = nil
        playbackLock.lock()
        activeStream = nil
        playerNode?.stop()
        playbackLock.unlock()
        isPlaying = false
        lastKnownTime = time
        engine?.pause()
        eventHandler?("playback", ["time": time, "playing": false, "rate": 0.0, "playbackId": activePlaybackID])
        return ["time": time, "playing": false, "rate": 0.0, "playbackId": activePlaybackID]
    }

    func setRate(rate: Double) -> [String: Any] {
        let clamped = Float(max(0.5, min(2.0, rate.isFinite ? rate : 1.0)))
        requestedRate = clamped
        let currentlyPlaying = isPlaying
        if currentlyPlaying, let tp = timePitchNode {
            tp.rate = clamped
            tp.bypass = abs(clamped - 1.0) < 1e-4
        }
        let current = currentPlaybackTime()
        if currentlyPlaying {
            eventHandler?("playback", ["time": current, "playing": true, "rate": Double(clamped), "playbackId": activePlaybackID])
        }
        return ["time": current, "playing": currentlyPlaying, "rate": Double(clamped), "playbackId": activePlaybackID]
    }

    func seek(time: Double) -> [String: Any] {
        let value = min(activeDuration, max(0, time.isFinite ? time : 0))
        let wasPlaying = isPlaying
        lastKnownTime = value
        if wasPlaying, let plan = activePlan {
            if plan.totalFrames == 0 || value >= activeDuration - 1.0 / 96_000.0 {
                pause()
                return ["time": value, "playbackId": activePlaybackID]
            }
            do {
                try startStreaming(plan: plan, startTime: value, generation: playbackGeneration, playbackID: activePlaybackID)
            } catch {
                pause()
                return ["time": value, "playbackId": activePlaybackID]
            }
        }
        eventHandler?("playback", [
            "time": value,
            "playing": wasPlaying,
            "rate": wasPlaying ? Double(requestedRate) : 0.0,
            "playbackId": activePlaybackID
        ])
        return ["time": value, "playbackId": activePlaybackID]
    }

    static func export(payload: [String: Any], to destination: URL, format: String, progress: @escaping (Double) -> Void, completion: @escaping (Error?) -> Void) {
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                try validateExportDestination(payload: payload, destination: destination)
                let plan = try StudioMixPlan(payload: payload)
                let temporary = destination.deletingLastPathComponent().appendingPathComponent(".\(UUID().uuidString).\(format)")
                if format == "wav" {
                    do {
                        try exportWAV(plan: plan, to: temporary, progress: progress)
                        try validateExportDestination(payload: payload, destination: destination)
                        try publish(temporary: temporary, destination: destination)
                        completion(nil)
                    } catch { try? FileManager.default.removeItem(at: temporary); throw error }
                } else {
                    do {
                        try exportM4A(plan: plan, to: temporary, progress: progress)
                        try validateExportDestination(payload: payload, destination: destination)
                        try publish(temporary: temporary, destination: destination)
                        completion(nil)
                    } catch { try? FileManager.default.removeItem(at: temporary); throw error }
                }
            } catch { completion(error) }
        }
    }

    /// Zero-latency (after discarding initial `lookaheadFrames` and flushing `lookaheadFrames` zeros)
    /// stereo-linked 5 ms lookahead soft-knee master-bus peak limiter for export paths.
    /// Completely transparent (unity gain) below -2.5 dBFS; soft-knee ceiling at -1.2 dBFS.
    private struct MasterBusLimiter {
        let lookaheadFrames: Int
        let channels: Int = 2
        private let threshold: Float = 0.7498942 // -2.5 dBFS
        private let ceiling: Float = 0.8709636   // -1.2 dBFS
        private let attackCoeff: Float
        private let releaseCoeff: Float
        private var envelope: Float = 0
        private var delayBuffer: [Float]
        private var writeIndex: Int = 0
        private var frameCounter: Int64 = 0
        private var dequeIndices: [Int64] = []
        private var dequePeaks: [Float] = []
        private var dequeHead: Int = 0

        init(sampleRate: Double) {
            self.lookaheadFrames = max(1, Int((0.005 * max(1.0, sampleRate)).rounded()))
            self.attackCoeff = exp(-1.0 / Float(max(1.0, 0.0015 * sampleRate)))
            self.releaseCoeff = exp(-1.0 / Float(max(1.0, 0.060 * sampleRate)))
            self.delayBuffer = [Float](repeating: 0, count: self.lookaheadFrames * 2)
            self.dequeIndices.reserveCapacity(64)
            self.dequePeaks.reserveCapacity(64)
        }

        mutating func pushStereo(left: Float, right: Float) -> (l: Float, r: Float)? {
            let cleanL = left.isFinite ? left : 0
            let cleanR = right.isFinite ? right : 0
            let incomingPeak = max(abs(cleanL), abs(cleanR))

            let idx = frameCounter
            let windowStart = idx - Int64(lookaheadFrames)
            while dequeHead < dequeIndices.count && dequeIndices[dequeHead] < windowStart {
                dequeHead += 1
            }
            while dequeIndices.count > dequeHead && dequePeaks.last! <= incomingPeak {
                dequeIndices.removeLast()
                dequePeaks.removeLast()
            }
            dequeIndices.append(idx)
            dequePeaks.append(incomingPeak)
            if dequeHead > 128 && dequeHead * 2 >= dequeIndices.count {
                dequeIndices.removeFirst(dequeHead)
                dequePeaks.removeFirst(dequeHead)
                dequeHead = 0
            }

            let laPeak = dequePeaks[dequeHead]
            if laPeak > envelope {
                envelope = attackCoeff * envelope + (1.0 - attackCoeff) * laPeak
            } else {
                envelope = releaseCoeff * envelope + (1.0 - releaseCoeff) * laPeak
            }

            let base = writeIndex * 2
            var out: (l: Float, r: Float)? = nil
            if frameCounter >= Int64(lookaheadFrames) {
                let dL = delayBuffer[base]
                let dR = delayBuffer[base + 1]
                let effEnv = max(envelope, max(abs(dL), abs(dR)))
                var gain: Float = 1.0
                if effEnv > threshold {
                    let excess = effEnv - threshold
                    let maxExcess = max(ceiling - threshold, 1e-4)
                    let compressed = threshold + maxExcess * tanh(excess / maxExcess)
                    gain = compressed / max(effEnv, 1e-6)
                }
                out = (max(-0.99, min(0.99, dL * gain)), max(-0.99, min(0.99, dR * gain)))
            }

            delayBuffer[base] = cleanL
            delayBuffer[base + 1] = cleanR
            writeIndex = (writeIndex + 1) % lookaheadFrames
            frameCounter += 1
            return out
        }
    }

    private static func makePCM16SampleBuffer(bytes: Data, frameCount: Int, sampleRate: Int, channelCount: Int, ptsFrame: Int64) throws -> CMSampleBuffer {
        var asbd = AudioStreamBasicDescription(
            mSampleRate: Float64(sampleRate),
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
            mBytesPerPacket: UInt32(channelCount * 2),
            mFramesPerPacket: 1,
            mBytesPerFrame: UInt32(channelCount * 2),
            mChannelsPerFrame: UInt32(channelCount),
            mBitsPerChannel: 16,
            mReserved: 0
        )
        var formatDesc: CMAudioFormatDescription?
        let fdStatus = CMAudioFormatDescriptionCreate(allocator: kCFAllocatorDefault, asbd: &asbd, layoutSize: 0, layout: nil, magicCookieSize: 0, magicCookie: nil, extensions: nil, formatDescriptionOut: &formatDesc)
        guard fdStatus == noErr, let formatDesc else {
            throw StudioError.message("Cannot create PCM format description for export.")
        }
        var blockBuffer: CMBlockBuffer?
        let byteCount = bytes.count
        let bbStatus = CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: byteCount, blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0, dataLength: byteCount, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &blockBuffer)
        guard bbStatus == kCMBlockBufferNoErr, let blockBuffer else {
            throw StudioError.message("Cannot allocate audio export buffer.")
        }
        let copyStatus = bytes.withUnsafeBytes { raw in
            CMBlockBufferReplaceDataBytes(with: raw.baseAddress!, blockBuffer: blockBuffer, offsetIntoDestination: 0, dataLength: byteCount)
        }
        guard copyStatus == kCMBlockBufferNoErr else {
            throw StudioError.message("Cannot copy audio samples for export.")
        }
        var sampleBuffer: CMSampleBuffer?
        let pts = CMTime(value: ptsFrame, timescale: Int32(sampleRate))
        let sbStatus = CMAudioSampleBufferCreateReadyWithPacketDescriptions(
            allocator: kCFAllocatorDefault,
            dataBuffer: blockBuffer,
            formatDescription: formatDesc,
            sampleCount: frameCount,
            presentationTimeStamp: pts,
            packetDescriptions: nil,
            sampleBufferOut: &sampleBuffer
        )
        guard sbStatus == noErr, let sampleBuffer else {
            throw StudioError.message("Cannot wrap exported audio samples.")
        }
        return sampleBuffer
    }

    static func exportWAV(plan: StudioMixPlan, to url: URL, progress: (Double) -> Void) throws {
        let sampleRate = StudioMixPlan.sampleRateInt
        let channelCount = 2
        let frameSize = channelCount * 2
        guard plan.totalDuration.isFinite, plan.totalDuration > 0, plan.totalFrames > 0 else {
            throw StudioError.message("The timeline is empty.")
        }
        let totalFrames = plan.totalFrames
        let expectedSize = totalFrames * Int64(frameSize)
        guard expectedSize < Int64(UInt32.max) - 36 else {
            throw StudioError.message("This timeline exceeds the 4 GB WAV limit. Choose M4A or export a shorter edit.")
        }
        guard FileManager.default.createFile(atPath: url.path, contents: wavHeader(dataSize: UInt32(expectedSize), sampleRate: UInt32(sampleRate), channels: UInt16(channelCount))) else {
            throw StudioError.message("Cannot create the output file.")
        }
        let file = try FileHandle(forWritingTo: url)
        defer { try? file.close() }
        try file.seekToEnd()

        let renderer = StudioTimelineRenderer(plan: plan)
        var limiter = MasterBusLimiter(sampleRate: Double(sampleRate))
        let blockFrames = 4096
        var left = [Float](repeating: 0, count: blockFrames)
        var right = [Float](repeating: 0, count: blockFrames)
        var pcm = [Int16](repeating: 0, count: blockFrames * 2)
        var cursor: Int64 = 0
        var writtenFrames: Int64 = 0

        while cursor < totalFrames {
            let n = Int(min(Int64(blockFrames), totalFrames - cursor))
            renderer.renderBlock(startFrame: cursor, frameCount: n, intoLeft: &left, intoRight: &right)
            var outFrames = 0
            for i in 0..<n {
                if let limited = limiter.pushStereo(left: left[i], right: right[i]), writtenFrames + Int64(outFrames) < totalFrames {
                    pcm[outFrames * 2] = Int16(max(-32767, min(32767, Int((limited.l * 32767.0).rounded())))).littleEndian
                    pcm[outFrames * 2 + 1] = Int16(max(-32767, min(32767, Int((limited.r * 32767.0).rounded())))).littleEndian
                    outFrames += 1
                }
            }
            if outFrames > 0 {
                let byteCount = outFrames * frameSize
                let chunk = pcm.withUnsafeBytes { raw in
                    Data(bytes: raw.baseAddress!, count: byteCount)
                }
                try file.write(contentsOf: chunk)
                writtenFrames += Int64(outFrames)
            }
            cursor += Int64(n)
            progress(min(1, Double(writtenFrames) / Double(totalFrames)))
        }
        // Flush lookahead limiter delay so output duration matches totalFrames with 0-sample latency
        while writtenFrames < totalFrames {
            let need = Int(min(Int64(blockFrames), totalFrames - writtenFrames))
            var outFrames = 0
            while outFrames < need {
                if let limited = limiter.pushStereo(left: 0, right: 0) {
                    pcm[outFrames * 2] = Int16(max(-32767, min(32767, Int((limited.l * 32767.0).rounded())))).littleEndian
                    pcm[outFrames * 2 + 1] = Int16(max(-32767, min(32767, Int((limited.r * 32767.0).rounded())))).littleEndian
                    outFrames += 1
                }
            }
            let byteCount = outFrames * frameSize
            let chunk = pcm.withUnsafeBytes { raw in
                Data(bytes: raw.baseAddress!, count: byteCount)
            }
            try file.write(contentsOf: chunk)
            writtenFrames += Int64(outFrames)
        }
        try file.synchronize()
        progress(1)
    }

    static func exportM4A(plan: StudioMixPlan, to url: URL, progress: (Double) -> Void) throws {
        let sampleRate = StudioMixPlan.sampleRateInt
        let channelCount = 2
        let frameSize = channelCount * 2
        guard plan.totalDuration.isFinite, plan.totalDuration > 0, plan.totalFrames > 0 else {
            throw StudioError.message("The timeline is empty.")
        }
        let writer = try AVAssetWriter(outputURL: url, fileType: .m4a)
        let writerInput = AVAssetWriterInput(mediaType: .audio, outputSettings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: sampleRate,
            AVNumberOfChannelsKey: channelCount,
            AVEncoderBitRateKey: 192_000
        ])
        writerInput.expectsMediaDataInRealTime = false
        guard writer.canAdd(writerInput) else { throw StudioError.message("Cannot create an M4A export.") }
        writer.add(writerInput)

        var asbd = AudioStreamBasicDescription(
            mSampleRate: Double(sampleRate),
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
            mBytesPerPacket: UInt32(frameSize),
            mFramesPerPacket: 1,
            mBytesPerFrame: UInt32(frameSize),
            mChannelsPerFrame: UInt32(channelCount),
            mBitsPerChannel: 16,
            mReserved: 0
        )
        var formatDesc: CMAudioFormatDescription?
        let fmtStatus = CMAudioFormatDescriptionCreate(
            allocator: kCFAllocatorDefault,
            asbd: &asbd,
            layoutSize: 0,
            layout: nil,
            magicCookieSize: 0,
            magicCookie: nil,
            extensions: nil,
            formatDescriptionOut: &formatDesc
        )
        guard fmtStatus == noErr, let formatDesc else {
            throw StudioError.message("Cannot initialize audio format for M4A export.")
        }

        guard writer.startWriting() else { throw writer.error ?? StudioError.message("Cannot create an M4A export.") }
        writer.startSession(atSourceTime: .zero)

        let renderer = StudioTimelineRenderer(plan: plan)
        var limiter = MasterBusLimiter(sampleRate: Double(sampleRate))
        let blockFrames = 4096
        var left = [Float](repeating: 0, count: blockFrames)
        var right = [Float](repeating: 0, count: blockFrames)
        var pcm = [Int16](repeating: 0, count: blockFrames * 2)
        var cursor: Int64 = 0
        var writtenFrames: Int64 = 0
        let totalFrames = plan.totalFrames

        func appendPCMChunk(frameCount: Int) throws {
            guard frameCount > 0 else { return }
            let byteCount = frameCount * frameSize
            var block: CMBlockBuffer?
            let bbStatus = CMBlockBufferCreateWithMemoryBlock(
                allocator: kCFAllocatorDefault,
                memoryBlock: nil,
                blockLength: byteCount,
                blockAllocator: kCFAllocatorDefault,
                customBlockSource: nil,
                offsetToData: 0,
                dataLength: byteCount,
                flags: 0,
                blockBufferOut: &block
            )
            guard bbStatus == kCMBlockBufferNoErr, let block else {
                writer.cancelWriting()
                throw StudioError.message("Cannot allocate audio buffer for M4A export.")
            }
            let copyStatus = pcm.withUnsafeBytes { raw in
                CMBlockBufferReplaceDataBytes(with: raw.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: byteCount)
            }
            guard copyStatus == kCMBlockBufferNoErr else {
                writer.cancelWriting()
                throw StudioError.message("Cannot copy audio samples for M4A export.")
            }
            var sampleBuffer: CMSampleBuffer?
            let pts = CMTime(value: writtenFrames, timescale: Int32(sampleRate))
            let sbStatus = CMAudioSampleBufferCreateReadyWithPacketDescriptions(
                allocator: kCFAllocatorDefault,
                dataBuffer: block,
                formatDescription: formatDesc,
                sampleCount: frameCount,
                presentationTimeStamp: pts,
                packetDescriptions: nil,
                sampleBufferOut: &sampleBuffer
            )
            guard sbStatus == noErr, let sampleBuffer else {
                writer.cancelWriting()
                throw StudioError.message("Cannot construct audio sample buffer for M4A export.")
            }
            while !writerInput.isReadyForMoreMediaData {
                Thread.sleep(forTimeInterval: 0.002)
            }
            if !writerInput.append(sampleBuffer) {
                writer.cancelWriting()
                throw writer.error ?? StudioError.message("Audio export did not finish.")
            }
            writtenFrames += Int64(frameCount)
        }

        while cursor < totalFrames {
            let n = Int(min(Int64(blockFrames), totalFrames - cursor))
            renderer.renderBlock(startFrame: cursor, frameCount: n, intoLeft: &left, intoRight: &right)
            var outFrames = 0
            for i in 0..<n {
                if let limited = limiter.pushStereo(left: left[i], right: right[i]), writtenFrames + Int64(outFrames) < totalFrames {
                    pcm[outFrames * 2] = Int16(max(-32767, min(32767, Int((limited.l * 32767.0).rounded())))).littleEndian
                    pcm[outFrames * 2 + 1] = Int16(max(-32767, min(32767, Int((limited.r * 32767.0).rounded())))).littleEndian
                    outFrames += 1
                }
            }
            if outFrames > 0 {
                try appendPCMChunk(frameCount: outFrames)
            }
            cursor += Int64(n)
            progress(min(0.99, Double(writtenFrames) / Double(totalFrames)))
        }
        // Flush lookahead limiter delay so output duration matches totalFrames with 0-sample latency
        while writtenFrames < totalFrames {
            let need = Int(min(Int64(blockFrames), totalFrames - writtenFrames))
            var outFrames = 0
            while outFrames < need {
                if let limited = limiter.pushStereo(left: 0, right: 0) {
                    pcm[outFrames * 2] = Int16(max(-32767, min(32767, Int((limited.l * 32767.0).rounded())))).littleEndian
                    pcm[outFrames * 2 + 1] = Int16(max(-32767, min(32767, Int((limited.r * 32767.0).rounded())))).littleEndian
                    outFrames += 1
                }
            }
            try appendPCMChunk(frameCount: outFrames)
        }
        writerInput.markAsFinished()
        let sem = DispatchSemaphore(value: 0)
        writer.finishWriting { sem.signal() }
        sem.wait()
        guard writer.status == .completed else {
            throw writer.error ?? StudioError.message("Audio export did not finish.")
        }
        progress(1)
    }

    static func exportM4A(composition: AVComposition, audioMix: AVAudioMix? = nil, to url: URL, progress: (Double) -> Void) throws {
        let sampleRate = 48_000
        let channelCount = 2
        let floatFrameSize = channelCount * 4
        let pcm16FrameSize = channelCount * 2
        let duration = CMTimeGetSeconds(composition.duration)
        guard duration.isFinite, duration > 0 else { throw StudioError.message("The timeline is empty.") }
        let totalFrames = Int64((duration * Double(sampleRate)).rounded())

        let reader = try AVAssetReader(asset: composition)
        let output = AVAssetReaderAudioMixOutput(audioTracks: composition.tracks(withMediaType: .audio), audioSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: sampleRate,
            AVNumberOfChannelsKey: channelCount,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false
        ])
        output.audioMix = audioMix
        reader.add(output)

        let writer = try AVAssetWriter(outputURL: url, fileType: .m4a)
        let writerInput = AVAssetWriterInput(mediaType: .audio, outputSettings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: sampleRate,
            AVNumberOfChannelsKey: channelCount,
            AVEncoderBitRateKey: 192_000
        ])
        writerInput.expectsMediaDataInRealTime = false
        guard writer.canAdd(writerInput) else { throw StudioError.message("Cannot create an M4A export.") }
        writer.add(writerInput)

        guard reader.startReading() else { throw reader.error ?? StudioError.message("Cannot render audio.") }
        guard writer.startWriting() else { throw writer.error ?? StudioError.message("Cannot create an M4A export.") }
        writer.startSession(atSourceTime: .zero)

        var limiter = MasterBusLimiter(sampleRate: Double(sampleRate))
        var inputCursor: Int64 = 0
        var writtenFrames: Int64 = 0

        func appendPCM(_ data: Data, frameCount: Int) throws {
            guard frameCount > 0 else { return }
            let sb = try makePCM16SampleBuffer(bytes: data, frameCount: frameCount, sampleRate: sampleRate, channelCount: channelCount, ptsFrame: writtenFrames)
            while !writerInput.isReadyForMoreMediaData {
                Thread.sleep(forTimeInterval: 0.002)
            }
            if !writerInput.append(sb) {
                reader.cancelReading()
                throw writer.error ?? StudioError.message("Audio export did not finish.")
            }
            writtenFrames += Int64(frameCount)
        }

        func feedSilence(frames count: Int64) throws {
            var remaining = count
            let chunkMax = 4096
            while remaining > 0 {
                let n = Int(min(Int64(chunkMax), remaining))
                var pcmData = Data()
                pcmData.reserveCapacity(n * pcm16FrameSize)
                var outFrames = 0
                for _ in 0..<n {
                    if let limited = limiter.pushStereo(left: 0, right: 0), writtenFrames + Int64(outFrames) < totalFrames {
                        var l = Int16(max(-32767, min(32767, Int((limited.l * 32767.0).rounded())))).littleEndian
                        var r = Int16(max(-32767, min(32767, Int((limited.r * 32767.0).rounded())))).littleEndian
                        withUnsafeBytes(of: &l) { pcmData.append(contentsOf: $0) }
                        withUnsafeBytes(of: &r) { pcmData.append(contentsOf: $0) }
                        outFrames += 1
                    }
                }
                if outFrames > 0 { try appendPCM(pcmData, frameCount: outFrames) }
                inputCursor += Int64(n)
                remaining -= Int64(n)
            }
        }

        while let sample = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
            let start = max(0, Int64((CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample)) * Double(sampleRate)).rounded()))
            if start > inputCursor {
                try feedSilence(frames: min(start, totalFrames) - inputCursor)
            }
            let length = CMBlockBufferGetDataLength(block)
            var floatData = Data(count: length)
            let status = floatData.withUnsafeMutableBytes { bytes in
                CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: bytes.baseAddress!)
            }
            guard status == kCMBlockBufferNoErr else { throw StudioError.message("Cannot read rendered audio samples.") }
            let skipFrames = max(0, inputCursor - start)
            let availableFrames = Int64(length / floatFrameSize) - skipFrames
            let frames = max(0, min(totalFrames - inputCursor, availableFrames))
            if frames > 0 {
                var pcmData = Data()
                pcmData.reserveCapacity(Int(frames) * pcm16FrameSize)
                var outFrames = 0
                floatData.withUnsafeBytes { raw in
                    let ptr = raw.bindMemory(to: Float.self).baseAddress!
                    let baseFrame = Int(skipFrames)
                    for f in 0..<Int(frames) {
                        let idx = (baseFrame + f) * channelCount
                        if let limited = limiter.pushStereo(left: ptr[idx], right: ptr[idx + 1]), writtenFrames + Int64(outFrames) < totalFrames {
                            var l = Int16(max(-32767, min(32767, Int((limited.l * 32767.0).rounded())))).littleEndian
                            var r = Int16(max(-32767, min(32767, Int((limited.r * 32767.0).rounded())))).littleEndian
                            withUnsafeBytes(of: &l) { pcmData.append(contentsOf: $0) }
                            withUnsafeBytes(of: &r) { pcmData.append(contentsOf: $0) }
                            outFrames += 1
                        }
                    }
                }
                if outFrames > 0 { try appendPCM(pcmData, frameCount: outFrames) }
                inputCursor += frames
            }
            progress(min(0.99, Double(writtenFrames) / Double(max(1, totalFrames))))
        }
        if reader.status == .failed {
            writer.cancelWriting()
            throw reader.error ?? StudioError.message("Audio rendering failed.")
        }
        if inputCursor < totalFrames {
            try feedSilence(frames: totalFrames - inputCursor)
        }
        // Flush lookahead limiter delay so output duration matches totalFrames with 0-sample latency
        if writtenFrames < totalFrames {
            var pcmData = Data()
            let need = Int(totalFrames - writtenFrames)
            pcmData.reserveCapacity(need * pcm16FrameSize)
            var outFrames = 0
            while outFrames < need {
                if let limited = limiter.pushStereo(left: 0, right: 0) {
                    var l = Int16(max(-32767, min(32767, Int((limited.l * 32767.0).rounded())))).littleEndian
                    var r = Int16(max(-32767, min(32767, Int((limited.r * 32767.0).rounded())))).littleEndian
                    withUnsafeBytes(of: &l) { pcmData.append(contentsOf: $0) }
                    withUnsafeBytes(of: &r) { pcmData.append(contentsOf: $0) }
                    outFrames += 1
                }
            }
            try appendPCM(pcmData, frameCount: outFrames)
        }
        writerInput.markAsFinished()
        let sem = DispatchSemaphore(value: 0)
        writer.finishWriting { sem.signal() }
        sem.wait()
        guard writer.status == .completed else {
            throw writer.error ?? StudioError.message("Audio export did not finish.")
        }
        progress(1)
    }

    private static func validateExportDestination(payload: [String: Any], destination: URL) throws {
        let resolvedDestination = destination.resolvingSymlinksInPath().standardizedFileURL
        let destinationIdentity = try? resolvedDestination.resourceValues(forKeys: [.fileResourceIdentifierKey]).fileResourceIdentifier
        for source in payload["sources"] as? [[String: Any]] ?? [] {
            for key in ["path", "processedPath"] {
                guard let path = source[key] as? String, !path.isEmpty else { continue }
                let original = URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL
                let originalIdentity = try? original.resourceValues(forKeys: [.fileResourceIdentifierKey]).fileResourceIdentifier
                let sameIdentity: Bool
                if let originalIdentity = originalIdentity as? NSObject, let destinationIdentity = destinationIdentity as? NSObject {
                    sameIdentity = originalIdentity.isEqual(destinationIdentity)
                } else { sameIdentity = false }
                guard original.path != resolvedDestination.path && !sameIdentity else {
                    throw StudioError.message("Choose a different export file. An original recording cannot be overwritten, including through a file link.")
                }
            }
        }
    }

    private static func publish(temporary: URL, destination: URL) throws {
        if FileManager.default.fileExists(atPath: destination.path) {
            _ = try FileManager.default.replaceItemAt(destination, withItemAt: temporary)
        } else { try FileManager.default.moveItem(at: temporary, to: destination) }
    }

    static func exportWAV(composition: AVComposition, audioMix: AVAudioMix? = nil, to url: URL, progress: (Double) -> Void) throws {
        let sampleRate = 48_000
        let channelCount = 2
        let floatFrameSize = channelCount * 4
        let frameSize = channelCount * 2
        let duration = CMTimeGetSeconds(composition.duration)
        guard duration.isFinite, duration > 0 else { throw StudioError.message("The timeline is empty.") }
        let totalFrames = Int64((duration * Double(sampleRate)).rounded())
        let expectedSize = totalFrames * Int64(frameSize)
        guard expectedSize < Int64(UInt32.max) - 36 else { throw StudioError.message("This timeline exceeds the 4 GB WAV limit. Choose M4A or export a shorter edit.") }
        let reader = try AVAssetReader(asset: composition)
        let output = AVAssetReaderAudioMixOutput(audioTracks: composition.tracks(withMediaType: .audio), audioSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: sampleRate, AVNumberOfChannelsKey: channelCount,
            AVLinearPCMBitDepthKey: 32, AVLinearPCMIsFloatKey: true, AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false
        ])
        output.audioMix = audioMix
        reader.add(output)
        guard reader.startReading() else { throw reader.error ?? StudioError.message("Cannot render audio.") }
        guard FileManager.default.createFile(atPath: url.path, contents: wavHeader(dataSize: UInt32(expectedSize), sampleRate: UInt32(sampleRate), channels: UInt16(channelCount))) else {
            throw StudioError.message("Cannot create the output file.")
        }
        let file = try FileHandle(forWritingTo: url)
        defer { try? file.close() }
        try file.seekToEnd()
        var limiter = MasterBusLimiter(sampleRate: Double(sampleRate))
        var inputCursor: Int64 = 0
        var writtenFrames: Int64 = 0
        func feedSilence(frames count: Int64) throws {
            var remaining = count
            let chunkMax = 4096
            while remaining > 0 {
                let n = Int(min(Int64(chunkMax), remaining))
                var pcmData = Data()
                pcmData.reserveCapacity(n * frameSize)
                for _ in 0..<n {
                    if let limited = limiter.pushStereo(left: 0, right: 0), writtenFrames < totalFrames {
                        var l = Int16(max(-32767, min(32767, Int((limited.l * 32767.0).rounded())))).littleEndian
                        var r = Int16(max(-32767, min(32767, Int((limited.r * 32767.0).rounded())))).littleEndian
                        withUnsafeBytes(of: &l) { pcmData.append(contentsOf: $0) }
                        withUnsafeBytes(of: &r) { pcmData.append(contentsOf: $0) }
                        writtenFrames += 1
                    }
                }
                if !pcmData.isEmpty { try file.write(contentsOf: pcmData) }
                inputCursor += Int64(n)
                remaining -= Int64(n)
            }
        }
        while let sample = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
            let start = max(0, Int64((CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample)) * Double(sampleRate)).rounded()))
            if start > inputCursor {
                try feedSilence(frames: min(start, totalFrames) - inputCursor)
            }
            let length = CMBlockBufferGetDataLength(block)
            var floatData = Data(count: length)
            let status = floatData.withUnsafeMutableBytes { bytes in
                CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: bytes.baseAddress!)
            }
            guard status == kCMBlockBufferNoErr else { throw StudioError.message("Cannot read rendered audio samples.") }
            let skipFrames = max(0, inputCursor - start)
            let availableFrames = Int64(length / floatFrameSize) - skipFrames
            let frames = max(0, min(totalFrames - inputCursor, availableFrames))
            if frames > 0 {
                var pcmData = Data()
                pcmData.reserveCapacity(Int(frames) * frameSize)
                floatData.withUnsafeBytes { raw in
                    let ptr = raw.bindMemory(to: Float.self).baseAddress!
                    let baseFrame = Int(skipFrames)
                    for f in 0..<Int(frames) {
                        let idx = (baseFrame + f) * channelCount
                        if let limited = limiter.pushStereo(left: ptr[idx], right: ptr[idx + 1]), writtenFrames < totalFrames {
                            var l = Int16(max(-32767, min(32767, Int((limited.l * 32767.0).rounded())))).littleEndian
                            var r = Int16(max(-32767, min(32767, Int((limited.r * 32767.0).rounded())))).littleEndian
                            withUnsafeBytes(of: &l) { pcmData.append(contentsOf: $0) }
                            withUnsafeBytes(of: &r) { pcmData.append(contentsOf: $0) }
                            writtenFrames += 1
                        }
                    }
                }
                if !pcmData.isEmpty { try file.write(contentsOf: pcmData) }
                inputCursor += frames
            }
            progress(min(1, Double(writtenFrames) / Double(max(1, totalFrames))))
        }
        if reader.status == .failed { throw reader.error ?? StudioError.message("Audio rendering failed.") }
        if inputCursor < totalFrames {
            try feedSilence(frames: totalFrames - inputCursor)
        }
        if writtenFrames < totalFrames {
            var pcmData = Data()
            pcmData.reserveCapacity(Int(totalFrames - writtenFrames) * frameSize)
            while writtenFrames < totalFrames {
                if let limited = limiter.pushStereo(left: 0, right: 0) {
                    var l = Int16(max(-32767, min(32767, Int((limited.l * 32767.0).rounded())))).littleEndian
                    var r = Int16(max(-32767, min(32767, Int((limited.r * 32767.0).rounded())))).littleEndian
                    withUnsafeBytes(of: &l) { pcmData.append(contentsOf: $0) }
                    withUnsafeBytes(of: &r) { pcmData.append(contentsOf: $0) }
                    writtenFrames += 1
                }
            }
            if !pcmData.isEmpty { try file.write(contentsOf: pcmData) }
        }
        try file.synchronize()
        progress(1)
    }

    static func wavHeader(dataSize: UInt32, sampleRate: UInt32, channels: UInt16) -> Data {
        var data = Data()
        func string(_ value: String) { data.append(value.data(using: .ascii)!) }
        func number<T: FixedWidthInteger>(_ value: T) { var little = value.littleEndian; withUnsafeBytes(of: &little) { data.append(contentsOf: $0) } }
        string("RIFF"); number(dataSize + 36); string("WAVEfmt "); number(UInt32(16)); number(UInt16(1)); number(channels)
        number(sampleRate); number(sampleRate * UInt32(channels) * 2); number(channels * 2); number(UInt16(16)); string("data"); number(dataSize)
        return data
    }

    static func runSelfTest() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("podcast-studio-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let sourceURL = directory.appendingPathComponent("tone.wav")
        let sampleRate = 48_000
        var data = wavHeader(dataSize: UInt32(sampleRate * 2 * 2), sampleRate: UInt32(sampleRate), channels: 1)
        for frame in 0..<(sampleRate * 2) {
            let frequency = frame < sampleRate ? 220.0 : 660.0
            var value = Int16(sin(Double(frame) / Double(sampleRate) * frequency * 2 * .pi) * 8_000).littleEndian
            withUnsafeBytes(of: &value) { data.append(contentsOf: $0) }
        }
        try data.write(to: sourceURL)
        print("Testing waveform extraction…")
        let source = try inspect(url: sourceURL)
        guard let peaks = source["peaks"] as? [Double], peaks.count == 200, peaks.max()! > 0.2 else { throw StudioError.message("Self-test: waveform extraction failed.") }
        let id = source["id"] as! String
        let payload: [String: Any] = ["sources": [source], "clips": [
            ["id": "second", "sourceId": id, "sourceStart": 1.0, "duration": 0.5, "start": 0.0, "track": 0],
            ["id": "first", "sourceId": id, "sourceStart": 0.0, "duration": 0.5, "start": 1.0, "track": 0],
            ["id": "overlap", "sourceId": id, "sourceStart": 0.0, "duration": 0.25, "start": 1.25, "track": 1]
        ]]
        print("Testing edited composition…")
        let composition = try composition(payload: payload)
        guard abs(CMTimeGetSeconds(composition.duration) - 1.5) < 0.001 else { throw StudioError.message("Self-test: composition duration failed.") }
        let output = directory.appendingPathComponent("edited.wav")
        print("Testing WAV render…")
        try exportWAV(composition: composition, to: output, progress: { _ in })
        let result = try inspect(url: output)
        guard abs((result["duration"] as! Double) - 1.5) < 0.002 else { throw StudioError.message("Self-test: export duration failed.") }
        let rendered = try Data(contentsOf: output)
        func rms(_ start: Double, _ end: Double, in samples: Data? = nil) -> Double {
            let bytes = samples ?? rendered
            let first = 44 + Int(start * 48_000) * 4
            let last = min(bytes.count, 44 + Int(end * 48_000) * 4)
            var sum = 0.0; var count = 0
            for offset in stride(from: first, to: last - 1, by: 2) {
                let raw = UInt16(bytes[offset]) | (UInt16(bytes[offset + 1]) << 8)
                let sample = Double(Int16(bitPattern: raw)); sum += sample * sample; count += 1
            }
            return sqrt(sum / Double(max(1, count)))
        }
        guard rms(0.1, 0.4) > 1_000, rms(0.6, 0.9) < 1, rms(1.1, 1.4) > 1_000 else { throw StudioError.message("Self-test: gap or retained audio failed.") }
        func zeroCrossings(_ start: Double, _ end: Double) -> Int {
            let first = 44 + Int(start * 48_000) * 4
            let last = min(rendered.count, 44 + Int(end * 48_000) * 4)
            var previous: Int16 = 0; var count = 0
            for offset in stride(from: first, to: last - 1, by: 4) {
                let current = Int16(bitPattern: UInt16(rendered[offset]) | (UInt16(rendered[offset + 1]) << 8))
                if previous <= 0 && current > 0 { count += 1 }; previous = current
            }
            return count
        }
        guard abs(zeroCrossings(0.1, 0.4) - 198) < 3, abs(zeroCrossings(1.02, 1.22) - 44) < 3 else {
            throw StudioError.message("Self-test: reordered source segment frequencies do not match.")
        }
        print("Testing M4A render…")
        let m4a = directory.appendingPathComponent("edited.m4a")
        let semaphore = DispatchSemaphore(value: 0)
        var exportError: Error?
        export(payload: payload, to: m4a, format: "m4a", progress: { _ in }) { error in exportError = error; semaphore.signal() }
        guard semaphore.wait(timeout: .now() + 60) == .success else { throw StudioError.message("Self-test: M4A render timed out.") }
        if let error = exportError { throw error }
        let m4aResult = try inspect(url: m4a)
        guard abs((m4aResult["duration"] as! Double) - 1.5) < 0.04 else { throw StudioError.message("Self-test: M4A duration failed.") }
        print("Testing audible fades, volume, and seek offsets…")
        let fadedPayload: [String: Any] = ["sources": [source], "clips": [
            ["id": "faded", "sourceId": id, "sourceStart": 0, "duration": 2, "start": 0, "track": 0, "fadeIn": 0.4, "fadeOut": 0.4, "gain": 0.5],
            ["id": "silence", "kind": "silence", "duration": 1, "start": 2, "track": 0]
        ]]
        let faded = try render(payload: fadedPayload)
        let fadeURL = directory.appendingPathComponent("faded.wav")
        try exportWAV(composition: faded.composition, audioMix: faded.audioMix, to: fadeURL, progress: { _ in })
        let fadeBytes = try Data(contentsOf: fadeURL)
        let fullVolume = rms(1.02, 1.22), halfVolume = rms(0.6, 0.8, in: fadeBytes)
        print("Envelope measures: gain=\(halfVolume / fullVolume), fadeIn=\(rms(0.08, 0.12, in: fadeBytes) / halfVolume), fadeOut=\(rms(1.88, 1.92, in: fadeBytes) / halfVolume), silence=\(rms(2.1, 2.9, in: fadeBytes)), duration=\(CMTimeGetSeconds(faded.composition.duration))")
        guard abs(halfVolume / fullVolume - 0.5) < 0.02,
              abs(rms(0.08, 0.12, in: fadeBytes) / halfVolume - 0.25) < 0.035,
              abs(rms(1.88, 1.92, in: fadeBytes) / halfVolume - 0.25) < 0.035,
              rms(2.1, 2.9, in: fadeBytes) < 1,
              abs(CMTimeGetSeconds(faded.composition.duration) - 3) < 0.001 else {
            throw StudioError.message("Self-test: fade ramps, volume, or trailing silence failed.")
        }
        // AVPlayer anchors this same envelope at every seek. Reading from inside
        // a fade must preserve the full-render level, including the first sample.
        let seekReader = try AVAssetReader(asset: faded.composition)
        seekReader.timeRange = CMTimeRange(start: CMTime(seconds: 0.08, preferredTimescale: 48_000), duration: CMTime(seconds: 0.5, preferredTimescale: 48_000))
        let seekOutput = AVAssetReaderAudioMixOutput(audioTracks: faded.composition.tracks(withMediaType: .audio), audioSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 48_000, AVNumberOfChannelsKey: 2,
            AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false
        ])
        seekOutput.audioMix = try mixStarting(at: 0.08, rendered: faded)
        seekReader.add(seekOutput)
        guard seekReader.startReading() else { throw seekReader.error ?? StudioError.message("Self-test: seek reader failed.") }
        var seekBytes = Data(repeating: 0, count: 44)
        while let buffer = seekOutput.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(buffer) else { continue }
            var bytes = Data(count: CMBlockBufferGetDataLength(block))
            let status = bytes.withUnsafeMutableBytes { CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: $0.count, destination: $0.baseAddress!) }
            guard status == kCMBlockBufferNoErr else { throw StudioError.message("Self-test: seek sample read failed.") }
            seekBytes.append(bytes)
        }
        guard seekReader.status == .completed, abs(rms(0, 0.2, in: seekBytes) / rms(0.08, 0.28, in: fadeBytes) - 1) < 0.015 else {
            throw StudioError.message("Self-test: seeking into a fade restarted or changed its envelope.")
        }
        print("Testing fades and trailing silence in M4A…")
        let fadedM4A = directory.appendingPathComponent("faded.m4a")
        let fadeSemaphore = DispatchSemaphore(value: 0)
        var fadeError: Error?
        export(payload: fadedPayload, to: fadedM4A, format: "m4a", progress: { _ in }) { error in fadeError = error; fadeSemaphore.signal() }
        guard fadeSemaphore.wait(timeout: .now() + 60) == .success else { throw StudioError.message("Self-test: faded M4A timed out.") }
        if let error = fadeError { throw error }
        let encodedSource = try inspect(url: fadedM4A)
        guard abs((encodedSource["duration"] as! Double) - 3) < 0.04 else { throw StudioError.message("Self-test: M4A lost trailing silence.") }
        let decoded = try Self.composition(payload: ["sources": [encodedSource], "clips": [["sourceId": encodedSource["id"]!, "start": 0, "duration": 3, "sourceStart": 0, "track": 0]]])
        let decodedURL = directory.appendingPathComponent("decoded.wav")
        try exportWAV(composition: decoded, to: decodedURL, progress: { _ in })
        let decodedBytes = try Data(contentsOf: decodedURL)
        guard abs(rms(0.6, 0.8, in: decodedBytes) / halfVolume - 1) < 0.05,
              abs(rms(0.08, 0.12, in: decodedBytes) / halfVolume - 0.25) < 0.06,
              abs(rms(1.88, 1.92, in: decodedBytes) / halfVolume - 0.25) < 0.06,
              rms(2.1, 2.9, in: decodedBytes) < 2 else { throw StudioError.message("Self-test: M4A and WAV envelopes differ.") }
        print("Testing a silence-only project…")
        let silencePayload: [String: Any] = ["sources": [], "clips": [["kind": "silence", "start": 0, "duration": 1, "track": 0]]]
        let silent = try render(payload: silencePayload)
        let silentURL = directory.appendingPathComponent("silent.wav")
        try exportWAV(composition: silent.composition, audioMix: silent.audioMix, to: silentURL, progress: { _ in })
        let silentBytes = try Data(contentsOf: silentURL)
        guard silentBytes.count == 44 + 48_000 * 4, rms(0, 1, in: silentBytes) == 0 else { throw StudioError.message("Self-test: silence-only WAV failed.") }
        let silentM4A = directory.appendingPathComponent("silent.m4a")
        let silentSemaphore = DispatchSemaphore(value: 0)
        var silentError: Error?
        export(payload: silencePayload, to: silentM4A, format: "m4a", progress: { _ in }) { error in silentError = error; silentSemaphore.signal() }
        guard silentSemaphore.wait(timeout: .now() + 60) == .success else { throw StudioError.message("Self-test: silent M4A timed out.") }
        if let error = silentError { throw error }
        let silentResult = try inspect(url: silentM4A)
        guard abs((silentResult["duration"] as! Double) - 1) < 0.04 else { throw StudioError.message("Self-test: silence-only M4A duration failed.") }
        print("Testing review playback identity and rapid replacement…")
        let previewEngine = AudioEngine()
        var previewEvents = [[String: Any]]()
        previewEngine.eventHandler = { name, event in if name == "playback" { previewEvents.append(event) } }
        var firstPreview = silencePayload
        firstPreview["playbackId"] = "review-original"
        let firstReply = try previewEngine.play(payload: firstPreview)
        var secondPreview = silencePayload
        secondPreview["playbackId"] = "review-edited"
        let secondReply = try previewEngine.play(payload: secondPreview)
        previewEvents.removeAll()
        let seekReply = previewEngine.seek(time: 0.1)
        let pauseReply = previewEngine.pause()
        RunLoop.current.run(until: Date().addingTimeInterval(0.15))
        guard firstReply["playbackId"] as? String == "review-original",
              secondReply["playbackId"] as? String == "review-edited",
              seekReply["playbackId"] as? String == "review-edited",
              pauseReply["playbackId"] as? String == "review-edited",
              previewEvents.count >= 2,
              previewEvents.allSatisfy({ $0["playbackId"] as? String == "review-edited" }) else {
            throw StudioError.message("Self-test: a replaced preview emitted stale or untagged playback state.")
        }
        print("Testing invalid volume and fade inputs…")
        for settings: [String: Any] in [["gain": Double.nan], ["gain": 4.5], ["fadeIn": -1], ["fadeOut": Double.infinity], ["start": Double.greatestFiniteMagnitude]] {
            var clip: [String: Any] = ["sourceId": id, "duration": 2, "start": 0]
            clip.merge(settings) { _, new in new }
            var refused = false
            do { _ = try StudioClip(clip) } catch { refused = true }
            guard refused else { throw StudioError.message("Self-test: invalid clip envelope or timing was accepted.") }
        }
        print("Testing original recording protection…")
        let symlink = directory.appendingPathComponent("source-symlink.wav")
        let hardlink = directory.appendingPathComponent("source-hardlink.wav")
        try FileManager.default.createSymbolicLink(at: symlink, withDestinationURL: sourceURL)
        try FileManager.default.linkItem(at: sourceURL, to: hardlink)
        for protectedURL in [sourceURL, symlink, hardlink] {
            let protectionSemaphore = DispatchSemaphore(value: 0)
            var protectionError: Error?
            export(payload: payload, to: protectedURL, format: "wav", progress: { _ in }) { error in
                protectionError = error; protectionSemaphore.signal()
            }
            guard protectionSemaphore.wait(timeout: .now() + 10) == .success,
                  protectionError?.localizedDescription.contains("original recording cannot be overwritten") == true else {
                throw StudioError.message("Self-test: export did not refuse an original recording path or file alias.")
            }
            guard try Data(contentsOf: sourceURL) == data, try Data(contentsOf: protectedURL) == data else {
                throw StudioError.message("Self-test: original source audio was modified by a refused export.")
            }
        }
        print("Testing 3-speaker non-ripple gap and merged render…")
        let multiPayload: [String: Any] = ["sources": [source], "clips": [
            ["id": "sp0", "sourceId": id, "sourceStart": 0.0, "duration": 2.0, "start": 0.0, "track": 0, "gain": 0.4],
            ["id": "sp1a", "sourceId": id, "sourceStart": 0.0, "duration": 0.6, "start": 0.0, "track": 1, "gain": 0.4],
            ["id": "sp1b", "sourceId": id, "sourceStart": 1.2, "duration": 0.8, "start": 1.2, "track": 1, "gain": 0.4],
            ["id": "sp2", "sourceId": id, "sourceStart": 0.0, "duration": 2.0, "start": 0.0, "track": 2, "gain": 0.4]
        ]]
        let multiRendered = try render(payload: multiPayload)
        let multiURL = directory.appendingPathComponent("multi.wav")
        try exportWAV(composition: multiRendered.composition, audioMix: multiRendered.audioMix, to: multiURL, progress: { _ in })
        let multiBytes = try Data(contentsOf: multiURL)
        let allThreeLevel = rms(0.1, 0.4, in: multiBytes)
        let twoSpeakerGapLevel = rms(0.7, 0.9, in: multiBytes)
        let resumedThreeLevel = rms(1.4, 1.8, in: multiBytes)
        guard abs(CMTimeGetSeconds(multiRendered.composition.duration) - 2.0) < 0.002,
              allThreeLevel > 1_000,
              abs(twoSpeakerGapLevel / allThreeLevel - (2.0 / 3.0)) < 0.06,
              abs(resumedThreeLevel / allThreeLevel - 1.0) < 0.06 else {
            throw StudioError.message("Self-test: 3-speaker non-ripple gap or merged render failed.")
        }

        print("Testing track global boost, limiter, and local volume window with cosine edges (WAV + M4A)…")
        let volPayload: [String: Any] = [
            "sources": [source],
            "clips": [
                ["id": "v0", "sourceId": id, "sourceStart": 0.0, "duration": 2.0, "start": 0.0, "track": 0, "gain": 0.25]
            ],
            "tracks": [
                [
                    "id": 0,
                    "gain": 2.0,
                    "volumeRegions": [
                        ["id": "reg1", "start": 0.5, "end": 1.5, "gain": 0.5, "ramp": 0.05]
                    ]
                ]
            ]
        ]
        let volRendered = try render(payload: volPayload)
        let volWav = directory.appendingPathComponent("track-vol.wav")
        try exportWAV(composition: volRendered.composition, audioMix: volRendered.audioMix, to: volWav, progress: { _ in })
        let volBytes = try Data(contentsOf: volWav)
        // Baseline fullVolume is clip gain 1.0 (~8000 amplitude). Here clip gain=0.25 * track gain=2.0 => 0.5x outside region, 0.25x inside [0.6, 1.4].
        let outsideRatio = rms(0.1, 0.4, in: volBytes) / fullVolume
        let insideRatio = rms(0.6, 1.4, in: volBytes) / fullVolume
        let afterRatio = rms(1.6, 1.9, in: volBytes) / fullVolume
        guard abs(outsideRatio - 0.5) < 0.03,
              abs(insideRatio - 0.25) < 0.02,
              abs(afterRatio - 0.5) < 0.03 else {
            throw StudioError.message("Self-test: track global boost or local volume window gain failed (out=\(outsideRatio), in=\(insideRatio), after=\(afterRatio)).")
        }
        // Check boundary continuity around 0.5s (no hard step click)
        let boundaryFirst = 44 + Int(0.49 * 48_000) * 4
        let boundaryLast = min(volBytes.count, 44 + Int(0.56 * 48_000) * 4)
        var maxStepJump = 0
        var prevSampleVal: Int = 0
        for offset in stride(from: boundaryFirst, to: boundaryLast - 3, by: 4) {
            let cur = Int(Int16(bitPattern: UInt16(volBytes[offset]) | (UInt16(volBytes[offset + 1]) << 8)))
            if offset > boundaryFirst {
                maxStepJump = max(maxStepJump, abs(cur - prevSampleVal))
            }
            prevSampleVal = cur
        }
        // 220 Hz sine at amp ~4000 has max sample delta ~ 4000 * 2*pi*220/48000 ≈ 115. A hard click would jump > 1000.
        guard maxStepJump < 400 else {
            throw StudioError.message("Self-test: local volume boundary produced an audible jump (\(maxStepJump)).")
        }
        // Check M4A export honors the same track volume tap
        let volM4a = directory.appendingPathComponent("track-vol.m4a")
        let volSem = DispatchSemaphore(value: 0)
        var volErr: Error?
        export(payload: volPayload, to: volM4a, format: "m4a", progress: { _ in }) { error in volErr = error; volSem.signal() }
        guard volSem.wait(timeout: .now() + 60) == .success else { throw StudioError.message("Self-test: track volume M4A timed out.") }
        if let volErr { throw volErr }
        let volM4aSource = try inspect(url: volM4a)
        let volM4aDecoded = try Self.composition(payload: ["sources": [volM4aSource], "clips": [["sourceId": volM4aSource["id"]!, "start": 0, "duration": 2.0, "sourceStart": 0, "track": 0]]])
        let volM4aWav = directory.appendingPathComponent("track-vol-m4a.wav")
        try exportWAV(composition: volM4aDecoded, to: volM4aWav, progress: { _ in })
        let volM4aBytes = try Data(contentsOf: volM4aWav)
        guard abs(rms(0.1, 0.4, in: volM4aBytes) / fullVolume - 0.5) < 0.06,
              abs(rms(0.6, 1.4, in: volM4aBytes) / fullVolume - 0.25) < 0.05 else {
            throw StudioError.message("Self-test: M4A track volume tap diverged from WAV.")
        }
        // Check soft-knee limiter prevents overflow at 4x track boost on 1.0 clip gain
        let loudPayload: [String: Any] = [
            "sources": [source],
            "clips": [["id": "loud", "sourceId": id, "sourceStart": 0.0, "duration": 0.5, "start": 0.0, "track": 0, "gain": 1.0]],
            "tracks": [["id": 0, "gain": 4.0]]
        ]
        let loudRendered = try render(payload: loudPayload)
        let loudWav = directory.appendingPathComponent("loud.wav")
        try exportWAV(composition: loudRendered.composition, audioMix: loudRendered.audioMix, to: loudWav, progress: { _ in })
        let loudPeak = (try inspect(url: loudWav)["peaks"] as? [Double])?.max() ?? 0
        guard loudPeak > 0.7 && loudPeak <= 0.995 else {
            throw StudioError.message("Self-test: soft-knee limiter did not bound 4x boosted track (\(loudPeak)).")
        }
        let clipBoostPayload: [String: Any] = [
            "sources": [source],
            "clips": [["id": "cboost", "sourceId": id, "sourceStart": 0.0, "duration": 0.5, "start": 0.0, "track": 0, "gain": 2.0]]
        ]
        let clipBoostRendered = try render(payload: clipBoostPayload)
        let clipBoostWav = directory.appendingPathComponent("clip-boost.wav")
        try exportWAV(composition: clipBoostRendered.composition, audioMix: clipBoostRendered.audioMix, to: clipBoostWav, progress: { _ in })
        let clipBoostBytes = try Data(contentsOf: clipBoostWav)
        let clipBoostRatio = rms(0.1, 0.4, in: clipBoostBytes) / fullVolume
        guard abs(clipBoostRatio - 2.0) < 0.08 else {
            throw StudioError.message("Self-test: segment gain 200% did not boost clip level (\(clipBoostRatio)).")
        }
        print("Testing unfaded clips before/between faded clips on the same lane (WAV + M4A)…")
        let multiFadePayload: [String: Any] = [
            "sources": [source],
            "clips": [
                ["id": "mf1", "sourceId": id, "sourceStart": 0.0, "duration": 0.6, "start": 0.5, "track": 1, "gain": 1.0],
                ["id": "mf2", "sourceId": id, "sourceStart": 0.0, "duration": 0.6, "start": 2.0, "track": 1, "gain": 1.0],
                ["id": "mf3", "sourceId": id, "sourceStart": 0.0, "duration": 0.8, "start": 3.0, "track": 1, "fadeIn": 0.2, "fadeOut": 0.2, "gain": 1.0],
                ["id": "mf4", "sourceId": id, "sourceStart": 0.0, "duration": 0.6, "start": 4.2, "track": 1, "gain": 0.5],
                ["id": "mf5", "sourceId": id, "sourceStart": 0.0, "duration": 0.8, "start": 5.2, "track": 1, "fadeIn": 0.2, "fadeOut": 0.2, "gain": 1.0]
            ]
        ]
        let mfRendered = try render(payload: multiFadePayload)
        let mfWav = directory.appendingPathComponent("multi-fade.wav")
        try exportWAV(composition: mfRendered.composition, audioMix: mfRendered.audioMix, to: mfWav, progress: { _ in })
        let mfBytes = try Data(contentsOf: mfWav)
        guard abs(rms(0.6, 1.0, in: mfBytes) / fullVolume - 1.0) < 0.03,
              abs(rms(2.1, 2.5, in: mfBytes) / fullVolume - 1.0) < 0.03,
              abs(rms(3.3, 3.5, in: mfBytes) / fullVolume - 1.0) < 0.03,
              abs(rms(4.3, 4.7, in: mfBytes) / fullVolume - 0.5) < 0.03,
              abs(rms(5.5, 5.7, in: mfBytes) / fullVolume - 1.0) < 0.03 else {
            throw StudioError.message("Self-test: unfaded clips preceding faded clips were attenuated during WAV export.")
        }
        let mfM4a = directory.appendingPathComponent("multi-fade.m4a")
        let mfSem = DispatchSemaphore(value: 0)
        var mfErr: Error?
        export(payload: multiFadePayload, to: mfM4a, format: "m4a", progress: { _ in }) { error in mfErr = error; mfSem.signal() }
        guard mfSem.wait(timeout: .now() + 60) == .success else { throw StudioError.message("Self-test: multi-fade M4A timed out.") }
        if let mfErr { throw mfErr }
        let mfM4aSource = try inspect(url: mfM4a)
        let mfM4aDecoded = try Self.composition(payload: ["sources": [mfM4aSource], "clips": [["sourceId": mfM4aSource["id"]!, "start": 0, "duration": 6.0, "sourceStart": 0, "track": 0]]])
        let mfM4aWav = directory.appendingPathComponent("multi-fade-m4a.wav")
        try exportWAV(composition: mfM4aDecoded, to: mfM4aWav, progress: { _ in })
        let mfM4aBytes = try Data(contentsOf: mfM4aWav)
        guard abs(rms(0.6, 1.0, in: mfM4aBytes) / fullVolume - 1.0) < 0.06,
              abs(rms(2.1, 2.5, in: mfM4aBytes) / fullVolume - 1.0) < 0.06,
              abs(rms(4.3, 4.7, in: mfM4aBytes) / fullVolume - 0.5) < 0.06,
              abs(rms(5.5, 5.7, in: mfM4aBytes) / fullVolume - 1.0) < 0.06 else {
            throw StudioError.message("Self-test: unfaded clips preceding faded clips were attenuated during M4A export.")
        }
        print("Testing mixed-format/sample-rate clips on one track with volume tap + fades…")
        let rate44 = 44_100
        let stereo44URL = directory.appendingPathComponent("tone-44k-stereo.wav")
        var stereo44Data = wavHeader(dataSize: UInt32(rate44 * 2 * 2), sampleRate: UInt32(rate44), channels: 2)
        for frame in 0..<rate44 {
            var value = Int16(sin(Double(frame) / Double(rate44) * 330.0 * 2 * .pi) * 8_000).littleEndian
            withUnsafeBytes(of: &value) { stereo44Data.append(contentsOf: $0); stereo44Data.append(contentsOf: $0) }
        }
        try stereo44Data.write(to: stereo44URL)
        let stereo44Source = try inspect(url: stereo44URL)
        let aacSourceURL = directory.appendingPathComponent("tone-aac.m4a")
        let aacComp = try Self.composition(payload: ["sources": [source], "clips": [["sourceId": id, "start": 0, "duration": 1.0, "sourceStart": 0, "track": 0]]])
        try exportM4A(composition: aacComp, to: aacSourceURL, progress: { _ in })
        let aacSource = try inspect(url: aacSourceURL)
        let mixedTapPayload: [String: Any] = [
            "sources": [aacSource, source, stereo44Source],
            "clips": [
                ["id": "mix1", "sourceId": aacSource["id"]!, "sourceStart": 0.0, "duration": 0.8, "start": 0.2, "track": 1, "gain": 2.0],
                ["id": "mix2", "sourceId": id, "sourceStart": 0.0, "duration": 0.8, "start": 1.4, "track": 1, "fadeIn": 0.15, "fadeOut": 0.15, "gain": 1.0],
                ["id": "mix3", "sourceId": stereo44Source["id"]!, "sourceStart": 0.0, "duration": 0.8, "start": 2.6, "track": 1, "fadeIn": 0.15, "fadeOut": 0.15, "gain": 1.0]
            ],
            "tracks": [["id": 1, "gain": 1.25]]
        ]
        let mixedRendered = try render(payload: mixedTapPayload)
        let mixedWav = directory.appendingPathComponent("mixed-tap.wav")
        try exportWAV(composition: mixedRendered.composition, audioMix: mixedRendered.audioMix, to: mixedWav, progress: { _ in })
        let mixedBytes = try Data(contentsOf: mixedWav)
        let mix1Ratio = rms(0.35, 0.85, in: mixedBytes) / fullVolume
        let mix2Ratio = rms(1.65, 1.95, in: mixedBytes) / fullVolume
        let mix3Ratio = rms(2.85, 3.15, in: mixedBytes) / fullVolume
        guard mix1Ratio > 1.8, abs(mix2Ratio - 1.25) < 0.08, abs(mix3Ratio - 1.25) < 0.08 else {
            throw StudioError.message("Self-test: mixed-format track with volume tap dropped or distorted clips (mix1=\(mix1Ratio), mix2=\(mix2Ratio), mix3=\(mix3Ratio)).")
        }
        print("Testing playback speed clock sync (0.5x, 1.2x, 2.0x) and live setRate…")
        let speedEngine = AudioEngine()
        speedEngine.mutedForTesting = true
        var speedEvents = [[String: Any]]()
        speedEngine.eventHandler = { name, event in if name == "playback" { speedEvents.append(event) } }
        let longSilence: [String: Any] = ["sources": [], "clips": [["kind": "silence", "start": 0, "duration": 6.0, "track": 0]], "playbackId": "speed-check"]
        let waitForClockStart: () -> Double = {
            let deadline = Date().addingTimeInterval(2.0)
            while Date() < deadline {
                if let t = speedEvents.reversed().first(where: { ($0["playing"] as? Bool) == true && (($0["time"] as? Double) ?? 0) > 0.001 })?["time"] as? Double {
                    return t
                }
                RunLoop.current.run(until: Date().addingTimeInterval(0.02))
            }
            return 0
        }
        for testRate in [0.5, 1.2, 2.0] {
            speedEvents.removeAll()
            var req = longSilence
            req["rate"] = testRate
            req["time"] = 0.0
            let reply = try speedEngine.play(payload: req)
            guard abs(((reply["rate"] as? Double) ?? 0) - testRate) < 1e-4 else {
                throw StudioError.message("Self-test: playback did not report requested rate \(testRate).")
            }
            let startTime = waitForClockStart()
            RunLoop.current.run(until: Date().addingTimeInterval(0.35))
            let playingEvents = speedEvents.filter { ($0["playing"] as? Bool) == true }
            let lastTime = (playingEvents.last?["time"] as? Double) ?? 0
            let delta = lastTime - startTime
            // Expected media time delta over ~0.35s wall-clock once audio clock starts:
            // 0.5x -> ~0.12-0.25s, 1.2x -> ~0.30-0.55s, 2.0x -> ~0.50-0.95s
            let minExpected = testRate * 0.15
            let maxExpected = testRate * 0.55
            guard playingEvents.count >= 3, startTime > 0, delta >= minExpected, delta <= maxExpected else {
                throw StudioError.message("Self-test: timeline clock at \(testRate)x out of sync (events=\(playingEvents.count), start=\(startTime), time=\(lastTime), delta=\(delta), expected \(minExpected)...\(maxExpected)).")
            }
        }
        // Test live setRate while playing
        speedEvents.removeAll()
        var liveReq = longSilence
        liveReq["rate"] = 0.75
        _ = try speedEngine.play(payload: liveReq)
        _ = waitForClockStart()
        RunLoop.current.run(until: Date().addingTimeInterval(0.18))
        let liveReply = speedEngine.setRate(rate: 1.5)
        guard abs(((liveReply["rate"] as? Double) ?? 0) - 1.5) < 1e-4 else {
            throw StudioError.message("Self-test: live setRate failed.")
        }
        let timeAtSwitch = (liveReply["time"] as? Double) ?? 0
        RunLoop.current.run(until: Date().addingTimeInterval(0.35))
        let afterSwitch = (speedEvents.filter { ($0["playing"] as? Bool) == true }.last?["time"] as? Double) ?? 0
        speedEngine.pause()
        guard afterSwitch - timeAtSwitch >= 0.30 && afterSwitch - timeAtSwitch <= 0.75 else {
            throw StudioError.message("Self-test: live setRate did not keep timeline in sync (delta=\(afterSwitch - timeAtSwitch)).")
        }
        print("Testing split-stereo import (L/R), channel isolation, centered mono export, and loudness parity…")
        let stereoSplitURL = directory.appendingPathComponent("interview_lr.wav")
        var stereoSplitData = wavHeader(dataSize: UInt32(sampleRate * 2 * 4), sampleRate: UInt32(sampleRate), channels: 2)
        for frame in 0..<(sampleRate * 2) {
            let lSample: Int16 = frame < sampleRate
                ? Int16(sin(Double(frame) / Double(sampleRate) * 440.0 * 2 * .pi) * 8_000)
                : 0
            let rSample: Int16 = frame >= sampleRate
                ? Int16(sin(Double(frame) / Double(sampleRate) * 880.0 * 2 * .pi) * 8_000)
                : 0
            var lLE = lSample.littleEndian
            var rLE = rSample.littleEndian
            withUnsafeBytes(of: &lLE) { stereoSplitData.append(contentsOf: $0) }
            withUnsafeBytes(of: &rLE) { stereoSplitData.append(contentsOf: $0) }
        }
        try stereoSplitData.write(to: stereoSplitURL)
        // Mono file must be rejected by inspectSplitStereo
        do {
            _ = try inspectSplitStereo(url: sourceURL)
            throw StudioError.message("Self-test: inspectSplitStereo should reject mono WAV.")
        } catch let err as StudioError {
            guard err.localizedDescription.contains("mono") else { throw err }
        }
        let splitSources = try inspectSplitStereo(url: stereoSplitURL)
        guard splitSources.count == 2,
              (splitSources[0]["channelIndex"] as? Int) == 0,
              (splitSources[1]["channelIndex"] as? Int) == 1,
              (splitSources[0]["channels"] as? Int) == 1,
              (splitSources[1]["channels"] as? Int) == 1,
              let lPeaks = splitSources[0]["peaks"] as? [Double],
              let rPeaks = splitSources[1]["peaks"] as? [Double],
              lPeaks.count == 200, rPeaks.count == 200 else {
            throw StudioError.message("Self-test: inspectSplitStereo metadata/peaks invalid.")
        }
        let lFirstHalf = lPeaks[10..<90].max() ?? 0
        let lSecondHalf = lPeaks[110..<190].max() ?? 0
        let rFirstHalf = rPeaks[10..<90].max() ?? 0
        let rSecondHalf = rPeaks[110..<190].max() ?? 0
        guard lFirstHalf > 0.2, lSecondHalf < 0.001, rFirstHalf < 0.001, rSecondHalf > 0.2 else {
            throw StudioError.message("Self-test: split-stereo peaks leaked across channels (L=\(lFirstHalf)/\(lSecondHalf), R=\(rFirstHalf)/\(rSecondHalf)).")
        }
        func stereoChannelRms(_ from: Double, _ to: Double, channel: Int, in bytes: Data) -> Double {
            let first = Int(from * Double(sampleRate)), last = Int(to * Double(sampleRate))
            var sum = 0.0
            for f in first..<last {
                let offset = 44 + f * 4 + channel * 2
                let sample = Double(Int16(littleEndian: bytes.subdata(in: offset..<(offset + 2)).withUnsafeBytes { $0.load(as: Int16.self) })) / 32768.0
                sum += sample * sample
            }
            return sqrt(sum / Double(max(1, last - first)))
        }
        // Export Left speaker alone -> must be centered mono (L == R), loud in [0,1], silent in [1,2]
        let leftOnlyURL = directory.appendingPathComponent("split_left_only.wav")
        let leftOnlyRender = try render(payload: [
            "sources": splitSources,
            "clips": [["id": "spL", "sourceId": splitSources[0]["id"]!, "sourceStart": 0.0, "duration": 2.0, "start": 0.0, "track": 0]]
        ])
        try exportWAV(composition: leftOnlyRender.composition, audioMix: leftOnlyRender.audioMix, to: leftOnlyURL, progress: { _ in })
        let leftBytes = try Data(contentsOf: leftOnlyURL)
        let lOutL0 = stereoChannelRms(0.2, 0.8, channel: 0, in: leftBytes)
        let lOutR0 = stereoChannelRms(0.2, 0.8, channel: 1, in: leftBytes)
        let lOutL1 = stereoChannelRms(1.2, 1.8, channel: 0, in: leftBytes)
        let lOutR1 = stereoChannelRms(1.2, 1.8, channel: 1, in: leftBytes)
        guard lOutL0 > 0.10, abs(lOutL0 - lOutR0) < 0.005, lOutL1 < 0.001, lOutR1 < 0.001 else {
            throw StudioError.message("Self-test: split-stereo Left export not centered or leaked Right (L0=\(lOutL0), R0=\(lOutR0), L1=\(lOutL1), R1=\(lOutR1)).")
        }
        // Export Right speaker alone -> must be centered mono (L == R), silent in [0,1], loud in [1,2]
        let rightOnlyURL = directory.appendingPathComponent("split_right_only.wav")
        let rightOnlyRender = try render(payload: [
            "sources": splitSources,
            "clips": [["id": "spR", "sourceId": splitSources[1]["id"]!, "sourceStart": 0.0, "duration": 2.0, "start": 0.0, "track": 1]]
        ])
        try exportWAV(composition: rightOnlyRender.composition, audioMix: rightOnlyRender.audioMix, to: rightOnlyURL, progress: { _ in })
        let rightBytes = try Data(contentsOf: rightOnlyURL)
        let rOutL0 = stereoChannelRms(0.2, 0.8, channel: 0, in: rightBytes)
        let rOutR0 = stereoChannelRms(0.2, 0.8, channel: 1, in: rightBytes)
        let rOutL1 = stereoChannelRms(1.2, 1.8, channel: 0, in: rightBytes)
        let rOutR1 = stereoChannelRms(1.2, 1.8, channel: 1, in: rightBytes)
        guard rOutL0 < 0.001, rOutR0 < 0.001, rOutL1 > 0.10, abs(rOutL1 - rOutR1) < 0.005 else {
            throw StudioError.message("Self-test: split-stereo Right export not centered or leaked Left (L0=\(rOutL0), R0=\(rOutR0), L1=\(rOutL1), R1=\(rOutR1)).")
        }
        let monoRefNormalized = fullVolume / 32768.0
        print("Split-stereo loudness check: monoRef=\(monoRefNormalized), splitL=\(lOutL0), splitR=\(rOutL1)")
        // Verify loudness parity with native 1-channel mono WAV (same 8000 peak sine)
        guard abs(lOutL0 - monoRefNormalized) < 0.005, abs(rOutL1 - monoRefNormalized) < 0.005 else {
            throw StudioError.message("Self-test: split-stereo loudness mismatch vs native mono (mono=\(monoRefNormalized), splitL=\(lOutL0), splitR=\(rOutL1)).")
        }
        print("Testing unified mixer multi-segment continuity across mono, split-stereo, 44.1kHz WAV, and M4A…")
        let longMonoURL = directory.appendingPathComponent("long-mono-48k.wav")
        let longMonoFrames = sampleRate * 24
        var longMonoData = wavHeader(dataSize: UInt32(longMonoFrames * 2), sampleRate: UInt32(sampleRate), channels: 1)
        for f in 0..<longMonoFrames {
            var v = Int16(sin(Double(f) / Double(sampleRate) * 440.0 * 2 * .pi) * 8_000.0).littleEndian
            withUnsafeBytes(of: &v) { longMonoData.append(contentsOf: $0) }
        }
        try longMonoData.write(to: longMonoURL)
        let longMonoSrc = try inspect(url: longMonoURL)

        let longSplitURL = directory.appendingPathComponent("long-split-48k.wav")
        var longSplitData = wavHeader(dataSize: UInt32(longMonoFrames * 4), sampleRate: UInt32(sampleRate), channels: 2)
        for f in 0..<longMonoFrames {
            var lv = Int16(sin(Double(f) / Double(sampleRate) * 440.0 * 2 * .pi) * 8_000.0).littleEndian
            var rv = Int16(sin(Double(f) / Double(sampleRate) * 660.0 * 2 * .pi) * 8_000.0).littleEndian
            withUnsafeBytes(of: &lv) { longSplitData.append(contentsOf: $0) }
            withUnsafeBytes(of: &rv) { longSplitData.append(contentsOf: $0) }
        }
        try longSplitData.write(to: longSplitURL)
        let longSplitSrcs = try inspectSplitStereo(url: longSplitURL)

        let long44URL = directory.appendingPathComponent("long-stereo-44k.wav")
        let long44Frames = rate44 * 24
        var long44Data = wavHeader(dataSize: UInt32(long44Frames * 4), sampleRate: UInt32(rate44), channels: 2)
        for f in 0..<long44Frames {
            var v = Int16(sin(Double(f) / Double(rate44) * 330.0 * 2 * .pi) * 8_000.0).littleEndian
            withUnsafeBytes(of: &v) { long44Data.append(contentsOf: $0); long44Data.append(contentsOf: $0) }
        }
        try long44Data.write(to: long44URL)
        let long44Src = try inspect(url: long44URL)

        let longM4aURL = directory.appendingPathComponent("long-aac.m4a")
        let longM4aSem = DispatchSemaphore(value: 0)
        var longM4aErr: Error?
        export(payload: [
            "sources": [longMonoSrc],
            "clips": [["id": "lm", "sourceId": longMonoSrc["id"]!, "sourceStart": 0.0, "duration": 24.0, "start": 0.0, "track": 0]]
        ], to: longM4aURL, format: "m4a", progress: { _ in }) { err in longM4aErr = err; longM4aSem.signal() }
        guard longM4aSem.wait(timeout: .now() + 60) == .success else { throw StudioError.message("Self-test: long M4A source export timed out.") }
        if let longM4aErr { throw longM4aErr }
        let longM4aSrc = try inspect(url: longM4aURL)

        func renderRange(plan: StudioMixPlan, startFrame: Int64, frameCount: Int) -> ([Float], [Float]) {
            let renderer = StudioTimelineRenderer(plan: plan)
            renderer.seek(toFrame: startFrame)
            var outL = [Float](repeating: 0, count: frameCount)
            var outR = [Float](repeating: 0, count: frameCount)
            var tmpL = [Float](repeating: 0, count: 4096)
            var tmpR = [Float](repeating: 0, count: 4096)
            var done = 0
            while done < frameCount {
                let n = min(4096, frameCount - done)
                renderer.renderBlock(startFrame: startFrame + Int64(done), frameCount: n, intoLeft: &tmpL, intoRight: &tmpR)
                for i in 0..<n {
                    outL[done + i] = tmpL[i]
                    outR[done + i] = tmpR[i]
                }
                done += n
            }
            return (outL, outR)
        }
        func sliceRms(_ samples: [Float], _ from: Double, _ to: Double) -> Double {
            let i0 = max(0, min(samples.count, Int((from * Double(sampleRate)).rounded())))
            let i1 = max(i0, min(samples.count, Int((to * Double(sampleRate)).rounded())))
            guard i1 > i0 else { return 0 }
            var sum = 0.0
            for i in i0..<i1 { let v = Double(samples[i]); sum += v * v }
            return sqrt(sum / Double(i1 - i0))
        }

        // Build 10 non-contiguous clips (cuts + gaps) with track gain 1.25, cosine region 0.5x on clip 5, and clip boost 2.0x on clip 7
        var segClips = [[String: Any]]()
        var segExpected = [(start: Double, end: Double, expectedRatio: Double)]()
        var cursorT = 0.0
        for i in 0..<10 {
            let dur = 0.4
            let gap = (i % 3 == 1) ? 0.2 : 0.0
            let clipGain = (i == 7) ? 2.0 : 1.0
            let isInRegion = (i == 5)
            segClips.append([
                "id": "seg\(i)",
                "sourceId": "__SRC__",
                "sourceStart": Double(i) * 2.0,
                "duration": dur,
                "start": cursorT,
                "track": 0,
                "gain": clipGain
            ])
            let expectedMul = 1.25 * clipGain * (isInRegion ? 0.5 : 1.0)
            segExpected.append((cursorT, cursorT + dur, expectedMul))
            cursorT += dur + gap
        }
        let regionWindow = segExpected[5]
        let formatCases: [(String, [[String: Any]], String)] = [
            ("mono-48k", [longMonoSrc], longMonoSrc["id"] as! String),
            ("split-L-48k", longSplitSrcs, longSplitSrcs[0]["id"] as! String),
            ("split-R-48k", longSplitSrcs, longSplitSrcs[1]["id"] as! String),
            ("stereo-44k", [long44Src], long44Src["id"] as! String),
            ("aac-m4a", [longM4aSrc], longM4aSrc["id"] as! String)
        ]
        for (label, srcs, sid) in formatCases {
            let clipsForCase = segClips.map { c -> [String: Any] in
                var copy = c; copy["sourceId"] = sid; return copy
            }
            let payload: [String: Any] = [
                "sources": srcs,
                "clips": clipsForCase,
                "tracks": [[
                    "id": 0,
                    "gain": 1.25,
                    "volumeRegions": [[
                        "id": "vr",
                        "start": regionWindow.start,
                        "end": regionWindow.end,
                        "gain": 0.5,
                        "ramp": 0.05
                    ]]
                ]]
            ]
            let plan = try StudioMixPlan(payload: payload)
            let (contL, contR) = renderRange(plan: plan, startFrame: 0, frameCount: Int(plan.totalFrames))
            let tol = (label == "aac-m4a") ? 0.08 : 0.04
            for (idx, exp) in segExpected.enumerated() {
                let gotL = sliceRms(contL, exp.start + 0.08, exp.end - 0.08) / monoRefNormalized
                let gotR = sliceRms(contR, exp.start + 0.08, exp.end - 0.08) / monoRefNormalized
                let expected = min(exp.expectedRatio, 1.0 / monoRefNormalized)
                guard abs(gotL - expected) < tol && abs(gotR - expected) < tol else {
                    throw StudioError.message("Self-test: \(label) clip \(idx) wrong continuous level (got=\(gotL)/\(gotR), expected=\(expected)).")
                }
            }
            // Compare restarted playback directly at clips 3, 6, 9 against continuous playback
            for restartIdx in [3, 6, 9] {
                let exp = segExpected[restartIdx]
                let startF = Int64(((exp.start + 0.05) * Double(sampleRate)).rounded())
                let countF = Int((0.25 * Double(sampleRate)).rounded())
                let (reL, reR) = renderRange(plan: plan, startFrame: startF, frameCount: countF)
                let contRatio = sliceRms(contL, exp.start + 0.08, exp.start + 0.28)
                let reRatioL = sliceRms(reL, 0.03, 0.23)
                let reRatioR = sliceRms(reR, 0.03, 0.23)
                guard abs(reRatioL / max(1e-6, contRatio) - 1.0) < 0.03 && abs(reRatioR / max(1e-6, contRatio) - 1.0) < 0.03 else {
                    throw StudioError.message("Self-test: \(label) restart at clip \(restartIdx) differed from continuous (cont=\(contRatio), restart=\(reRatioL)/\(reRatioR)).")
                }
            }
            // Verify production export (WAV + M4A) matches for split-L and aac-m4a
            if label == "split-L-48k" || label == "aac-m4a" {
                let expWav = directory.appendingPathComponent("unified-\(label).wav")
                let expM4a = directory.appendingPathComponent("unified-\(label).m4a")
                let s1 = DispatchSemaphore(value: 0); var e1: Error?
                export(payload: payload, to: expWav, format: "wav", progress: { _ in }) { err in e1 = err; s1.signal() }
                guard s1.wait(timeout: .now() + 60) == .success else { throw StudioError.message("Self-test: unified WAV export timed out (\(label)).") }
                if let e1 { throw e1 }
                let wavBytes = try Data(contentsOf: expWav)
                let s2 = DispatchSemaphore(value: 0); var e2: Error?
                export(payload: payload, to: expM4a, format: "m4a", progress: { _ in }) { err in e2 = err; s2.signal() }
                guard s2.wait(timeout: .now() + 60) == .success else { throw StudioError.message("Self-test: unified M4A export timed out (\(label)).") }
                if let e2 { throw e2 }
                let m4aSrc = try inspect(url: expM4a)
                let m4aPlan = try StudioMixPlan(payload: ["sources": [m4aSrc], "clips": [["id": "chk", "sourceId": m4aSrc["id"]!, "sourceStart": 0.0, "duration": plan.totalDuration, "start": 0.0, "track": 0]]])
                let (m4aL, _) = renderRange(plan: m4aPlan, startFrame: 0, frameCount: Int(m4aPlan.totalFrames))
                for idx in [0, 3, 5, 7, 9] {
                    let exp = segExpected[idx]
                    let wR = stereoChannelRms(exp.start + 0.08, exp.end - 0.08, channel: 0, in: wavBytes) / monoRefNormalized
                    let mR = sliceRms(m4aL, exp.start + 0.08, exp.end - 0.08) / monoRefNormalized
                    guard abs(wR - exp.expectedRatio) < 0.08 && abs(mR - exp.expectedRatio) < 0.12 else {
                        throw StudioError.message("Self-test: unified export mismatch on \(label) clip \(idx) (wav=\(wR), m4a=\(mR), expected=\(exp.expectedRatio)).")
                    }
                }
            }
        }

        print("Testing soft-knee limiter ordering and per-sample boost isolation…")
        let peakURL = directory.appendingPathComponent("loud-peak.wav")
        let peakFrames = sampleRate * 4
        var peakData = wavHeader(dataSize: UInt32(peakFrames * 2), sampleRate: UInt32(sampleRate), channels: 1)
        for f in 0..<peakFrames {
            // 0.85 peak sine for first 2s, 0.95 peak sine for next 2s
            let amp = f < sampleRate * 2 ? 0.85 : 0.95
            var v = Int16((sin(Double(f) / Double(sampleRate) * 440.0 * 2 * .pi) * amp * 32767.0).rounded()).littleEndian
            withUnsafeBytes(of: &v) { peakData.append(contentsOf: $0) }
        }
        try peakData.write(to: peakURL)
        let peakSrc = try inspect(url: peakURL)
        let peakId = peakSrc["id"] as! String

        // Case 1: 0.85 peak * clip gain 0.25 * track gain 3.0 = 0.75 * 0.85 = 0.6375 peak (NO soft-knee limiting!)
        let orderPlan = try StudioMixPlan(payload: [
            "sources": [peakSrc],
            "clips": [["id": "ord", "sourceId": peakId, "sourceStart": 0.0, "duration": 1.0, "start": 0.0, "track": 0, "gain": 0.25]],
            "tracks": [["id": 0, "gain": 3.0]]
        ])
        let (ordL, _) = renderRange(plan: orderPlan, startFrame: 0, frameCount: sampleRate)
        let expectedLinearRms = 0.85 * 0.75 / sqrt(2.0)
        let gotOrderRms = sliceRms(ordL, 0.1, 0.9)
        guard abs(gotOrderRms / expectedLinearRms - 1.0) < 0.005 else {
            throw StudioError.message("Self-test: soft-knee limiter crushed un-boosted effective gain (got=\(gotOrderRms), expected=\(expectedLinearRms)).")
        }

        // Case 2: Normal 0.95-peak clip (gain=1.0) continuously split after a boosted clip (gain=2.0) on same lane:
        // normal clip must NOT be compressed, and zero boost leakage at the exact boundary frame.
        let isoPlan = try StudioMixPlan(payload: [
            "sources": [peakSrc],
            "clips": [
                ["id": "boost", "sourceId": peakId, "sourceStart": 2.0, "duration": 1.0, "start": 0.0, "track": 0, "gain": 2.0],
                ["id": "norm", "sourceId": peakId, "sourceStart": 3.0, "duration": 1.0, "start": 1.0, "track": 0, "gain": 1.0]
            ]
        ])
        let (isoL, _) = renderRange(plan: isoPlan, startFrame: 0, frameCount: sampleRate * 2)
        let expectedNormRms = 0.95 / sqrt(2.0)
        let gotNormRms = sliceRms(isoL, 1.1, 1.9)
        guard abs(gotNormRms / expectedNormRms - 1.0) < 0.005 else {
            throw StudioError.message("Self-test: boosted clip caused soft-knee compression on normal clip (got=\(gotNormRms), expected=\(expectedNormRms)).")
        }
        // Check exact boundary sample at t = 1.0s (frame 48000) and near-peak frame 48027
        let boundaryCheckFrame = sampleRate + 27
        let refFrame = sampleRate * 3 + 27
        let expectedBoundarySample = sin(Double(refFrame) / Double(sampleRate) * 440.0 * 2 * .pi) * 0.95
        guard abs(Double(isoL[sampleRate])) < 0.002,
              abs(Double(isoL[boundaryCheckFrame]) - expectedBoundarySample) < 0.02 else {
            throw StudioError.message("Self-test: clip boost leaked past clip boundary (got0=\(isoL[sampleRate]), got27=\(isoL[boundaryCheckFrame]), expected27=\(expectedBoundarySample)).")
        }

        print("Testing seek accuracy inside fades, volume regions, and clip boosts…")
        let seekAccPlan = try StudioMixPlan(payload: [
            "sources": [longMonoSrc],
            "clips": [
                ["id": "sa1", "sourceId": longMonoSrc["id"]!, "sourceStart": 0.0, "duration": 2.0, "start": 0.0, "track": 0, "fadeIn": 0.5, "fadeOut": 0.5, "gain": 1.0],
                ["id": "sa2", "sourceId": longMonoSrc["id"]!, "sourceStart": 2.0, "duration": 1.0, "start": 2.0, "track": 0, "gain": 1.5]
            ],
            "tracks": [[
                "id": 0,
                "gain": 1.0,
                "volumeRegions": [["id": "svr", "start": 0.6, "end": 1.4, "gain": 0.4, "ramp": 0.1]]
            ]]
        ])
        let (saContL, _) = renderRange(plan: seekAccPlan, startFrame: 0, frameCount: Int(seekAccPlan.totalFrames))
        for seekT in [0.15, 0.65, 1.0, 1.65, 2.2] {
            let sf = Int64((seekT * Double(sampleRate)).rounded())
            let (saSeekL, _) = renderRange(plan: seekAccPlan, startFrame: sf, frameCount: sampleRate / 4)
            let cR = sliceRms(saContL, seekT, seekT + 0.25)
            let sR = sliceRms(saSeekL, 0.0, 0.25)
            guard abs(sR / max(1e-6, cR) - 1.0) < 0.01 else {
                throw StudioError.message("Self-test: seek at \(seekT)s diverged from continuous mix (cont=\(cR), seek=\(sR)).")
            }
        }

        print("Testing live AVAudioEngine multi-segment playback (continuous vs restart) and live seek…")
        let liveEngine = AudioEngine()
        liveEngine.mutedForTesting = true
        let tapLock = NSLock()
        var tapSamples = [Float]()
        var tapActive = false
        liveEngine.installTestAudioTap { buffer, _ in
            guard let ch = buffer.floatChannelData?[0] else { return }
            let n = Int(buffer.frameLength)
            tapLock.lock()
            if tapActive {
                for i in 0..<n { tapSamples.append(ch[i]) }
            }
            tapLock.unlock()
        }
        // 6 non-contiguous split-stereo L clips (0.4s each = 2.4s total, played at 2.0x = ~1.2s wall clock)
        let liveClips: [[String: Any]] = (0..<6).map { i in
            ["id": "live\(i)", "sourceId": longSplitSrcs[0]["id"]!, "sourceStart": Double(i) * 2.0, "duration": 0.4, "start": Double(i) * 0.4, "track": 0]
        }
        let livePayload: [String: Any] = ["sources": longSplitSrcs, "clips": liveClips, "rate": 2.0, "time": 0.0, "playbackId": "live-cont"]
        tapLock.lock(); tapSamples.removeAll(); tapActive = true; tapLock.unlock()
        _ = try liveEngine.play(payload: livePayload)
        RunLoop.current.run(until: Date().addingTimeInterval(1.35))
        tapLock.lock(); tapActive = false; let contTap = tapSamples; tapLock.unlock()
        liveEngine.pause()

        // Split captured stream into 6 ~0.2s wall-clock bins (trimming leading silence before signal onset)
        guard let firstLoudIdx = contTap.firstIndex(where: { abs($0) > 0.02 }) else {
            liveEngine.removeTestAudioTap()
            throw StudioError.message("Self-test: live AVAudioEngine produced no audible signal across split-stereo clips.")
        }
        let activeCont = Array(contTap[firstLoudIdx...])
        let binFrames = Int(0.2 * Double(sampleRate))
        var contBinRms = [Double]()
        for i in 0..<5 {
            let b0 = i * binFrames + binFrames / 6
            let b1 = min(activeCont.count, (i + 1) * binFrames - binFrames / 6)
            if b1 > b0 {
                let s = activeCont[b0..<b1]
                let r = sqrt(s.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(s.count))
                contBinRms.append(r)
            }
        }
        guard contBinRms.count == 5, contBinRms.allSatisfy({ $0 > monoRefNormalized * 0.75 }) else {
            liveEngine.removeTestAudioTap()
            throw StudioError.message("Self-test: live AVAudioEngine dropped out across non-contiguous split-stereo clips (bins=\(contBinRms), ref=\(monoRefNormalized)).")
        }

        // Restart directly at clip 4 (t = 1.6s) and verify RMS matches clip 4 from continuous playback
        var restartPayload = livePayload
        restartPayload["time"] = 1.6
        restartPayload["playbackId"] = "live-restart"
        tapLock.lock(); tapSamples.removeAll(); tapActive = true; tapLock.unlock()
        _ = try liveEngine.play(payload: restartPayload)
        RunLoop.current.run(until: Date().addingTimeInterval(0.35))
        tapLock.lock(); tapActive = false; let restartTap = tapSamples; tapLock.unlock()
        liveEngine.pause()
        guard let reFirst = restartTap.firstIndex(where: { abs($0) > 0.02 }) else {
            liveEngine.removeTestAudioTap()
            throw StudioError.message("Self-test: live AVAudioEngine restart produced no audio.")
        }
        let reSlice = restartTap[reFirst..<min(restartTap.count, reFirst + Int(0.15 * Double(sampleRate)))]
        let reRms = sqrt(reSlice.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(max(1, reSlice.count)))
        guard abs(reRms / max(1e-6, contBinRms[4]) - 1.0) < 0.25 else {
            liveEngine.removeTestAudioTap()
            throw StudioError.message("Self-test: live AVAudioEngine continuous vs restart RMS diverged (cont=\(contBinRms[4]), restart=\(reRms)).")
        }

        // Live seek while playing
        var seekLiveEvents = [[String: Any]]()
        liveEngine.eventHandler = { name, evt in if name == "playback" { seekLiveEvents.append(evt) } }
        var seekLivePayload = livePayload
        seekLivePayload["rate"] = 1.0
        seekLivePayload["playbackId"] = "live-seek"
        _ = try liveEngine.play(payload: seekLivePayload)
        RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        tapLock.lock(); tapSamples.removeAll(); tapActive = true; tapLock.unlock()
        _ = liveEngine.seek(time: 1.6)
        RunLoop.current.run(until: Date().addingTimeInterval(0.35))
        tapLock.lock(); tapActive = false; let seekTap = tapSamples; tapLock.unlock()
        liveEngine.pause()
        liveEngine.removeTestAudioTap()
        let seekPeak = seekTap.map(abs).max() ?? 0
        let postSeekTimes = seekLiveEvents.filter { ($0["playing"] as? Bool) == true }.compactMap { $0["time"] as? Double }
        guard seekPeak > Float(monoRefNormalized * 0.7), let lastSeekTime = postSeekTimes.last, lastSeekTime >= 1.65 else {
            throw StudioError.message("Self-test: live seek while playing dropped audio or failed to advance clock (peak=\(seekPeak), lastTime=\(String(describing: postSeekTimes.last))).")
        }

        print("Testing overlapping master-bus headroom (zero hard clipping + exact duration + 0-sample onset)…")
        let hotURL = directory.appendingPathComponent("hot_tone.wav")
        var hotData = wavHeader(dataSize: UInt32(sampleRate * 1 * 2), sampleRate: UInt32(sampleRate), channels: 1)
        for frame in 0..<sampleRate {
            var value = Int16(sin(Double(frame) / Double(sampleRate) * 440.0 * 2 * .pi) * 21_300).littleEndian // ~0.65 peak
            withUnsafeBytes(of: &value) { hotData.append(contentsOf: $0) }
        }
        try hotData.write(to: hotURL)
        let hotSource = try inspect(url: hotURL)
        let hotID = hotSource["id"] as! String
        let sumPayload: [String: Any] = [
            "sources": [hotSource],
            "clips": [
                ["id": "hotA", "sourceId": hotID, "sourceStart": 0.0, "duration": 1.0, "start": 0.0, "track": 0, "gain": 1.0],
                ["id": "hotB", "sourceId": hotID, "sourceStart": 0.0, "duration": 1.0, "start": 0.0, "track": 1, "gain": 1.0]
            ]
        ]
        // Verify legacy composition WAV export limiter
        let sumRendered = try render(payload: sumPayload)
        let sumLegacyWav = directory.appendingPathComponent("sum_limited_legacy.wav")
        try exportWAV(composition: sumRendered.composition, audioMix: sumRendered.audioMix, to: sumLegacyWav, progress: { _ in })
        let sumLegacyWavInfo = try inspect(url: sumLegacyWav)
        let sumLegacyWavPeak = (sumLegacyWavInfo["peaks"] as? [Double])?.max() ?? 0
        guard abs((sumLegacyWavInfo["duration"] as! Double) - 1.0) < 0.002,
              sumLegacyWavPeak > 0.75 && sumLegacyWavPeak <= 0.90 else {
            throw StudioError.message("Self-test: legacy overlapping master-bus WAV limiter failed (dur=\(sumLegacyWavInfo["duration"]!), peak=\(sumLegacyWavPeak)).")
        }
        // Verify unified StudioTimelineRenderer production WAV export limiter
        let sumWav = directory.appendingPathComponent("sum_limited.wav")
        let sumWavSem = DispatchSemaphore(value: 0)
        var sumWavErr: Error?
        export(payload: sumPayload, to: sumWav, format: "wav", progress: { _ in }) { error in sumWavErr = error; sumWavSem.signal() }
        guard sumWavSem.wait(timeout: .now() + 60) == .success else { throw StudioError.message("Self-test: overlapping master-bus WAV timed out.") }
        if let sumWavErr { throw sumWavErr }
        let sumWavInfo = try inspect(url: sumWav)
        let sumWavPeak = (sumWavInfo["peaks"] as? [Double])?.max() ?? 0
        guard abs((sumWavInfo["duration"] as! Double) - 1.0) < 0.002,
              sumWavPeak > 0.75 && sumWavPeak <= 0.90 else {
            throw StudioError.message("Self-test: overlapping master-bus WAV limiter failed (dur=\(sumWavInfo["duration"]!), peak=\(sumWavPeak)).")
        }
        // Verify unified StudioTimelineRenderer production M4A export limiter
        let sumM4a = directory.appendingPathComponent("sum_limited.m4a")
        let sumSem = DispatchSemaphore(value: 0)
        var sumErr: Error?
        export(payload: sumPayload, to: sumM4a, format: "m4a", progress: { _ in }) { error in sumErr = error; sumSem.signal() }
        guard sumSem.wait(timeout: .now() + 60) == .success else { throw StudioError.message("Self-test: overlapping master-bus M4A timed out.") }
        if let sumErr { throw sumErr }
        let sumM4aInfo = try inspect(url: sumM4a)
        let sumM4aPeak = (sumM4aInfo["peaks"] as? [Double])?.max() ?? 0
        guard abs((sumM4aInfo["duration"] as! Double) - 1.0) < 0.05,
              sumM4aPeak > 0.75 && sumM4aPeak <= 0.94 else {
            throw StudioError.message("Self-test: overlapping master-bus M4A limiter failed (dur=\(sumM4aInfo["duration"]!), peak=\(sumM4aPeak)).")
        }
        print("PASS: audio import, waveform peaks, reordered clip frequencies, timeline gap, overlapping tracks, audible fade/volume envelopes, seeking within fades, trailing and pure silence, WAV/M4A parity, review playback identity, invalid input rejection, original source protection (direct, symlink, hardlink), 3-speaker non-ripple merged render, track global/local volume mixing & soft limiter, overlapping master-bus lookahead limiter, playback speed clock sync, split-stereo L/R channel isolation, unified mixer multi-segment continuity & restart parity, limiter ordering & boost isolation, and live AVAudioEngine playback/seek.")
    }
}
