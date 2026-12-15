import Foundation
import CryptoKit

struct TranscriptionModelTests {
    static func call(_ transcriber: Transcriber, _ action: String, _ payload: [String: Any] = [:], timeout: Double = 10) throws -> [String: Any] {
        var done = false, result: [String: Any]?, failure: Error?
        assert(transcriber.handle(action: action, payload: payload) { value, error in
            result = value; failure = error; done = true
        })
        let deadline = Date().addingTimeInterval(timeout)
        while !done && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.02)) }
        guard done else { throw NSError(domain: "test.timeout", code: 1) }
        if let failure { throw failure }
        return result ?? [:]
    }
    static func expectFailure(_ operation: () throws -> Void) throws {
        var failed = false
        do { try operation() } catch { failed = true }
        assert(failed, "Expected operation to fail")
    }
    static func run() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("model-store-tests-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        func fixture(_ id: String, _ text: String) -> TranscriptionModel {
            let data = Data(text.utf8)
            return TranscriptionModel(id: id, label: id, detail: "Test model", bytes: Int64(data.count),
                sha256: SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined(),
                downloadURL: URL(string: "https://example.invalid/\(id)")!)
        }
        let turbo = fixture("large-v3-turbo", "old"), tiny = fixture("tiny", "new")
        let store = TranscriptionModelStore(directory: directory, models: [tiny, turbo])
        // Emulate the exact v1 installation layout/receipt with no model-choice file.
        try Data("old".utf8).write(to: store.path(turbo))
        let date = try FileManager.default.attributesOfItem(atPath: store.path(turbo).path)[.modificationDate] as! Date
        try JSONSerialization.data(withJSONObject: ["sha256": turbo.sha256, "modified": date.timeIntervalSince1970])
            .write(to: store.receiptPath(turbo))
        assert(store.selected.id == turbo.id && store.installed(turbo))
        let original = try Data(contentsOf: store.path(turbo))
        let receipt = try Data(contentsOf: store.receiptPath(turbo))
        let transcriber = Transcriber(store: store)
        let initialStatus = try call(transcriber, "modelStatus")
        assert(initialStatus["installed"] as? Bool == true)
        _ = try call(transcriber, "installModel", ["model": turbo.id]) // Must complete without any network access.
        try expectFailure { _ = try call(transcriber, "selectModel", ["model": "../../bad"]) }
        try expectFailure { _ = try call(transcriber, "installModel", ["model": 42]) }
        try expectFailure { _ = try call(transcriber, "selectModel", ["model": tiny.id]) }
        assert(store.selected.id == turbo.id)
        let partial = directory.appendingPathComponent("tiny.partial")
        for corrupt in ["xx", "bad"] {
            try Data(corrupt.utf8).write(to: partial)
            try expectFailure { try store.verifyAndInstall(partial, model: tiny, checkCancellation: {}) }
            assert(!store.installed(tiny) && store.selected.id == turbo.id)
        }
        try Data("new".utf8).write(to: partial)
        try expectFailure { try store.verifyAndInstall(partial, model: tiny, checkCancellation: { throw NSError(domain: "cancel", code: NSUserCancelledError) }) }
        assert(!store.installed(tiny))
        try store.verifyAndInstall(partial, model: tiny, checkCancellation: {})
        assert(store.installed(tiny) && store.selected.id == turbo.id)
        _ = try call(transcriber, "selectModel", ["model": tiny.id])
        let updatedApp = TranscriptionModelStore(directory: directory, models: [tiny, turbo])
        assert(updatedApp.selected.id == tiny.id && updatedApp.installed(tiny) && updatedApp.installed(turbo))
        let reused = Transcriber(store: updatedApp)
        _ = try call(reused, "installModel", ["model": tiny.id])
        _ = try call(reused, "selectModel", ["model": turbo.id])
        let retainedModel = try Data(contentsOf: store.path(turbo))
        assert(retainedModel == original)
        let retainedReceipt = try Data(contentsOf: store.receiptPath(turbo))
        assert(retainedReceipt == receipt)
        assert(updatedApp.installed(tiny))
        // Even same-size modifications cannot pass the original receipt.
        try Data("BAD".utf8).write(to: updatedApp.path(tiny))
        try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(10)], ofItemAtPath: updatedApp.path(tiny).path)
        assert(!updatedApp.installed(tiny))
        try expectFailure { try updatedApp.select(tiny) }
        assert(updatedApp.selected.id == turbo.id)
        // A valid weight file whose receipt is missing or whose mtime drifted recovers without re-downloading.
        try Data("new".utf8).write(to: updatedApp.path(tiny))
        try? FileManager.default.removeItem(at: updatedApp.receiptPath(tiny))
        assert(!updatedApp.installed(tiny))
        let recovered = try updatedApp.verifyExisting(tiny, checkCancellation: {})
        assert(recovered)
        assert(updatedApp.installed(tiny))
        // Partial downloads report progress only while the model is not yet installed.
        let uninst = fixture("base", "abcdef")
        let partialStore = TranscriptionModelStore(directory: directory, models: [uninst])
        assert(partialStore.partialBytes(uninst) == 0)
        try Data("abc".utf8).write(to: partialStore.downloadPath(uninst))
        assert(partialStore.partialBytes(uninst) == 3)
        assert(Set(TranscriptionModel.catalog.map { $0.id }).count == 6)
        assert(TranscriptionModel.catalog.allSatisfy { $0.sha256.count == 64 && $0.downloadURL.absoluteString.contains(TranscriptionModel.revision) })
        print("Model storage checks passed: legacy reuse, explicit selection, app-update persistence, integrity, cancellation, recovery, and retained downloads.")
    }
    static func httpSmoke(_ baseURL: String) throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("model-http-tests-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let hash = SHA256.hash(data: Data("new".utf8)).map { String(format: "%02x", $0) }.joined()
        let resumedPayload = Data((0..<65536).map { UInt8($0 & 0xff) })
        let resumedHash = SHA256.hash(data: resumedPayload).map { String(format: "%02x", $0) }.joined()
        func model(_ id: String, bytes: Int64 = 3, sha256: String = hash) -> TranscriptionModel {
            TranscriptionModel(id: id, label: id, detail: "HTTP fixture", bytes: bytes, sha256: sha256,
                               downloadURL: URL(string: baseURL + "/" + id)!)
        }
        let turbo = model("large-v3-turbo"), good = model("good"), bad = model("bad"), short = model("short"), slow = model("slow", bytes: 16 * 1024 * 1024)
        let drop = model("drop", bytes: Int64(resumedPayload.count), sha256: resumedHash)
        let timeout = model("timeout", bytes: Int64(resumedPayload.count), sha256: resumedHash)
        let store = TranscriptionModelStore(directory: directory, models: [turbo, good, bad, short, slow, drop, timeout])
        let existing = directory.appendingPathComponent("existing.partial")
        try Data("new".utf8).write(to: existing)
        try store.verifyAndInstall(existing, model: turbo, checkCancellation: {})
        let transcriber = Transcriber(store: store, requestTimeout: 0.4, retryDelayBase: 0.05)
        _ = try call(transcriber, "installModel", ["model": good.id])
        assert(store.installed(good) && store.installed(turbo) && store.selected.id == turbo.id)
        // Premature drop mid-stream automatically resumes with HTTP Range and finishes cleanly.
        _ = try call(transcriber, "installModel", ["model": drop.id], timeout: 15)
        assert(store.installed(drop) && store.partialBytes(drop) == 0)
        // Repeated timeouts preserve partial bytes on disk so a later retry resumes instead of restarting.
        var timeoutMessage = ""
        do { _ = try call(transcriber, "installModel", ["model": timeout.id], timeout: 15); fatalError("Expected timeout to fail") }
        catch { timeoutMessage = error.localizedDescription }
        assert(timeoutMessage.contains("timed out") && timeoutMessage.contains("saved"), "Unexpected timeout error: \(timeoutMessage)")
        assert(!store.installed(timeout) && store.partialBytes(timeout) > 0)
        _ = try call(transcriber, "installModel", ["model": timeout.id], timeout: 15)
        assert(store.installed(timeout) && store.partialBytes(timeout) == 0)
        for id in [bad.id, short.id] {
            try expectFailure { _ = try call(transcriber, "installModel", ["model": id]) }
            assert(!store.installed(store.model(id)!) && store.installed(good) && store.installed(turbo))
        }
        var cancelled = false, selectionBlocked = false
        transcriber.eventHandler = { name, value in
            if name == "modelProgress", (value["bytes"] as? Int64 ?? 0) > 0, !cancelled {
                cancelled = true
                _ = transcriber.handle(action: "selectModel", payload: ["model": good.id]) { _, failure in selectionBlocked = failure != nil }
                _ = transcriber.handle(action: "cancelTranscription", payload: [:]) { _, _ in }
            }
        }
        try expectFailure { _ = try call(transcriber, "installModel", ["model": slow.id]) }
        assert(cancelled && selectionBlocked && !store.installed(slow))
        assert(store.selected.id == turbo.id && store.installed(good) && store.installed(turbo))
        assert(try! FileManager.default.contentsOfDirectory(atPath: directory.path).allSatisfy { !$0.hasSuffix(".partial") && !$0.hasSuffix(".download") })
        print("Native HTTP download checks passed: complete download, Range auto-resume, timeout preservation + resume, corrupt/short rejection, cancellation, busy selection guard, retained models.")
    }
    static func downloadSmoke() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("podcast-model-download-smoke", isDirectory: true)
        let store = TranscriptionModelStore(directory: directory)
        let transcriber = Transcriber(store: store)
        var progressModels = Set<String>()
        transcriber.eventHandler = { name, value in
            if name == "modelProgress", let id = value["model"] as? String { progressModels.insert(id) }
        }
        let first = try call(transcriber, "installModel", ["model": "tiny"], timeout: 240)
        assert(first["downloading"] as? Bool == false)
        assert(store.installed(store.model("tiny")!))
        assert(store.selected.id == "large-v3-turbo", "Downloading alone must preserve the previous selection")
        _ = try call(transcriber, "selectModel", ["model": "tiny"])
        let bytes = try Data(contentsOf: store.path(store.model("tiny")!)).count
        _ = try call(Transcriber(store: TranscriptionModelStore(directory: directory)), "installModel", ["model": "tiny"])
        assert(bytes == 77_691_713)
        guard let source = ProcessInfo.processInfo.environment["STUDIO_SMOKE_AUDIO"] else {
            print("Download/reuse checks passed. Set STUDIO_SMOKE_AUDIO to a generated speech fixture for inference QA."); return
        }
        let result = try call(transcriber, "transcribe", ["model": "tiny", "source": ["id": "mixed-smoke", "path": source]], timeout: 180)
        assert(result["model"] as? String == "tiny")
        assert(!(result["words"] as! [[String: Any]]).isEmpty)
        print("Real model download/verification/reuse and Tiny inference passed at \(directory.path); progress models: \(progressModels)")
    }
}
