import Foundation

/// Manages resumable, human-readable, easily editable project directories under
/// ~/two-of-coins-studio/projects/<project_slug>/ without copying raw audio files.
enum ProjectStore {
    static let schemaVersion = "3.1.0"
    static let studioVersion = "4.1.1"

    struct SaveOptions {
        var canonicalSourcesById: [String: [String: Any]] = [:]
        var externalProcessedCacheDir: URL? = nil
        var cloudSync: [String: Any]? = nil
        var coordinated: Bool = false
        var deviceName: String? = nil
        var preferCompactPeaks: Bool = false
    }

    struct LoadOptions {
        var localSourcePathsById: [String: String] = [:]
        var extraSearchDirs: [URL] = []
        var externalProcessedCacheDir: URL? = nil
        var coordinated: Bool = false
        var preserveCanonicalPaths: Bool = false
    }

    static var baseDirectory: URL {
        if let override = ProcessInfo.processInfo.environment["TWOOFCOINS_PROJECTS_DIR"], !override.isEmpty {
            return URL(fileURLWithPath: override, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL
        }
        #if os(iOS)
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return docs
            .appendingPathComponent("Projects", isDirectory: true)
            .resolvingSymlinksInPath()
            .standardizedFileURL
        #else
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("two-of-coins-studio", isDirectory: true)
            .appendingPathComponent("projects", isDirectory: true)
            .resolvingSymlinksInPath()
            .standardizedFileURL
        #endif
    }

    private static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private struct FileStamp: Equatable {
        let size: Int64
        let mtime: TimeInterval
    }
    private struct TranscriptMeta {
        let stamp: FileStamp
        let count: Int
        let model: String?
        let engine: String?
        let quality: String?
        let locked: [Int]
    }
    private static let cacheLock = NSLock()
    private static var historyCountCache = [String: (stamp: FileStamp, count: Int)]()
    private static var createdAtCache = [String: String]()
    private static var transcriptMetaCache = [String: TranscriptMeta]()

    private static func fileStamp(at url: URL) -> FileStamp? {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = (attrs[.size] as? NSNumber)?.int64Value else { return nil }
        let mtime = (attrs[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        return FileStamp(size: size, mtime: mtime)
    }

    private static func cacheKey(for url: URL) -> String {
        url.resolvingSymlinksInPath().standardizedFileURL.path
    }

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

    static func resolveSaveTargetDirectory(for panelURL: URL) throws -> URL {
        let fm = FileManager.default
        let isManifestExt = panelURL.pathExtension.lowercased() == "podcaststudio"
        let targetDir: URL
        if isManifestExt {
            let parent = panelURL.deletingLastPathComponent()
            if panelURL.lastPathComponent == "project.podcaststudio"
                || (fm.fileExists(atPath: panelURL.path) && isProjectDirectory(parent)) {
                return parent
            }
            targetDir = panelURL.deletingPathExtension()
        } else {
            targetDir = panelURL
        }
        var isDir: ObjCBool = false
        if fm.fileExists(atPath: targetDir.path, isDirectory: &isDir) {
            if !isDir.boolValue {
                throw StudioError.message("Cannot save project here because a file with that name already exists. Choose a different folder name.")
            }
            if !isProjectDirectory(targetDir) {
                let contents = (try? fm.contentsOfDirectory(at: targetDir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])) ?? []
                if !contents.isEmpty {
                    throw StudioError.message("A folder named \"\(targetDir.lastPathComponent)\" already exists at that location. Choose a different project name.")
                }
            }
        }
        return targetDir
    }

    static func copyProjectArtifacts(from oldDir: URL, to targetDir: URL) throws {
        guard oldDir.resolvingSymlinksInPath().standardizedFileURL != targetDir.resolvingSymlinksInPath().standardizedFileURL else {
            return
        }
        let fm = FileManager.default
        try ensureSubdirectories(in: targetDir)
        for sub in ["cache/processed", "cache/peaks", "transcripts"] {
            let srcSub = oldDir.appendingPathComponent(sub, isDirectory: true)
            let dstSub = targetDir.appendingPathComponent(sub, isDirectory: true)
            if let files = try? fm.contentsOfDirectory(at: srcSub, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) {
                for srcFile in files {
                    let dstFile = dstSub.appendingPathComponent(srcFile.lastPathComponent)
                    if !fm.fileExists(atPath: dstFile.path) {
                        try fm.copyItem(at: srcFile, to: dstFile)
                    }
                }
            }
        }
        let oldHistory = oldDir.appendingPathComponent("history.jsonl")
        let newHistory = targetDir.appendingPathComponent("history.jsonl")
        if fm.fileExists(atPath: oldHistory.path) && !fm.fileExists(atPath: newHistory.path) {
            try fm.copyItem(at: oldHistory, to: newHistory)
        }
    }

    static func ensureSubdirectories(in directory: URL, coordinated: Bool = false) throws {
        func createAll(in base: URL) throws {
            let fm = FileManager.default
            try fm.createDirectory(at: base, withIntermediateDirectories: true)
            try fm.createDirectory(at: base.appendingPathComponent("transcripts", isDirectory: true), withIntermediateDirectories: true)
            try fm.createDirectory(at: base.appendingPathComponent("cache/peaks", isDirectory: true), withIntermediateDirectories: true)
            try fm.createDirectory(at: base.appendingPathComponent("cache/processed", isDirectory: true), withIntermediateDirectories: true)
        }
        if !coordinated {
            try createAll(in: directory)
            return
        }
        var coordinatorError: NSError?
        var createError: Error?
        let coordinator = NSFileCoordinator(filePresenter: nil)
        coordinator.coordinate(writingItemAt: directory, options: .forMerging, error: &coordinatorError) { targetDir in
            do {
                try createAll(in: targetDir)
            } catch {
                createError = error
            }
        }
        if let createError { throw createError }
        if let coordinatorError { throw coordinatorError }
    }

    private static let recentDirsDefaultsKey = "studio.recentProjectDirectories"

    private static var isUsingCustomBaseDirectory: Bool {
        if let override = ProcessInfo.processInfo.environment["TWOOFCOINS_PROJECTS_DIR"], !override.isEmpty {
            return true
        }
        return false
    }

    static func cloudPlaceholderURL(for url: URL) -> URL {
        url.deletingLastPathComponent().appendingPathComponent(".\(url.lastPathComponent).icloud")
    }

    private static func writeData(_ data: Data, to url: URL, coordinated: Bool) throws {
        if !coordinated {
            try data.write(to: url, options: .atomic)
            return
        }
        var coordinatorError: NSError?
        var writeError: Error?
        let coordinator = NSFileCoordinator(filePresenter: nil)
        coordinator.coordinate(writingItemAt: url, options: .forReplacing, error: &coordinatorError) { targetURL in
            do {
                try data.write(to: targetURL, options: .atomic)
            } catch {
                writeError = error
            }
        }
        if let writeError { throw writeError }
        if let coordinatorError { throw coordinatorError }
    }

    private static func readData(at url: URL, coordinated: Bool) throws -> Data {
        if !coordinated {
            return try Data(contentsOf: url)
        }
        var coordinatorError: NSError?
        var readError: Error?
        var result: Data?
        let coordinator = NSFileCoordinator(filePresenter: nil)
        coordinator.coordinate(readingItemAt: url, options: [], error: &coordinatorError) { targetURL in
            do {
                result = try Data(contentsOf: targetURL)
            } catch {
                readError = error
            }
        }
        if let readError { throw readError }
        if let coordinatorError { throw coordinatorError }
        guard let result else { throw StudioError.message("Could not read \(url.lastPathComponent).") }
        return result
    }

    private static func writeJSON(_ object: Any, to url: URL, coordinated: Bool = false) throws {
        let data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
        try writeData(data, to: url, coordinated: coordinated)
    }

    private static func readJSON(at url: URL, coordinated: Bool = false) -> [String: Any]? {
        readJSONDetailed(at: url, coordinated: coordinated).object
    }

    private static func readJSONDetailed(at url: URL, coordinated: Bool = false) -> (object: [String: Any]?, error: Error?) {
        do {
            let data = try readData(at: url, coordinated: coordinated)
            guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                return (nil, StudioError.message("Invalid JSON structure in \(url.lastPathComponent)."))
            }
            return (obj, nil)
        } catch {
            return (nil, error)
        }
    }

    static func writeCompactPeaks(_ rawPeaks: Any, to url: URL, coordinated: Bool = false) throws {
        var bytes: Data
        if let floats = rawPeaks as? [Float] {
            bytes = Data(count: floats.count * 2)
            bytes.withUnsafeMutableBytes { outBuf in
                let out = outBuf.bindMemory(to: UInt16.self)
                for i in 0..<floats.count {
                    let v = floats[i]
                    let clamped = v.isFinite ? min(1.0, max(0.0, abs(v))) : 0.0
                    out[i] = UInt16(clamped * 65535.0 + 0.5).littleEndian
                }
            }
        } else if let doubles = rawPeaks as? [Double] {
            bytes = Data(count: doubles.count * 2)
            bytes.withUnsafeMutableBytes { outBuf in
                let out = outBuf.bindMemory(to: UInt16.self)
                for i in 0..<doubles.count {
                    let v = doubles[i]
                    let clamped = v.isFinite ? min(1.0, max(0.0, abs(v))) : 0.0
                    out[i] = UInt16(clamped * 65535.0 + 0.5).littleEndian
                }
            }
        } else if let nums = rawPeaks as? [NSNumber] {
            bytes = Data(count: nums.count * 2)
            bytes.withUnsafeMutableBytes { outBuf in
                let out = outBuf.bindMemory(to: UInt16.self)
                for i in 0..<nums.count {
                    let v = nums[i].doubleValue
                    let clamped = v.isFinite ? min(1.0, max(0.0, abs(v))) : 0.0
                    out[i] = UInt16(clamped * 65535.0 + 0.5).littleEndian
                }
            }
        } else {
            return
        }
        guard !bytes.isEmpty else { return }
        try writeData(bytes, to: url, coordinated: coordinated)
    }

    static func readCompactPeaks(at url: URL, coordinated: Bool = false) -> [Float]? {
        guard let data = try? readData(at: url, coordinated: coordinated), data.count >= 2, data.count % 2 == 0 else { return nil }
        let count = data.count / 2
        var out = [Float](repeating: 0, count: count)
        data.withUnsafeBytes { rawBuf in
            let src = rawBuf.bindMemory(to: UInt16.self)
            for i in 0..<count {
                out[i] = Float(UInt16(littleEndian: src[i])) / 65535.0
            }
        }
        return out
    }

    static func findManifest(in directory: URL) -> URL? {
        let fm = FileManager.default
        let canonical = directory.appendingPathComponent("project.podcaststudio")
        var isDir: ObjCBool = false
        if fm.fileExists(atPath: canonical.path, isDirectory: &isDir), !isDir.boolValue {
            return canonical
        }
        guard let items = try? fm.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.isRegularFileKey, .isDirectoryKey, .contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else {
            return nil
        }
        let candidates = items.filter { url in
            guard url.pathExtension.lowercased() == "podcaststudio" else { return false }
            let vals = try? url.resourceValues(forKeys: [.isDirectoryKey])
            return vals?.isDirectory != true
        }.sorted { a, b in
            let da = (try? a.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let db = (try? b.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            if da != db { return da > db }
            return a.lastPathComponent < b.lastPathComponent
        }
        for url in candidates {
            if let obj = readJSON(at: url), obj["clips"] is [[String: Any]], obj["sources"] is [[String: Any]] {
                return url
            }
        }
        return candidates.first
    }

    static func isProjectDirectory(_ directory: URL) -> Bool {
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: directory.path, isDirectory: &isDir), isDir.boolValue else {
            return false
        }
        return findManifest(in: directory) != nil
    }

    private static func hasProjectDirectoryMarkers(in directory: URL) -> Bool {
        let fm = FileManager.default
        let dirMarkers = ["transcripts", "cache"]
        for name in dirMarkers {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: directory.appendingPathComponent(name).path, isDirectory: &isDir), isDir.boolValue {
                return true
            }
        }
        let fileMarkers = ["sync.json", "audio-processing.json", "history.jsonl"]
        for name in fileMarkers {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: directory.appendingPathComponent(name).path, isDirectory: &isDir), !isDir.boolValue {
                return true
            }
        }
        return false
    }

