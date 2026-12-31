import Foundation
#if os(iOS)
import UIKit
#endif

/// Manages device-local source audio copies (especially on iPad) and device-local
/// preprocessed audio caches, completely outside iCloud Drive and excluded from iCloud Backup.
enum LocalMediaVault {
    private static let mapLock = NSLock()

    static var baseDirectory: URL {
        if let override = ProcessInfo.processInfo.environment["TWOOFCOINS_LOCAL_MEDIA_DIR"], !override.isEmpty {
            return URL(fileURLWithPath: override, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL
        }
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return appSupport
            .appendingPathComponent("TwoOfCoinsStudio", isDirectory: true)
            .appendingPathComponent("LocalMedia", isDirectory: true)
    }

    static var processedCacheRoot: URL {
        if let override = ProcessInfo.processInfo.environment["TWOOFCOINS_LOCAL_PROCESSED_DIR"], !override.isEmpty {
            return URL(fileURLWithPath: override, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL
        }
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return appSupport
            .appendingPathComponent("TwoOfCoinsStudio", isDirectory: true)
            .appendingPathComponent("ProcessedCache", isDirectory: true)
    }

    static func sanitizeKey(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        var out = ""
        for scalar in trimmed.unicodeScalars {
            if CharacterSet.alphanumerics.contains(scalar) || scalar == "-" || scalar == "_" {
                out.unicodeScalars.append(scalar)
            } else {
                out.append("_")
            }
        }
        let limited = String(out.prefix(80)).trimmingCharacters(in: CharacterSet(charactersIn: "_"))
        return limited.isEmpty ? "default_project" : limited
    }

    static func projectMediaDirectory(for projectKey: String) -> URL {
        baseDirectory.appendingPathComponent(sanitizeKey(projectKey), isDirectory: true)
    }

    static func processedCacheDirectory(for projectKey: String) -> URL {
        processedCacheRoot.appendingPathComponent(sanitizeKey(projectKey), isDirectory: true)
    }

    static func isInsideVault(_ path: String) -> Bool {
        let std = URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path
        let vaultPrefix = baseDirectory.resolvingSymlinksInPath().standardizedFileURL.path + "/"
        return std.hasPrefix(vaultPrefix)
    }

    private static var mapURL: URL {
        baseDirectory.appendingPathComponent("media-map.json")
    }

    private static func excludeFromBackup(_ url: URL) {
        var mutable = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutable.setResourceValues(values)
    }

    private static func ensureDirectoryExcluded(_ dir: URL) throws {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        excludeFromBackup(dir)
    }

    private static func readMapLocked() -> [String: Any] {
        guard let data = try? Data(contentsOf: mapURL),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return ["version": 1, "projects": [String: Any]()]
        }
        return obj
    }

    private static func writeMapLocked(_ map: [String: Any]) throws {
        try ensureDirectoryExcluded(baseDirectory)
        let data = try JSONSerialization.data(withJSONObject: map, options: [.prettyPrinted, .sortedKeys])
        try data.write(to: mapURL, options: .atomic)
        excludeFromBackup(mapURL)
    }

    static func rememberCanonicalSources(from sources: [[String: Any]], projectKey: String) {
        let key = sanitizeKey(projectKey)
        mapLock.lock()
        defer { mapLock.unlock() }
        var map = readMapLocked()
        var projects = (map["projects"] as? [String: [String: Any]]) ?? [:]
        var projEntry = projects[key] ?? ["sources": [String: [String: Any]]()]
        var srcMap = (projEntry["sources"] as? [String: [String: Any]]) ?? [:]
        var changed = false

        for src in sources {
            guard let sid = src["id"] as? String, !sid.isEmpty else { continue }
            let rawPath = (src["canonicalPath"] as? String) ?? (src["path"] as? String)
            guard let rawPath, !rawPath.isEmpty, !isInsideVault(rawPath) else { continue }
            var rec = srcMap[sid] ?? [:]
            if rec["canonicalPath"] as? String != rawPath {
                rec["canonicalPath"] = rawPath
                changed = true
            }
            if let rel = (src["canonicalRelativePath"] as? String) ?? (src["relativePath"] as? String), !rel.isEmpty {
                if rec["canonicalRelativePath"] as? String != rel {
                    rec["canonicalRelativePath"] = rel
                    changed = true
                }
            }
            if let fs = src["fileSize"] { rec["fileSize"] = fs }
            if let mod = src["modifiedAt"] { rec["modifiedAt"] = mod }
            if let name = src["name"] as? String, !name.isEmpty { rec["name"] = name }
            srcMap[sid] = rec
        }

        if changed {
            projEntry["sources"] = srcMap
            projects[key] = projEntry
            map["projects"] = projects
            try? writeMapLocked(map)
        }
    }

    static func canonicalSources(for projectKey: String) -> [String: [String: Any]] {
        let key = sanitizeKey(projectKey)
        mapLock.lock()
        defer { mapLock.unlock() }
        let map = readMapLocked()
        let projects = map["projects"] as? [String: [String: Any]]
        let srcMap = (projects?[key]?["sources"] as? [String: [String: Any]]) ?? [:]
        var result = [String: [String: Any]]()
        for (sid, rec) in srcMap {
            if let cPath = rec["canonicalPath"] as? String, !cPath.isEmpty {
                var entry: [String: Any] = ["path": cPath]
                if let rel = rec["canonicalRelativePath"] as? String, !rel.isEmpty { entry["relativePath"] = rel }
                if let fs = rec["fileSize"] { entry["fileSize"] = fs }
                if let mod = rec["modifiedAt"] { entry["modifiedAt"] = mod }
                result[sid] = entry
            }
        }
        return result
    }

    static func localSourcePaths(for projectKey: String) -> [String: String] {
        let key = sanitizeKey(projectKey)
        let fm = FileManager.default
        mapLock.lock()
        let map = readMapLocked()
        let projects = map["projects"] as? [String: [String: Any]]
        let srcMap = (projects?[key]?["sources"] as? [String: [String: Any]]) ?? [:]
        mapLock.unlock()

        var out = [String: String]()
        for (sid, rec) in srcMap {
            if let rel = rec["localRelativePath"] as? String, !rel.isEmpty {
                let url = baseDirectory.appendingPathComponent(rel)
                if fm.fileExists(atPath: url.path) {
                    out[sid] = url.path
                }
            }
        }
        return out
    }

    /// Returns remembered per-Mac external source paths (outside LocalMediaVault) that exist on this Mac.
    static func externalSourcePaths(for projectKey: String) -> [String: String] {
        let key = sanitizeKey(projectKey)
        let fm = FileManager.default
        mapLock.lock()
        let map = readMapLocked()
        let projects = map["projects"] as? [String: [String: Any]]
        let srcMap = (projects?[key]?["sources"] as? [String: [String: Any]]) ?? [:]
        mapLock.unlock()

        var out = [String: String]()
        for (sid, rec) in srcMap {
            if let ext = rec["localExternalPath"] as? String, !ext.isEmpty, fm.fileExists(atPath: ext) {
                out[sid] = ext
            }
        }
        return out
    }

    /// Remembers a device-local external audio file path (e.g. on a second Mac with a different
    /// username or folder layout) without copying the file or overwriting the shared manifest path.
    static func recordExternalSourcePath(
        sourceId: String,
        localPath: String,
        projectKey: String,
        canonicalPath: String? = nil,
        canonicalRelativePath: String? = nil
    ) {
        let trimmed = localPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sourceId.isEmpty, !trimmed.isEmpty, !isInsideVault(trimmed) else { return }
        let stdLocal = URL(fileURLWithPath: trimmed).resolvingSymlinksInPath().standardizedFileURL.path
        let key = sanitizeKey(projectKey)

        mapLock.lock()
        defer { mapLock.unlock() }
        var map = readMapLocked()
        var projects = (map["projects"] as? [String: [String: Any]]) ?? [:]
        var projEntry = projects[key] ?? ["sources": [String: [String: Any]]()]
        var srcMap = (projEntry["sources"] as? [String: [String: Any]]) ?? [:]
        var rec = srcMap[sourceId] ?? [:]
        var changed = false
        if rec["localExternalPath"] as? String != stdLocal {
            rec["localExternalPath"] = stdLocal
            rec["updatedAt"] = ProjectStore.nowISO()
            changed = true
        }
        if let canonicalPath, !canonicalPath.isEmpty, !isInsideVault(canonicalPath),
           (rec["canonicalPath"] as? String)?.isEmpty != false {
            rec["canonicalPath"] = canonicalPath
            changed = true
        }
        if let canonicalRelativePath, !canonicalRelativePath.isEmpty,
           (rec["canonicalRelativePath"] as? String)?.isEmpty != false {
            rec["canonicalRelativePath"] = canonicalRelativePath
            changed = true
        }
        if changed {
            srcMap[sourceId] = rec
            projEntry["sources"] = srcMap
            projects[key] = projEntry
            map["projects"] = projects
            try? writeMapLocked(map)
        }
    }

    /// Batch-records valid on-disk source paths for this Mac so switching between multiple Macs
    /// on a shared iCloud Drive folder never ping-pongs paths or prompts to relocate audio twice.
    static func recordExternalSourcePaths(from sources: [[String: Any]], projectKey: String) {
        let key = sanitizeKey(projectKey)
        let fm = FileManager.default
        mapLock.lock()
        defer { mapLock.unlock() }
        var map = readMapLocked()
        var projects = (map["projects"] as? [String: [String: Any]]) ?? [:]
        var projEntry = projects[key] ?? ["sources": [String: [String: Any]]()]
        var srcMap = (projEntry["sources"] as? [String: [String: Any]]) ?? [:]
        var changed = false

        for src in sources {
            guard let sid = src["id"] as? String, !sid.isEmpty,
                  let runtimePath = src["path"] as? String, !runtimePath.isEmpty,
                  !isInsideVault(runtimePath), fm.fileExists(atPath: runtimePath) else { continue }
            let stdLocal = URL(fileURLWithPath: runtimePath).resolvingSymlinksInPath().standardizedFileURL.path
            var rec = srcMap[sid] ?? [:]
            if rec["localExternalPath"] as? String != stdLocal {
                rec["localExternalPath"] = stdLocal
                rec["updatedAt"] = ProjectStore.nowISO()
                changed = true
            }
            if (rec["canonicalPath"] as? String)?.isEmpty != false {
                let cPath = (src["canonicalPath"] as? String) ?? runtimePath
                if !cPath.isEmpty && !isInsideVault(cPath) {
                    rec["canonicalPath"] = cPath
                    changed = true
                }
            }
            if (rec["canonicalRelativePath"] as? String)?.isEmpty != false,
               let cRel = (src["canonicalRelativePath"] as? String) ?? (src["relativePath"] as? String),
               !cRel.isEmpty {
                rec["canonicalRelativePath"] = cRel
                changed = true
            }
            srcMap[sid] = rec
        }

        if changed {
            projEntry["sources"] = srcMap
            projects[key] = projEntry
            map["projects"] = projects
            try? writeMapLocked(map)
        }
    }

    static func recordLocalSource(sourceId: String, localURL: URL, projectKey: String, canonicalPath: String? = nil, canonicalRelativePath: String? = nil) throws {
        let key = sanitizeKey(projectKey)
        let stdBase = baseDirectory.resolvingSymlinksInPath().standardizedFileURL.path + "/"
        let stdLocal = localURL.resolvingSymlinksInPath().standardizedFileURL.path
        guard stdLocal.hasPrefix(stdBase) else {
            throw StudioError.message("Local source copy must reside inside the app's local media vault.")
        }
        let rel = String(stdLocal.dropFirst(stdBase.count))
        let attrs = try? FileManager.default.attributesOfItem(atPath: localURL.path)
        let size = (attrs?[.size] as? NSNumber)?.int64Value ?? 0

        mapLock.lock()
        defer { mapLock.unlock() }
        var map = readMapLocked()
        var projects = (map["projects"] as? [String: [String: Any]]) ?? [:]
        var projEntry = projects[key] ?? ["sources": [String: [String: Any]]()]
        var srcMap = (projEntry["sources"] as? [String: [String: Any]]) ?? [:]
        var rec = srcMap[sourceId] ?? [:]
        rec["localRelativePath"] = rel
        rec["fileName"] = localURL.lastPathComponent
        rec["localSize"] = size
        rec["copiedAt"] = ProjectStore.nowISO()
        if let canonicalPath, !canonicalPath.isEmpty, !isInsideVault(canonicalPath) {
            rec["canonicalPath"] = canonicalPath
        }
        if let canonicalRelativePath, !canonicalRelativePath.isEmpty {
            rec["canonicalRelativePath"] = canonicalRelativePath
        }
        srcMap[sourceId] = rec
        projEntry["sources"] = srcMap
        projects[key] = projEntry
        map["projects"] = projects
        try writeMapLocked(map)
    }

    private static func safeFileName(_ raw: String) -> String {
        let cleaned = raw
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: ":", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? "audio.wav" : cleaned
    }

    private static func copyFileAtomically(from src: URL, to dst: URL) throws -> Int64 {
        let fm = FileManager.default
        try ensureDirectoryExcluded(dst.deletingLastPathComponent())
        let stdSrc = src.resolvingSymlinksInPath().standardizedFileURL
        let stdDst = dst.resolvingSymlinksInPath().standardizedFileURL
        if stdSrc.path == stdDst.path {
            excludeFromBackup(dst)
            return (try? fm.attributesOfItem(atPath: dst.path)[.size] as? NSNumber)?.int64Value ?? 0
        }
        // Skip copy if identical size already exists at destination
        let srcSize = (try? fm.attributesOfItem(atPath: src.path)[.size] as? NSNumber)?.int64Value ?? -1
        if fm.fileExists(atPath: dst.path),
           let dstSize = (try? fm.attributesOfItem(atPath: dst.path)[.size] as? NSNumber)?.int64Value,
           srcSize > 0 && dstSize == srcSize {
            excludeFromBackup(dst)
            return dstSize
        }
        let temp = dst.deletingLastPathComponent().appendingPathComponent(".\(UUID().uuidString).tmp")
        defer { try? fm.removeItem(at: temp) }
        try fm.copyItem(at: src, to: temp)
        if fm.fileExists(atPath: dst.path) {
            _ = try fm.replaceItemAt(dst, withItemAt: temp)
        } else {
            try fm.moveItem(at: temp, to: dst)
        }
        excludeFromBackup(dst)
        return (try? fm.attributesOfItem(atPath: dst.path)[.size] as? NSNumber)?.int64Value ?? max(0, srcSize)
    }

    /// Copies a newly imported audio file into the local media vault so iPad retains
    /// permanent offline access after temporary document-picker permissions expire.
    static func copyImportedAudioToLocalVault(url: URL, projectKey: String) throws -> URL {
        let started = url.startAccessingSecurityScopedResource()
        defer { if started { url.stopAccessingSecurityScopedResource() } }
        let dir = projectMediaDirectory(for: projectKey)
        try ensureDirectoryExcluded(dir)
        let baseName = safeFileName(url.lastPathComponent)
        let fm = FileManager.default
        let srcSize = (try? fm.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value ?? -1
        var candidate = dir.appendingPathComponent(baseName)
        if fm.fileExists(atPath: candidate.path) {
            let existingSize = (try? fm.attributesOfItem(atPath: candidate.path)[.size] as? NSNumber)?.int64Value ?? -2
            if srcSize > 0 && existingSize == srcSize {
                excludeFromBackup(candidate)
                return candidate
            }
            let stem = candidate.deletingPathExtension().lastPathComponent
            let ext = candidate.pathExtension
            var idx = 2
            while fm.fileExists(atPath: candidate.path) {
                let nextName = ext.isEmpty ? "\(stem)_\(idx)" : "\(stem)_\(idx).\(ext)"
                candidate = dir.appendingPathComponent(nextName)
                idx += 1
            }
        }
        _ = try copyFileAtomically(from: url, to: candidate)
        return candidate
    }

    /// Allocates a unique backup-excluded WAV path inside the project's local media vault
    /// for a new direct recording on iPad.
    static func allocateRecordingURL(projectKey: String, preferredStem: String? = nil, date: Date = Date()) throws -> URL {
        let dir = projectMediaDirectory(for: projectKey)
        try ensureDirectoryExcluded(dir)
        let stem: String
        if let raw = preferredStem?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            let cleaned = safeFileName(raw).replacingOccurrences(of: ".wav", with: "", options: .caseInsensitive)
            stem = cleaned.isEmpty ? "Recording" : cleaned
        } else {
            let fmt = DateFormatter()
            fmt.locale = Locale(identifier: "en_US_POSIX")
            fmt.dateFormat = "yyyy-MM-dd HH-mm-ss"
            stem = "Recording \(fmt.string(from: date))"
        }
        let fm = FileManager.default
        var candidate = dir.appendingPathComponent("\(stem).wav")
        var idx = 2
        while fm.fileExists(atPath: candidate.path) {
            candidate = dir.appendingPathComponent("\(stem) (\(idx)).wav")
            idx += 1
        }
        return candidate
    }

    /// Matches user-selected audio files/folders to project sources and copies them into
    /// the device-local media vault (deduplicating split-stereo L/R sources to one file copy).
    static func copySourcesToLocalVault(
        sources: [[String: Any]],
        selectedURLs: [URL],
        projectKey: String,
        projectDirectory: URL? = nil,
        progress: ((String, Double) -> Void)? = nil
    ) throws -> [String: Any] {
        var accessed = [URL]()
        for url in selectedURLs {
            if url.startAccessingSecurityScopedResource() {
                accessed.append(url)
            }
        }
        defer {
            for url in accessed { url.stopAccessingSecurityScopedResource() }
        }

        let fm = FileManager.default
        var candidateFiles = [URL]()
        var seenFilePaths = Set<String>()
        func addFile(_ u: URL) {
            let std = u.resolvingSymlinksInPath().standardizedFileURL
            if seenFilePaths.insert(std.path).inserted {
                candidateFiles.append(u)
            }
        }
        for url in selectedURLs {
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: url.path, isDirectory: &isDir) else { continue }
            if !isDir.boolValue {
                addFile(url)
            } else if let enumerator = fm.enumerator(
                at: url,
                includingPropertiesForKeys: [.isDirectoryKey],
                options: [.skipsHiddenFiles]
            ) {
                var count = 0
                for case let item as URL in enumerator {
                    count += 1
                    if count > 2000 { break }
                    let vals = try? item.resourceValues(forKeys: [.isDirectoryKey])
                    if vals?.isDirectory != true {
                        addFile(item)
                    }
                }
            }
        }

        let existingLocal = localSourcePaths(for: projectKey)
        let missingSources = sources.filter { src in
            guard let sid = src["id"] as? String else { return false }
            if let lp = existingLocal[sid], fm.fileExists(atPath: lp) { return false }
            if let p = src["path"] as? String, fm.fileExists(atPath: p) { return false }
            return true
        }
        let missingUniqueBaseNames: Set<String> = Set(missingSources.compactMap { src in
            let raw = (src["canonicalPath"] as? String) ?? (src["path"] as? String) ?? (src["name"] as? String) ?? ""
            let base = URL(fileURLWithPath: raw).lastPathComponent
            return base.isEmpty ? nil : base.precomposedStringWithCanonicalMapping
        })
        let allMissingShareSingleFile = !missingSources.isEmpty && (missingSources.count == 1 || missingUniqueBaseNames.count == 1)

        let vaultDir = projectMediaDirectory(for: projectKey)
        try ensureDirectoryExcluded(vaultDir)

        var copiedByPickedPath = [String: URL]()
        var resolvedById = [String: [String: Any]]()
        var copiedCount = 0
        var copiedBytes: Int64 = 0
        var remainingMissing = [String]()
        var remainingMissingIds = [String]()

        for (index, src) in sources.enumerated() {
            guard let sid = src["id"] as? String else { continue }
            if let lp = existingLocal[sid], fm.fileExists(atPath: lp) {
                continue
            }
            let expectedSize = (src["fileSize"] as? NSNumber)?.int64Value
            let canonicalPath = (src["canonicalPath"] as? String) ?? (src["path"] as? String)
            let canonicalRelPath = (src["canonicalRelativePath"] as? String) ?? (src["relativePath"] as? String)
            let rawBaseName = canonicalPath.map { URL(fileURLWithPath: $0).lastPathComponent } ?? ""
            let displayName = (src["name"] as? String) ?? ""
            let targetName = (src["channelIndex"] != nil && !rawBaseName.isEmpty) ? rawBaseName : (!displayName.isEmpty ? displayName : rawBaseName)
            let targetNFC = targetName.precomposedStringWithCanonicalMapping
            let altNFC = rawBaseName.precomposedStringWithCanonicalMapping

            var matchedURL: URL?
            var fallbackURL: URL?
            for f in candidateFiles {
                let fNFC = f.lastPathComponent.precomposedStringWithCanonicalMapping
                if fNFC == targetNFC || (!altNFC.isEmpty && fNFC == altNFC) {
                    let size = (try? fm.attributesOfItem(atPath: f.path)[.size] as? NSNumber)?.int64Value
                    if expectedSize == nil || size == expectedSize {
                        matchedURL = f
                        break
                    }
                    if fallbackURL == nil { fallbackURL = f }
                }
            }
            if matchedURL == nil, let fallbackURL {
                matchedURL = fallbackURL
            }
            if matchedURL == nil, allMissingShareSingleFile, candidateFiles.count == 1 {
                matchedURL = candidateFiles[0]
            }

            guard let picked = matchedURL else {
                remainingMissing.append(canonicalPath ?? targetName)
                remainingMissingIds.append(sid)
                continue
            }

            let pickedStdPath = picked.resolvingSymlinksInPath().standardizedFileURL.path
            let localDst: URL
            if let alreadyCopied = copiedByPickedPath[pickedStdPath] {
                localDst = alreadyCopied
            } else {
                progress?(picked.lastPathComponent, Double(index) / Double(max(1, sources.count)))
                let dstName = safeFileName(picked.lastPathComponent)
                let dst = vaultDir.appendingPathComponent(dstName)
                let bytes = try copyFileAtomically(from: picked, to: dst)
                copiedByPickedPath[pickedStdPath] = dst
                copiedCount += 1
                copiedBytes += bytes
                localDst = dst
            }

            try recordLocalSource(
                sourceId: sid,
                localURL: localDst,
                projectKey: projectKey,
                canonicalPath: canonicalPath,
                canonicalRelativePath: canonicalRelPath
            )

            var entry: [String: Any] = [
                "path": localDst.path,
                "localCopyCached": true
            ]
            if let canonicalPath, !canonicalPath.isEmpty, !isInsideVault(canonicalPath) {
                entry["canonicalPath"] = canonicalPath
            }
            if let canonicalRelPath, !canonicalRelPath.isEmpty {
                entry["canonicalRelativePath"] = canonicalRelPath
            }
            if let attrs = try? fm.attributesOfItem(atPath: localDst.path) {
                if let size = attrs[.size] as? NSNumber { entry["fileSize"] = size }
                if let mdate = attrs[.modificationDate] as? Date { entry["modifiedAt"] = ISO8601DateFormatter().string(from: mdate) }
            }

            // Ensure waveform peaks exist if missing
            let existingPeaks = src["peaks"] as? [Any]
            if existingPeaks == nil || existingPeaks!.isEmpty {
                let channelIndex = (src["channelIndex"] as? NSNumber)?.intValue
                if let dir = projectDirectory,
                   let compact = ProjectStore.readCompactPeaks(at: dir.appendingPathComponent("cache/peaks/\(sid).u16")),
                   !compact.isEmpty {
                    entry["peaks"] = compact.map { Double($0) }
                } else if let inspected = try? AudioEngine.inspect(url: localDst, channelIndex: channelIndex),
                          let regenerated = inspected["peaks"] as? [Any], !regenerated.isEmpty {
                    entry["peaks"] = regenerated
                    if let dir = projectDirectory {
                        let pU16 = dir.appendingPathComponent("cache/peaks/\(sid).u16")
                        try? ProjectStore.writeCompactPeaks(regenerated, to: pU16, coordinated: true)
                    }
                }
            }
            resolvedById[sid] = entry
        }
        progress?("", 1.0)

        let updatedSources: [[String: Any]] = sources.map { src in
            guard let sid = src["id"] as? String, let patch = resolvedById[sid] else { return src }
            var copy = src
            for (k, v) in patch { copy[k] = v }
            return copy
        }

        return [
            "resolved": resolvedById,
            "relinkedCount": resolvedById.count,
            "copiedCount": copiedCount,
            "copiedBytes": copiedBytes,
            "remainingMissing": remainingMissing,
            "remainingMissingIds": remainingMissingIds,
            "localMedia": mediaStatus(for: updatedSources, projectKey: projectKey)
        ]
    }

