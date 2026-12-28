import Foundation
import AVFoundation

/// Bounded original-source activity check, not phonetic alignment or classification.
enum CutActivity {
    static func analyze(payload: [String: Any]) throws -> [String: Any] {
        guard let path = payload["path"] as? String,
              let ranges = payload["ranges"] as? [[String: Any]], !ranges.isEmpty, ranges.count <= 64 else {
            throw StudioError.message("Invalid cut timing request.")
        }
        let channelIndex: Int?
        if let rawCh = payload["channelIndex"] as? NSNumber, CFGetTypeID(rawCh) != CFBooleanGetTypeID() {
            let val = rawCh.doubleValue
            guard val.isFinite, floor(val) == val, val >= 0, val <= 31 else {
                throw StudioError.message("Invalid cut timing channel index.")
            }
            channelIndex = Int(val)
        } else {
            channelIndex = nil
        }
        let asset = AVURLAsset(url: URL(fileURLWithPath: path))
        let duration = CMTimeGetSeconds(asset.duration)
        guard duration.isFinite, duration > 0, let track = asset.tracks(withMediaType: .audio).first else {
            throw StudioError.message("Could not read source audio for cut timing.")
        }
        var windows = [[String: Any]]()
        for range in ranges {
            guard let start = (range["start"] as? NSNumber)?.doubleValue,
                  let end = (range["end"] as? NSNumber)?.doubleValue,
                  start.isFinite, end.isFinite, start >= 0, end > start, end <= duration + 0.05, end - start <= 60 else {
                throw StudioError.message("This word has invalid source timing. Select its boundaries in the waveform.")
            }
            let first = max(0, start - 1.5), last = min(duration, end + 1.5), step = 0.01
            let binCount = Int(ceil((last - first) / step - 1e-7))
            let reader = try AVAssetReader(asset: asset)
            reader.timeRange = CMTimeRange(start: CMTime(seconds: first, preferredTimescale: 1_000_000), duration: CMTime(seconds: last - first, preferredTimescale: 1_000_000))
            let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
                AVFormatIDKey: kAudioFormatLinearPCM, AVLinearPCMBitDepthKey: 32,
                AVLinearPCMIsFloatKey: true, AVLinearPCMIsBigEndianKey: false,
                AVLinearPCMIsNonInterleaved: false
            ])
            output.alwaysCopiesSampleData = false
            guard reader.canAdd(output) else { throw StudioError.message("Cannot decode this source for cut timing.") }
            reader.add(output)
            guard reader.startReading() else { throw reader.error ?? StudioError.message("Cannot read cut timing audio.") }
            var sums = [[Double]](), counts = [Int](repeating: 0, count: binCount)
            while let sample = output.copyNextSampleBuffer() {
                guard let block = CMSampleBufferGetDataBuffer(sample),
                      let description = CMSampleBufferGetFormatDescription(sample),
                      let format = CMAudioFormatDescriptionGetStreamBasicDescription(description) else {
                    throw StudioError.message("Missing source PCM data for cut timing.")
                }
                let rate = format.pointee.mSampleRate, channels = Int(format.pointee.mChannelsPerFrame)
                guard rate.isFinite, rate > 0, channels > 0 else { throw StudioError.message("Invalid source audio format.") }
                if let chIdx = channelIndex, chIdx >= channels {
                    throw StudioError.message("Source audio does not contain the requested speaker channel.")
                }
                if sums.isEmpty { sums = Array(repeating: Array(repeating: 0, count: channels), count: binCount) }
                guard sums[0].count == channels else { throw StudioError.message("Source audio format changed during cut timing.") }
                let timestamp = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample))
                var pointer: UnsafeMutablePointer<Int8>?, length = 0
                guard timestamp.isFinite, CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &length, dataPointerOut: &pointer) == kCMBlockBufferNoErr, let pointer else {
                    throw StudioError.message("Could not read source samples for cut timing.")
                }
                try pointer.withMemoryRebound(to: Float.self, capacity: length / 4) { samples in
                    let frames = min(CMSampleBufferGetNumSamples(sample), length / 4 / channels)
                    for frame in 0..<frames {
                        let time = timestamp + Double(frame) / rate
                        if time < first || time >= last { continue }
                        let index = min(binCount - 1, Int((time - first) / step))
                        for channel in 0..<channels {
                            let value = Double(samples[frame * channels + channel])
                            guard value.isFinite else { throw StudioError.message("Source audio contains invalid samples.") }
                            sums[index][channel] += value * value
                        }
                        counts[index] += 1
                    }
                }
            }
            guard reader.status == .completed, !sums.isEmpty, counts.allSatisfy({ $0 > 0 }) else {
                throw reader.error ?? StudioError.message("Source audio ended before cut timing could be checked.")
            }
            let rms = sums.enumerated().map { index, channels in
                let energy: Double
                if let chIdx = channelIndex, chIdx < channels.count {
                    energy = channels[chIdx]
                } else {
                    energy = channels.max() ?? 0
                }
                return sqrt(energy / Double(counts[index]))
            }
            windows.append(["start": first, "step": step, "rms": rms])
        }
        return ["windows": windows]
    }
}
