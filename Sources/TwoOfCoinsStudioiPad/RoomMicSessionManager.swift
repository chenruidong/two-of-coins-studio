import Foundation
import MultipeerConnectivity
import UIKit

/// Peer-to-peer local Wi-Fi / Bluetooth session connecting an iPad Studio host with an iPhone
/// Stereo Room Mic companion for synchronized multi-device recording and automatic WAV transfer.
final class RoomMicSessionManager: NSObject {
    enum Role: String {
        case host
        case companion
    }

    struct CompanionState {
        var peerId: MCPeerID
        var name: String
        var connectionState: MCSessionState
        var recordingState: String = "ready"
        var takeId: String = ""
        var elapsed: Double = 0
        var levelLeft: Double = 0
        var levelRight: Double = 0
        var channels: Int = 2
        var stereoActive: Bool = true
        var inputName: String = ""
        var transferProgress: Double? = nil
        var errorMessage: String? = nil

        var dictionary: [String: Any] {
            var dict: [String: Any] = [
                "name": name,
                "connected": connectionState == .connected,
                "connectionState": connectionState == .connected ? "connected" : (connectionState == .connecting ? "connecting" : "disconnected"),
                "recordingState": recordingState,
                "takeId": takeId,
                "elapsed": elapsed,
                "levelLeft": levelLeft,
                "levelRight": levelRight,
                "channels": channels,
                "stereoActive": stereoActive,
                "inputName": inputName
            ]
            if let tp = transferProgress { dict["transferProgress"] = tp }
            if let err = errorMessage, !err.isEmpty { dict["error"] = err }
            return dict
        }
    }

    static let serviceType = "twocoins-mic"

    let role: Role
    private let localPeerId: MCPeerID
    private let session: MCSession
    private var browser: MCNearbyServiceBrowser?
    private var advertiser: MCNearbyServiceAdvertiser?
    private var peersByName: [String: CompanionState] = [:]
    private var transferObservers: [String: NSKeyValueObservation] = [:]
    private(set) var isSearching = false

    // Host callbacks (always delivered on main queue)
    var onStatusChanged: (([String: Any]) -> Void)?
    var onReceivedCompanionAudio: ((_ peerName: String, _ takeId: String, _ channels: Int, _ fileName: String, _ localTempURL: URL) -> Void)?

    // Companion callbacks (always delivered on main queue)
    var onHostConnectionChanged: ((_ hostName: String?, _ state: MCSessionState) -> Void)?
    var onHostCommand: ((_ command: String, _ payload: [String: Any]) -> Void)?
    var onOutgoingTransferProgress: ((_ progress: Double, _ completed: Bool, _ error: Error?) -> Void)?

    init(role: Role) {
        self.role = role
        let rawName = UIDevice.current.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayName = rawName.isEmpty ? (role == .host ? "iPad" : "iPhone") : String(rawName.prefix(48))
        self.localPeerId = MCPeerID(displayName: displayName)
        self.session = MCSession(peer: localPeerId, securityIdentity: nil, encryptionPreference: .required)
        super.init()
        self.session.delegate = self
    }

    deinit {
        stopAll()
    }

    var connectedPeers: [MCPeerID] {
        session.connectedPeers
    }

    var hasConnectedCompanion: Bool {
        !session.connectedPeers.isEmpty
    }

    // MARK: - Lifecycle

