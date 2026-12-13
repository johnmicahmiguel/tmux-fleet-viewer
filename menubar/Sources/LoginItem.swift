// Launch at login. First choice: SMAppService (the system Login Items list).
// If the system refuses it (for example for an ad-hoc signed app), the
// fallback is a user LaunchAgent with its own label. It never touches the
// viewer's own LaunchAgent (com.tmux-fleet-viewer).

import Foundation
import ServiceManagement

enum LoginItem {
    static let agentLabel = "com.tmux-fleet-viewer.menubar"

    static var agentPlist: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/\(agentLabel).plist")
    }

    static var serviceStatus: SMAppService.Status { SMAppService.mainApp.status }

    static func name(_ s: SMAppService.Status) -> String {
        switch s {
        case .enabled: return "enabled"
        case .requiresApproval: return "requires approval in System Settings, General, Login Items"
        case .notRegistered: return "not registered"
        case .notFound: return "not found"
        @unknown default: return "unknown"
        }
    }

    static var hasAgent: Bool { FileManager.default.fileExists(atPath: agentPlist.path) }

    /// True when the app is set to open at login, by either method.
    static var isEnabled: Bool {
        let s = serviceStatus
        return s == .enabled || s == .requiresApproval || hasAgent
    }

    static func describe() -> String {
        var parts = ["SMAppService: \(name(serviceStatus))"]
        parts.append(hasAgent ? "LaunchAgent: \(agentPlist.path)" : "LaunchAgent: none")
        parts.append("launch at login: \(isEnabled ? "on" : "off")")
        return parts.joined(separator: "; ")
    }

    @discardableResult
    static func set(_ on: Bool) -> String {
        if !on {
            try? SMAppService.mainApp.unregister()
            removeAgent()
            return describe()
        }
        do {
            try SMAppService.mainApp.register()
            removeAgent()
            return describe()
        } catch {
            // The system said no: use a user LaunchAgent instead.
            do {
                try writeAgent()
                return "SMAppService refused (\(error.localizedDescription)); " + describe()
            } catch let agentError {
                return "could not set launch at login: \(error.localizedDescription); \(agentError.localizedDescription)"
            }
        }
    }

    private static func writeAgent() throws {
        guard let exe = Bundle.main.executablePath else {
            throw NSError(domain: "LoginItem", code: 1, userInfo: [NSLocalizedDescriptionKey: "no executable path"])
        }
        let plist: [String: Any] = [
            "Label": agentLabel,
            "ProgramArguments": [exe],
            "RunAtLoad": true,
            "KeepAlive": false,
            "LimitLoadToSessionType": "Aqua",
            "ProcessType": "Interactive",
        ]
        let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        try FileManager.default.createDirectory(at: agentPlist.deletingLastPathComponent(), withIntermediateDirectories: true)
        // launchd loads this file at the next login. The app runs now already.
        try data.write(to: agentPlist, options: .atomic)
    }

    private static func removeAgent() {
        try? FileManager.default.removeItem(at: agentPlist)
    }
}
