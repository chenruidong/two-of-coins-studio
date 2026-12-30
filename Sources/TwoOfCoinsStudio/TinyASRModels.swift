import Foundation
import CryptoKit

/// Pinned immutable TinyASR draft transcription models for offline on-device transcription on iPad.
/// Weights are downloaded explicitly on user request, verified by exact compressed byte count and
/// SHA-256 before gzip decompression, and excluded from iCloud Backup.
struct TinyASRArtifact: Equatable {
    let filename: String
    let downloadURL: URL
    let compressedBytes: Int64
    let compressedSHA256: String
}

struct TinyASRModel: Equatable {
    let id: String
    let label: String
    let detail: String
    let artifacts: [TinyASRArtifact]
    let defaultLanguage: String? // nil => auto-detect ZH/EN via tinylid

    var bytes: Int64 {
        artifacts.reduce(0) { $0 + $1.compressedBytes }
    }

    // Pinned immutable upstream commit in dkaraush/tinyasr (Apache-2.0)
    static let revision = "c2e03f26442ab2e4b9e14c3919a85eede2f86d84"
    static let defaultID = "tinyasr-bilingual"

    static let zhArtifact = artifact(
        filename: "zh.tzf",
        remoteName: "zh.tzf.gz",
        compressedBytes: 37_248_441,
        compressedSHA256: "5c381dab6ed388ac485c957835e3fe0d67edaebf00c98163b0666dabab478eea"
    )
    static let enArtifact = artifact(
        filename: "en-ru-uk.tzf",
        remoteName: "en-ru-uk.tzf.gz",
        compressedBytes: 33_400_935,
        compressedSHA256: "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53"
    )
    static let lidArtifact = artifact(
        filename: "tinylid.bin",
        remoteName: "tinylid.bin.gz",
        compressedBytes: 3_878_012,
        compressedSHA256: "3c5a84e8ef21c8245f07a9fe1f3ea2c0bf1366b2a2db7ecc26668d491ecf8e79"
    )

    static let catalog: [TinyASRModel] = [
        TinyASRModel(
            id: "tinyasr-bilingual",
            label: "Bilingual Draft (Auto ZH/EN)",
            detail: "Recommended on iPad · fast draft transcript (auto-detects Chinese or English) · replaceable by Whisper on Mac",
            artifacts: [zhArtifact, enArtifact, lidArtifact],
            defaultLanguage: nil
        ),
        TinyASRModel(
            id: "tinyasr-zh",
            label: "Chinese Draft (TinyASR)",
            detail: "Smallest Chinese draft model · fast offline editing on iPad · replaceable by Whisper on Mac",
            artifacts: [zhArtifact],
            defaultLanguage: "zh-Hans"
        ),
        TinyASRModel(
            id: "tinyasr-en",
            label: "English Draft (TinyASR)",
            detail: "Smallest English draft model · fast offline editing on iPad · replaceable by Whisper on Mac",
            artifacts: [enArtifact],
            defaultLanguage: "en"
        )
    ]

    private static func artifact(filename: String, remoteName: String, compressedBytes: Int64, compressedSHA256: String) -> TinyASRArtifact {
        TinyASRArtifact(
            filename: filename,
            downloadURL: URL(string: "https://raw.githubusercontent.com/dkaraush/tinyasr/\(revision)/models/\(remoteName)")!,
            compressedBytes: compressedBytes,
            compressedSHA256: compressedSHA256
        )
    }
}

final class TinyASRModelStore {
    let directory: URL
    let models: [TinyASRModel]

    init(
        directory: URL = TinyASRModelStore.defaultDirectory,
        models: [TinyASRModel] = TinyASRModel.catalog
    ) {
        self.directory = directory
        self.models = models
    }

    static var defaultDirectory: URL {
        if let override = ProcessInfo.processInfo.environment["TWOOFCOINS_TINYASR_MODELS_DIR"], !override.isEmpty {
            return URL(fileURLWithPath: override, isDirectory: true)
        }
        return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Podcast Studio/tinyasr-models", isDirectory: true)
    }

    func model(_ id: String) -> TinyASRModel? {
        models.first { $0.id == id }
    }

    func artifactPath(_ artifact: TinyASRArtifact) -> URL {
        directory.appendingPathComponent(artifact.filename)
    }

    func downloadPath(_ artifact: TinyASRArtifact) -> URL {
        directory.appendingPathComponent("\(artifact.filename).gz.download")
    }

    func receiptPath(_ artifact: TinyASRArtifact) -> URL {
        directory.appendingPathComponent("\(artifact.filename).verified.json")
    }

    private var selectionPath: URL {
        directory.appendingPathComponent("selected-model.json")
    }

    var selected: TinyASRModel {
        if let data = try? Data(contentsOf: selectionPath),
           let receipt = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let id = receipt["model"] as? String,
           let m = model(id) {
            return m
        }
        return model(TinyASRModel.defaultID) ?? models[0]
    }

