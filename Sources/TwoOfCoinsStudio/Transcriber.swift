import Foundation
import AVFoundation

/// Podcast audio stays on this Mac. The only network operation is the user's
/// explicit model installation; transcription runs in a bundled whisper.cpp CLI.
final class Transcriber: NSObject, NativeTranscribing, URLSessionDataDelegate {
    var eventHandler: ((String, [String: Any]) -> Void)?
    private let store: TranscriptionModelStore
    private let requestTimeout: TimeInterval
    private let retryDelayBase: TimeInterval
    init(store: TranscriptionModelStore = TranscriptionModelStore(),
         requestTimeout: TimeInterval = 45,
         retryDelayBase: TimeInterval = 2.0) {
        self.store = store
        self.requestTimeout = requestTimeout
        self.retryDelayBase = retryDelayBase
        super.init()
    }
    private let lock = NSLock()
    private let worker = DispatchQueue(label: "studio.transcription", qos: .userInitiated)
    private var operation: Operation?
    private var lastDownloadProgress = Date.distantPast
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = requestTimeout
        config.timeoutIntervalForResource = 60 * 60 * 6
        config.waitsForConnectivity = true
        config.allowsExpensiveNetworkAccess = true
        config.allowsConstrainedNetworkAccess = true
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.urlCache = nil
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    private final class Operation {
        let id = UUID()
        let model: TranscriptionModel
        let isDownload: Bool
        let completion: ([String: Any]?, Error?) -> Void
        var cancelled = false
        var process: Process?
        var task: URLSessionDataTask?
        var retryWork: DispatchWorkItem?
        var stallTimer: DispatchSourceTimer?
        var lastActivityAt = Date()
        var stalled = false
        var activity: NSObjectProtocol?
        var fileHandle: FileHandle?
        var downloadURL: URL?
        var requestedOffset: Int64 = 0
        var receivedBytes: Int64 = 0
        var attemptStartBytes: Int64 = 0
        var retryCount = 0
        var consecutiveStallRetries = 0
        var acceptsRanges = false
        var retryStatus = false
        var terminalError: Error?
        var removePartialOnError = false
        init(model: TranscriptionModel, isDownload: Bool, _ completion: @escaping ([String: Any]?, Error?) -> Void) {
            self.model = model
            self.isDownload = isDownload
            self.completion = completion
        }
    }
    private func error(_ message: String, code: Int = 1) -> NSError {
        NSError(domain: "PodcastStudio.Transcription", code: code, userInfo: [NSLocalizedDescriptionKey: message])
    }
    private func emit(_ name: String, _ data: [String: Any]) {
        DispatchQueue.main.async { [weak self] in self?.eventHandler?(name, data) }
    }
    private func status() -> [String: Any] {
        lock.lock(); let downloadingModel = operation?.isDownload == true ? operation?.model.id : nil; lock.unlock()
        let selected = store.selected
        return ["supported": true, "engine": "whisper", "quality": "full",
                "installed": store.installed(selected), "downloading": downloadingModel != nil,
                "downloadingModel": downloadingModel ?? "", "model": selected.id, "bytes": selected.bytes,
                "models": store.models.map { model in
                    ["id": model.id, "label": model.label, "detail": model.detail, "bytes": model.bytes,
                     "installed": store.installed(model), "partialBytes": store.partialBytes(model),
                     "engine": "whisper", "quality": "full"] as [String: Any]
                }]
    }
    private func requestedModel(_ payload: [String: Any]) throws -> TranscriptionModel {
        if payload["model"] == nil { return store.selected }
        guard let id = payload["model"] as? String, let model = store.model(id) else {
            throw error("Unknown transcription model.")
        }
        return model
    }
    private func begin(model: TranscriptionModel, isDownload: Bool, _ completion: @escaping ([String: Any]?, Error?) -> Void) -> Operation? {
        lock.lock(); defer { lock.unlock() }
        guard operation == nil else {
            DispatchQueue.main.async { completion(nil, self.error("A transcription or model download is already running.")) }
            return nil
        }
        let next = Operation(model: model, isDownload: isDownload, completion)
        next.activity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiated, .idleSystemSleepDisabled],
            reason: isDownload ? "Downloading local transcription model" : "Running local transcription"
        )
        operation = next
        return next
    }
    private func isCancelled(_ op: Operation) -> Bool {
        lock.lock(); defer { lock.unlock() }; return op.cancelled
    }
    private func checkCancellation(_ op: Operation) throws {
        if isCancelled(op) { throw error("Cancelled.", code: NSUserCancelledError) }
    }
    private func finish(_ op: Operation, _ result: [String: Any]? = nil, _ failure: Error? = nil) {
        lock.lock()
        guard operation?.id == op.id else { lock.unlock(); return }
        operation = nil
        let cancelled = op.cancelled
        let activity = op.activity; op.activity = nil
        let retryWork = op.retryWork; op.retryWork = nil
        let stallTimer = op.stallTimer; op.stallTimer = nil
        let handle = op.fileHandle; op.fileHandle = nil
        let downloadURL = op.downloadURL
        lock.unlock()
        retryWork?.cancel()
        stallTimer?.cancel()
        try? handle?.close()
        if let activity { ProcessInfo.processInfo.endActivity(activity) }
        if cancelled, let downloadURL { try? FileManager.default.removeItem(at: downloadURL) }
        let finalError = cancelled ? error("Cancelled.", code: NSUserCancelledError) : failure
        DispatchQueue.main.async { op.completion(finalError == nil ? result : nil, finalError) }
    }

    @discardableResult
    func handle(action: String, payload: [String: Any], completion: @escaping ([String: Any]?, Error?) -> Void) -> Bool {
        switch action {
        case "modelStatus": completion(status(), nil)
        case "selectModel":
            lock.lock(); let running = operation != nil; lock.unlock()
            guard !running else { completion(nil, error("Wait for the current transcription or download to finish before changing models.")); return true }
            do { try store.select(requestedModel(payload)); completion(status(), nil) }
            catch { completion(nil, error) }
        case "installModel":
            do {
                let model = try requestedModel(payload)
                if store.installed(model) { completion(status(), nil); return true }
                guard let op = begin(model: model, isDownload: true, completion) else { return true }
                worker.async { [weak self] in self?.prepareAndStartDownload(op) }
            } catch { completion(nil, error) }
        case "transcribe":
            do {
                let model = try requestedModel(payload)
                guard store.installed(model) else { completion(nil, error("Download \(model.label) first.")); return true }
                guard let source = payload["source"] as? [String: Any],
                      let path = source["path"] as? String,
                      let sourceID = source["id"] as? String,
                      FileManager.default.isReadableFile(atPath: path) else {
                    completion(nil, error("The source audio is missing or unreadable. Import it again.")); return true
                }
                let channelIndex: Int?
                if let rawCh = source["channelIndex"] as? NSNumber, CFGetTypeID(rawCh) != CFBooleanGetTypeID() {
                    let val = rawCh.doubleValue
                    guard val.isFinite, floor(val) == val, val >= 0, val <= 31 else {
                        completion(nil, error("The source channel index is invalid.")); return true
                    }
                    channelIndex = Int(val)
                } else {
                    channelIndex = nil
                }
                let activeRanges: [ActiveSourceRange]?
                if let rawRanges = (payload["activeRanges"] as? [[String: Any]]) ?? (source["activeRanges"] as? [[String: Any]]) {
                    var parsed: [ActiveSourceRange] = []
                    for item in rawRanges {
                        guard let sVal = (item["start"] as? NSNumber)?.doubleValue,
                              let eVal = (item["end"] as? NSNumber)?.doubleValue,
                              sVal.isFinite, eVal.isFinite, sVal >= 0, eVal > sVal else { continue }
                        parsed.append(ActiveSourceRange(start: sVal, end: eVal))
                    }
                    activeRanges = parsed.isEmpty ? nil : parsed
                } else {
                    activeRanges = nil
                }
                guard let op = begin(model: model, isDownload: false, completion) else { return true }
                worker.async { [weak self] in self?.transcribe(path: path, sourceID: sourceID, channelIndex: channelIndex, activeRanges: activeRanges, operation: op) }
            } catch { completion(nil, error) }
        case "cancelTranscription":
            lock.lock()
            let op = operation
            op?.cancelled = true
            let process = op?.process
            let task = op?.task
            let retryWork = op?.retryWork
            let stallTimer = op?.stallTimer
            op?.retryWork = nil
            op?.stallTimer = nil
            let waitingForRetry = op != nil && task == nil && retryWork != nil
            lock.unlock()
            retryWork?.cancel()
            stallTimer?.cancel()
            task?.cancel()
            if let process, process.isRunning { process.terminate() }
            if let op, waitingForRetry { finish(op, nil, error("Cancelled.", code: NSUserCancelledError)) }
            completion(["cancelled": op != nil], nil)
        default: return false
        }
        return true
    }

    private func progressPercent(_ bytes: Int64, total: Int64) -> Int {
        guard total > 0, bytes > 0 else { return 0 }
        return min(99, Int((Double(bytes) / Double(total)) * 100))
    }
    private func downloadMessage(_ model: TranscriptionModel, bytes: Int64) -> String {
        let pct = progressPercent(bytes, total: model.bytes)
        return pct > 0 ? "Downloading \(model.label)… \(pct)%" : "Downloading \(model.label)…"
    }
    private func prepareAndStartDownload(_ op: Operation) {
        let model = op.model
        do {
            try checkCancellation(op)
            if try store.verifyExisting(model, checkCancellation: { try self.checkCancellation(op) }) {
                emit("modelProgress", ["model": model.id, "phase": "ready", "progress": 1,
                                       "bytes": model.bytes, "total": model.bytes, "message": "\(model.label) ready"])
                var s = status(); s["downloading"] = false; s["downloadingModel"] = ""
                finish(op, s)
                return
            }
            try FileManager.default.createDirectory(at: store.directory, withIntermediateDirectories: true)
            let downloadURL = store.downloadPath(model)
            lock.lock(); op.downloadURL = downloadURL; lock.unlock()
            var offset: Int64 = 0
            if let attrs = try? FileManager.default.attributesOfItem(atPath: downloadURL.path),
               let existing = (attrs[.size] as? NSNumber)?.int64Value {
                if existing == model.bytes {
                    emit("modelProgress", ["model": model.id, "phase": "verifying", "progress": 0.99,
                                           "bytes": model.bytes, "total": model.bytes, "message": "Verifying \(model.label)…"])
                    do {
                        try store.verifyAndInstall(downloadURL, model: model, checkCancellation: { try self.checkCancellation(op) })
                        emit("modelProgress", ["model": model.id, "phase": "ready", "progress": 1,
                                               "bytes": model.bytes, "total": model.bytes, "message": "\(model.label) ready"])
                        var s = status(); s["downloading"] = false; s["downloadingModel"] = ""
                        finish(op, s)
                        return
                    } catch {
                        try checkCancellation(op)
                        try? FileManager.default.removeItem(at: downloadURL)
                        offset = 0
                    }
                } else if existing > 0 && existing < model.bytes {
                    offset = existing
                } else {
                    try? FileManager.default.removeItem(at: downloadURL)
                    offset = 0
                }
            }
            startDownloadAttempt(op, offset: offset)
        } catch { finish(op, nil, error) }
    }
    private func startDownloadAttempt(_ op: Operation, offset: Int64) {
        let model = op.model
        var request = URLRequest(url: model.downloadURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: requestTimeout)
        if offset > 0 { request.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range") }
        let task = session.dataTask(with: request)
        let timer = DispatchSource.makeTimerSource(queue: worker)
        let tick = min(5.0, max(0.1, requestTimeout / 4.0))
        timer.schedule(deadline: .now() + tick, repeating: tick)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            self.lock.lock()
            guard self.operation?.id == op.id, op.task === task, !op.cancelled else {
                self.lock.unlock(); timer.cancel(); return
            }
            let elapsed = Date().timeIntervalSince(op.lastActivityAt)
            if elapsed >= self.requestTimeout {
                op.stalled = true
                op.stallTimer = nil
                self.lock.unlock()
                timer.cancel()
                task.cancel()
            } else {
                self.lock.unlock()
            }
        }
        lock.lock()
        guard operation?.id == op.id, !op.cancelled else { lock.unlock(); timer.cancel(); return }
        op.retryWork = nil
        op.stallTimer?.cancel()
        op.stallTimer = timer
        op.lastActivityAt = Date()
        op.stalled = false
        op.task = task
        op.requestedOffset = offset
        op.receivedBytes = offset
        op.attemptStartBytes = offset
        op.acceptsRanges = false
        op.retryStatus = false
        op.terminalError = nil
        op.removePartialOnError = false
        lock.unlock()
        timer.resume()
        emit("modelProgress", ["model": model.id, "phase": "downloading",
                               "progress": min(0.99, Double(offset) / Double(model.bytes)),
                               "bytes": offset, "total": model.bytes, "message": downloadMessage(model, bytes: offset)])
        task.resume()
    }
    private func validContentRange(_ header: String?, expectedOffset: Int64, expectedTotal: Int64) -> Bool {
        guard let header = header?.trimmingCharacters(in: .whitespaces),
              header.lowercased().hasPrefix("bytes ") else { return false }
        let spec = header.dropFirst(6).split(separator: "/")
        guard spec.count == 2 else { return false }
        let bounds = spec[0].split(separator: "-")
        guard bounds.count == 2,
              let start = Int64(bounds[0]),
              let end = Int64(bounds[1]),
              start == expectedOffset, end >= start else { return false }
        if spec[1] != "*" {
            guard let total = Int64(spec[1]), total == expectedTotal else { return false }
        }
        return true
    }
    private func isRetryableError(_ failure: Error) -> Bool {
        guard let urlError = failure as? URLError else { return false }
        switch urlError.code {
        case .timedOut, .networkConnectionLost, .notConnectedToInternet, .cannotConnectToHost,
             .cannotFindHost, .dnsLookupFailed, .internationalRoamingOff, .dataNotAllowed,
             .resourceUnavailable, .cannotLoadFromNetwork:
            return true
        default:
            return false
        }
    }
    private func verifyAndFinalize(_ op: Operation, downloadURL: URL) {
        let model = op.model
        do {
            try checkCancellation(op)
            emit("modelProgress", ["model": model.id, "phase": "verifying", "progress": 0.99,
                                   "bytes": model.bytes, "total": model.bytes, "message": "Verifying \(model.label)…"])
            try store.verifyAndInstall(downloadURL, model: model, checkCancellation: { try self.checkCancellation(op) })
            emit("modelProgress", ["model": model.id, "phase": "ready", "progress": 1,
                                   "bytes": model.bytes, "total": model.bytes, "message": "\(model.label) ready"])
            var s = status(); s["downloading"] = false; s["downloadingModel"] = ""
            finish(op, s)
        } catch {
            try? FileManager.default.removeItem(at: downloadURL)
            finish(op, nil, error)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        lock.lock()
        guard let op = operation, op.task === dataTask, !op.cancelled, let downloadURL = op.downloadURL else {
            lock.unlock(); completionHandler(.cancel); return
        }
        op.lastActivityAt = Date()
        let model = op.model, requestedOffset = op.requestedOffset
        lock.unlock()
        guard let http = response as? HTTPURLResponse else {
            lock.lock(); op.terminalError = error("The model server did not return a complete download. Please try again."); lock.unlock()
            completionHandler(.cancel); return
        }
        let rangeHeader = (http.value(forHTTPHeaderField: "Accept-Ranges") ?? "").lowercased()
        let acceptsRanges = rangeHeader.contains("bytes") || http.statusCode == 206
        do {
            try FileManager.default.createDirectory(at: store.directory, withIntermediateDirectories: true)
            if http.statusCode == 206 && requestedOffset > 0 {
                guard validContentRange(http.value(forHTTPHeaderField: "Content-Range"), expectedOffset: requestedOffset, expectedTotal: model.bytes) else {
                    lock.lock(); op.terminalError = error("The model server did not return a complete download. Please try again."); op.removePartialOnError = true; lock.unlock()
                    completionHandler(.cancel); return
                }
                let handle = try FileHandle(forUpdating: downloadURL)
                try handle.seek(toOffset: UInt64(requestedOffset))
                try handle.truncate(atOffset: UInt64(requestedOffset))
                lock.lock(); op.fileHandle = handle; op.acceptsRanges = true; lock.unlock()
                completionHandler(.allow); return
            }
            if http.statusCode == 200 {
                if http.expectedContentLength > 0 && http.expectedContentLength != model.bytes {
                    lock.lock(); op.terminalError = error("The model download was incomplete. Please try again."); op.removePartialOnError = true; lock.unlock()
                    completionHandler(.cancel); return
                }
                FileManager.default.createFile(atPath: downloadURL.path, contents: nil)
                let handle = try FileHandle(forWritingTo: downloadURL)
                try handle.truncate(atOffset: 0)
                lock.lock()
                op.fileHandle = handle
                op.requestedOffset = 0
                op.receivedBytes = 0
                op.attemptStartBytes = 0
                op.acceptsRanges = acceptsRanges
                lock.unlock()
                completionHandler(.allow); return
            }
            if http.statusCode == 416 && requestedOffset > 0 {
                try? FileManager.default.removeItem(at: downloadURL)
                lock.lock(); op.receivedBytes = 0; op.requestedOffset = 0; op.retryStatus = true; lock.unlock()
                completionHandler(.cancel); return
            }
            if [429, 500, 502, 503, 504].contains(http.statusCode) {
                lock.lock(); op.retryStatus = true; lock.unlock()
                completionHandler(.cancel); return
            }
            lock.lock(); op.terminalError = error("The model server did not return a complete download. Please try again."); lock.unlock()
            completionHandler(.cancel)
        } catch {
            lock.lock(); op.terminalError = error; lock.unlock()
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        guard let op = operation, op.task === dataTask, !op.cancelled, let handle = op.fileHandle else {
            lock.unlock(); dataTask.cancel(); return
        }
        let model = op.model
        if op.receivedBytes + Int64(data.count) > model.bytes {
            op.terminalError = error("The model download was incomplete. Please try again.")
            op.removePartialOnError = true
            lock.unlock()
            dataTask.cancel()
            return
        }
        lock.unlock()
        do {
            try handle.write(contentsOf: data)
        } catch {
            lock.lock(); op.terminalError = error; lock.unlock()
            dataTask.cancel()
            return
        }
        lock.lock()
        op.receivedBytes += Int64(data.count)
        op.lastActivityAt = Date()
        let received = op.receivedBytes
        lock.unlock()
        let now = Date()
        guard now.timeIntervalSince(lastDownloadProgress) >= 0.12 || received == model.bytes else { return }
        lastDownloadProgress = now
        emit("modelProgress", ["model": model.id, "phase": "downloading",
                               "progress": min(0.99, Double(received) / Double(model.bytes)),
                               "bytes": received, "total": model.bytes, "message": downloadMessage(model, bytes: received)])
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError failure: Error?) {
        lock.lock()
        guard let op = operation, op.task === task else { lock.unlock(); return }
        op.task = nil
        let stallTimer = op.stallTimer; op.stallTimer = nil
        let stalled = op.stalled; op.stalled = false
        let handle = op.fileHandle; op.fileHandle = nil
        let cancelled = op.cancelled
        let downloadURL = op.downloadURL
        let model = op.model
        let received = op.receivedBytes
        let started = op.attemptStartBytes
        let acceptsRanges = op.acceptsRanges
        let retryStatus = op.retryStatus
        let terminal = op.terminalError
        let removePartial = op.removePartialOnError
        lock.unlock()

        stallTimer?.cancel()
        if let handle {
            try? handle.synchronize()
            try? handle.close()
        }
        let effectiveFailure: Error? = stalled ? URLError(.timedOut) : failure
        if cancelled {
            finish(op, nil, error("Cancelled.", code: NSUserCancelledError))
            return
        }
        if let terminal {
            if removePartial, let downloadURL { try? FileManager.default.removeItem(at: downloadURL) }
            finish(op, nil, terminal)
            return
        }
        if effectiveFailure == nil && received == model.bytes, let downloadURL {
            worker.async { [weak self] in self?.verifyAndFinalize(op, downloadURL: downloadURL) }
            return
        }

        let madeProgress = received > started
        let prematureEOF = effectiveFailure == nil && received < model.bytes
        let retryable = retryStatus || (prematureEOF && acceptsRanges && madeProgress) || (effectiveFailure.map { isRetryableError($0) } ?? false)
        lock.lock()
        if madeProgress { op.consecutiveStallRetries = 0 } else { op.consecutiveStallRetries += 1 }
        op.retryCount += 1
        let stallRetries = op.consecutiveStallRetries
        let totalRetries = op.retryCount
        lock.unlock()

        let pct = progressPercent(received, total: model.bytes)
        if retryable && stallRetries <= 4 && totalRetries <= 15 {
            let delay = min(10.0, retryDelayBase * Double(max(1, stallRetries)))
            emit("modelProgress", ["model": model.id, "phase": "downloading",
                                   "progress": min(0.99, Double(received) / Double(model.bytes)),
                                   "bytes": received, "total": model.bytes,
                                   "message": "Reconnecting \(model.label)… \(pct)%"])
            let workItem = DispatchWorkItem { [weak self] in self?.startDownloadAttempt(op, offset: received) }
            lock.lock()
            guard operation?.id == op.id, !op.cancelled else { lock.unlock(); return }
            op.retryWork = workItem
            lock.unlock()
            worker.asyncAfter(deadline: .now() + delay, execute: workItem)
            return
        }

        let timedOut = (effectiveFailure as? URLError)?.code == .timedOut
        let keepPartial = received > 0 && received < model.bytes && (effectiveFailure != nil || acceptsRanges)
        if !keepPartial, let downloadURL { try? FileManager.default.removeItem(at: downloadURL) }
        let finalError: Error
        if keepPartial {
            if timedOut {
                finalError = error("The model download timed out at \(pct)%. Your progress was saved; click Resume download to continue.")
            } else {
                finalError = error("The model download was interrupted at \(pct)%. Your progress was saved; click Resume download to continue.")
            }
        } else if timedOut {
            finalError = error("The model download timed out. Check your internet connection and try again.")
        } else if retryStatus {
            finalError = error("The model server did not return a complete download. Please try again.")
        } else if let effectiveFailure {
            finalError = effectiveFailure
        } else {
            finalError = error("The model download was incomplete. Please try again.")
        }
        finish(op, nil, finalError)
    }

    private func transcribe(path: String, sourceID: String, channelIndex: Int? = nil, activeRanges: [ActiveSourceRange]? = nil, operation op: Operation) {
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent("PodcastStudio-\(op.id.uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: temp) }
        do {
            try checkCancellation(op)
            let candidates = [Bundle.main.resourceURL?.appendingPathComponent("bin/whisper-cli"),
                              Bundle.main.executableURL?.deletingLastPathComponent().appendingPathComponent("whisper-cli")].compactMap { $0 }
            guard let binary = candidates.first(where: { FileManager.default.isExecutableFile(atPath: $0.path) }) else {
                throw error("The bundled transcription engine is missing. Reinstall Two Of Coins Studio.")
            }
            try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
            let wav = temp.appendingPathComponent("audio.wav")
            let prepared = try prepareAudio(URL(fileURLWithPath: path), to: wav, channelIndex: channelIndex, activeRanges: activeRanges, operation: op, sourceID: sourceID)
            let duration = prepared.packedDuration
            try checkCancellation(op)
            let output = temp.appendingPathComponent("transcript")
            let process = Process()
            process.executableURL = binary
            // Keep a short rolling context and repeat the bilingual examples
            // across decoder windows to retain code switches and hesitations.
            process.arguments = ["-m", store.path(op.model).path, "-f", wav.path, "-l", "auto", "-ojf", "-of", output.path,
                                 "-pp", "-t", String(min(8, max(2, ProcessInfo.processInfo.activeProcessorCount - 2))),
                                 "-p", "1", "-dtw", op.model.id.replacingOccurrences(of: "-", with: "."), "-nfa",
                                 "-mc", "32", "--carry-initial-prompt",
                                 "--prompt", "这是一段中英混合播客。嗯, 那个, 就是, 然后, 呃, um, you know, uh, like, I mean, um, you know."]
            let pipe = Pipe(); process.standardError = pipe; process.standardOutput = FileHandle.nullDevice
            // A lock protects the bounded diagnostic tail consumed by the pipe queue.
            let diagnostic = DiagnosticBuffer()
            pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let data = handle.availableData
                guard !data.isEmpty, let text = String(data: data, encoding: .utf8) else { return }
                diagnostic.append(text)
                if let regex = try? NSRegularExpression(pattern: "progress =\\s*(\\d+)%"),
                   let match = regex.matches(in: text, range: NSRange(text.startIndex..., in: text)).last,
                   let range = Range(match.range(at: 1), in: text), let pct = Double(text[range]) {
                    self?.emit("transcriptionProgress", ["sourceId": sourceID, "phase": "transcribing", "progress": pct / 100,
                                                         "message": "Transcribing locally… \(Int(pct))%"])
                }
            }
            emit("transcriptionProgress", ["sourceId": sourceID, "phase": "transcribing", "progress": 0,
                                           "message": "Loading model and transcribing locally…"])
            // Run and register under the same lock as cancellation, so a cancel
            // between preparation and launch cannot leave a process running.
            lock.lock()
            if op.cancelled { lock.unlock(); throw error("Cancelled.", code: NSUserCancelledError) }
            do { try process.run(); op.process = process; lock.unlock() }
            catch { lock.unlock(); throw error }
            process.waitUntilExit()
            pipe.fileHandleForReading.readabilityHandler = nil
            try checkCancellation(op)
            guard process.terminationStatus == 0 else {
                throw error("Local transcription failed (\(process.terminationStatus)). \(diagnostic.value().suffix(1000))")
            }
            let data = try Data(contentsOf: output.appendingPathExtension("json"))
            let aligner = try WordAligner(wav: wav) { try self.checkCancellation(op) }
            var result = try WhisperTranscript.parse(data: data, duration: duration, sourceID: sourceID,
                                                     aligner: aligner, checkCancellation: { try self.checkCancellation(op) })
            if !prepared.segments.isEmpty {
                result = WhisperTranscript.remapPackedResult(result, segments: prepared.segments, sourceID: sourceID)
            }
            result["model"] = op.model.id
            result["engine"] = "whisper"
            result["quality"] = "full"
            emit("transcriptionProgress", ["sourceId": sourceID, "phase": "complete", "progress": 1, "message": "Transcript ready"])
            finish(op, result)
        } catch { finish(op, nil, error) }
    }

    /// Streamed conversion avoids loading hour-long podcast PCM into memory.
    private func prepareAudio(_ source: URL, to destination: URL, channelIndex: Int? = nil, activeRanges: [ActiveSourceRange]? = nil, operation op: Operation, sourceID: String) throws -> PreparedTranscriptionAudio {
        try TranscriptionAudio.preparePacked(source, to: destination, channelIndex: channelIndex, activeRanges: activeRanges, checkCancellation: { try self.checkCancellation(op) }) { percent in
            self.emit("transcriptionProgress", ["sourceId": sourceID, "phase": "preparing", "progress": Double(percent) / 100,
                                               "message": "Preparing audio… \(percent)%"])
        }
    }
}

struct ActiveSourceRange: Equatable {
    let start: Double
    let end: Double
}

struct PackedTranscriptionSegment: Equatable {
    let sourceStart: Double
    let sourceEnd: Double
    let packedStart: Double
    let packedEnd: Double
}

struct PreparedTranscriptionAudio {
    let packedDuration: Double
    let sourceDuration: Double
    let segments: [PackedTranscriptionSegment]
}

enum TranscriptionAudio {
    private static func error(_ message: String) -> NSError {
        NSError(domain: "PodcastStudio.Transcription", code: 4, userInfo: [NSLocalizedDescriptionKey: message])
    }
    static func prepare(_ source: URL, to destination: URL, channelIndex: Int? = nil, checkCancellation: () throws -> Void,
                        progress: (Int) -> Void) throws -> Double {
        try preparePacked(source, to: destination, channelIndex: channelIndex, activeRanges: nil, checkCancellation: checkCancellation, progress: progress).packedDuration
    }
    private static func normalizeRanges(_ ranges: [ActiveSourceRange]?, duration: Double) -> [ActiveSourceRange] {
        guard let ranges, !ranges.isEmpty else { return [] }
        let clamped = ranges.compactMap { r -> ActiveSourceRange? in
            guard r.start.isFinite, r.end.isFinite else { return nil }
            let a = max(0.0, min(duration, r.start))
            let b = max(a, min(duration, r.end))
            return b - a >= 0.02 ? ActiveSourceRange(start: a, end: b) : nil
        }.sorted { $0.start < $1.start || ($0.start == $1.start && $0.end < $1.end) }
        guard !clamped.isEmpty else { return [] }
        var merged: [ActiveSourceRange] = []
        for r in clamped {
            if let last = merged.last, r.start <= last.end + 0.02 {
                merged[merged.count - 1] = ActiveSourceRange(start: last.start, end: max(last.end, r.end))
            } else {
                merged.append(r)
            }
        }
        let covered = merged.reduce(0.0) { $0 + ($1.end - $1.start) }
        return covered >= duration * 0.95 ? [] : merged
    }
    static func preparePacked(_ source: URL, to destination: URL, channelIndex: Int? = nil, activeRanges: [ActiveSourceRange]? = nil,
                              checkCancellation: () throws -> Void, progress: (Int) -> Void) throws -> PreparedTranscriptionAudio {
        let input = try AVAudioFile(forReading: source)
        let inputSampleRate = input.processingFormat.sampleRate
        let duration = Double(input.length) / inputSampleRate
        guard duration.isFinite, duration > 0 else { throw error("The audio file has no playable samples.") }
        let inChannels = Int(input.processingFormat.channelCount)
        if let chIdx = channelIndex {
            guard chIdx >= 0 && chIdx < inChannels else {
                throw error("This audio file does not contain channel \(chIdx + 1).")
            }
        }
        let converterInputFormat: AVAudioFormat
        if channelIndex != nil && inChannels > 1 {
            guard let monoFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: inputSampleRate, channels: 1, interleaved: false) else {
                throw error("This audio format cannot be converted for transcription.")
            }
            converterInputFormat = monoFmt
        } else {
            converterInputFormat = input.processingFormat
        }
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: converterInputFormat, to: format),
              let outBuffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 32768) else {
            throw error("This audio format cannot be converted for transcription.")
        }
        let output = try AVAudioFile(forWriting: destination, settings: [AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false], commonFormat: .pcmFormatFloat32, interleaved: false)
        let normalized = normalizeRanges(activeRanges, duration: duration)
        if normalized.isEmpty {
            var sourceError: Error?
            var lastPercent = -1
            while true {
                try checkCancellation()
                var conversionError: NSError?
                let state = converter.convert(to: outBuffer, error: &conversionError) { count, status in
                    if input.framePosition >= input.length { status.pointee = .endOfStream; return nil }
                    let frames = AVAudioFrameCount(min(Int64(count), input.length - input.framePosition))
                    guard let buffer = AVAudioPCMBuffer(pcmFormat: input.processingFormat, frameCapacity: frames) else {
                        sourceError = error("Could not allocate an audio conversion buffer.")
                        status.pointee = .endOfStream; return nil
                    }
                    do { try input.read(into: buffer, frameCount: frames) }
                    catch { sourceError = error; status.pointee = .endOfStream; return nil }
                    if let chIdx = channelIndex, inChannels > 1 {
                        guard let mono = AVAudioPCMBuffer(pcmFormat: converterInputFormat, frameCapacity: buffer.frameLength),
                              let srcChannels = buffer.floatChannelData,
                              let dstChannels = mono.floatChannelData else {
                            sourceError = error("Could not extract the selected speaker channel.")
                            status.pointee = .endOfStream; return nil
                        }
                        mono.frameLength = buffer.frameLength
                        let copyCount = Int(buffer.frameLength)
                        if copyCount > 0 {
                            memcpy(dstChannels[0], srcChannels[chIdx], copyCount * MemoryLayout<Float>.size)
                        }
                        status.pointee = .haveData; return mono
                    }
                    status.pointee = .haveData; return buffer
                }
                if let sourceError { throw sourceError }
                if let conversionError { throw conversionError }
                if outBuffer.frameLength > 0 { try output.write(from: outBuffer) }
                let percent = Int(Double(input.framePosition) / Double(input.length) * 100)
                if percent != lastPercent {
                    lastPercent = percent
                    progress(percent)
                }
                if state == .endOfStream { break }
                if state == .error { throw error("Audio conversion failed.") }
            }
            return PreparedTranscriptionAudio(packedDuration: duration, sourceDuration: duration, segments: [])
        }

        // Packed mode: stream sequentially through the input file (avoiding MP3/M4A seek drift),
        // converting and emitting only active source intervals separated by clean 0.5 s silence pads
        // with 5 ms edge fades.
        let outRate = 16000.0
        let leadPadFrames = 3200   // 0.2 s leading silence
        let sepFrames = 8000       // 0.5 s silence between disjoint active segments
        let trailPadFrames = 3200  // 0.2 s trailing silence
        let fadeFrames = 80        // 5 ms fade-in / fade-out at packed edges
        var writtenOutFrames: Int64 = 0

        func writeSilence(_ totalFrames: Int) throws {
            var remaining = totalFrames
            while remaining > 0 {
                let n = min(remaining, Int(outBuffer.frameCapacity))
                outBuffer.frameLength = AVAudioFrameCount(n)
                if let ch = outBuffer.floatChannelData?[0] {
                    memset(ch, 0, n * MemoryLayout<Float>.size)
                }
                try output.write(from: outBuffer)
                writtenOutFrames += Int64(n)
                remaining -= n
            }
        }

        let frameRanges: [(startFrame: Int64, endFrame: Int64, srcStart: Double, srcEnd: Double)] = normalized.compactMap { r in
            let s = max(0, min(input.length, Int64(llround(r.start * inputSampleRate))))
            let e = max(s, min(input.length, Int64(llround(r.end * inputSampleRate))))
            guard e > s else { return nil }
            return (s, e, Double(s) / inputSampleRate, Double(e) / inputSampleRate)
        }
        guard !frameRanges.isEmpty else {
            return PreparedTranscriptionAudio(packedDuration: duration, sourceDuration: duration, segments: [])
        }
        let maxTargetFrame = max(1, frameRanges.last!.endFrame)

        guard let readBuffer = AVAudioPCMBuffer(pcmFormat: input.processingFormat, frameCapacity: 32768) else {
            throw error("Could not allocate an audio conversion buffer.")
        }
        var packedSegments: [PackedTranscriptionSegment] = []
        var segIdx = 0
        var segStarted = false
        var segPackedStart: Double = 0
        var segOutFrames = 0
        var tailSamples: [Float] = []
        tailSamples.reserveCapacity(fadeFrames)

        func writeFadedSamples(_ ptr: UnsafePointer<Float>, count: Int) throws {
            guard count > 0 else { return }
            var combined: [Float] = []
            combined.reserveCapacity(tailSamples.count + count)
            combined.append(contentsOf: tailSamples)
            combined.append(contentsOf: UnsafeBufferPointer(start: ptr, count: count))
            // Apply linear fade-in across the first fadeFrames samples of the segment
            if segOutFrames < fadeFrames {
                let alreadyEmitted = segOutFrames
                let fadeStartOffset = alreadyEmitted
                for k in 0..<combined.count {
                    let globalIdx = fadeStartOffset + k - tailSamples.count
                    if globalIdx >= 0 && globalIdx < fadeFrames {
                        combined[k] *= Float(globalIdx) / Float(fadeFrames)
                    }
                }
            }
            segOutFrames += count
            let emitCount = max(0, combined.count - fadeFrames)
            if emitCount > 0 {
                var offset = 0
                while offset < emitCount {
                    let n = min(emitCount - offset, Int(outBuffer.frameCapacity))
                    outBuffer.frameLength = AVAudioFrameCount(n)
                    if let dst = outBuffer.floatChannelData?[0] {
                        combined.withUnsafeBufferPointer { buf in
                            _ = memcpy(dst, buf.baseAddress! + offset, n * MemoryLayout<Float>.size)
                        }
                    }
                    try output.write(from: outBuffer)
                    writtenOutFrames += Int64(n)
                    offset += n
                }
            }
            tailSamples = Array(combined.suffix(min(fadeFrames, combined.count)))
        }

        func convertSlice(_ srcBuf: AVAudioPCMBuffer, startOffset: Int, frameCount: Int) throws {
            guard frameCount > 0 else { return }
            guard let sliceBuf = AVAudioPCMBuffer(pcmFormat: converterInputFormat, frameCapacity: AVAudioFrameCount(frameCount)) else {
                throw error("Could not allocate an audio conversion buffer.")
            }
            sliceBuf.frameLength = AVAudioFrameCount(frameCount)
            if let chIdx = channelIndex, inChannels > 1 {
                guard let srcCh = srcBuf.floatChannelData, let dstCh = sliceBuf.floatChannelData else {
                    throw error("Could not extract the selected speaker channel.")
                }
                memcpy(dstCh[0], srcCh[chIdx] + startOffset, frameCount * MemoryLayout<Float>.size)
            } else if let srcCh = srcBuf.floatChannelData, let dstCh = sliceBuf.floatChannelData {
                let chCount = Int(converterInputFormat.channelCount)
                for ch in 0..<chCount {
                    memcpy(dstCh[ch], srcCh[ch] + startOffset, frameCount * MemoryLayout<Float>.size)
                }
            }
            var fed = false
            while true {
                var conversionError: NSError?
                let state = converter.convert(to: outBuffer, error: &conversionError) { _, status in
                    if fed {
                        status.pointee = .noDataNow
                        return nil
                    }
                    fed = true
                    status.pointee = .haveData
                    return sliceBuf
                }
                if let conversionError { throw conversionError }
                if outBuffer.frameLength > 0, let ch = outBuffer.floatChannelData?[0] {
                    try writeFadedSamples(ch, count: Int(outBuffer.frameLength))
                }
                if state == .inputRanDry || state == .endOfStream { break }
                if state == .error { throw error("Audio conversion failed.") }
            }
        }

        func finishSegment() throws {
            // Drain remaining resampler frames for this segment
            while true {
                var conversionError: NSError?
                let state = converter.convert(to: outBuffer, error: &conversionError) { _, status in
                    status.pointee = .endOfStream
                    return nil
                }
                if let conversionError { throw conversionError }
                if outBuffer.frameLength > 0, let ch = outBuffer.floatChannelData?[0] {
                    try writeFadedSamples(ch, count: Int(outBuffer.frameLength))
                }
                if state == .endOfStream || outBuffer.frameLength == 0 { break }
                if state == .error { throw error("Audio conversion failed.") }
            }
            // Apply linear fade-out to tail buffer and flush
            if !tailSamples.isEmpty {
                let n = tailSamples.count
                for k in 0..<n {
                    let remain = n - 1 - k
                    tailSamples[k] *= Float(remain) / Float(max(1, n))
                }
                outBuffer.frameLength = AVAudioFrameCount(n)
                if let dst = outBuffer.floatChannelData?[0] {
                    tailSamples.withUnsafeBufferPointer { buf in
                        _ = memcpy(dst, buf.baseAddress!, n * MemoryLayout<Float>.size)
                    }
                }
                try output.write(from: outBuffer)
                writtenOutFrames += Int64(n)
                tailSamples.removeAll(keepingCapacity: true)
            }
            let seg = frameRanges[segIdx]
            let packedEnd = Double(writtenOutFrames) / outRate
            if packedEnd > segPackedStart {
                packedSegments.append(PackedTranscriptionSegment(sourceStart: seg.srcStart, sourceEnd: seg.srcEnd, packedStart: segPackedStart, packedEnd: packedEnd))
            }
            converter.reset()
            segStarted = false
            segOutFrames = 0
            segIdx += 1
            if segIdx < frameRanges.count {
                try writeSilence(sepFrames)
            }
        }

        try writeSilence(leadPadFrames)
        var cursor: Int64 = 0
        var lastPercent = -1
        while segIdx < frameRanges.count && cursor < input.length {
            try checkCancellation()
            let toRead = AVAudioFrameCount(min(Int64(readBuffer.frameCapacity), input.length - cursor))
            readBuffer.frameLength = 0
            try input.read(into: readBuffer, frameCount: toRead)
            let chunkLen = Int64(readBuffer.frameLength)
            if chunkLen == 0 { break }
            let chunkStart = cursor
            let chunkEnd = cursor + chunkLen

            while segIdx < frameRanges.count {
                let seg = frameRanges[segIdx]
                if seg.endFrame <= chunkStart {
                    if segStarted { try finishSegment() } else { segIdx += 1 }
                    continue
                }
                if seg.startFrame >= chunkEnd {
                    break
                }
                if !segStarted {
                    segStarted = true
                    segPackedStart = Double(writtenOutFrames) / outRate
                    segOutFrames = 0
                    tailSamples.removeAll(keepingCapacity: true)
                }
                let ovStart = max(chunkStart, seg.startFrame)
                let ovEnd = min(chunkEnd, seg.endFrame)
                try convertSlice(readBuffer, startOffset: Int(ovStart - chunkStart), frameCount: Int(ovEnd - ovStart))
                if ovEnd >= seg.endFrame {
                    try finishSegment()
                } else {
                    break
                }
            }

            cursor = chunkEnd
            let percent = min(100, Int(Double(min(cursor, maxTargetFrame)) / Double(maxTargetFrame) * 100))
            if percent != lastPercent {
                lastPercent = percent
                progress(percent)
            }
        }
        if segStarted && segIdx < frameRanges.count {
            try finishSegment()
        }
        try writeSilence(trailPadFrames)
        if lastPercent < 100 { progress(100) }
        return PreparedTranscriptionAudio(packedDuration: Double(writtenOutFrames) / outRate, sourceDuration: duration, segments: packedSegments)
    }
}

