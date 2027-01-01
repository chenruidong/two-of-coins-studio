import UIKit
import MultipeerConnectivity

/// Focused native iPhone Stereo Room Recorder companion UI.
/// Can be remotely triggered by a paired iPad Studio host over local Wi-Fi (automatically
/// transferring its stereo 48 kHz WAV into the iPad project for 4-track room sync), OR used
/// standalone on iPhone with one-tap AirDrop / Files sharing.
final class iPhoneCompanionViewController: UIViewController {
    private let recorder = iPadAudioRecorder()
    private let roomSession = RoomMicSessionManager(role: .companion)

    private var currentTakeId = ""
    private var pairedHostName: String?
    private var lastMeterSentAt: TimeInterval = 0
    private var savedRecordings: [URL] = []

    // Theme colors matching Two Of Coins Studio
    private let bgColor = UIColor(red: 0.125, green: 0.133, blue: 0.141, alpha: 1)
    private let cardColor = UIColor(red: 0.165, green: 0.184, blue: 0.200, alpha: 1)
    private let borderColor = UIColor(red: 0.255, green: 0.298, blue: 0.329, alpha: 1)
    private let cyanColor = UIColor(red: 0.431, green: 0.784, blue: 0.839, alpha: 1)
    private let greenColor = UIColor(red: 0.400, green: 0.835, blue: 0.620, alpha: 1)
    private let redColor = UIColor(red: 0.900, green: 0.280, blue: 0.330, alpha: 1)
    private let amberColor = UIColor(red: 0.950, green: 0.730, blue: 0.340, alpha: 1)

