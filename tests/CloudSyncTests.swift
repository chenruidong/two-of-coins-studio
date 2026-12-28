import Foundation
import CoreMedia

@main struct CloudSyncTests {
    static func writeWav(url: URL, seconds: Double = 1.0, channels: UInt16 = 1, freq: Double = 440.0) throws {
        let sr = 16_000
        let count = Int(Double(sr) * seconds)
        let dataSize = UInt32(count * Int(channels) * 2)
        var data = AudioEngine.wavHeader(dataSize: dataSize, sampleRate: UInt32(sr), channels: channels)
        for i in 0..<count {
            let s0 = Int16(sin(Double(i) / Double(sr) * freq * 2 * .pi) * 7000).littleEndian
            withUnsafeBytes(of: s0) { data.append(contentsOf: $0) }
            if channels == 2 {
                let s1 = Int16(sin(Double(i) / Double(sr) * (freq * 1.5) * 2 * .pi) * 7000).littleEndian
                withUnsafeBytes(of: s1) { data.append(contentsOf: $0) }
            }
        }
        try data.write(to: url, options: .atomic)
    }

    static func expect(_ condition: @autoclosure () -> Bool, _ message: String) throws {
        if !condition() {
            throw StudioError.message("FAIL: \(message)")
        }
    }

    static func main() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent("cloudsync-test-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }

        let macRawDir = root.appendingPathComponent("mac-raw", isDirectory: true)
        let macProjectsDir = root.appendingPathComponent("mac-projects", isDirectory: true)
        let icloudDir = root.appendingPathComponent("icloud-drive", isDirectory: true)
        let ipadLocalMediaDir = root.appendingPathComponent("ipad-local-media", isDirectory: true)
        let localProcessedDir = root.appendingPathComponent("local-processed", isDirectory: true)
        let transferDir = root.appendingPathComponent("airdrop-transfer", isDirectory: true)

        for d in [macRawDir, macProjectsDir, icloudDir, ipadLocalMediaDir, localProcessedDir] {
            try fm.createDirectory(at: d, withIntermediateDirectories: true)
        }

        setenv("TWOOFCOINS_PROJECTS_DIR", macProjectsDir.path, 1)
        setenv("TWOOFCOINS_ICLOUD_DIR", icloudDir.path, 1)
        setenv("TWOOFCOINS_LOCAL_MEDIA_DIR", ipadLocalMediaDir.path, 1)
        setenv("TWOOFCOINS_LOCAL_PROCESSED_DIR", localProcessedDir.path, 1)
        CloudSyncManager.invalidateCachedRoot()

        let aliceURL = macRawDir.appendingPathComponent("Alice.wav")
        let bobURL = macRawDir.appendingPathComponent("Bob.wav")
        let stereoURL = macRawDir.appendingPathComponent("StereoHosts.wav")
        try writeWav(url: aliceURL, seconds: 1.5, channels: 1, freq: 330)
        try writeWav(url: bobURL, seconds: 1.5, channels: 1, freq: 520)
        try writeWav(url: stereoURL, seconds: 1.5, channels: 2, freq: 440)

        var aliceSrc = try AudioEngine.inspect(url: aliceURL)
        aliceSrc["id"] = "s_alice"
        aliceSrc["words"] = [
            ["id": "w0", "text": "hello", "start": 0.1, "end": 0.4],
            ["id": "w1", "text": "um", "start": 0.5, "end": 0.7]
        ]
        aliceSrc["transcriptionModel"] = "large-v3"
        var bobSrc = try AudioEngine.inspect(url: bobURL)
        bobSrc["id"] = "s_bob"
        var stereoPair = try AudioEngine.inspectSplitStereo(url: stereoURL)
        stereoPair[0]["id"] = "s_st_l"
        stereoPair[1]["id"] = "s_st_r"

        // 1. Create a local Mac project with a large processed WAV cache
        let localProjDir = try ProjectStore.createProjectDirectory(preferredName: "Ep 42 Test")
        let fakeProcWav = localProjDir.appendingPathComponent("cache/processed/s_alice_processed.wav")
        try Data(repeating: 0x42, count: 65_536).write(to: fakeProcWav)
        aliceSrc["processedPath"] = fakeProcWav.path

        let macProject: [String: Any] = [
            "version": 3,
            "name": "Ep 42 Test",
            "mode": "multispeaker",
            "sources": [aliceSrc, bobSrc, stereoPair[0], stereoPair[1]],
            "tracks": [
                ["id": 0, "name": "Alice", "role": "speaker", "sourceId": "s_alice", "syncOffset": 0.0, "gain": 1.0, "muted": false, "solo": false, "includeInExport": true],
                ["id": 1, "name": "Bob", "role": "speaker", "sourceId": "s_bob", "syncOffset": 0.0, "gain": 1.0, "muted": false, "solo": false, "includeInExport": true],
                ["id": 2, "name": "Stereo L", "role": "speaker", "sourceId": "s_st_l", "syncOffset": 0.0, "gain": 1.0, "muted": false, "solo": false, "includeInExport": true],
                ["id": 3, "name": "Stereo R", "role": "speaker", "sourceId": "s_st_r", "syncOffset": 0.0, "gain": 1.0, "muted": false, "solo": false, "includeInExport": true]
            ],
            "sync": ["locked": true, "method": "aligned"],
            "collapsedTrackGroups": [[
                "id": "ctg_cloud_1",
                "name": "Stereo L + Stereo R",
                "trackIds": [2, 3],
                "color": "#87b9c8",
                "muted": false,
                "gain": 1.1
            ]],
            "audioProcessing": [
                "enabled": true,
                "perSource": [
                    "s_alice": ["processedPath": fakeProcWav.path]
                ]
            ],
            "clips": [
                ["id": "c0", "sourceId": "s_alice", "sourceStart": 0.0, "duration": 0.8, "start": 0.0, "track": 0],
                ["id": "c1", "sourceId": "s_alice", "sourceStart": 0.8, "duration": 0.7, "start": 0.8, "track": 0],
                ["id": "c2", "sourceId": "s_bob", "sourceStart": 0.0, "duration": 1.5, "start": 0.0, "track": 1],
                ["id": "c3", "sourceId": "s_st_l", "sourceStart": 0.0, "duration": 1.5, "start": 0.0, "track": 2],
                ["id": "c4", "sourceId": "s_st_r", "sourceStart": 0.0, "duration": 1.5, "start": 0.0, "track": 3]
            ]
        ]

        _ = try ProjectStore.save(project: macProject, to: localProjDir, forceWriteTranscripts: true)

        // 2. Mac publishes project to iCloud
        let published = try CloudSyncManager.publishToCloud(project: macProject, from: localProjDir, isIPad: false)
        guard let cloudProjPath = published["directory"] as? String else {
            throw StudioError.message("publishToCloud did not return directory")
        }
        let cloudProjDir = URL(fileURLWithPath: cloudProjPath, isDirectory: true)
        let syncId = (published["projectKey"] as? String) ?? ""
        try expect(!syncId.isEmpty, "syncId should be generated")
        try expect(CloudSyncManager.isCloudProjectDirectory(cloudProjDir), "published directory must be recognized as cloud project")
        try expect(fm.fileExists(atPath: cloudProjDir.appendingPathComponent("project.podcaststudio").path), "cloud manifest must exist")
        try expect(fm.fileExists(atPath: cloudProjDir.appendingPathComponent("transcripts/s_alice.json").path), "transcript must sync to iCloud")
        try expect(fm.fileExists(atPath: cloudProjDir.appendingPathComponent("cache/peaks/s_alice.u16").path), "compact u16 peaks must be written for iCloud")

        // Verify NO huge processed WAVs or raw audio files were uploaded to iCloud
        let cloudProcFiles = (try? fm.contentsOfDirectory(atPath: cloudProjDir.appendingPathComponent("cache/processed").path)) ?? []
        try expect(cloudProcFiles.isEmpty, "iCloud cache/processed must remain empty (no huge WAV uploads)")
        let localProcCopy = LocalMediaVault.processedCacheDirectory(for: syncId).appendingPathComponent("s_alice_processed.wav")
        try expect(fm.fileExists(atPath: localProcCopy.path), "Mac's processed WAV should be preserved in device-local ProcessedCache")

        // 3. Mac exports source copies for iPad transfer (deduplicating split-stereo L/R to 1 physical file)
        let exported = try CloudSyncManager.exportSourceCopiesForTransfer(
            sources: macProject["sources"] as! [[String: Any]],
            to: transferDir
        )
        try expect((exported["copiedCount"] as? Int) == 3, "Expected 3 unique source files exported (got \(exported["copiedCount"] ?? -1))")
        try expect(fm.fileExists(atPath: transferDir.appendingPathComponent("Alice.wav").path), "Alice.wav exported")
        try expect(fm.fileExists(atPath: transferDir.appendingPathComponent("Bob.wav").path), "Bob.wav exported")
        try expect(fm.fileExists(atPath: transferDir.appendingPathComponent("StereoHosts.wav").path), "StereoHosts.wav exported once")

        // 4. Simulate iPad opening the synced project while Mac's raw paths don't exist on iPad
        // Temporarily move Mac's raw dir aside during the iPad simulation so iPad cannot accidentally see Mac's paths!
        let macRawHidden = root.appendingPathComponent("mac-raw-hidden", isDirectory: true)
        try fm.moveItem(at: macRawDir, to: macRawHidden)

        let ipadLoadedBeforeCopy = try CloudSyncManager.loadProject(url: cloudProjDir, isIPad: true)
        let missingBefore = (ipadLoadedBeforeCopy["missingSourceIds"] as? [String]) ?? []
        try expect(missingBefore.count == 4, "Before copying audio to iPad, all 4 sources should report missing (got \(missingBefore.count))")
        let ipadProjBefore = ipadLoadedBeforeCopy["project"] as! [String: Any]
        let loadedSourcesBefore = ipadProjBefore["sources"] as! [[String: Any]]
        let aliceLoadedBefore = loadedSourcesBefore.first { ($0["id"] as? String) == "s_alice" }!
        try expect((aliceLoadedBefore["words"] as? [[String: Any]])?.count == 2, "Synced transcript should already be readable on iPad before copying audio")
        try expect((aliceLoadedBefore["peaks"] as? [Float])?.isEmpty == false, "Synced compact u16 waveforms should already load on iPad")

        // 5. iPad copies source audio into LocalMediaVault from the transfer folder
        let copyResult = try LocalMediaVault.copySourcesToLocalVault(
            sources: loadedSourcesBefore,
            selectedURLs: [transferDir],
            projectKey: syncId,
            projectDirectory: cloudProjDir
        )
        try expect((copyResult["relinkedCount"] as? Int) == 4, "All 4 logical sources must resolve on iPad")
        try expect((copyResult["copiedCount"] as? Int) == 3, "Split-stereo pair must share 1 physical file copy on iPad")
        try expect(((copyResult["remainingMissingIds"] as? [String]) ?? []).isEmpty, "Zero sources should remain missing on iPad")

        // Verify local vault files are excluded from iCloud device backup
        let vaultPaths = LocalMediaVault.localSourcePaths(for: syncId)
        try expect(vaultPaths.count == 4, "LocalMediaVault must map all 4 sources")
        try expect(vaultPaths["s_st_l"] == vaultPaths["s_st_r"], "Split-stereo L & R must point to the exact same local file")
        for (_, p) in vaultPaths {
            let excluded = try URL(fileURLWithPath: p).resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup
            try expect(excluded == true, "Local media vault copy must have isExcludedFromBackup = true")
        }

        // Reload on iPad — should auto-resolve all 4 sources from LocalMediaVault!
        let ipadLoadedReady = try CloudSyncManager.loadProject(url: cloudProjDir, isIPad: true)
        try expect(((ipadLoadedReady["missingSourceIds"] as? [String]) ?? []).isEmpty, "iPad reload must auto-resolve all local copies")
        var ipadProj = ipadLoadedReady["project"] as! [String: Any]
        try ProjectValidator.validateProject(ipadProj)
        // Confirm AudioEngine can render directly from iPad's local copies!
        let renderedOnIPad = try AudioEngine.render(payload: ipadProj)
        try expect(CMTimeGetSeconds(renderedOnIPad.composition.duration) > 1.4, "iPad AudioEngine must render local copies cleanly")

        // 6. iPad toggles mute ON for clip c0 and saves back to iCloud!
        var ipadClips = ipadProj["clips"] as! [[String: Any]]
        ipadClips[0]["muted"] = true
        ipadProj["clips"] = ipadClips
        let ipadSaveRes = try CloudSyncManager.saveProject(
            project: ipadProj,
            to: cloudProjDir,
            isIPad: true,
            historyEntry: ["action": "mute_segment", "summary": "Muted segment on iPad"]
        )
        let savedCS = ipadSaveRes["cloudSync"] as? [String: Any]
        try expect((savedCS?["revision"] as? Int) == 2, "iPad save must bump cloudSync revision to 2")

        // Inspect raw iCloud manifest JSON: Mac's canonical paths MUST be intact (NOT overwritten with iPad vault paths!)
        let rawManifestData = try Data(contentsOf: cloudProjDir.appendingPathComponent("project.podcaststudio"))
        let rawManifest = try JSONSerialization.jsonObject(with: rawManifestData) as! [String: Any]
        let rawSources = rawManifest["sources"] as! [[String: Any]]
        for rs in rawSources {
            let p = (rs["path"] as? String) ?? ""
            try expect(!LocalMediaVault.isInsideVault(p), "iPad save must NEVER write LocalMediaVault path into iCloud manifest: \(p)")
            try expect(p.hasPrefix(macRawDir.resolvingSymlinksInPath().standardizedFileURL.path) || p.hasPrefix(macRawDir.path), "Mac canonical source path must be preserved in iCloud manifest: \(p)")
        }

        // 7. Bring Mac's raw dir back and reopen synced project on Mac!
        try fm.moveItem(at: macRawHidden, to: macRawDir)
        let macReloaded = try CloudSyncManager.loadProject(url: cloudProjDir, isIPad: false)
        try expect(((macReloaded["missingSourceIds"] as? [String]) ?? []).isEmpty, "Mac reopen must find all original recordings with zero missing files")
        let macReloadedProj = macReloaded["project"] as! [String: Any]
        try ProjectValidator.validateProject(macReloadedProj)
        let macClips = macReloadedProj["clips"] as! [[String: Any]]
        let c0 = macClips.first { ($0["id"] as? String) == "c0" }!
        try expect((c0["muted"] as? Bool) == true, "iPad's mute toggle must sync cleanly to Mac")
        let macGroups = macReloadedProj["collapsedTrackGroups"] as? [[String: Any]]
        try expect(macGroups?.count == 1 && (macGroups?[0]["id"] as? String) == "ctg_cloud_1", "collapsedTrackGroups must survive Mac -> iCloud -> iPad save -> Mac reload")

        // Verify recent list finds the synced project on both Mac and iPad
        let recentOnIPad = CloudSyncManager.listAllRecentProjects(limit: 10, isIPad: true)
        let entry = recentOnIPad.first { ($0["syncId"] as? String) == syncId }
        try expect(entry != nil && (entry?["isCloud"] as? Bool) == true, "Synced project must appear in recent list with isCloud=true")
        try expect((entry?["localMediaCached"] as? Int) == 4 && (entry?["localMediaTotal"] as? Int) == 4, "Recent list on iPad must report 4/4 cached audio")

        // 8. Remove local copies on iPad — frees space while preserving canonical paths & iCloud edits
        let freed = try LocalMediaVault.removeLocalCopies(for: syncId)
        try expect(freed > 0, "Removing local audio copies must report freed bytes")
        try expect(LocalMediaVault.localSourcePaths(for: syncId).isEmpty, "Local media paths should be empty after removal")
        try expect(LocalMediaVault.canonicalSources(for: syncId).count == 4, "Canonical Mac paths must remain preserved after clearing local iPad copies")

        print("PASS: Mac ↔ iPad iCloud sync, LocalMediaVault (excluded from backup + split-stereo dedup), canonical Mac path preservation, processed cache isolation, mute edit round-trip, and local cache cleanup.")
    }
}
