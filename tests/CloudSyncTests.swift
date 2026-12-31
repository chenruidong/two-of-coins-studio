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

        // 9. Second Mac (e.g. family member's Mac with different home directory/audio paths) on shared iCloud folder:
        //    locates audio once, remembers its own localExternalPath, edits & saves WITHOUT clobbering Mac A's paths!
        let macBRawDir = root.appendingPathComponent("mac-b-raw", isDirectory: true)
        let macBLocalMediaDir = root.appendingPathComponent("mac-b-local-media", isDirectory: true)
        try fm.createDirectory(at: macBRawDir, withIntermediateDirectories: true)
        try fm.createDirectory(at: macBLocalMediaDir, withIntermediateDirectories: true)
        try fm.copyItem(at: aliceURL, to: macBRawDir.appendingPathComponent("Alice.wav"))
        try fm.copyItem(at: bobURL, to: macBRawDir.appendingPathComponent("Bob.wav"))
        try fm.copyItem(at: stereoURL, to: macBRawDir.appendingPathComponent("StereoHosts.wav"))

        // Switch environment to Mac B and hide Mac A's raw directory
        try fm.moveItem(at: macRawDir, to: macRawHidden)
        setenv("TWOOFCOINS_LOCAL_MEDIA_DIR", macBLocalMediaDir.path, 1)

        let macBFirstLoad = try CloudSyncManager.loadProject(url: cloudProjDir, isIPad: false)
        try expect(((macBFirstLoad["missingSourceIds"] as? [String]) ?? []).count == 4, "Mac B first load should report 4 missing sources before locating")
        var macBProj = macBFirstLoad["project"] as! [String: Any]
        let macBSources = macBProj["sources"] as! [[String: Any]]
        let macBRelink = ProjectStore.relinkSources(sources: macBSources, in: cloudProjDir, selectedURLs: [macBRawDir])
        let macBResolved = (macBRelink["resolved"] as? [String: [String: Any]]) ?? [:]
        try expect(macBResolved.count == 4, "Mac B should relink all 4 sources from mac-b-raw")

        // Record Mac B's external local paths (mirrors App.swift relinkSources) and update runtime sources
        var updatedMacBSources = macBSources
        for i in updatedMacBSources.indices {
            guard let sid = updatedMacBSources[i]["id"] as? String,
                  let patch = macBResolved[sid],
                  let newPath = patch["path"] as? String else { continue }
            let cPath = (updatedMacBSources[i]["canonicalPath"] as? String) ?? (updatedMacBSources[i]["path"] as? String)
            let cRel = (updatedMacBSources[i]["canonicalRelativePath"] as? String) ?? (updatedMacBSources[i]["relativePath"] as? String)
            LocalMediaVault.recordExternalSourcePath(
                sourceId: sid,
                localPath: newPath,
                projectKey: syncId,
                canonicalPath: cPath,
                canonicalRelativePath: cRel
            )
            updatedMacBSources[i]["path"] = newPath
        }
        macBProj["sources"] = updatedMacBSources
        var macBClips = macBProj["clips"] as! [[String: Any]]
        macBClips[1]["muted"] = true
        macBProj["clips"] = macBClips

        // Mac B saves edit to the shared iCloud project
        let macBSave = try CloudSyncManager.saveProject(
            project: macBProj,
            to: cloudProjDir,
            isIPad: false,
            historyEntry: ["action": "mute_segment", "summary": "Muted c1 on Mac B"]
        )
        try expect(((macBSave["cloudSync"] as? [String: Any])?["revision"] as? Int) == 3, "Mac B save must bump revision to 3")

        // Shared manifest must STILL preserve Mac A's canonical paths (no Mac A <-> Mac B path ping-pong!)
        let manifestAfterMacBData = try Data(contentsOf: cloudProjDir.appendingPathComponent("project.podcaststudio"))
        let manifestAfterMacB = try JSONSerialization.jsonObject(with: manifestAfterMacBData) as! [String: Any]
        for rs in (manifestAfterMacB["sources"] as! [[String: Any]]) {
            let p = (rs["path"] as? String) ?? ""
            try expect(p.hasPrefix(macRawDir.resolvingSymlinksInPath().standardizedFileURL.path) || p.hasPrefix(macRawDir.path), "Mac B save must preserve Mac A's canonical source path in shared manifest, got: \(p)")
        }

        // Mac B reloads later (with Mac A's dir still absent) -> ZERO missing files!
        let macBSecondLoad = try CloudSyncManager.loadProject(url: cloudProjDir, isIPad: false)
        try expect(((macBSecondLoad["missingSourceIds"] as? [String]) ?? []).isEmpty, "Mac B reload must auto-resolve all 4 sources from its per-Mac local path map")
        let macBSecondSources = (macBSecondLoad["project"] as! [String: Any])["sources"] as! [[String: Any]]
        for s in macBSecondSources {
            let p = (s["path"] as? String) ?? ""
            try expect(p.hasPrefix(macBRawDir.resolvingSymlinksInPath().standardizedFileURL.path) || p.hasPrefix(macBRawDir.path), "Mac B reload must resolve runtime path to mac-b-raw: \(p)")
        }

        // Switch back to Mac A (Mac A's dir restored, Mac B's dir hidden) -> ZERO missing files AND sees Mac B's mute edit!
        let macBRawHidden = root.appendingPathComponent("mac-b-raw-hidden", isDirectory: true)
        try fm.moveItem(at: macBRawDir, to: macBRawHidden)
        try fm.moveItem(at: macRawHidden, to: macRawDir)
        setenv("TWOOFCOINS_LOCAL_MEDIA_DIR", ipadLocalMediaDir.path, 1)

        let macAReloadAfterMacB = try CloudSyncManager.loadProject(url: cloudProjDir, isIPad: false)
        try expect(((macAReloadAfterMacB["missingSourceIds"] as? [String]) ?? []).isEmpty, "Mac A must reload with zero missing files after Mac B edit")
        let macAReloadedClips = (macAReloadAfterMacB["project"] as! [String: Any])["clips"] as! [[String: Any]]
        let c1OnMacA = macAReloadedClips.first { ($0["id"] as? String) == "c1" }!
        try expect((c1OnMacA["muted"] as? Bool) == true, "Mac B's mute edit on c1 must sync cleanly to Mac A")

        // 10. Shared custom folder root resolution handles both parent folder and directly-linked `projects/` folder,
        //     and recent listing surfaces evicted `.project.podcaststudio.icloud` placeholders cleanly.
        let sharedParent = root.appendingPathComponent("SharedParent", isDirectory: true)
        let sharedProjects = sharedParent.appendingPathComponent("projects", isDirectory: true)
        try fm.createDirectory(at: sharedProjects, withIntermediateDirectories: true)
        try expect(
            CloudSyncManager.projectsDirectory(for: sharedParent).standardizedFileURL.path == sharedProjects.standardizedFileURL.path,
            "Parent shared folder should resolve to nested projects/ directory"
        )
        try expect(
            CloudSyncManager.projectsDirectory(for: sharedProjects).standardizedFileURL.path == sharedProjects.standardizedFileURL.path,
            "Directly linking projects/ folder must not nest projects/projects/"
        )
        let evictedProjDir = icloudDir.appendingPathComponent("projects/evicted_episode", isDirectory: true)
        try fm.createDirectory(at: evictedProjDir, withIntermediateDirectories: true)
        try Data("stub".utf8).write(to: evictedProjDir.appendingPathComponent(".project.podcaststudio.icloud"))
        let recentWithPlaceholder = CloudSyncManager.listAllRecentProjects(limit: 20, isIPad: true)
        let evictedEntry = recentWithPlaceholder.first { ($0["name"] as? String) == "evicted_episode" }
        try expect(evictedEntry != nil && (evictedEntry?["cloudStatus"] as? String) == "cloudOnly", "Evicted .icloud manifest placeholder must appear as cloudOnly in recent projects")

        // 11. Single-project folder linking must resolve to itself (never nest projects/) and list the project;
        //     and evicted `.icloud` transcript placeholders that materialize asynchronously must hydrate on iPad load.
        try expect(
            CloudSyncManager.projectsDirectory(for: cloudProjDir).standardizedFileURL.path == cloudProjDir.standardizedFileURL.path,
            "Directly linking a single project folder must not append projects/"
        )
        let recentFromSingleProjectRoot = ProjectStore.listRecentProjects(limit: 10, extraRoots: [(cloudProjDir, true)])
        try expect(
            recentFromSingleProjectRoot.contains { ($0["syncId"] as? String) == syncId },
            "Directly linked single project directory must appear in recent projects"
        )

        let aliceTranscriptURL = cloudProjDir.appendingPathComponent("transcripts/s_alice.json")
        let aliceTranscriptBackup = try Data(contentsOf: aliceTranscriptURL)
        let alicePlaceholderURL = ProjectStore.cloudPlaceholderURL(for: aliceTranscriptURL)
        try fm.removeItem(at: aliceTranscriptURL)
        try Data("icloud-placeholder".utf8).write(to: alicePlaceholderURL)

        // Simulate iCloud materializing the evicted transcript ~250ms after iPad starts loading
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.25) {
            try? aliceTranscriptBackup.write(to: aliceTranscriptURL, options: .atomic)
            try? FileManager.default.removeItem(at: alicePlaceholderURL)
        }
        let hydratedReload = try CloudSyncManager.loadProject(url: cloudProjDir, isIPad: true)
        let hydratedMissingTranscripts = (hydratedReload["missingTranscripts"] as? [String]) ?? []
        try expect(hydratedMissingTranscripts.isEmpty, "Async-materializing iCloud transcript placeholder must not be reported missing (got \(hydratedMissingTranscripts))")
        let hydratedSources = (hydratedReload["project"] as! [String: Any])["sources"] as! [[String: Any]]
        let hydratedAlice = hydratedSources.first { ($0["id"] as? String) == "s_alice" }!
        try expect((hydratedAlice["words"] as? [[String: Any]])?.count == 2, "Async-materializing iCloud transcript must hydrate all words on iPad load")

        // 12. Direct iPad recording allocator creates backup-excluded unique WAV paths in LocalMediaVault
        let fixedDate = Date(timeIntervalSince1970: 1_798_600_000)
        let recURL1 = try LocalMediaVault.allocateRecordingURL(projectKey: syncId, date: fixedDate)
        try expect(LocalMediaVault.isInsideVault(recURL1.path), "Allocated recording URL must reside inside LocalMediaVault")
        try expect(recURL1.pathExtension == "wav", "Direct recording must allocate .wav file")
        try Data("RIFF".utf8).write(to: recURL1)
        let recURL2 = try LocalMediaVault.allocateRecordingURL(projectKey: syncId, date: fixedDate)
        try expect(recURL2.path != recURL1.path && recURL2.lastPathComponent.contains("(2).wav"), "Colliding recording timestamp must deduplicate cleanly (got \(recURL2.lastPathComponent))")
        let recDirVals = try recURL1.deletingLastPathComponent().resourceValues(forKeys: [.isExcludedFromBackupKey])
        try expect(recDirVals.isExcludedFromBackup == true, "Recording vault directory must be excluded from iCloud Backup")

        // 13. Switching active iCloud root makes an already-synced project in the old root report
        //     inActiveCloudRoot == false, and publishToCloud publishes it into the NEW active root
        //     while keeping LocalMediaVault copies mapped and raw audio out of iCloud.
        let ipadStartedKey = UUID().uuidString
        let ipadRecURL = try LocalMediaVault.allocateRecordingURL(projectKey: ipadStartedKey, preferredStem: "HostTake", date: fixedDate)
        try writeWav(url: ipadRecURL, seconds: 1.0, channels: 1, freq: 380)
        var ipadRecSrc = try AudioEngine.inspect(url: ipadRecURL)
        ipadRecSrc["id"] = "s_ipad_rec"
        ipadRecSrc["words"] = [["id": "w0", "text": "testing", "start": 0.1, "end": 0.5]]
        ipadRecSrc["transcriptionModel"] = "tinyasr-zh-en"
        try LocalMediaVault.recordLocalSource(sourceId: "s_ipad_rec", localURL: ipadRecURL, projectKey: ipadStartedKey)

        let oldCloudProjDir = icloudDir.appendingPathComponent("projects/new_project_ipad", isDirectory: true)
        let ipadStartedProj: [String: Any] = [
            "version": 3,
            "name": "未命名节目",
            "mode": "single",
            "sources": [ipadRecSrc],
            "clips": [["id": "c_ipad", "sourceId": "s_ipad_rec", "sourceStart": 0.0, "duration": 1.0, "start": 0.0, "track": 0]]
        ]
        let ipadInitialSave = try CloudSyncManager.saveProject(
            project: ipadStartedProj,
            to: oldCloudProjDir,
            isIPad: true,
            forceWriteTranscripts: true,
            syncIdOverride: ipadStartedKey,
            previousProjectKey: ipadStartedKey
        )
        try expect((ipadInitialSave["projectKey"] as? String) == LocalMediaVault.sanitizeKey(ipadStartedKey), "Initial iPad save must preserve stable syncId/projectKey")
        try expect((ipadInitialSave["inActiveCloudRoot"] as? Bool) == true, "Project saved under active iCloud root must report inActiveCloudRoot=true")

        // Switch active iCloud root to a second iCloud Drive folder
        let secondICloudRoot = root.appendingPathComponent("icloud-drive-custom", isDirectory: true)
        try fm.createDirectory(at: secondICloudRoot, withIntermediateDirectories: true)
        setenv("TWOOFCOINS_ICLOUD_DIR", secondICloudRoot.path, 1)
        CloudSyncManager.invalidateCachedRoot()

        try expect(CloudSyncManager.isInActiveCloudRoot(oldCloudProjDir) == false, "Project in previous iCloud root must report inActiveCloudRoot=false after switching iCloud folder")
        var ipadStartedProjWithCS = ipadStartedProj
        if let cs = ipadInitialSave["cloudSync"] as? [String: Any] {
            ipadStartedProjWithCS["cloudSync"] = cs
        }
        let publishedToNewRoot = try CloudSyncManager.publishToCloud(
            project: ipadStartedProjWithCS,
            from: oldCloudProjDir,
            isIPad: true,
            previousProjectKey: ipadStartedKey
        )
        guard let migratedDirStr = publishedToNewRoot["directory"] as? String else {
            throw StudioError.message("publishToCloud did not return directory when moving to new iCloud root")
        }
        let migratedDir = URL(fileURLWithPath: migratedDirStr, isDirectory: true)
        try expect(CloudSyncManager.isInActiveCloudRoot(migratedDir) == true, "publishToCloud must place project inside the NEW active iCloud root")
        try expect(migratedDir.resolvingSymlinksInPath().standardizedFileURL != oldCloudProjDir.resolvingSymlinksInPath().standardizedFileURL, "publishToCloud must move/copy out of old iCloud root into new active root")
        try expect(fm.fileExists(atPath: migratedDir.appendingPathComponent("transcripts/s_ipad_rec.json").path), "Migrated iCloud project must preserve transcripts")
        try expect(fm.fileExists(atPath: migratedDir.appendingPathComponent("cache/peaks/s_ipad_rec.u16").path), "Migrated iCloud project must preserve compact u16 peaks")

        // 14. saveProjectAs saves a named copy to a user-chosen iCloud folder, avoids double-nesting
        //     for matching empty folders, prevents overwriting unrelated folders, and keeps local audio cached.
        let pickedICloudDest = secondICloudRoot.appendingPathComponent("CustomEpisodes", isDirectory: true)
        try fm.createDirectory(at: pickedICloudDest, withIntermediateDirectories: true)
        let savedAsRes = try CloudSyncManager.saveProjectAs(
            project: ipadStartedProjWithCS,
            projectName: "Episode 99 iPad",
            destinationParent: pickedICloudDest,
            from: migratedDir,
            previousProjectKey: ipadStartedKey,
            isIPad: true
        )
        guard let savedAsDirStr = savedAsRes["directory"] as? String else {
            throw StudioError.message("saveProjectAs did not return directory")
        }
        let savedAsDir = URL(fileURLWithPath: savedAsDirStr, isDirectory: true)
        try expect(savedAsDir.lastPathComponent == "Episode 99 iPad", "saveProjectAs must create folder named after user's chosen project name (got \(savedAsDir.lastPathComponent))")
        try expect((savedAsRes["name"] as? String) == "Episode 99 iPad", "saveProjectAs must update project display name")
        try expect((savedAsRes["isCloud"] as? Bool) == true, "saveProjectAs into iCloud folder must report isCloud=true")
        try expect(fm.fileExists(atPath: savedAsDir.appendingPathComponent("project.podcaststudio").path), "saveProjectAs must write project.podcaststudio")
        try expect(fm.fileExists(atPath: savedAsDir.appendingPathComponent("transcripts/s_ipad_rec.json").path), "saveProjectAs must copy transcripts")
        let savedAsKey = (savedAsRes["projectKey"] as? String) ?? ""
        try expect(!savedAsKey.isEmpty && savedAsKey != ipadStartedKey, "saveProjectAs to a new folder should mint a distinct syncId")
        try expect(LocalMediaVault.localSourcePaths(for: savedAsKey)["s_ipad_rec"] != nil, "saveProjectAs must alias LocalMediaVault source paths so iPad keeps instant playback")

        // Reloading the Save As project on iPad must resolve local audio with zero missing files
        let reloadedSavedAs = try CloudSyncManager.loadProject(url: savedAsDir, isIPad: true)
        try expect(((reloadedSavedAs["missingSourceIds"] as? [String]) ?? []).isEmpty, "Reloading Save As project on iPad must resolve aliased local audio")

        // Selecting an empty folder already named after the project avoids double-nesting (<Name>/<Name>)
        let preNamedEmpty = pickedICloudDest.appendingPathComponent("Direct Named Ep", isDirectory: true)
        try fm.createDirectory(at: preNamedEmpty, withIntermediateDirectories: true)
        let savedDirect = try CloudSyncManager.saveProjectAs(
            project: ipadStartedProjWithCS,
            projectName: "Direct Named Ep",
            destinationParent: preNamedEmpty,
            from: migratedDir,
            previousProjectKey: ipadStartedKey,
            isIPad: true
        )
        let savedDirectDir = URL(fileURLWithPath: (savedDirect["directory"] as? String) ?? "", isDirectory: true)
        try expect(
            savedDirectDir.resolvingSymlinksInPath().standardizedFileURL == preNamedEmpty.resolvingSymlinksInPath().standardizedFileURL,
            "Selecting an empty folder with matching name must save directly inside it without double-nesting"
        )

        // Attempting to Save As inside an existing different project folder must throw a clear error
        var threwNestedError = false
        do {
            _ = try CloudSyncManager.saveProjectAs(
                project: ipadStartedProjWithCS,
                projectName: "Bad Nest",
                destinationParent: savedAsDir,
                from: migratedDir,
                previousProjectKey: ipadStartedKey,
                isIPad: true
            )
        } catch {
            threwNestedError = true
        }
        try expect(threwNestedError, "saveProjectAs must refuse to nest inside another existing project directory")

        print("PASS: Mac ↔ iPad & multi-Mac iCloud sync, LocalMediaVault (excluded from backup + split-stereo dedup + per-Mac external path map + direct recording allocator + key aliasing), canonical path preservation, processed cache isolation, mute edit round-trip, shared folder root resolution, evicted manifest/transcript placeholder hydration, active-root re-sync, Save Project As, and local cache cleanup.")
    }
}
