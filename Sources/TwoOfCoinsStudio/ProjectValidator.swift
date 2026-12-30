import Foundation

/// Shared project validation and WebView bridge packing used by both macOS and iPadOS hosts.
enum ProjectValidator {
    static func validateProject(_ project: [String: Any]) throws {
        func invalid(_ detail: String) -> StudioError { .message("This project contains invalid \(StudioLanguage.text(detail)).") }
        func number(_ value: Any?) -> Double? {
            guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
            return number.doubleValue
        }
        guard let version = number(project["version"]), [1.0, 2.0, 3.0].contains(version) else { throw invalid("version information") }
        if let mode = project["mode"] {
            guard let modeString = mode as? String, ["single", "multispeaker"].contains(modeString) else {
                throw invalid("project mode")
            }
        }
        guard let sources = project["sources"] as? [[String: Any]], sources.count <= 1_000,
              let clips = project["clips"] as? [[String: Any]], clips.count <= 100_000 else { throw invalid("timeline data") }
        var sourceDurations = [String: Double]()
        for source in sources {
            guard let id = source["id"] as? String, sourceDurations[id] == nil,
                  source["path"] is String, let duration = number(source["duration"]),
                  duration.isFinite, duration > 0 else { throw invalid("source media") }
            if let chVal = source["channelIndex"] {
                guard let ch = number(chVal), ch.isFinite, floor(ch) == ch, (0.0...31.0).contains(ch) else {
                    throw invalid("source media")
                }
            }
            if let srcChVal = source["sourceChannels"] {
                guard let sc = number(srcChVal), sc.isFinite, floor(sc) == sc, (1.0...32.0).contains(sc) else {
                    throw invalid("source media")
                }
            }
            sourceDurations[id] = duration
            if let value = source["words"] {
                guard let words = value as? [[String: Any]] else { throw invalid("transcript data") }
                for word in words {
                    guard word["text"] is String, let start = number(word["start"]),
                          let end = number(word["end"]),
                          start.isFinite, end.isFinite, end >= start else { throw invalid("transcript timestamps") }
                    if let locked = word["locked"] {
                        guard let flag = locked as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { throw invalid("transcript data") }
                    }
                }
            }
        }
        var allowedTracks: Set<Int> = [0, 1]
        var trackSpecs = [Int: (role: String, sourceId: String?, syncOffset: Double?)]()
        if let rawTracks = project["tracks"] {
            guard let tracks = rawTracks as? [[String: Any]], (1...32).contains(tracks.count) else {
                throw invalid("track configuration")
            }
            var parsedTracks = Set<Int>()
            for track in tracks {
                guard let rawId = number(track["id"]), floor(rawId) == rawId, (0.0...31.0).contains(rawId),
                      let role = track["role"] as? String, ["speaker", "reference", "music"].contains(role),
                      track["name"] is String else {
                    throw invalid("track configuration")
                }
                let id = Int(rawId)
                guard !parsedTracks.contains(id) else { throw invalid("track configuration") }
                parsedTracks.insert(id)
                let sourceId = track["sourceId"] as? String
                if let sourceId { guard sourceDurations[sourceId] != nil else { throw invalid("track source") } }
                let syncOffset = track["syncOffset"].flatMap { number($0) }
                if track["syncOffset"] != nil && syncOffset?.isFinite != true { throw invalid("track sync offset") }
                if let gainVal = track["gain"] {
                    guard let g = number(gainVal), g.isFinite, (0.0...4.0).contains(g) else { throw invalid("track configuration") }
                }
                if let regionsVal = track["volumeRegions"] {
                    guard let regions = regionsVal as? [[String: Any]], regions.count <= 500 else { throw invalid("track configuration") }
                    var regIds = Set<String>()
                    for reg in regions {
                        guard let rid = reg["id"] as? String, !rid.isEmpty, !regIds.contains(rid),
                              let rs = number(reg["start"]), let re = number(reg["end"]), let rg = number(reg["gain"]),
                              rs.isFinite, re.isFinite, rg.isFinite, rs >= 0, re > rs + 0.000001, (0.0...4.0).contains(rg) else {
                            throw invalid("track configuration")
                        }
                        if let rampVal = reg["ramp"] {
                            guard let ramp = number(rampVal), ramp.isFinite, (0.005...1.0).contains(ramp) else { throw invalid("track configuration") }
                        }
                        regIds.insert(rid)
                    }
                }
                trackSpecs[id] = (role, sourceId, syncOffset)
            }
            allowedTracks = parsedTracks
        }
        if let rawGroups = project["collapsedTrackGroups"] {
            guard let groups = rawGroups as? [[String: Any]], groups.count <= 16 else {
                throw invalid("track configuration")
            }
            var seenGroupIds = Set<String>()
            var usedCollapsedTracks = Set<Int>()
            for group in groups {
                guard let gid = group["id"] as? String, !gid.isEmpty, !seenGroupIds.contains(gid),
                      group["name"] is String,
                      let rawTrackIds = group["trackIds"] as? [Any], (2...32).contains(rawTrackIds.count) else {
                    throw invalid("track configuration")
                }
                seenGroupIds.insert(gid)
                var localSet = Set<Int>()
                for rawTid in rawTrackIds {
                    guard let tidNum = number(rawTid), tidNum.isFinite, floor(tidNum) == tidNum else {
                        throw invalid("track configuration")
                    }
                    let tid = Int(tidNum)
                    guard allowedTracks.contains(tid), !localSet.contains(tid), !usedCollapsedTracks.contains(tid),
                          trackSpecs[tid]?.role != "reference" else {
                        throw invalid("track configuration")
                    }
                    localSet.insert(tid)
                    usedCollapsedTracks.insert(tid)
                }
                if let colorVal = group["color"], !(colorVal is String) {
                    throw invalid("track configuration")
                }
                if let mutedVal = group["muted"] {
                    guard let flag = mutedVal as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
                        throw invalid("track configuration")
                    }
                }
                if let gainVal = group["gain"] {
                    guard let g = number(gainVal), g.isFinite, (0.0...4.0).contains(g) else {
                        throw invalid("track configuration")
                    }
                }
                if let regionsVal = group["volumeRegions"] {
                    guard let regions = regionsVal as? [[String: Any]], regions.count <= 500 else {
                        throw invalid("track configuration")
                    }
                    var regIds = Set<String>()
                    for reg in regions {
                        guard let rid = reg["id"] as? String, !rid.isEmpty, !regIds.contains(rid),
                              let rs = number(reg["start"]), let re = number(reg["end"]), let rg = number(reg["gain"]),
                              rs.isFinite, re.isFinite, rg.isFinite, rs >= 0, re > rs + 0.000001, (0.0...4.0).contains(rg) else {
                            throw invalid("track configuration")
                        }
                        if let rampVal = reg["ramp"] {
                            guard let ramp = number(rampVal), ramp.isFinite, (0.005...1.0).contains(ramp) else {
                                throw invalid("track configuration")
                            }
                        }
                        regIds.insert(rid)
                    }
                }
            }
        }
        let isSyncLocked = (project["mode"] as? String == "multispeaker") && ((project["sync"] as? [String: Any])?["locked"] as? Bool == true)
        var parsedClips = [(clip: StudioClip, manualPosition: Bool)]()
        for data in clips {
            guard ["start", "duration", "sourceStart", "track"].allSatisfy({ number(data[$0])?.isFinite == true }) else {
                throw invalid("timeline timing")
            }
            var manualPosition = false
            if let rawManual = data["manualPosition"] {
                guard let flag = rawManual as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
                    throw invalid("timeline segments")
                }
                manualPosition = flag.boolValue
            }
            for optionalFlagKey in ["muted", "starred"] {
                if let rawFlag = data[optionalFlagKey] {
                    guard let flag = rawFlag as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
                        throw invalid("timeline segments")
                    }
                }
            }
            let clip = try StudioClip(data)
            guard let rawTrack = number(data["track"]), floor(rawTrack) == rawTrack, allowedTracks.contains(Int(rawTrack)) else {
                throw invalid("timeline segments")
            }
            if clip.isSilence {
                guard clip.sourceStart == 0 else { throw invalid("silence segments") }
            } else {
                guard let sourceDuration = sourceDurations[clip.sourceID],
                      clip.sourceStart + clip.duration <= sourceDuration + 0.05 else {
                    throw invalid("timeline segments")
                }
            }
            parsedClips.append((clip, manualPosition))
        }
        if isSyncLocked {
            guard !trackSpecs.isEmpty else { throw invalid("sync-locked track metadata") }
            var collapsed = [(start: Double, end: Double)]()
            if let rawCollapsed = (project["sync"] as? [String: Any])?["collapsedRanges"] {
                guard let arr = rawCollapsed as? [[String: Any]], arr.count <= 10_000 else {
                    throw invalid("sync-locked timeline segments")
                }
                var prev = -Double.infinity
                for item in arr {
                    guard let s = number(item["start"]), let e = number(item["end"]),
                          s.isFinite, e.isFinite, s >= 0, e > s + 0.000001, s >= prev - 0.000001 else {
                        throw invalid("sync-locked timeline segments")
                    }
                    collapsed.append((s, e))
                    prev = e
                }
            }
            func collapsedBefore(_ masterTime: Double) -> Double {
                var sum = 0.0
                for r in collapsed {
                    if masterTime <= r.start { break }
                    sum += min(masterTime, r.end) - r.start
                }
                return sum
            }
            var inserted = [(at: Double, duration: Double)]()
            if let rawInserted = (project["sync"] as? [String: Any])?["insertedGaps"] {
                guard let arr = rawInserted as? [[String: Any]], arr.count <= 10_000 else {
                    throw invalid("sync-locked timeline segments")
                }
                var prevAt = -Double.infinity
                for item in arr {
                    guard let at = number(item["at"]), let dur = number(item["duration"]),
                          at.isFinite, dur.isFinite, at >= 0, dur > 0.000001, dur <= 36_000,
                          at > prevAt + 0.000001 else {
                        throw invalid("sync-locked timeline segments")
                    }
                    inserted.append((at, dur))
                    prevAt = at
                }
            }
            func insertedBefore(_ masterTime: Double) -> Double {
                var sum = 0.0
                for g in inserted {
                    if g.at > masterTime + 0.000001 { break }
                    sum += g.duration
                }
                return sum
            }
            for (trackId, spec) in trackSpecs where spec.role == "speaker" || spec.role == "reference" {
                guard let sourceId = spec.sourceId, sourceDurations[sourceId] != nil,
                      let syncOffset = spec.syncOffset, syncOffset.isFinite else {
                    throw invalid("sync-locked track metadata")
                }
                let trackClips = parsedClips.filter { $0.clip.track == trackId }.sorted { $0.clip.start < $1.clip.start }
                var previousEnd = -Double.infinity
                for entry in trackClips {
                    let clip = entry.clip
                    guard !clip.isSilence, clip.sourceID == sourceId,
                          clip.start >= previousEnd - 0.000001 else {
                        throw invalid("sync-locked timeline segments")
                    }
                    if !entry.manualPosition {
                        let masterStart = clip.sourceStart + syncOffset
                        let masterEnd = masterStart + clip.duration
                        let overlapsCollapsed = collapsed.contains { $0.start < masterEnd - 0.001 && $0.end > masterStart + 0.001 }
                        let straddlesInserted = inserted.contains { $0.at > masterStart + 0.001 && $0.at < masterEnd - 0.001 }
                        let expectedStart = masterStart - collapsedBefore(masterStart) + insertedBefore(masterStart)
                        guard !overlapsCollapsed, !straddlesInserted,
                              abs(clip.start - expectedStart) <= 0.001 else {
                            throw invalid("sync-locked timeline segments")
                        }
                    }
                    previousEnd = clip.start + clip.duration
                }
            }
        }
    }

    static func encodePeaksU16(_ raw: Any?) -> String? {
        if let floats = raw as? [Float], floats.count > 1000 {
            var bytes = Data(count: floats.count * 2)
            bytes.withUnsafeMutableBytes { outBuf in
                let out = outBuf.bindMemory(to: UInt16.self)
                for i in 0..<floats.count {
                    let v = floats[i]
                    let clamped = v.isFinite ? min(1.0, max(0.0, abs(v))) : 0.0
                    out[i] = UInt16(clamped * 65535.0 + 0.5).littleEndian
                }
            }
            return bytes.base64EncodedString()
        }
        if let doubles = raw as? [Double], doubles.count > 1000 {
            var bytes = Data(count: doubles.count * 2)
            bytes.withUnsafeMutableBytes { outBuf in
                let out = outBuf.bindMemory(to: UInt16.self)
                for i in 0..<doubles.count {
                    let v = doubles[i]
                    let clamped = v.isFinite ? min(1.0, max(0.0, abs(v))) : 0.0
                    out[i] = UInt16(clamped * 65535.0 + 0.5).littleEndian
                }
            }
            return bytes.base64EncodedString()
        }
        if let nums = raw as? [NSNumber], nums.count > 1000 {
            var bytes = Data(count: nums.count * 2)
            bytes.withUnsafeMutableBytes { outBuf in
                let out = outBuf.bindMemory(to: UInt16.self)
                for i in 0..<nums.count {
                    let v = nums[i].doubleValue
                    let clamped = v.isFinite ? min(1.0, max(0.0, abs(v))) : 0.0
                    out[i] = UInt16(clamped * 65535.0 + 0.5).littleEndian
                }
            }
            return bytes.base64EncodedString()
        }
        return nil
    }

    static func packLoadedProjectForBridge(_ loaded: [String: Any]) -> [String: Any] {
        var out = loaded
        out.removeValue(forKey: "history")
        out.removeValue(forKey: "canonicalSourcesById")
        if var project = out["project"] as? [String: Any],
           var sources = project["sources"] as? [[String: Any]] {
            for i in sources.indices {
                var src = sources[i]
                if let b64 = encodePeaksU16(src["peaks"]) {
                    src.removeValue(forKey: "peaks")
                    src["peaksU16"] = b64
                }
                if let b64 = encodePeaksU16(src["processedPeaks"]) {
                    src.removeValue(forKey: "processedPeaks")
                    src["processedPeaksU16"] = b64
                }
                if src["speechProbsU8"] == nil {
                    if let vadData = src["speechProbs"] as? Data, !vadData.isEmpty {
                        src.removeValue(forKey: "speechProbs")
                        src["speechProbsU8"] = vadData.base64EncodedString()
                    } else if let vadNums = src["speechProbs"] as? [NSNumber], !vadNums.isEmpty {
                        var bytes = Data(count: vadNums.count)
                        bytes.withUnsafeMutableBytes { outBuf in
                            guard let dst = outBuf.bindMemory(to: UInt8.self).baseAddress else { return }
                            for k in 0..<vadNums.count {
                                let v = vadNums[k].doubleValue
                                let c = v.isFinite ? max(0.0, min(1.0, v)) : 0.0
                                dst[k] = UInt8(c * 255.0 + 0.5)
                            }
                        }
                        src.removeValue(forKey: "speechProbs")
                        src["speechProbsU8"] = bytes.base64EncodedString()
                    }
                }
                sources[i] = src
            }
            project["sources"] = sources
            out["project"] = project
        }
        return out
    }
}
