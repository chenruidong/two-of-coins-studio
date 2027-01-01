import AVFoundation
import Foundation
import UIKit

/// Native iOS/iPadOS microphone recorder producing 48 kHz 16-bit PCM WAV files directly inside
/// the active project's LocalMediaVault. Defaults to built-in 2-channel stereo capture (using
/// AVAudioSession's `.stereo` polar pattern when available, with automatic fallback to mono),
/// emitting live 15 Hz dual-channel L/R metering updates.
final class iPadAudioRecorder: NSObject, AVAudioRecorderDelegate {
    enum State: String {
        case idle
        case recording
        case paused
    }

    enum CaptureMode: String {
        case stereo
        case mono
    }

    var eventHandler: ((String, [String: Any]) -> Void)?

    private var recorder: AVAudioRecorder?
    private var outputURL: URL?
    private var activeProjectKey: String?
    private var activeCaptureMode: CaptureMode = .stereo
    private var activeChannels: Int = 2
    private var activeStereoPattern: Bool = false
    private var activeDataSourceName: String = ""
    private var activeSplitStereoOnStop: Bool = true
    private var meterTimer: Timer?
    private var interruptionObserver: NSObjectProtocol?
    private var routeObserver: NSObjectProtocol?
    private(set) var state: State = .idle

    var isActive: Bool { state != .idle }
    var currentChannels: Int { activeChannels }
    var currentFileURL: URL? { outputURL }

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