private final class DiagnosticBuffer {
    private let lock = NSLock()
    private var contents = ""
    func append(_ text: String) { lock.lock(); contents = String((contents + text).suffix(6000)); lock.unlock() }
    func value() -> String { lock.lock(); defer { lock.unlock() }; return contents }
}

/// Parses real whisper token intervals. Never distributes a sentence duration
/// evenly across words: missing lexical timestamps fail instead of inventing cuts.
enum WhisperTranscript {
    struct Word {
        var text: String
        var start: Double
        var end: Double
        var firstAnchor: Double?
        var lastAnchor: Double?
    }

    // The CLI can write a multibyte scalar across two JSON strings. In that
    // case preserve each raw byte through JSON parsing, then reassemble BPE
    // fragments before interpreting whitespace or punctuation.
    private static func decode(_ data: Data) throws -> [String: Any]? {
        if String(data: data, encoding: .utf8) != nil {
            return try JSONSerialization.jsonObject(with: data) as? [String: Any]
        }
        var escaped = String()
        for byte in data {
            escaped.unicodeScalars.append(UnicodeScalar(byte < 128 ? Int(byte) : 0xe000 + Int(byte))!)
        }
        var document = try JSONSerialization.jsonObject(with: Data(escaped.utf8)) as? [String: Any]
        guard var segments = document?["transcription"] as? [[String: Any]] else { return nil }
        for i in segments.indices {
            guard let tokens = segments[i]["tokens"] as? [[String: Any]] else { continue }
            var repaired = [[String: Any]](), bytes = [UInt8]()
            var firstFragment: [String: Any]?
            for var token in tokens {
                guard let raw = token["text"] as? String else { continue }
                for scalar in raw.unicodeScalars {
                    if (0xe080...0xe0ff).contains(scalar.value) { bytes.append(UInt8(scalar.value - 0xe000)) }
                    else { bytes.append(contentsOf: scalar.utf8) }
                }
                guard let text = String(bytes: bytes, encoding: .utf8) else {
                    if firstFragment == nil { firstFragment = token }
                    continue
                }
                if let first = firstFragment {
                    if var offsets = token["offsets"] as? [String: NSNumber],
                       let start = (first["offsets"] as? [String: NSNumber])?["from"] {
                        offsets["from"] = start
                        token["offsets"] = offsets
                    }
                    if (token["t_dtw"] as? Int ?? -1) < 0 { token["t_dtw"] = first["t_dtw"] }
                    firstFragment = nil
                }
                token["text"] = text
                repaired.append(token)
                bytes.removeAll(keepingCapacity: true)
            }
            if !bytes.isEmpty { throw CocoaError(.fileReadInapplicableStringEncoding) }
            segments[i]["tokens"] = repaired
        }
        document?["transcription"] = segments
        return document
    }

