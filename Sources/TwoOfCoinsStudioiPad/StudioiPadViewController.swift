import UIKit
import WebKit
import AVFoundation
import UniformTypeIdentifiers

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

final class StudioiPadViewController: UIViewController, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, UIDocumentPickerDelegate {
    private enum PickerMode {
        case importAudio(id: Any)
        case importSplitStereo(id: Any)
        case openProject(id: Any)
        case copyLocalSources(id: Any, sources: [[String: Any]])
        case linkCloudFolder(id: Any)
        case saveProjectAs(id: Any, payload: [String: Any], projectName: String)
        case exportFile(id: Any, tempURL: URL)
    }

    private var webView: WKWebView!
    private let audio = AudioEngine()
    private let recorder = iPadAudioRecorder()
    private let roomMicSession = RoomMicSessionManager(role: .host)
    private let transcriber = TinyASRTranscriber()
    private let cloudWatcher = CloudProjectWatcher()
    private var activeRecordingTakeId: String?
    private var lastHostRecordingByTakeId: [String: (fileURL: URL, projectKey: String, sourceIds: [String])] = [:]
    private var resourceDirectory: URL!
    private var projectURL: URL?
    private var projectDirectoryURL: URL?
    private var activeProjectSecurityScopedURL: URL?
    private var currentProjectKey: String?
    private var dirty = false
    private var pageReady = false
    private var pendingProject: URL?
    private var pendingOperations = 0
    private var activePickerMode: PickerMode?
    private let saveQueue = DispatchQueue(label: "com.twoofcoins.studio.ipad.save", qos: .utility)
    private var saveGeneration: UInt64 = 0
    private var appVersion: String { Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "4.1.1" }
    private static let hideExportAckDefaultsKey = "studio.hideExportAckPrompt"
    private let bgColor = UIColor(red: 0.125, green: 0.133, blue: 0.141, alpha: 1)

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override var keyCommands: [UIKeyCommand]? {
        [
            UIKeyCommand(title: StudioLanguage.text("New Project"), action: #selector(newCommand), input: "n", modifierFlags: .command),
            UIKeyCommand(title: StudioLanguage.text("Import Audio…"), action: #selector(importCommand), input: "i", modifierFlags: .command),
            UIKeyCommand(title: StudioLanguage.text("Open Project…"), action: #selector(openCommand), input: "o", modifierFlags: .command),
            UIKeyCommand(title: StudioLanguage.text("Save Project"), action: #selector(saveCommand), input: "s", modifierFlags: .command),
            UIKeyCommand(title: StudioLanguage.text("Save Project As…"), action: #selector(saveAsCommand), input: "s", modifierFlags: [.command, .shift]),
            UIKeyCommand(title: StudioLanguage.text("Export Audio…"), action: #selector(exportCommand), input: "e", modifierFlags: .command),
            UIKeyCommand(title: StudioLanguage.text("Undo"), action: #selector(undoCommand), input: "z", modifierFlags: .command),
            UIKeyCommand(title: StudioLanguage.text("Redo"), action: #selector(redoCommand), input: "z", modifierFlags: [.command, .shift]),
            UIKeyCommand(title: StudioLanguage.text("Show Cheatsheet"), action: #selector(cheatsheetCommand), input: "/", modifierFlags: [.command, .shift])
        ]
    }

    @objc private func newCommand() { emit("command", ["command": "new"]) }
    @objc private func importCommand() { emit("command", ["command": "import"]) }
    @objc private func openCommand() { emit("command", ["command": "open"]) }
    @objc private func saveCommand() { emit("command", ["command": "save"]) }
    @objc private func saveAsCommand() { emit("command", ["command": "saveAs"]) }
    @objc private func exportCommand() { emit("command", ["command": "export"]) }
    @objc private func undoCommand() { emit("command", ["command": "undo"]) }
    @objc private func redoCommand() { emit("command", ["command": "redo"]) }
    @objc private func cheatsheetCommand() { emit("command", ["command": "cheatsheet"]) }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = bgColor

        let configuration = WKWebViewConfiguration()
        configuration.userContentController.add(WeakScriptMessageHandler(self), name: "studio")
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.websiteDataStore = .nonPersistent()

        webView = WKWebView(frame: view.bounds, configuration: configuration)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = bgColor
        webView.scrollView.backgroundColor = bgColor
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        #if DEBUG
        if #available(iOS 16.4, *) {
            webView.isInspectable = true
        }
        #endif
        view.addSubview(webView)

        audio.eventHandler = { [weak self] name, value in self?.emit(name, value) }
        recorder.eventHandler = { [weak self] name, value in self?.emit(name, value) }
        transcriber.eventHandler = { [weak self] name, value in self?.emit(name, value) }
        cloudWatcher.onRemoteChange = { [weak self] info in self?.emit("cloudSyncUpdate", info) }
        cloudWatcher.onConflict = { [weak self] conflicts in self?.emit("cloudSyncConflict", ["conflicts": conflicts]) }
        roomMicSession.onStatusChanged = { [weak self] status in
            self?.emit("roomMicStatus", status)
        }
        roomMicSession.onReceivedCompanionAudio = { [weak self] peerName, takeId, channels, fileName, stagedURL in
            self?.handleReceivedCompanionAudio(
                peerName: peerName,
                takeId: takeId,
                channels: channels,
                fileName: fileName,
                stagedURL: stagedURL
            )
        }

        // Resolve iCloud container off the main thread at startup, materialize projects/,
        // and promote any devicectl-preloaded project into iCloud + mark local vault excluded from backup.
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let root = CloudSyncManager.resolveCloudRoot()
            if let projectsURL = root.projectsURL {
                try? FileManager.default.createDirectory(at: projectsURL, withIntermediateDirectories: true)
            }
            if let promoted = Self.promotePreloadedProjectsIfNeeded(cloudProjectsURL: root.projectsURL) {
                DispatchQueue.main.async {
                    guard let self else { return }
                    if self.projectDirectoryURL == nil && self.pendingProject == nil {
                        if self.pageReady {
                            self.loadProject(url: promoted, id: nil)
                        } else {
                            self.pendingProject = promoted
                        }
                    }
                }
            }
        }

        resourceDirectory = Bundle.main.resourceURL?.appendingPathComponent("web", isDirectory: true)
        let index = resourceDirectory.appendingPathComponent("index.html")
        guard FileManager.default.fileExists(atPath: index.path) else {
            showStartupError("The bundled editor is missing. Rebuild or reinstall the app.")
            return
        }

        let args = ProcessInfo.processInfo.arguments
        if let idx = args.firstIndex(of: "--open-project"), args.count > idx + 1 {
            pendingProject = URL(fileURLWithPath: args[idx + 1])
        }

        webView.loadFileURL(index, allowingReadAccessTo: resourceDirectory)
    }

    deinit {
        if recorder.isActive { _ = recorder.cancel() }
        roomMicSession.stopAll()
        cloudWatcher.stop()
        activeProjectSecurityScopedURL?.stopAccessingSecurityScopedResource()
        activeProjectSecurityScopedURL = nil
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "studio")
    }

    private func showStartupError(_ message: String) {
        let label = UILabel()
        label.text = StudioLanguage.text(message)
        label.textColor = .white
        label.numberOfLines = 0
        label.textAlignment = .center
        label.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            label.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 32),
            label.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -32)
        ])
    }

    func enqueueExternalURL(_ url: URL) {
        pendingProject = url
    }

    private static func markExcludedFromBackupRecursively(_ root: URL) {
        let fm = FileManager.default
        guard fm.fileExists(atPath: root.path) else { return }
        func mark(_ u: URL) {
            var mutable = u
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? mutable.setResourceValues(values)
        }
        mark(root)
        if let enumerator = fm.enumerator(at: root, includingPropertiesForKeys: nil) {
            for case let item as URL in enumerator {
                mark(item)
            }
        }
    }

    /// Promotes any project staged under Documents/PreloadToCloud/<slug>/ (e.g. via devicectl)
    /// into the live iCloud ubiquity container (or Documents/Projects fallback) and removes the staging copy.
    private static func promotePreloadedProjectsIfNeeded(cloudProjectsURL: URL?) -> URL? {
        markExcludedFromBackupRecursively(LocalMediaVault.baseDirectory)
        markExcludedFromBackupRecursively(LocalMediaVault.processedCacheRoot)
        let fm = FileManager.default
        guard let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first else { return nil }
        let preloadRoot = docs.appendingPathComponent("PreloadToCloud", isDirectory: true)
        guard let entries = try? fm.contentsOfDirectory(
            at: preloadRoot,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ), !entries.isEmpty else { return nil }

        let targetRoot = cloudProjectsURL ?? ProjectStore.baseDirectory
        try? fm.createDirectory(at: targetRoot, withIntermediateDirectories: true)

        var firstPromoted: URL?
        for srcDir in entries {
            let vals = try? srcDir.resourceValues(forKeys: [.isDirectoryKey])
            guard vals?.isDirectory == true, ProjectStore.isProjectDirectory(srcDir) else { continue }
            let dstDir = targetRoot.appendingPathComponent(srcDir.lastPathComponent, isDirectory: true)
            if fm.fileExists(atPath: dstDir.path) {
                try? fm.removeItem(at: srcDir)
                if firstPromoted == nil { firstPromoted = dstDir }
                continue
            }
            var movedOK = false
            var coordErr: NSError?
            let coordinator = NSFileCoordinator(filePresenter: nil)
            coordinator.coordinate(writingItemAt: dstDir, options: .forReplacing, error: &coordErr) { targetURL in
                do {
                    try fm.moveItem(at: srcDir, to: targetURL)
                    movedOK = true
                } catch {
                    if (try? fm.copyItem(at: srcDir, to: targetURL)) != nil {
                        try? fm.removeItem(at: srcDir)
                        movedOK = true
                    }
                }
            }
            if movedOK && firstPromoted == nil {
                firstPromoted = dstDir
            }
        }
        if let remaining = try? fm.contentsOfDirectory(atPath: preloadRoot.path), remaining.isEmpty {
            try? fm.removeItem(at: preloadRoot)
        }
        return firstPromoted
    }

    func handleExternalURL(_ url: URL) {
        let started = url.startAccessingSecurityScopedResource()
        let isProject = url.pathExtension.lowercased() == "podcaststudio" || ProjectStore.isProjectDirectory(url)
        if isProject {
            if started { url.stopAccessingSecurityScopedResource() }
            if pendingOperations > 0 {
                emit("error", ["message": "Finish or cancel the current operation before opening another project."])
                return
            }
            if pageReady {
                loadProject(url: url, id: nil)
            } else {
                pendingProject = url
            }
            return
        }
        // An audio file opened via Files/AirDrop: copy into the local vault for the active project or import
        if started { url.stopAccessingSecurityScopedResource() }
        emit("error", ["message": "To add source audio to an episode, open the episode and tap Copy Source Audio to iPad."])
    }

    func handleSceneDidBecomeActive() {
        cloudWatcher.checkNow()
        if pageReady {
            emit("appForegrounded", [:])
        }
    }

    func handleSceneWillResignActive() {
        if dirty && pageReady {
            emit("command", ["command": "flushAutoSave"])
        }
    }

    func handleSceneDidEnterBackground() {
        saveQueue.sync {}
    }

    // MARK: - WKNavigationDelegate & WKUIDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageReady = true
        emit("ready", ["platform": "iPadOS", "version": appVersion])
        if let project = pendingProject {
            pendingProject = nil
            loadProject(url: project, id: nil)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url, url.isFileURL,
              url.standardizedFileURL.path.hasPrefix(resourceDirectory.standardizedFileURL.path + "/") else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: StudioLanguage.text("Cancel"), style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: StudioLanguage.text("Continue"), style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: StudioLanguage.text("Okay!"), style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    // MARK: - Native Bridge

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any],
              let action = body["action"] as? String, let id = body["id"] else { return }
        let payload = body["payload"] as? [String: Any] ?? [:]
        let longTranscriberOperation = action == "transcribe" || action == "installModel"
        if longTranscriberOperation { pendingOperations += 1 }
        if transcriber.handle(action: action, payload: payload, completion: { [weak self] result, error in
            if longTranscriberOperation { DispatchQueue.main.async { self?.pendingOperations -= 1 } }
            self?.resolve(id: id, result: result, error: error)
        }) { return }

        do {
            switch action {
            case "importAudio":
                presentAudioImportPicker(id: id, splitStereo: false)
            case "importSplitStereo":
                presentAudioImportPicker(id: id, splitStereo: true)
            case "splitStereoSource":
                splitStereoSource(id: id, payload: payload)
            case "cutActivity":
                pendingOperations += 1
                DispatchQueue.global(qos: .userInitiated).async {
                    defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
                    do { self.resolve(id: id, result: try CutActivity.analyze(payload: payload)) }
                    catch { self.resolve(id: id, error: error) }
                }
            case "detectSpeech":
                pendingOperations += 1
                DispatchQueue.global(qos: .userInitiated).async {
                    defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
                    do {
                        let result = try SpeechDetector.handle(payload: payload) { message, progress in
                            self.emit("speechDetectProgress", ["message": message, "progress": progress])
                        }
                        self.resolve(id: id, result: result)
                    } catch { self.resolve(id: id, error: error) }
                }
            case "syncAudio":
                pendingOperations += 1
                DispatchQueue.global(qos: .userInitiated).async {
                    defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
                    do {
                        let result = try AudioSync.handle(payload: payload) { message, progress in
                            self.emit("syncProgress", ["message": message, "progress": progress])
                        }
                        self.resolve(id: id, result: result)
                    } catch { self.resolve(id: id, error: error) }
                }
            case "play":
                guard !recorder.isActive else {
                    throw StudioError.message("Stop recording before playing audio.")
                }
                resolve(id: id, result: try audio.play(payload: payload))
            case "pause": resolve(id: id, result: audio.pause())
            case "seek": resolve(id: id, result: audio.seek(time: (payload["time"] as? NSNumber)?.doubleValue ?? 0))
            case "setRate": resolve(id: id, result: audio.setRate(rate: (payload["rate"] as? NSNumber)?.doubleValue ?? 1))
            case "startRecording":
                startRecording(id: id, payload: payload)
            case "pauseRecording":
                let res = try recorder.pause()
                if let takeId = activeRecordingTakeId {
                    roomMicSession.sendHostCommand("pause", takeId: takeId)
                }
                resolve(id: id, result: res)
            case "resumeRecording":
                let res = try recorder.resume()
                if let takeId = activeRecordingTakeId {
                    roomMicSession.sendHostCommand("resume", takeId: takeId)
                }
                resolve(id: id, result: res)
            case "stopRecording":
                stopRecording(id: id)
            case "cancelRecording":
                if let takeId = activeRecordingTakeId {
                    roomMicSession.sendHostCommand("cancel", takeId: takeId)
                    activeRecordingTakeId = nil
                }
                if recorder.isActive {
                    let res = recorder.cancel()
                    pendingOperations = max(0, pendingOperations - 1)
                    resolve(id: id, result: res)
                } else {
                    resolve(id: id, result: ["cancelled": true])
                }
            case "roomMicStatus":
                resolve(id: id, result: roomMicSession.hostStatusDictionary())
            case "startRoomMicPairing":
                roomMicSession.startDiscovery()
                resolve(id: id, result: roomMicSession.hostStatusDictionary())
            case "stopRoomMicPairing":
                let disconnect = (payload["disconnect"] as? Bool) ?? false
                roomMicSession.stopDiscovery(disconnect: disconnect)
                resolve(id: id, result: roomMicSession.hostStatusDictionary())
            case "exportAudio": exportAudio(id: id, payload: payload)
            case "exportSubtitles": exportSubtitles(id: id, payload: payload)
            case "ensureProjectDir": ensureProjectDir(id: id, payload: payload)
            case "autoSaveProject": autoSaveProject(id: id, payload: payload)
            case "listRecentProjects":
                DispatchQueue.global(qos: .userInitiated).async {
                    let projects = CloudSyncManager.listAllRecentProjects(limit: 24, isIPad: true)
                    self.resolve(id: id, result: ["projects": projects])
                }
            case "openProjectAtPath":
                guard pendingOperations == 0 else {
                    throw StudioError.message("Finish or cancel the current operation before opening another project.")
                }
                guard let path = payload["path"] as? String, !path.isEmpty else {
                    throw StudioError.message("Invalid project path.")
                }
                confirmDiscardIfNeeded(action: StudioLanguage.text("Open another project")) { [weak self] proceed in
                    guard let self else { return }
                    guard proceed else { self.resolve(id: id, result: ["cancelled": true]); return }
                    let targetURL = URL(fileURLWithPath: path)
                    _ = CloudSyncManager.startAccessingRememberedFolder(for: targetURL)
                    self.loadProject(url: targetURL, id: id)
                }
            case "preprocessAudio": preprocessAudio(id: id, payload: payload)
            case "relinkSources", "copySourcesToLocalVault":
                presentLocalMediaCopyPicker(id: id, payload: payload)
            case "removeLocalAudioCopies":
                removeLocalAudioCopies(id: id, payload: payload)
            case "saveProject": saveProject(id: id, payload: payload)
            case "openProject": openProject(id: id)
            case "newProject": newProject(id: id)
            case "cloudStatus": cloudStatus(id: id, payload: payload)
            case "syncProjectToCloud": syncProjectToCloud(id: id, payload: payload)
            case "checkCloudUpdates":
                cloudWatcher.checkNow()
                cloudStatus(id: id, payload: payload)
            case "reloadProjectFromDisk":
                guard pendingOperations == 0 else {
                    throw StudioError.message("Finish or cancel the current operation before reloading the project.")
                }
                guard let target = projectDirectoryURL ?? projectURL else {
                    throw StudioError.message("No saved project is currently open.")
                }
                loadProject(url: target, id: id)
            case "resolveCloudConflict": resolveCloudConflict(id: id, payload: payload)
            case "linkCloudFolder": presentCloudFolderPicker(id: id)
            case "unlinkCloudFolder":
                let info = CloudSyncManager.unlinkCustomFolder()
                let dir = projectDirectoryURL
                resolve(id: id, result: [
                    "cloudRoot": info.dictionary,
                    "isCloud": dir.map { CloudSyncManager.isCloudProjectDirectory($0) } ?? false,
                    "inActiveCloudRoot": dir.map { CloudSyncManager.isInActiveCloudRoot($0, root: info) } ?? false,
                    "projectFolderName": dir?.lastPathComponent ?? "",
                    "projectLocationDisplay": CloudSyncManager.displayLocation(for: dir, root: info)
                ])
            case "haptic":
                let styleStr = (payload["style"] as? String) ?? "light"
                let style: UIImpactFeedbackGenerator.FeedbackStyle = styleStr == "medium" ? .medium : .light
                let gen = UIImpactFeedbackGenerator(style: style)
                gen.impactOccurred()
                resolve(id: id, result: [:])
            case "revealFile":
                resolve(id: id, result: [:])
            case "dirtyState":
                let nextDirty = payload["dirty"] as? Bool ?? false
                if nextDirty { saveGeneration &+= 1 }
                dirty = nextDirty
                resolve(id: id, result: [:])
            case "appInfo":
                let roomMicSnapshot = roomMicSession.hostStatusDictionary()
                DispatchQueue.global(qos: .userInitiated).async {
                    let cloudRoot = CloudSyncManager.resolveCloudRoot()
                    self.resolve(id: id, result: [
                        "name": StudioLanguage.appName,
                        "version": self.appVersion,
                        "platform": "iPadOS",
                        "deviceName": CloudSyncManager.deviceName,
                        "language": StudioLanguage.current,
                        "hideExportAckPrompt": UserDefaults.standard.bool(forKey: Self.hideExportAckDefaultsKey),
                        "capabilities": [
                            "transcription": true,
                            "transcriptionMode": "draft",
                            "speechDetection": SpeechDetector.isAvailable(),
                            "recording": true,
                            "stereoRecording": true,
                            "roomMicPairing": true,
                            "cloudSync": true,
                            "localAudioVault": true,
                            "exportSourceCopies": false
                        ],
                        "roomMic": roomMicSnapshot,
                        "cloudRoot": cloudRoot.dictionary
                    ])
                }
            case "setExportAckHidden":
                let hidden = payload["hidden"] as? Bool ?? false
                UserDefaults.standard.set(hidden, forKey: Self.hideExportAckDefaultsKey)
                resolve(id: id, result: ["hidden": hidden])
            case "setLanguage":
                guard let language = payload["language"] as? String else {
                    throw StudioError.message("Unsupported interface language.")
                }
                try StudioLanguage.set(language)
                resolve(id: id, result: ["language": StudioLanguage.current])
            default:
                throw StudioError.message("Unsupported editor action: \(action)")
            }
        } catch {
            resolve(id: id, error: error)
        }
    }

