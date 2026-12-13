// Fleet Viewer Menu: a menu bar icon that opens the tmux fleet viewer
// (http://127.0.0.1:4747) in a popover. View only: it loads the viewer's own
// page and reads GET /api/fleet for the count next to the icon.
//
// Command line (no UI, for scripts):
//   FleetViewerMenu --login-item on|off|status

import AppKit

let args = CommandLine.arguments
if let i = args.firstIndex(of: "--login-item") {
    let mode = i + 1 < args.count ? args[i + 1] : "status"
    switch mode {
    case "on": print(LoginItem.set(true))
    case "off": print(LoginItem.set(false))
    case "status": print(LoginItem.describe())
    default:
        FileHandle.standardError.write("usage: FleetViewerMenu --login-item on|off|status\n".data(using: .utf8)!)
        exit(2)
    }
    exit(0)
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory) // menu bar only, no Dock icon
app.run()
