import Foundation
import AVFoundation
import Darwin

private func tinyasrGCDParallelFor(
    _ user: UnsafeMutableRawPointer?,
    _ count: Int,
    _ task: tinyasr_bridge_task?,
    _ ctx: UnsafeMutableRawPointer?
) {
    guard let task, count > 0 else { return }
    DispatchQueue.concurrentPerform(iterations: count) { i in
        task(ctx, i)
    }
}

/// On-device draft transcription engine powered by tinyasr (INT4 Zipformer + Silero VAD + TinyLID).
/// Designed for iPadOS offline editing: ~35–75 MB download, ~100–120 MB peak RAM, GCD-parallelized
/// on Apple Silicon performance cores, and bounded VAD-valley chunking (<= 12 s) to prevent long
/// continuous-speech dropouts. Draft transcripts carry explicit metadata (`engine: "tinyasr"`,
/// `quality: "draft"`) so Mac can replace them seamlessly with full Whisper accuracy after sync.
final class TinyASRTranscriber: NSObject, URLSessionDataDelegate {
    var eventHandler: ((String, [String: Any]) -> Void)?

    private let store: TinyASRModelStore
    private let requestTimeout: TimeInterval
    private let retryDelayBase: TimeInterval

    init(
        store: TinyASRModelStore = TinyASRModelStore(),
        requestTimeout: TimeInterval = 45,
        retryDelayBase: TimeInterval = 2.0
    ) {
        self.store = store
        self.requestTimeout = requestTimeout
        self.retryDelayBase = retryDelayBase
        super.init()
    }

    private let lock = NSLock()
    private let worker = DispatchQueue(label: "studio.tinyasr.transcription", qos: .userInitiated)
    private var operation: Operation?
    private var lastDownloadProgress = Date.distantPast

    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = requestTimeout
        config.timeoutIntervalForResource = 60 * 60 * 2
        config.waitsForConnectivity = true
        config.allowsExpensiveNetworkAccess = true
        config.allowsConstrainedNetworkAccess = true
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.urlCache = nil
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    private final class Operation {
        let id = UUID()
        let model: TinyASRModel
        let isDownload: Bool
        let completion: ([String: Any]?, Error?) -> Void
        var cancelled = false
        var task: URLSessionDataTask?
        var retryWork: DispatchWorkItem?
        var stallTimer: DispatchSourceTimer?
        var lastActivityAt = Date()
        var stalled = false
        var activity: NSObjectProtocol?
        var fileHandle: FileHandle?
        var activeArtifactIndex = 0
        var activeDownloadURL: URL?
        var completedBytesBeforeArtifact: Int64 = 0
        var requestedOffset: Int64 = 0
        var receivedBytes: Int64 = 0
        var attemptStartBytes: Int64 = 0
        var retryCount = 0
        var consecutiveStallRetries = 0
        var acceptsRanges = false
        var retryStatus = false
        var terminalError: Error?
        var removePartialOnError = false

        init(model: TinyASRModel, isDownload: Bool, _ completion: @escaping ([String: Any]?, Error?) -> Void) {
            self.model = model
            self.isDownload = isDownload
            self.completion = completion
        }
    }

    private static var performanceCoreCount: UInt32 {
        var count: Int32 = 0
        var size = MemoryLayout<Int32>.size
        if sysctlbyname("hw.perflevel0.physicalcpu", &count, &size, nil, 0) == 0 && count > 0 {
            return UInt32(max(1, min(6, Int(count))))
        }
        return UInt32(max(1, min(4, ProcessInfo.processInfo.activeProcessorCount)))
    }

    private func error(_ message: String, code: Int = 1) -> NSError {
        NSError(domain: "PodcastStudio.TinyASR", code: code, userInfo: [NSLocalizedDescriptionKey: message])
    }

    private func emit(_ name: String, _ data: [String: Any]) {
        DispatchQueue.main.async { [weak self] in self?.eventHandler?(name, data) }
    }

    private func status() -> [String: Any] {
        lock.lock()
        let downloadingModel = operation?.isDownload == true ? operation?.model.id : nil
        lock.unlock()
        let selected = store.selected
        return [
            "supported": true,
            "engine": "tinyasr",
            "quality": "draft",
            "installed": store.installed(selected),
            "downloading": downloadingModel != nil,
            "downloadingModel": downloadingModel ?? "",
            "model": selected.id,
            "bytes": selected.bytes,
            "models": store.models.map { model in
                [
                    "id": model.id,
                    "label": model.label,
                    "detail": model.detail,
                    "bytes": model.bytes,
                    "installed": store.installed(model),
                    "partialBytes": store.partialBytes(model),
                    "engine": "tinyasr",
                    "quality": "draft"
                ] as [String: Any]
            }
        ]
    }