    func startDiscovery() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.isSearching = true
            switch self.role {
            case .host:
                self.browser?.stopBrowsingForPeers()
                let b = MCNearbyServiceBrowser(peer: self.localPeerId, serviceType: Self.serviceType)
                b.delegate = self
                b.startBrowsingForPeers()
                self.browser = b
            case .companion:
                self.advertiser?.stopAdvertisingPeer()
                let a = MCNearbyServiceAdvertiser(
                    peer: self.localPeerId,
                    discoveryInfo: ["role": Role.companion.rawValue],
                    serviceType: Self.serviceType
                )
                a.delegate = self
                a.startAdvertisingPeer()
                self.advertiser = a
            }
            self.emitHostStatus()
        }
    }

    func stopDiscovery(disconnect: Bool = false) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.isSearching = false
            self.browser?.stopBrowsingForPeers()
            self.browser = nil
            self.advertiser?.stopAdvertisingPeer()
            self.advertiser = nil
            if disconnect {
                self.session.disconnect()
                self.peersByName.removeAll()
                self.transferObservers.removeAll()
                self.onHostConnectionChanged?(nil, .notConnected)
            }
            self.emitHostStatus()
        }
    }

    func stopAll() {
        isSearching = false
        browser?.stopBrowsingForPeers()
        browser = nil
        advertiser?.stopAdvertisingPeer()
        advertiser = nil
        transferObservers.removeAll()
        session.disconnect()
    }

    // MARK: - Host Commands (iPad -> iPhone)

    func sendHostCommand(_ command: String, takeId: String, extra: [String: Any] = [:]) {
        guard role == .host, !session.connectedPeers.isEmpty else { return }
        var msg: [String: Any] = [
            "type": command,
            "takeId": takeId,
            "sentAt": Date().timeIntervalSince1970
        ]
        for (k, v) in extra { msg[k] = v }
        sendJSON(msg, to: session.connectedPeers, mode: .reliable)
    }

    func hostStatusDictionary() -> [String: Any] {
        let companions = peersByName.values
            .sorted { $0.name < $1.name }
            .map(\.dictionary)
        let connected = companions.filter { ($0["connected"] as? Bool) == true }
        return [
            "searching": isSearching,
            "connectedCount": connected.count,
            "connected": !connected.isEmpty,
            "companions": companions,
            "hostName": localPeerId.displayName
        ]
    }

    // MARK: - Companion Status & Audio Transfer (iPhone -> iPad)

    func sendCompanionStatus(_ status: [String: Any], reliable: Bool = false) {
        guard role == .companion, !session.connectedPeers.isEmpty else { return }
        var msg = status
        msg["type"] = "status"
        sendJSON(msg, to: session.connectedPeers, mode: reliable ? .reliable : .unreliable)
    }

    func sendRecordedAudioToHost(fileURL: URL, takeId: String, channels: Int) {
        guard role == .companion, let host = session.connectedPeers.first else { return }
        let safeFile = fileURL.lastPathComponent.replacingOccurrences(of: "||", with: "_")
        let resourceName = "\(takeId)||\(channels)||\(safeFile)"
        sendCompanionStatus([
            "state": "transferring",
            "takeId": takeId,
            "channels": channels,
            "stereoActive": channels >= 2
        ], reliable: true)

        let progress = session.sendResource(at: fileURL, withName: resourceName, toPeer: host) { [weak self] error in
            DispatchQueue.main.async {
                guard let self else { return }
                self.transferObservers.removeValue(forKey: resourceName)
                if let error {
                    self.sendCompanionStatus([
                        "state": "error",
                        "takeId": takeId,
                        "error": error.localizedDescription
                    ], reliable: true)
                    self.onOutgoingTransferProgress?(0, true, error)
                } else {
                    self.sendCompanionStatus([
                        "state": "ready",
                        "takeId": takeId
                    ], reliable: true)
                    self.onOutgoingTransferProgress?(1.0, true, nil)
                }
            }
        }
        if let progress {
            let obs = progress.observe(\.fractionCompleted, options: [.new]) { [weak self] prog, _ in
                DispatchQueue.main.async {
                    self?.onOutgoingTransferProgress?(prog.fractionCompleted, false, nil)
                }
            }
            DispatchQueue.main.async { [weak self] in
                self?.transferObservers[resourceName] = obs
            }
        }
    }

    // MARK: - Helpers

    private func sendJSON(_ object: [String: Any], to peers: [MCPeerID], mode: MCSessionSendDataMode) {
        guard !peers.isEmpty,
              let data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
        try? session.send(data, toPeers: peers, with: mode)
    }

    private func emitHostStatus() {
        guard role == .host else { return }
        onStatusChanged?(hostStatusDictionary())
    }
}

