import Foundation

/// Manages resumable, human-readable, easily editable project directories under
/// ~/two-of-coins-studio/projects/<project_slug>/ without copying raw audio files.
enum ProjectStore {
    static let schemaVersion = "3.1.0"
    static let studioVersion = "3.4.2"

    static var baseDirectory: URL {
        if let override = ProcessInfo.processInfo.environment["TWOOFCOINS_PROJECTS_DIR"], !override.isEmpty {
            return URL(fileURLWithPath: override, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL
        }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("two-of-coins-studio", isDirectory: true)
            .appendingPathComponent("projects", isDirectory: true)
            .resolvingSymlinksInPath()
            .standardizedFileURL
    }

    private static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    static func nowISO() -> String {
        isoFormatter.string(from: Date())
    }

    static func slugify(_ name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == "Untitled episode" || trimmed == "未命名节目" || trimmed == "Untitled podcast" {
            return "new_project"
        }
        var out = ""
        var prevUnderscore = false
        for scalar in trimmed.unicodeScalars {
            if CharacterSet.alphanumerics.contains(scalar) || (scalar.value >= 0x4E00 && scalar.value <= 0x9FFF) {
                out.unicodeScalars.append(scalar)
                prevUnderscore = false
            } else if !prevUnderscore {
                out.append("_")
                prevUnderscore = true
            }
        }
        let cleaned = out.trimmingCharacters(in: CharacterSet(charactersIn: "_")).lowercased()
        let limited = String(cleaned.prefix(48))
        return limited.isEmpty ? "new_project" : limited
    }

    static func createProjectDirectory(preferredName: String = "new_project") throws -> URL {
        let fm = FileManager.default
        try fm.createDirectory(at: baseDirectory, withIntermediateDirectories: true)
        let baseSlug = slugify(preferredName)
        var candidate = baseDirectory.appendingPathComponent(baseSlug, isDirectory: true)
        var suffix = 2
        while fm.fileExists(atPath: candidate.path) {
            candidate = baseDirectory.appendingPathComponent("\(baseSlug)_\(suffix)", isDirectory: true)
            suffix += 1
        }
        try ensureSubdirectories(in: candidate)
        return candidate
    }

    static func ensureSubdirectories(in directory: URL) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: directory, withIntermediateDirectories: true)
        try fm.createDirectory(at: directory.appendingPathComponent("transcripts", isDirectory: true), withIntermediateDirectories: true)
        try fm.createDirectory(at: directory.appendingPathComponent("cache/peaks", isDirectory: true), withIntermediateDirectories: true)
        try fm.createDirectory(at: directory.appendingPathComponent("cache/processed", isDirectory: true), withIntermediateDirectories: true)
    }

    private static func writeJSON(_ object: Any, to url: URL) throws {
        let data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
        try data.write(to: url, options: .atomic)
    }

    private static func readJSON(at url: URL) -> [String: Any]? {
        guard let data = try? Data(contentsOf: url),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        return obj
    }

    static func save(
        project: [String: Any],
        to directory: URL,
        historyEntry: [String: Any]? = nil,
        syncDetails: [String: Any]? = nil,
        uiState: [String: Any]? = nil,
        forceWriteTranscripts: Bool = false
    ) throws -> [String: Any] {
        guard JSONSerialization.isValidJSONObject(project) else {
            throw StudioError.message("The project could not be saved because its contents are invalid.")
        }
        try ensureSubdirectories(in: directory)
        let fm = FileManager.default
        let now = nowISO()
        let manifestURL = directory.appendingPathComponent("project.podcaststudio")
        let existingManifest = readJSON(at: manifestURL)
        let createdAt = (existingManifest?["createdAt"] as? String) ?? (project["createdAt"] as? String) ?? now

        let rawSources = project["sources"] as? [[String: Any]] ?? []
        var pointerSources = [[String: Any]]()
        var processedCacheRelById = [String: String]()
        func relativizeProcessedPath(_ rawPath: String) -> String {
            let processedPrefix = directory.appendingPathComponent("cache/processed", isDirectory: true).resolvingSymlinksInPath().standardizedFileURL.path + "/"
            let stdProcessed = URL(fileURLWithPath: rawPath).resolvingSymlinksInPath().standardizedFileURL.path
            if stdProcessed.hasPrefix(processedPrefix) {
                return "cache/processed/" + URL(fileURLWithPath: rawPath).lastPathComponent
            }
            return rawPath
        }

        let actionName = historyEntry?["action"] as? String
        for source in rawSources {
            guard let sourceId = source["id"] as? String, !sourceId.isEmpty,
                  let sourcePath = source["path"] as? String else { continue }
            var ptr: [String: Any] = [
                "id": sourceId,
                "name": (source["name"] as? String) ?? URL(fileURLWithPath: sourcePath).lastPathComponent,
                "path": sourcePath,
                "duration": source["duration"] ?? 0
            ]
            if let sr = source["sampleRate"] { ptr["sampleRate"] = sr }
            if let ch = source["channels"] { ptr["channels"] = ch }
            if let model = source["transcriptionModel"] { ptr["transcriptionModel"] = model }
            if let attrs = try? fm.attributesOfItem(atPath: sourcePath) {
                if let size = attrs[.size] as? NSNumber { ptr["fileSize"] = size }
                if let mdate = attrs[.modificationDate] as? Date { ptr["modifiedAt"] = isoFormatter.string(from: mdate) }
            }
            if let processedPath = source["processedPath"] as? String, !processedPath.isEmpty {
                processedCacheRelById[sourceId] = relativizeProcessedPath(processedPath)
            }
            pointerSources.append(ptr)

            // Cache waveform peaks externally so project.podcaststudio stays readable
            if let peaks = source["peaks"] as? [Any], !peaks.isEmpty {
                let peaksURL = directory.appendingPathComponent("cache/peaks/\(sourceId).json")
                if !fm.fileExists(atPath: peaksURL.path) {
                    let peakDoc: [String: Any] = ["sourceId": sourceId, "duration": source["duration"] ?? 0, "peaks": peaks]
                    try writeJSON(peakDoc, to: peaksURL)
                }
            }
            if let pPeaks = source["processedPeaks"] as? [Any], !pPeaks.isEmpty {
                let pPeaksURL = directory.appendingPathComponent("cache/peaks/\(sourceId).processed.json")
                if !fm.fileExists(atPath: pPeaksURL.path) || actionName == "preprocess" || actionName == "magic_edit" || forceWriteTranscripts {
                    let pDoc: [String: Any] = ["sourceId": sourceId, "duration": source["duration"] ?? 0, "peaks": pPeaks]
                    try writeJSON(pDoc, to: pPeaksURL)
                }
            }

            // Persist transcripts per speaker/source in transcripts/<sourceId>.json
            if let words = source["words"] as? [[String: Any]], !words.isEmpty {
                let tURL = directory.appendingPathComponent("transcripts/\(sourceId).json")
                let existingTranscript = readJSON(at: tURL)
                let existingWords = existingTranscript?["words"] as? [[String: Any]]
                let existingCount = existingWords?.count ?? -1
                let existingModel = existingTranscript?["model"] as? String
                let newModel = source["transcriptionModel"] as? String
                let existingLocked = existingWords?.enumerated().compactMap { ($0.element["locked"] as? Bool) == true ? $0.offset : nil } ?? []
                let newLocked = words.enumerated().compactMap { ($0.element["locked"] as? Bool) == true ? $0.offset : nil }
                let lockChanged = existingLocked != newLocked
                if forceWriteTranscripts || lockChanged || existingCount != words.count || existingModel != newModel || ["transcribe", "magic_edit", "lock_words", "unlock_words"].contains(actionName ?? "") {
                    var tDoc: [String: Any] = [
                        "schemaVersion": schemaVersion,
                        "sourceId": sourceId,
                        "sourceName": ptr["name"] ?? "",
                        "sourcePath": sourcePath,
                        "updatedAt": now,
                        "words": words
                    ]
                    if let newModel { tDoc["model"] = newModel }
                    try writeJSON(tDoc, to: tURL)
                }
            }
        }

        // Write sync.json when sync metadata is present
        if let syncObj = project["sync"] as? [String: Any] {
            let syncURL = directory.appendingPathComponent("sync.json")
            var syncDoc = readJSON(at: syncURL) ?? [:]
            syncDoc["schemaVersion"] = schemaVersion
            syncDoc["updatedAt"] = now
            syncDoc["locked"] = syncObj["locked"] ?? false
            if let method = syncObj["method"] { syncDoc["method"] = method }
            if let refId = syncObj["referenceSourceId"] { syncDoc["referenceSourceId"] = refId }
            if let collapsed = syncObj["collapsedRanges"] { syncDoc["collapsedRanges"] = collapsed }
            if let inserted = syncObj["insertedGaps"] { syncDoc["insertedGaps"] = inserted }
            if let details = syncDetails {
                syncDoc["fittedAt"] = now
                for (k, v) in details { syncDoc[k] = v }
            }
            if let tracks = project["tracks"] as? [[String: Any]] {
                syncDoc["tracks"] = tracks.filter {
                    let r = $0["role"] as? String
                    return r == "speaker" || r == "reference"
                }.map { t -> [String: Any] in
                    var item: [String: Any] = [
                        "trackId": t["id"] ?? 0,
                        "name": t["name"] ?? "",
                        "role": t["role"] ?? "speaker",
                        "sourceId": t["sourceId"] ?? NSNull(),
                        "syncOffset": t["syncOffset"] ?? 0
                    ]
                    if let m = t["syncMethod"] { item["syncMethod"] = m }
                    if let c = t["syncConfidence"] { item["syncConfidence"] = c }
                    if let ct = t["clapTime"] { item["clapTime"] = ct }
                    if let dp = t["driftPpm"] { item["driftPpm"] = dp }
                    return item
                }
            }
            try writeJSON(syncDoc, to: syncURL)
        }

        // Write audio-processing.json when preprocessing or track mixing overrides exist
        let tracks = project["tracks"] as? [[String: Any]] ?? []
        let hasTrackMixing = tracks.contains { t in
            let g = (t["gain"] as? NSNumber)?.doubleValue ?? 1.0
            let regions = t["volumeRegions"] as? [[String: Any]] ?? []
            return abs(g - 1.0) > 1e-6 || !regions.isEmpty || (t["muted"] as? Bool == true) || (t["solo"] as? Bool == true)
        }
        if project["audioProcessing"] != nil || hasTrackMixing {
            var apDoc: [String: Any] = [
                "schemaVersion": schemaVersion,
                "updatedAt": now
            ]
            if var ap = project["audioProcessing"] as? [String: Any] {
                if var perSource = ap["perSource"] as? [String: [String: Any]] {
                    for (sid, var info) in perSource {
                        if let rel = processedCacheRelById[sid] {
                            info["processedPath"] = rel
                        } else if let raw = info["processedPath"] as? String, !raw.isEmpty {
                            info["processedPath"] = relativizeProcessedPath(raw)
                        }
                        perSource[sid] = info
                    }
                    ap["perSource"] = perSource
                }
                apDoc["preprocessing"] = ap
            }
            apDoc["trackMixing"] = tracks.map { t -> [String: Any] in
                [
                    "id": t["id"] ?? 0,
                    "name": t["name"] ?? "",
                    "role": t["role"] ?? "speaker",
                    "gain": t["gain"] ?? 1.0,
                    "muted": t["muted"] ?? false,
                    "solo": t["solo"] ?? false,
                    "includeInExport": t["includeInExport"] ?? true,
                    "volumeRegions": t["volumeRegions"] ?? []
                ]
            }
            try writeJSON(apDoc, to: directory.appendingPathComponent("audio-processing.json"))
        }

        // Build clean manifest project.podcaststudio
        var manifest: [String: Any] = [
            "version": 3,
            "schemaVersion": schemaVersion,
            "studioVersion": studioVersion,
            "createdAt": createdAt,
            "updatedAt": now,
            "name": project["name"] ?? "Untitled episode",
            "mode": project["mode"] ?? "single",
            "sources": pointerSources,
            "clips": project["clips"] ?? []
        ]
        if let tracks = project["tracks"] { manifest["tracks"] = tracks }
        if let sync = project["sync"] { manifest["sync"] = sync }
        if let review = project["review"] { manifest["review"] = review }
        if let ui = uiState ?? (project["uiState"] as? [String: Any]) { manifest["uiState"] = ui }
        if var ap = project["audioProcessing"] as? [String: Any] {
            if var perSource = ap["perSource"] as? [String: [String: Any]] {
                for (sid, var info) in perSource {
                    if let rel = processedCacheRelById[sid] {
                        info["processedPath"] = rel
                    } else if let raw = info["processedPath"] as? String, !raw.isEmpty {
                        info["processedPath"] = relativizeProcessedPath(raw)
                    }
                    perSource[sid] = info
                }
                ap["perSource"] = perSource
            }
            manifest["audioProcessing"] = ap
        }
        try writeJSON(manifest, to: manifestURL)

        // Append step-by-step edit history to history.jsonl
        var historyCount = existingHistoryCount(in: directory)
        if let entry = historyEntry {
            historyCount += 1
            var compactState: [String: Any] = [
                "name": manifest["name"] ?? "Untitled episode",
                "mode": manifest["mode"] ?? "single",
                "clips": manifest["clips"] ?? []
            ]
            if let tracks = manifest["tracks"] { compactState["tracks"] = tracks }
            if let sync = manifest["sync"] { compactState["sync"] = sync }
            if let review = manifest["review"] { compactState["review"] = review }
            if let ap = manifest["audioProcessing"] { compactState["audioProcessing"] = ap }

            var record: [String: Any] = [
                "seq": historyCount,
                "timestamp": (entry["timestamp"] as? String) ?? now,
                "action": (entry["action"] as? String) ?? "edit",
                "summary": (entry["summary"] as? String) ?? "Edit",
                "state": compactState
            ]
            if let details = entry["details"] { record["details"] = details }
            try appendHistoryLine(record, to: directory.appendingPathComponent("history.jsonl"))
        }

        return [
            "path": manifestURL.path,
            "directory": directory.path,
            "savedAt": now,
            "historyCount": historyCount
        ]
    }

    private static func existingHistoryCount(in directory: URL) -> Int {
        let url = directory.appendingPathComponent("history.jsonl")
        guard let data = try? Data(contentsOf: url), let str = String(data: data, encoding: .utf8) else { return 0 }
        return str.split(separator: "\n", omittingEmptySubsequences: true).count
    }

    private static func appendHistoryLine(_ record: [String: Any], to url: URL) throws {
        let data = try JSONSerialization.data(withJSONObject: record, options: [.sortedKeys])
        var line = data
        line.append(0x0A)
        let fm = FileManager.default
        if !fm.fileExists(atPath: url.path) {
            try line.write(to: url, options: .atomic)
        } else {
            let handle = try FileHandle(forWritingTo: url)
            defer { try? handle.close() }
            try handle.seekToEnd()
            try handle.write(contentsOf: line)
        }
    }

    static func load(url: URL) throws -> [String: Any] {
        let fm = FileManager.default
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: url.path, isDirectory: &isDir) else {
            throw StudioError.message("Project not found: \(url.lastPathComponent)")
        }
        let dir: URL?
        let manifestURL: URL
        if isDir.boolValue {
            dir = url
            manifestURL = url.appendingPathComponent("project.podcaststudio")
        } else if url.lastPathComponent == "project.podcaststudio" {
            dir = url.deletingLastPathComponent()
            manifestURL = url
        } else {
            dir = nil
            manifestURL = url
        }

        guard let data = try? Data(contentsOf: manifestURL),
              var project = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              project["clips"] is [[String: Any]],
              var sources = project["sources"] as? [[String: Any]] else {
            throw StudioError.message("This file is not a valid Two Of Coins Studio project.")
        }

        var missingFiles = [String]()
        var missingProcessedCache = false
        var history = [[String: Any]]()
        var historyCount = 0

        if let dir {
            // Merge audio-processing.json if present
            let apFile = readJSON(at: dir.appendingPathComponent("audio-processing.json"))
            var apObj = (project["audioProcessing"] as? [String: Any]) ?? (apFile?["preprocessing"] as? [String: Any])
            var processedBySource = [String: String]()
            if var perSource = apObj?["perSource"] as? [String: [String: Any]] {
                for (sid, var info) in perSource {
                    if let rel = info["processedPath"] as? String, !rel.isEmpty {
                        let resolved = rel.hasPrefix("/") ? URL(fileURLWithPath: rel) : dir.appendingPathComponent(rel)
                        if fm.fileExists(atPath: resolved.path) {
                            info["processedPath"] = resolved.path
                            processedBySource[sid] = resolved.path
                        } else {
                            missingProcessedCache = true
                        }
                    }
                    perSource[sid] = info
                }
                apObj?["perSource"] = perSource
            }
            if let apObj { project["audioProcessing"] = apObj }

            // Hydrate sources from transcripts/, cache/peaks/, and audio-processing paths
            for i in sources.indices {
                var src = sources[i]
                guard let sid = src["id"] as? String else { continue }
                let path = src["path"] as? String
                let exists = path.map { fm.fileExists(atPath: $0) } ?? false
                if !exists {
                    missingFiles.append(path ?? "Unknown source")
                }

                // Transcript
                let tURL = dir.appendingPathComponent("transcripts/\(sid).json")
                if let tDoc = readJSON(at: tURL), let words = tDoc["words"] as? [[String: Any]] {
                    src["words"] = words
                    if let model = tDoc["model"] as? String { src["transcriptionModel"] = model }
                }

                // Peaks cache or regeneration from original file
                let pURL = dir.appendingPathComponent("cache/peaks/\(sid).json")
                if let pDoc = readJSON(at: pURL), let peaks = pDoc["peaks"] as? [Any], !peaks.isEmpty {
                    src["peaks"] = peaks
                } else if exists, let path, let inspected = try? AudioEngine.inspect(url: URL(fileURLWithPath: path)),
                          let regenerated = inspected["peaks"] as? [Any] {
                    src["peaks"] = regenerated
                    try? writeJSON(["sourceId": sid, "duration": src["duration"] ?? 0, "peaks": regenerated], to: pURL)
                }

                // Processed peaks & path
                if let pPath = processedBySource[sid] {
                    src["processedPath"] = pPath
                    let ppURL = dir.appendingPathComponent("cache/peaks/\(sid).processed.json")
                    if let ppDoc = readJSON(at: ppURL), let pPeaks = ppDoc["peaks"] as? [Any] {
                        src["processedPeaks"] = pPeaks
                    } else if let inspected = try? AudioEngine.inspect(url: URL(fileURLWithPath: pPath)),
                              let pPeaks = inspected["peaks"] as? [Any] {
                        src["processedPeaks"] = pPeaks
                        try? writeJSON(["sourceId": sid, "duration": src["duration"] ?? 0, "peaks": pPeaks], to: ppURL)
                    }
                }
                sources[i] = src
            }
            project["sources"] = sources

            // Load recent history lines (without heavy state payloads for UI display, or keeping compact metadata)
            let historyURL = dir.appendingPathComponent("history.jsonl")
            if let hData = try? Data(contentsOf: historyURL), let hStr = String(data: hData, encoding: .utf8) {
                let lines = hStr.split(separator: "\n", omittingEmptySubsequences: true)
                historyCount = lines.count
                for line in lines.suffix(60) {
                    if let lData = line.data(using: .utf8),
                       let obj = try? JSONSerialization.jsonObject(with: lData) as? [String: Any] {
                        history.append([
                            "seq": obj["seq"] ?? 0,
                            "timestamp": obj["timestamp"] ?? "",
                            "action": obj["action"] ?? "edit",
                            "summary": obj["summary"] ?? ""
                        ])
                    }
                }
            }
        } else {
            missingFiles = sources.compactMap { source -> String? in
                guard let path = source["path"] as? String else { return "Unknown source" }
                return fm.fileExists(atPath: path) ? nil : path
            }
        }

        var result: [String: Any] = [
            "project": project,
            "path": manifestURL.path,
            "missingFiles": missingFiles,
            "missingProcessedCache": missingProcessedCache
        ]
        if let dir {
            result["directory"] = dir.path
            result["history"] = history
            result["historyCount"] = historyCount
        }
        return result
    }

    static func listRecentProjects(limit: Int = 12) -> [[String: Any]] {
        let fm = FileManager.default
        let base = baseDirectory
        guard let contents = try? fm.contentsOfDirectory(at: base, includingPropertiesForKeys: [.isDirectoryKey, .contentModificationDateKey], options: [.skipsHiddenFiles]) else {
            return []
        }
        var items = [[String: Any]]()
        for url in contents {
            let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .contentModificationDateKey])
            guard values?.isDirectory == true else { continue }
            let manifestURL = url.appendingPathComponent("project.podcaststudio")
            guard fm.fileExists(atPath: manifestURL.path), let manifest = readJSON(at: manifestURL) else { continue }
            let updatedAt = (manifest["updatedAt"] as? String) ?? (values?.contentModificationDate.map { isoFormatter.string(from: $0) } ?? "")
            let tracks = manifest["tracks"] as? [[String: Any]] ?? []
            let sources = manifest["sources"] as? [[String: Any]] ?? []
            let resolvedDir = url.resolvingSymlinksInPath().standardizedFileURL
            let resolvedManifest = manifestURL.resolvingSymlinksInPath().standardizedFileURL
            items.append([
                "name": (manifest["name"] as? String) ?? resolvedDir.lastPathComponent,
                "directory": resolvedDir.path,
                "path": resolvedManifest.path,
                "updatedAt": updatedAt,
                "mode": (manifest["mode"] as? String) ?? "single",
                "trackCount": tracks.count,
                "sourceCount": sources.count
            ])
        }
        items.sort { ($0["updatedAt"] as? String ?? "") > ($1["updatedAt"] as? String ?? "") }
        return Array(items.prefix(limit))
    }
}