    private func requestedModel(_ payload: [String: Any]) throws -> TinyASRModel {
        guard let id = payload["model"] as? String, !id.isEmpty else { return store.selected }
        guard let m = store.model(id) else {
            throw error("Unknown draft transcription model.")
        }
        return m
    }

    private func begin(model: TinyASRModel, isDownload: Bool, _ completion: @escaping ([String: Any]?, Error?) -> Void) -> Operation? {
        lock.lock()
        defer { lock.unlock() }
        guard operation == nil else {
            DispatchQueue.main.async { completion(nil, self.error("A transcription or model download is already running.")) }
            return nil
        }
        let next = Operation(model: model, isDownload: isDownload, completion)
        next.activity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiated, .idleSystemSleepDisabled],
            reason: isDownload ? "Downloading offline draft speech model" : "Running on-device draft transcription"
        )
        operation = next
        return next
    }

    private func isCancelled(_ op: Operation) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return op.cancelled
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
        lock.unlock()
        retryWork?.cancel()
        stallTimer?.cancel()
        try? handle?.close()
        if let activity { ProcessInfo.processInfo.endActivity(activity) }
        let finalError = cancelled ? error("Cancelled.", code: NSUserCancelledError) : failure
        DispatchQueue.main.async { op.completion(finalError == nil ? result : nil, finalError) }
    }

    @discardableResult
    func handle(action: String, payload: [String: Any], completion: @escaping ([String: Any]?, Error?) -> Void) -> Bool {
        switch action {
        case "modelStatus":
            completion(status(), nil)
        case "selectModel":
            lock.lock(); let running = operation != nil; lock.unlock()
            guard !running else {
                completion(nil, error("Wait for the current transcription or download to finish before changing models."))
                return true
            }
            do {
                try store.select(requestedModel(payload))
                completion(status(), nil)
            } catch {
                completion(nil, error)
            }
        case "installModel":
            do {
                let model = try requestedModel(payload)
                if store.installed(model) {
                    try? store.select(model)
                    completion(status(), nil)
                    return true
                }
                guard let op = begin(model: model, isDownload: true, completion) else { return true }
                worker.async { [weak self] in self?.advanceArtifactDownload(op) }
            } catch {
                completion(nil, error)
            }
        case "transcribe":
            do {
                let model = try requestedModel(payload)
                guard store.installed(model) else {
                    completion(nil, error("Download \(model.label) first."))
                    return true
                }
                guard let source = payload["source"] as? [String: Any],
                      let path = source["path"] as? String,
                      let sourceID = source["id"] as? String,
                      FileManager.default.isReadableFile(atPath: path) else {
                    completion(nil, error("The source audio is missing or unreadable. Save a local audio copy on this iPad first."))
                    return true
                }
                let channelIndex: Int?
                if let rawCh = source["channelIndex"] as? NSNumber, CFGetTypeID(rawCh) != CFBooleanGetTypeID() {
                    let val = rawCh.doubleValue
                    guard val.isFinite, floor(val) == val, val >= 0, val <= 31 else {
                        completion(nil, error("The source channel index is invalid."))
                        return true
                    }
                    channelIndex = Int(val)
                } else {
                    channelIndex = nil
                }
                let activeRanges: [SpeechDetector.TimeRange]?
                if let rawRanges = (payload["activeRanges"] as? [[String: Any]]) ?? (source["activeRanges"] as? [[String: Any]]) {
                    var parsed = [SpeechDetector.TimeRange]()
                    for item in rawRanges {
                        guard let sVal = (item["start"] as? NSNumber)?.doubleValue,
                              let eVal = (item["end"] as? NSNumber)?.doubleValue,
                              sVal.isFinite, eVal.isFinite, sVal >= 0, eVal > sVal else { continue }
                        parsed.append(SpeechDetector.TimeRange(start: sVal, end: eVal))
                    }
                    activeRanges = parsed.isEmpty ? nil : parsed
                } else {
                    activeRanges = nil
                }
                let preferredLang = (payload["language"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                guard let op = begin(model: model, isDownload: false, completion) else { return true }
                worker.async { [weak self] in
                    self?.transcribe(
                        path: path,
                        sourceID: sourceID,
                        channelIndex: channelIndex,
                        activeRanges: activeRanges,
                        preferredLanguage: preferredLang?.isEmpty == true ? nil : preferredLang,
                        operation: op
                    )
                }
            } catch {
                completion(nil, error)
            }
        case "cancelTranscription":
            lock.lock()
            let op = operation
            op?.cancelled = true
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
            if let op, waitingForRetry { finish(op, nil, error("Cancelled.", code: NSUserCancelledError)) }
            completion(["cancelled": op != nil], nil)
        default:
            return false
        }
        return true
    }

    // MARK: - Multi-Artifact Resumable Model Download & Verification

    private func progressPercent(_ bytes: Int64, total: Int64) -> Int {
        guard total > 0, bytes > 0 else { return 0 }
        return min(99, Int((Double(bytes) / Double(total)) * 100))
    }

    private func downloadMessage(_ model: TinyASRModel, overallBytes: Int64) -> String {
        let pct = progressPercent(overallBytes, total: model.bytes)
        return pct > 0 ? "Downloading \(model.label)… \(pct)%" : "Downloading \(model.label)…"
    }

    private func advanceArtifactDownload(_ op: Operation) {
        let model = op.model
        do {
            try checkCancellation(op)
            try store.ensureDirectory()
            var completedBytes: Int64 = 0
            for idx in 0..<model.artifacts.count {
                let art = model.artifacts[idx]
                if store.artifactInstalled(art) {
                    completedBytes += art.compressedBytes
                    continue
                }
                let downloadURL = store.downloadPath(art)
                lock.lock()
                op.activeArtifactIndex = idx
                op.activeDownloadURL = downloadURL
                op.completedBytesBeforeArtifact = completedBytes
                op.retryCount = 0
                op.consecutiveStallRetries = 0
                lock.unlock()

                var offset: Int64 = 0
                if let attrs = try? FileManager.default.attributesOfItem(atPath: downloadURL.path),
                   let existing = (attrs[.size] as? NSNumber)?.int64Value {
                    if existing == art.compressedBytes {
                        emit("modelProgress", [
                            "model": model.id, "phase": "verifying", "progress": 0.99,
                            "bytes": completedBytes + art.compressedBytes, "total": model.bytes,
                            "message": "Verifying \(model.label)…"
                        ])
                        do {
                            try store.verifyAndInstallArtifact(downloadURL, artifact: art) { try self.checkCancellation(op) }
                            completedBytes += art.compressedBytes
                            continue
                        } catch {
                            try checkCancellation(op)
                            try? FileManager.default.removeItem(at: downloadURL)
                            offset = 0
                        }
                    } else if existing > 0 && existing < art.compressedBytes {
                        offset = existing
                    } else {
                        try? FileManager.default.removeItem(at: downloadURL)
                        offset = 0
                    }
                }
                startArtifactAttempt(op, artifact: art, offset: offset)
                return
            }

            // All artifacts installed and verified!
            try store.select(model)
            emit("modelProgress", [
                "model": model.id, "phase": "ready", "progress": 1,
                "bytes": model.bytes, "total": model.bytes, "message": "\(model.label) ready"
            ])
            var s = status()
            s["downloading"] = false
            s["downloadingModel"] = ""
            finish(op, s)
        } catch {
            finish(op, nil, error)
        }
    }

    private func startArtifactAttempt(_ op: Operation, artifact: TinyASRArtifact, offset: Int64) {
        let model = op.model
        var request = URLRequest(url: artifact.downloadURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: requestTimeout)
        if offset > 0 {
            request.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range")
        }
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
            if Date().timeIntervalSince(op.lastActivityAt) >= self.requestTimeout {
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
        let overall = op.completedBytesBeforeArtifact + offset
        lock.unlock()
        timer.resume()
        emit("modelProgress", [
            "model": model.id, "phase": "downloading",
            "progress": min(0.99, Double(overall) / Double(max(1, model.bytes))),
            "bytes": overall, "total": model.bytes,
            "message": downloadMessage(model, overallBytes: overall)
        ])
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

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        lock.lock()
        guard let op = operation, op.task === dataTask, !op.cancelled,
              let downloadURL = op.activeDownloadURL,
              op.activeArtifactIndex < op.model.artifacts.count else {
            lock.unlock(); completionHandler(.cancel); return
        }
        op.lastActivityAt = Date()
        let artifact = op.model.artifacts[op.activeArtifactIndex]
        let requestedOffset = op.requestedOffset
        lock.unlock()
        guard let http = response as? HTTPURLResponse else {
            lock.lock(); op.terminalError = error("The model server did not return a complete download. Please try again."); lock.unlock()
            completionHandler(.cancel); return
        }
        let rangeHeader = (http.value(forHTTPHeaderField: "Accept-Ranges") ?? "").lowercased()
        let acceptsRanges = rangeHeader.contains("bytes") || http.statusCode == 206
        do {
            try store.ensureDirectory()
            if http.statusCode == 206 && requestedOffset > 0 {
                guard validContentRange(http.value(forHTTPHeaderField: "Content-Range"), expectedOffset: requestedOffset, expectedTotal: artifact.compressedBytes) else {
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
                if http.expectedContentLength > 0 && http.expectedContentLength != artifact.compressedBytes {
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
        guard let op = operation, op.task === dataTask, !op.cancelled, let handle = op.fileHandle,
              op.activeArtifactIndex < op.model.artifacts.count else {
            lock.unlock(); dataTask.cancel(); return
        }
        let model = op.model
        let artifact = model.artifacts[op.activeArtifactIndex]
        if op.receivedBytes + Int64(data.count) > artifact.compressedBytes {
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
        let overall = op.completedBytesBeforeArtifact + op.receivedBytes
        let doneArt = op.receivedBytes == artifact.compressedBytes
        lock.unlock()
        let now = Date()
        guard now.timeIntervalSince(lastDownloadProgress) >= 0.12 || doneArt else { return }
        lastDownloadProgress = now
        emit("modelProgress", [
            "model": model.id, "phase": "downloading",
            "progress": min(0.99, Double(overall) / Double(max(1, model.bytes))),
            "bytes": overall, "total": model.bytes,
            "message": downloadMessage(model, overallBytes: overall)
        ])
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError failure: Error?) {
        lock.lock()
        guard let op = operation, op.task === task else { lock.unlock(); return }
        op.task = nil
        let stallTimer = op.stallTimer; op.stallTimer = nil
        let stalled = op.stalled; op.stalled = false
        let handle = op.fileHandle; op.fileHandle = nil
        let cancelled = op.cancelled
        let downloadURL = op.activeDownloadURL
        let model = op.model
        let artIdx = op.activeArtifactIndex
        let artifact = model.artifacts[min(artIdx, model.artifacts.count - 1)]
        let received = op.receivedBytes
        let started = op.attemptStartBytes
        let completedBefore = op.completedBytesBeforeArtifact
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
        if effectiveFailure == nil && received == artifact.compressedBytes, let downloadURL {
            worker.async { [weak self] in
                guard let self else { return }
                do {
                    try self.checkCancellation(op)
                    let overall = completedBefore + artifact.compressedBytes
                    self.emit("modelProgress", [
                        "model": model.id, "phase": "verifying",
                        "progress": min(0.99, Double(overall) / Double(max(1, model.bytes))),
                        "bytes": overall, "total": model.bytes,
                        "message": "Verifying \(model.label)…"
                    ])
                    try self.store.verifyAndInstallArtifact(downloadURL, artifact: artifact) { try self.checkCancellation(op) }
                    self.advanceArtifactDownload(op)
                } catch {
                    try? FileManager.default.removeItem(at: downloadURL)
                    self.finish(op, nil, error)
                }
            }
            return
        }

        let madeProgress = received > started
        let prematureEOF = effectiveFailure == nil && received < artifact.compressedBytes
        let retryable = retryStatus || (prematureEOF && acceptsRanges && madeProgress) || (effectiveFailure.map { isRetryableError($0) } ?? false)
        lock.lock()
        if madeProgress { op.consecutiveStallRetries = 0 } else { op.consecutiveStallRetries += 1 }
        op.retryCount += 1
        let stallRetries = op.consecutiveStallRetries
        let totalRetries = op.retryCount
        lock.unlock()

        let overall = completedBefore + received
        let pct = progressPercent(overall, total: model.bytes)
        if retryable && stallRetries <= 4 && totalRetries <= 15 {
            let delay = min(10.0, retryDelayBase * Double(max(1, stallRetries)))
            emit("modelProgress", [
                "model": model.id, "phase": "downloading",
                "progress": min(0.99, Double(overall) / Double(max(1, model.bytes))),
                "bytes": overall, "total": model.bytes,
                "message": "Reconnecting \(model.label)… \(pct)%"
            ])
            let workItem = DispatchWorkItem { [weak self] in
                self?.startArtifactAttempt(op, artifact: artifact, offset: received)
            }
            lock.lock()
            guard operation?.id == op.id, !op.cancelled else { lock.unlock(); return }
            op.retryWork = workItem
            lock.unlock()
            worker.asyncAfter(deadline: .now() + delay, execute: workItem)
            return
        }

        let timedOut = (effectiveFailure as? URLError)?.code == .timedOut
        let keepPartial = received > 0 && received < artifact.compressedBytes && (effectiveFailure != nil || acceptsRanges)
        if !keepPartial, let downloadURL { try? FileManager.default.removeItem(at: downloadURL) }
        let finalError: Error
        if keepPartial {
            finalError = error(timedOut
                ? "The model download timed out at \(pct)%. Your progress was saved; tap Resume download to continue."
                : "The model download was interrupted at \(pct)%. Your progress was saved; tap Resume download to continue.")
        } else if timedOut {
            finalError = error("The model download timed out. Check your internet connection and try again.")
        } else if let effectiveFailure {
            finalError = effectiveFailure
        } else {
            finalError = error("The model download was incomplete. Please try again.")
        }
        finish(op, nil, finalError)
    }

    // MARK: - On-Device Bounded VAD-Chunked Draft Transcription

    private func decodeActivePCM(
        url: URL,
        channelIndex: Int?,
        ranges: [SpeechDetector.TimeRange],
        checkCancellation: () throws -> Void
    ) throws -> (duration: Double, buffers: [(range: SpeechDetector.TimeRange, samples: [Float])]) {
        let input = try AVAudioFile(forReading: url)
        let inputRate = input.processingFormat.sampleRate
        let duration = Double(input.length) / inputRate
        guard duration.isFinite, duration > 0 else {
            throw error("The audio file has no playable samples.")
        }
        let inChannels = Int(input.processingFormat.channelCount)
        if let chIdx = channelIndex, chIdx < 0 || chIdx >= inChannels {
            throw error("This audio file does not contain channel \(chIdx + 1).")
        }
        guard let outFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false),
              let monoInFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: inputRate, channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: (channelIndex != nil && inChannels > 1) ? monoInFormat : input.processingFormat, to: outFormat),
              let readBuffer = AVAudioPCMBuffer(pcmFormat: input.processingFormat, frameCapacity: 65_536) else {
            throw error("This audio format cannot be decoded for draft transcription.")
        }

        let sorted = ranges.compactMap { r -> (startFrame: Int64, endFrame: Int64, range: SpeechDetector.TimeRange)? in
            let a = max(0.0, min(duration, r.start))
            let b = max(a, min(duration, r.end))
            let sf = max(0, min(input.length, Int64(llround(a * inputRate))))
            let ef = max(sf, min(input.length, Int64(llround(b * inputRate))))
            guard ef > sf else { return nil }
            return (sf, ef, SpeechDetector.TimeRange(start: Double(sf) / inputRate, end: Double(ef) / inputRate))
        }.sorted { $0.startFrame < $1.startFrame }

        var results = [(range: SpeechDetector.TimeRange, samples: [Float])]()
        results.reserveCapacity(sorted.count)
        var rIdx = 0
        var curSamples = [Float]()
        var cursor: Int64 = 0

        func convertSlice(_ src: AVAudioPCMBuffer, offset: Int, frames: Int) throws {
            guard frames > 0 else { return }
            let sliceFmt = (channelIndex != nil && inChannels > 1) ? monoInFormat : input.processingFormat
            guard let sliceBuf = AVAudioPCMBuffer(pcmFormat: sliceFmt, frameCapacity: AVAudioFrameCount(frames)) else {
                throw error("Could not allocate audio buffer.")
            }
            sliceBuf.frameLength = AVAudioFrameCount(frames)
            if let chIdx = channelIndex, inChannels > 1,
               let srcCh = src.floatChannelData, let dstCh = sliceBuf.floatChannelData {
                memcpy(dstCh[0], srcCh[chIdx] + offset, frames * MemoryLayout<Float>.size)
            } else if let srcCh = src.floatChannelData, let dstCh = sliceBuf.floatChannelData {
                let cCount = Int(sliceFmt.channelCount)
                for c in 0..<cCount {
                    memcpy(dstCh[c], srcCh[c] + offset, frames * MemoryLayout<Float>.size)
                }
            }
            let estOut = AVAudioFrameCount(ceil(Double(frames) * 16_000.0 / inputRate)) + 64
            guard let outBuf = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: max(1024, estOut)) else {
                throw error("Could not allocate resampler buffer.")
            }
            var fed = false
            while true {
                var convErr: NSError?
                let state = converter.convert(to: outBuf, error: &convErr) { _, st in
                    if fed { st.pointee = .noDataNow; return nil }
                    fed = true
                    st.pointee = .haveData
                    return sliceBuf
                }
                if let convErr { throw convErr }
                if outBuf.frameLength > 0, let ptr = outBuf.floatChannelData?[0] {
                    curSamples.append(contentsOf: UnsafeBufferPointer(start: ptr, count: Int(outBuf.frameLength)))
                }
                if state == .inputRanDry || state == .endOfStream { break }
                if state == .error { throw error("Audio conversion failed.") }
            }
        }

        func flushRange() throws {
            guard let outBuf = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: 4096) else { return }
            while true {
                var convErr: NSError?
                let state = converter.convert(to: outBuf, error: &convErr) { _, st in
                    st.pointee = .endOfStream
                    return nil
                }
                if let convErr { throw convErr }
                if outBuf.frameLength > 0, let ptr = outBuf.floatChannelData?[0] {
                    curSamples.append(contentsOf: UnsafeBufferPointer(start: ptr, count: Int(outBuf.frameLength)))
                }
                if state == .endOfStream || outBuf.frameLength == 0 { break }
            }
            results.append((sorted[rIdx].range, curSamples))
            curSamples = []
            converter.reset()
            rIdx += 1
        }

        while rIdx < sorted.count && cursor < input.length {
            try checkCancellation()
            let toRead = AVAudioFrameCount(min(Int64(readBuffer.frameCapacity), input.length - cursor))
            readBuffer.frameLength = 0
            try input.read(into: readBuffer, frameCount: toRead)
            let chunkLen = Int64(readBuffer.frameLength)
            if chunkLen == 0 { break }
            let chunkStart = cursor
            let chunkEnd = cursor + chunkLen

            while rIdx < sorted.count {
                let item = sorted[rIdx]
                if item.endFrame <= chunkStart {
                    if !curSamples.isEmpty { try flushRange() } else { rIdx += 1 }
                    continue
                }
                if item.startFrame >= chunkEnd { break }
                let ovStart = max(chunkStart, item.startFrame)
                let ovEnd = min(chunkEnd, item.endFrame)
                try convertSlice(readBuffer, offset: Int(ovStart - chunkStart), frames: Int(ovEnd - ovStart))
                if ovEnd >= item.endFrame {
                    try flushRange()
                } else {
                    break
                }
            }
            cursor = chunkEnd
        }
        if rIdx < sorted.count && !curSamples.isEmpty {
            try flushRange()
        }
        return (duration, results)
    }

    private func detectLanguage(
        samples: [Float],
        vadPath: String,
        threads: UInt32
    ) -> String {
        guard store.artifactInstalled(TinyASRModel.lidArtifact), !samples.isEmpty else {
            return "zh-Hans"
        }
        let lidPath = store.artifactPath(TinyASRModel.lidArtifact).path
        var errBuf = [CChar](repeating: 0, count: 256)
        guard let lid = lidPath.withCString({ lp in
            vadPath.withCString { vp in
                tinyasr_bridge_lid_load_file(lp, vp, &errBuf, errBuf.count)
            }
        }) else {
            return "zh-Hans"
        }
        defer { tinyasr_bridge_lid_free(lid) }
        tinyasr_bridge_lid_set_parallel_for(lid, tinyasrGCDParallelFor, nil, threads)

        var langBuf = [CChar](repeating: 0, count: 32)
        var prob: Float = 0
        let rc: Int32 = samples.withUnsafeBufferPointer { buf in
            "zh,en".withCString { cands in
                tinyasr_bridge_lid_detect(lid, buf.baseAddress!, buf.count, cands, &langBuf, langBuf.count, &prob)
            }
        }
        guard rc == 1 else { return "zh-Hans" }
        let code = String(cString: langBuf).lowercased()
        if code.hasPrefix("en") { return "en" }
        return "zh-Hans"
    }

    private func transcribe(
        path: String,
        sourceID: String,
        channelIndex: Int?,
        activeRanges: [SpeechDetector.TimeRange]?,
        preferredLanguage: String?,
        operation op: Operation
    ) {
        do {
            try checkCancellation(op)
            guard let vadURL = SpeechDetector.locateSileroModelURL() else {
                throw error("The bundled speech detection model (silero_vad.onnx) is missing.")
            }
            let url = URL(fileURLWithPath: path)
            emit("transcriptionProgress", [
                "sourceId": sourceID, "phase": "preparing", "progress": 0.02,
                "message": "Detecting speech segments…"
            ])

            // Step 1: Run Silero VAD to obtain bounded <=12 s pause-aligned sub-chunks
            let vadResult = try SpeechDetector.detectSpeech(
                url: url,
                sourceID: sourceID,
                channelIndex: channelIndex,
                checkCancellation: { try self.checkCancellation(op) },
                progress: { frac in
                    self.emit("transcriptionProgress", [
                        "sourceId": sourceID, "phase": "preparing", "progress": 0.02 + frac * 0.16,
                        "message": "Detecting speech segments… \(Int(frac * 100))%"
                    ])
                }
            )
            try checkCancellation(op)

            // Filter active ranges to only regions that actually contain Silero speech (with 120 ms pad)
            // so TinyASR skips dead silence cleanly.
            let chunks = SpeechDetector.planTranscriptionChunks(
                probs: vadResult.probs,
                hopSeconds: vadResult.hopSeconds,
                duration: vadResult.duration,
                activeRanges: activeRanges,
                maxChunkSec: 12.0,
                minChunkSec: 6.0
            )
            guard !chunks.isEmpty else {
                emit("transcriptionProgress", ["sourceId": sourceID, "phase": "complete", "progress": 1, "message": "Draft transcript ready"])
                finish(op, [
                    "words": [],
                    "sentences": [],
                    "language": op.model.defaultLanguage ?? "zh-Hans",
                    "model": op.model.id,
                    "engine": "tinyasr",
                    "quality": "draft",
                    "timing": "tinyasr-vad-chunked"
                ])
                return
            }

            // Group bounded chunks into ~5-minute decoding windows to keep RAM flat on hour-long recordings
            let threads = Self.performanceCoreCount
            let resolvedLanguage: String
            let asrArtifact: TinyASRArtifact
            let resolvedModelID: String

            if let explicit = preferredLanguage {
                if explicit.lowercased().hasPrefix("en") && store.artifactInstalled(TinyASRModel.enArtifact) {
                    resolvedLanguage = "en"
                    asrArtifact = TinyASRModel.enArtifact
                    resolvedModelID = "tinyasr-en"
                } else {
                    resolvedLanguage = "zh-Hans"
                    asrArtifact = TinyASRModel.zhArtifact
                    resolvedModelID = "tinyasr-zh"
                }
            } else if let fixed = op.model.defaultLanguage {
                resolvedLanguage = fixed
                asrArtifact = fixed.hasPrefix("en") ? TinyASRModel.enArtifact : TinyASRModel.zhArtifact
                resolvedModelID = op.model.id
            } else {
                // Bilingual auto mode: sample up to first 60 s of chunks for TinyLID
                emit("transcriptionProgress", [
                    "sourceId": sourceID, "phase": "preparing", "progress": 0.20,
                    "message": "Detecting spoken language…"
                ])
                var lidRanges = [SpeechDetector.TimeRange]()
                var lidDur = 0.0
                for c in chunks {
                    lidRanges.append(c)
                    lidDur += (c.end - c.start)
                    if lidDur >= 60.0 { break }
                }
                let decodedSample = try decodeActivePCM(url: url, channelIndex: channelIndex, ranges: lidRanges) {
                    try self.checkCancellation(op)
                }
                var combined = [Float]()
                for b in decodedSample.buffers { combined.append(contentsOf: b.samples) }
                let detected = detectLanguage(samples: combined, vadPath: vadURL.path, threads: threads)
                if detected == "en" && store.artifactInstalled(TinyASRModel.enArtifact) {
                    resolvedLanguage = "en"
                    asrArtifact = TinyASRModel.enArtifact
                    resolvedModelID = "tinyasr-en"
                } else {
                    resolvedLanguage = "zh-Hans"
                    asrArtifact = TinyASRModel.zhArtifact
                    resolvedModelID = "tinyasr-zh"
                }
            }

            try checkCancellation(op)
            emit("transcriptionProgress", [
                "sourceId": sourceID, "phase": "transcribing", "progress": 0.22,
                "message": "Loading offline draft model…"
            ])

            let asrPath = store.artifactPath(asrArtifact).path
            var errBuf = [CChar](repeating: 0, count: 512)
            guard let modelsHandle = asrPath.withCString({ ap in
                vadURL.path.withCString { vp in
                    tinyasr_bridge_models_load_file(ap, vp, &errBuf, errBuf.count)
                }
            }) else {
                let reason = String(cString: errBuf)
                throw error(reason.isEmpty ? "Could not load offline draft model." : reason)
            }
            defer { tinyasr_bridge_models_free(modelsHandle) }
            tinyasr_bridge_models_set_parallel_for(modelsHandle, tinyasrGCDParallelFor, nil, threads)

            // Process in batches of <= 25 chunks (~4-5 min audio per batch -> ~10 MB PCM peak)
            let batchSize = 25
            let padSamples = 4_000 // 0.25 s clean silence on both ends so edge words never clip
            let padSec = Double(padSamples) / 16_000.0
            var collected = [(text: String, start: Double, end: Double)]()
            var completedChunks = 0

            for batchStart in stride(from: 0, to: chunks.count, by: batchSize) {
                try checkCancellation(op)
                let batchEnd = min(chunks.count, batchStart + batchSize)
                let batchRanges = Array(chunks[batchStart..<batchEnd])
                let decoded = try decodeActivePCM(url: url, channelIndex: channelIndex, ranges: batchRanges) {
                    try self.checkCancellation(op)
                }
                for item in decoded.buffers {
                    try checkCancellation(op)
                    if item.samples.count >= 1600 {
                        var padded = [Float](repeating: 0, count: padSamples + item.samples.count + padSamples)
                        padded.replaceSubrange(padSamples..<(padSamples + item.samples.count), with: item.samples)
                        var decErr = [CChar](repeating: 0, count: 512)
                        let rawJSONPtr: UnsafeMutablePointer<CChar>? = resolvedLanguage.withCString { cLang in
                            padded.withUnsafeBufferPointer { buf in
                                tinyasr_bridge_transcribe_pcm(modelsHandle, cLang, 4, buf.baseAddress!, buf.count, &decErr, decErr.count)
                            }
                        }
                        guard let rawJSONPtr else {
                            let reason = String(cString: decErr)
                            throw error(reason.isEmpty ? "Draft transcription failed." : reason)
                        }
                        let jsonStr = String(cString: rawJSONPtr)
                        tinyasr_bridge_string_free(rawJSONPtr)
                        if let data = jsonStr.data(using: .utf8),
                           let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
                            let segDur = item.range.end - item.range.start
                            for w in arr {
                                guard let text = (w["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                                      !text.isEmpty,
                                      let relS = (w["start"] as? NSNumber)?.doubleValue,
                                      let relE = (w["end"] as? NSNumber)?.doubleValue,
                                      relS.isFinite, relE.isFinite else { continue }
                                let lo = max(0.0, min(segDur, relS - padSec))
                                let hi = max(lo, min(segDur, relE - padSec))
                                let s = item.range.start + lo
                                let e = max(s + 0.01, min(item.range.end, item.range.start + hi))
                                collected.append((text: text, start: s, end: e))
                            }
                        }
                    }
                    completedChunks += 1
                    let frac = 0.22 + 0.77 * (Double(completedChunks) / Double(max(1, chunks.count)))
                    let pct = min(99, Int(frac * 100))
                    emit("transcriptionProgress", [
                        "sourceId": sourceID, "phase": "transcribing", "progress": frac,
                        "message": "Draft transcribing locally… \(pct)%"
                    ])
                }
            }

            // Enforce monotonic non-overlapping word intervals and group sentences
            collected.sort { $0.start < $1.start || ($0.start == $1.start && $0.end < $1.end) }
            var normalized = [(text: String, start: Double, end: Double)]()
            normalized.reserveCapacity(collected.count)
            for w in collected {
                let s = max(normalized.last?.end ?? 0.0, min(vadResult.duration, w.start))
                let e = min(vadResult.duration, max(s + 0.005, w.end))
                if e > s {
                    normalized.append((text: w.text, start: s, end: e))
                }
            }

            let resultWords: [[String: Any]] = normalized.enumerated().map { idx, w in
                ["id": "\(sourceID)-w\(idx)", "text": w.text, "start": w.start, "end": w.end]
            }
            var sentences = [[String: Any]]()
            var group = [Int]()
            func containsCJK(_ text: String) -> Bool {
                text.unicodeScalars.contains { (0x3400...0x9FFF).contains($0.value) || (0xF900...0xFAFF).contains($0.value) }
            }
            func joinWords(_ lhs: String, _ rhs: String) -> String {
                if lhs.isEmpty { return rhs }
                if rhs.isEmpty { return lhs }
                return lhs + ((containsCJK(String(lhs.suffix(1))) || containsCJK(String(rhs.prefix(1)))) ? "" : " ") + rhs
            }
            func flushSentence() {
                guard let first = group.first, let last = group.last else { return }
                sentences.append([
                    "id": "\(sourceID)-s\(sentences.count)",
                    "text": group.reduce("") { joinWords($0, normalized[$1].text) },
                    "start": normalized[first].start,
                    "end": normalized[last].end,
                    "wordIds": group.map { "\(sourceID)-w\($0)" }
                ])
                group.removeAll()
            }
            for i in normalized.indices {
                if let prev = group.last, normalized[i].start - normalized[prev].end > 1.2 { flushSentence() }
                group.append(i)
                if normalized[i].text.contains(where: { ".!?。！？".contains($0) }) || normalized[i].end - normalized[group[0]].start > 18 {
                    flushSentence()
                }
            }
            flushSentence()

            let result: [String: Any] = [
                "words": resultWords,
                "sentences": sentences,
                "language": resolvedLanguage,
                "model": resolvedModelID,
                "engine": "tinyasr",
                "quality": "draft",
                "timing": "tinyasr-vad-chunked"
            ]
            emit("transcriptionProgress", ["sourceId": sourceID, "phase": "complete", "progress": 1, "message": "Draft transcript ready"])
            finish(op, result)
        } catch {
            finish(op, nil, error)
        }
    }
}