    func artifactInstalled(_ artifact: TinyASRArtifact) -> Bool {
        let target = artifactPath(artifact)
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: target.path),
              let size = (attrs[.size] as? NSNumber)?.int64Value, size > 0,
              let modified = attrs[.modificationDate] as? Date,
              let data = try? Data(contentsOf: receiptPath(artifact)),
              let receipt = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              receipt["compressedSHA256"] as? String == artifact.compressedSHA256,
              let recordedSize = (receipt["uncompressedBytes"] as? NSNumber)?.int64Value, recordedSize == size,
              let recordedMod = (receipt["modified"] as? NSNumber)?.doubleValue else {
            return false
        }
        return abs(recordedMod - modified.timeIntervalSince1970) < 0.01
    }

    func installed(_ model: TinyASRModel) -> Bool {
        model.artifacts.allSatisfy { artifactInstalled($0) }
    }

    func partialBytes(_ model: TinyASRModel) -> Int64 {
        guard !installed(model) else { return 0 }
        var total: Int64 = 0
        for art in model.artifacts {
            if artifactInstalled(art) {
                total += art.compressedBytes
            } else if let attrs = try? FileManager.default.attributesOfItem(atPath: downloadPath(art).path),
                      let sz = (attrs[.size] as? NSNumber)?.int64Value,
                      sz > 0, sz <= art.compressedBytes {
                total += sz
            }
        }
        return total
    }

    func select(_ model: TinyASRModel) throws {
        guard installed(model) else {
            throw failure("Download \(model.label) before using it.")
        }
        try ensureDirectory()
        let data = try JSONSerialization.data(withJSONObject: ["model": model.id])
        try data.write(to: selectionPath, options: .atomic)
        excludeFromBackup(selectionPath)
    }

    func ensureDirectory() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        excludeFromBackup(directory)
    }

    func verifyAndInstallArtifact(_ gzPartialURL: URL, artifact: TinyASRArtifact, checkCancellation: () throws -> Void) throws {
        let fm = FileManager.default
        let attrs = try fm.attributesOfItem(atPath: gzPartialURL.path)
        guard (attrs[.size] as? NSNumber)?.int64Value == artifact.compressedBytes else {
            throw failure("The draft model download was incomplete. Please try again.")
        }
        let digest = try sha256(of: gzPartialURL, checkCancellation: checkCancellation)
        guard digest == artifact.compressedSHA256 else {
            throw failure("Draft model verification failed. Please download it again.")
        }
        try checkCancellation()
        try ensureDirectory()

        let target = artifactPath(artifact)
        let tempOut = directory.appendingPathComponent(".\(artifact.filename).\(UUID().uuidString).tmp")
        defer { try? fm.removeItem(at: tempOut) }

        try gunzipFile(from: gzPartialURL, to: tempOut, checkCancellation: checkCancellation)
        try checkCancellation()

        if fm.fileExists(atPath: target.path) {
            _ = try fm.replaceItemAt(target, withItemAt: tempOut)
        } else {
            try fm.moveItem(at: tempOut, to: target)
        }
        excludeFromBackup(target)
        try? fm.removeItem(at: gzPartialURL)
        try writeReceipt(for: target, artifact: artifact)
    }

    /// Registers an already-uncompressed local file (used in offline tests/dev setups).
    func installPrebuiltArtifact(at rawURL: URL, artifact: TinyASRArtifact) throws {
        let fm = FileManager.default
        try ensureDirectory()
        let target = artifactPath(artifact)
        if rawURL.standardizedFileURL != target.standardizedFileURL {
            let tmp = directory.appendingPathComponent(".\(artifact.filename).\(UUID().uuidString).tmp")
            try? fm.removeItem(at: tmp)
            try fm.copyItem(at: rawURL, to: tmp)
            if fm.fileExists(atPath: target.path) {
                _ = try fm.replaceItemAt(target, withItemAt: tmp)
            } else {
                try fm.moveItem(at: tmp, to: target)
            }
        }
        excludeFromBackup(target)
        try writeReceipt(for: target, artifact: artifact)
    }

    private func gunzipFile(from src: URL, to dst: URL, checkCancellation: () throws -> Void) throws {
        guard let gz = src.path.withCString({ p in "rb".withCString { m in gzopen(p, m) } }) else {
            throw failure("Could not open compressed draft model archive.")
        }
        defer { _ = gzclose(gz) }

        FileManager.default.createFile(atPath: dst.path, contents: nil)
        let outHandle = try FileHandle(forWritingTo: dst)
        defer { try? outHandle.close() }

        let bufSize = 256 * 1024
        var buffer = [UInt8](repeating: 0, count: bufSize)
        while true {
            try checkCancellation()
            let readCount = buffer.withUnsafeMutableBytes { raw -> Int32 in
                gzread(gz, raw.baseAddress, UInt32(bufSize))
            }
            if readCount < 0 {
                throw failure("Could not decompress draft model archive.")
            }
            if readCount == 0 {
                break
            }
            try outHandle.write(contentsOf: Data(bytes: buffer, count: Int(readCount)))
        }
        try outHandle.synchronize()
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

    private func writeReceipt(for target: URL, artifact: TinyASRArtifact) throws {
        let attrs = try FileManager.default.attributesOfItem(atPath: target.path)
        let modified = (attrs[.modificationDate] as! Date).timeIntervalSince1970
        let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
        let receipt: [String: Any] = [
            "compressedSHA256": artifact.compressedSHA256,
            "uncompressedBytes": size,
            "modified": modified
        ]
        let rURL = receiptPath(artifact)
        try JSONSerialization.data(withJSONObject: receipt).write(to: rURL, options: .atomic)
        excludeFromBackup(rURL)
    }

    private func excludeFromBackup(_ url: URL) {
        var mutable = url
        var vals = URLResourceValues()
        vals.isExcludedFromBackup = true
        try? mutable.setResourceValues(vals)
    }

    private func failure(_ message: String) -> NSError {
        NSError(domain: "PodcastStudio.TinyASR", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}
