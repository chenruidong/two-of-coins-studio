import AVFoundation
import Foundation
import UIKit

/// Native iPadOS microphone recorder producing 48 kHz 16-bit mono PCM WAV files directly inside
/// the active project's LocalMediaVault, emitting live 15 Hz metering/timer updates over the JS bridge.
final class iPadAudioRecorder: NSObject, AVAudioRecorderDelegate {
    enum State: String {
        case idle
        case recording
        case paused
    }

    var eventHandler: ((String, [String: Any]) -> Void)?

    private var recorder: AVAudioRecorder?
    private var outputURL: URL?
    private var activeProjectKey: String?
    private var meterTimer: Timer?
    private var interruptionObserver: NSObjectProtocol?
    private var routeObserver: NSObjectProtocol?
    private(set) var state: State = .idle

    var isActive: Bool { state != .idle }

    override init() {
        super.init()
        let center = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()
        interruptionObserver = center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: session,
            queue: .main
        ) { [weak self] note in
            self?.handleInterruption(note)
        }
        routeObserver = center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: session,
            queue: .main
        ) { [weak self] _ in
            guard let self, self.isActive else { return }
            self.emitMeterTick()
        }
    }

    deinit {
        if let obs = interruptionObserver { NotificationCenter.default.removeObserver(obs) }
        if let obs = routeObserver { NotificationCenter.default.removeObserver(obs) }
        stopMeterTimer()
        if isActive {
            recorder?.stop()
            UIApplication.shared.isIdleTimerDisabled = false
        }
    }

    func start(projectKey: String, preferredName: String? = nil, completion: @escaping ([String: Any]?, Error?) -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard self.state == .idle else {
                completion(nil, StudioError.message("A recording is already in progress."))
                return
            }
            self.requestMicrophonePermission { granted in
                DispatchQueue.main.async {
                    guard granted else {
                        completion(nil, StudioError.message("Microphone access is off. Enable Microphone for Two Of Coins Studio in iPad Settings."))
                        return
                    }
                    self.beginRecordingLocked(projectKey: projectKey, preferredName: preferredName, completion: completion)
                }
            }
        }
    }

    func pause() throws -> [String: Any] {
        guard state == .recording, let rec = recorder else {
            throw StudioError.message("No active recording to pause.")
        }
        rec.pause()
        state = .paused
        let payload = currentStatusPayload()
        emit("recordingStatus", payload)
        return payload
    }

    func resume() throws -> [String: Any] {
        guard state == .paused, let rec = recorder else {
            throw StudioError.message("No paused recording to resume.")
        }
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(true)
        guard rec.record() else {
            throw StudioError.message("Could not resume microphone recording.")
        }
        state = .recording
        let payload = currentStatusPayload()
        emit("recordingStatus", payload)
        return payload
    }

    func stop(completion: @escaping ([String: Any]?, Error?) -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard self.state != .idle, let rec = self.recorder, let fileURL = self.outputURL, let pKey = self.activeProjectKey else {
                completion(nil, StudioError.message("No recording is in progress."))
                return
            }
            let elapsed = rec.currentTime
            self.stopMeterTimer()
            rec.stop()
            self.recorder = nil
            self.outputURL = nil
            self.activeProjectKey = nil
            self.state = .idle
            UIApplication.shared.isIdleTimerDisabled = false
            self.restorePlaybackAudioSession()
            self.emit("recordingStatus", ["state": "idle", "elapsed": elapsed, "level": 0.0, "peak": 0.0])

            guard elapsed >= 0.08, FileManager.default.fileExists(atPath: fileURL.path) else {
                try? FileManager.default.removeItem(at: fileURL)
                completion(nil, StudioError.message("Recording was too short. Try speaking for at least a moment before stopping."))
                return
            }

            // Exclude newly recorded WAV from iCloud Backup and inspect waveform peaks off main thread
            var mutableURL = fileURL
            var vals = URLResourceValues()
            vals.isExcludedFromBackup = true
            try? mutableURL.setResourceValues(vals)

            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    var source = try AudioEngine.inspect(url: fileURL) { progress in
                        self.emit("importProgress", ["name": fileURL.lastPathComponent, "progress": progress])
                    }
                    if let sid = source["id"] as? String {
                        try? LocalMediaVault.recordLocalSource(sourceId: sid, localURL: fileURL, projectKey: pKey)
                    }
                    source["localCopyCached"] = true
                    source["recordedOnDevice"] = CloudSyncManager.deviceName
                    let duration = (source["duration"] as? NSNumber)?.doubleValue ?? elapsed
                    DispatchQueue.main.async {
                        completion([
                            "source": source,
                            "duration": duration,
                            "fileName": fileURL.lastPathComponent,
                            "projectKey": pKey
                        ], nil)
                    }
                } catch {
                    DispatchQueue.main.async { completion(nil, error) }
                }
            }
        }
    }

    func cancel() -> [String: Any] {
        let wasActive = state != .idle
        let fileURL = outputURL
        stopMeterTimer()
        recorder?.stop()
        recorder = nil
        outputURL = nil
        activeProjectKey = nil
        state = .idle
        UIApplication.shared.isIdleTimerDisabled = false
        if let fileURL {
            try? FileManager.default.removeItem(at: fileURL)
        }
        if wasActive {
            restorePlaybackAudioSession()
            emit("recordingStatus", ["state": "idle", "elapsed": 0.0, "level": 0.0, "peak": 0.0])
        }
        return ["cancelled": true]
    }

    // MARK: - AVAudioRecorderDelegate

    func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.recorder === recorder else { return }
            _ = self.cancel()
            self.emit("error", ["message": error?.localizedDescription ?? "Recording stopped due to an audio error."])
        }
    }

    // MARK: - Private

    private func requestMicrophonePermission(_ completion: @escaping (Bool) -> Void) {
        if #available(iOS 17.0, *) {
            switch AVAudioApplication.shared.recordPermission {
            case .granted:
                completion(true)
            case .denied:
                completion(false)
            case .undetermined:
                AVAudioApplication.requestRecordPermission { granted in
                    completion(granted)
                }
            @unknown default:
                completion(false)
            }
        } else {
            let session = AVAudioSession.sharedInstance()
            switch session.recordPermission {
            case .granted:
                completion(true)
            case .denied:
                completion(false)
            case .undetermined:
                session.requestRecordPermission { granted in
                    completion(granted)
                }
            @unknown default:
                completion(false)
            }
        }
    }

    private func beginRecordingLocked(
        projectKey: String,
        preferredName: String?,
        completion: @escaping ([String: Any]?, Error?) -> Void
    ) {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(
                .playAndRecord,
                mode: .default,
                options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP]
            )
            try session.setPreferredSampleRate(48_000)
            try session.setActive(true)

            let fileURL = try LocalMediaVault.allocateRecordingURL(projectKey: projectKey, preferredStem: preferredName)
            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatLinearPCM),
                AVSampleRateKey: 48_000.0,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsBigEndianKey: false,
                AVLinearPCMIsFloatKey: false,
                AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue
            ]

            let rec = try AVAudioRecorder(url: fileURL, settings: settings)
            rec.delegate = self
            rec.isMeteringEnabled = true
            guard rec.prepareToRecord(), rec.record() else {
                try? FileManager.default.removeItem(at: fileURL)
                restorePlaybackAudioSession()
                completion(nil, StudioError.message("Could not start microphone recording. Check that no other app is exclusively using the microphone."))
                return
            }

            self.recorder = rec
            self.outputURL = fileURL
            self.activeProjectKey = projectKey
            self.state = .recording
            UIApplication.shared.isIdleTimerDisabled = true
            startMeterTimer()

            let payload = currentStatusPayload()
            emit("recordingStatus", payload)
            completion(payload, nil)
        } catch {
            restorePlaybackAudioSession()
            completion(nil, error)
        }
    }

    private func startMeterTimer() {
        stopMeterTimer()
        let timer = Timer(timeInterval: 1.0 / 15.0, repeats: true) { [weak self] _ in
            self?.emitMeterTick()
        }
        RunLoop.main.add(timer, forMode: .common)
        meterTimer = timer
    }

    private func stopMeterTimer() {
        meterTimer?.invalidate()
        meterTimer = nil
    }

    private func emitMeterTick() {
        guard state != .idle else { return }
        emit("recordingStatus", currentStatusPayload())
    }

    private func normalizedMeter(decibels: Float) -> Double {
        if !decibels.isFinite || decibels <= -60.0 { return 0.0 }
        if decibels >= 0.0 { return 1.0 }
        // Perceptually smooth meter curve from -60 dBFS to 0 dBFS
        let linear = Double((decibels + 60.0) / 60.0)
        return max(0.0, min(1.0, pow(linear, 1.35)))
    }

    private func currentInputName() -> String {
        let session = AVAudioSession.sharedInstance()
        if let port = session.currentRoute.inputs.first?.portName, !port.isEmpty {
            return port
        }
        return "iPad Microphone"
    }

    private func currentStatusPayload() -> [String: Any] {
        guard let rec = recorder else {
            return ["state": state.rawValue, "elapsed": 0.0, "level": 0.0, "peak": 0.0, "inputName": currentInputName()]
        }
        let level: Double
        let peak: Double
        if state == .recording {
            rec.updateMeters()
            level = normalizedMeter(decibels: rec.averagePower(forChannel: 0))
            peak = normalizedMeter(decibels: rec.peakPower(forChannel: 0))
        } else {
            level = 0.0
            peak = 0.0
        }
        return [
            "state": state.rawValue,
            "elapsed": rec.currentTime,
            "level": level,
            "peak": peak,
            "inputName": currentInputName(),
            "fileName": outputURL?.lastPathComponent ?? ""
        ]
    }

    private func handleInterruption(_ notification: Notification) {
        guard isActive,
              let info = notification.userInfo,
              let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: rawType) else { return }
        if type == .began && state == .recording {
            recorder?.pause()
            state = .paused
            emit("recordingStatus", currentStatusPayload())
        }
    }

    private func restorePlaybackAudioSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .spokenAudio, options: [.allowAirPlay])
        try? session.setActive(true)
    }

    private func emit(_ name: String, _ payload: [String: Any]) {
        eventHandler?(name, payload)
    }
}