    private var projectType: UTType {
        UTType(filenameExtension: "podcaststudio") ?? UTType(exportedAs: "com.podcaststudio.project", conformingTo: .json)
    }

    private func confirmDiscardIfNeeded(action: String, completion: @escaping (Bool) -> Void) {
        guard dirty else { completion(true); return }
        let alert = UIAlertController(
            title: StudioLanguage.text("\(action) without saving this edit?"),
            message: StudioLanguage.text("Your original audio files are unchanged. Save the project first to keep your edits."),
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: StudioLanguage.text("Keep Editing"), style: .cancel) { _ in completion(false) })
        alert.addAction(UIAlertAction(title: StudioLanguage.text("Discard Edits"), style: .destructive) { _ in completion(true) })
        present(alert, animated: true)
    }

    private func activeProjectKey(preferredName: String = "new_project") -> String {
        if let existing = currentProjectKey, !existing.isEmpty { return existing }
        if let dir = projectDirectoryURL, ProjectStore.findManifest(in: dir) != nil {
            let key = CloudSyncManager.projectKey(for: dir)
            currentProjectKey = key
            return key
        }
        let key = UUID().uuidString
        currentProjectKey = key
        return key
    }

    // MARK: - Document Pickers

    private func presentAudioImportPicker(id: Any, splitStereo: Bool) {
        pendingOperations += 1
        activePickerMode = splitStereo ? .importSplitStereo(id: id) : .importAudio(id: id)
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.audio, .movie], asCopy: false)
        picker.allowsMultipleSelection = !splitStereo
        picker.delegate = self
        present(picker, animated: true)
    }

    private func presentLocalMediaCopyPicker(id: Any, payload: [String: Any]) {
        guard let sources = payload["sources"] as? [[String: Any]], !sources.isEmpty else {
            resolve(id: id, result: ["cancelled": true])
            return
        }
        pendingOperations += 1
        activePickerMode = .copyLocalSources(id: id, sources: sources)
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.audio, .movie, .folder], asCopy: false)
        picker.allowsMultipleSelection = true
        picker.delegate = self
        present(picker, animated: true)
    }

    private func presentCloudFolderPicker(id: Any) {
        activePickerMode = .linkCloudFolder(id: id)
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
        picker.allowsMultipleSelection = false
        picker.delegate = self
        present(picker, animated: true)
    }

    private func openProject(id: Any) {
        guard pendingOperations == 0 else {
            resolve(id: id, error: StudioError.message("Finish or cancel the current operation before opening another project."))
            return
        }
        confirmDiscardIfNeeded(action: StudioLanguage.text("Open another project")) { [weak self] proceed in
            guard let self else { return }
            guard proceed else { self.resolve(id: id, result: ["cancelled": true]); return }
            self.activePickerMode = .openProject(id: id)
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [self.projectType, .json, .folder], asCopy: false)
            picker.allowsMultipleSelection = false
            picker.delegate = self
            self.present(picker, animated: true)
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        guard let mode = activePickerMode else { return }
        activePickerMode = nil
        switch mode {
        case .importAudio(let id), .importSplitStereo(let id):
            pendingOperations -= 1
            resolve(id: id, result: ["cancelled": true, "sources": []])
        case .copyLocalSources(let id, _):
            pendingOperations -= 1
            resolve(id: id, result: ["cancelled": true])
        case .openProject(let id), .linkCloudFolder(let id), .saveProjectAs(let id, _, _):
            resolve(id: id, result: ["cancelled": true])
        case .exportFile(let id, let tempURL):
            try? FileManager.default.removeItem(at: tempURL)
            resolve(id: id, result: ["cancelled": true])
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let mode = activePickerMode else { return }
        activePickerMode = nil
        switch mode {
        case .importAudio(let id):
            let pKey = activeProjectKey()
            DispatchQueue.global(qos: .userInitiated).async {
                defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
                do {
                    var sources = [[String: Any]]()
                    for (index, pickedURL) in urls.enumerated() {
                        self.emit("importProgress", ["name": pickedURL.lastPathComponent, "progress": Double(index) / Double(max(1, urls.count))])
                        let localURL = try LocalMediaVault.copyImportedAudioToLocalVault(url: pickedURL, projectKey: pKey)
                        var source = try AudioEngine.inspect(url: localURL) { progress in
                            self.emit("importProgress", ["name": localURL.lastPathComponent, "progress": (Double(index) + progress) / Double(max(1, urls.count))])
                        }
                        if let sid = source["id"] as? String {
                            try? LocalMediaVault.recordLocalSource(sourceId: sid, localURL: localURL, projectKey: pKey)
                        }
                        source["localCopyCached"] = true
                        sources.append(source)
                    }
                    self.resolve(id: id, result: ["sources": sources])
                } catch {
                    self.resolve(id: id, error: error)
                }
            }

        case .importSplitStereo(let id):
            guard let pickedURL = urls.first else {
                pendingOperations -= 1
                resolve(id: id, result: ["cancelled": true, "sources": []])
                return
            }
            let pKey = activeProjectKey()
            DispatchQueue.global(qos: .userInitiated).async {
                defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
                do {
                    let localURL = try LocalMediaVault.copyImportedAudioToLocalVault(url: pickedURL, projectKey: pKey)
                    var sources = try AudioEngine.inspectSplitStereo(url: localURL) { progress in
                        self.emit("importProgress", ["name": localURL.lastPathComponent, "progress": progress])
                    }
                    for i in sources.indices {
                        if let sid = sources[i]["id"] as? String {
                            try? LocalMediaVault.recordLocalSource(sourceId: sid, localURL: localURL, projectKey: pKey)
                        }
                        sources[i]["localCopyCached"] = true
                    }
                    self.resolve(id: id, result: ["sources": sources])
                } catch {
                    self.resolve(id: id, error: error)
                }
            }

        case .copyLocalSources(let id, let sources):
            let pKey = activeProjectKey()
            let dir = projectDirectoryURL
            DispatchQueue.global(qos: .userInitiated).async {
                defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
                do {
                    let result = try LocalMediaVault.copySourcesToLocalVault(
                        sources: sources,
                        selectedURLs: urls,
                        projectKey: pKey,
                        projectDirectory: dir
                    ) { name, progress in
                        self.emit("importProgress", ["name": name, "progress": progress])
                    }
                    self.resolve(id: id, result: result)
                } catch {
                    self.resolve(id: id, error: error)
                }
            }

        case .openProject(let id):
            guard let url = urls.first else {
                resolve(id: id, result: ["cancelled": true])
                return
            }
            let started = url.startAccessingSecurityScopedResource()
            if started {
                CloudSyncManager.rememberExternalFolderBookmark(url: url)
            }
            loadProject(url: url, id: id, securityScopedURL: started ? url : nil)

        case .linkCloudFolder(let id):
            guard let url = urls.first else {
                resolve(id: id, result: ["cancelled": true])
                return
            }
            do {
                let info = try CloudSyncManager.linkCustomFolder(url: url)
                let dir = projectDirectoryURL
                resolve(id: id, result: [
                    "cloudRoot": info.dictionary,
                    "isCloud": dir.map { CloudSyncManager.isCloudProjectDirectory($0) } ?? false,
                    "inActiveCloudRoot": dir.map { CloudSyncManager.isInActiveCloudRoot($0, root: info) } ?? false,
                    "projectFolderName": dir?.lastPathComponent ?? "",
                    "projectLocationDisplay": CloudSyncManager.displayLocation(for: dir, root: info)
                ])
            } catch {
                resolve(id: id, error: error)
            }

        case .saveProjectAs(let id, let payload, let projectName):
            guard let folderURL = urls.first else {
                resolve(id: id, result: ["cancelled": true])
                return
            }
            let started = folderURL.startAccessingSecurityScopedResource()
            if started {
                CloudSyncManager.rememberExternalFolderBookmark(url: folderURL)
            }
            performSaveProjectAs(
                id: id,
                payload: payload,
                projectName: projectName,
                destinationParent: folderURL,
                securityScopedURL: started ? folderURL : nil
            )

        case .exportFile(let id, let tempURL):
            try? FileManager.default.removeItem(at: tempURL)
            let exportedPath = urls.first?.lastPathComponent ?? tempURL.lastPathComponent
            resolve(id: id, result: ["path": exportedPath])
        }
    }

    // MARK: - Project & Audio Operations

    private func startRecording(id: Any, payload: [String: Any]) {
        guard !recorder.isActive else {
            resolve(id: id, error: StudioError.message("A recording is already in progress."))
            return
        }
        _ = audio.pause()
        let preferredProject = (payload["projectName"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "new_project"
        let preferredTakeName = payload["name"] as? String
        let modeStr = (payload["captureMode"] as? String)?.lowercased() ?? "stereo"
        let captureMode: iPadAudioRecorder.CaptureMode = (modeStr == "mono") ? .mono : .stereo
        let includeCompanion = (payload["includeCompanion"] as? Bool) ?? true
        let takeId = UUID().uuidString
        do {
            if projectDirectoryURL == nil {
                let dir = try createDefaultProjectDirectory(preferredName: preferredProject)
                projectDirectoryURL = dir
                projectURL = dir.appendingPathComponent("project.podcaststudio")
            }
            let pKey = activeProjectKey(preferredName: preferredProject)
            pendingOperations += 1
            activeRecordingTakeId = takeId
            let hostStem = preferredTakeName ?? "\(CloudSyncManager.deviceName) \(Self.takeTimestamp())"
            recorder.start(
                projectKey: pKey,
                preferredName: hostStem,
                captureMode: captureMode,
                splitStereoOnStop: true
            ) { [weak self] result, error in
                guard let self else { return }
                if let error {
                    self.activeRecordingTakeId = nil
                    self.pendingOperations = max(0, self.pendingOperations - 1)
                    self.resolve(id: id, error: error)
                } else {
                    if includeCompanion && self.roomMicSession.hasConnectedCompanion {
                        self.roomMicSession.sendHostCommand("start", takeId: takeId, extra: [
                            "stereo": captureMode == .stereo,
                            "takeName": "iPhone \(Self.takeTimestamp())"
                        ])
                    }
                    var enriched = result ?? [:]
                    enriched["takeId"] = takeId
                    enriched["companionLinked"] = includeCompanion && self.roomMicSession.hasConnectedCompanion
                    self.resolve(id: id, result: enriched)
                }
            }
        } catch {
            activeRecordingTakeId = nil
            resolve(id: id, error: error)
        }
    }

    private static func takeTimestamp() -> String {
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.dateFormat = "yyyy-MM-dd HH-mm-ss"
        return fmt.string(from: Date())
    }

    private func stopRecording(id: Any) {
        guard recorder.isActive else {
            resolve(id: id, error: StudioError.message("No recording is in progress."))
            return
        }
        let takeId = activeRecordingTakeId ?? UUID().uuidString
        let waitingForCompanion = roomMicSession.hasConnectedCompanion
        if waitingForCompanion {
            roomMicSession.sendHostCommand("stop", takeId: takeId)
        }
        activeRecordingTakeId = nil
        recorder.stop { [weak self] result, error in
            guard let self else { return }
            self.pendingOperations = max(0, self.pendingOperations - 1)
            if var res = result {
                res["takeId"] = takeId
                res["awaitingCompanion"] = waitingForCompanion
                if let fileStr = res["fileURL"] as? String,
                   let pKey = res["projectKey"] as? String {
                    let sids = ((res["sources"] as? [[String: Any]]) ?? []).compactMap { $0["id"] as? String }
                    self.lastHostRecordingByTakeId[takeId] = (
                        fileURL: URL(fileURLWithPath: fileStr),
                        projectKey: pKey,
                        sourceIds: sids
                    )
                }
                self.resolve(id: id, result: res, error: nil)
            } else {
                self.resolve(id: id, result: nil, error: error)
            }
        }
    }

    private func handleReceivedCompanionAudio(
        peerName: String,
        takeId: String,
        channels: Int,
        fileName: String,
        stagedURL: URL
    ) {
        let hostTake = lastHostRecordingByTakeId[takeId]
        let pKey = hostTake?.projectKey ?? activeProjectKey()
        let anchorURL = hostTake?.fileURL
        let anchorSourceIds = hostTake?.sourceIds ?? []
        pendingOperations += 1
        emit("roomMicSyncProgress", [
            "peerName": peerName,
            "message": StudioLanguage.text("Syncing \(peerName) stereo tracks…"),
            "progress": 0.1
        ])
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            defer {
                try? FileManager.default.removeItem(at: stagedURL)
                DispatchQueue.main.async { self?.pendingOperations = max(0, (self?.pendingOperations ?? 1) - 1) }
            }
            do {
                let rawLocalURL = try LocalMediaVault.copyImportedAudioToLocalVault(url: stagedURL, projectKey: pKey)
                var finalURL = rawLocalURL
                var anchorSyncOffset = 0.0
                var companionSyncOffset = 0.0
                var rawOffset = 0.0
                var confidence = 0.0
                var driftPpm: Double? = nil
                var driftSeconds: Double? = nil
                var driftCorrected = false

                if let anchorURL, FileManager.default.fileExists(atPath: anchorURL.path) {
                    let driftOutURL = LocalMediaVault.projectMediaDirectory(for: pKey)
                        .appendingPathComponent(rawLocalURL.deletingPathExtension().lastPathComponent + "_synced.wav")
                    let alignment = try AudioSync.alignRoomDevicePair(
                        anchorURL: anchorURL,
                        companionURL: rawLocalURL,
                        driftCorrectedOutputURL: driftOutURL
                    ) { msg, prog in
                        self?.emit("roomMicSyncProgress", [
                            "peerName": peerName,
                            "message": msg,
                            "progress": 0.1 + 0.7 * prog
                        ])
                    }
                    finalURL = alignment.alignedCompanionURL
                    anchorSyncOffset = alignment.anchorSyncOffset
                    companionSyncOffset = alignment.companionSyncOffset
                    rawOffset = alignment.rawOffset
                    confidence = alignment.confidence
                    driftPpm = alignment.driftPpm
                    driftSeconds = alignment.driftSeconds
                    driftCorrected = alignment.driftCorrected
                }

                let displayBase = "\(peerName) · \(rawLocalURL.deletingPathExtension().lastPathComponent)"
                var sources: [[String: Any]]
                if channels >= 2, let pair = try? AudioEngine.inspectSplitStereo(url: finalURL, displayName: displayBase, progress: { p in
                    self?.emit("roomMicSyncProgress", [
                        "peerName": peerName,
                        "message": StudioLanguage.text("Inspecting \(peerName) stereo channels…"),
                        "progress": 0.8 + 0.2 * p
                    ])
                }) {
                    sources = pair
                } else {
                    var single = try AudioEngine.inspect(url: finalURL)
                    single["name"] = displayBase
                    sources = [single]
                }

                for i in sources.indices {
                    if let sid = sources[i]["id"] as? String {
                        try? LocalMediaVault.recordLocalSource(sourceId: sid, localURL: finalURL, projectKey: pKey)
                    }
                    sources[i]["localCopyCached"] = true
                    sources[i]["recordedOnDevice"] = peerName
                }

                var payload: [String: Any] = [
                    "takeId": takeId,
                    "peerName": peerName,
                    "projectKey": pKey,
                    "sources": sources,
                    "anchorSourceIds": anchorSourceIds,
                    "anchorSyncOffset": anchorSyncOffset,
                    "companionSyncOffset": companionSyncOffset,
                    "rawOffset": rawOffset,
                    "confidence": confidence,
                    "driftCorrected": driftCorrected,
                    "channels": sources.count
                ]
                if let ppm = driftPpm { payload["driftPpm"] = ppm }
                if let ds = driftSeconds { payload["driftSeconds"] = ds }

                self?.emit("companionRecordingReady", payload)
            } catch {
                self?.emit("error", ["message": "Could not sync \(peerName) recording: \(error.localizedDescription)"])
            }
        }
    }

    private func splitStereoSource(id: Any, payload: [String: Any]) {
        guard let path = payload["path"] as? String, !path.isEmpty else {
            resolve(id: id, error: StudioError.message("This audio source has no file path. Import the audio again."))
            return
        }
        let displayName = payload["name"] as? String
        let url = URL(fileURLWithPath: path)
        let pKey = activeProjectKey()
        pendingOperations += 1
        DispatchQueue.global(qos: .userInitiated).async {
            defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
            do {
                var sources = try AudioEngine.inspectSplitStereo(url: url, displayName: displayName) { progress in
                    self.emit("importProgress", ["name": url.lastPathComponent, "progress": progress])
                }
                for i in sources.indices {
                    if let sid = sources[i]["id"] as? String, LocalMediaVault.isInsideVault(url.path) {
                        try? LocalMediaVault.recordLocalSource(sourceId: sid, localURL: url, projectKey: pKey)
                    }
                    sources[i]["localCopyCached"] = true
                }
                self.resolve(id: id, result: ["sources": sources])
            } catch {
                self.resolve(id: id, error: error)
            }
        }
    }

    private func removeLocalAudioCopies(id: Any, payload: [String: Any]) {
        let pKey = (payload["projectKey"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? currentProjectKey
        guard let pKey, !pKey.isEmpty else {
            resolve(id: id, result: ["freedBytes": 0])
            return
        }
        audio.pause()
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let freed = try LocalMediaVault.removeLocalCopies(for: pKey)
                let sources = (payload["sources"] as? [[String: Any]]) ?? []
                let status = LocalMediaVault.mediaStatus(for: sources, projectKey: pKey)
                self.resolve(id: id, result: ["freedBytes": freed, "localMedia": status])
            } catch {
                self.resolve(id: id, error: error)
            }
        }
    }

    private func createDefaultProjectDirectory(preferredName: String) throws -> URL {
        let cloud = CloudSyncManager.resolveCloudRoot()
        if cloud.available, let projectsURL = cloud.projectsURL {
            let isSingleProjectRoot = cloud.mode == "custom_bookmark"
                && (ProjectStore.isProjectDirectory(projectsURL)
                    || FileManager.default.fileExists(atPath: projectsURL.appendingPathComponent(".project.podcaststudio.icloud").path))
            if !isSingleProjectRoot {
                let fm = FileManager.default
                var dirCoordErr: NSError?
                NSFileCoordinator(filePresenter: nil).coordinate(writingItemAt: projectsURL, options: .forMerging, error: &dirCoordErr) { targetURL in
                    try? fm.createDirectory(at: targetURL, withIntermediateDirectories: true)
                }
                if !fm.fileExists(atPath: projectsURL.path) {
                    try fm.createDirectory(at: projectsURL, withIntermediateDirectories: true)
                }
                let baseSlug = ProjectStore.slugify(preferredName)
                var candidate = projectsURL.appendingPathComponent(baseSlug, isDirectory: true)
                var suffix = 2
                while fm.fileExists(atPath: candidate.path) {
                    candidate = projectsURL.appendingPathComponent("\(baseSlug)_\(suffix)", isDirectory: true)
                    suffix += 1
                }
                try ProjectStore.ensureSubdirectories(in: candidate, coordinated: true)
                return candidate
            }
        }
        return try ProjectStore.createProjectDirectory(preferredName: preferredName)
    }

    private func ensureProjectDir(id: Any, payload: [String: Any]) {
        do {
            let root = CloudSyncManager.resolveCloudRoot()
            if let existing = projectDirectoryURL {
                let isCloud = CloudSyncManager.isCloudProjectDirectory(existing)
                try ProjectStore.ensureSubdirectories(in: existing, coordinated: isCloud)
                resolve(id: id, result: [
                    "directory": existing.path,
                    "path": existing.appendingPathComponent("project.podcaststudio").path,
                    "isCloud": isCloud,
                    "inActiveCloudRoot": CloudSyncManager.isInActiveCloudRoot(existing, root: root),
                    "projectFolderName": existing.lastPathComponent,
                    "projectLocationDisplay": CloudSyncManager.displayLocation(for: existing, root: root)
                ])
                return
            }
            let preferred = (payload["name"] as? String) ?? "new_project"
            let dir = try createDefaultProjectDirectory(preferredName: preferred)
            projectDirectoryURL = dir
            let manifestURL = dir.appendingPathComponent("project.podcaststudio")
            projectURL = manifestURL
            _ = activeProjectKey(preferredName: preferred)
            resolve(id: id, result: [
                "directory": dir.path,
                "path": manifestURL.path,
                "isCloud": CloudSyncManager.isCloudProjectDirectory(dir),
                "inActiveCloudRoot": CloudSyncManager.isInActiveCloudRoot(dir, root: root),
                "projectFolderName": dir.lastPathComponent,
                "projectLocationDisplay": CloudSyncManager.displayLocation(for: dir, root: root)
            ])
        } catch {
            resolve(id: id, error: error)
        }
    }

    private func autoSaveProject(id: Any, payload: [String: Any]) {
        guard let project = payload["project"] as? [String: Any], JSONSerialization.isValidJSONObject(project) else {
            resolve(id: id, error: StudioError.message("The project could not be saved because its contents are invalid."))
            return
        }
        do {
            if projectDirectoryURL == nil {
                let name = (project["name"] as? String) ?? "new_project"
                projectDirectoryURL = try createDefaultProjectDirectory(preferredName: name)
            }
            let dir = projectDirectoryURL!
            let prevKey = activeProjectKey(preferredName: (project["name"] as? String) ?? "new_project")
            let syncIdOverride = UUID(uuidString: prevKey) != nil ? prevKey : nil
            let historyEntry = payload["historyEntry"] as? [String: Any]
            let syncDetails = payload["syncDetails"] as? [String: Any]
            let uiState = payload["uiState"] as? [String: Any]
            let forceTranscripts = payload["forceWriteTranscripts"] as? Bool ?? false
            saveGeneration &+= 1
            let gen = saveGeneration
            saveQueue.async { [weak self] in
                do {
                    let result = try CloudSyncManager.saveProject(
                        project: project,
                        to: dir,
                        isIPad: true,
                        historyEntry: historyEntry,
                        syncDetails: syncDetails,
                        uiState: uiState,
                        forceWriteTranscripts: forceTranscripts,
                        syncIdOverride: syncIdOverride,
                        previousProjectKey: prevKey
                    )
                    let rev = ((result["cloudSync"] as? [String: Any])?["revision"] as? NSNumber)?.intValue ?? 0
                    let savedAt = (result["savedAt"] as? String) ?? ""
                    DispatchQueue.main.async {
                        guard let self else { return }
                        if self.projectDirectoryURL == dir {
                            self.projectURL = dir.appendingPathComponent("project.podcaststudio")
                            if let pKey = result["projectKey"] as? String { self.currentProjectKey = pKey }
                            let watchedDir = self.cloudWatcher.presentedItemURL?.deletingLastPathComponent().standardizedFileURL
                            if watchedDir != dir.standardizedFileURL {
                                self.cloudWatcher.watch(projectDirectory: dir, revision: rev, updatedAt: savedAt)
                            } else {
                                self.cloudWatcher.noteLocalSave(revision: rev, updatedAt: savedAt)
                            }
                            if self.saveGeneration == gen {
                                self.dirty = false
                            }
                        }
                        self.resolve(id: id, result: result)
                    }
                } catch {
                    DispatchQueue.main.async { self?.resolve(id: id, error: error) }
                }
            }
        } catch {
            resolve(id: id, error: error)
        }
    }

    private func saveProject(id: Any, payload: [String: Any]) {
        guard let project = payload["project"] as? [String: Any], JSONSerialization.isValidJSONObject(project) else {
            resolve(id: id, error: StudioError.message("The project could not be saved because its contents are invalid."))
            return
        }
        let saveAs = (payload["saveAs"] as? Bool) ?? false
        if saveAs {
            let projectName = (payload["projectName"] as? String) ?? (project["name"] as? String) ?? "new_project"
            let destination = (payload["destination"] as? String) ?? "pickFolder"
            if destination == "cloudRoot" {
                let root = CloudSyncManager.resolveCloudRoot()
                guard root.available, let projectsURL = root.projectsURL else {
                    resolve(id: id, error: StudioError.message("iCloud Drive is not available. Sign in to iCloud Drive in System Settings and try again."))
                    return
                }
                if root.mode == "custom_bookmark", ProjectStore.isProjectDirectory(projectsURL) {
                    resolve(id: id, error: StudioError.message("Your linked iCloud folder is a single project folder. Choose another iCloud folder instead."))
                    return
                }
                var coordErr: NSError?
                NSFileCoordinator(filePresenter: nil).coordinate(writingItemAt: projectsURL, options: .forMerging, error: &coordErr) { targetURL in
                    try? FileManager.default.createDirectory(at: targetURL, withIntermediateDirectories: true)
                }
                if !FileManager.default.fileExists(atPath: projectsURL.path) {
                    try? FileManager.default.createDirectory(at: projectsURL, withIntermediateDirectories: true)
                }
                performSaveProjectAs(
                    id: id,
                    payload: payload,
                    projectName: projectName,
                    destinationParent: projectsURL,
                    securityScopedURL: nil
                )
            } else {
                activePickerMode = .saveProjectAs(id: id, payload: payload, projectName: projectName)
                let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
                picker.allowsMultipleSelection = false
                let root = CloudSyncManager.resolveCloudRoot()
                if let initialDir = root.projectsURL ?? root.rootURL,
                   FileManager.default.fileExists(atPath: initialDir.path) {
                    picker.directoryURL = initialDir
                }
                picker.delegate = self
                present(picker, animated: true)
            }
            return
        }
        do {
            if projectDirectoryURL == nil {
                let name = (project["name"] as? String) ?? "new_project"
                projectDirectoryURL = try createDefaultProjectDirectory(preferredName: name)
            }
            let dir = projectDirectoryURL!
            let prevKey = activeProjectKey(preferredName: (project["name"] as? String) ?? "new_project")
            let syncIdOverride = UUID(uuidString: prevKey) != nil ? prevKey : nil
            let historyEntry = payload["historyEntry"] as? [String: Any]
            let syncDetails = payload["syncDetails"] as? [String: Any]
            let uiState = payload["uiState"] as? [String: Any]
            saveGeneration &+= 1
            let gen = saveGeneration
            saveQueue.async { [weak self] in
                do {
                    let result = try CloudSyncManager.saveProject(
                        project: project,
                        to: dir,
                        isIPad: true,
                        historyEntry: historyEntry,
                        syncDetails: syncDetails,
                        uiState: uiState,
                        forceWriteTranscripts: true,
                        syncIdOverride: syncIdOverride,
                        previousProjectKey: prevKey
                    )
                    let rev = ((result["cloudSync"] as? [String: Any])?["revision"] as? NSNumber)?.intValue ?? 0
                    let savedAt = (result["savedAt"] as? String) ?? ""
                    DispatchQueue.main.async {
                        guard let self else { return }
                        if self.projectDirectoryURL == dir {
                            self.projectURL = dir.appendingPathComponent("project.podcaststudio")
                            if let pKey = result["projectKey"] as? String { self.currentProjectKey = pKey }
                            self.cloudWatcher.watch(projectDirectory: dir, revision: rev, updatedAt: savedAt)
                            if self.saveGeneration == gen { self.dirty = false }
                        }
                        self.resolve(id: id, result: result)
                    }
                } catch {
                    DispatchQueue.main.async { self?.resolve(id: id, error: error) }
                }
            }
        } catch {
            resolve(id: id, error: error)
        }
    }

    private func performSaveProjectAs(
        id: Any,
        payload: [String: Any],
        projectName: String,
        destinationParent: URL,
        securityScopedURL: URL?
    ) {
        guard let project = payload["project"] as? [String: Any], JSONSerialization.isValidJSONObject(project) else {
            securityScopedURL?.stopAccessingSecurityScopedResource()
            resolve(id: id, error: StudioError.message("The project could not be saved because its contents are invalid."))
            return
        }
        let currentDir = projectDirectoryURL
        let prevKey = activeProjectKey(preferredName: projectName)
        let uiState = payload["uiState"] as? [String: Any]
        let historyEntry = payload["historyEntry"] as? [String: Any]
        let syncDetails = payload["syncDetails"] as? [String: Any]
        pendingOperations += 1
        saveGeneration &+= 1
        let gen = saveGeneration
        saveQueue.async { [weak self] in
            do {
                let result = try CloudSyncManager.saveProjectAs(
                    project: project,
                    projectName: projectName,
                    destinationParent: destinationParent,
                    from: currentDir,
                    previousProjectKey: prevKey,
                    isIPad: true,
                    uiState: uiState,
                    historyEntry: historyEntry,
                    syncDetails: syncDetails
                )
                DispatchQueue.main.async {
                    guard let self else {
                        securityScopedURL?.stopAccessingSecurityScopedResource()
                        return
                    }
                    self.pendingOperations = max(0, self.pendingOperations - 1)
                    if let securityScopedURL {
                        if self.activeProjectSecurityScopedURL?.path != securityScopedURL.path {
                            self.activeProjectSecurityScopedURL?.stopAccessingSecurityScopedResource()
                            self.activeProjectSecurityScopedURL = securityScopedURL
                        } else {
                            securityScopedURL.stopAccessingSecurityScopedResource()
                        }
                    } else {
                        self.activeProjectSecurityScopedURL?.stopAccessingSecurityScopedResource()
                        self.activeProjectSecurityScopedURL = nil
                    }
                    if let dirStr = result["directory"] as? String {
                        let newDir = URL(fileURLWithPath: dirStr, isDirectory: true)
                        self.projectDirectoryURL = newDir
                        self.projectURL = newDir.appendingPathComponent("project.podcaststudio")
                        if let pKey = result["projectKey"] as? String { self.currentProjectKey = pKey }
                        let rev = ((result["cloudSync"] as? [String: Any])?["revision"] as? NSNumber)?.intValue ?? 0
                        let savedAt = (result["savedAt"] as? String) ?? ""
                        self.cloudWatcher.watch(projectDirectory: newDir, revision: rev, updatedAt: savedAt)
                    }
                    if self.saveGeneration == gen { self.dirty = false }
                    self.resolve(id: id, result: result)
                }
            } catch {
                DispatchQueue.main.async {
                    if let self {
                        self.pendingOperations = max(0, self.pendingOperations - 1)
                        if let securityScopedURL, self.activeProjectSecurityScopedURL?.path != securityScopedURL.path {
                            securityScopedURL.stopAccessingSecurityScopedResource()
                        }
                        self.resolve(id: id, error: error)
                    } else {
                        securityScopedURL?.stopAccessingSecurityScopedResource()
                    }
                }
            }
        }
    }

    private func newProject(id: Any) {
        guard pendingOperations == 0 else {
            resolve(id: id, error: StudioError.message("Finish or cancel the current operation before starting a new project."))
            return
        }
        confirmDiscardIfNeeded(action: StudioLanguage.text("Start a new project")) { [weak self] proceed in
            guard let self else { return }
            guard proceed else { self.resolve(id: id, result: ["cancelled": true]); return }
            self.cloudWatcher.stop()
            self.activeProjectSecurityScopedURL?.stopAccessingSecurityScopedResource()
            self.activeProjectSecurityScopedURL = nil
            self.audio.pause()
            self.projectURL = nil
            self.projectDirectoryURL = nil
            self.currentProjectKey = nil
            self.dirty = false
            let project: [String: Any] = [
                "version": 3,
                "name": StudioLanguage.text("Untitled episode"),
                "sources": [[String: Any]](),
                "clips": [[String: Any]]()
            ]
            self.resolve(id: id, result: ["project": project])
        }
    }

    private func preprocessAudio(id: Any, payload: [String: Any]) {
        pendingOperations += 1
        do {
            let pKey = activeProjectKey(preferredName: (payload["projectName"] as? String) ?? "new_project")
            let procDir = LocalMediaVault.processedCacheDirectory(for: pKey)
            try FileManager.default.createDirectory(at: procDir, withIntermediateDirectories: true)
            var workerPayload = payload
            workerPayload["outputDir"] = procDir.path
            let projectDirPath = projectDirectoryURL?.path ?? ""
            DispatchQueue.global(qos: .userInitiated).async {
                defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
                do {
                    var result = try AudioPreprocess.handle(payload: workerPayload) { message, progress in
                        self.emit("preprocessProgress", ["message": message, "progress": progress])
                    }
                    result["projectDirectory"] = projectDirPath
                    self.resolve(id: id, result: result)
                } catch {
                    self.resolve(id: id, error: error)
                }
            }
        } catch {
            pendingOperations -= 1
            resolve(id: id, error: error)
        }
    }

    private func exportAudio(id: Any, payload: [String: Any]) {
        pendingOperations += 1
        let format = payload["format"] as? String == "m4a" ? "m4a" : "wav"
        let rawName = (payload["name"] as? String ?? StudioLanguage.text("Podcast edit"))
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: "-")
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("StudioExport-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        let tempURL = tempDir.appendingPathComponent("\(rawName).\(format)")
        emit("exportProgress", ["progress": 0])
        AudioEngine.export(payload: payload, to: tempURL, format: format, progress: { [weak self] progress in
            self?.emit("exportProgress", ["progress": progress])
        }, completion: { [weak self] error in
            DispatchQueue.main.async {
                guard let self else { return }
                self.pendingOperations -= 1
                if let error {
                    try? FileManager.default.removeItem(at: tempDir)
                    self.resolve(id: id, error: error)
                    return
                }
                self.activePickerMode = .exportFile(id: id, tempURL: tempURL)
                let picker = UIDocumentPickerViewController(forExporting: [tempURL], asCopy: true)
                picker.delegate = self
                self.present(picker, animated: true)
            }
        })
    }

    private func exportSubtitles(id: Any, payload: [String: Any]) {
        guard let format = payload["format"] as? String, ["txt", "srt", "vtt"].contains(format),
              let text = payload["text"] as? String, !text.isEmpty else {
            resolve(id: id, error: StudioError.message("Invalid subtitle format."))
            return
        }
        let rawName = (payload["name"] as? String ?? StudioLanguage.text("Podcast edit"))
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: "-")
        let tempURL = FileManager.default.temporaryDirectory.appendingPathComponent("\(rawName).\(format)")
        do {
            try text.write(to: tempURL, atomically: true, encoding: .utf8)
            activePickerMode = .exportFile(id: id, tempURL: tempURL)
            let picker = UIDocumentPickerViewController(forExporting: [tempURL], asCopy: true)
            picker.delegate = self
            present(picker, animated: true)
        } catch {
            resolve(id: id, error: error)
        }
    }

    private func cloudStatus(id: Any, payload: [String: Any]) {
        let dir = projectDirectoryURL
        let pKey = currentProjectKey ?? dir.map { CloudSyncManager.projectKey(for: $0) }
        let sources = payload["sources"] as? [[String: Any]]
        DispatchQueue.global(qos: .userInitiated).async {
            let root = CloudSyncManager.resolveCloudRoot()
            let isCloud = dir.map { CloudSyncManager.isCloudProjectDirectory($0) } ?? false
            let inActiveCloudRoot = dir.map { CloudSyncManager.isInActiveCloudRoot($0, root: root) } ?? false
            let conflicts = (isCloud && dir != nil) ? CloudSyncManager.checkConflicts(in: dir!) : []
            var result: [String: Any] = [
                "cloudRoot": root.dictionary,
                "isCloud": isCloud,
                "inActiveCloudRoot": inActiveCloudRoot,
                "directory": dir?.path ?? "",
                "projectFolderName": dir?.lastPathComponent ?? "",
                "projectLocationDisplay": CloudSyncManager.displayLocation(for: dir, root: root),
                "projectKey": pKey ?? "",
                "conflicts": conflicts
            ]
            if let sources, let pKey {
                result["localMedia"] = LocalMediaVault.mediaStatus(for: sources, projectKey: pKey)
            }
            self.resolve(id: id, result: result)
        }
    }

    private func syncProjectToCloud(id: Any, payload: [String: Any]) {
        guard let project = payload["project"] as? [String: Any], JSONSerialization.isValidJSONObject(project) else {
            resolve(id: id, error: StudioError.message("The project could not be saved because its contents are invalid."))
            return
        }
        let uiState = payload["uiState"] as? [String: Any]
        let historyEntry = payload["historyEntry"] as? [String: Any]
        let currentDir = projectDirectoryURL
        let prevKey = currentProjectKey
        pendingOperations += 1
        saveQueue.async { [weak self] in
            do {
                let result = try CloudSyncManager.publishToCloud(
                    project: project,
                    from: currentDir,
                    isIPad: true,
                    uiState: uiState,
                    historyEntry: historyEntry,
                    previousProjectKey: prevKey
                )
                DispatchQueue.main.async {
                    guard let self else { return }
                    self.pendingOperations = max(0, self.pendingOperations - 1)
                    if let dirStr = result["directory"] as? String {
                        let newDir = URL(fileURLWithPath: dirStr, isDirectory: true)
                        self.activeProjectSecurityScopedURL?.stopAccessingSecurityScopedResource()
                        self.activeProjectSecurityScopedURL = nil
                        self.projectDirectoryURL = newDir
                        self.projectURL = newDir.appendingPathComponent("project.podcaststudio")
                        self.currentProjectKey = result["projectKey"] as? String
                        let rev = ((result["cloudSync"] as? [String: Any])?["revision"] as? NSNumber)?.intValue ?? 1
                        let savedAt = (result["savedAt"] as? String) ?? ""
                        self.cloudWatcher.watch(projectDirectory: newDir, revision: rev, updatedAt: savedAt)
                    }
                    self.dirty = false
                    self.resolve(id: id, result: result)
                }
            } catch {
                DispatchQueue.main.async {
                    self?.pendingOperations = max(0, (self?.pendingOperations ?? 1) - 1)
                    self?.resolve(id: id, error: error)
                }
            }
        }
    }

    private func resolveCloudConflict(id: Any, payload: [String: Any]) {
        guard let dir = projectDirectoryURL else {
            resolve(id: id, error: StudioError.message("No saved project is currently open."))
            return
        }
        let choice = (payload["choice"] as? String) ?? "keepCurrent"
        let conflictURL = payload["url"] as? String
        pendingOperations += 1
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            do {
                let res = try CloudSyncManager.resolveConflicts(in: dir, choice: choice, conflictURLPath: conflictURL)
                DispatchQueue.main.async {
                    guard let self else { return }
                    self.pendingOperations -= 1
                    if res["reloaded"] as? Bool == true {
                        self.loadProject(url: dir, id: id)
                    } else {
                        self.resolve(id: id, result: res)
                    }
                }
            } catch {
                DispatchQueue.main.async {
                    self?.pendingOperations -= 1
                    self?.resolve(id: id, error: error)
                }
            }
        }
    }

    private func loadProject(url: URL, id: Any?, securityScopedURL: URL? = nil) {
        audio.pause()
        pendingOperations += 1
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else {
                securityScopedURL?.stopAccessingSecurityScopedResource()
                return
            }
            do {
                let loaded = try CloudSyncManager.loadProject(url: url, isIPad: true)
                guard let project = loaded["project"] as? [String: Any] else {
                    throw StudioError.message("This file is not a valid Two Of Coins Studio project.")
                }
                try ProjectValidator.validateProject(project)
                let bridgeLoaded = ProjectValidator.packLoadedProjectForBridge(loaded)
                let rev = ((loaded["cloudSync"] as? [String: Any])?["revision"] as? NSNumber)?.intValue ?? 0
                let updatedAt = (project["updatedAt"] as? String) ?? ""
                DispatchQueue.main.async {
                    self.pendingOperations -= 1
                    if self.activeProjectSecurityScopedURL?.path != securityScopedURL?.path {
                        self.activeProjectSecurityScopedURL?.stopAccessingSecurityScopedResource()
                        self.activeProjectSecurityScopedURL = securityScopedURL
                    } else if let securityScopedURL {
                        securityScopedURL.stopAccessingSecurityScopedResource()
                    }
                    self.audio.pause()
                    let pathStr = (loaded["path"] as? String) ?? url.path
                    self.projectURL = URL(fileURLWithPath: pathStr)
                    self.currentProjectKey = loaded["projectKey"] as? String
                    if let dirStr = loaded["directory"] as? String {
                        let dir = URL(fileURLWithPath: dirStr, isDirectory: true)
                        self.projectDirectoryURL = dir
                        self.cloudWatcher.watch(projectDirectory: dir, revision: rev, updatedAt: updatedAt)
                    } else {
                        self.projectDirectoryURL = nil
                        self.cloudWatcher.stop()
                    }
                    self.dirty = false
                    if let id = id { self.resolve(id: id, result: bridgeLoaded) } else { self.emit("projectOpened", bridgeLoaded) }
                }
            } catch {
                securityScopedURL?.stopAccessingSecurityScopedResource()
                DispatchQueue.main.async {
                    self.pendingOperations -= 1
                    if let id = id { self.resolve(id: id, error: error) } else { self.emit("error", ["message": error.localizedDescription]) }
                }
            }
        }
    }

    // MARK: - JS Evaluation

    private func resolve(id: Any, result: [String: Any]? = nil, error: Error? = nil) {
        let values: [Any] = [id, result ?? [:], error.map { StudioLanguage.text($0.localizedDescription) as Any } ?? NSNull()]
        evaluate(function: "nativeResult", arguments: values)
    }

    private func emit(_ name: String, _ payload: [String: Any]) {
        evaluate(function: "nativeEvent", arguments: [name, payload])
    }

    private func evaluate(function: String, arguments: [Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: arguments, options: [.fragmentsAllowed]),
              let json = String(data: data, encoding: .utf8) else { return }
        let body = "if (typeof window.\(function) === 'function') window.\(function).apply(null, JSON.parse(payload));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.callAsyncJavaScript(body, arguments: ["payload": json], in: nil, in: .page, completionHandler: nil)
        }
    }
}