    // UI elements
    private let titleLabel = UILabel()
    private let pairingPill = UIButton(type: .system)
    private let modeSegment = UISegmentedControl(items: [
        StudioLanguage.text("Stereo (2ch L/R)"),
        StudioLanguage.text("Mono (1ch)")
    ])
    private let inputLabel = UILabel()
    private let timerLabel = UILabel()
    private let statusLabel = UILabel()
    private let leftMeterFill = UIView()
    private let rightMeterFill = UIView()
    private var leftMeterWidth: NSLayoutConstraint!
    private var rightMeterWidth: NSLayoutConstraint!
    private let leftMeterTrack = UIView()
    private let rightMeterTrack = UIView()
    private let transferProgress = UIProgressView(progressViewStyle: .default)
    private let recordButton = UIButton(type: .system)
    private let pauseButton = UIButton(type: .system)
    private let cancelButton = UIButton(type: .system)
    private let recordingsTable = UITableView(frame: .zero, style: .plain)

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    private var recordingsDirectory: URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return docs.appendingPathComponent("RoomRecordings", isDirectory: true)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = bgColor
        setupUI()
        wireCallbacks()
        reloadSavedRecordings()
        roomSession.startDiscovery()
        updatePairingUI(state: .notConnected)
    }

    deinit {
        if recorder.isActive { _ = recorder.cancel() }
        roomSession.stopAll()
    }

    // MARK: - UI Setup

    private func setupUI() {
        let safe = view.safeAreaLayoutGuide

        titleLabel.text = StudioLanguage.text("Two Of Coins · Room Mic")
        titleLabel.font = .systemFont(ofSize: 18, weight: .semibold)
        titleLabel.textColor = .white
        titleLabel.translatesAutoresizingMaskIntoConstraints = false

        pairingPill.titleLabel?.font = .systemFont(ofSize: 12, weight: .semibold)
        pairingPill.layer.cornerRadius = 14
        pairingPill.layer.borderWidth = 1
        pairingPill.contentEdgeInsets = UIEdgeInsets(top: 5, left: 12, bottom: 5, right: 12)
        pairingPill.addTarget(self, action: #selector(togglePairingTapped), for: .touchUpInside)
        pairingPill.translatesAutoresizingMaskIntoConstraints = false

        let headerStack = UIStackView(arrangedSubviews: [titleLabel, pairingPill])
        headerStack.axis = .horizontal
        headerStack.alignment = .center
        headerStack.distribution = .equalSpacing
        headerStack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(headerStack)

        // Mode card
        let card = UIView()
        card.backgroundColor = cardColor
        card.layer.cornerRadius = 14
        card.layer.borderWidth = 1
        card.layer.borderColor = borderColor.cgColor
        card.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(card)

        modeSegment.selectedSegmentIndex = 0
        modeSegment.selectedSegmentTintColor = cyanColor.withAlphaComponent(0.28)
        modeSegment.setTitleTextAttributes([.foregroundColor: UIColor.lightGray, .font: UIFont.systemFont(ofSize: 13, weight: .medium)], for: .normal)
        modeSegment.setTitleTextAttributes([.foregroundColor: UIColor.white, .font: UIFont.systemFont(ofSize: 13, weight: .semibold)], for: .selected)
        modeSegment.translatesAutoresizingMaskIntoConstraints = false

        inputLabel.text = StudioLanguage.text("Built-in Stereo Mic · 48 kHz WAV")
        inputLabel.font = .systemFont(ofSize: 12)
        inputLabel.textColor = UIColor(white: 0.72, alpha: 1)
        inputLabel.textAlignment = .center
        inputLabel.translatesAutoresizingMaskIntoConstraints = false

        timerLabel.text = "00:00.0"
        timerLabel.font = .monospacedDigitSystemFont(ofSize: 44, weight: .semibold)
        timerLabel.textColor = .white
        timerLabel.textAlignment = .center
        timerLabel.translatesAutoresizingMaskIntoConstraints = false

        statusLabel.text = StudioLanguage.text("Waiting for iPad or tap Record standalone")
        statusLabel.font = .systemFont(ofSize: 13)
        statusLabel.textColor = UIColor(white: 0.78, alpha: 1)
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 2
        statusLabel.translatesAutoresizingMaskIntoConstraints = false

        // Dual L/R meters
        let leftRow = makeMeterRow(label: "L", track: leftMeterTrack, fill: leftMeterFill, widthConstraint: &leftMeterWidth)
        let rightRow = makeMeterRow(label: "R", track: rightMeterTrack, fill: rightMeterFill, widthConstraint: &rightMeterWidth)

        transferProgress.isHidden = true
        transferProgress.trackTintColor = UIColor(white: 0.25, alpha: 1)
        transferProgress.progressTintColor = cyanColor
        transferProgress.translatesAutoresizingMaskIntoConstraints = false

        // Controls
        recordButton.setTitle(StudioLanguage.text("● Record Stereo"), for: .normal)
        recordButton.setTitleColor(.white, for: .normal)
        recordButton.titleLabel?.font = .systemFont(ofSize: 17, weight: .semibold)
        recordButton.backgroundColor = redColor
        recordButton.layer.cornerRadius = 26
        recordButton.addTarget(self, action: #selector(recordOrStopTapped), for: .touchUpInside)
        recordButton.translatesAutoresizingMaskIntoConstraints = false

        pauseButton.setTitle(StudioLanguage.text("Pause"), for: .normal)
        pauseButton.setTitleColor(.white, for: .normal)
        pauseButton.titleLabel?.font = .systemFont(ofSize: 14, weight: .medium)
        pauseButton.backgroundColor = UIColor(white: 0.24, alpha: 1)
        pauseButton.layer.cornerRadius = 18
        pauseButton.isHidden = true
        pauseButton.addTarget(self, action: #selector(pauseResumeTapped), for: .touchUpInside)
        pauseButton.translatesAutoresizingMaskIntoConstraints = false

        cancelButton.setTitle(StudioLanguage.text("Cancel"), for: .normal)
        cancelButton.setTitleColor(UIColor(red: 1, green: 0.72, blue: 0.74, alpha: 1), for: .normal)
        cancelButton.titleLabel?.font = .systemFont(ofSize: 14, weight: .medium)
        cancelButton.backgroundColor = UIColor(red: 0.28, green: 0.16, blue: 0.18, alpha: 1)
        cancelButton.layer.cornerRadius = 18
        cancelButton.isHidden = true
        cancelButton.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
        cancelButton.translatesAutoresizingMaskIntoConstraints = false

        let subControls = UIStackView(arrangedSubviews: [pauseButton, cancelButton])
        subControls.axis = .horizontal
        subControls.spacing = 12
        subControls.distribution = .fillEqually
        subControls.translatesAutoresizingMaskIntoConstraints = false

        let cardStack = UIStackView(arrangedSubviews: [
            modeSegment, inputLabel, timerLabel, statusLabel, leftRow, rightRow, transferProgress, recordButton, subControls
        ])
        cardStack.axis = .vertical
        cardStack.spacing = 12
        cardStack.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(cardStack)

        // Saved recordings list
        let listHeader = UILabel()
        listHeader.text = StudioLanguage.text("Saved Room Recordings")
        listHeader.font = .systemFont(ofSize: 13, weight: .semibold)
        listHeader.textColor = UIColor(white: 0.72, alpha: 1)
        listHeader.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(listHeader)

        recordingsTable.backgroundColor = .clear
        recordingsTable.separatorColor = borderColor.withAlphaComponent(0.5)
        recordingsTable.dataSource = self
        recordingsTable.delegate = self
        recordingsTable.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(recordingsTable)

        NSLayoutConstraint.activate([
            headerStack.topAnchor.constraint(equalTo: safe.topAnchor, constant: 12),
            headerStack.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 16),
            headerStack.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -16),

            card.topAnchor.constraint(equalTo: headerStack.bottomAnchor, constant: 14),
            card.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 16),
            card.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -16),

            cardStack.topAnchor.constraint(equalTo: card.topAnchor, constant: 16),
            cardStack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 16),
            cardStack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -16),
            cardStack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -16),

            recordButton.heightAnchor.constraint(equalToConstant: 52),
            pauseButton.heightAnchor.constraint(equalToConstant: 38),
            cancelButton.heightAnchor.constraint(equalToConstant: 38),

            listHeader.topAnchor.constraint(equalTo: card.bottomAnchor, constant: 16),
            listHeader.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 18),
            listHeader.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -18),

            recordingsTable.topAnchor.constraint(equalTo: listHeader.bottomAnchor, constant: 6),
            recordingsTable.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 12),
            recordingsTable.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -12),
            recordingsTable.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -8)
        ])
    }

    private func makeMeterRow(
        label: String,
        track: UIView,
        fill: UIView,
        widthConstraint: inout NSLayoutConstraint!
    ) -> UIView {
        let lbl = UILabel()
        lbl.text = label
        lbl.font = .monospacedSystemFont(ofSize: 12, weight: .bold)
        lbl.textColor = cyanColor
        lbl.widthAnchor.constraint(equalToConstant: 18).isActive = true

        track.backgroundColor = UIColor(white: 0.12, alpha: 1)
        track.layer.cornerRadius = 5
        track.clipsToBounds = true
        track.translatesAutoresizingMaskIntoConstraints = false
        track.heightAnchor.constraint(equalToConstant: 10).isActive = true

        fill.backgroundColor = greenColor
        fill.layer.cornerRadius = 5
        fill.translatesAutoresizingMaskIntoConstraints = false
        track.addSubview(fill)
        widthConstraint = fill.widthAnchor.constraint(equalToConstant: 0)
        NSLayoutConstraint.activate([
            fill.leadingAnchor.constraint(equalTo: track.leadingAnchor),
            fill.topAnchor.constraint(equalTo: track.topAnchor),
            fill.bottomAnchor.constraint(equalTo: track.bottomAnchor),
            widthConstraint
        ])

        let row = UIStackView(arrangedSubviews: [lbl, track])
        row.axis = .horizontal
        row.alignment = .center
        row.spacing = 8
        return row
    }

    // MARK: - Wiring

    private func wireCallbacks() {
        recorder.eventHandler = { [weak self] name, payload in
            guard let self, name == "recordingStatus" else { return }
            DispatchQueue.main.async {
                self.handleRecorderStatus(payload)
            }
        }

        roomSession.onHostConnectionChanged = { [weak self] hostName, state in
            guard let self else { return }
            self.pairedHostName = (state == .connected) ? hostName : nil
            self.updatePairingUI(state: state)
            if state == .connected {
                self.roomSession.sendCompanionStatus([
                    "state": self.recorder.isActive ? self.recorder.state.rawValue : "ready",
                    "channels": self.selectedCaptureMode == .stereo ? 2 : 1,
                    "stereoActive": self.selectedCaptureMode == .stereo
                ], reliable: true)
            }
        }

        roomSession.onHostCommand = { [weak self] command, payload in
            guard let self else { return }
            let takeId = (payload["takeId"] as? String) ?? UUID().uuidString
            let stereo = (payload["stereo"] as? Bool) ?? true
            switch command {
            case "start":
                self.modeSegment.selectedSegmentIndex = stereo ? 0 : 1
                self.startCapture(takeId: takeId, preferredName: payload["takeName"] as? String, captureMode: stereo ? .stereo : .mono)
            case "pause":
                if self.recorder.state == .recording {
                    _ = try? self.recorder.pause()
                    self.updateControlsUI()
                }
            case "resume":
                if self.recorder.state == .paused {
                    _ = try? self.recorder.resume()
                    self.updateControlsUI()
                }
            case "stop":
                self.stopCapture(sendToHost: true)
            case "cancel":
                _ = self.recorder.cancel()
                self.currentTakeId = ""
                self.updateControlsUI()
                self.statusLabel.text = StudioLanguage.text("Recording cancelled by iPad.")
                self.roomSession.sendCompanionStatus(["state": "ready"], reliable: true)
            default:
                break
            }
        }

        roomSession.onOutgoingTransferProgress = { [weak self] progress, completed, error in
            guard let self else { return }
            if !completed {
                self.transferProgress.isHidden = false
                self.transferProgress.progress = Float(progress)
                self.statusLabel.text = StudioLanguage.text("Sending stereo WAV to iPad… \(Int((progress * 100).rounded()))%")
            } else if let error {
                self.transferProgress.isHidden = true
                self.statusLabel.text = StudioLanguage.text("Transfer failed: \(error.localizedDescription)")
            } else {
                self.transferProgress.isHidden = true
                self.statusLabel.text = StudioLanguage.text("Synced to iPad! Ready for next take.")
            }
        }
    }

    private var selectedCaptureMode: iPadAudioRecorder.CaptureMode {
        modeSegment.selectedSegmentIndex == 0 ? .stereo : .mono
    }

    // MARK: - Actions

    @objc private func togglePairingTapped() {
        if pairedHostName != nil || roomSession.isSearching {
            roomSession.stopDiscovery(disconnect: true)
            pairedHostName = nil
            updatePairingUI(state: .notConnected)
        } else {
            roomSession.startDiscovery()
            updatePairingUI(state: .connecting)
        }
    }

    @objc private func recordOrStopTapped() {
        if recorder.isActive {
            stopCapture(sendToHost: pairedHostName != nil)
        } else {
            startCapture(takeId: UUID().uuidString, preferredName: nil, captureMode: selectedCaptureMode)
        }
    }

    @objc private func pauseResumeTapped() {
        do {
            if recorder.state == .recording {
                _ = try recorder.pause()
            } else if recorder.state == .paused {
                _ = try recorder.resume()
            }
            updateControlsUI()
        } catch {
            statusLabel.text = error.localizedDescription
        }
    }

    @objc private func cancelTapped() {
        _ = recorder.cancel()
        currentTakeId = ""
        updateControlsUI()
        statusLabel.text = StudioLanguage.text("Recording discarded.")
        roomSession.sendCompanionStatus(["state": "ready"], reliable: true)
    }

    private func startCapture(takeId: String, preferredName: String?, captureMode: iPadAudioRecorder.CaptureMode) {
        guard !recorder.isActive else { return }
        currentTakeId = takeId
        modeSegment.isEnabled = false
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.dateFormat = "yyyy-MM-dd HH-mm-ss"
        let stem = preferredName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            ? preferredName!
            : "iPhone Stereo \(fmt.string(from: Date()))"
        let fileURL = recordingsDirectory.appendingPathComponent("\(stem).wav")
        recorder.start(
            projectKey: "iphone_room_mic",
            preferredName: stem,
            captureMode: captureMode,
            splitStereoOnStop: false,
            outputURLOverride: fileURL
        ) { [weak self] payload, error in
            guard let self else { return }
            if let error {
                self.modeSegment.isEnabled = true
                self.statusLabel.text = error.localizedDescription
                self.roomSession.sendCompanionStatus(["state": "error", "error": error.localizedDescription], reliable: true)
                return
            }
            if let payload {
                self.handleRecorderStatus(payload)
            }
            self.updateControlsUI()
            if let host = self.pairedHostName {
                self.statusLabel.text = StudioLanguage.text("Recording synced with \(host)…")
            } else {
                self.statusLabel.text = StudioLanguage.text("Recording standalone stereo WAV…")
            }
        }
    }

    private func stopCapture(sendToHost: Bool) {
        guard recorder.isActive else { return }
        let takeId = currentTakeId.isEmpty ? UUID().uuidString : currentTakeId
        recorder.stop { [weak self] result, error in
            guard let self else { return }
            self.modeSegment.isEnabled = true
            self.updateControlsUI()
            self.reloadSavedRecordings()
            if let error {
                self.statusLabel.text = error.localizedDescription
                self.roomSession.sendCompanionStatus(["state": "error", "error": error.localizedDescription], reliable: true)
                return
            }
            guard let path = result?["fileURL"] as? String else { return }
            let url = URL(fileURLWithPath: path)
            let channels = (result?["channels"] as? Int) ?? 2
            if sendToHost && self.roomSession.hasConnectedCompanion {
                self.statusLabel.text = StudioLanguage.text("Sending stereo WAV to iPad…")
                self.roomSession.sendRecordedAudioToHost(fileURL: url, takeId: takeId, channels: channels)
            } else {
                self.statusLabel.text = StudioLanguage.text("Saved \(url.lastPathComponent). Tap below to AirDrop or share.")
            }
        }
    }

    // MARK: - UI Updates

    private func handleRecorderStatus(_ payload: [String: Any]) {
        let elapsed = (payload["elapsed"] as? NSNumber)?.doubleValue ?? 0
        let l = (payload["levelLeft"] as? NSNumber)?.doubleValue ?? (payload["level"] as? NSNumber)?.doubleValue ?? 0
        let r = (payload["levelRight"] as? NSNumber)?.doubleValue ?? l
        let ch = (payload["channels"] as? NSNumber)?.intValue ?? 2
        let inp = (payload["inputName"] as? String) ?? ""

        let mins = Int(elapsed) / 60
        let secs = Int(elapsed) % 60
        let tenths = Int((elapsed * 10).truncatingRemainder(dividingBy: 10))
        timerLabel.text = String(format: "%02d:%02d.%d", mins, secs, tenths)
        if !inp.isEmpty { inputLabel.text = inp }

        let maxW = max(1, leftMeterTrack.bounds.width)
        leftMeterWidth.constant = maxW * CGFloat(max(0, min(1, l)))
        rightMeterWidth.constant = maxW * CGFloat(max(0, min(1, ch >= 2 ? r : l)))
        leftMeterFill.backgroundColor = l > 0.88 ? redColor : (l > 0.7 ? amberColor : greenColor)
        rightMeterFill.backgroundColor = r > 0.88 ? redColor : (r > 0.7 ? amberColor : greenColor)

        // Stream throttled (~6 Hz) status & L/R meters back to paired iPad
        let now = Date().timeIntervalSinceReferenceDate
        let stateStr = (payload["state"] as? String) ?? "idle"
        if roomSession.hasConnectedCompanion && (now - lastMeterSentAt >= 0.16 || stateStr != "recording") {
            lastMeterSentAt = now
            roomSession.sendCompanionStatus([
                "state": stateStr == "idle" ? "ready" : stateStr,
                "takeId": currentTakeId,
                "elapsed": elapsed,
                "levelLeft": l,
                "levelRight": r,
                "channels": ch,
                "stereoActive": ch >= 2,
                "inputName": inp
            ], reliable: stateStr != "recording")
        }
    }

    private func updateControlsUI() {
        let active = recorder.isActive
        pauseButton.isHidden = !active
        cancelButton.isHidden = !active
        if active {
            recordButton.setTitle(StudioLanguage.text("⏹ Stop"), for: .normal)
            recordButton.backgroundColor = cyanColor
            recordButton.setTitleColor(UIColor(red: 0.03, green: 0.18, blue: 0.21, alpha: 1), for: .normal)
            pauseButton.setTitle(StudioLanguage.text(recorder.state == .paused ? "Resume" : "Pause"), for: .normal)
        } else {
            recordButton.setTitle(StudioLanguage.text(selectedCaptureMode == .stereo ? "● Record Stereo" : "● Record Mono"), for: .normal)
            recordButton.backgroundColor = redColor
            recordButton.setTitleColor(.white, for: .normal)
            timerLabel.text = "00:00.0"
            leftMeterWidth.constant = 0
            rightMeterWidth.constant = 0
        }
    }

    private func updatePairingUI(state: MCSessionState) {
        if let host = pairedHostName, state == .connected {
            pairingPill.setTitle("● \(host)", for: .normal)
            pairingPill.setTitleColor(greenColor, for: .normal)
            pairingPill.backgroundColor = greenColor.withAlphaComponent(0.14)
            pairingPill.layer.borderColor = greenColor.withAlphaComponent(0.6).cgColor
            if !recorder.isActive {
                statusLabel.text = StudioLanguage.text("Paired with \(host). Tap Record on iPad to start 4-track room sync.")
            }
        } else if roomSession.isSearching {
            pairingPill.setTitle(StudioLanguage.text("◎ Waiting for iPad…"), for: .normal)
            pairingPill.setTitleColor(cyanColor, for: .normal)
            pairingPill.backgroundColor = cyanColor.withAlphaComponent(0.12)
            pairingPill.layer.borderColor = cyanColor.withAlphaComponent(0.5).cgColor
            if !recorder.isActive {
                statusLabel.text = StudioLanguage.text("Open Two Of Coins Studio on your iPad and tap Pair iPhone, or record standalone.")
            }
        } else {
            pairingPill.setTitle(StudioLanguage.text("Standalone"), for: .normal)
            pairingPill.setTitleColor(UIColor(white: 0.78, alpha: 1), for: .normal)
            pairingPill.backgroundColor = cardColor
            pairingPill.layer.borderColor = borderColor.cgColor
        }
    }

    private func reloadSavedRecordings() {
        let fm = FileManager.default
        try? fm.createDirectory(at: recordingsDirectory, withIntermediateDirectories: true)
        let urls = (try? fm.contentsOfDirectory(
            at: recordingsDirectory,
            includingPropertiesForKeys: [.contentModificationDateKey, .fileSizeKey],
            options: [.skipsHiddenFiles]
        )) ?? []
        savedRecordings = urls
            .filter { $0.pathExtension.lowercased() == "wav" }
            .sorted { a, b in
                let da = (try? a.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                let db = (try? b.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                return da > db
            }
        recordingsTable.reloadData()
    }
}

// MARK: - UITableViewDataSource & Delegate

extension iPhoneCompanionViewController: UITableViewDataSource, UITableViewDelegate {
    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        savedRecordings.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "rec") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "rec")
        let url = savedRecordings[indexPath.row]
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        let mb = String(format: "%.1f MB", Double(size) / 1_000_000.0)
        cell.backgroundColor = .clear
        cell.textLabel?.text = url.lastPathComponent
        cell.textLabel?.textColor = .white
        cell.textLabel?.font = .systemFont(ofSize: 14, weight: .medium)
        cell.detailTextLabel?.text = "\(mb) · \(StudioLanguage.text("Tap to Share / AirDrop"))"
        cell.detailTextLabel?.textColor = UIColor(white: 0.65, alpha: 1)
        cell.detailTextLabel?.font = .systemFont(ofSize: 12)
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let url = savedRecordings[indexPath.row]
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        present(sheet, animated: true)
    }

    func tableView(_ tableView: UITableView, commit editingStyle: UITableViewCell.EditingStyle, forRowAt indexPath: IndexPath) {
        guard editingStyle == .delete else { return }
        let url = savedRecordings[indexPath.row]
        try? FileManager.default.removeItem(at: url)
        reloadSavedRecordings()
    }
}
