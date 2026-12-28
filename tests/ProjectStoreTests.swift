import Foundation

@main struct ProjectStoreTests {
    static func writeDummyWav(url: URL, seconds: Double = 1.0) throws {
        let sr = 16_000
        let count = Int(Double(sr) * seconds)
        var data = AudioEngine.wavHeader(dataSize: UInt32(count * 2), sampleRate: UInt32(sr), channels: 1)
        for i in 0..<count {
            var val = Int16(sin(Double(i) / Double(sr) * 440.0 * 2 * .pi) * 6000).littleEndian
            withUnsafeBytes(of: &val) { data.append(contentsOf: $0) }
        }
        try data.write(to: url, options: .atomic)
    }

    static func main() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("projectstore-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let projectsBase = root.appendingPathComponent("projects", isDirectory: true)
        setenv("TWOOFCOINS_PROJECTS_DIR", projectsBase.path, 1)

        let rawAudioDir = root.appendingPathComponent("raw-recordings", isDirectory: true)
        try FileManager.default.createDirectory(at: rawAudioDir, withIntermediateDirectories: true)
        let sp0URL = rawAudioDir.appendingPathComponent("Alice.wav")
        let sp1URL = rawAudioDir.appendingPathComponent("Bob.wav")
        try writeDummyWav(url: sp0URL, seconds: 1.5)
        try writeDummyWav(url: sp1URL, seconds: 1.5)

        // 1. Create directory under baseDirectory
        let dir1 = try ProjectStore.createProjectDirectory(preferredName: "Untitled episode")
        assert(dir1.lastPathComponent == "new_project", "Expected new_project, got \(dir1.lastPathComponent)")
        let dir2 = try ProjectStore.createProjectDirectory(preferredName: "Untitled episode")
        assert(dir2.lastPathComponent == "new_project_2", "Expected new_project_2, got \(dir2.lastPathComponent)")

        let project: [String: Any] = [
            "version": 2,
            "name": "Episode 42",
            "mode": "multispeaker",
            "sync": [
                "locked": true,
                "method": "zoom",
                "referenceSourceId": NSNull(),
                "collapsedRanges": [["start": 0.4, "end": 0.6]]
            ],
            "audioProcessing": [
                "enabled": true,
                "denoise": true,
                "denoiseStrength": 0.65,
                "equalizeLoudness": true,
                "targetLufs": -18.0,
                "perSource": [
                    "sp0": [
                        "processedPath": dir1.appendingPathComponent("cache/processed/sp0.wav").path,
                        "measuredLufs": -24.0,
                        "appliedGainDb": 6.0
                    ]
                ]
            ],
            "sources": [
                [
                    "id": "sp0", "name": "Alice.wav", "path": sp0URL.path,
                    "duration": 1.5, "sampleRate": 16_000, "channels": 1,
                    "peaks": [0.1, 0.5, 0.3],
                    "processedPeaks": [0.2, 0.8, 0.5],
                    "transcriptionModel": "large-v3-turbo",
                    "words": [["id": "w0", "text": "Hello", "start": 0.1, "end": 0.3]]
                ],
                [
                    "id": "sp1", "name": "Bob.wav", "path": sp1URL.path,
                    "duration": 1.5, "sampleRate": 16_000, "channels": 1,
                    "peaks": [0.2, 0.4, 0.2]
                ]
            ],
            "tracks": [
                [
                    "id": 0, "name": "Alice", "role": "speaker", "sourceId": "sp0",
                    "syncOffset": 0.0, "syncMethod": "zoom", "gain": 1.5,
                    "volumeRegions": [["id": "vr1", "start": 0.1, "end": 0.8, "gain": 2.0, "ramp": 0.05]]
                ],
                [
                    "id": 1, "name": "Bob", "role": "speaker", "sourceId": "sp1",
                    "syncOffset": 0.0, "syncMethod": "zoom", "gain": 1.0
                ]
            ],
            "clips": [
                ["id": "c0", "sourceId": "sp0", "sourceStart": 0.0, "duration": 0.4, "start": 0.0, "track": 0],
                ["id": "c1", "sourceId": "sp1", "sourceStart": 0.0, "duration": 0.4, "start": 0.0, "track": 1]
            ]
        ]

        // Create processed wav in cache
        try writeDummyWav(url: dir1.appendingPathComponent("cache/processed/sp0.wav"), seconds: 1.5)

        let save1 = try ProjectStore.save(
            project: project,
            to: dir1,
            historyEntry: ["action": "magic_edit", "summary": "Initial Magic Edit"],
            syncDetails: ["method": "zoom", "referenceOffset": 0.25],
            uiState: ["time": 0.25, "scale": 20]
        )
        assert((save1["historyCount"] as? Int) == 1)

        // Append second edit step
        let save2 = try ProjectStore.save(
            project: project,
            to: dir1,
            historyEntry: ["action": "local_volume", "summary": "Adjusted Alice window"]
        )
        assert((save2["historyCount"] as? Int) == 2)

        // Check files exist and original audio was NOT copied into dir1
        let fm = FileManager.default
        let manifestURL = dir1.appendingPathComponent("project.podcaststudio")
        assert(fm.fileExists(atPath: manifestURL.path))
        assert(fm.fileExists(atPath: dir1.appendingPathComponent("sync.json").path))
        assert(fm.fileExists(atPath: dir1.appendingPathComponent("audio-processing.json").path))
        assert(fm.fileExists(atPath: dir1.appendingPathComponent("transcripts/sp0.json").path))
        assert(fm.fileExists(atPath: dir1.appendingPathComponent("cache/peaks/sp0.json").path))
        assert(fm.fileExists(atPath: dir1.appendingPathComponent("history.jsonl").path))
        assert(!fm.fileExists(atPath: dir1.appendingPathComponent("Alice.wav").path))
        assert(!fm.fileExists(atPath: dir1.appendingPathComponent("Bob.wav").path))

        // Verify project.podcaststudio keeps pointers only (no inline words or peaks)
        let manifestData = try Data(contentsOf: manifestURL)
        let manifestObj = try JSONSerialization.jsonObject(with: manifestData) as! [String: Any]
        let manifestSources = manifestObj["sources"] as! [[String: Any]]
        assert(manifestSources[0]["words"] == nil && manifestSources[0]["peaks"] == nil)
        assert((manifestSources[0]["path"] as? String) == sp0URL.path)

        // Verify audio-processing.json uses relative path for cache/processed
        let apData = try Data(contentsOf: dir1.appendingPathComponent("audio-processing.json"))
        let apObj = try JSONSerialization.jsonObject(with: apData) as! [String: Any]
        let prep = apObj["preprocessing"] as! [String: Any]
        let perSrc = prep["perSource"] as! [String: [String: Any]]
        assert((perSrc["sp0"]?["processedPath"] as? String) == "cache/processed/sp0.wav")

        // Delete peaks cache and confirm load() regenerates peaks from original WAV
        try fm.removeItem(at: dir1.appendingPathComponent("cache/peaks/sp0.json"))
        let loaded = try ProjectStore.load(url: dir1)
        let loadedProj = loaded["project"] as! [String: Any]
        let loadedSources = loadedProj["sources"] as! [[String: Any]]
        assert((loadedSources[0]["words"] as? [[String: Any]])?.count == 1)
        assert((loadedSources[0]["peaks"] as? [Any])?.isEmpty == false)
        assert((loadedSources[0]["processedPath"] as? String) == dir1.appendingPathComponent("cache/processed/sp0.wav").path)
        assert((loaded["history"] as? [[String: Any]])?.count == 2)
        assert(fm.fileExists(atPath: dir1.appendingPathComponent("cache/peaks/sp0.json").path))

        // Recent projects lists dir1
        let recent = ProjectStore.listRecentProjects()
        assert(recent.contains { ($0["directory"] as? String) == dir1.path })

        // Verify locked words persist to transcripts/sp0.json even when word count is unchanged
        var updatedSources = project["sources"] as! [[String: Any]]
        var updatedWords = updatedSources[0]["words"] as! [[String: Any]]
        updatedWords[0]["locked"] = true
        updatedSources[0]["words"] = updatedWords
        var lockedProject = project
        lockedProject["sources"] = updatedSources
        _ = try ProjectStore.save(
            project: lockedProject,
            to: dir1,
            historyEntry: ["action": "lock_words", "summary": "Locked word 0"]
        )
        let reloadedAfterLock = try ProjectStore.load(url: dir1)
        let reloadedSources = (reloadedAfterLock["project"] as! [String: Any])["sources"] as! [[String: Any]]
        let reloadedWords = reloadedSources[0]["words"] as! [[String: Any]]
        assert((reloadedWords[0]["locked"] as? Bool) == true)

        // Verify sync.insertedGaps persists to manifest and sync.json and reloads cleanly
        var gapProject = lockedProject
        var gapSync = gapProject["sync"] as! [String: Any]
        gapSync["insertedGaps"] = [["at": 0.75, "duration": 4.5]]
        gapProject["sync"] = gapSync
        _ = try ProjectStore.save(
            project: gapProject,
            to: dir1,
            historyEntry: ["action": "split_open_gap", "summary": "Opened 4.5s synced gap"]
        )
        let syncJsonData = try Data(contentsOf: dir1.appendingPathComponent("sync.json"))
        let syncJson = try JSONSerialization.jsonObject(with: syncJsonData) as! [String: Any]
        let savedGaps = syncJson["insertedGaps"] as? [[String: Any]]
        assert(savedGaps?.count == 1 && (savedGaps?[0]["duration"] as? Double) == 4.5)
        let reloadedAfterGap = try ProjectStore.load(url: dir1)
        let reloadedSync = (reloadedAfterGap["project"] as! [String: Any])["sync"] as! [String: Any]
        let reloadedGaps = reloadedSync["insertedGaps"] as? [[String: Any]]
        assert(reloadedGaps?.count == 1 && (reloadedGaps?[0]["at"] as? Double) == 0.75)

        // Backward compatibility: load legacy v1 single-file .podcaststudio
        let legacyURL = root.appendingPathComponent("legacy.podcaststudio")
        let legacy: [String: Any] = [
            "version": 1, "name": "Legacy",
            "sources": [["id": "s", "name": "Alice.wav", "path": sp0URL.path, "duration": 1.5]],
            "clips": [["id": "c", "sourceId": "s", "sourceStart": 0.0, "duration": 1.5, "start": 0.0, "track": 0]]
        ]
        try JSONSerialization.data(withJSONObject: legacy).write(to: legacyURL)
        let legacyLoaded = try ProjectStore.load(url: legacyURL)
        assert(legacyLoaded["directory"] == nil)
        assert((legacyLoaded["missingFiles"] as? [String])?.isEmpty == true)

        // 2. Renamed / cloud-conflict manifest (e.g. " B.podcaststudio") still hydrates transcripts, peaks, audio-processing, history
        let renamedDir = root.appendingPathComponent("renamed-project", isDirectory: true)
        try ProjectStore.copyProjectArtifacts(from: dir1, to: renamedDir)
        let renamedManifest = renamedDir.appendingPathComponent(" B.podcaststudio")
        try fm.copyItem(at: manifestURL, to: renamedManifest)
        assert(ProjectStore.isProjectDirectory(renamedDir), "isProjectDirectory should detect renamed .podcaststudio")
        let loadedRenamedFile = try ProjectStore.load(url: renamedManifest)
        assert((loadedRenamedFile["directory"] as? String) == renamedDir.path, "Renamed manifest should hydrate parent directory")
        let renamedSources = (loadedRenamedFile["project"] as! [String: Any])["sources"] as! [[String: Any]]
        assert((renamedSources[0]["words"] as? [[String: Any]])?.count == 1, "Transcript should load for renamed manifest")
        assert((renamedSources[0]["peaks"] as? [Any])?.isEmpty == false, "Peaks should load for renamed manifest")
        assert((loadedRenamedFile["history"] as? [[String: Any]])?.count == 4, "History should be copied and loaded")
        let loadedRenamedDir = try ProjectStore.load(url: renamedDir)
        assert(URL(fileURLWithPath: loadedRenamedDir["path"] as! String).resolvingSymlinksInPath().standardizedFileURL == renamedManifest.resolvingSymlinksInPath().standardizedFileURL, "Opening folder should find renamed manifest")

        // 3. Saving next to audio stores relativePath; moving whole folder tree (simulating cross-Mac Google Drive) auto-resolves
        let driveA = root.appendingPathComponent("MacA/My Drive/EP01", isDirectory: true)
        let driveAProj = driveA.appendingPathComponent("EP01 EDITOR", isDirectory: true)
        try fm.createDirectory(at: driveA, withIntermediateDirectories: true)
        let aliceA = driveA.appendingPathComponent("Alice.wav")
        try writeDummyWav(url: aliceA, seconds: 1.5)
        let nearProject: [String: Any] = [
            "version": 3, "name": "EP01 EDITOR", "mode": "single",
            "sources": [[
                "id": "s_near", "name": "Alice.wav", "path": aliceA.path,
                "duration": 1.5, "sampleRate": 16_000, "channels": 1,
                "peaks": [0.1, 0.4, 0.2],
                "transcriptionModel": "large-v3",
                "words": [["id": "w0", "text": "Hi", "start": 0.1, "end": 0.3]]
            ]],
            "clips": [["id": "c0", "sourceId": "s_near", "sourceStart": 0.0, "duration": 1.5, "start": 0.0, "track": 0]]
        ]
        _ = try ProjectStore.save(project: nearProject, to: driveAProj, forceWriteTranscripts: true)
        let savedNearManifest = try JSONSerialization.jsonObject(with: Data(contentsOf: driveAProj.appendingPathComponent("project.podcaststudio"))) as! [String: Any]
        let savedNearSources = savedNearManifest["sources"] as! [[String: Any]]
        assert((savedNearSources[0]["relativePath"] as? String) == "../Alice.wav", "Expected ../Alice.wav, got \(String(describing: savedNearSources[0]["relativePath"]))")

        // Move folder tree to simulated MacB Google Drive shortcut path
        let driveB = root.appendingPathComponent("MacB/.shortcut-targets-by-id/abc123/EP01", isDirectory: true)
        try fm.createDirectory(at: driveB.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fm.moveItem(at: driveA, to: driveB)
        let driveBProj = driveB.appendingPathComponent("EP01 EDITOR", isDirectory: true)
        let loadedOnMacB = try ProjectStore.load(url: driveBProj)
        assert((loadedOnMacB["missingFiles"] as? [String])?.isEmpty == true, "Should auto-resolve via relativePath on MacB")
        let relocatedB = loadedOnMacB["relocatedFiles"] as? [[String: Any]] ?? []
        assert(relocatedB.count == 1, "Expected 1 relocated file on MacB")
        let macBSources = (loadedOnMacB["project"] as! [String: Any])["sources"] as! [[String: Any]]
        assert(URL(fileURLWithPath: macBSources[0]["path"] as! String).resolvingSymlinksInPath().standardizedFileURL == driveB.appendingPathComponent("Alice.wav").resolvingSymlinksInPath().standardizedFileURL)

        // 4. Legacy v3.4.2 manifest WITHOUT relativePath still auto-resolves from parent dir + fileSize match
        var noRelManifest = try JSONSerialization.jsonObject(with: Data(contentsOf: driveBProj.appendingPathComponent("project.podcaststudio"))) as! [String: Any]
        var noRelSrcs = noRelManifest["sources"] as! [[String: Any]]
        noRelSrcs[0].removeValue(forKey: "relativePath")
        noRelManifest["sources"] = noRelSrcs
        try JSONSerialization.data(withJSONObject: noRelManifest, options: [.prettyPrinted]).write(to: driveBProj.appendingPathComponent("project.podcaststudio"))
        let loadedNoRel = try ProjectStore.load(url: driveBProj)
        assert((loadedNoRel["missingFiles"] as? [String])?.isEmpty == true, "Should auto-resolve parent dir even without relativePath")
        assert(URL(fileURLWithPath: ((loadedNoRel["project"] as! [String: Any])["sources"] as! [[String: Any]])[0]["path"] as! String).resolvingSymlinksInPath().standardizedFileURL == driveB.appendingPathComponent("Alice.wav").resolvingSymlinksInPath().standardizedFileURL)

        // 5. Saving while source is missing preserves fileSize, modifiedAt, and relativePath; relinkSources resolves from chosen folder
        let isolatedProj = root.appendingPathComponent("isolated-copy", isDirectory: true)
        try ProjectStore.copyProjectArtifacts(from: driveBProj, to: isolatedProj)
        try fm.copyItem(at: driveBProj.appendingPathComponent("project.podcaststudio"), to: isolatedProj.appendingPathComponent("project.podcaststudio"))
        let loadedMissing = try ProjectStore.load(url: isolatedProj)
        assert((loadedMissing["missingFiles"] as? [String])?.count == 1)
        assert((loadedMissing["missingSourceIds"] as? [String]) == ["s_near"])
        let missingProjObj = loadedMissing["project"] as! [String: Any]
        _ = try ProjectStore.save(project: missingProjObj, to: isolatedProj)
        let resavedMissing = try JSONSerialization.jsonObject(with: Data(contentsOf: isolatedProj.appendingPathComponent("project.podcaststudio"))) as! [String: Any]
        let resavedSrc = (resavedMissing["sources"] as! [[String: Any]])[0]
        assert(resavedSrc["fileSize"] != nil, "fileSize must be preserved when saving while source is missing")
        let relinkRes = ProjectStore.relinkSources(
            sources: missingProjObj["sources"] as! [[String: Any]],
            in: isolatedProj,
            selectedURLs: [driveB]
        )
        assert((relinkRes["relinkedCount"] as? Int) == 1)
        assert((relinkRes["remainingMissingIds"] as? [String])?.isEmpty == true)

        // 6. Corrupted or missing transcript for a transcribed source reports missingTranscripts/warnings
        let corruptProj = root.appendingPathComponent("corrupt-transcript", isDirectory: true)
        try ProjectStore.copyProjectArtifacts(from: driveBProj, to: corruptProj)
        try fm.copyItem(at: driveBProj.appendingPathComponent("project.podcaststudio"), to: corruptProj.appendingPathComponent("project.podcaststudio"))
        try Data("not valid json{".utf8).write(to: corruptProj.appendingPathComponent("transcripts/s_near.json"))
        let loadedCorrupt = try ProjectStore.load(url: corruptProj)
        assert((loadedCorrupt["missingTranscripts"] as? [String])?.count == 1, "Corrupt transcript must be reported")
        assert((loadedCorrupt["warnings"] as? [String])?.isEmpty == false, "Corrupt transcript must emit warning")

        // 7. Save As target directory safety & stale processedPath self-healing
        let resolvedFromExistingManifest = try ProjectStore.resolveSaveTargetDirectory(for: renamedManifest)
        assert(resolvedFromExistingManifest.standardizedFileURL == renamedDir.standardizedFileURL, "Selecting existing .podcaststudio should target its project folder, not nest")
        var blockedNonProjectFolder = false
        do {
            _ = try ProjectStore.resolveSaveTargetDirectory(for: driveB.appendingPathExtension("podcaststudio"))
        } catch {
            blockedNonProjectFolder = true
        }
        assert(blockedNonProjectFolder, "Should refuse to strip .podcaststudio into an existing non-empty audio folder")

        // Stale absolute processedPath pointing to another folder self-heals when local cache/processed/<file> exists
        let staleProcDir = root.appendingPathComponent("stale-proc", isDirectory: true)
        try ProjectStore.copyProjectArtifacts(from: dir1, to: staleProcDir)
        var staleProj = project
        var staleAP = staleProj["audioProcessing"] as! [String: Any]
        staleAP["perSource"] = ["sp0": ["processedPath": "/Users/other-mac/old-dir/cache/processed/sp0.wav", "measuredLufs": -24.0]]
        staleProj["audioProcessing"] = staleAP
        _ = try ProjectStore.save(project: staleProj, to: staleProcDir)
        let savedStaleAP = try JSONSerialization.jsonObject(with: Data(contentsOf: staleProcDir.appendingPathComponent("audio-processing.json"))) as! [String: Any]
        let savedStalePerSrc = (savedStaleAP["preprocessing"] as! [String: Any])["perSource"] as! [String: [String: Any]]
        assert((savedStalePerSrc["sp0"]?["processedPath"] as? String) == "cache/processed/sp0.wav", "Save should relativize stale processedPath when local cache exists")
        // Also test load-time self-healing when manifest itself has an old absolute processedPath
        var rawStaleManifest = try JSONSerialization.jsonObject(with: Data(contentsOf: staleProcDir.appendingPathComponent("project.podcaststudio"))) as! [String: Any]
        var rawAP = rawStaleManifest["audioProcessing"] as! [String: Any]
        rawAP["perSource"] = ["sp0": ["processedPath": "/Users/other-mac/old-dir/cache/processed/sp0.wav", "measuredLufs": -24.0]]
        rawStaleManifest["audioProcessing"] = rawAP
        try JSONSerialization.data(withJSONObject: rawStaleManifest).write(to: staleProcDir.appendingPathComponent("project.podcaststudio"))
        let healedLoaded = try ProjectStore.load(url: staleProcDir)
        assert((healedLoaded["missingProcessedCache"] as? Bool) == false, "Load should self-heal stale absolute processedPath from local cache/processed/")
        let healedSrcs = (healedLoaded["project"] as! [String: Any])["sources"] as! [[String: Any]]
        assert((healedSrcs[0]["processedPath"] as? String) == staleProcDir.appendingPathComponent("cache/processed/sp0.wav").path)

        // 8. Sub-sample sliver sanitization on load (read-only, never modifies disk) + large history line metadata extraction
        let sliverDir = root.appendingPathComponent("sliver-test", isDirectory: true)
        try ProjectStore.ensureSubdirectories(in: sliverDir)
        let sliverManifest: [String: Any] = [
            "version": 3,
            "name": "Sliver Repro",
            "mode": "single",
            "sources": [["id": "sp0", "name": "sp0.wav", "path": sp0URL.path, "duration": 2.0]],
            "clips": [
                ["id": "c_ok", "sourceId": "sp0", "sourceStart": 0.0, "start": 0.0, "duration": 1.0, "track": 0],
                ["id": "c_sliver", "sourceId": "sp0", "sourceStart": 1.0, "start": 1.0, "duration": 1.9140741642331704e-05, "track": 0]
            ]
        ]
        let sliverManifestURL = sliverDir.appendingPathComponent("project.podcaststudio")
        let sliverManifestBytes = try JSONSerialization.data(withJSONObject: sliverManifest, options: [.sortedKeys])
        try sliverManifestBytes.write(to: sliverManifestURL)
        // Write a >10 KB history line to exercise fast top-level metadata extraction
        let bigBlob = String(repeating: "x", count: 12000)
        let bigHistLine = "{\"action\":\"mute_matches\",\"seq\":42,\"state\":{\"pad\":\"\(bigBlob)\"},\"summary\":\"Muted 10 matches\",\"timestamp\":\"2026-12-16T12:00:00Z\"}\n"
        try Data(bigHistLine.utf8).write(to: sliverDir.appendingPathComponent("history.jsonl"))

        let sliverLoaded = try ProjectStore.load(url: sliverDir)
        let sliverLoadedProj = sliverLoaded["project"] as! [String: Any]
        let sliverClips = sliverLoadedProj["clips"] as! [[String: Any]]
        assert(sliverClips.count == 1 && (sliverClips[0]["id"] as? String) == "c_ok", "Positive sub-sample sliver must be sanitized on load")
        let afterSliverBytes = try Data(contentsOf: sliverManifestURL)
        assert(afterSliverBytes == sliverManifestBytes, "Load must never edit the project file on disk")
        let sliverHist = sliverLoaded["history"] as? [[String: Any]] ?? []
        assert(sliverHist.count == 1 && (sliverHist[0]["seq"] as? Int) == 42 && (sliverHist[0]["action"] as? String) == "mute_matches", "Large history.jsonl line metadata must parse cleanly")

        // Corrupt zero-duration clip must NOT be silently dropped by sanitizer
        var corruptProjDict: [String: Any] = [
            "clips": [["id": "zero", "duration": 0.0]]
        ]
        let droppedCorrupt = ProjectStore.sanitizeSubSampleSlivers(in: &corruptProjDict)
        assert(droppedCorrupt == 0 && (corruptProjDict["clips"] as! [[String: Any]]).count == 1, "Zero-duration clips must remain for strict validation rejection")

        // 9. Fragmented timeline (>500 clips) writes compact routine history entries & keeps large-log tail/seq fast
        let fragDir = root.appendingPathComponent("frag-history", isDirectory: true)
        try ProjectStore.ensureSubdirectories(in: fragDir)
        let fragClips: [[String: Any]] = (0..<600).map { i in
            ["id": "fc\(i)", "sourceId": "sp0", "sourceStart": 0.0, "duration": 0.01, "start": Double(i) * 0.02, "track": 0]
        }
        let fragProj: [String: Any] = [
            "version": 3, "name": "Frag", "mode": "single",
            "sources": [["id": "sp0", "name": "Alice.wav", "path": sp0URL.path, "duration": 1.5]],
            "clips": fragClips
        ]
        // First save (seq=1) keeps full state; second save (routine move_segment) writes compact metadata; milestone keeps full state
        let f1 = try ProjectStore.save(project: fragProj, to: fragDir, historyEntry: ["action": "import", "summary": "Imported"])
        assert((f1["historyCount"] as? Int) == 1)
        let f2 = try ProjectStore.save(project: fragProj, to: fragDir, historyEntry: ["action": "move_segment", "summary": "Moved"])
        assert((f2["historyCount"] as? Int) == 2)
        let f3 = try ProjectStore.save(project: fragProj, to: fragDir, historyEntry: ["action": "remove_silence_in_place", "summary": "Removed silence"])
        assert((f3["historyCount"] as? Int) == 3)
        let fragHistLines = try String(contentsOf: fragDir.appendingPathComponent("history.jsonl"), encoding: .utf8)
            .split(separator: "\n", omittingEmptySubsequences: true)
        assert(fragHistLines.count == 3)
        let line2Obj = try JSONSerialization.jsonObject(with: Data(fragHistLines[1].utf8)) as! [String: Any]
        assert(line2Obj["state"] == nil && (line2Obj["clipCount"] as? Int) == 600, "Routine edit on >500-clip project should omit full clip dump")
        let line3Obj = try JSONSerialization.jsonObject(with: Data(fragHistLines[2].utf8)) as! [String: Any]
        assert(line3Obj["state"] != nil, "Milestone edit should retain full state snapshot")
        let fragLoaded = try ProjectStore.load(url: fragDir)
        assert((fragLoaded["historyCount"] as? Int) == 3 && (fragLoaded["history"] as? [[String: Any]])?.count == 3)

        // 10. Split-stereo project persists channelIndex/sourceChannels, regenerates per-channel peaks, and relinks both channels from one file
        let stereoDir = root.appendingPathComponent("stereo-media", isDirectory: true)
        try FileManager.default.createDirectory(at: stereoDir, withIntermediateDirectories: true)
        let stereoFileURL = stereoDir.appendingPathComponent("dual_hosts.wav")
        let stereoSR = 48_000
        var stereoWav = AudioEngine.wavHeader(dataSize: UInt32(stereoSR * 2 * 4), sampleRate: UInt32(stereoSR), channels: 2)
        for frame in 0..<(stereoSR * 2) {
            var lLE: Int16 = (frame < stereoSR ? Int16(sin(Double(frame) / Double(stereoSR) * 440 * 2 * .pi) * 10_000) : 0).littleEndian
            var rLE: Int16 = (frame >= stereoSR ? Int16(sin(Double(frame) / Double(stereoSR) * 880 * 2 * .pi) * 10_000) : 0).littleEndian
            withUnsafeBytes(of: &lLE) { stereoWav.append(contentsOf: $0) }
            withUnsafeBytes(of: &rLE) { stereoWav.append(contentsOf: $0) }
        }
        try stereoWav.write(to: stereoFileURL)
        let splitSources = try AudioEngine.inspectSplitStereo(url: stereoFileURL)
        let stereoProjDir = root.appendingPathComponent("stereo-proj", isDirectory: true)
        let stereoProj: [String: Any] = [
            "version": 2, "name": "Stereo Show", "mode": "multispeaker",
            "sync": ["locked": true, "method": "aligned"],
            "tracks": [
                ["id": 0, "name": "Host L", "role": "speaker", "sourceId": splitSources[0]["id"]!, "syncOffset": 0.0, "syncMethod": "aligned"],
                ["id": 1, "name": "Host R", "role": "speaker", "sourceId": splitSources[1]["id"]!, "syncOffset": 0.0, "syncMethod": "aligned"]
            ],
            "sources": splitSources,
            "clips": [
                ["id": "cL", "sourceId": splitSources[0]["id"]!, "sourceStart": 0.0, "duration": 2.0, "start": 0.0, "track": 0],
                ["id": "cR", "sourceId": splitSources[1]["id"]!, "sourceStart": 0.0, "duration": 2.0, "start": 0.0, "track": 1]
            ]
        ]
        _ = try ProjectStore.save(project: stereoProj, to: stereoProjDir)
        // Delete cached peaks so load regenerates per-channel peaks from stereoFileURL
        try? FileManager.default.removeItem(at: stereoProjDir.appendingPathComponent("cache/peaks/\(splitSources[0]["id"]!).json"))
        try? FileManager.default.removeItem(at: stereoProjDir.appendingPathComponent("cache/peaks/\(splitSources[1]["id"]!).json"))
        let stereoLoaded = try ProjectStore.load(url: stereoProjDir)
        let stereoLoadedProj = stereoLoaded["project"] as! [String: Any]
        let stereoLoadedSources = stereoLoadedProj["sources"] as! [[String: Any]]
        assert(stereoLoadedSources.count == 2)
        assert((stereoLoadedSources[0]["channelIndex"] as? Int) == 0 && (stereoLoadedSources[1]["channelIndex"] as? Int) == 1)
        assert((stereoLoadedSources[0]["sourceChannels"] as? Int) == 2 && (stereoLoadedSources[1]["sourceChannels"] as? Int) == 2)
        let regenL = stereoLoadedSources[0]["peaks"] as! [Double]
        let regenR = stereoLoadedSources[1]["peaks"] as! [Double]
        assert((regenL[10..<90].max() ?? 0) > 0.2 && (regenL[110..<190].max() ?? 1) < 0.001, "Regenerated Left peaks must stay isolated")
        assert((regenR[10..<90].max() ?? 1) < 0.001 && (regenR[110..<190].max() ?? 0) > 0.2, "Regenerated Right peaks must stay isolated")
        // Relocate stereo file to a renamed path and verify one selection relinks BOTH L and R sources
        let relocatedDir = root.appendingPathComponent("relocated-stereo", isDirectory: true)
        try FileManager.default.createDirectory(at: relocatedDir, withIntermediateDirectories: true)
        let movedStereoURL = relocatedDir.appendingPathComponent("dual_hosts_renamed.wav")
        try FileManager.default.moveItem(at: stereoFileURL, to: movedStereoURL)
        let stereoRelinkRes = ProjectStore.relinkSources(sources: stereoLoadedSources, in: stereoProjDir, selectedURLs: [movedStereoURL])
        assert((stereoRelinkRes["relinkedCount"] as? Int) == 2, "Selecting one stereo file must relink both L and R sources")

        // 11. v4.0.0 collapsedTrackGroups persists in manifest & milestone history and round-trips cleanly
        assert(ProjectStore.studioVersion == "4.0.0", "Expected studioVersion 4.0.0, got \(ProjectStore.studioVersion)")
        let collapsedDir = root.appendingPathComponent("collapsed-proj", isDirectory: true)
        var collapsedProj = project
        collapsedProj["collapsedTrackGroups"] = [[
            "id": "ctg_1",
            "name": "Alice + Bob",
            "trackIds": [0, 1],
            "color": "#87b9c8",
            "muted": false,
            "gain": 1.2,
            "volumeRegions": [["id": "gvr1", "start": 0.1, "end": 0.3, "gain": 0.8, "ramp": 0.05]]
        ]]
        let cSave = try ProjectStore.save(
            project: collapsedProj,
            to: collapsedDir,
            historyEntry: ["action": "collapse_tracks", "summary": "Collapsed 2 tracks into Alice + Bob"]
        )
        assert((cSave["historyCount"] as? Int) == 1)
        let cManifest = try JSONSerialization.jsonObject(with: Data(contentsOf: collapsedDir.appendingPathComponent("project.podcaststudio"))) as! [String: Any]
        assert((cManifest["studioVersion"] as? String) == "4.0.0")
        let savedGroups = cManifest["collapsedTrackGroups"] as? [[String: Any]]
        assert(savedGroups?.count == 1 && (savedGroups?[0]["id"] as? String) == "ctg_1")
        let cLoaded = try ProjectStore.load(url: collapsedDir)
        let cLoadedProj = cLoaded["project"] as! [String: Any]
        let loadedGroups = cLoadedProj["collapsedTrackGroups"] as? [[String: Any]]
        assert(loadedGroups?.count == 1 && (loadedGroups?[0]["name"] as? String) == "Alice + Bob")
        assert((loadedGroups?[0]["trackIds"] as? [Int]) == [0, 1])
        assert(((loadedGroups?[0]["volumeRegions"] as? [[String: Any]])?.count) == 1)
        let cHistLines = try String(contentsOf: collapsedDir.appendingPathComponent("history.jsonl"), encoding: .utf8)
            .split(separator: "\n", omittingEmptySubsequences: true)
        let cHistObj = try JSONSerialization.jsonObject(with: Data(cHistLines[0].utf8)) as! [String: Any]
        let cHistState = cHistObj["state"] as? [String: Any]
        assert(((cHistState?["collapsedTrackGroups"] as? [[String: Any]])?.count) == 1, "Milestone history snapshot must persist collapsedTrackGroups")

        print("PASS: ProjectStore directory structure, renamed manifests, relative/parent path resolution, relinking, Save As safety, cloud transcript warnings, stale processedPath self-healing, sub-sample sliver sanitization, fragmented history compaction, recent list, legacy load, split-stereo persistence/relink, and v4.0.0 collapsedTrackGroups.")
    }
}