    static func mediaStatus(for sources: [[String: Any]], projectKey: String) -> [String: Any] {
        let fm = FileManager.default
        let localPaths = localSourcePaths(for: projectKey)
        var items = [[String: Any]]()
        var cachedCount = 0
        var seenLocalPaths = Set<String>()
        var totalLocalBytes: Int64 = 0

        for src in sources {
            guard let sid = src["id"] as? String else { continue }
            let canonicalPath = (src["canonicalPath"] as? String) ?? (src["path"] as? String) ?? ""
            let rawBase = URL(fileURLWithPath: canonicalPath).lastPathComponent
            let name = (src["name"] as? String) ?? rawBase
            let fileName = (src["channelIndex"] != nil && !rawBase.isEmpty) ? rawBase : (!rawBase.isEmpty ? rawBase : name)
            let expectedBytes = (src["fileSize"] as? NSNumber)?.int64Value ?? 0

            let localPath: String?
            if let mapped = localPaths[sid], fm.fileExists(atPath: mapped) {
                localPath = mapped
            } else if let current = src["path"] as? String, fm.fileExists(atPath: current) {
                localPath = current
            } else {
                localPath = nil
            }
            let cached = localPath != nil
            var localBytes: Int64 = 0
            if let localPath {
                cachedCount += 1
                localBytes = (try? fm.attributesOfItem(atPath: localPath)[.size] as? NSNumber)?.int64Value ?? 0
                let std = URL(fileURLWithPath: localPath).resolvingSymlinksInPath().standardizedFileURL.path
                if seenLocalPaths.insert(std).inserted {
                    totalLocalBytes += localBytes
                }
            }
            var item: [String: Any] = [
                "id": sid,
                "name": name,
                "fileName": fileName,
                "expectedBytes": expectedBytes,
                "localBytes": localBytes,
                "cached": cached
            ]
            if let localPath { item["localPath"] = localPath }
            if let ch = src["channelIndex"] { item["channelIndex"] = ch }
            items.append(item)
        }

        return [
            "projectKey": sanitizeKey(projectKey),
            "cachedCount": cachedCount,
            "totalCount": items.count,
            "totalLocalBytes": totalLocalBytes,
            "allCached": items.isEmpty || cachedCount == items.count,
            "sources": items
        ]
    }

