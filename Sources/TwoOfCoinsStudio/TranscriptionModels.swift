import Foundation
import CryptoKit

struct TranscriptionModel {
    let id: String
    let label: String
    let detail: String
    let bytes: Int64
    let sha256: String
    let downloadURL: URL
    var filename: String { "ggml-\(id).bin" }

    // Immutable upstream revision: app releases never silently change installed weights.
    static let revision = "5359861c739e955e79d9a303bcbc70fb988958b1"
    static let defaultID = "large-v3-turbo"
    static let catalog: [TranscriptionModel] = [
        model("tiny", "Tiny", "Smallest download · quick drafts", 77_691_713, "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21"),
        model("base", "Base", "Lightweight · quick drafts", 147_951_465, "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe"),
        model("small", "Small", "A middle option for size and transcription quality", 487_601_967, "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b"),
        model("medium", "Medium", "Larger model · allow more time and memory", 1_533_763_059, "6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208"),
        model("large-v3-turbo", "Large v3 Turbo", "Default · optimized for faster transcription", 1_624_555_275, "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69"),
        model("large-v3", "Large v3", "Full large model · largest download and memory use", 3_095_033_483, "64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2")
    ]
    private static func model(_ id: String, _ label: String, _ detail: String, _ bytes: Int64, _ sha: String) -> TranscriptionModel {
        TranscriptionModel(id: id, label: label, detail: detail, bytes: bytes, sha256: sha,
                           downloadURL: URL(string: "https://huggingface.co/ggerganov/whisper.cpp/resolve/\(revision)/ggml-\(id).bin")!)
    }
}

final class TranscriptionModelStore {
    let directory: URL
    let models: [TranscriptionModel]
    init(directory: URL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Podcast Studio/models", isDirectory: true),
         models: [TranscriptionModel] = TranscriptionModel.catalog) {
        self.directory = directory; self.models = models
    }
    func model(_ id: String) -> TranscriptionModel? { models.first { $0.id == id } }
    func path(_ model: TranscriptionModel) -> URL { directory.appendingPathComponent(model.filename) }
    func downloadPath(_ model: TranscriptionModel) -> URL { directory.appendingPathComponent("\(model.filename).download") }
    func receiptPath(_ model: TranscriptionModel) -> URL { directory.appendingPathComponent("\(model.id).verified.json") }
    private var selectionPath: URL { directory.appendingPathComponent("selected-model.json") }
    var selected: TranscriptionModel {
        if let data = try? Data(contentsOf: selectionPath),
           let receipt = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let id = receipt["model"] as? String, let model = model(id) { return model }
        return model(TranscriptionModel.defaultID) ?? models[0]
    }
    func partialBytes(_ model: TranscriptionModel) -> Int64 {
        guard !installed(model),
              let attrs = try? FileManager.default.attributesOfItem(atPath: downloadPath(model).path),
              let size = (attrs[.size] as? NSNumber)?.int64Value,
              size > 0, size <= model.bytes else { return 0 }
        return size
    }
    // Compatible with the original Turbo receipt. No app-version dependency.
    func installed(_ model: TranscriptionModel) -> Bool {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: path(model).path),
              (attrs[.size] as? NSNumber)?.int64Value == model.bytes,
              let modified = attrs[.modificationDate] as? Date,
              let data = try? Data(contentsOf: receiptPath(model)),
              let receipt = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              receipt["sha256"] as? String == model.sha256,
              let recorded = (receipt["modified"] as? NSNumber)?.doubleValue else { return false }
        return abs(recorded - modified.timeIntervalSince1970) < 0.001
    }
    func select(_ model: TranscriptionModel) throws {
        guard installed(model) else { throw failure("Download \(model.label) before using it.") }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try JSONSerialization.data(withJSONObject: ["model": model.id]).write(to: selectionPath, options: .atomic)
    }
    func verifyExisting(_ model: TranscriptionModel, checkCancellation: () throws -> Void) throws -> Bool {
        if installed(model) { return true }
        let target = path(model)
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: target.path),
              (attrs[.size] as? NSNumber)?.int64Value == model.bytes else { return false }
        let digest = try sha256(of: target, checkCancellation: checkCancellation)
        guard digest == model.sha256 else { return false }
        try checkCancellation()
        try writeReceipt(for: target, model: model, digest: digest)
        return installed(model)
    }
    func verifyAndInstall(_ partial: URL, model: TranscriptionModel, checkCancellation: () throws -> Void) throws {
        let attrs = try FileManager.default.attributesOfItem(atPath: partial.path)
        guard (attrs[.size] as? NSNumber)?.int64Value == model.bytes else { throw failure("The model download was incomplete. Please try again.") }
        let digest = try sha256(of: partial, checkCancellation: checkCancellation)
        guard digest == model.sha256 else { throw failure("Model verification failed. Please download it again.") }
        try checkCancellation()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let target = path(model)
        if partial.standardizedFileURL != target.standardizedFileURL {
            if FileManager.default.fileExists(atPath: target.path) {
                _ = try FileManager.default.replaceItemAt(target, withItemAt: partial)
            } else { try FileManager.default.moveItem(at: partial, to: target) }
        }
        try writeReceipt(for: target, model: model, digest: digest)
    }
    private func sha256(of url: URL, checkCancellation: () throws -> Void) throws -> String {
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        var hash = SHA256()
        while true {
            let chunk: Data? = try autoreleasepool {
                try file.read(upToCount: 4 * 1024 * 1024)
            }
            guard let data = chunk, !data.isEmpty else { break }
            try checkCancellation()
            hash.update(data: data)
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
    private func writeReceipt(for target: URL, model: TranscriptionModel, digest: String) throws {
        let installedAttrs = try FileManager.default.attributesOfItem(atPath: target.path)
        let modified = (installedAttrs[.modificationDate] as! Date).timeIntervalSince1970
        try JSONSerialization.data(withJSONObject: ["sha256": digest, "modified": modified])
            .write(to: receiptPath(model), options: .atomic)
    }
    private func failure(_ message: String) -> NSError {
        NSError(domain: "PodcastStudio.Transcription", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}
