import AppKit
import WebKit
import AVFoundation
import UniformTypeIdentifiers

protocol NativeTranscribing: AnyObject {
    var eventHandler: ((String, [String: Any]) -> Void)? { get set }
    @discardableResult func handle(action: String, payload: [String: Any], completion: @escaping ([String: Any]?, Error?) -> Void) -> Bool
}

@main
enum TwoOfCoinsStudioMain {
    static func main() {
        if CommandLine.arguments.contains("--self-test") {
            do { try AudioEngine.runSelfTest(); exit(0) }
            catch { fputs("Self-test failed: \(error)\n", stderr); exit(1) }
        }
        if let index = CommandLine.arguments.firstIndex(of: "--sync-audio"), CommandLine.arguments.count > index + 1 {
            do {
                let configData = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[index + 1]))
                guard let payload = try JSONSerialization.jsonObject(with: configData) as? [String: Any] else {
                    throw StudioError.message("Invalid sync configuration.")
                }
                let result = try AudioSync.handle(payload: payload)
                let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
                print(String(data: data, encoding: .utf8)!); exit(0)
            } catch { fputs("Audio sync failed: \(error)\n", stderr); exit(1) }
        }
        if let index = CommandLine.arguments.firstIndex(of: "--inspect-audio"), CommandLine.arguments.count > index + 1 {
            do {
                let source = try AudioEngine.inspect(url: URL(fileURLWithPath: CommandLine.arguments[index + 1]))
                let data = try JSONSerialization.data(withJSONObject: source, options: [.sortedKeys])
                print(String(data: data, encoding: .utf8)!); exit(0)
            } catch { fputs("Audio inspection failed: \(error)\n", stderr); exit(1) }
        }
        let app = NSApplication.shared
        let delegate = StudioAppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
        withExtendedLifetime(delegate) {}
    }
}