    static func aliasLocalSources(from oldProjectKey: String, to newProjectKey: String) {
        let oldKey = sanitizeKey(oldProjectKey)
        let newKey = sanitizeKey(newProjectKey)
        guard !oldKey.isEmpty, !newKey.isEmpty, oldKey != newKey else { return }
        mapLock.lock()
        defer { mapLock.unlock() }
        var map = readMapLocked()
        var projects = (map["projects"] as? [String: [String: Any]]) ?? [:]
        guard let oldEntry = projects[oldKey],
              let oldSources = oldEntry["sources"] as? [String: [String: Any]],
              !oldSources.isEmpty else { return }
        var newEntry = projects[newKey] ?? ["sources": [String: [String: Any]]()]
        var newSources = (newEntry["sources"] as? [String: [String: Any]]) ?? [:]
        var changed = false
        for (sid, oldRec) in oldSources {
            var merged = newSources[sid] ?? [:]
            for (k, v) in oldRec where merged[k] == nil {
                merged[k] = v
                changed = true
            }
            newSources[sid] = merged
        }
        if changed {
            newEntry["sources"] = newSources
            projects[newKey] = newEntry
            map["projects"] = projects
            try? writeMapLocked(map)
        }
    }

    static func removeLocalCopies(for projectKey: String) throws -> Int64 {
        let key = sanitizeKey(projectKey)
        let fm = FileManager.default
        let dir = projectMediaDirectory(for: key)
        var freed: Int64 = 0
        if let enumerator = fm.enumerator(at: dir, includingPropertiesForKeys: [.fileSizeKey]) {
            for case let file as URL in enumerator {
                if let size = (try? file.resourceValues(forKeys: [.fileSizeKey]))?.fileSize {
                    freed += Int64(size)
                }
            }
        }
        if fm.fileExists(atPath: dir.path) {
            try fm.removeItem(at: dir)
        }
        mapLock.lock()
        defer { mapLock.unlock() }
        var map = readMapLocked()
        var projects = (map["projects"] as? [String: [String: Any]]) ?? [:]
        if var projEntry = projects[key], var srcMap = projEntry["sources"] as? [String: [String: Any]] {
            // Preserve canonical Mac paths so future saves still won't clobber them!
            for (sid, var rec) in srcMap {
                rec.removeValue(forKey: "localRelativePath")
                rec.removeValue(forKey: "localSize")
                rec.removeValue(forKey: "copiedAt")
                srcMap[sid] = rec
            }
            projEntry["sources"] = srcMap
            projects[key] = projEntry
            map["projects"] = projects
            try? writeMapLocked(map)
        }
        return freed
    }
}

/// Coordinates Mac ↔ iPad edit syncing over iCloud Drive (ubiquity container or linked iCloud Drive folder)
/// while keeping raw source recordings and large processed WAV caches strictly device-local.
enum CloudSyncManager {
    static let defaultContainerIdentifier = "iCloud.com.twoofcoins.studio"
    static let fallbackDriveFolderName = "Two Of Coins Studio"
    static let projectsSubpath = "projects"

    private static let deviceIdDefaultsKey = "studio.cloudSync.deviceId"
    private static let customFolderBookmarkKey = "studio.cloudSync.customFolderBookmark"
    private static let customFolderPathKey = "studio.cloudSync.customFolderPath"
    private static let externalFolderBookmarksKey = "studio.cloudSync.externalFolderBookmarks"
    private static let rootLock = NSLock()
    private static var cachedUbiquityContainerURL: URL?
    private static var didProbeUbiquityContainer = false
    private static var activeSecurityScopedRoot: URL?
    private static var activeExternalSecurityScopedURLs: [String: URL] = [:]

    struct RootInfo {
        let rootURL: URL?
        let projectsURL: URL?
        let mode: String
        let available: Bool
        let displayPath: String
        let containerId: String

        var dictionary: [String: Any] {
            [
                "available": available,
                "mode": mode,
                "displayPath": displayPath,
                "rootPath": rootURL?.path ?? "",
                "projectsPath": projectsURL?.path ?? "",
                "containerId": containerId,
                "deviceName": CloudSyncManager.deviceName,
                "platform": CloudSyncManager.platformName
            ]
        }
    }

    static var deviceId: String {
        if let existing = UserDefaults.standard.string(forKey: deviceIdDefaultsKey), !existing.isEmpty {
            return existing
        }
        let id = UUID().uuidString
        UserDefaults.standard.set(id, forKey: deviceIdDefaultsKey)
        return id
    }

    static var platformName: String {
        #if os(iOS)
        return "iPadOS"
        #else
        return "macOS"
        #endif
    }

    private static var cachedDeviceName: String = {
        #if os(iOS)
        if Thread.isMainThread {
            return MainActor.assumeIsolated { UIDevice.current.name }
        }
        return "iPad"
        #else
        return Host.current().localizedName ?? ProcessInfo.processInfo.hostName
        #endif
    }()

    static var deviceName: String {
        #if os(iOS)
        if Thread.isMainThread {
            let name = MainActor.assumeIsolated { UIDevice.current.name }
            if !name.isEmpty { cachedDeviceName = name }
        }
        return cachedDeviceName
        #else
        return cachedDeviceName
        #endif
    }

    static func warmDeviceNameOnMainThread() {
        #if os(iOS)
        if Thread.isMainThread {
            cachedDeviceName = MainActor.assumeIsolated { UIDevice.current.name }
        }
        #endif
    }

    static func invalidateCachedRoot() {
        rootLock.lock()
        didProbeUbiquityContainer = false
        cachedUbiquityContainerURL = nil
        rootLock.unlock()
    }