// MARK: - MCSessionDelegate

extension RoomMicSessionManager: MCSessionDelegate {
    func session(_ session: MCSession, peer peerID: MCPeerID, didChange state: MCSessionState) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.role == .host {
                if state == .notConnected {
                    self.peersByName.removeValue(forKey: peerID.displayName)
                } else {
                    var entry = self.peersByName[peerID.displayName] ?? CompanionState(
                        peerId: peerID,
                        name: peerID.displayName,
                        connectionState: state
                    )
                    entry.connectionState = state
                    if state == .connected {
                        entry.recordingState = "ready"
                        entry.errorMessage = nil
                    }
                    self.peersByName[peerID.displayName] = entry
                }
                self.emitHostStatus()
            } else {
                self.onHostConnectionChanged?(state == .notConnected ? nil : peerID.displayName, state)
            }
        }
    }

    func session(_ session: MCSession, didReceive data: Data, fromPeer peerID: MCPeerID) {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.role == .host {
                if type == "status" {
                    var entry = self.peersByName[peerID.displayName] ?? CompanionState(
                        peerId: peerID,
                        name: peerID.displayName,
                        connectionState: .connected
                    )
                    if let st = obj["state"] as? String { entry.recordingState = st }
                    if let tid = obj["takeId"] as? String { entry.takeId = tid }
                    if let el = (obj["elapsed"] as? NSNumber)?.doubleValue { entry.elapsed = el }
                    if let l = (obj["levelLeft"] as? NSNumber)?.doubleValue { entry.levelLeft = l }
                    if let r = (obj["levelRight"] as? NSNumber)?.doubleValue { entry.levelRight = r }
                    if let ch = (obj["channels"] as? NSNumber)?.intValue { entry.channels = ch }
                    if let st = obj["stereoActive"] as? Bool { entry.stereoActive = st }
                    if let inp = obj["inputName"] as? String, !inp.isEmpty { entry.inputName = inp }
                    entry.errorMessage = obj["error"] as? String
                    if entry.recordingState == "ready" { entry.transferProgress = nil }
                    self.peersByName[peerID.displayName] = entry
                    self.emitHostStatus()
                }
            } else {
                self.onHostCommand?(type, obj)
            }
        }
    }

    func session(_ session: MCSession, didReceive stream: InputStream, withName streamName: String, fromPeer peerID: MCPeerID) {
        // Unused; audio transfers use reliable resource streaming.
    }

    func session(_ session: MCSession, didStartReceivingResourceWithName resourceName: String, fromPeer peerID: MCPeerID, with progress: Progress) {
        let obs = progress.observe(\.fractionCompleted, options: [.new]) { [weak self] prog, _ in
            DispatchQueue.main.async {
                guard let self, self.role == .host else { return }
                var entry = self.peersByName[peerID.displayName] ?? CompanionState(
                    peerId: peerID,
                    name: peerID.displayName,
                    connectionState: .connected
                )
                entry.recordingState = "transferring"
                entry.transferProgress = prog.fractionCompleted
                self.peersByName[peerID.displayName] = entry
                self.emitHostStatus()
            }
        }
        DispatchQueue.main.async { [weak self] in
            self?.transferObservers[resourceName] = obs
            if let self, self.role == .host {
                var entry = self.peersByName[peerID.displayName] ?? CompanionState(
                    peerId: peerID,
                    name: peerID.displayName,
                    connectionState: .connected
                )
                entry.recordingState = "transferring"
                entry.transferProgress = 0
                self.peersByName[peerID.displayName] = entry
                self.emitHostStatus()
            }
        }
    }

    func session(
        _ session: MCSession,
        didFinishReceivingResourceWithName resourceName: String,
        fromPeer peerID: MCPeerID,
        at localURL: URL?,
        withError error: Error?
    ) {
        // Move the received file out of MultipeerConnectivity's ephemeral temp location immediately
        // before returning from this delegate callback!
        let parts = resourceName.components(separatedBy: "||")
        let takeId = parts.count >= 1 ? parts[0] : UUID().uuidString
        let channels = (parts.count >= 2 ? Int(parts[1]) : nil) ?? 2
        let fileName = parts.count >= 3 ? parts[2...].joined(separator: "_") : "iPhone_Room.wav"

        var stagedURL: URL? = nil
        var stageError: Error? = error
        if error == nil, let localURL {
            let stagingDir = FileManager.default.temporaryDirectory
                .appendingPathComponent("TwoOfCoinsCompanionInbox", isDirectory: true)
            do {
                try FileManager.default.createDirectory(at: stagingDir, withIntermediateDirectories: true)
                let dst = stagingDir.appendingPathComponent("\(UUID().uuidString)_\(fileName)")
                try FileManager.default.moveItem(at: localURL, to: dst)
                stagedURL = dst
            } catch {
                stageError = error
            }
        }

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.transferObservers.removeValue(forKey: resourceName)
            if var entry = self.peersByName[peerID.displayName] {
                entry.transferProgress = nil
                if let stageError {
                    entry.recordingState = "error"
                    entry.errorMessage = stageError.localizedDescription
                } else {
                    entry.recordingState = "syncing"
                    entry.errorMessage = nil
                }
                self.peersByName[peerID.displayName] = entry
                self.emitHostStatus()
            }
            if let stagedURL {
                self.onReceivedCompanionAudio?(peerID.displayName, takeId, channels, fileName, stagedURL)
            }
        }
    }
}