    func start(
        projectKey: String,
        preferredName: String? = nil,
        captureMode: CaptureMode = .stereo,
        splitStereoOnStop: Bool = true,
        outputURLOverride: URL? = nil,
        completion: @escaping ([String: Any]?, Error?) -> Void
    ) {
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
                    self.beginRecordingLocked(
                        projectKey: projectKey,
                        preferredName: preferredName,
                        captureMode: captureMode,
                        splitStereoOnStop: splitStereoOnStop,
                        outputURLOverride: outputURLOverride,
                        completion: completion
                    )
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
            let recordedChannels = self.activeChannels
            let splitStereo = self.activeSplitStereoOnStop
            let deviceLabel = CloudSyncManager.deviceName
            self.stopMeterTimer()
            rec.stop()
            self.recorder = nil
            self.outputURL = nil
            self.activeProjectKey = nil
            self.state = .idle
            UIApplication.shared.isIdleTimerDisabled = false
            self.restorePlaybackAudioSession()
            self.emit("recordingStatus", [
                "state": "idle",
                "elapsed": elapsed,
                "level": 0.0,
                "peak": 0.0,
                "levelLeft": 0.0,
                "levelRight": 0.0,
                "peakLeft": 0.0,
                "peakRight": 0.0,
                "channels": recordedChannels,
                "stereoActive": recordedChannels >= 2
            ])

            guard elapsed >= 0.08, FileManager.default.fileExists(atPath: fileURL.path) else {
                try? FileManager.default.removeItem(at: fileURL)
                completion(nil, StudioError.message("Recording was too short. Try speaking for at least a moment before stopping."))
                return
            }

            // Exclude newly recorded WAV from iCloud Backup
            var mutableURL = fileURL
            var vals = URLResourceValues()
            vals.isExcludedFromBackup = true
            try? mutableURL.setResourceValues(vals)

            // Companion iPhone mode skips heavy peak inspection so transfer to iPad starts immediately
            if !splitStereo {
                DispatchQueue.main.async {
                    completion([
                        "fileURL": fileURL.path,
                        "fileName": fileURL.lastPathComponent,
                        "duration": elapsed,
                        "channels": recordedChannels,
                        "stereoActive": recordedChannels >= 2,
                        "projectKey": pKey,
                        "deviceName": deviceLabel
                    ], nil)
                }
                return
            }

            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    var sources: [[String: Any]]
                    if recordedChannels >= 2 {
                        let baseDisplay = fileURL.deletingPathExtension().lastPathComponent
                        var pair = try AudioEngine.inspectSplitStereo(url: fileURL, displayName: baseDisplay) { progress in
                            self.emit("importProgress", ["name": fileURL.lastPathComponent, "progress": progress])
                        }
                        for i in pair.indices {
                            if let sid = pair[i]["id"] as? String {
                                try? LocalMediaVault.recordLocalSource(sourceId: sid, localURL: fileURL, projectKey: pKey)
                            }
                            pair[i]["localCopyCached"] = true
                            pair[i]["recordedOnDevice"] = deviceLabel
                        }
                        sources = pair
                    } else {
                        var single = try AudioEngine.inspect(url: fileURL) { progress in
                            self.emit("importProgress", ["name": fileURL.lastPathComponent, "progress": progress])
                        }
                        if let sid = single["id"] as? String {
                            try? LocalMediaVault.recordLocalSource(sourceId: sid, localURL: fileURL, projectKey: pKey)
                        }
                        single["localCopyCached"] = true
                        single["recordedOnDevice"] = deviceLabel
                        sources = [single]
                    }

                    let duration = (sources.first?["duration"] as? NSNumber)?.doubleValue ?? elapsed
                    var result: [String: Any] = [
                        "sources": sources,
                        "fileURL": fileURL.path,
                        "duration": duration,
                        "channels": recordedChannels,
                        "stereoActive": recordedChannels >= 2,
                        "fileName": fileURL.lastPathComponent,
                        "projectKey": pKey,
                        "deviceName": deviceLabel
                    ]
                    if let first = sources.first {
                        result["source"] = first
                    }
                    DispatchQueue.main.async {
                        completion(result, nil)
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
            emit("recordingStatus", [
                "state": "idle",
                "elapsed": 0.0,
                "level": 0.0,
                "peak": 0.0,
                "levelLeft": 0.0,
                "levelRight": 0.0,
                "peakLeft": 0.0,
                "peakRight": 0.0,
                "channels": activeChannels,
                "stereoActive": activeChannels >= 2
            ])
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

    private func currentStereoOrientation() -> AVAudioSession.StereoOrientation {
        let iface: UIInterfaceOrientation? = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first(where: { $0.activationState == .foregroundActive })?.interfaceOrientation
            ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first?.interfaceOrientation
        switch iface {
        case .landscapeLeft: return .landscapeLeft
        case .landscapeRight: return .landscapeRight
        case .portraitUpsideDown: return .portraitUpsideDown
        case .portrait: return .portrait
        default: return .landscapeRight
        }
    }

    /// Configures AVAudioSession for 2-channel stereo built-in mic capture when requested and supported,
    /// returning the actual channel count and whether `.stereo` polar beamforming was activated.
    private func configureAudioSession(for captureMode: CaptureMode) throws -> (channels: Int, stereoPattern: Bool, sourceName: String) {
        let session = AVAudioSession.sharedInstance()
        // Do NOT pass `.allowBluetooth` (HFP mono) when stereo is requested, or iOS may route to 16 kHz mono Bluetooth.
        let options: AVAudioSession.CategoryOptions = captureMode == .stereo
            ? [.defaultToSpeaker, .allowBluetoothA2DP]
            : [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP]
        try session.setCategory(.playAndRecord, mode: .default, options: options)
        try session.setPreferredSampleRate(48_000)
        try session.setActive(true)

        var stereoPatternApplied = false
        var chosenSourceName = ""

        if captureMode == .stereo {
            let currentInput = session.currentRoute.inputs.first
            let isBuiltIn = currentInput == nil || currentInput?.portType == .builtInMic
            if isBuiltIn,
               let builtIn = session.availableInputs?.first(where: { $0.portType == .builtInMic }) ?? currentInput {
                try? session.setPreferredInput(builtIn)
                if let sources = builtIn.dataSources, !sources.isEmpty {
                    let preferredOrder: [AVAudioSession.Orientation] = [.front, .bottom, .back, .top]
                    var stereoSource: AVAudioSessionDataSourceDescription?
                    for orient in preferredOrder {
                        if let hit = sources.first(where: {
                            $0.orientation == orient && ($0.supportedPolarPatterns?.contains(.stereo) == true)
                        }) {
                            stereoSource = hit
                            break
                        }
                    }
                    if stereoSource == nil {
                        stereoSource = sources.first(where: { $0.supportedPolarPatterns?.contains(.stereo) == true })
                    }
                    if let ds = stereoSource {
                        do {
                            try ds.setPreferredPolarPattern(.stereo)
                            try builtIn.setPreferredDataSource(ds)
                            try? session.setPreferredInputOrientation(currentStereoOrientation())
                            stereoPatternApplied = true
                            chosenSourceName = ds.dataSourceName
                        } catch {
                            stereoPatternApplied = false
                        }
                    }
                }
            }
            try? session.setPreferredInputNumberOfChannels(2)
            let actual = (stereoPatternApplied || session.inputNumberOfChannels >= 2 || session.maximumInputNumberOfChannels >= 2) ? 2 : 1
            return (actual, stereoPatternApplied, chosenSourceName)
        } else {
            // Explicit mono request: reset polar pattern to omnidirectional if available
            if let builtIn = session.availableInputs?.first(where: { $0.portType == .builtInMic }),
               let ds = builtIn.selectedDataSource,
               ds.supportedPolarPatterns?.contains(.omnidirectional) == true {
                try? ds.setPreferredPolarPattern(.omnidirectional)
            }
            try? session.setPreferredInputNumberOfChannels(1)
            return (1, false, "")
        }
    }

    private func beginRecordingLocked(
        projectKey: String,
        preferredName: String?,
        captureMode: CaptureMode,
        splitStereoOnStop: Bool,
        outputURLOverride: URL?,
        completion: @escaping ([String: Any]?, Error?) -> Void
    ) {
        do {
            let configured = try configureAudioSession(for: captureMode)
            let fileURL: URL
            if let override = outputURLOverride {
                try FileManager.default.createDirectory(at: override.deletingLastPathComponent(), withIntermediateDirectories: true)
                fileURL = override
            } else {
                fileURL = try LocalMediaVault.allocateRecordingURL(projectKey: projectKey, preferredStem: preferredName)
            }

            func makeRecorder(channels: Int) throws -> AVAudioRecorder {
                let settings: [String: Any] = [
                    AVFormatIDKey: Int(kAudioFormatLinearPCM),
                    AVSampleRateKey: 48_000.0,
                    AVNumberOfChannelsKey: channels,
                    AVLinearPCMBitDepthKey: 16,
                    AVLinearPCMIsBigEndianKey: false,
                    AVLinearPCMIsFloatKey: false,
                    AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue
                ]
                return try AVAudioRecorder(url: fileURL, settings: settings)
            }

            var targetChannels = configured.channels
            var rec: AVAudioRecorder?
            if targetChannels >= 2 {
                if let stereoRec = try? makeRecorder(channels: 2), stereoRec.prepareToRecord(), stereoRec.record() {
                    rec = stereoRec
                } else {
                    try? FileManager.default.removeItem(at: fileURL)
                    targetChannels = 1
                }
            }
            if rec == nil {
                let monoRec = try makeRecorder(channels: 1)
                guard monoRec.prepareToRecord(), monoRec.record() else {
                    try? FileManager.default.removeItem(at: fileURL)
                    restorePlaybackAudioSession()
                    completion(nil, StudioError.message("Could not start microphone recording. Check that no other app is exclusively using the microphone."))
                    return
                }
                rec = monoRec
                targetChannels = 1
            }

            guard let activeRec = rec else {
                restorePlaybackAudioSession()
                completion(nil, StudioError.message("Could not start microphone recording."))
                return
            }

            activeRec.delegate = self
            activeRec.isMeteringEnabled = true

            self.recorder = activeRec
            self.outputURL = fileURL
            self.activeProjectKey = projectKey
            self.activeCaptureMode = captureMode
            self.activeChannels = targetChannels
            self.activeStereoPattern = configured.stereoPattern && targetChannels >= 2
            self.activeDataSourceName = configured.sourceName
            self.activeSplitStereoOnStop = splitStereoOnStop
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
        let linear = Double((decibels + 60.0) / 60.0)
        return max(0.0, min(1.0, pow(linear, 1.35)))
    }

    private func currentInputName() -> String {
        let session = AVAudioSession.sharedInstance()
        let base: String
        if let port = session.currentRoute.inputs.first?.portName, !port.isEmpty {
            base = port
        } else {
            base = UIDevice.current.userInterfaceIdiom == .phone ? "iPhone Microphone" : "iPad Microphone"
        }
        if activeChannels >= 2 {
            if !activeDataSourceName.isEmpty {
                return "\(base) · \(activeDataSourceName) (Stereo)"
            }
            return "\(base) (Stereo)"
        }
        return base
    }

    private func currentStatusPayload() -> [String: Any] {
        guard let rec = recorder else {
            return [
                "state": state.rawValue,
                "elapsed": 0.0,
                "level": 0.0,
                "peak": 0.0,
                "levelLeft": 0.0,
                "levelRight": 0.0,
                "peakLeft": 0.0,
                "peakRight": 0.0,
                "channels": activeChannels,
                "stereoActive": activeChannels >= 2,
                "captureMode": activeCaptureMode.rawValue,
                "inputName": currentInputName()
            ]
        }
        let levelLeft: Double
        let peakLeft: Double
        let levelRight: Double
        let peakRight: Double
        if state == .recording {
            rec.updateMeters()
            levelLeft = normalizedMeter(decibels: rec.averagePower(forChannel: 0))
            peakLeft = normalizedMeter(decibels: rec.peakPower(forChannel: 0))
            if activeChannels >= 2 {
                levelRight = normalizedMeter(decibels: rec.averagePower(forChannel: 1))
                peakRight = normalizedMeter(decibels: rec.peakPower(forChannel: 1))
            } else {
                levelRight = levelLeft
                peakRight = peakLeft
            }
        } else {
            levelLeft = 0.0
            peakLeft = 0.0
            levelRight = 0.0
            peakRight = 0.0
        }
        return [
            "state": state.rawValue,
            "elapsed": rec.currentTime,
            "level": max(levelLeft, levelRight),
            "peak": max(peakLeft, peakRight),
            "levelLeft": levelLeft,
            "levelRight": levelRight,
            "peakLeft": peakLeft,
            "peakRight": peakRight,
            "channels": activeChannels,
            "stereoActive": activeChannels >= 2,
            "stereoPattern": activeStereoPattern,
            "captureMode": activeCaptureMode.rawValue,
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