    static func parse(data: Data, duration: Double, sourceID: String, aligner: WordAligner? = nil,
                      checkCancellation: () throws -> Void = {}) throws -> [String: Any] {
        let document = try decode(data)
        guard let segments = document?["transcription"] as? [[String: Any]], duration.isFinite, duration > 0 else {
            throw NSError(domain: "PodcastStudio.Transcription", code: 2, userInfo: [NSLocalizedDescriptionKey: "The transcription engine returned invalid timing data."])
        }
        var words: [Word] = []
        var missing = false
        let punctuation = CharacterSet.punctuationCharacters.union(.symbols)
        for segment in segments {
            guard let tokens = segment["tokens"] as? [[String: Any]] else { missing = true; continue }
            for token in tokens {
                guard let raw = token["text"] as? String else { continue }
                let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty, !text.hasPrefix("[_"), !text.hasPrefix("<|") else { continue }
                let onlyPunctuation = text.unicodeScalars.allSatisfy { punctuation.contains($0) }
                // t_dtw uses 10 ms ticks. Decoder offsets use milliseconds
                // and can be reversed at the first token of a segment.
                let ticks = (token["t_dtw"] as? NSNumber)?.doubleValue
                let anchor = ticks.flatMap { $0 >= 0 && $0.isFinite ? min(duration, $0 * 0.01) : nil }
                let offsets = token["offsets"] as? [String: NSNumber]
                let from = offsets?["from"]?.doubleValue ?? .nan
                let to = offsets?["to"]?.doubleValue ?? .nan
                let valid = from.isFinite && to.isFinite && from >= 0 && to >= 0
                guard valid || (anchor != nil && aligner != nil) else {
                    if onlyPunctuation, !words.isEmpty { words[words.count - 1].text += text }
                    else if !onlyPunctuation { missing = true }
                    continue
                }
                let lower = valid ? min(duration, min(from, to) / 1000) : (anchor ?? 0)
                let upper = valid ? min(duration, max(from, to) / 1000) : lower
                let startsSpace = raw.first?.isWhitespace == true
                let cjk = containsCJK(text)
                let previousCJK = words.last.map { containsCJK($0.text) } ?? false
                let lastEndsPunctuation = words.last?.text.last.map { ".!?。！？".contains($0) } ?? false
                if !words.isEmpty && (onlyPunctuation || (!startsSpace && !cjk && !previousCJK && !lastEndsPunctuation)) {
                    words[words.count - 1].text += text
                    if !onlyPunctuation {
                        words[words.count - 1].end = max(words[words.count - 1].end, upper)
                        if let anchor { words[words.count - 1].lastAnchor = anchor }
                    }
                } else {
                    let start = max(words.last?.end ?? 0, lower)
                    words.append(Word(text: text, start: start, end: max(start, upper), firstAnchor: anchor, lastAnchor: anchor))
                }
            }
        }
        if missing {
            throw NSError(domain: "PodcastStudio.Transcription", code: 3, userInfo: [NSLocalizedDescriptionKey: "The engine did not return usable word timing. No approximate edit points were created."])
        }
        var timing = "whisper-token"
        if let aligner, words.contains(where: { $0.lastAnchor != nil }) {
            words = try aligner.align(words, duration: duration, checkCancellation: checkCancellation)
            timing = "whisper-dtw-acoustic"
        }
        // Zero-duration lexical tokens are grouped with a timed neighbor. This
        // preserves their text without fabricating a duration for that token.
        var normalized: [Word] = []
        var pending = ""
        for word in words {
            if word.end - word.start < 0.0001 {
                if !normalized.isEmpty { normalized[normalized.count - 1].text = join(normalized.last!.text, word.text) }
                else { pending = join(pending, word.text) }
            } else {
                var next = word
                if !pending.isEmpty { next.text = join(pending, next.text); pending = "" }
                normalized.append(next)
            }
        }
        if !pending.isEmpty && normalized.isEmpty {
            throw NSError(domain: "PodcastStudio.Transcription", code: 3, userInfo: [NSLocalizedDescriptionKey: "Speech was detected without usable word timing."])
        }
        let resultWords: [[String: Any]] = normalized.enumerated().map { index, word in
            ["id": "\(sourceID)-w\(index)", "text": word.text, "start": word.start, "end": word.end]
        }
        var sentences: [[String: Any]] = []
        var group: [Int] = []
        func flush() {
            guard let first = group.first, let last = group.last else { return }
            sentences.append(["id": "\(sourceID)-s\(sentences.count)",
                              "text": group.reduce("") { join($0, normalized[$1].text) },
                              "start": normalized[first].start, "end": normalized[last].end,
                              "wordIds": group.map { "\(sourceID)-w\($0)" }])
            group.removeAll()
        }
        for i in normalized.indices {
            if let previous = group.last, normalized[i].start - normalized[previous].end > 1.2 { flush() }
            group.append(i)
            if normalized[i].text.contains(where: { ".!?。！？".contains($0) }) || normalized[i].end - normalized[group[0]].start > 18 { flush() }
        }
        flush()
        return ["words": resultWords, "sentences": sentences,
                "language": (document?["result"] as? [String: Any])?["language"] as? String ?? "auto",
                "timing": timing]
    }
    static func remapPackedResult(_ result: [String: Any], segments: [PackedTranscriptionSegment], sourceID: String) -> [String: Any] {
        guard !segments.isEmpty, let rawWords = result["words"] as? [[String: Any]] else { return result }
        var remapped: [(text: String, start: Double, end: Double)] = []
        remapped.reserveCapacity(rawWords.count)
        for item in rawWords {
            guard let text = item["text"] as? String,
                  let pStart = (item["start"] as? NSNumber)?.doubleValue,
                  let pEnd = (item["end"] as? NSNumber)?.doubleValue,
                  pStart.isFinite, pEnd.isFinite else { continue }
            let lo = min(pStart, pEnd)
            let hi = max(pStart, pEnd)
            let mid = 0.5 * (lo + hi)
            var bestSeg: PackedTranscriptionSegment?
            var bestOverlap = 0.0
            for seg in segments {
                let ov = min(hi, seg.packedEnd) - max(lo, seg.packedStart)
                if ov > bestOverlap {
                    bestOverlap = ov
                    bestSeg = seg
                }
            }
            if bestSeg == nil {
                var nearest: PackedTranscriptionSegment?
                var nearestDist = Double.infinity
                for seg in segments {
                    let dist = mid < seg.packedStart ? (seg.packedStart - mid) : (mid > seg.packedEnd ? (mid - seg.packedEnd) : 0)
                    if dist < nearestDist {
                        nearestDist = dist
                        nearest = seg
                    }
                }
                if nearestDist <= 0.15 { bestSeg = nearest }
            }
            guard let seg = bestSeg else { continue }
            let packedLen = max(1e-6, seg.packedEnd - seg.packedStart)
            let sourceLen = seg.sourceEnd - seg.sourceStart
            let scale = sourceLen / packedLen
            let cStart = max(seg.packedStart, min(seg.packedEnd, lo))
            let cEnd = max(cStart, min(seg.packedEnd, hi))
            var sStart = seg.sourceStart + (cStart - seg.packedStart) * scale
            var sEnd = seg.sourceStart + (cEnd - seg.packedStart) * scale
            if sEnd - sStart < 0.005 {
                let minDur = min(0.02, sourceLen)
                sStart = min(sStart, seg.sourceEnd - minDur)
                sEnd = min(seg.sourceEnd, sStart + minDur)
            }
            remapped.append((text: text, start: sStart, end: sEnd))
        }
        remapped.sort { $0.start < $1.start || ($0.start == $1.start && $0.end < $1.end) }
        var normalized: [(text: String, start: Double, end: Double)] = []
        normalized.reserveCapacity(remapped.count)
        for w in remapped {
            let s = max(normalized.last?.end ?? 0, w.start)
            let e = max(s + 0.001, w.end)
            normalized.append((text: w.text, start: s, end: e))
        }
        let resultWords: [[String: Any]] = normalized.enumerated().map { index, w in
            ["id": "\(sourceID)-w\(index)", "text": w.text, "start": w.start, "end": w.end]
        }
        var sentences: [[String: Any]] = []
        var group: [Int] = []
        func flush() {
            guard let first = group.first, let last = group.last else { return }
            sentences.append(["id": "\(sourceID)-s\(sentences.count)",
                              "text": group.reduce("") { join($0, normalized[$1].text) },
                              "start": normalized[first].start, "end": normalized[last].end,
                              "wordIds": group.map { "\(sourceID)-w\($0)" }])
            group.removeAll()
        }
        for i in normalized.indices {
            if let previous = group.last, normalized[i].start - normalized[previous].end > 1.2 { flush() }
            group.append(i)
            if normalized[i].text.contains(where: { ".!?。！？".contains($0) }) || normalized[i].end - normalized[group[0]].start > 18 { flush() }
        }
        flush()
        var out = result
        out["words"] = resultWords
        out["sentences"] = sentences
        return out
    }
    private static func containsCJK(_ text: String) -> Bool {
        text.unicodeScalars.contains { (0x3400...0x9FFF).contains($0.value) || (0xF900...0xFAFF).contains($0.value) }
    }
    private static func join(_ lhs: String, _ rhs: String) -> String {
        if lhs.isEmpty { return rhs }
        if rhs.isEmpty { return lhs }
        return lhs + ((containsCJK(String(lhs.suffix(1))) || containsCJK(String(rhs.prefix(1)))) ? "" : " ") + rhs
    }
}