    static func relativePath(from baseDirectory: URL, to targetURL: URL) -> String? {
        let baseComps = baseDirectory.resolvingSymlinksInPath().standardizedFileURL.pathComponents
        let targetComps = targetURL.resolvingSymlinksInPath().standardizedFileURL.pathComponents
        guard !baseComps.isEmpty, !targetComps.isEmpty, baseComps.first == targetComps.first else { return nil }
        var common = 0
        while common < baseComps.count && common < targetComps.count && baseComps[common] == targetComps[common] {
            common += 1
        }
        let minCommon = (baseComps.count >= 2 && baseComps[1] == "Users") ? 3 : 2
        guard common >= minCommon else { return nil }
        let upCount = baseComps.count - common
        guard upCount <= 4 else { return nil }
        let parts = Array(repeating: "..", count: upCount) + targetComps[common...]
        let joined = parts.joined(separator: "/")
        return joined.isEmpty ? nil : joined
    }

    private static func findFile(in directory: URL, named fileName: String, expectedSize: Int64?) -> (path: String, sizeMatched: Bool)? {
        let fm = FileManager.default
        let direct = directory.appendingPathComponent(fileName)
        var isDir: ObjCBool = false
        if fm.fileExists(atPath: direct.path, isDirectory: &isDir), !isDir.boolValue {
            let size = (try? fm.attributesOfItem(atPath: direct.path)[.size] as? NSNumber)?.int64Value
            let matched = expectedSize != nil && size == expectedSize
            return (direct.path, matched)
        }
        // Fallback for NFC vs NFD Unicode filename normalization differences (common across macOS/Google Drive)
        let targetNFC = fileName.precomposedStringWithCanonicalMapping
        guard let entries = try? fm.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.isDirectoryKey, .fileSizeKey],
            options: [.skipsHiddenFiles]
        ) else {
            return nil
        }
        for entry in entries {
            let vals = try? entry.resourceValues(forKeys: [.isDirectoryKey, .fileSizeKey])
            guard vals?.isDirectory != true else { continue }
            if entry.lastPathComponent.precomposedStringWithCanonicalMapping == targetNFC {
                let size = vals?.fileSize.map { Int64($0) }
                let matched = expectedSize != nil && size == expectedSize
                return (entry.path, matched)
            }
        }
        return nil
    }

    private static func expandSearchDirectories(_ roots: [URL], maxDepth: Int = 2, maxDirs: Int = 200) -> [URL] {
        let fm = FileManager.default
        var result = [URL]()
        var seen = Set<String>()
        var queue: [(url: URL, depth: Int)] = roots.map { ($0, 0) }
        var idx = 0
        while idx < queue.count && result.count < maxDirs {
            let (dir, depth) = queue[idx]
            idx += 1
            let std = dir.standardizedFileURL
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: std.path, isDirectory: &isDir), isDir.boolValue else { continue }
            guard seen.insert(std.path).inserted else { continue }
            result.append(std)
            if depth < maxDepth {
                if let children = try? fm.contentsOfDirectory(
                    at: std,
                    includingPropertiesForKeys: [.isDirectoryKey],
                    options: [.skipsHiddenFiles]
                ) {
                    for child in children {
                        let vals = try? child.resourceValues(forKeys: [.isDirectoryKey])
                        if vals?.isDirectory == true {
                            let name = child.lastPathComponent
                            if name == "cache" || name == "transcripts" || name == ".git" { continue }
                            queue.append((child, depth + 1))
                        }
                    }
                }
            }
        }
        return result
    }

    static func resolveSourcePath(source: [String: Any], in directory: URL?, extraSearchDirs: [URL] = []) -> String? {
        let expectedSize = (source["fileSize"] as? NSNumber)?.int64Value
        let rawPath = source["path"] as? String
        let fileName: String = {
            if source["channelIndex"] != nil, let rawPath, !rawPath.isEmpty {
                return URL(fileURLWithPath: rawPath).lastPathComponent
            }
            if let name = source["name"] as? String, !name.isEmpty { return name }
            if let rawPath, !rawPath.isEmpty { return URL(fileURLWithPath: rawPath).lastPathComponent }
            return ""
        }()
        guard !fileName.isEmpty else { return nil }

        // 1. Explicit relativePath saved in manifest (authoritative when present)
        if let directory, let rel = source["relativePath"] as? String, !rel.isEmpty, !rel.hasPrefix("/") {
            let candidateURL = directory.appendingPathComponent(rel).standardizedFileURL
            if let hit = findFile(in: candidateURL.deletingLastPathComponent(), named: candidateURL.lastPathComponent, expectedSize: expectedSize) {
                return hit.path
            }
        }

        // 2. Build bounded candidate directory list (no blind disk scans)
        var candidates = [URL]()
        var seen = Set<String>()
        func addCandidate(_ url: URL) {
            let std = url.standardizedFileURL
            if seen.insert(std.path).inserted {
                candidates.append(std)
            }
        }

        for extra in expandSearchDirectories(extraSearchDirs) {
            addCandidate(extra)
        }

        if let directory {
            let stdDir = directory.standardizedFileURL
            addCandidate(stdDir)
            let parent = stdDir.deletingLastPathComponent()
            addCandidate(parent)

            // Match trailing parent directory segments from the saved path against ancestors of the project dir
            // e.g. saved ".../S0/HP PREVIEW/file.mp3" with project at ".../S0/HP PREVIEW EDITOR/" -> ".../S0/HP PREVIEW/"
            if let rawPath, !rawPath.isEmpty {
                let savedParentComps = URL(fileURLWithPath: rawPath).deletingLastPathComponent().pathComponents.filter { $0 != "/" }
                var ancestors = [stdDir, parent]
                var cur = parent
                for _ in 0..<3 {
                    let up = cur.deletingLastPathComponent()
                    if up.path == cur.path { break }
                    ancestors.append(up)
                    cur = up
                }
                for suffixLen in 1...min(3, savedParentComps.count) {
                    let suffix = savedParentComps.suffix(suffixLen)
                    for anc in ancestors {
                        var joined = anc
                        for comp in suffix {
                            joined = joined.appendingPathComponent(comp, isDirectory: true)
                        }
                        addCandidate(joined)
                    }
                }
            }
        }

        var firstFallback: String?
        for candDir in candidates {
            if let hit = findFile(in: candDir, named: fileName, expectedSize: expectedSize) {
                if expectedSize == nil || hit.sizeMatched {
                    return hit.path
                }
                if firstFallback == nil {
                    firstFallback = hit.path
                }
            }
        }
        return firstFallback
    }

    static func relinkSources(sources: [[String: Any]], in directory: URL?, selectedURLs: [URL]) -> [String: Any] {
        let fm = FileManager.default
        var selectedDirs = [URL]()
        var selectedFiles = [URL]()
        for url in selectedURLs {
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: url.path, isDirectory: &isDir) else { continue }
            if isDir.boolValue { selectedDirs.append(url) }
            else { selectedFiles.append(url) }
        }

        let missingSources = sources.filter { src in
            guard let path = src["path"] as? String else { return true }
            return !fm.fileExists(atPath: path)
        }

        let missingUniquePaths = Set(missingSources.compactMap { ($0["path"] as? String).flatMap { $0.isEmpty ? nil : $0 } })
        let allMissingShareSingleFile = !missingSources.isEmpty && (missingSources.count == 1 || missingUniquePaths.count == 1)

        var resolvedById = [String: [String: Any]]()
        var remainingMissing = [String]()
        var remainingMissingIds = [String]()

        for src in sources {
            guard let sid = src["id"] as? String else { continue }
            let rawPath = src["path"] as? String
            if let rawPath, fm.fileExists(atPath: rawPath) { continue }

            let expectedSize = (src["fileSize"] as? NSNumber)?.int64Value
            let rawBaseName = rawPath.map { URL(fileURLWithPath: $0).lastPathComponent } ?? ""
            let displayName = (src["name"] as? String) ?? ""
            let targetName = (src["channelIndex"] != nil && !rawBaseName.isEmpty) ? rawBaseName : (!displayName.isEmpty ? displayName : rawBaseName)
            let targetNFC = targetName.precomposedStringWithCanonicalMapping
            let altNFC = rawBaseName.precomposedStringWithCanonicalMapping

            var matchedPath: String?
            // 1. Check explicitly selected files first
            if !selectedFiles.isEmpty {
                var fallbackFile: URL?
                for f in selectedFiles {
                    let fNFC = f.lastPathComponent.precomposedStringWithCanonicalMapping
                    if fNFC == targetNFC || (!altNFC.isEmpty && fNFC == altNFC) {
                        let size = (try? fm.attributesOfItem(atPath: f.path)[.size] as? NSNumber)?.int64Value
                        if expectedSize == nil || size == expectedSize {
                            matchedPath = f.path
                            break
                        }
                        if fallbackFile == nil { fallbackFile = f }
                    }
                }
                if matchedPath == nil, let fallbackFile {
                    matchedPath = fallbackFile.path
                }
                if matchedPath == nil, allMissingShareSingleFile, selectedFiles.count == 1 {
                    matchedPath = selectedFiles[0].path
                }
            }

            // 2. Check selected directories + project relative dirs
            if matchedPath == nil, !selectedDirs.isEmpty {
                matchedPath = resolveSourcePath(source: src, in: directory, extraSearchDirs: selectedDirs)
            }

            if let matchedPath {
                var entry: [String: Any] = ["path": matchedPath]
                if let directory, let rel = relativePath(from: directory, to: URL(fileURLWithPath: matchedPath)) {
                    entry["relativePath"] = rel
                }
                if let attrs = try? fm.attributesOfItem(atPath: matchedPath) {
                    if let size = attrs[.size] as? NSNumber { entry["fileSize"] = size }
                    if let mdate = attrs[.modificationDate] as? Date { entry["modifiedAt"] = isoFormatter.string(from: mdate) }
                }
                let existingPeaks = src["peaks"] as? [Any]
                if existingPeaks == nil || existingPeaks!.isEmpty {
                    let channelIndex = (src["channelIndex"] as? NSNumber)?.intValue
                    if let directory,
                       let pDoc = readJSON(at: directory.appendingPathComponent("cache/peaks/\(sid).json")),
                       let cachedPeaks = pDoc["peaks"] as? [Any], !cachedPeaks.isEmpty {
                        entry["peaks"] = cachedPeaks
                    } else if let inspected = try? AudioEngine.inspect(url: URL(fileURLWithPath: matchedPath), channelIndex: channelIndex),
                              let regenerated = inspected["peaks"] as? [Any], !regenerated.isEmpty {
                        entry["peaks"] = regenerated
                        if let directory {
                            let pURL = directory.appendingPathComponent("cache/peaks/\(sid).json")
                            try? writeJSON(["sourceId": sid, "duration": src["duration"] ?? 0, "peaks": regenerated], to: pURL)
                        }
                    }
                }
                resolvedById[sid] = entry
            } else {
                remainingMissing.append(rawPath ?? targetName)
                remainingMissingIds.append(sid)
            }
        }

        return [
            "resolved": resolvedById,
            "relinkedCount": resolvedById.count,
            "remainingMissing": remainingMissing,
            "remainingMissingIds": remainingMissingIds
        ]
    }

    static func recordRecentProject(directory: URL) {
        guard !isUsingCustomBaseDirectory else { return }
        let std = directory.resolvingSymlinksInPath().standardizedFileURL.path
        var list = UserDefaults.standard.stringArray(forKey: recentDirsDefaultsKey) ?? []
        list.removeAll { URL(fileURLWithPath: $0).resolvingSymlinksInPath().standardizedFileURL.path == std }
        list.insert(std, at: 0)
        if list.count > 24 { list = Array(list.prefix(24)) }
        UserDefaults.standard.set(list, forKey: recentDirsDefaultsKey)
    }

    static func save(
        project: [String: Any],
        to directory: URL,
        historyEntry: [String: Any]? = nil,
        syncDetails: [String: Any]? = nil,
        uiState: [String: Any]? = nil,
        forceWriteTranscripts: Bool = false,
        options: SaveOptions = SaveOptions()
    ) throws -> [String: Any] {
        guard JSONSerialization.isValidJSONObject(project) else {
            throw StudioError.message("The project could not be saved because its contents are invalid.")
        }
        try ensureSubdirectories(in: directory, coordinated: options.coordinated)
        let fm = FileManager.default
        let now = nowISO()
        let coordinated = options.coordinated
        let manifestURL = directory.appendingPathComponent("project.podcaststudio")
        let manifestKey = cacheKey(for: manifestURL)
        let cachedCreatedAt: String? = {
            cacheLock.lock()
            defer { cacheLock.unlock() }
            return createdAtCache[manifestKey]
        }()
        let createdAt: String
        if let existing = (project["createdAt"] as? String), !existing.isEmpty {
            createdAt = existing
        } else if let cached = cachedCreatedAt, !cached.isEmpty {
            createdAt = cached
        } else if let existingManifest = readJSON(at: manifestURL, coordinated: coordinated), let existing = existingManifest["createdAt"] as? String, !existing.isEmpty {
            createdAt = existing
        } else {
            createdAt = now
        }
        cacheLock.lock()
        createdAtCache[manifestKey] = createdAt
        cacheLock.unlock()

        let rawSources = project["sources"] as? [[String: Any]] ?? []
        var pointerSources = [[String: Any]]()
        var processedCacheRelById = [String: String]()
        func relativizeProcessedPath(_ rawPath: String) -> String {
            let processedDir = directory.appendingPathComponent("cache/processed", isDirectory: true)
            let processedPrefix = processedDir.resolvingSymlinksInPath().standardizedFileURL.path + "/"
            let stdProcessed = URL(fileURLWithPath: rawPath).resolvingSymlinksInPath().standardizedFileURL.path
            let fileName = URL(fileURLWithPath: rawPath).lastPathComponent
            if stdProcessed.hasPrefix(processedPrefix) {
                return "cache/processed/" + fileName
            }
            if let extDir = options.externalProcessedCacheDir {
                let extPrefix = extDir.resolvingSymlinksInPath().standardizedFileURL.path + "/"
                if stdProcessed.hasPrefix(extPrefix) {
                    return "cache/processed/" + fileName
                }
            }
            if !fileName.isEmpty && fm.fileExists(atPath: processedDir.appendingPathComponent(fileName).path) {
                return "cache/processed/" + fileName
            }
            return rawPath
        }

        let actionName = historyEntry?["action"] as? String
        for source in rawSources {
            guard let sourceId = source["id"] as? String, !sourceId.isEmpty,
                  let runtimePath = source["path"] as? String else { continue }
            let canonicalOverride = options.canonicalSourcesById[sourceId]
            let preservedCanonicalPath = (canonicalOverride?["path"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                ?? (source["canonicalPath"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let manifestSourcePath = preservedCanonicalPath ?? runtimePath
            var ptr: [String: Any] = [
                "id": sourceId,
                "name": (source["name"] as? String) ?? URL(fileURLWithPath: manifestSourcePath).lastPathComponent,
                "path": manifestSourcePath,
                "duration": source["duration"] ?? 0
            ]
            if let sr = source["sampleRate"] { ptr["sampleRate"] = sr }
            if let ch = source["channels"] { ptr["channels"] = ch }
            if let chIdx = source["channelIndex"] { ptr["channelIndex"] = chIdx }
            if let srcCh = source["sourceChannels"] { ptr["sourceChannels"] = srcCh }
            if let model = source["transcriptionModel"] { ptr["transcriptionModel"] = model }
            if let engine = source["transcriptionEngine"] { ptr["transcriptionEngine"] = engine }
            if let quality = source["transcriptionQuality"] { ptr["transcriptionQuality"] = quality }
            if let lang = source["transcriptionLanguage"] { ptr["transcriptionLanguage"] = lang }
            if let hop = source["speechProbHop"] { ptr["speechProbHop"] = hop }
            if preservedCanonicalPath != nil {
                // Saving from a companion device (e.g. iPad) using local source copies:
                // keep the canonical (Mac) path/relativePath intact while preserving fileSize/modifiedAt.
                if let rel = (canonicalOverride?["relativePath"] as? String) ?? (source["canonicalRelativePath"] as? String) ?? (source["relativePath"] as? String), !rel.isEmpty {
                    ptr["relativePath"] = rel
                }
                if let existingSize = canonicalOverride?["fileSize"] ?? source["fileSize"] {
                    ptr["fileSize"] = existingSize
                } else if let attrs = try? fm.attributesOfItem(atPath: runtimePath), let size = attrs[.size] as? NSNumber {
                    ptr["fileSize"] = size
                }
                if let existingMod = canonicalOverride?["modifiedAt"] ?? source["modifiedAt"] {
                    ptr["modifiedAt"] = existingMod
                } else if let attrs = try? fm.attributesOfItem(atPath: runtimePath), let mdate = attrs[.modificationDate] as? Date {
                    ptr["modifiedAt"] = isoFormatter.string(from: mdate)
                }
            } else if let attrs = try? fm.attributesOfItem(atPath: manifestSourcePath) {
                if let size = attrs[.size] as? NSNumber { ptr["fileSize"] = size }
                if let mdate = attrs[.modificationDate] as? Date { ptr["modifiedAt"] = isoFormatter.string(from: mdate) }
                if let rel = relativePath(from: directory, to: URL(fileURLWithPath: manifestSourcePath)) {
                    ptr["relativePath"] = rel
                }
            } else {
                // Preserve existing metadata when saving while source files are temporarily unavailable
                if let existingSize = source["fileSize"] { ptr["fileSize"] = existingSize }
                if let existingMod = source["modifiedAt"] { ptr["modifiedAt"] = existingMod }
                if let existingRel = source["relativePath"] as? String, !existingRel.isEmpty {
                    ptr["relativePath"] = existingRel
                } else if let rel = relativePath(from: directory, to: URL(fileURLWithPath: manifestSourcePath)) {
                    ptr["relativePath"] = rel
                }
            }
            if let processedPath = source["processedPath"] as? String, !processedPath.isEmpty {
                processedCacheRelById[sourceId] = relativizeProcessedPath(processedPath)
            }
            pointerSources.append(ptr)

            // Cache waveform peaks externally so project.podcaststudio stays readable
            if let peaks = source["peaks"] as? [Any], !peaks.isEmpty {
                let peaksJSONURL = directory.appendingPathComponent("cache/peaks/\(sourceId).json")
                let peaksU16URL = directory.appendingPathComponent("cache/peaks/\(sourceId).u16")
                if options.preferCompactPeaks {
                    if !fm.fileExists(atPath: peaksU16URL.path) && !fm.fileExists(atPath: peaksJSONURL.path) {
                        try writeCompactPeaks(peaks, to: peaksU16URL, coordinated: coordinated)
                    }
                } else if !fm.fileExists(atPath: peaksJSONURL.path) {
                    let peakDoc: [String: Any] = ["sourceId": sourceId, "duration": source["duration"] ?? 0, "peaks": peaks]
                    try writeJSON(peakDoc, to: peaksJSONURL, coordinated: coordinated)
                }
            }
            if let pPeaks = source["processedPeaks"] as? [Any], !pPeaks.isEmpty {
                let pPeaksJSONURL = directory.appendingPathComponent("cache/peaks/\(sourceId).processed.json")
                let pPeaksU16URL = directory.appendingPathComponent("cache/peaks/\(sourceId).processed.u16")
                if options.preferCompactPeaks {
                    if (!fm.fileExists(atPath: pPeaksU16URL.path) && !fm.fileExists(atPath: pPeaksJSONURL.path))
                        || actionName == "preprocess" || actionName == "magic_edit" || forceWriteTranscripts {
                        try writeCompactPeaks(pPeaks, to: pPeaksU16URL, coordinated: coordinated)
                    }
                } else if !fm.fileExists(atPath: pPeaksJSONURL.path) || actionName == "preprocess" || actionName == "magic_edit" || forceWriteTranscripts {
                    let pDoc: [String: Any] = ["sourceId": sourceId, "duration": source["duration"] ?? 0, "peaks": pPeaks]
                    try writeJSON(pDoc, to: pPeaksJSONURL, coordinated: coordinated)
                }
            }

            // Cache compact 32 ms Silero VAD speech probabilities (1 byte/chunk) alongside peaks
            let vadU8URL = directory.appendingPathComponent("cache/peaks/\(sourceId).vad.u8")
            if let vadB64 = source["speechProbsU8"] as? String, !vadB64.isEmpty,
               let vadData = Data(base64Encoded: vadB64), !vadData.isEmpty {
                if !fm.fileExists(atPath: vadU8URL.path) || actionName == "detect_speech" || forceWriteTranscripts {
                    try writeData(vadData, to: vadU8URL, coordinated: coordinated)
                }
            } else if let vadRaw = source["speechProbs"] as? [NSNumber], !vadRaw.isEmpty {
                if !fm.fileExists(atPath: vadU8URL.path) || actionName == "detect_speech" || forceWriteTranscripts {
                    var vadData = Data(count: vadRaw.count)
                    vadData.withUnsafeMutableBytes { outBuf in
                        guard let dst = outBuf.bindMemory(to: UInt8.self).baseAddress else { return }
                        for i in 0..<vadRaw.count {
                            let v = vadRaw[i].doubleValue
                            let clamped = v.isFinite ? max(0.0, min(1.0, v)) : 0.0
                            dst[i] = UInt8(clamped * 255.0 + 0.5)
                        }
                    }
                    try writeData(vadData, to: vadU8URL, coordinated: coordinated)
                }
            }

            // Persist transcripts per speaker/source in transcripts/<sourceId>.json
            if let words = source["words"] as? [[String: Any]], !words.isEmpty {
                let tURL = directory.appendingPathComponent("transcripts/\(sourceId).json")
                let tKey = cacheKey(for: tURL)
                let newModel = source["transcriptionModel"] as? String
                let newEngine = source["transcriptionEngine"] as? String
                let newQuality = source["transcriptionQuality"] as? String
                let newLanguage = source["transcriptionLanguage"] as? String
                let newLocked = words.enumerated().compactMap { ($0.element["locked"] as? Bool) == true ? $0.offset : nil }
                var existingCount = -1
                var existingModel: String? = nil
                var existingEngine: String? = nil
                var existingQuality: String? = nil
                var existingLocked = [Int]()
                let currentStamp = fileStamp(at: tURL)
                let cachedMeta: TranscriptMeta? = {
                    cacheLock.lock()
                    defer { cacheLock.unlock() }
                    return transcriptMetaCache[tKey]
                }()
                if let currentStamp, let cachedMeta, cachedMeta.stamp == currentStamp {
                    existingCount = cachedMeta.count
                    existingModel = cachedMeta.model
                    existingEngine = cachedMeta.engine
                    existingQuality = cachedMeta.quality
                    existingLocked = cachedMeta.locked
                } else if let existingTranscript = readJSON(at: tURL, coordinated: coordinated) {
                    let existingWords = existingTranscript["words"] as? [[String: Any]]
                    existingCount = existingWords?.count ?? -1
                    existingModel = existingTranscript["model"] as? String
                    existingEngine = existingTranscript["engine"] as? String
                    existingQuality = existingTranscript["quality"] as? String
                    existingLocked = existingWords?.enumerated().compactMap { ($0.element["locked"] as? Bool) == true ? $0.offset : nil } ?? []
                    if let currentStamp {
                        cacheLock.lock()
                        transcriptMetaCache[tKey] = TranscriptMeta(stamp: currentStamp, count: existingCount, model: existingModel, engine: existingEngine, quality: existingQuality, locked: existingLocked)
                        cacheLock.unlock()
                    }
                }
                let lockChanged = existingLocked != newLocked
                let metaChanged = existingModel != newModel || existingEngine != newEngine || existingQuality != newQuality
                if forceWriteTranscripts || lockChanged || existingCount != words.count || metaChanged || ["transcribe", "replace_draft_transcript", "magic_edit", "lock_words", "unlock_words"].contains(actionName ?? "") {
                    var tDoc: [String: Any] = [
                        "schemaVersion": schemaVersion,
                        "sourceId": sourceId,
                        "sourceName": ptr["name"] ?? "",
                        "sourcePath": manifestSourcePath,
                        "updatedAt": now,
                        "words": words
                    ]
                    if let newModel { tDoc["model"] = newModel }
                    if let newEngine { tDoc["engine"] = newEngine }
                    if let newQuality { tDoc["quality"] = newQuality }
                    if let newLanguage { tDoc["language"] = newLanguage }
                    try writeJSON(tDoc, to: tURL, coordinated: coordinated)
                    if let newStamp = fileStamp(at: tURL) {
                        cacheLock.lock()
                        transcriptMetaCache[tKey] = TranscriptMeta(stamp: newStamp, count: words.count, model: newModel, engine: newEngine, quality: newQuality, locked: newLocked)
                        cacheLock.unlock()
                    }
                }
            }
        }

        // Write sync.json when sync metadata is present
        if let syncObj = project["sync"] as? [String: Any] {
            let syncURL = directory.appendingPathComponent("sync.json")
            var syncDoc = readJSON(at: syncURL, coordinated: coordinated) ?? [:]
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
            try writeJSON(syncDoc, to: syncURL, coordinated: coordinated)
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
            try writeJSON(apDoc, to: directory.appendingPathComponent("audio-processing.json"), coordinated: coordinated)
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
        if let collapsedGroups = project["collapsedTrackGroups"] { manifest["collapsedTrackGroups"] = collapsedGroups }
        if let sync = project["sync"] { manifest["sync"] = sync }
        if let review = project["review"] { manifest["review"] = review }
        if let ui = uiState ?? (project["uiState"] as? [String: Any]) { manifest["uiState"] = ui }
        if let cloudSync = options.cloudSync ?? (project["cloudSync"] as? [String: Any]) {
            manifest["cloudSync"] = cloudSync
        }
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
        try writeJSON(manifest, to: manifestURL, coordinated: coordinated)

        // Append step-by-step edit history to history.jsonl
        let historyURL = directory.appendingPathComponent("history.jsonl")
        var historyCount = existingHistoryCount(in: directory)
        if let entry = historyEntry {
            historyCount += 1
            let action = (entry["action"] as? String) ?? "edit"
            let clipsArray = (manifest["clips"] as? [Any]) ?? []
            let milestoneActions: Set<String> = [
                "import", "magic_edit", "sync", "remove_silence", "remove_silence_in_place",
                "suppress_mic_bleed", "collapse_dead_air", "delete_source", "preprocess", "review", "split_open_gap",
                "collapse_tracks", "expand_tracks"
            ]
            let includeFullState = clipsArray.count <= 500 || historyCount == 1 || (historyCount % 50 == 0) || milestoneActions.contains(action)

            var record: [String: Any] = [
                "seq": historyCount,
                "timestamp": (entry["timestamp"] as? String) ?? now,
                "action": action,
                "summary": (entry["summary"] as? String) ?? "Edit"
            ]
            if let deviceName = options.deviceName, !deviceName.isEmpty {
                record["device"] = deviceName
            }
            if includeFullState {
                var compactState: [String: Any] = [
                    "name": manifest["name"] ?? "Untitled episode",
                    "mode": manifest["mode"] ?? "single",
                    "clips": clipsArray
                ]
                if let tracks = manifest["tracks"] { compactState["tracks"] = tracks }
                if let collapsedGroups = manifest["collapsedTrackGroups"] { compactState["collapsedTrackGroups"] = collapsedGroups }
                if let sync = manifest["sync"] { compactState["sync"] = sync }
                if let review = manifest["review"] { compactState["review"] = review }
                if let ap = manifest["audioProcessing"] { compactState["audioProcessing"] = ap }
                record["state"] = compactState
            } else {
                record["clipCount"] = clipsArray.count
            }
            if let details = entry["details"] { record["details"] = details }
            try appendHistoryLine(record, to: historyURL, newCount: historyCount, coordinated: coordinated)
        }

        recordRecentProject(directory: directory)
        return [
            "path": manifestURL.path,
            "directory": directory.path,
            "savedAt": now,
            "historyCount": historyCount
        ]
    }

    private static func cacheHistoryCount(_ count: Int, for url: URL) {
        guard let stamp = fileStamp(at: url) else { return }
        let key = cacheKey(for: url)
        cacheLock.lock()
        historyCountCache[key] = (stamp, count)
        cacheLock.unlock()
    }

    private static func countNewlinesStreaming(at url: URL) -> Int {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return 0 }
        defer { try? handle.close() }
        var lines = 0
        var lastByte: UInt8 = 0x0A
        var lineHasBytes = false
        let chunkSize = 256 * 1024
        while true {
            guard let chunk = try? handle.read(upToCount: chunkSize), !chunk.isEmpty else { break }
            chunk.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return }
                let n = rawBuf.count
                for i in 0..<n {
                    let b = base[i]
                    if b == 0x0A {
                        if lineHasBytes {
                            lines += 1
                            lineHasBytes = false
                        }
                    } else {
                        lineHasBytes = true
                    }
                    lastByte = b
                }
            }
        }
        if lineHasBytes && lastByte != 0x0A { lines += 1 }
        return lines
    }

    private static func readTailHistoryLines(at url: URL, fileSize: Int64, maxLines: Int, maxScanBytes: Int64 = 24 * 1024 * 1024) -> [Data] {
        guard fileSize > 0, let handle = try? FileHandle(forReadingFrom: url) else { return [] }
        defer { try? handle.close() }
        let step: Int64 = 1024 * 1024
        var scanBytes: Int64 = 0
        var offset = fileSize
        var chunks = [Data]()
        var foundLines = 0
        while offset > 0 && scanBytes < maxScanBytes {
            let toRead = min(step, offset)
            offset -= toRead
            scanBytes += toRead
            do {
                try handle.seek(toFileOffset: UInt64(offset))
                guard let chunk = try handle.read(upToCount: Int(toRead)), !chunk.isEmpty else { break }
                chunks.append(chunk)
                chunk.withUnsafeBytes { rawBuf in
                    guard let base = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return }
                    for i in 0..<rawBuf.count where base[i] == 0x0A {
                        foundLines += 1
                    }
                }
                // Need maxLines + 1 newlines to guarantee maxLines complete lines if we didn't reach offset 0
                if foundLines >= maxLines + 2 { break }
            } catch {
                break
            }
        }
        guard !chunks.isEmpty else { return [] }
        var combined = Data()
        combined.reserveCapacity(chunks.reduce(0) { $0 + $1.count })
        for chunk in chunks.reversed() { combined.append(chunk) }

        var ranges = [Range<Int>]()
        combined.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return }
            let n = rawBuf.count
            var start = 0
            // If we started mid-file, discard the leading partial line before the first newline.
            if offset > 0 {
                while start < n && base[start] != 0x0A { start += 1 }
                if start < n { start += 1 }
            }
            var cur = start
            for i in start..<n {
                if base[i] == 0x0A {
                    if i > cur { ranges.append(cur..<i) }
                    cur = i + 1
                }
            }
            if cur < n { ranges.append(cur..<n) }
        }
        return ranges.suffix(maxLines).map { combined.subdata(in: $0) }
    }

    private static func existingHistoryCount(in directory: URL) -> Int {
        let url = directory.appendingPathComponent("history.jsonl")
        guard let stamp = fileStamp(at: url), stamp.size > 0 else { return 0 }
        let key = cacheKey(for: url)
        cacheLock.lock()
        if let cached = historyCountCache[key], cached.stamp == stamp {
            cacheLock.unlock()
            return cached.count
        }
        cacheLock.unlock()

        let count: Int
        if stamp.size > 1024 * 1024,
           let lastLine = readTailHistoryLines(at: url, fileSize: stamp.size, maxLines: 1, maxScanBytes: 8 * 1024 * 1024).last,
           let meta = extractTopLevelHistoryMeta(from: lastLine),
           let seq = (meta["seq"] as? NSNumber)?.intValue, seq > 0 {
            count = seq
        } else {
            count = countNewlinesStreaming(at: url)
        }
        cacheHistoryCount(count, for: url)
        return count
    }

    private static func appendHistoryLine(_ record: [String: Any], to url: URL, newCount: Int, coordinated: Bool = false) throws {
        let data = try JSONSerialization.data(withJSONObject: record, options: [.sortedKeys])
        var line = data
        line.append(0x0A)
        func performAppend(at targetURL: URL) throws {
            let fm = FileManager.default
            if !fm.fileExists(atPath: targetURL.path) {
                try line.write(to: targetURL, options: .atomic)
                cacheHistoryCount(newCount, for: targetURL)
                return
            }
            // Use atomic read-append-write only for small logs (<= 1 MB); for larger logs,
            // append directly so edits stay O(lineSize) instead of rewriting multi-MB history.
            let size = (try? fm.attributesOfItem(atPath: targetURL.path)[.size] as? NSNumber)?.int64Value ?? 0
            if size <= 1 * 1024 * 1024, var existing = try? Data(contentsOf: targetURL) {
                if !existing.isEmpty && existing.last != 0x0A {
                    existing.append(0x0A)
                }
                existing.append(line)
                try existing.write(to: targetURL, options: .atomic)
                cacheHistoryCount(newCount, for: targetURL)
                return
            }
            let handle = try FileHandle(forUpdating: targetURL)
            defer { try? handle.close() }
            if size > 0 {
                try handle.seek(toFileOffset: UInt64(size - 1))
                if let last = try? handle.read(upToCount: 1), !last.isEmpty, last[0] != 0x0A {
                    try handle.seekToEnd()
                    try handle.write(contentsOf: Data([0x0A]))
                } else {
                    try handle.seekToEnd()
                }
            } else {
                try handle.seekToEnd()
            }
            try handle.write(contentsOf: line)
            try? handle.close()
            cacheHistoryCount(newCount, for: targetURL)
        }
        if !coordinated {
            try performAppend(at: url)
            return
        }
        var coordinatorError: NSError?
        var appendError: Error?
        let coordinator = NSFileCoordinator(filePresenter: nil)
        coordinator.coordinate(writingItemAt: url, options: .forMerging, error: &coordinatorError) { targetURL in
            do {
                try performAppend(at: targetURL)
            } catch {
                appendError = error
            }
        }
        if let appendError { throw appendError }
        if let coordinatorError { throw coordinatorError }
    }

    private static let minSampleDuration = 1.0 / 48_000.0

    /// Drops positive sub-sample sliver clips (0 < duration < 1/48000s) that older
    /// review/edit code could save with EPS=1e-6. Zero, negative, or non-finite
    /// durations are left untouched so validateProject still rejects corrupt files.
    @discardableResult
    static func sanitizeSubSampleSlivers(in project: inout [String: Any]) -> Int {
        func isPositiveSubSampleSliver(_ clip: [String: Any]) -> Bool {
            guard let num = clip["duration"] as? NSNumber,
                  CFGetTypeID(num) != CFBooleanGetTypeID() else { return false }
            let d = num.doubleValue
            return d.isFinite && d > 0 && d < minSampleDuration
        }
        var dropped = 0
        if let clips = project["clips"] as? [[String: Any]] {
            let filtered = clips.filter { !isPositiveSubSampleSliver($0) }
            if filtered.count != clips.count {
                dropped += clips.count - filtered.count
                project["clips"] = filtered
            }
        }
        if var review = project["review"] as? [String: Any],
           let baseline = review["baselineClips"] as? [[String: Any]] {
            let filtered = baseline.filter { !isPositiveSubSampleSliver($0) }
            if filtered.count != baseline.count {
                dropped += baseline.count - filtered.count
                review["baselineClips"] = filtered
                project["review"] = review
            }
        }
        return dropped
    }

    /// Fast scanner for `"peaks": [ ... ]` JSON files, avoiding millions of boxed NSNumbers.
    private static func readPeaksArray(at url: URL, coordinated: Bool = false) -> [Float]? {
        guard let data = try? readData(at: url, coordinated: coordinated), !data.isEmpty else { return nil }
        let fast: [Float]? = data.withUnsafeBytes { rawBuf -> [Float]? in
            guard let base = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return nil }
            let count = rawBuf.count
            // Locate `"peaks"`
            let needle: [UInt8] = Array("\"peaks\"".utf8)
            var pos = -1
            if count >= needle.count {
                for i in 0...(count - needle.count) {
                    if base[i] == needle[0] && memcmp(base + i, needle, needle.count) == 0 {
                        pos = i + needle.count
                        break
                    }
                }
            }
            guard pos >= 0 else { return nil }
            while pos < count && base[pos] != UInt8(ascii: "[") { pos += 1 }
            guard pos < count else { return nil }
            pos += 1 // skip '['

            var out = [Float]()
            out.reserveCapacity(min(512_000, max(64, (count - pos) / 10)))
            var buf = [CChar](repeating: 0, count: 64)
            while pos < count {
                // Skip whitespace and commas
                while pos < count {
                    let b = base[pos]
                    if b == UInt8(ascii: " ") || b == UInt8(ascii: "\n") || b == UInt8(ascii: "\r") || b == UInt8(ascii: "\t") || b == UInt8(ascii: ",") {
                        pos += 1
                    } else {
                        break
                    }
                }
                if pos >= count { return nil }
                if base[pos] == UInt8(ascii: "]") {
                    return out.isEmpty ? nil : out
                }
                let start = pos
                while pos < count {
                    let b = base[pos]
                    if b == UInt8(ascii: ",") || b == UInt8(ascii: "]") || b == UInt8(ascii: " ") || b == UInt8(ascii: "\n") || b == UInt8(ascii: "\r") || b == UInt8(ascii: "\t") {
                        break
                    }
                    pos += 1
                }
                let len = pos - start
                guard len > 0 && len < 63 else { return nil }
                for k in 0..<len { buf[k] = CChar(bitPattern: base[start + k]) }
                buf[len] = 0
                var endPtr: UnsafeMutablePointer<CChar>? = nil
                let val = strtof(&buf, &endPtr)
                guard let ep = endPtr, ep != &buf, val.isFinite else { return nil }
                out.append(val)
            }
            return nil
        }
        if let fast { return fast }
        if let doc = readJSON(at: url, coordinated: coordinated), let raw = doc["peaks"] as? [NSNumber], !raw.isEmpty {
            return raw.map { $0.floatValue }
        }
        return nil
    }

    /// Reads recent history metadata from history.jsonl without JSON-parsing multi-MB `state` snapshots.
    private static func loadRecentHistory(at url: URL, limit: Int = 60) -> (entries: [[String: Any]], count: Int) {
        guard let stamp = fileStamp(at: url), stamp.size > 0 else { return ([], 0) }
        let slices: [Data]
        var total = 0
        if stamp.size <= 8 * 1024 * 1024, let data = try? Data(contentsOf: url), !data.isEmpty {
            var lineRanges = [Range<Int>]()
            data.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return }
                let n = rawBuf.count
                var start = 0
                for i in 0..<n {
                    if base[i] == 0x0A {
                        if i > start { lineRanges.append(start..<i) }
                        start = i + 1
                    }
                }
                if start < n { lineRanges.append(start..<n) }
            }
            total = lineRanges.count
            slices = lineRanges.suffix(limit).map { data.subdata(in: $0) }
        } else {
            slices = readTailHistoryLines(at: url, fileSize: stamp.size, maxLines: limit)
        }
        var entries = [[String: Any]]()
        entries.reserveCapacity(slices.count)
        for slice in slices {
            if slice.count <= 8192 {
                if let obj = try? JSONSerialization.jsonObject(with: slice) as? [String: Any] {
                    entries.append([
                        "seq": obj["seq"] ?? 0,
                        "timestamp": obj["timestamp"] ?? "",
                        "action": obj["action"] ?? "edit",
                        "summary": obj["summary"] ?? ""
                    ])
                }
            } else if let meta = extractTopLevelHistoryMeta(from: slice) {
                entries.append(meta)
            } else if let obj = try? JSONSerialization.jsonObject(with: slice) as? [String: Any] {
                entries.append([
                    "seq": obj["seq"] ?? 0,
                    "timestamp": obj["timestamp"] ?? "",
                    "action": obj["action"] ?? "edit",
                    "summary": obj["summary"] ?? ""
                ])
            }
        }
        if total == 0 {
            if let lastSeq = (entries.last?["seq"] as? NSNumber)?.intValue, lastSeq >= entries.count {
                total = lastSeq
            } else {
                total = countNewlinesStreaming(at: url)
            }
        }
        cacheHistoryCount(total, for: url)
        return (entries, total)
    }

    private static func extractTopLevelHistoryMeta(from data: Data) -> [String: Any]? {
        // Parse only the shallow top-level keys (skipping nested `{...}` / `[...]` like `state` and `details`).
        var result = [String: Any]()
        let ok: Bool = data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return false }
            let n = rawBuf.count
            var i = 0
            func skipWS() {
                while i < n && (base[i] == 0x20 || base[i] == 0x09 || base[i] == 0x0D || base[i] == 0x0A) { i += 1 }
            }
            func parseJSONString() -> String? {
                guard i < n, base[i] == 0x22 else { return nil }
                let start = i
                i += 1
                while i < n {
                    let b = base[i]
                    if b == 0x5C { i += 2; continue }
                    if b == 0x22 {
                        i += 1
                        let sub = Data(bytes: base + start, count: i - start)
                        return (try? JSONSerialization.jsonObject(with: sub, options: [.fragmentsAllowed])) as? String
                    }
                    i += 1
                }
                return nil
            }
            func skipValue() -> Bool {
                skipWS()
                guard i < n else { return false }
                let b = base[i]
                if b == 0x22 {
                    i += 1
                    while i < n {
                        if base[i] == 0x5C { i += 2; continue }
                        if base[i] == 0x22 { i += 1; return true }
                        i += 1
                    }
                    return false
                } else if b == 0x7B || b == 0x5B { // '{' or '['
                    var depth = 0
                    var inStr = false
                    while i < n {
                        let c = base[i]
                        if inStr {
                            if c == 0x5C { i += 2; continue }
                            if c == 0x22 { inStr = false }
                        } else {
                            if c == 0x22 { inStr = true }
                            else if c == 0x7B || c == 0x5B { depth += 1 }
                            else if c == 0x7D || c == 0x5D {
                                depth -= 1
                                if depth == 0 { i += 1; return true }
                            }
                        }
                        i += 1
                    }
                    return false
                } else {
                    while i < n && base[i] != 0x2C && base[i] != 0x7D && base[i] != 0x20 && base[i] != 0x09 && base[i] != 0x0D && base[i] != 0x0A {
                        i += 1
                    }
                    return true
                }
            }
            skipWS()
            guard i < n, base[i] == 0x7B else { return false }
            i += 1
            while i < n {
                skipWS()
                if i < n && base[i] == 0x7D { return true }
                guard let key = parseJSONString() else { return false }
                skipWS()
                guard i < n, base[i] == 0x3A else { return false }
                i += 1
                skipWS()
                if key == "action" || key == "summary" || key == "timestamp" {
                    guard let val = parseJSONString() else { return false }
                    result[key] = val
                } else if key == "seq" {
                    let start = i
                    while i < n && base[i] >= 0x30 && base[i] <= 0x39 { i += 1 }
                    if i > start, let num = Int(String(decoding: UnsafeBufferPointer(start: base + start, count: i - start), as: UTF8.self)) {
                        result["seq"] = num
                    } else {
                        return false
                    }
                } else {
                    guard skipValue() else { return false }
                }
                if result.count == 4 { return true }
                skipWS()
                if i < n && base[i] == 0x2C { i += 1 }
            }
            return false
        }
        guard ok, result["action"] != nil || result["seq"] != nil else { return nil }
        return [
            "seq": result["seq"] ?? 0,
            "timestamp": result["timestamp"] ?? "",
            "action": result["action"] ?? "edit",
            "summary": result["summary"] ?? ""
        ]
    }

    static func load(url: URL, options: LoadOptions = LoadOptions()) throws -> [String: Any] {
        let fm = FileManager.default
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: url.path, isDirectory: &isDir) else {
            throw StudioError.message("Project not found: \(url.lastPathComponent)")
        }
        let dir: URL?
        let manifestURL: URL
        if isDir.boolValue {
            guard let found = findManifest(in: url) else {
                throw StudioError.message("This file is not a valid Two Of Coins Studio project.")
            }
            dir = url
            manifestURL = found
        } else if url.lastPathComponent == "project.podcaststudio" {
            dir = url.deletingLastPathComponent()
            manifestURL = url
        } else if url.pathExtension.lowercased() == "podcaststudio" && hasProjectDirectoryMarkers(in: url.deletingLastPathComponent()) {
            // Support renamed or cloud-conflict manifests (e.g. " B.podcaststudio", "project (1).podcaststudio")
            // sitting inside a directory-based project alongside transcripts/, cache/, sync.json, etc.
            dir = url.deletingLastPathComponent()
            manifestURL = url
        } else {
            dir = nil
            manifestURL = url
        }

        let coordinated = options.coordinated
        let manifestRead = readJSONDetailed(at: manifestURL, coordinated: coordinated)
        guard var project = manifestRead.object,
              project["clips"] is [[String: Any]],
              var sources = project["sources"] as? [[String: Any]] else {
            throw StudioError.message("This file is not a valid Two Of Coins Studio project.")
        }

        var missingFiles = [String]()
        var missingSourceIds = [String]()
        var relocatedFiles = [[String: Any]]()
        var missingTranscripts = [String]()
        var warnings = [String]()
        var missingProcessedCache = false
        var history = [[String: Any]]()
        var historyCount = 0
        var canonicalSourcesById = [String: [String: Any]]()

        if let dir {
            // Merge audio-processing.json if present
            let apFile = readJSON(at: dir.appendingPathComponent("audio-processing.json"), coordinated: coordinated)
            var apObj = (project["audioProcessing"] as? [String: Any]) ?? (apFile?["preprocessing"] as? [String: Any])
            var processedBySource = [String: String]()
            if var perSource = apObj?["perSource"] as? [String: [String: Any]] {
                for (sid, var info) in perSource {
                    if let rel = info["processedPath"] as? String, !rel.isEmpty {
                        let fileName = URL(fileURLWithPath: rel).lastPathComponent
                        var resolved: URL? = nil
                        if let extDir = options.externalProcessedCacheDir, !fileName.isEmpty {
                            let extURL = extDir.appendingPathComponent(fileName)
                            if fm.fileExists(atPath: extURL.path) {
                                resolved = extURL
                            }
                        }
                        if resolved == nil {
                            if rel.hasPrefix("/") {
                                let absURL = URL(fileURLWithPath: rel)
                                let localCacheURL = dir.appendingPathComponent("cache/processed/\(absURL.lastPathComponent)")
                                if fm.fileExists(atPath: absURL.path) {
                                    resolved = absURL
                                } else if fm.fileExists(atPath: localCacheURL.path) {
                                    resolved = localCacheURL
                                }
                            } else {
                                let candidate = dir.appendingPathComponent(rel)
                                if fm.fileExists(atPath: candidate.path) {
                                    resolved = candidate
                                }
                            }
                        }
                        if let resolved {
                            info["processedPath"] = resolved.path
                            processedBySource[sid] = resolved.path
                        } else if !options.preserveCanonicalPaths {
                            missingProcessedCache = true
                        }
                    }
                    perSource[sid] = info
                }
                apObj?["perSource"] = perSource
            }
            if let apObj { project["audioProcessing"] = apObj }

            // Hydrate sources concurrently from transcripts/, cache/peaks/, and audio-processing paths
            struct HydratedSource {
                var source: [String: Any]
                var canonicalMeta: [String: Any]?
                var missingFile: String?
                var missingSourceId: String?
                var relocated: [String: Any]?
                var missingTranscript: String?
                var warning: String?
            }
            let rawSourcesSnapshot = sources
            let processedSnapshot = processedBySource
            let localSourcePaths = options.localSourcePathsById
            let extraSearchDirs = options.extraSearchDirs
            let preserveCanonical = options.preserveCanonicalPaths
            let hydratedBuffer = UnsafeMutablePointer<HydratedSource?>.allocate(capacity: rawSourcesSnapshot.count)
            hydratedBuffer.initialize(repeating: nil, count: rawSourcesSnapshot.count)
            defer {
                hydratedBuffer.deinitialize(count: rawSourcesSnapshot.count)
                hydratedBuffer.deallocate()
            }

            DispatchQueue.concurrentPerform(iterations: rawSourcesSnapshot.count) { i in
                let localFM = FileManager()
                var src = rawSourcesSnapshot[i]
                guard let sid = src["id"] as? String else {
                    hydratedBuffer[i] = HydratedSource(source: src)
                    return
                }
                var item = HydratedSource(source: src)
                let manifestPath = src["path"] as? String
                let manifestRelPath = src["relativePath"] as? String
                if preserveCanonical, let manifestPath, !manifestPath.isEmpty {
                    var cMeta: [String: Any] = ["path": manifestPath]
                    if let manifestRelPath, !manifestRelPath.isEmpty { cMeta["relativePath"] = manifestRelPath }
                    if let fs = src["fileSize"] { cMeta["fileSize"] = fs }
                    if let mod = src["modifiedAt"] { cMeta["modifiedAt"] = mod }
                    item.canonicalMeta = cMeta
                    src["canonicalPath"] = manifestPath
                    if let manifestRelPath, !manifestRelPath.isEmpty {
                        src["canonicalRelativePath"] = manifestRelPath
                    }
                }

                var resolvedPath = manifestPath
                var exists = false
                if let localOverride = localSourcePaths[sid], localFM.fileExists(atPath: localOverride) {
                    resolvedPath = localOverride
                    src["path"] = localOverride
                    src["localCopyCached"] = true
                    exists = true
                } else {
                    exists = resolvedPath.map { localFM.fileExists(atPath: $0) } ?? false
                    if !exists, let autoPath = resolveSourcePath(source: src, in: dir, extraSearchDirs: extraSearchDirs) {
                        let oldPath = resolvedPath ?? ""
                        src["path"] = autoPath
                        if !preserveCanonical, let rel = relativePath(from: dir, to: URL(fileURLWithPath: autoPath)) {
                            src["relativePath"] = rel
                        }
                        if preserveCanonical {
                            src["localCopyCached"] = true
                        } else {
                            item.relocated = [
                                "id": sid,
                                "name": (src["name"] as? String) ?? URL(fileURLWithPath: autoPath).lastPathComponent,
                                "from": oldPath,
                                "to": autoPath
                            ]
                        }
                        resolvedPath = autoPath
                        exists = true
                    } else if preserveCanonical {
                        src["localCopyCached"] = exists
                    }
                }
                if !exists {
                    item.missingFile = resolvedPath ?? (src["name"] as? String) ?? "Unknown source"
                    item.missingSourceId = sid
                }

                // Transcript (handle evicted iCloud .icloud placeholders via NSFileCoordinator)
                let tURL = dir.appendingPathComponent("transcripts/\(sid).json")
                let tPlaceholderURL = cloudPlaceholderURL(for: tURL)
                let hasTranscriptFile = localFM.fileExists(atPath: tURL.path)
                let hasTranscriptPlaceholder = coordinated && localFM.fileExists(atPath: tPlaceholderURL.path)
                let expectsTranscript = src["transcriptionModel"] != nil
                if hasTranscriptFile || hasTranscriptPlaceholder || (coordinated && expectsTranscript) {
                    if coordinated && !hasTranscriptFile {
                        if hasTranscriptPlaceholder {
                            try? localFM.startDownloadingUbiquitousItem(at: tPlaceholderURL)
                        }
                        try? localFM.startDownloadingUbiquitousItem(at: tURL)
                    }
                    let tRead = readJSONDetailed(at: tURL, coordinated: coordinated)
                    if let tDoc = tRead.object, let words = tDoc["words"] as? [[String: Any]] {
                        src["words"] = words
                        if let model = tDoc["model"] as? String { src["transcriptionModel"] = model }
                        if let engine = tDoc["engine"] as? String { src["transcriptionEngine"] = engine }
                        if let quality = tDoc["quality"] as? String { src["transcriptionQuality"] = quality }
                        if let language = tDoc["language"] as? String { src["transcriptionLanguage"] = language }
                        if src["transcriptionEngine"] == nil, let model = src["transcriptionModel"] as? String {
                            let isTiny = model.hasPrefix("tinyasr-")
                            src["transcriptionEngine"] = isTiny ? "tinyasr" : "whisper"
                            if src["transcriptionQuality"] == nil {
                                src["transcriptionQuality"] = isTiny ? "draft" : "full"
                            }
                        }
                    } else if hasTranscriptFile || hasTranscriptPlaceholder || (expectsTranscript && (src["words"] as? [[String: Any]])?.isEmpty != false) {
                        let name = (src["name"] as? String) ?? sid
                        item.missingTranscript = name
                        item.warning = "Could not read transcript for \(name): \(tRead.error?.localizedDescription ?? "invalid data")"
                    }
                } else if expectsTranscript && (src["words"] as? [[String: Any]])?.isEmpty != false {
                    item.missingTranscript = (src["name"] as? String) ?? sid
                }

                // Peaks cache (.u16 compact binary or .json) or regeneration from local file
                let pU16URL = dir.appendingPathComponent("cache/peaks/\(sid).u16")
                let pURL = dir.appendingPathComponent("cache/peaks/\(sid).json")
                let channelIndex = (src["channelIndex"] as? NSNumber)?.intValue
                if let peaks = readCompactPeaks(at: pU16URL, coordinated: coordinated), !peaks.isEmpty {
                    src["peaks"] = peaks
                } else if let peaks = readPeaksArray(at: pURL, coordinated: coordinated), !peaks.isEmpty {
                    src["peaks"] = peaks
                } else if exists, let path = resolvedPath, let inspected = try? AudioEngine.inspect(url: URL(fileURLWithPath: path), channelIndex: channelIndex),
                          let regenerated = inspected["peaks"] as? [Any] {
                    src["peaks"] = regenerated
                    if preserveCanonical {
                        try? writeCompactPeaks(regenerated, to: pU16URL, coordinated: coordinated)
                    } else {
                        try? writeJSON(["sourceId": sid, "duration": src["duration"] ?? 0, "peaks": regenerated], to: pURL, coordinated: coordinated)
                    }
                }

                // Silero VAD speech probability cache (.vad.u8, 1 byte per 32 ms chunk)
                let vadU8URL = dir.appendingPathComponent("cache/peaks/\(sid).vad.u8")
                if let vadData = try? readData(at: vadU8URL, coordinated: coordinated), !vadData.isEmpty {
                    src["speechProbsU8"] = vadData.base64EncodedString()
                    if src["speechProbHop"] == nil {
                        src["speechProbHop"] = 0.032
                    }
                }

                // Processed peaks & path
                if let pPath = processedSnapshot[sid] {
                    src["processedPath"] = pPath
                    let ppU16URL = dir.appendingPathComponent("cache/peaks/\(sid).processed.u16")
                    let ppURL = dir.appendingPathComponent("cache/peaks/\(sid).processed.json")
                    if let pPeaks = readCompactPeaks(at: ppU16URL, coordinated: coordinated), !pPeaks.isEmpty {
                        src["processedPeaks"] = pPeaks
                    } else if let pPeaks = readPeaksArray(at: ppURL, coordinated: coordinated), !pPeaks.isEmpty {
                        src["processedPeaks"] = pPeaks
                    } else if let inspected = try? AudioEngine.inspect(url: URL(fileURLWithPath: pPath)),
                              let pPeaks = inspected["peaks"] as? [Any] {
                        src["processedPeaks"] = pPeaks
                        try? writeJSON(["sourceId": sid, "duration": src["duration"] ?? 0, "peaks": pPeaks], to: ppURL, coordinated: coordinated)
                    }
                }
                item.source = src
                hydratedBuffer[i] = item
            }

            for i in sources.indices {
                if let item = hydratedBuffer[i] {
                    sources[i] = item.source
                    if let sid = item.source["id"] as? String, let cMeta = item.canonicalMeta {
                        canonicalSourcesById[sid] = cMeta
                    }
                    if let mf = item.missingFile { missingFiles.append(mf) }
                    if let msid = item.missingSourceId { missingSourceIds.append(msid) }
                    if let rel = item.relocated { relocatedFiles.append(rel) }
                    if let mt = item.missingTranscript { missingTranscripts.append(mt) }
                    if let w = item.warning { warnings.append(w) }
                }
            }
            project["sources"] = sources

            // Load recent history metadata without parsing full multi-MB state snapshots
            let historyURL = dir.appendingPathComponent("history.jsonl")
            let loadedHistory = loadRecentHistory(at: historyURL, limit: 60)
            history = loadedHistory.entries
            historyCount = loadedHistory.count
            recordRecentProject(directory: dir)
        } else {
            let parentDir = manifestURL.deletingLastPathComponent()
            for i in sources.indices {
                var src = sources[i]
                let sid = (src["id"] as? String) ?? ""
                let path = src["path"] as? String
                let exists = path.map { fm.fileExists(atPath: $0) } ?? false
                if !exists, let autoPath = resolveSourcePath(source: src, in: parentDir, extraSearchDirs: options.extraSearchDirs) {
                    src["path"] = autoPath
                    relocatedFiles.append([
                        "id": sid,
                        "name": (src["name"] as? String) ?? URL(fileURLWithPath: autoPath).lastPathComponent,
                        "from": path ?? "",
                        "to": autoPath
                    ])
                    sources[i] = src
                } else if !exists {
                    missingFiles.append(path ?? (src["name"] as? String) ?? "Unknown source")
                    if !sid.isEmpty { missingSourceIds.append(sid) }
                }
            }
            project["sources"] = sources
        }

        sanitizeSubSampleSlivers(in: &project)

        var result: [String: Any] = [
            "project": project,
            "path": manifestURL.path,
            "missingFiles": missingFiles,
            "missingSourceIds": missingSourceIds,
            "relocatedFiles": relocatedFiles,
            "missingTranscripts": missingTranscripts,
            "warnings": warnings,
            "missingProcessedCache": missingProcessedCache
        ]
        if !canonicalSourcesById.isEmpty {
            result["canonicalSourcesById"] = canonicalSourcesById
        }
        if let dir {
            result["directory"] = dir.path
            result["history"] = history
            result["historyCount"] = historyCount
        }
        return result
    }

    static func listRecentProjects(limit: Int = 12, extraRoots: [(url: URL, isCloud: Bool)] = []) -> [[String: Any]] {
        let fm = FileManager.default
        let base = baseDirectory
        var candidateDirs = [(url: URL, isCloud: Bool)]()
        var seenDirs = Set<String>()
        func addDir(_ url: URL, isCloud: Bool) {
            let resolved = url.resolvingSymlinksInPath().standardizedFileURL
            if seenDirs.insert(resolved.path).inserted {
                candidateDirs.append((resolved, isCloud))
            }
        }
        for extra in extraRoots {
            if findManifest(in: extra.url) != nil
                || (extra.isCloud && fm.fileExists(atPath: extra.url.appendingPathComponent(".project.podcaststudio.icloud").path)) {
                addDir(extra.url, isCloud: extra.isCloud)
                continue
            }
            if let contents = try? fm.contentsOfDirectory(at: extra.url, includingPropertiesForKeys: [.isDirectoryKey, .contentModificationDateKey], options: [.skipsHiddenFiles]) {
                for url in contents {
                    let values = try? url.resourceValues(forKeys: [.isDirectoryKey])
                    if values?.isDirectory == true {
                        addDir(url, isCloud: extra.isCloud)
                    }
                }
            }
        }
        if let contents = try? fm.contentsOfDirectory(at: base, includingPropertiesForKeys: [.isDirectoryKey, .contentModificationDateKey], options: [.skipsHiddenFiles]) {
            for url in contents {
                let values = try? url.resourceValues(forKeys: [.isDirectoryKey])
                if values?.isDirectory == true {
                    addDir(url, isCloud: false)
                }
            }
        }
        if !isUsingCustomBaseDirectory,
           let savedPaths = UserDefaults.standard.stringArray(forKey: recentDirsDefaultsKey) {
            for p in savedPaths {
                var isDir: ObjCBool = false
                if fm.fileExists(atPath: p, isDirectory: &isDir), isDir.boolValue {
                    let url = URL(fileURLWithPath: p, isDirectory: true)
                    let isCloudPath = extraRoots.contains { extra in
                        extra.isCloud && url.resolvingSymlinksInPath().standardizedFileURL.path.hasPrefix(extra.url.resolvingSymlinksInPath().standardizedFileURL.path + "/")
                    } || p.contains("/Library/Mobile Documents/")
                    addDir(url, isCloud: isCloudPath)
                }
            }
        }
        var items = [[String: Any]]()
        for entry in candidateDirs {
            let url = entry.url
            let resolvedDir = url.resolvingSymlinksInPath().standardizedFileURL
            if let manifestURL = findManifest(in: url), let manifest = readJSON(at: manifestURL, coordinated: entry.isCloud) {
                let values = try? manifestURL.resourceValues(forKeys: [.contentModificationDateKey])
                let updatedAt = (manifest["updatedAt"] as? String) ?? (values?.contentModificationDate.map { isoFormatter.string(from: $0) } ?? "")
                let tracks = manifest["tracks"] as? [[String: Any]] ?? []
                let sources = manifest["sources"] as? [[String: Any]] ?? []
                let resolvedManifest = manifestURL.resolvingSymlinksInPath().standardizedFileURL
                let cloudMeta = manifest["cloudSync"] as? [String: Any]
                var item: [String: Any] = [
                    "name": (manifest["name"] as? String) ?? resolvedDir.lastPathComponent,
                    "directory": resolvedDir.path,
                    "path": resolvedManifest.path,
                    "updatedAt": updatedAt,
                    "mode": (manifest["mode"] as? String) ?? "single",
                    "trackCount": tracks.count,
                    "sourceCount": sources.count,
                    "isCloud": entry.isCloud,
                    "cloudStatus": entry.isCloud ? "synced" : "local"
                ]
                if let syncId = cloudMeta?["syncId"] as? String { item["syncId"] = syncId }
                if let rev = cloudMeta?["revision"] { item["revision"] = rev }
                if let dev = cloudMeta?["lastEditedByDevice"] as? String { item["lastEditedByDevice"] = dev }
                if let plat = cloudMeta?["lastEditedByPlatform"] as? String { item["lastEditedByPlatform"] = plat }
                items.append(item)
            } else if entry.isCloud {
                // Detect cloud placeholder manifest (`.project.podcaststudio.icloud`) that hasn't downloaded yet
                let placeholder = url.appendingPathComponent(".project.podcaststudio.icloud")
                if fm.fileExists(atPath: placeholder.path) {
                    try? fm.startDownloadingUbiquitousItem(at: placeholder)
                    let values = try? placeholder.resourceValues(forKeys: [.contentModificationDateKey])
                    let updatedAt = values?.contentModificationDate.map { isoFormatter.string(from: $0) } ?? ""
                    items.append([
                        "name": resolvedDir.lastPathComponent,
                        "directory": resolvedDir.path,
                        "path": resolvedDir.appendingPathComponent("project.podcaststudio").path,
                        "updatedAt": updatedAt,
                        "mode": "single",
                        "trackCount": 0,
                        "sourceCount": 0,
                        "isCloud": true,
                        "cloudStatus": "cloudOnly"
                    ])
                }
            }
        }
        items.sort { ($0["updatedAt"] as? String ?? "") > ($1["updatedAt"] as? String ?? "") }
        return Array(items.prefix(limit))
    }
}
