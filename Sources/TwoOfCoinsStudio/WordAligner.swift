import Foundation
import AVFoundation

/// Align lexical units on a 5 ms grid. A cut has two sides: the previous
/// word ends before a pause, and the next starts after it.
struct WordAligner {
    typealias Word = WhisperTranscript.Word
    private static let fps = 200.0
    private let energy: [Float]
    private let high: [Float]
    private let gaps: [Int: Int]
    private let silence: [Int]

    init(wav: URL, checkCancellation: () throws -> Void) throws {
        let file = try AVAudioFile(forReading: wav)
        let format = file.processingFormat
        guard format.sampleRate == 16000, format.channelCount == 1,
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 80 * 400),
              let samples = buffer.floatChannelData?[0] else { throw CocoaError(.fileReadCorruptFile) }
        var levels = [Float](), differences = [Float]()
        var previous: Float = 0
        while file.framePosition < file.length {
            try checkCancellation()
            try file.read(into: buffer)
            let length = Int(buffer.frameLength)
            guard length > 0 else { break }
            for i in stride(from: 0, to: length, by: 80) {
                let end = min(length, i + 80)
                var power: Float = 0, flux: Float = 0
                for j in i..<end {
                    let x = samples[j], d = x - previous
                    previous = x
                    power += x * x
                    flux += d * d
                }
                levels.append(10 * log10(max(1e-10, power / Float(end - i))))
                differences.append(10 * log10(max(1e-10, flux / Float(end - i))))
            }
        }
        energy = levels
        high = differences
        // Compute local noise and speech levels without retaining podcast PCM.
        var quiet = [Bool]()
        for i in stride(from: 0, to: levels.count, by: 1000) {
            try checkCancellation()
            let window = levels[max(0, i - 500)..<min(levels.count, i + 1500)].sorted()
            let noise = window[window.count / 10], speech = window[window.count * 9 / 10]
            let threshold = max(-70, min(speech - 20, max(noise + 9, speech - 36)))
            for j in i..<min(i + 1000, levels.count) {
                quiet.append(levels[j] < threshold && differences[j] < threshold + 3)
            }
        }
        // Prefix counts let each candidate interval measure dead air in O(1).
        var pauses = [Int: Int](), prefix = [0], i = 0
        while i < quiet.count {
            if !quiet[i] { prefix.append(prefix.last!); i += 1; continue }
            let left = i
            while i < quiet.count && quiet[i] { i += 1 }
            // Leave a little room for soft attacks and release tails.
            let pad = min(2, (i - left) / 4)
            let paused = i - left >= 4
            if paused { pauses[left + pad] = i - pad }
            for j in left..<i {
                prefix.append(prefix.last! + (paused && j >= left + pad && j < i - pad ? 1 : 0))
            }
        }
        gaps = pauses
        silence = prefix
    }

    private struct Cut {
        let end: Int
        let start: Int
        let cost: Double
        var total = Double.infinity
        var parent = -1
    }

    private func cut(_ i: Int) -> Cut {
        if let next = gaps[i] {
            return Cut(end: i, start: next, cost: -3 - min(4, Double(next - i) / 10))
        }
        if i == 0 || i == energy.count { return Cut(end: i, start: i, cost: -2) }
        // Prefer energy valleys and the transition from a vowel to a noisy
        // consonant. The first difference emphasizes high frequencies.
        let a = max(0, i - 4), b = min(energy.count - 1, i + 3)
        let valley = min(energy[i - 1], energy[i])
        let slope = abs((high[b] - energy[b]) - (high[a] - energy[a]))
        let leftPeak = max(energy[a], energy[max(0, i - 10)])
        let rightPeak = max(energy[b], energy[min(energy.count - 1, i + 9)])
        let depth = (leftPeak + rightPeak) / 2 - valley
        let reward = min(2.5, max(0, Double(depth) / 7)) + min(0.65, Double(slope) / 24)
        return Cut(end: i, start: i, cost: -reward)
    }

    private static func han(_ c: Character) -> Bool {
        c.unicodeScalars.first?.properties.isIdeographic == true
    }

    private struct Unit {
        let word: Word
        let anchor: Int
        let length: Int
        let head: Int
        let tail: Int
        let endsInStop: Bool
        init(_ word: Word) {
            self.word = word
            let text = word.text.filter { $0.isLetter || $0.isNumber }
            let syllables = text.filter { han($0) || $0.isNumber }.count
            endsInStop = text.lowercased().last.map { "ptkbdg".contains($0) } ?? false
            // Broad duration priors in frames: 205 ms per Han syllable,
            // or a base 110 ms plus 55 ms per letter for alphabetic words.
            length = syllables > 0 ? min(200, 41 * syllables) : min(150, 22 + 11 * text.count)
            anchor = Int(((word.lastAnchor ?? (word.start + word.end) * 0.5) * fps).rounded())
            let first = Int(((word.firstAnchor ?? word.lastAnchor ?? word.start) * fps).rounded())
            // The attention ridge typically intersects the last vowel.
            tail = min(40, 6 + length / 3)
            head = max(3 * length / 4 - 5, anchor - first + 25)
        }
    }

    private func candidates(_ unit: Unit, initial: Bool) -> [Cut] {
        let target = initial ? unit.anchor - unit.head : unit.anchor + unit.tail
        // Search within 375 ms on either side, independent of media length.
        let lo = max(0, target - 75), hi = min(energy.count, target + 75)
        guard lo <= hi else { return [] }
        var nodes = [Cut]()
        for i in lo...hi {
            if initial {
                if i < energy.count && silence[i + 1] == silence[i] {
                    let gap = i > 0 && silence[i] > silence[i - 1]
                    var node = cut(i)
                    node.total = gap ? -4 : node.cost
                    nodes.append(node)
                }
            } else if i > 0 && silence[i] == silence[i - 1] {
                nodes.append(cut(i))
            }
        }
        return nodes
    }

    private func extend(_ previous: [Cut], with unit: Unit) -> [Cut] {
        var next = candidates(unit, initial: false)
        let spread = Double(16 + unit.length / 4)
        for j in next.indices {
            let end = next[j].end
            let tailError = Double(end - unit.anchor - unit.tail) / spread
            // Large valleys inside a multi-syllable unit can be attractive,
            // but cutting before the attention peak often loses a syllable.
            let early = Double(max(0, unit.anchor - end)) / 9
            var base = next[j].cost + tailError * tailError * (unit.length > 65 ? 0.7 : 1) + early * early
            // A short closure followed by a brief burst and a second pause
            // can be a final stop consonant. Keep the burst with its word.
            let resume = next[j].start
            if resume > end, resume - end < 16, unit.endsInStop,
               let burstEnd = (resume..<min(resume + 9, energy.count)).first(where: { gaps[$0] != nil }),
               high[resume..<burstEnd].contains(where: { $0 > -50 }) {
                base += 3
            }
            for k in previous.indices where previous[k].total.isFinite {
                let start = previous[k].start, length = end - start
                guard length >= 6 else { continue }
                let silent = silence[end] - silence[start]
                guard length - silent >= 5 else { continue }
                let headError = Double(start - unit.anchor + unit.head) / (spread + 7)
                let durationError = Double(length - unit.length) / (spread + 4)
                let cost = previous[k].total + base + headError * headError + 0.5 * durationError * durationError
                    + 0.16 * Double(silent)
                if cost < next[j].total {
                    next[j].total = cost
                    next[j].parent = k
                }
            }
        }
        return next.filter { $0.total.isFinite }
    }

    func align(_ words: [Word], duration: Double, checkCancellation: () throws -> Void) throws -> [Word] {
        var result = [Word](), units = [Unit](), rows = [[Cut]]()
        // Backtrack the least-cost monotone path. Limit the retained lattice
        // on long recordings. Disconnected runs can restart after a dropout.
        func flush() {
            guard let last = rows.last, !units.isEmpty,
                  var index = last.indices.min(by: { last[$0].total < last[$1].total }) else { return }
            var intervals = [Range<Int>]()
            for row in (1..<rows.count).reversed() {
                let node = rows[row][index]
                index = node.parent
                intervals.append(rows[row - 1][index].start..<node.end)
            }
            for (unit, span) in zip(units, intervals.reversed()) {
                append(unit.word, span: span, duration: duration, to: &result)
            }
            rows.removeAll()
            units.removeAll()
        }
        for word in removingCollapsedEcho(words) {
            try checkCancellation()
            let unit = Unit(word)
            if let last = units.last, units.count >= 128 || unit.anchor - last.anchor > unit.head + last.tail + 150 {
                flush()
            }
            if rows.isEmpty { rows.append(candidates(unit, initial: true)) }
            var next = extend(rows.last!, with: unit)
            if next.isEmpty && !units.isEmpty {
                flush()
                rows.append(candidates(unit, initial: true))
                next = extend(rows.last!, with: unit)
            }
            if next.isEmpty { rows.removeAll(); continue }
            units.append(unit)
            rows.append(next)
        }
        flush()
        return result
    }

    // On trailing silence the decoder can replay its last phrase with every
    // attention head stuck on the same frame. Require both forms of evidence
    // so ordinary repeated words and hesitations survive.
    private func removingCollapsedEcho(_ words: [Word]) -> ArraySlice<Word> {
        guard let anchor = words.last?.lastAnchor else { return words[...] }
        var start = words.count - 1
        while start > 0 && words[start - 1].lastAnchor == anchor { start -= 1 }
        let count = words.count - start
        guard count >= 3, start >= count else { return words[...] }
        func lexical(_ word: Word) -> String {
            word.text.lowercased().filter { $0.isLetter || $0.isNumber }
        }
        let prior = words[(start - count)..<start].map(lexical)
        return words[start...].map(lexical) == prior ? words[..<start] : words[...]
    }

    private func append(_ word: Word, span: Range<Int>, duration: Double, to result: inout [Word]) {
        var parts = [String]()
        for c in word.text {
            if parts.isEmpty || Self.han(c) { parts.append(String(c)) }
            else { parts[parts.count - 1].append(c) }
        }
        if span.count < parts.count * 3 { parts = [word.text] }
        var start = span.lowerBound
        var stop = span.upperBound
        // Avoid following low-frequency room decay into a pause. Protect
        // weak fricatives and retain at least 20 ms after the voiced tail.
        if gaps[stop] != nil, span.count > 20 {
            let floor = min(-38, (energy[span].max() ?? -100) - 28)
            var last = stop
            while last > max(start + 6 * parts.count, stop - 24), energy[last - 1] < floor, high[last - 1] < floor - 5 {
                last -= 1
            }
            stop = min(stop, last + 4)
        }
        for (i, text) in parts.enumerated() {
            var end = stop
            var resume = stop
            if i + 1 < parts.count {
                let mean = Double(stop - span.lowerBound) / Double(parts.count)
                let ideal = span.lowerBound + Int((Double(i + 1) * mean).rounded())
                let radius = Int(mean * 0.35)
                // An internal pause must not swallow subsequent characters.
                end = ideal
                resume = ideal
                var best = Double.infinity
                for frame in (ideal - radius)...(ideal + radius) {
                    let edge = cut(frame)
                    guard edge.end > start, edge.start < stop,
                          edge.start < ideal + Int(mean * 0.65) else { continue }
                    let distance = Double(frame - ideal) / (mean * 0.25)
                    let cost = edge.cost + distance * distance
                    if cost < best { end = frame; resume = edge.start; best = cost }
                }
            }
            let lower = max(result.last?.end ?? 0, Double(start) / Self.fps)
            let upper = min(duration, Double(end) / Self.fps)
            if upper > lower { result.append(Word(text: text, start: lower, end: upper)) }
            start = resume
        }
    }
}