    private static func createBookmarkData(for url: URL) throws -> Data {
        #if os(iOS)
        // Prefer standard bookmark options on iOS so File Provider / iCloud Drive folders
        // preserve security-scoped access reliably across app launches; fall back to minimalBookmark.
        if let standard = try? url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil) {
            return standard
        }
        return try url.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
        #else
        if let scoped = try? url.bookmarkData(options: .withSecurityScope, includingResourceValuesForKeys: nil, relativeTo: nil) {
            return scoped
        }
        return try url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
        #endif
    }

    static func rememberExternalFolderBookmark(url: URL) {
        let stdPath = url.resolvingSymlinksInPath().standardizedFileURL.path
        guard !stdPath.isEmpty else { return }
        guard let data = try? createBookmarkData(for: url) else { return }
        rootLock.lock()
        var dict = (UserDefaults.standard.dictionary(forKey: externalFolderBookmarksKey) as? [String: Data]) ?? [:]
        dict[stdPath] = data
        if dict.count > 24 {
            let excess = dict.keys.sorted().prefix(dict.count - 24)
            for k in excess { dict.removeValue(forKey: k) }
        }
        UserDefaults.standard.set(dict, forKey: externalFolderBookmarksKey)
        rootLock.unlock()
    }

    /// Attempts to restore security-scoped access for a project directory or its remembered parent folder
    /// (used on iPadOS when reopening projects saved via Save Project As… or opened from Files).
    @discardableResult
    static func startAccessingRememberedFolder(for url: URL) -> URL? {
        let stdPath = url.resolvingSymlinksInPath().standardizedFileURL.path
        rootLock.lock()
        let dict = (UserDefaults.standard.dictionary(forKey: externalFolderBookmarksKey) as? [String: Data]) ?? [:]
        rootLock.unlock()
        guard !dict.isEmpty else { return nil }
        // Match exact path or longest ancestor folder path
        let matchingKey = dict.keys
            .filter { stdPath == $0 || stdPath.hasPrefix($0 + "/") }
            .max(by: { $0.count < $1.count })
        guard let key = matchingKey, let data = dict[key] else { return nil }
        rootLock.lock()
        if let existing = activeExternalSecurityScopedURLs[key] {
            rootLock.unlock()
            return existing
        }
        rootLock.unlock()
        var stale = false
        #if os(macOS)
        let resolvedOpt = (try? URL(resolvingBookmarkData: data, options: .withSecurityScope, relativeTo: nil, bookmarkDataIsStale: &stale))
            ?? (try? URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale))
        #else
        let resolvedOpt = try? URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
        #endif
        guard let resolved = resolvedOpt else {
            return nil
        }
        if resolved.startAccessingSecurityScopedResource() {
            rootLock.lock()
            activeExternalSecurityScopedURLs[key] = resolved
            rootLock.unlock()
            if stale, let fresh = try? createBookmarkData(for: resolved) {
                rootLock.lock()
                var updated = (UserDefaults.standard.dictionary(forKey: externalFolderBookmarksKey) as? [String: Data]) ?? [:]
                updated[key] = fresh
                UserDefaults.standard.set(updated, forKey: externalFolderBookmarksKey)
                rootLock.unlock()
            }
            return resolved
        }
        return nil
    }

    static func linkCustomFolder(url: URL) throws -> RootInfo {
        let started = url.startAccessingSecurityScopedResource()
        let bookmark = try createBookmarkData(for: url)
        UserDefaults.standard.set(bookmark, forKey: customFolderBookmarkKey)
        UserDefaults.standard.set(url.path, forKey: customFolderPathKey)
        // Hold the live picked URL as the active security-scoped root when access was granted,
        // avoiding a stop/re-start gap on iOS File Provider URLs.
        rootLock.lock()
        if started {
            if activeSecurityScopedRoot?.path != url.path {
                activeSecurityScopedRoot?.stopAccessingSecurityScopedResource()
            }
            activeSecurityScopedRoot = url
        }
        didProbeUbiquityContainer = false
        cachedUbiquityContainerURL = nil
        rootLock.unlock()

        let info = resolveCloudRoot()
        let isSingleProjectDir = ProjectStore.isProjectDirectory(url)
            || FileManager.default.fileExists(atPath: url.appendingPathComponent(".project.podcaststudio.icloud").path)
        if !isSingleProjectDir, let projectsURL = info.projectsURL {
            var coordErr: NSError?
            let coordinator = NSFileCoordinator(filePresenter: nil)
            coordinator.coordinate(writingItemAt: projectsURL, options: .forMerging, error: &coordErr) { targetURL in
                try? FileManager.default.createDirectory(at: targetURL, withIntermediateDirectories: true)
            }
            if !FileManager.default.fileExists(atPath: projectsURL.path) {
                try? FileManager.default.createDirectory(at: projectsURL, withIntermediateDirectories: true)
            }
        }
        return info
    }

    static func unlinkCustomFolder() -> RootInfo {
        rootLock.lock()
        if let prev = activeSecurityScopedRoot {
            prev.stopAccessingSecurityScopedResource()
            activeSecurityScopedRoot = nil
        }
        rootLock.unlock()
        UserDefaults.standard.removeObject(forKey: customFolderBookmarkKey)
        UserDefaults.standard.removeObject(forKey: customFolderPathKey)
        invalidateCachedRoot()
        return resolveCloudRoot()
    }

    private static func resolveCustomBookmarkURL() -> URL? {
        guard let data = UserDefaults.standard.data(forKey: customFolderBookmarkKey) else { return nil }
        var stale = false
        #if os(iOS)
        guard let url = try? URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale) else {
            rootLock.lock()
            let fallback = activeSecurityScopedRoot
            rootLock.unlock()
            return fallback
        }
        #else
        let resolvedCustom = (try? URL(resolvingBookmarkData: data, options: .withSecurityScope, relativeTo: nil, bookmarkDataIsStale: &stale))
            ?? (try? URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale))
        guard let url = resolvedCustom else {
            if let path = UserDefaults.standard.string(forKey: customFolderPathKey), !path.isEmpty {
                return URL(fileURLWithPath: path, isDirectory: true)
            }
            return nil
        }
        #endif
        rootLock.lock()
        if activeSecurityScopedRoot?.path != url.path {
            activeSecurityScopedRoot?.stopAccessingSecurityScopedResource()
            if url.startAccessingSecurityScopedResource() {
                activeSecurityScopedRoot = url
            }
        }
        rootLock.unlock()
        if stale {
            if let fresh = try? createBookmarkData(for: url) {
                UserDefaults.standard.set(fresh, forKey: customFolderBookmarkKey)
            }
        }
        return url
    }

    private static func probeUbiquityDocumentsURL() -> URL? {
        rootLock.lock()
        if didProbeUbiquityContainer {
            let cached = cachedUbiquityContainerURL
            rootLock.unlock()
            return cached
        }
        rootLock.unlock()
        let url = FileManager.default
            .url(forUbiquityContainerIdentifier: defaultContainerIdentifier)?
            .appendingPathComponent("Documents", isDirectory: true)
        rootLock.lock()
        cachedUbiquityContainerURL = url
        didProbeUbiquityContainer = true
        rootLock.unlock()
        return url
    }

    /// Resolves the projects directory inside a user-linked folder, supporting a parent sync
    /// folder (containing `projects/`), a `projects/` or projects-list folder, or a single project folder.
    static func projectsDirectory(for customRoot: URL) -> URL {
        let fm = FileManager.default
        if customRoot.lastPathComponent.lowercased() == projectsSubpath {
            return customRoot
        }
        if ProjectStore.findManifest(in: customRoot) != nil
            || fm.fileExists(atPath: customRoot.appendingPathComponent(".project.podcaststudio.icloud").path) {
            return customRoot
        }
        let nested = customRoot.appendingPathComponent(projectsSubpath, isDirectory: true)
        var nestedIsDir: ObjCBool = false
        if fm.fileExists(atPath: nested.path, isDirectory: &nestedIsDir), nestedIsDir.boolValue {
            return nested
        }
        if let children = try? fm.contentsOfDirectory(
            at: customRoot,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) {
            for child in children {
                let isDir = (try? child.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true
                if isDir && (ProjectStore.findManifest(in: child) != nil
                    || fm.fileExists(atPath: child.appendingPathComponent(".project.podcaststudio.icloud").path)) {
                    return customRoot
                }
            }
        }
        return nested
    }

    static func resolveCloudRoot() -> RootInfo {
        let fm = FileManager.default

        // 1. Explicit env override (used in automated tests and custom setups)
        if let override = ProcessInfo.processInfo.environment["TWOOFCOINS_ICLOUD_DIR"], !override.isEmpty {
            let root = URL(fileURLWithPath: override, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL
            let projects = root.appendingPathComponent(projectsSubpath, isDirectory: true)
            return RootInfo(
                rootURL: root,
                projectsURL: projects,
                mode: "override",
                available: true,
                displayPath: root.path,
                containerId: defaultContainerIdentifier
            )
        }

        // 2. User-linked custom folder (shared iCloud Drive folder bookmark)
        if let custom = resolveCustomBookmarkURL() {
            let projects = projectsDirectory(for: custom)
            return RootInfo(
                rootURL: custom,
                projectsURL: projects,
                mode: "custom_bookmark",
                available: true,
                displayPath: custom.lastPathComponent,
                containerId: defaultContainerIdentifier
            )
        }

        // 3. Native Apple iCloud ubiquity container (works automatically on signed iPad & Mac builds)
        if let ubiquityDocs = probeUbiquityDocumentsURL() {
            let projects = ubiquityDocs.appendingPathComponent(projectsSubpath, isDirectory: true)
            return RootInfo(
                rootURL: ubiquityDocs,
                projectsURL: projects,
                mode: "ubiquity_container",
                available: true,
                displayPath: "iCloud Drive / Two Of Coins Studio",
                containerId: defaultContainerIdentifier
            )
        }

        #if os(macOS)
        // 4. On unsandboxed/CLI macOS builds, check the live ubiquity container directory managed by bird first
        let mobileDocs = fm.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Mobile Documents", isDirectory: true)
        let containerFolderName = defaultContainerIdentifier.replacingOccurrences(of: ".", with: "~")
        let directContainerDocs = mobileDocs
            .appendingPathComponent(containerFolderName, isDirectory: true)
            .appendingPathComponent("Documents", isDirectory: true)
        var isDir: ObjCBool = false
        if fm.fileExists(atPath: directContainerDocs.path, isDirectory: &isDir), isDir.boolValue {
            let projects = directContainerDocs.appendingPathComponent(projectsSubpath, isDirectory: true)
            return RootInfo(
                rootURL: directContainerDocs,
                projectsURL: projects,
                mode: "ubiquity_container",
                available: true,
                displayPath: "iCloud Drive / Two Of Coins Studio",
                containerId: defaultContainerIdentifier
            )
        }

        // 5. Fallback to standard iCloud Drive folder on macOS when iCloud Drive is mounted
        let cloudDocs = mobileDocs.appendingPathComponent("com~apple~CloudDocs", isDirectory: true)
        var cloudDocsIsDir: ObjCBool = false
        if fm.fileExists(atPath: cloudDocs.path, isDirectory: &cloudDocsIsDir), cloudDocsIsDir.boolValue {
            let folder = cloudDocs.appendingPathComponent(fallbackDriveFolderName, isDirectory: true)
            let projects = folder.appendingPathComponent(projectsSubpath, isDirectory: true)
            return RootInfo(
                rootURL: folder,
                projectsURL: projects,
                mode: "icloud_drive_folder",
                available: true,
                displayPath: "iCloud Drive / \(fallbackDriveFolderName)",
                containerId: defaultContainerIdentifier
            )
        }
        return RootInfo(
            rootURL: nil,
            projectsURL: nil,
            mode: "unavailable",
            available: false,
            displayPath: "",
            containerId: defaultContainerIdentifier
        )
        #else
        // On iPad Simulator or signed-out iPad, provide a graceful local fallback so the app remains usable
        #if targetEnvironment(simulator)
        let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first ?? fm.temporaryDirectory
        let fallbackRoot = docs.appendingPathComponent("TwoOfCoinsCloudLocal", isDirectory: true)
        let projects = fallbackRoot.appendingPathComponent(projectsSubpath, isDirectory: true)
        return RootInfo(
            rootURL: fallbackRoot,
            projectsURL: projects,
            mode: "simulator_local",
            available: true,
            displayPath: "Simulator Local Sync Folder",
            containerId: defaultContainerIdentifier
        )
        #else
        return RootInfo(
            rootURL: nil,
            projectsURL: nil,
            mode: "unavailable",
            available: false,
            displayPath: "",
            containerId: defaultContainerIdentifier
        )
        #endif
        #endif
    }

    static func isInActiveCloudRoot(_ directory: URL, root: RootInfo? = nil) -> Bool {
        let resolvedRoot = root ?? resolveCloudRoot()
        guard resolvedRoot.available else { return false }
        let std = directory.resolvingSymlinksInPath().standardizedFileURL.path
        if let projectsURL = resolvedRoot.projectsURL {
            let prefix = projectsURL.resolvingSymlinksInPath().standardizedFileURL.path
            if std == prefix || std.hasPrefix(prefix + "/") {
                return true
            }
        }
        if let rootURL = resolvedRoot.rootURL, resolvedRoot.mode != "simulator_local" {
            let prefix = rootURL.resolvingSymlinksInPath().standardizedFileURL.path
            if std == prefix || std.hasPrefix(prefix + "/") {
                return true
            }
        }
        return false
    }

    static func displayLocation(for directory: URL?, root: RootInfo? = nil) -> String {
        guard let directory else { return "" }
        let std = directory.resolvingSymlinksInPath().standardizedFileURL.path
        let resolvedRoot = root ?? resolveCloudRoot()

        if let rootURL = resolvedRoot.rootURL, resolvedRoot.available, !resolvedRoot.displayPath.isEmpty {
            let rootStd = rootURL.resolvingSymlinksInPath().standardizedFileURL.path
            if std == rootStd {
                return resolvedRoot.displayPath
            }
            if std.hasPrefix(rootStd + "/") {
                let rel = String(std.dropFirst(rootStd.count + 1))
                return "\(resolvedRoot.displayPath) / \(rel.replacingOccurrences(of: "/", with: " / "))"
            }
        }

        let containerMarker = "/Library/Mobile Documents/\(defaultContainerIdentifier.replacingOccurrences(of: ".", with: "~"))/Documents"
        if let range = std.range(of: containerMarker) {
            let tail = String(std[range.upperBound...]).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            return tail.isEmpty
                ? "iCloud Drive / \(fallbackDriveFolderName)"
                : "iCloud Drive / \(fallbackDriveFolderName) / \(tail.replacingOccurrences(of: "/", with: " / "))"
        }

        let cloudDocsMarker = "/Library/Mobile Documents/com~apple~CloudDocs"
        if let range = std.range(of: cloudDocsMarker) {
            let tail = String(std[range.upperBound...]).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            return tail.isEmpty
                ? "iCloud Drive"
                : "iCloud Drive / \(tail.replacingOccurrences(of: "/", with: " / "))"
        }

        let localBase = ProjectStore.baseDirectory.resolvingSymlinksInPath().standardizedFileURL.path
        if std.hasPrefix(localBase + "/") {
            let rel = String(std.dropFirst(localBase.count + 1))
            #if os(iOS)
            return "On This iPad / Projects / \(rel.replacingOccurrences(of: "/", with: " / "))"
            #else
            return "~/two-of-coins-studio/projects/\(rel)"
            #endif
        }

        #if os(iOS)
        return directory.lastPathComponent
        #else
        return std
        #endif
    }

    static func isCloudProjectDirectory(_ directory: URL) -> Bool {
        let std = directory.resolvingSymlinksInPath().standardizedFileURL.path
        let root = resolveCloudRoot()
        if isInActiveCloudRoot(directory, root: root) {
            return true
        }
        if std.contains("/Library/Mobile Documents/") || std.contains("/File Provider Storage/") {
            return true
        }
        if (try? directory.resourceValues(forKeys: [.isUbiquitousItemKey]).isUbiquitousItem) == true {
            return true
        }
        let manifest = directory.appendingPathComponent("project.podcaststudio")
        if (try? manifest.resourceValues(forKeys: [.isUbiquitousItemKey]).isUbiquitousItem) == true {
            return true
        }
        return false
    }

    static func projectKey(for directory: URL?, project: [String: Any]? = nil) -> String {
        if let cloudSync = project?["cloudSync"] as? [String: Any],
           let syncId = cloudSync["syncId"] as? String, !syncId.isEmpty {
            return LocalMediaVault.sanitizeKey(syncId)
        }
        if let directory,
           let manifestURL = ProjectStore.findManifest(in: directory),
           let data = try? Data(contentsOf: manifestURL),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let cloudSync = obj["cloudSync"] as? [String: Any],
           let syncId = cloudSync["syncId"] as? String, !syncId.isEmpty {
            return LocalMediaVault.sanitizeKey(syncId)
        }
        if let directory {
            return LocalMediaVault.sanitizeKey(directory.lastPathComponent)
        }
        return "local_project"
    }

    static func nextCloudSyncMetadata(existing: [String: Any]?, syncIdOverride: String? = nil) -> [String: Any] {
        let existingSyncId = (existing?["syncId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let syncId = syncIdOverride ?? existingSyncId ?? UUID().uuidString
        let prevRev = (existing?["revision"] as? NSNumber)?.intValue ?? 0
        return [
            "syncId": syncId,
            "revision": prevRev + 1,
            "lastEditedByDevice": deviceName,
            "lastEditedByDeviceId": deviceId,
            "lastEditedByPlatform": platformName,
            "lastEditedAt": ProjectStore.nowISO()
        ]
    }

    /// Triggers iCloud download for lightweight project files (.podcaststudio, transcripts, sync, peaks)
    /// and waits for evicted manifest and transcript files to finish materializing before load.
    static func ensureDownloaded(projectDirectory: URL, waitSeconds: TimeInterval = 20.0) {
        let fm = FileManager.default
        let deadline = Date().addingTimeInterval(waitSeconds)

        func resolvedItemURL(_ url: URL) -> URL {
            let name = url.lastPathComponent
            if name.hasPrefix(".") && name.hasSuffix(".icloud") {
                let trimmed = String(name.dropFirst().dropLast(".icloud".count))
                return url.deletingLastPathComponent().appendingPathComponent(trimmed)
            }
            return url
        }

        func triggerDownloadIfNeeded(_ url: URL) {
            let actualURL = resolvedItemURL(url)
            let placeholder = ProjectStore.cloudPlaceholderURL(for: actualURL)
            let hasPlaceholder = fm.fileExists(atPath: placeholder.path)
            if !hasPlaceholder,
               let values = try? actualURL.resourceValues(forKeys: [.ubiquitousItemDownloadingStatusKey]),
               let status = values.ubiquitousItemDownloadingStatus,
               status == .current {
                return
            }
            if hasPlaceholder {
                try? fm.startDownloadingUbiquitousItem(at: placeholder)
            }
            try? fm.startDownloadingUbiquitousItem(at: actualURL)
        }

        func needsCloudDownloadWait(_ url: URL) -> Bool {
            let actualURL = resolvedItemURL(url)
            let placeholder = ProjectStore.cloudPlaceholderURL(for: actualURL)
            if fm.fileExists(atPath: placeholder.path) {
                if let vals = try? placeholder.resourceValues(forKeys: [.ubiquitousItemDownloadingErrorKey]),
                   vals.ubiquitousItemDownloadingError != nil {
                    return false
                }
                return true
            }
            guard fm.fileExists(atPath: actualURL.path) else {
                return false
            }
            guard let vals = try? actualURL.resourceValues(forKeys: [
                .isUbiquitousItemKey,
                .ubiquitousItemDownloadingStatusKey,
                .ubiquitousItemDownloadingErrorKey
            ]) else {
                return false
            }
            if vals.ubiquitousItemDownloadingError != nil {
                return false
            }
            return vals.isUbiquitousItem == true && vals.ubiquitousItemDownloadingStatus == .notDownloaded
        }

        func coordinatedDirectoryItems(at dir: URL) -> [URL] {
            try? fm.startDownloadingUbiquitousItem(at: dir)
            var result = [URL]()
            var coordErr: NSError?
            let coordinator = NSFileCoordinator(filePresenter: nil)
            coordinator.coordinate(readingItemAt: dir, options: [], error: &coordErr) { targetDir in
                result = (try? fm.contentsOfDirectory(
                    at: targetDir,
                    includingPropertiesForKeys: [.ubiquitousItemDownloadingStatusKey],
                    options: []
                )) ?? []
            }
            if result.isEmpty {
                result = (try? fm.contentsOfDirectory(
                    at: dir,
                    includingPropertiesForKeys: [.ubiquitousItemDownloadingStatusKey],
                    options: []
                )) ?? []
            }
            return result
        }

        try? fm.startDownloadingUbiquitousItem(at: projectDirectory)
        let topFiles = ["project.podcaststudio", "sync.json", "audio-processing.json", "history.jsonl"]
        for f in topFiles {
            triggerDownloadIfNeeded(projectDirectory.appendingPathComponent(f))
        }

        // Wait for primary manifest first if it is still materializing from iCloud
        let manifestURL = projectDirectory.appendingPathComponent("project.podcaststudio")
        while (needsCloudDownloadWait(manifestURL) || (!fm.fileExists(atPath: manifestURL.path) && fm.fileExists(atPath: ProjectStore.cloudPlaceholderURL(for: manifestURL).path))) && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.1)
        }

        // Collect transcript files from both the transcripts/ directory and the manifest's transcribed sources
        let transcriptsDir = projectDirectory.appendingPathComponent("transcripts", isDirectory: true)
        var transcriptTargets = [URL]()
        var seenTranscriptPaths = Set<String>()
        func addTranscriptTarget(_ url: URL) {
            let actual = resolvedItemURL(url)
            guard actual.pathExtension.lowercased() == "json" else { return }
            if seenTranscriptPaths.insert(actual.standardizedFileURL.path).inserted {
                transcriptTargets.append(actual)
            }
        }

        for item in coordinatedDirectoryItems(at: transcriptsDir) {
            addTranscriptTarget(item)
            triggerDownloadIfNeeded(item)
        }

        // Also inspect the manifest to find any expected transcripts even if transcripts/ hasn't finished enumerating
        if fm.fileExists(atPath: manifestURL.path) {
            var manifestData: Data?
            var coordErr: NSError?
            NSFileCoordinator(filePresenter: nil).coordinate(readingItemAt: manifestURL, options: [], error: &coordErr) { targetURL in
                manifestData = try? Data(contentsOf: targetURL)
            }
            if let data = manifestData,
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let sources = obj["sources"] as? [[String: Any]] {
                for src in sources {
                    guard let sid = src["id"] as? String, !sid.isEmpty,
                          src["transcriptionModel"] != nil else { continue }
                    let tURL = transcriptsDir.appendingPathComponent("\(sid).json")
                    addTranscriptTarget(tURL)
                    triggerDownloadIfNeeded(tURL)
                }
            }
        }

        // Kick off non-blocking downloads for waveform peaks
        let peaksDir = projectDirectory.appendingPathComponent("cache/peaks", isDirectory: true)
        for item in coordinatedDirectoryItems(at: peaksDir) {
            triggerDownloadIfNeeded(item)
        }

        // Wait for any evicted / downloading transcript files to finish materializing
        while Date() < deadline {
            let stillPending = transcriptTargets.contains { needsCloudDownloadWait($0) }
            if !stillPending { break }
            Thread.sleep(forTimeInterval: 0.15)
        }
    }

    static func checkConflicts(in projectDirectory: URL) -> [[String: Any]] {
        let manifestURL = ProjectStore.findManifest(in: projectDirectory)
            ?? projectDirectory.appendingPathComponent("project.podcaststudio")
        guard let conflicts = NSFileVersion.unresolvedConflictVersionsOfItem(at: manifestURL), !conflicts.isEmpty else {
            return []
        }
        return conflicts.enumerated().map { idx, version in
            var info: [String: Any] = [
                "id": version.url.lastPathComponent + "_\(idx)",
                "url": version.url.path,
                "localizedName": version.localizedName ?? "Conflict version",
                "modifiedAt": version.modificationDate.map { ISO8601DateFormatter().string(from: $0) } ?? "",
                "device": version.localizedNameOfSavingComputer ?? "Another device"
            ]
            if let data = try? Data(contentsOf: version.url),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if let cs = obj["cloudSync"] as? [String: Any] {
                    if let dev = cs["lastEditedByDevice"] as? String { info["device"] = dev }
                    if let rev = cs["revision"] { info["revision"] = rev }
                    if let editedAt = cs["lastEditedAt"] as? String { info["modifiedAt"] = editedAt }
                }
                if let clips = obj["clips"] as? [Any] { info["clipCount"] = clips.count }
            }
            return info
        }
    }

    static func resolveConflicts(in projectDirectory: URL, choice: String, conflictURLPath: String? = nil) throws -> [String: Any] {
        let manifestURL = ProjectStore.findManifest(in: projectDirectory)
            ?? projectDirectory.appendingPathComponent("project.podcaststudio")
        let conflicts = NSFileVersion.unresolvedConflictVersionsOfItem(at: manifestURL) ?? []
        guard !conflicts.isEmpty else { return ["resolved": true, "reloaded": false] }

        let chosenVersion: NSFileVersion? = {
            if let path = conflictURLPath {
                return conflicts.first { $0.url.path == path } ?? conflicts.first
            }
            return conflicts.sorted { ($0.modificationDate ?? .distantPast) > ($1.modificationDate ?? .distantPast) }.first
        }()

        var conflictCopyDir: URL? = nil
        if choice == "useConflict", let chosenVersion {
            var coordErr: NSError?
            var replaceErr: Error?
            let coordinator = NSFileCoordinator(filePresenter: nil)
            coordinator.coordinate(writingItemAt: manifestURL, options: .forReplacing, error: &coordErr) { targetURL in
                do {
                    _ = try chosenVersion.replaceItem(at: targetURL, options: [])
                } catch {
                    replaceErr = error
                }
            }
            if let replaceErr { throw replaceErr }
            if let coordErr { throw coordErr }
        } else if choice == "keepBoth", let chosenVersion {
            let parent = projectDirectory.deletingLastPathComponent()
            let baseName = projectDirectory.lastPathComponent + "_conflict"
            var candidate = parent.appendingPathComponent(baseName, isDirectory: true)
            var idx = 2
            while FileManager.default.fileExists(atPath: candidate.path) {
                candidate = parent.appendingPathComponent("\(baseName)_\(idx)", isDirectory: true)
                idx += 1
            }
            try ProjectStore.ensureSubdirectories(in: candidate)
            try ProjectStore.copyProjectArtifacts(from: projectDirectory, to: candidate)
            let conflictData = try Data(contentsOf: chosenVersion.url)
            if var obj = try JSONSerialization.jsonObject(with: conflictData) as? [String: Any] {
                var cs = (obj["cloudSync"] as? [String: Any]) ?? [:]
                cs["syncId"] = UUID().uuidString
                obj["cloudSync"] = cs
                obj["name"] = ((obj["name"] as? String) ?? candidate.lastPathComponent) + " (Conflict Copy)"
                let outData = try JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys])
                try outData.write(to: candidate.appendingPathComponent("project.podcaststudio"), options: .atomic)
            } else {
                try conflictData.write(to: candidate.appendingPathComponent("project.podcaststudio"), options: .atomic)
            }
            conflictCopyDir = candidate
        }

        for v in conflicts { v.isResolved = true }
        try? NSFileVersion.removeOtherVersionsOfItem(at: manifestURL)
        var res: [String: Any] = ["resolved": true, "reloaded": choice == "useConflict"]
        if let conflictCopyDir { res["conflictCopyDirectory"] = conflictCopyDir.path }
        return res
    }

    static func loadProject(url: URL, isIPad: Bool) throws -> [String: Any] {
        var isDir: ObjCBool = false
        let fm = FileManager.default
        let targetDir: URL?
        if fm.fileExists(atPath: url.path, isDirectory: &isDir) {
            targetDir = isDir.boolValue ? url : (url.lastPathComponent == "project.podcaststudio" ? url.deletingLastPathComponent() : nil)
        } else if url.lastPathComponent == "project.podcaststudio" {
            targetDir = url.deletingLastPathComponent()
        } else {
            targetDir = nil
        }

        let isCloud = targetDir.map { isCloudProjectDirectory($0) } ?? false
        if isCloud, let dir = targetDir {
            ensureDownloaded(projectDirectory: dir)
        }

        let pKey = projectKey(for: targetDir)
        var loadOpts = ProjectStore.LoadOptions()
        loadOpts.coordinated = isCloud
        if isCloud {
            loadOpts.externalProcessedCacheDir = LocalMediaVault.processedCacheDirectory(for: pKey)
            loadOpts.preserveCanonicalPaths = true
        }
        if isIPad {
            loadOpts.localSourcePathsById = LocalMediaVault.localSourcePaths(for: pKey)
            loadOpts.extraSearchDirs = [LocalMediaVault.projectMediaDirectory(for: pKey)]
            loadOpts.preserveCanonicalPaths = true
        } else if isCloud {
            loadOpts.localSourcePathsById = LocalMediaVault.externalSourcePaths(for: pKey)
        }

        var loaded = try ProjectStore.load(url: url, options: loadOpts)
        if let proj = loaded["project"] as? [String: Any] {
            let resolvedKey = projectKey(for: targetDir, project: proj)
            if let sources = proj["sources"] as? [[String: Any]] {
                if isCloud || isIPad {
                    LocalMediaVault.rememberCanonicalSources(from: sources, projectKey: resolvedKey)
                }
                if isCloud && !isIPad {
                    LocalMediaVault.recordExternalSourcePaths(from: sources, projectKey: resolvedKey)
                }
                loaded["localMedia"] = LocalMediaVault.mediaStatus(for: sources, projectKey: resolvedKey)
            }
            loaded["projectKey"] = resolvedKey
            loaded["isCloud"] = isCloud
            if let dir = targetDir {
                let root = resolveCloudRoot()
                loaded["inActiveCloudRoot"] = isInActiveCloudRoot(dir, root: root)
                loaded["projectFolderName"] = dir.lastPathComponent
                loaded["projectLocationDisplay"] = displayLocation(for: dir, root: root)
            }
            if let cloudSync = proj["cloudSync"] as? [String: Any] {
                loaded["cloudSync"] = cloudSync
            }
        }
        if isCloud, let dir = targetDir {
            let conflicts = checkConflicts(in: dir)
            if !conflicts.isEmpty {
                loaded["conflicts"] = conflicts
            }
        }
        return loaded
    }

    static func saveProject(
        project: [String: Any],
        to directory: URL,
        isIPad: Bool,
        historyEntry: [String: Any]? = nil,
        syncDetails: [String: Any]? = nil,
        uiState: [String: Any]? = nil,
        forceWriteTranscripts: Bool = false,
        syncIdOverride: String? = nil,
        previousProjectKey: String? = nil
    ) throws -> [String: Any] {
        let root = resolveCloudRoot()
        let isCloud = isCloudProjectDirectory(directory)
        let inActiveRoot = isInActiveCloudRoot(directory, root: root)
        let initialKey = projectKey(for: directory, project: project)
        var saveOpts = ProjectStore.SaveOptions()
        saveOpts.coordinated = isCloud
        saveOpts.deviceName = deviceName
        saveOpts.preferCompactPeaks = isCloud

        var effectiveKey = initialKey
        if isCloud {
            let existingCloudMeta: [String: Any]? = {
                if let inProj = project["cloudSync"] as? [String: Any] { return inProj }
                if let manifestURL = ProjectStore.findManifest(in: directory),
                   let data = try? Data(contentsOf: manifestURL),
                   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    return obj["cloudSync"] as? [String: Any]
                }
                return nil
            }()
            let nextMeta = nextCloudSyncMetadata(existing: existingCloudMeta, syncIdOverride: syncIdOverride)
            saveOpts.cloudSync = nextMeta
            if let nextSyncId = nextMeta["syncId"] as? String, !nextSyncId.isEmpty {
                effectiveKey = LocalMediaVault.sanitizeKey(nextSyncId)
            }
            if let prev = previousProjectKey, !prev.isEmpty, prev != effectiveKey {
                LocalMediaVault.aliasLocalSources(from: prev, to: effectiveKey)
            }
            if initialKey != effectiveKey {
                LocalMediaVault.aliasLocalSources(from: initialKey, to: effectiveKey)
            }
            saveOpts.externalProcessedCacheDir = LocalMediaVault.processedCacheDirectory(for: effectiveKey)
        } else if let prev = previousProjectKey, !prev.isEmpty, prev != effectiveKey {
            LocalMediaVault.aliasLocalSources(from: prev, to: effectiveKey)
        }

        if isCloud && !isIPad, let sources = project["sources"] as? [[String: Any]] {
            LocalMediaVault.recordExternalSourcePaths(from: sources, projectKey: effectiveKey)
        }

        if isCloud || isIPad {
            var canonical = LocalMediaVault.canonicalSources(for: effectiveKey)
            if let sources = project["sources"] as? [[String: Any]] {
                for src in sources {
                    guard let sid = src["id"] as? String else { continue }
                    if canonical[sid] == nil, let cPath = src["canonicalPath"] as? String, !cPath.isEmpty, !LocalMediaVault.isInsideVault(cPath) {
                        var entry: [String: Any] = ["path": cPath]
                        if let rel = src["canonicalRelativePath"] as? String, !rel.isEmpty { entry["relativePath"] = rel }
                        if let fs = src["fileSize"] { entry["fileSize"] = fs }
                        if let mod = src["modifiedAt"] { entry["modifiedAt"] = mod }
                        canonical[sid] = entry
                    }
                }
            }
            saveOpts.canonicalSourcesById = canonical
        }

        var result = try ProjectStore.save(
            project: project,
            to: directory,
            historyEntry: historyEntry,
            syncDetails: syncDetails,
            uiState: uiState,
            forceWriteTranscripts: forceWriteTranscripts,
            options: saveOpts
        )
        result["isCloud"] = isCloud
        result["inActiveCloudRoot"] = inActiveRoot
        result["projectFolderName"] = directory.lastPathComponent
        result["projectLocationDisplay"] = displayLocation(for: directory, root: root)
        result["projectKey"] = effectiveKey
        if let cs = saveOpts.cloudSync {
            result["cloudSync"] = cs
        }
        if isIPad, let sources = project["sources"] as? [[String: Any]] {
            result["localMedia"] = LocalMediaVault.mediaStatus(for: sources, projectKey: effectiveKey)
        }
        return result
    }

    private static func sanitizeFolderDisplayName(_ raw: String) -> String {
        let trimmed = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: "-")
            .trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        let untitledNames: Set<String> = ["", "Untitled episode", "未命名节目", "Untitled podcast"]
        if untitledNames.contains(trimmed) {
            return ProjectStore.slugify(trimmed)
        }
        return String(trimmed.prefix(80))
    }

    private static func migrateLightweightArtifacts(
        from oldDir: URL,
        to targetDir: URL,
        project: [String: Any],
        targetIsCloud: Bool,
        targetProjectKey: String
    ) -> ([String: Any], [String: String]) {
        let fm = FileManager.default
        var updatedProject = project
        var remappedProcessedPaths = [String: String]()
        guard oldDir.resolvingSymlinksInPath().standardizedFileURL != targetDir.resolvingSymlinksInPath().standardizedFileURL else {
            return (updatedProject, remappedProcessedPaths)
        }

        let oldTranscripts = oldDir.appendingPathComponent("transcripts", isDirectory: true)
        let newTranscripts = targetDir.appendingPathComponent("transcripts", isDirectory: true)
        if let files = try? fm.contentsOfDirectory(at: oldTranscripts, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) {
            for f in files {
                let dst = newTranscripts.appendingPathComponent(f.lastPathComponent)
                if !fm.fileExists(atPath: dst.path) { try? fm.copyItem(at: f, to: dst) }
            }
        }
        let oldHistory = oldDir.appendingPathComponent("history.jsonl")
        let newHistory = targetDir.appendingPathComponent("history.jsonl")
        if fm.fileExists(atPath: oldHistory.path) && !fm.fileExists(atPath: newHistory.path) {
            try? fm.copyItem(at: oldHistory, to: newHistory)
        }
        let oldPeaksDir = oldDir.appendingPathComponent("cache/peaks", isDirectory: true)
        let newPeaksDir = targetDir.appendingPathComponent("cache/peaks", isDirectory: true)
        if let peakFiles = try? fm.contentsOfDirectory(at: oldPeaksDir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) {
            for f in peakFiles {
                let ext = f.pathExtension.lowercased()
                if ext == "u16" || ext == "u8" {
                    let dst = newPeaksDir.appendingPathComponent(f.lastPathComponent)
                    if !fm.fileExists(atPath: dst.path) { try? fm.copyItem(at: f, to: dst) }
                } else if ext == "json" {
                    if targetIsCloud,
                       let data = try? Data(contentsOf: f),
                       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                       let rawPeaks = obj["peaks"] {
                        let dstName = f.deletingPathExtension().lastPathComponent + ".u16"
                        let dst = newPeaksDir.appendingPathComponent(dstName)
                        if !fm.fileExists(atPath: dst.path) {
                            try? ProjectStore.writeCompactPeaks(rawPeaks, to: dst, coordinated: true)
                        }
                    } else if !targetIsCloud {
                        let dst = newPeaksDir.appendingPathComponent(f.lastPathComponent)
                        if !fm.fileExists(atPath: dst.path) { try? fm.copyItem(at: f, to: dst) }
                    }
                }
            }
        }

        // Preserve preprocessed WAVs in device-local ProcessedCache when saving to iCloud (never copy huge WAVs into iCloud!)
        let targetProcDir = targetIsCloud
            ? LocalMediaVault.processedCacheDirectory(for: targetProjectKey)
            : targetDir.appendingPathComponent("cache/processed", isDirectory: true)
        let oldLocalProcDir = oldDir.appendingPathComponent("cache/processed", isDirectory: true)
        var oldPrefixes = [oldLocalProcDir.resolvingSymlinksInPath().standardizedFileURL.path + "/"]
        let oldKey = projectKey(for: oldDir, project: project)
        if oldKey != targetProjectKey {
            let oldExtProcDir = LocalMediaVault.processedCacheDirectory(for: oldKey)
            oldPrefixes.append(oldExtProcDir.resolvingSymlinksInPath().standardizedFileURL.path + "/")
            if let extFiles = try? fm.contentsOfDirectory(at: oldExtProcDir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]), !extFiles.isEmpty {
                try? fm.createDirectory(at: targetProcDir, withIntermediateDirectories: true)
                for f in extFiles {
                    let dst = targetProcDir.appendingPathComponent(f.lastPathComponent)
                    if !fm.fileExists(atPath: dst.path) { try? fm.copyItem(at: f, to: dst) }
                }
            }
        }
        if let procFiles = try? fm.contentsOfDirectory(at: oldLocalProcDir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]), !procFiles.isEmpty {
            try? fm.createDirectory(at: targetProcDir, withIntermediateDirectories: true)
            for f in procFiles {
                let dst = targetProcDir.appendingPathComponent(f.lastPathComponent)
                if !fm.fileExists(atPath: dst.path) { try? fm.copyItem(at: f, to: dst) }
            }
        }
        func remap(_ raw: String) -> String {
            let std = URL(fileURLWithPath: raw).resolvingSymlinksInPath().standardizedFileURL.path
            for prefix in oldPrefixes where std.hasPrefix(prefix) {
                return targetProcDir.appendingPathComponent(URL(fileURLWithPath: raw).lastPathComponent).path
            }
            return raw
        }
        if var srcs = updatedProject["sources"] as? [[String: Any]] {
            for i in srcs.indices {
                if let p = srcs[i]["processedPath"] as? String, !p.isEmpty {
                    let remapped = remap(p)
                    srcs[i]["processedPath"] = remapped
                    if remapped != p, let sid = srcs[i]["id"] as? String {
                        remappedProcessedPaths[sid] = remapped
                    }
                }
            }
            updatedProject["sources"] = srcs
        }
        if var ap = updatedProject["audioProcessing"] as? [String: Any],
           var perSource = ap["perSource"] as? [String: [String: Any]] {
            for (sid, var info) in perSource {
                if let p = info["processedPath"] as? String, !p.isEmpty {
                    let remapped = remap(p)
                    info["processedPath"] = remapped
                    if remapped != p { remappedProcessedPaths[sid] = remapped }
                }
                perSource[sid] = info
            }
            ap["perSource"] = perSource
            updatedProject["audioProcessing"] = ap
        }
        return (updatedProject, remappedProcessedPaths)
    }

    /// Saves the currently open project under a user-chosen name inside a chosen destination folder
    /// (typically an iCloud Drive folder or the active iCloud Sync Projects root), keeping raw audio
    /// and preprocessed WAV caches strictly device-local.
    static func saveProjectAs(
        project: [String: Any],
        projectName: String,
        destinationParent: URL,
        from currentDirectory: URL?,
        previousProjectKey: String? = nil,
        isIPad: Bool,
        uiState: [String: Any]? = nil,
        historyEntry: [String: Any]? = nil,
        syncDetails: [String: Any]? = nil
    ) throws -> [String: Any] {
        let fm = FileManager.default
        let cleanTitle = projectName
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: "-")
        let folderName = sanitizeFolderDisplayName(cleanTitle)
        let displayName = cleanTitle.isEmpty ? folderName : cleanTitle

        // Guard against saving inside an existing project folder that belongs to a different episode
        let parentStd = destinationParent.resolvingSymlinksInPath().standardizedFileURL
        if ProjectStore.isProjectDirectory(destinationParent) {
            if let cur = currentDirectory, cur.resolvingSymlinksInPath().standardizedFileURL == parentStd {
                // Saving over the same currently open project directory
            } else {
                throw StudioError.message("The selected folder already contains another project. Choose a parent folder instead.")
            }
        }

        // If the user created and selected a brand-new empty folder already named `<folderName>`,
        // save directly into it instead of nesting `<folderName>/<folderName>`.
        let targetDir: URL
        let parentContents = (try? fm.contentsOfDirectory(at: destinationParent, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])) ?? []
        if parentContents.isEmpty
            && destinationParent.lastPathComponent.lowercased() == folderName.lowercased()
            && destinationParent.lastPathComponent.lowercased() != projectsSubpath {
            targetDir = destinationParent
        } else {
            targetDir = destinationParent.appendingPathComponent(folderName, isDirectory: true)
        }

        let targetStd = targetDir.resolvingSymlinksInPath().standardizedFileURL
        let sameAsCurrent = currentDirectory.map { $0.resolvingSymlinksInPath().standardizedFileURL == targetStd } ?? false
        var isDir: ObjCBool = false
        if !sameAsCurrent && fm.fileExists(atPath: targetDir.path, isDirectory: &isDir) {
            if !isDir.boolValue {
                throw StudioError.message("Cannot save project here because a file with that name already exists. Choose a different folder name.")
            }
            let existingContents = (try? fm.contentsOfDirectory(at: targetDir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])) ?? []
            if !existingContents.isEmpty {
                throw StudioError.message("A folder named \"\(targetDir.lastPathComponent)\" already exists at that location. Choose a different project name.")
            }
        }

        let targetIsCloud = isCloudProjectDirectory(targetDir)
        try ProjectStore.ensureSubdirectories(in: targetDir, coordinated: targetIsCloud)

        let existingCS = project["cloudSync"] as? [String: Any]
        let oldKey = previousProjectKey ?? currentDirectory.map { projectKey(for: $0, project: project) }
        // Mint a fresh syncId when saving a copy into a different folder from an already-saved project
        // so the two project folders never collide in LocalMediaVault or Recent Projects.
        let targetSyncId: String
        if sameAsCurrent, let existingId = (existingCS?["syncId"] as? String), !existingId.isEmpty {
            targetSyncId = existingId
        } else if currentDirectory == nil, let prev = previousProjectKey, UUID(uuidString: prev) != nil {
            targetSyncId = prev
        } else {
            targetSyncId = UUID().uuidString
        }

        if let oldKey, !oldKey.isEmpty, oldKey != targetSyncId {
            LocalMediaVault.aliasLocalSources(from: oldKey, to: targetSyncId)
        }

        var updatedProject = project
        updatedProject["name"] = displayName
        var remappedProcessedPaths = [String: String]()
        if let oldDir = currentDirectory, !sameAsCurrent {
            let migrated = migrateLightweightArtifacts(
                from: oldDir,
                to: targetDir,
                project: updatedProject,
                targetIsCloud: targetIsCloud,
                targetProjectKey: targetSyncId
            )
            updatedProject = migrated.0
            remappedProcessedPaths = migrated.1
        }

        if targetIsCloud {
            var nextCS = sameAsCurrent ? (existingCS ?? [:]) : [:]
            nextCS["syncId"] = targetSyncId
            if !sameAsCurrent { nextCS["revision"] = 0 }
            updatedProject["cloudSync"] = nextCS
        } else if !sameAsCurrent {
            updatedProject.removeValue(forKey: "cloudSync")
        }

        var result = try saveProject(
            project: updatedProject,
            to: targetDir,
            isIPad: isIPad,
            historyEntry: historyEntry ?? ["action": "save_project_as", "summary": "Saved project as \(displayName)"],
            syncDetails: syncDetails,
            uiState: uiState,
            forceWriteTranscripts: true,
            syncIdOverride: targetSyncId,
            previousProjectKey: oldKey
        )
        result["name"] = displayName
        if !remappedProcessedPaths.isEmpty {
            result["remappedProcessedPaths"] = remappedProcessedPaths
        }
        result["cloudRoot"] = resolveCloudRoot().dictionary
        return result
    }

    /// Publishes an existing local project (or a project stored in another folder) into the currently
    /// configured iCloud Sync Projects folder without copying raw audio files or huge preprocessed WAV caches.
    static func publishToCloud(
        project: [String: Any],
        from currentDirectory: URL?,
        isIPad: Bool,
        uiState: [String: Any]? = nil,
        historyEntry: [String: Any]? = nil,
        previousProjectKey: String? = nil
    ) throws -> [String: Any] {
        let root = resolveCloudRoot()
        guard root.available, let projectsURL = root.projectsURL else {
            throw StudioError.message("iCloud Drive is not available. Sign in to iCloud Drive in System Settings and try again.")
        }
        let fm = FileManager.default
        if let currentDir = currentDirectory, isInActiveCloudRoot(currentDir, root: root) {
            var result = try saveProject(
                project: project,
                to: currentDir,
                isIPad: isIPad,
                historyEntry: historyEntry,
                uiState: uiState,
                forceWriteTranscripts: true,
                previousProjectKey: previousProjectKey
            )
            result["cloudRoot"] = root.dictionary
            return result
        }

        if root.mode == "custom_bookmark", ProjectStore.isProjectDirectory(projectsURL) {
            throw StudioError.message("Your linked iCloud folder is a single project folder. Link a parent folder or use Save Project As… to choose a destination folder.")
        }

        var dirCoordErr: NSError?
        NSFileCoordinator(filePresenter: nil).coordinate(writingItemAt: projectsURL, options: .forMerging, error: &dirCoordErr) { targetURL in
            try? fm.createDirectory(at: targetURL, withIntermediateDirectories: true)
        }
        if !fm.fileExists(atPath: projectsURL.path) {
            try fm.createDirectory(at: projectsURL, withIntermediateDirectories: true)
        }

        let existingCS = project["cloudSync"] as? [String: Any]
        let prevUUID = previousProjectKey.flatMap { UUID(uuidString: $0) != nil ? $0 : nil }
        let syncId = (existingCS?["syncId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? prevUUID ?? UUID().uuidString
        let preferredSlug = ProjectStore.slugify((project["name"] as? String) ?? "new_project")
        var targetDir = projectsURL.appendingPathComponent(preferredSlug, isDirectory: true)
        var suffix = 2
        while fm.fileExists(atPath: targetDir.path) {
            if let existingManifest = ProjectStore.findManifest(in: targetDir),
               let data = try? Data(contentsOf: existingManifest),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               ((obj["cloudSync"] as? [String: Any])?["syncId"] as? String) == syncId {
                break
            }
            targetDir = projectsURL.appendingPathComponent("\(preferredSlug)_\(suffix)", isDirectory: true)
            suffix += 1
        }
        try ProjectStore.ensureSubdirectories(in: targetDir, coordinated: true)

        let oldKey = previousProjectKey ?? currentDirectory.map { projectKey(for: $0, project: project) }
        if let oldKey, !oldKey.isEmpty, oldKey != syncId {
            LocalMediaVault.aliasLocalSources(from: oldKey, to: syncId)
        }

        var updatedProject = project
        var remappedProcessedPaths = [String: String]()
        if let oldDir = currentDirectory {
            let migrated = migrateLightweightArtifacts(
                from: oldDir,
                to: targetDir,
                project: updatedProject,
                targetIsCloud: true,
                targetProjectKey: syncId
            )
            updatedProject = migrated.0
            remappedProcessedPaths = migrated.1
        }

        var baseCS = existingCS ?? [:]
        baseCS["syncId"] = syncId
        if baseCS["revision"] == nil { baseCS["revision"] = 0 }
        updatedProject["cloudSync"] = baseCS
        var result = try saveProject(
            project: updatedProject,
            to: targetDir,
            isIPad: isIPad,
            historyEntry: historyEntry ?? ["action": "cloud_sync_enable", "summary": "Synced project to iCloud"],
            uiState: uiState,
            forceWriteTranscripts: true,
            syncIdOverride: syncId,
            previousProjectKey: oldKey
        )
        if !remappedProcessedPaths.isEmpty {
            result["remappedProcessedPaths"] = remappedProcessedPaths
        }
        result["cloudRoot"] = root.dictionary
        return result
    }

    /// Exports copies of unique source audio files referenced by a project into a transfer folder
    /// (for easy AirDrop / Files transfer to iPad). Never modifies original recordings.
    static func exportSourceCopiesForTransfer(sources: [[String: Any]], to destinationDir: URL) throws -> [String: Any] {
        let fm = FileManager.default
        try fm.createDirectory(at: destinationDir, withIntermediateDirectories: true)
        var seenSourcePaths = Set<String>()
        var copiedFiles = [String]()
        var missingFiles = [String]()
        var totalBytes: Int64 = 0

        for src in sources {
            guard let rawPath = src["path"] as? String, !rawPath.isEmpty else { continue }
            let stdPath = URL(fileURLWithPath: rawPath).resolvingSymlinksInPath().standardizedFileURL.path
            guard seenSourcePaths.insert(stdPath).inserted else { continue }
            guard fm.fileExists(atPath: stdPath) else {
                missingFiles.append((src["name"] as? String) ?? URL(fileURLWithPath: rawPath).lastPathComponent)
                continue
            }
            let srcURL = URL(fileURLWithPath: stdPath)
            var dstURL = destinationDir.appendingPathComponent(srcURL.lastPathComponent)
            if fm.fileExists(atPath: dstURL.path) {
                let srcSize = (try? fm.attributesOfItem(atPath: srcURL.path)[.size] as? NSNumber)?.int64Value ?? -1
                let dstSize = (try? fm.attributesOfItem(atPath: dstURL.path)[.size] as? NSNumber)?.int64Value ?? -2
                if srcSize != dstSize {
                    let stem = dstURL.deletingPathExtension().lastPathComponent
                    let ext = dstURL.pathExtension
                    var idx = 2
                    while fm.fileExists(atPath: dstURL.path) {
                        let nextName = ext.isEmpty ? "\(stem)_\(idx)" : "\(stem)_\(idx).\(ext)"
                        dstURL = destinationDir.appendingPathComponent(nextName)
                        idx += 1
                    }
                    try fm.copyItem(at: srcURL, to: dstURL)
                }
            } else {
                try fm.copyItem(at: srcURL, to: dstURL)
            }
            let bytes = (try? fm.attributesOfItem(atPath: dstURL.path)[.size] as? NSNumber)?.int64Value ?? 0
            totalBytes += bytes
            copiedFiles.append(dstURL.path)
        }

        return [
            "destination": destinationDir.path,
            "copiedFiles": copiedFiles,
            "copiedCount": copiedFiles.count,
            "totalBytes": totalBytes,
            "missingFiles": missingFiles
        ]
    }

    /// Proactively asks iCloud / File Provider to start downloading evicted project manifests
    /// inside a shared or container projects root so newly shared projects become visible quickly.
    static func triggerCloudManifestDownloads(in projectsURL: URL) {
        let fm = FileManager.default
        try? fm.startDownloadingUbiquitousItem(at: projectsURL)
        func triggerInProjectDir(_ dir: URL) {
            let manifest = dir.appendingPathComponent("project.podcaststudio")
            let placeholder = dir.appendingPathComponent(".project.podcaststudio.icloud")
            if fm.fileExists(atPath: placeholder.path) {
                try? fm.startDownloadingUbiquitousItem(at: placeholder)
                try? fm.startDownloadingUbiquitousItem(at: manifest)
            } else if fm.fileExists(atPath: manifest.path) {
                if let status = (try? manifest.resourceValues(forKeys: [.ubiquitousItemDownloadingStatusKey]))?.ubiquitousItemDownloadingStatus,
                   status != .current {
                    try? fm.startDownloadingUbiquitousItem(at: manifest)
                }
            }
        }
        triggerInProjectDir(projectsURL)
        guard let children = try? fm.contentsOfDirectory(
            at: projectsURL,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) else { return }
        for child in children {
            let isDir = (try? child.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true
            guard isDir else { continue }
            triggerInProjectDir(child)
        }
    }

    static func restoreRememberedExternalFolders() {
        #if os(iOS)
        rootLock.lock()
        let dict = (UserDefaults.standard.dictionary(forKey: externalFolderBookmarksKey) as? [String: Data]) ?? [:]
        rootLock.unlock()
        for (key, data) in dict {
            rootLock.lock()
            let alreadyActive = activeExternalSecurityScopedURLs[key] != nil
            rootLock.unlock()
            if alreadyActive { continue }
            var stale = false
            if let resolved = try? URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale),
               resolved.startAccessingSecurityScopedResource() {
                rootLock.lock()
                activeExternalSecurityScopedURLs[key] = resolved
                rootLock.unlock()
            }
        }
        #endif
    }

    static func listAllRecentProjects(limit: Int = 20, isIPad: Bool) -> [[String: Any]] {
        if isIPad {
            restoreRememberedExternalFolders()
        }
        let root = resolveCloudRoot()
        var extraRoots = [(url: URL, isCloud: Bool)]()
        if let projectsURL = root.projectsURL {
            if root.mode != "simulator_local" {
                triggerCloudManifestDownloads(in: projectsURL)
            }
            extraRoots.append((projectsURL, true))
        }
        var items = ProjectStore.listRecentProjects(limit: limit, extraRoots: extraRoots)
        for i in items.indices {
            if let dirPath = items[i]["directory"] as? String, !dirPath.isEmpty {
                let dirURL = URL(fileURLWithPath: dirPath, isDirectory: true)
                items[i]["locationDisplay"] = displayLocation(for: dirURL, root: root)
                items[i]["inActiveCloudRoot"] = isInActiveCloudRoot(dirURL, root: root)
            }
        }
        if isIPad {
            for i in items.indices {
                if (items[i]["cloudStatus"] as? String) == "cloudOnly" { continue }
                let dirPath = items[i]["directory"] as? String
                let syncId = items[i]["syncId"] as? String
                let pKey = syncId ?? dirPath.map { URL(fileURLWithPath: $0).lastPathComponent } ?? ""
                if !pKey.isEmpty, let manifestPath = items[i]["path"] as? String {
                    let manifestURL = URL(fileURLWithPath: manifestPath)
                    var manifestData: Data?
                    if (items[i]["isCloud"] as? Bool) == true {
                        var coordErr: NSError?
                        NSFileCoordinator(filePresenter: nil).coordinate(readingItemAt: manifestURL, options: [], error: &coordErr) { targetURL in
                            manifestData = try? Data(contentsOf: targetURL)
                        }
                    } else {
                        manifestData = try? Data(contentsOf: manifestURL)
                    }
                    if let data = manifestData,
                       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                       let sources = obj["sources"] as? [[String: Any]] {
                        let status = LocalMediaVault.mediaStatus(for: sources, projectKey: pKey)
                        items[i]["localMediaCached"] = status["cachedCount"] ?? 0
                        items[i]["localMediaTotal"] = status["totalCount"] ?? 0
                        items[i]["localMediaBytes"] = status["totalLocalBytes"] ?? 0
                    }
                }
            }
        }
        return items
    }
}

/// Watches the currently open iCloud project's manifest for edits synced from another device
/// (Mac ↔ iPad) and detects unresolved iCloud conflict versions.
final class CloudProjectWatcher: NSObject, NSFilePresenter {
    private let queue: OperationQueue = {
        let q = OperationQueue()
        q.name = "com.twoofcoins.studio.cloudwatcher"
        q.maxConcurrentOperationCount = 1
        return q
    }()
    private let lock = NSLock()
    private var watchedURL: URL?
    private var lastKnownRevision: Int = 0
    private var lastKnownUpdatedAt: String = ""
    private var debounceWork: DispatchWorkItem?
    private var isRegistered = false

    var onRemoteChange: (([String: Any]) -> Void)?
    var onConflict: (([[String: Any]]) -> Void)?

    var presentedItemURL: URL? {
        lock.lock()
        defer { lock.unlock() }
        return watchedURL
    }

    var presentedItemOperationQueue: OperationQueue { queue }

    deinit {
        stop()
    }

    func watch(projectDirectory: URL, revision: Int, updatedAt: String) {
        stop()
        guard CloudSyncManager.isCloudProjectDirectory(projectDirectory) else { return }
        let manifestURL = ProjectStore.findManifest(in: projectDirectory)
            ?? projectDirectory.appendingPathComponent("project.podcaststudio")
        lock.lock()
        watchedURL = manifestURL
        lastKnownRevision = revision
        lastKnownUpdatedAt = updatedAt
        isRegistered = true
        lock.unlock()
        NSFileCoordinator.addFilePresenter(self)
    }

    func noteLocalSave(revision: Int, updatedAt: String) {
        lock.lock()
        lastKnownRevision = max(lastKnownRevision, revision)
        lastKnownUpdatedAt = updatedAt
        lock.unlock()
    }

    func stop() {
        lock.lock()
        let wasRegistered = isRegistered
        isRegistered = false
        watchedURL = nil
        debounceWork?.cancel()
        debounceWork = nil
        lock.unlock()
        if wasRegistered {
            NSFileCoordinator.removeFilePresenter(self)
        }
    }

    func presentedItemDidChange() {
        scheduleInspect()
    }

    func presentedItemDidGain(_ version: NSFileVersion) {
        scheduleInspect()
    }

    func checkNow() {
        inspectManifest()
    }

    private func scheduleInspect() {
        lock.lock()
        debounceWork?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.inspectManifest() }
        debounceWork = work
        lock.unlock()
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.45, execute: work)
    }

    private func inspectManifest() {
        lock.lock()
        guard let manifestURL = watchedURL else { lock.unlock(); return }
        let knownRev = lastKnownRevision
        let knownUpdated = lastKnownUpdatedAt
        lock.unlock()

        let dir = manifestURL.deletingLastPathComponent()
        let conflicts = CloudSyncManager.checkConflicts(in: dir)
        if !conflicts.isEmpty {
            DispatchQueue.main.async { [weak self] in self?.onConflict?(conflicts) }
        }

        var coordErr: NSError?
        var manifestData: Data?
        let coordinator = NSFileCoordinator(filePresenter: self)
        coordinator.coordinate(readingItemAt: manifestURL, options: [], error: &coordErr) { targetURL in
            manifestData = try? Data(contentsOf: targetURL)
        }
        guard let manifestData,
              let obj = try? JSONSerialization.jsonObject(with: manifestData) as? [String: Any] else {
            return
        }
        let updatedAt = (obj["updatedAt"] as? String) ?? ""
        let cs = obj["cloudSync"] as? [String: Any]
        let rev = (cs?["revision"] as? NSNumber)?.intValue ?? 0
        let editorDeviceId = (cs?["lastEditedByDeviceId"] as? String) ?? ""
        let editorDevice = (cs?["lastEditedByDevice"] as? String) ?? "Another device"
        let editorPlatform = (cs?["lastEditedByPlatform"] as? String) ?? ""

        // Ignore our own writes
        if editorDeviceId == CloudSyncManager.deviceId && rev <= knownRev {
            return
        }
        let isNewer = (rev > knownRev) || (rev == 0 && !updatedAt.isEmpty && updatedAt > knownUpdated)
        guard isNewer else { return }

        lock.lock()
        lastKnownRevision = max(lastKnownRevision, rev)
        if !updatedAt.isEmpty { lastKnownUpdatedAt = updatedAt }
        lock.unlock()

        let payload: [String: Any] = [
            "directory": dir.path,
            "path": manifestURL.path,
            "revision": rev,
            "updatedAt": updatedAt,
            "device": editorDevice,
            "platform": editorPlatform,
            "sameDevice": editorDeviceId == CloudSyncManager.deviceId
        ]
        DispatchQueue.main.async { [weak self] in self?.onRemoteChange?(payload) }
    }
}