// MARK: - MCNearbyServiceBrowserDelegate (Host / iPad)

extension RoomMicSessionManager: MCNearbyServiceBrowserDelegate {
    func browser(_ browser: MCNearbyServiceBrowser, foundPeer peerID: MCPeerID, withDiscoveryInfo info: [String: String]?) {
        guard role == .host else { return }
        if let peerRole = info?["role"], peerRole != Role.companion.rawValue { return }
        guard !session.connectedPeers.contains(peerID) else { return }
        browser.invitePeer(peerID, to: session, withContext: nil, timeout: 15)
    }

    func browser(_ browser: MCNearbyServiceBrowser, lostPeer peerID: MCPeerID) {
        // Keep active session intact; disconnect callback handles cleanup if session drops.
    }

    func browser(_ browser: MCNearbyServiceBrowser, didNotStartBrowsingForPeers error: Error) {
        DispatchQueue.main.async { [weak self] in
            self?.isSearching = false
            self?.emitHostStatus()
        }
    }
}

// MARK: - MCNearbyServiceAdvertiserDelegate (Companion / iPhone)

extension RoomMicSessionManager: MCNearbyServiceAdvertiserDelegate {
    func advertiser(
        _ advertiser: MCNearbyServiceAdvertiser,
        didReceiveInvitationFromPeer peerID: MCPeerID,
        withContext context: Data?,
        invitationHandler: @escaping (Bool, MCSession?) -> Void
    ) {
        guard role == .companion else {
            invitationHandler(false, nil)
            return
        }
        // Accept host invitation if not already connected to another host
        let shouldAccept = session.connectedPeers.isEmpty || session.connectedPeers.contains(peerID)
        invitationHandler(shouldAccept, shouldAccept ? session : nil)
    }

    func advertiser(_ advertiser: MCNearbyServiceAdvertiser, didNotStartAdvertisingPeer error: Error) {
        DispatchQueue.main.async { [weak self] in
            self?.isSearching = false
        }
    }
}
