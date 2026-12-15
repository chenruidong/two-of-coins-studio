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

        print("PASS: ProjectStore directory structure, pointer-only manifest, transcripts, sync, audio-processing, jsonl history, peak regeneration, recent list, and legacy load.")
    }
}