final class StudioAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private let audio = AudioEngine()
    private let transcriber: NativeTranscribing = Transcriber()
    private var resourceDirectory: URL!
    private var projectURL: URL?
    private var projectDirectoryURL: URL?
    private var dirty = false
    private var pageReady = false
    private var pendingProject: URL?
    private var pendingOperations = 0
    private var documentTitle: String?
    private let saveQueue = DispatchQueue(label: "com.twoofcoins.studio.save", qos: .utility)
    private var saveGeneration: UInt64 = 0
    private var appVersion: String { Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "4.0.0" }
    private static let hideExportAckDefaultsKey = "studio.hideExportAckPrompt"

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let iconURL = Bundle.main.url(forResource: "AppIcon", withExtension: "icns"),
           let iconImage = NSImage(contentsOf: iconURL) {
            NSApp.applicationIconImage = iconImage
        }
        makeMenu()
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.add(self, name: "studio")
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.websiteDataStore = .nonPersistent()
        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self; webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        if #available(macOS 13.3, *) { webView.isInspectable = ProcessInfo.processInfo.environment["PODCAST_STUDIO_DEBUG"] == "1" }
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let styleMask: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
        let maxFrameWidth = max(960, screen.width - 24)
        let maxFrameHeight = max(580, screen.height - 24)
        let targetFrame = NSRect(x: 0, y: 0, width: min(1400, maxFrameWidth), height: min(860, maxFrameHeight))
        let contentRect = NSWindow.contentRect(forFrameRect: targetFrame, styleMask: styleMask)
        window = NSWindow(contentRect: contentRect, styleMask: styleMask, backing: .buffered, defer: false)
        window.title = StudioLanguage.appName
        window.appearance = NSAppearance(named: .aqua)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .visible
        window.backgroundColor = NSColor(calibratedRed: 0.966, green: 0.958, blue: 0.942, alpha: 1)
        window.minSize = NSSize(width: min(960, screen.width), height: min(580, screen.height))
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentView = webView
        let originX = screen.origin.x + floor((screen.width - window.frame.width) / 2)
        let originY = screen.origin.y + floor((screen.height - window.frame.height) / 2)
        window.setFrameOrigin(NSPoint(x: max(screen.origin.x, originX), y: max(screen.origin.y, originY)))
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        audio.eventHandler = { [weak self] name, value in self?.emit(name, value) }
        transcriber.eventHandler = { [weak self] name, value in self?.emit(name, value) }
        resourceDirectory = Bundle.main.resourceURL?.appendingPathComponent("web", isDirectory: true)
        if !FileManager.default.fileExists(atPath: resourceDirectory.appendingPathComponent("index.html").path) {
            resourceDirectory = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("Resources/web", isDirectory: true)
        }
        let index = resourceDirectory.appendingPathComponent("index.html")
        guard FileManager.default.fileExists(atPath: index.path) else {
            let alert = NSAlert(); alert.messageText = StudioLanguage.text("Two Of Coins Studio could not start")
            alert.informativeText = StudioLanguage.text("The bundled editor is missing. Rebuild or reinstall the app.")
            alert.runModal(); NSApp.terminate(nil); return
        }
        if let argumentIndex = CommandLine.arguments.firstIndex(of: "--open-project"), CommandLine.arguments.count > argumentIndex + 1 {
            pendingProject = URL(fileURLWithPath: CommandLine.arguments[argumentIndex + 1])
        }
        webView.loadFileURL(index, allowingReadAccessTo: resourceDirectory)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if dirty && !confirmDiscard() { return .terminateCancel }
        audio.pause()
        _ = transcriber.handle(action: "cancelTranscription", payload: [:], completion: { _, _ in })
        saveQueue.sync {}
        return .terminateNow
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if dirty && !confirmDiscard() { return false }
        dirty = false
        return true
    }

    private func confirmDiscard(action: String = "Close") -> Bool {
        let alert = NSAlert(); alert.messageText = StudioLanguage.text("\(StudioLanguage.text(action)) without saving this edit?")
        alert.informativeText = StudioLanguage.text("Your original audio files are unchanged. Save the project first to keep your edits.")
        alert.addButton(withTitle: StudioLanguage.text("Keep Editing")); alert.addButton(withTitle: StudioLanguage.text("Discard Edits"))
        return alert.runModal() == .alertSecondButtonReturn
    }

    func application(_ sender: NSApplication, openFile filename: String) -> Bool {
        let url = URL(fileURLWithPath: filename)
        let isProjectDir = ProjectStore.isProjectDirectory(url)
        guard url.pathExtension.lowercased() == "podcaststudio" || isProjectDir else { return false }
        if pendingOperations > 0 {
            emit("error", ["message": "Finish or cancel the current operation before opening another project."])
            return false
        }
        if pageReady && dirty && !confirmDiscard(action: StudioLanguage.text("Open another project")) { return false }
        if pageReady { loadProject(url: url, id: nil) } else { pendingProject = url }
        return true
    }

    private func makeMenu() {
        let menu = NSMenu()
        let appRoot = NSMenuItem(); menu.addItem(appRoot)
        let appMenu = NSMenu(); appRoot.submenu = appMenu
        appMenu.addItem(withTitle: StudioLanguage.text("About Two Of Coins Studio"), action: #selector(about), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: StudioLanguage.text("Hide Two Of Coins Studio"), action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: StudioLanguage.text("Quit Two Of Coins Studio"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let fileRoot = NSMenuItem(); menu.addItem(fileRoot); fileRoot.submenu = NSMenu(title: StudioLanguage.text("File"))
        let file = fileRoot.submenu!
        file.addItem(withTitle: StudioLanguage.text("New Project"), action: #selector(newCommand), keyEquivalent: "n")
        file.addItem(withTitle: StudioLanguage.text("Import Audio…"), action: #selector(importCommand), keyEquivalent: "i")
        file.addItem(withTitle: StudioLanguage.text("Open Project…"), action: #selector(openCommand), keyEquivalent: "o")
        file.addItem(withTitle: StudioLanguage.text("Save Project"), action: #selector(saveCommand), keyEquivalent: "s")
        let saveAs = file.addItem(withTitle: StudioLanguage.text("Save Project As…"), action: #selector(saveAsCommand), keyEquivalent: "s"); saveAs.keyEquivalentModifierMask = [.command, .shift]
        file.addItem(withTitle: StudioLanguage.text("Reveal Project Folder"), action: #selector(revealProjectFolderCommand), keyEquivalent: "")
        file.addItem(withTitle: StudioLanguage.text("Locate Missing Audio…"), action: #selector(relinkCommand), keyEquivalent: "")
        file.addItem(.separator())
        file.addItem(withTitle: StudioLanguage.text("Export Audio…"), action: #selector(exportCommand), keyEquivalent: "e")
        let editRoot = NSMenuItem(); menu.addItem(editRoot); editRoot.submenu = NSMenu(title: StudioLanguage.text("Edit"))
        let edit = editRoot.submenu!
        edit.addItem(withTitle: StudioLanguage.text("Undo"), action: #selector(undoCommand), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: StudioLanguage.text("Redo"), action: #selector(redoCommand), keyEquivalent: "z"); redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: StudioLanguage.text("Cut"), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: StudioLanguage.text("Copy"), action: #selector(copyCommand), keyEquivalent: "c")
        edit.addItem(withTitle: StudioLanguage.text("Paste"), action: #selector(pasteCommand), keyEquivalent: "v")
        edit.addItem(withTitle: StudioLanguage.text("Select All"), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        edit.addItem(.separator())
        edit.addItem(withTitle: StudioLanguage.text("Split Selected Track"), action: #selector(splitCommand), keyEquivalent: "")
        edit.addItem(withTitle: StudioLanguage.text("Insert Silence…"), action: #selector(silenceCommand), keyEquivalent: "")
        edit.addItem(withTitle: StudioLanguage.text("Delete Selection"), action: #selector(deleteCommand), keyEquivalent: "")
        edit.addItem(.separator())
        edit.addItem(withTitle: StudioLanguage.text("Audio Preprocessing…"), action: #selector(preprocessCommand), keyEquivalent: "")
        let windowRoot = NSMenuItem(); menu.addItem(windowRoot); windowRoot.submenu = NSMenu(title: StudioLanguage.text("Window"))
        windowRoot.submenu?.addItem(withTitle: StudioLanguage.text("Minimize"), action: #selector(NSWindow.miniaturize(_:)), keyEquivalent: "m")
        windowRoot.submenu?.addItem(withTitle: StudioLanguage.text("Zoom"), action: #selector(NSWindow.zoom(_:)), keyEquivalent: "")
        windowRoot.submenu?.addItem(.separator())
        let languageTitle = StudioLanguage.current == "zh" ? "语言：切换为 English" : "Language: Switch to 中文"
        windowRoot.submenu?.addItem(withTitle: languageTitle, action: #selector(toggleLanguageCommand), keyEquivalent: "")
        let helpRoot = NSMenuItem(); menu.addItem(helpRoot)
        let helpMenu = NSMenu(title: StudioLanguage.text("Help"))
        helpRoot.submenu = helpMenu
        let cheatsheet = helpMenu.addItem(withTitle: StudioLanguage.text("Show Cheatsheet"), action: #selector(showCheatsheetCommand), keyEquivalent: "/")
        cheatsheet.keyEquivalentModifierMask = [.command, .shift]
        NSApp.mainMenu = menu
        NSApp.windowsMenu = windowRoot.submenu
        NSApp.helpMenu = helpMenu
    }

    @objc private func about() {
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .center
        paragraph.lineSpacing = 3
        let credits = NSAttributedString(
            string: StudioLanguage.text("Ruidong Chen\nTwo of Coins Podcast"),
            attributes: [
                .font: NSFont.systemFont(ofSize: 12),
                .foregroundColor: NSColor.secondaryLabelColor,
                .paragraphStyle: paragraph
            ]
        )
        NSApp.orderFrontStandardAboutPanel(options: [
            .applicationName: StudioLanguage.appName, .applicationVersion: appVersion,
            .credits: credits, NSApplication.AboutPanelOptionKey(rawValue: "Copyright"): ""
        ])
    }
    @objc private func newCommand() { emit("command", ["command": "new"]) }
    @objc private func importCommand() { emit("command", ["command": "import"]) }
    @objc private func openCommand() { emit("command", ["command": "open"]) }
    @objc private func saveCommand() { emit("command", ["command": "save"]) }
    @objc private func saveAsCommand() { emit("command", ["command": "saveAs"]) }
    @objc private func revealProjectFolderCommand() {
        if let dir = projectDirectoryURL ?? projectURL?.deletingLastPathComponent() {
            NSWorkspace.shared.activateFileViewerSelecting([dir])
        }
    }
    @objc private func relinkCommand() { emit("command", ["command": "relink"]) }
    @objc private func exportCommand() { emit("command", ["command": "export"]) }
    @objc private func undoCommand() { emit("command", ["command": "undo"]) }
    @objc private func redoCommand() { emit("command", ["command": "redo"]) }
    @objc private func splitCommand() { emit("command", ["command": "split"]) }
    @objc private func silenceCommand() { emit("command", ["command": "silence"]) }
    @objc private func deleteCommand() { emit("command", ["command": "delete"]) }
    @objc private func preprocessCommand() { emit("command", ["command": "preprocess"]) }
    @objc private func toggleLanguageCommand() { emit("command", ["command": "toggleLanguage"]) }
    @objc private func showCheatsheetCommand() { emit("command", ["command": "cheatsheet"]) }
    @objc private func copyCommand() { clipboardCommand("copy", fallback: #selector(NSText.copy(_:))) }
    @objc private func pasteCommand() { clipboardCommand("paste", fallback: #selector(NSText.paste(_:))) }
    private func clipboardCommand(_ command: String, fallback: Selector) {
        webView.evaluateJavaScript("window.studioWantsClipClipboard('\(command)')") { [weak self] result, _ in
            guard let self = self else { return }
            if result as? Bool == true { self.emit("command", ["command": command]) }
            else { NSApp.sendAction(fallback, to: nil, from: self) }
        }
    }


    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageReady = true
        emit("ready", ["platform": "macOS", "version": appVersion])
        if let project = pendingProject { pendingProject = nil; loadProject(url: project, id: nil) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, url.isFileURL,
              url.standardizedFileURL.path.hasPrefix(resourceDirectory.standardizedFileURL.path + "/") else {
            decisionHandler(.cancel); return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert(); alert.messageText = message
        alert.addButton(withTitle: StudioLanguage.text("Cancel")); alert.addButton(withTitle: StudioLanguage.text("Continue"))
        alert.beginSheetModal(for: window) { response in completionHandler(response == .alertSecondButtonReturn) }
    }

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
            case "importAudio": importAudio(id: id)
            case "importSplitStereo": importSplitStereo(id: id)
            case "splitStereoSource": splitStereoSource(id: id, payload: payload)
            case "cutActivity":
                pendingOperations += 1
                DispatchQueue.global(qos: .userInitiated).async {
                    defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
                    do { self.resolve(id: id, result: try CutActivity.analyze(payload: payload)) }
                    catch { self.resolve(id: id, error: error) }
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
            case "play": resolve(id: id, result: try audio.play(payload: payload))
            case "pause": resolve(id: id, result: audio.pause())
            case "seek": resolve(id: id, result: audio.seek(time: (payload["time"] as? NSNumber)?.doubleValue ?? 0))
            case "setRate": resolve(id: id, result: audio.setRate(rate: (payload["rate"] as? NSNumber)?.doubleValue ?? 1))
            case "exportAudio": exportAudio(id: id, payload: payload)
            case "exportSubtitles": exportSubtitles(id: id, payload: payload)
            case "ensureProjectDir": ensureProjectDir(id: id, payload: payload)
            case "autoSaveProject": autoSaveProject(id: id, payload: payload)
            case "listRecentProjects": resolve(id: id, result: ["projects": ProjectStore.listRecentProjects()])
            case "openProjectAtPath":
                guard pendingOperations == 0 else {
                    throw StudioError.message("Finish or cancel the current operation before opening another project.")
                }
                if dirty && !confirmDiscard(action: StudioLanguage.text("Open another project")) {
                    resolve(id: id, result: ["cancelled": true])
                    return
                }
                guard let path = payload["path"] as? String, !path.isEmpty else {
                    throw StudioError.message("Invalid project path.")
                }
                loadProject(url: URL(fileURLWithPath: path), id: id)
            case "preprocessAudio": preprocessAudio(id: id, payload: payload)
            case "relinkSources": relinkSources(id: id, payload: payload)
            case "saveProject": saveProject(id: id, payload: payload)
            case "openProject": openProject(id: id)
            case "newProject": newProject(id: id)
            case "revealFile":
                if let path = payload["path"] as? String { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
                resolve(id: id, result: [:])
            case "dirtyState":
                let nextDirty = payload["dirty"] as? Bool ?? false
                if nextDirty { saveGeneration &+= 1 }
                dirty = nextDirty
                window.isDocumentEdited = dirty
                if let title = payload["title"] as? String { documentTitle = title; window.title = "\(title) — \(StudioLanguage.appName)" }
                resolve(id: id, result: [:])
            case "appInfo":
                resolve(id: id, result: [
                    "name": StudioLanguage.appName,
                    "version": appVersion,
                    "platform": "macOS",
                    "language": StudioLanguage.current,
                    "hideExportAckPrompt": UserDefaults.standard.bool(forKey: Self.hideExportAckDefaultsKey)
                ])
            case "setExportAckHidden":
                let hidden = payload["hidden"] as? Bool ?? false
                UserDefaults.standard.set(hidden, forKey: Self.hideExportAckDefaultsKey)
                resolve(id: id, result: ["hidden": hidden])
            case "setLanguage":
                guard let language = payload["language"] as? String else { throw StudioError.message("Unsupported interface language.") }
                try StudioLanguage.set(language)
                makeMenu()
                window.title = documentTitle.map { "\($0) — \(StudioLanguage.appName)" } ?? StudioLanguage.appName
                resolve(id: id, result: ["language": StudioLanguage.current])
            default: throw StudioError.message("Unsupported editor action: \(action)")
            }
        } catch { resolve(id: id, error: error) }
    }

    private func importAudio(id: Any) {
        pendingOperations += 1
        let panel = NSOpenPanel(); panel.title = StudioLanguage.text("Import audio")
        panel.prompt = StudioLanguage.text("Import"); panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.allowedContentTypes = [.audio, .movie]
        panel.beginSheetModal(for: window) { [weak self] response in
            guard let self = self else { return }
            guard response == .OK else { self.pendingOperations -= 1; self.resolve(id: id, result: ["cancelled": true, "sources": []]); return }
            let urls = panel.urls
            DispatchQueue.global(qos: .userInitiated).async {
                defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
                do {
                    var sources = [[String: Any]]()
                    for (index, url) in urls.enumerated() {
                        let source = try AudioEngine.inspect(url: url) { progress in
                            self.emit("importProgress", ["name": url.lastPathComponent, "progress": (Double(index) + progress) / Double(urls.count)])
                        }
                        sources.append(source)
                    }
                    self.resolve(id: id, result: ["sources": sources])
                } catch { self.resolve(id: id, error: error) }
            }
        }
    }

    private func importSplitStereo(id: Any) {
        pendingOperations += 1
        let panel = NSOpenPanel(); panel.title = StudioLanguage.text("Import split-stereo recording (L/R)")
        panel.prompt = StudioLanguage.text("Import"); panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.allowedContentTypes = [.audio, .movie]
        panel.beginSheetModal(for: window) { [weak self] response in
            guard let self = self else { return }
            guard response == .OK, let url = panel.url else {
                self.pendingOperations -= 1
                self.resolve(id: id, result: ["cancelled": true, "sources": []])
                return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
                do {
                    let sources = try AudioEngine.inspectSplitStereo(url: url) { progress in
                        self.emit("importProgress", ["name": url.lastPathComponent, "progress": progress])
                    }
                    self.resolve(id: id, result: ["sources": sources])
                } catch { self.resolve(id: id, error: error) }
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
        pendingOperations += 1
        DispatchQueue.global(qos: .userInitiated).async {
            defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
            do {
                let sources = try AudioEngine.inspectSplitStereo(url: url, displayName: displayName) { progress in
                    self.emit("importProgress", ["name": url.lastPathComponent, "progress": progress])
                }
                self.resolve(id: id, result: ["sources": sources])
            } catch { self.resolve(id: id, error: error) }
        }
    }

    private func exportAudio(id: Any, payload: [String: Any]) {
        pendingOperations += 1
        let format = payload["format"] as? String == "m4a" ? "m4a" : "wav"
        let panel = NSSavePanel(); panel.title = StudioLanguage.text("Export edited audio")
        panel.prompt = StudioLanguage.text("Save")
        panel.nameFieldStringValue = (payload["name"] as? String ?? StudioLanguage.text("Podcast edit")) + "." + format
        panel.allowedContentTypes = [format == "wav" ? .wav : .mpeg4Audio]
        panel.beginSheetModal(for: window) { [weak self] response in
            guard let self = self else { return }
            guard response == .OK, let url = panel.url else { self.pendingOperations -= 1; self.resolve(id: id, result: ["cancelled": true]); return }
            self.emit("exportProgress", ["progress": 0])
            AudioEngine.export(payload: payload, to: url, format: format, progress: { progress in
                self.emit("exportProgress", ["progress": progress])
            }, completion: { error in
                DispatchQueue.main.async {
                    self.pendingOperations -= 1
                    self.resolve(id: id, result: error == nil ? ["path": url.path] : nil, error: error)
                }
            })
        }
    }

    private func exportSubtitles(id: Any, payload: [String: Any]) {
        guard let format = payload["format"] as? String, ["txt", "srt", "vtt"].contains(format),
              let type = (format == "txt" ? UTType.plainText : UTType(filenameExtension: format)),
              let text = payload["text"] as? String, !text.isEmpty else {
            resolve(id: id, error: StudioError.message("Invalid subtitle format."))
            return
        }
        let panel = NSSavePanel()
        panel.title = StudioLanguage.text("Export transcript")
        panel.prompt = StudioLanguage.text("Save")
        panel.allowedContentTypes = [type]
        panel.nameFieldStringValue = (payload["name"] as? String ?? StudioLanguage.text("Podcast edit")) + "." + format
        panel.directoryURL = projectURL?.deletingLastPathComponent()
        pendingOperations += 1
        panel.beginSheetModal(for: window) { [weak self] response in
            guard let self = self else { return }
            defer { self.pendingOperations -= 1 }
            guard response == .OK, let url = panel.url else {
                self.resolve(id: id, result: ["cancelled": true])
                return
            }
            do {
                try text.write(to: url, atomically: true, encoding: .utf8)
                self.resolve(id: id, result: ["path": url.path])
            } catch { self.resolve(id: id, error: error) }
        }
    }

    private var projectType: UTType { UTType(filenameExtension: "podcaststudio") ?? UTType(exportedAs: "com.podcaststudio.project", conformingTo: .json) }

    private func ensureProjectDir(id: Any, payload: [String: Any]) {
        do {
            if let existing = projectDirectoryURL {
                try ProjectStore.ensureSubdirectories(in: existing)
                resolve(id: id, result: ["directory": existing.path, "path": existing.appendingPathComponent("project.podcaststudio").path])
                return
            }
            let preferred = (payload["name"] as? String) ?? "new_project"
            let dir = try ProjectStore.createProjectDirectory(preferredName: preferred)
            projectDirectoryURL = dir
            let manifestURL = dir.appendingPathComponent("project.podcaststudio")
            projectURL = manifestURL
            window.representedURL = dir
            resolve(id: id, result: ["directory": dir.path, "path": manifestURL.path])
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
                projectDirectoryURL = try ProjectStore.createProjectDirectory(preferredName: name)
            }
            let dir = projectDirectoryURL!
            let historyEntry = payload["historyEntry"] as? [String: Any]
            let syncDetails = payload["syncDetails"] as? [String: Any]
            let uiState = payload["uiState"] as? [String: Any]
            let forceTranscripts = payload["forceWriteTranscripts"] as? Bool ?? false
            saveGeneration &+= 1
            let gen = saveGeneration
            saveQueue.async { [weak self] in
                do {
                    let result = try ProjectStore.save(
                        project: project,
                        to: dir,
                        historyEntry: historyEntry,
                        syncDetails: syncDetails,
                        uiState: uiState,
                        forceWriteTranscripts: forceTranscripts
                    )
                    DispatchQueue.main.async {
                        guard let self else { return }
                        if self.projectDirectoryURL == dir {
                            self.projectURL = dir.appendingPathComponent("project.podcaststudio")
                            self.window.representedURL = dir
                            if self.saveGeneration == gen {
                                self.dirty = false
                                self.window.isDocumentEdited = false
                            }
                        }
                        self.resolve(id: id, result: result)
                    }
                } catch {
                    DispatchQueue.main.async {
                        self?.resolve(id: id, error: error)
                    }
                }
            }
        } catch {
            resolve(id: id, error: error)
        }
    }

    private func preprocessAudio(id: Any, payload: [String: Any]) {
        pendingOperations += 1
        do {
            if projectDirectoryURL == nil {
                let name = (payload["projectName"] as? String) ?? "new_project"
                projectDirectoryURL = try ProjectStore.createProjectDirectory(preferredName: name)
                window.representedURL = projectDirectoryURL
            }
            let cacheProcessedDir = projectDirectoryURL!.appendingPathComponent("cache/processed", isDirectory: true)
            var workerPayload = payload
            workerPayload["outputDir"] = cacheProcessedDir.path
            let projectDirPath = projectDirectoryURL!.path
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

    private func saveProject(id: Any, payload: [String: Any]) {
        guard let project = payload["project"] as? [String: Any], JSONSerialization.isValidJSONObject(project) else {
            resolve(id: id, error: StudioError.message("The project could not be saved because its contents are invalid.")); return
        }
        let saveAs = (payload["saveAs"] as? Bool) ?? false
        if !saveAs, let dir = projectDirectoryURL {
            let historyEntry = payload["historyEntry"] as? [String: Any]
            let syncDetails = payload["syncDetails"] as? [String: Any]
            let uiState = payload["uiState"] as? [String: Any]
            saveGeneration &+= 1
            let gen = saveGeneration
            saveQueue.async { [weak self] in
                do {
                    let result = try ProjectStore.save(
                        project: project,
                        to: dir,
                        historyEntry: historyEntry,
                        syncDetails: syncDetails,
                        uiState: uiState,
                        forceWriteTranscripts: true
                    )
                    DispatchQueue.main.async {
                        guard let self else { return }
                        if self.projectDirectoryURL == dir {
                            self.projectURL = dir.appendingPathComponent("project.podcaststudio")
                            self.window.representedURL = dir
                            if self.saveGeneration == gen {
                                self.dirty = false
                                self.window.isDocumentEdited = false
                            }
                        }
                        self.resolve(id: id, result: result)
                    }
                } catch {
                    DispatchQueue.main.async {
                        self?.resolve(id: id, error: error)
                    }
                }
            }
            return
        }
        let panel = NSSavePanel(); panel.title = StudioLanguage.text(saveAs ? "Save project as" : "Save project")
        panel.prompt = StudioLanguage.text("Save")
        let rawName = (project["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: "-")
        let untitledNames: Set<String> = ["", "Untitled episode", "未命名节目", "Untitled podcast"]
        let defaultName = untitledNames.contains(rawName) ? ProjectStore.slugify(rawName) : rawName
        panel.nameFieldStringValue = defaultName
        try? FileManager.default.createDirectory(at: ProjectStore.baseDirectory, withIntermediateDirectories: true)
        panel.directoryURL = projectDirectoryURL?.deletingLastPathComponent() ?? ProjectStore.baseDirectory
        panel.canCreateDirectories = true
        panel.beginSheetModal(for: window) { [weak self] response in
            guard let self = self else { return }
            guard response == .OK, let url = panel.url else { self.resolve(id: id, result: ["cancelled": true]); return }
            do {
                let targetDir = try ProjectStore.resolveSaveTargetDirectory(for: url)
                let chosenName = targetDir.lastPathComponent
                var updatedProject = project
                if !chosenName.isEmpty {
                    updatedProject["name"] = chosenName
                }
                try ProjectStore.ensureSubdirectories(in: targetDir)
                var remappedProcessedPaths = [String: String]()
                if let oldDir = self.projectDirectoryURL,
                   oldDir.resolvingSymlinksInPath().standardizedFileURL != targetDir.resolvingSymlinksInPath().standardizedFileURL {
                    try ProjectStore.copyProjectArtifacts(from: oldDir, to: targetDir)
                    let oldProcessedDir = oldDir.appendingPathComponent("cache/processed", isDirectory: true)
                    let newProcessedDir = targetDir.appendingPathComponent("cache/processed", isDirectory: true)
                    let oldPrefix = oldProcessedDir.resolvingSymlinksInPath().standardizedFileURL.path + "/"
                    func remapProcessed(_ raw: String) -> String {
                        let std = URL(fileURLWithPath: raw).resolvingSymlinksInPath().standardizedFileURL.path
                        if std.hasPrefix(oldPrefix) {
                            return newProcessedDir.appendingPathComponent(URL(fileURLWithPath: raw).lastPathComponent).path
                        }
                        return raw
                    }
                    if var srcs = updatedProject["sources"] as? [[String: Any]] {
                        for i in srcs.indices {
                            if let p = srcs[i]["processedPath"] as? String, !p.isEmpty {
                                let remapped = remapProcessed(p)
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
                                let remapped = remapProcessed(p)
                                info["processedPath"] = remapped
                                if remapped != p {
                                    remappedProcessedPaths[sid] = remapped
                                }
                            }
                            perSource[sid] = info
                        }
                        ap["perSource"] = perSource
                        updatedProject["audioProcessing"] = ap
                    }
                }
                var result = try ProjectStore.save(
                    project: updatedProject,
                    to: targetDir,
                    historyEntry: payload["historyEntry"] as? [String: Any],
                    syncDetails: payload["syncDetails"] as? [String: Any],
                    uiState: payload["uiState"] as? [String: Any],
                    forceWriteTranscripts: true
                )
                if !remappedProcessedPaths.isEmpty {
                    result["remappedProcessedPaths"] = remappedProcessedPaths
                }
                self.projectDirectoryURL = targetDir
                self.projectURL = targetDir.appendingPathComponent("project.podcaststudio")
                self.dirty = false; self.window.isDocumentEdited = false
                if !chosenName.isEmpty {
                    self.documentTitle = chosenName
                    self.window.title = "\(chosenName) — \(StudioLanguage.appName)"
                    result["name"] = chosenName
                }
                self.window.representedURL = targetDir
                self.resolve(id: id, result: result)
            } catch { self.resolve(id: id, error: error) }
        }
    }

    private func openProject(id: Any) {
        guard pendingOperations == 0 else {
            resolve(id: id, error: StudioError.message("Finish or cancel the current operation before opening another project.")); return
        }
        if dirty && !confirmDiscard(action: StudioLanguage.text("Open another project")) { resolve(id: id, result: ["cancelled": true]); return }
        let panel = NSOpenPanel(); panel.title = StudioLanguage.text("Open podcast project")
        panel.prompt = StudioLanguage.text("Open")
        panel.allowedContentTypes = [projectType, .json, .folder]
        panel.canChooseDirectories = true
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = false
        if FileManager.default.fileExists(atPath: ProjectStore.baseDirectory.path) {
            panel.directoryURL = ProjectStore.baseDirectory
        }
        panel.beginSheetModal(for: window) { [weak self] response in
            guard let self = self else { return }
            guard response == .OK, let url = panel.url else { self.resolve(id: id, result: ["cancelled": true]); return }
            self.loadProject(url: url, id: id)
        }
    }

    private func newProject(id: Any) {
        guard pendingOperations == 0 else {
            resolve(id: id, error: StudioError.message("Finish or cancel the current operation before starting a new project.")); return
        }
        if dirty && !confirmDiscard(action: StudioLanguage.text("Start a new project")) {
            resolve(id: id, result: ["cancelled": true]); return
        }
        audio.pause()
        projectURL = nil; projectDirectoryURL = nil; window.representedURL = nil
        dirty = false; documentTitle = nil; window.isDocumentEdited = false; window.title = StudioLanguage.appName
        let project: [String: Any] = ["version": 3, "name": StudioLanguage.text("Untitled episode"), "sources": [[String: Any]](), "clips": [[String: Any]]()]
        resolve(id: id, result: ["project": project])
    }

    private func relinkSources(id: Any, payload: [String: Any]) {
        guard let sources = payload["sources"] as? [[String: Any]], !sources.isEmpty else {
            resolve(id: id, result: ["cancelled": true])
            return
        }
        let dir = projectDirectoryURL ?? (payload["directory"] as? String).map { URL(fileURLWithPath: $0, isDirectory: true) }
        pendingOperations += 1
        let panel = NSOpenPanel()
        panel.title = StudioLanguage.text("Locate missing audio")
        panel.prompt = StudioLanguage.text("Locate")
        panel.canChooseDirectories = true
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = true
        panel.allowedContentTypes = [.folder, .audio, .movie]
        if let startDir = dir?.deletingLastPathComponent() ?? dir,
           FileManager.default.fileExists(atPath: startDir.path) {
            panel.directoryURL = startDir
        }
        panel.beginSheetModal(for: window) { [weak self] response in
            guard let self = self else { return }
            guard response == .OK, !panel.urls.isEmpty else {
                self.pendingOperations -= 1
                self.resolve(id: id, result: ["cancelled": true])
                return
            }
            let urls = panel.urls
            DispatchQueue.global(qos: .userInitiated).async {
                defer { DispatchQueue.main.async { self.pendingOperations -= 1 } }
                let result = ProjectStore.relinkSources(sources: sources, in: dir, selectedURLs: urls)
                self.resolve(id: id, result: result)
            }
        }
    }

    private func loadProject(url: URL, id: Any?) {
        audio.pause()
        pendingOperations += 1
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            do {
                let loaded = try ProjectStore.load(url: url)
                guard let project = loaded["project"] as? [String: Any] else {
                    throw StudioError.message("This file is not a valid Two Of Coins Studio project.")
                }
                try self.validateProject(project)
                let bridgeLoaded = Self.packLoadedProjectForBridge(loaded)
                DispatchQueue.main.async {
                    self.pendingOperations -= 1
                    self.audio.pause()
                    let pathStr = (loaded["path"] as? String) ?? url.path
                    self.projectURL = URL(fileURLWithPath: pathStr)
                    if let dirStr = loaded["directory"] as? String {
                        self.projectDirectoryURL = URL(fileURLWithPath: dirStr, isDirectory: true)
                        self.window.representedURL = self.projectDirectoryURL
                    } else {
                        self.projectDirectoryURL = nil
                        self.window.representedURL = self.projectURL
                    }
                    self.dirty = false; self.window.isDocumentEdited = false
                    if let id = id { self.resolve(id: id, result: bridgeLoaded) } else { self.emit("projectOpened", bridgeLoaded) }
                }
            } catch {
                DispatchQueue.main.async {
                    self.pendingOperations -= 1
                    if let id = id { self.resolve(id: id, error: error) } else { self.emit("error", ["message": error.localizedDescription]) }
                }
            }
        }
    }

    private func validateProject(_ project: [String: Any]) throws {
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

    private func resolve(id: Any, result: [String: Any]? = nil, error: Error? = nil) {
        let values: [Any] = [id, result ?? [:], error.map { StudioLanguage.text($0.localizedDescription) as Any } ?? NSNull()]
        evaluate(function: "nativeResult", arguments: values)
    }

    private func emit(_ name: String, _ payload: [String: Any]) {
        evaluate(function: "nativeEvent", arguments: [name, payload])
    }

    private static func encodePeaksU16(_ raw: Any?) -> String? {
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

    private static func packLoadedProjectForBridge(_ loaded: [String: Any]) -> [String: Any] {
        var out = loaded
        out.removeValue(forKey: "history")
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
                sources[i] = src
            }
            project["sources"] = sources
            out["project"] = project
        }
        return out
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
