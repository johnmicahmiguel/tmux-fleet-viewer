// Menu bar icon, popover, right-click menu and the count next to the icon.

import AppKit

/// The viewer's address. Change it with:
///   defaults write com.tmux-fleet-viewer.menubar viewerURL http://127.0.0.1:4747/
let viewerURL: URL = {
    if let s = UserDefaults.standard.string(forKey: "viewerURL"), let u = URL(string: s),
       let scheme = u.scheme, ["http", "https"].contains(scheme) {
        return u
    }
    return URL(string: "http://127.0.0.1:4747/")!
}()

struct PopoverSize {
    let key: String
    let title: String
    let size: NSSize
    static let all = [
        PopoverSize(key: "small", title: "Small", size: NSSize(width: 420, height: 600)),
        PopoverSize(key: "medium", title: "Medium", size: NSSize(width: 480, height: 720)),
        PopoverSize(key: "large", title: "Large", size: NSSize(width: 640, height: 880)),
    ]
}

/// Counts from GET /api/fleet.
struct FleetCounts {
    var working = 0
    var waiting = 0
    var idle = 0
    var total = 0
    var tmuxRunning = true

    static func parse(_ data: Data) -> FleetCounts? {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        var c = FleetCounts()
        c.tmuxRunning = obj["tmuxRunning"] as? Bool ?? true
        for g in obj["groups"] as? [[String: Any]] ?? [] {
            for t in g["tiles"] as? [[String: Any]] ?? [] {
                c.total += 1
                switch t["status"] as? String {
                case "working": c.working += 1
                case "waiting": c.waiting += 1
                case "idle": c.idle += 1
                default: break
                }
            }
        }
        return c
    }

    var summary: String {
        if !tmuxRunning { return "tmux is not running" }
        if total == 0 { return "No tmux sessions" }
        return "\(working) working, \(waiting) need you, \(idle) idle (\(total) sessions)"
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate, NSMenuDelegate {
    private var statusItem: NSStatusItem!
    private let popover = NSPopover()
    private lazy var web = WebViewController(url: viewerURL)
    private var pollTimer: Timer?
    private var unloadTimer: Timer?
    private var counts: FleetCounts?
    private var reachable = true
    private let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 5
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: c)
    }()

    static let toggleNote = Notification.Name("com.tmux-fleet-viewer.menubar.toggle")
    static let snapshotNote = Notification.Name("com.tmux-fleet-viewer.menubar.snapshot")
    private static let pollSeconds: TimeInterval = 20
    private static let unloadAfterSeconds: TimeInterval = 120

    func applicationDidFinishLaunching(_ note: Notification) {
        installMainMenu()

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let b = statusItem.button {
            b.image = MenuIcon.make(needsYou: false, dim: false)
            b.imagePosition = .imageLeading
            b.target = self
            b.action = #selector(statusClicked(_:))
            b.sendAction(on: [.leftMouseUp, .rightMouseUp])
            b.toolTip = "tmux fleet viewer"
            b.setAccessibilityTitle("tmux fleet viewer")
        }

        popover.behavior = .transient // closes on a click outside
        popover.animates = true
        popover.appearance = NSAppearance(named: .darkAqua)
        popover.contentViewController = web
        popover.delegate = self
        applySize()

        // First launch: turn on launch at login once. Later the menu toggle decides.
        let d = UserDefaults.standard
        if !d.bool(forKey: "loginItemConfigured") {
            d.set(true, forKey: "loginItemConfigured")
            NSLog("FleetViewerMenu: %@", LoginItem.set(true))
        }

        // Local hooks for scripts and hotkey tools: open or close the popover,
        // or write snapshots of the icon and the popover (see docs/menubar.md).
        let center = DistributedNotificationCenter.default()
        center.addObserver(self, selector: #selector(togglePopoverNote), name: Self.toggleNote, object: nil)
        center.addObserver(self, selector: #selector(snapshotNote), name: Self.snapshotNote, object: nil)

        refreshCounts()
        let t = Timer(timeInterval: Self.pollSeconds, repeats: true) { [weak self] _ in self?.refreshCounts() }
        t.tolerance = 3
        RunLoop.main.add(t, forMode: .common)
        pollTimer = t
    }

    func applicationWillTerminate(_ note: Notification) {
        DistributedNotificationCenter.default().removeObserver(self)
        pollTimer?.invalidate()
        unloadTimer?.invalidate()
        session.invalidateAndCancel()
    }

    // MARK: clicks

    @objc private func statusClicked(_ sender: NSStatusBarButton) {
        let ev = NSApp.currentEvent
        if ev?.type == .rightMouseUp || ev?.modifierFlags.contains(.control) == true {
            showMenu()
        } else {
            togglePopover()
        }
    }

    private func togglePopover() {
        if popover.isShown {
            popover.performClose(nil)
            return
        }
        guard let b = statusItem.button else { return }
        unloadTimer?.invalidate()
        applySize()
        web.ensureLoaded()
        NSApp.activate(ignoringOtherApps: true)
        popover.show(relativeTo: b.bounds, of: b, preferredEdge: .minY)
        popover.contentViewController?.view.window?.makeKey()
        refreshCounts()
    }

    @objc private func togglePopoverNote() { togglePopover() }

    /// Writes status-item.png and popover.png to ~/Library/Caches/com.tmux-fleet-viewer.menubar/
    /// (a fixed folder: the notification carries no path).
    @objc private func snapshotNote() {
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("com.tmux-fleet-viewer.menubar", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        if let b = statusItem.button { Snapshot.write(view: b, to: dir.appendingPathComponent("status-item.png")) }
        guard popover.isShown else {
            NSLog("FleetViewerMenu: snapshot: the popover is closed, wrote the icon only")
            return
        }
        web.snapshot { image in
            if let image { Snapshot.write(image: image, to: dir.appendingPathComponent("popover.png")) }
            NSLog("FleetViewerMenu: snapshot: popover %@", image == nil ? "failed" : "written")
        }
    }

    @objc private func closePopover() {
        if popover.isShown { popover.performClose(nil) }
    }

    func popoverDidClose(_ notification: Notification) {
        // Keep the page for a short while so a quick reopen is instant, then drop it.
        unloadTimer?.invalidate()
        let t = Timer(timeInterval: Self.unloadAfterSeconds, repeats: false) { [weak self] _ in
            guard let self, !self.popover.isShown else { return }
            self.web.unload()
        }
        RunLoop.main.add(t, forMode: .common)
        unloadTimer = t
    }

    // MARK: menu

    private func showMenu() {
        let menu = NSMenu()
        menu.delegate = self
        let head = NSMenuItem(title: reachable ? (counts?.summary ?? "Checking the viewer") : "The viewer is not running", action: nil, keyEquivalent: "")
        head.isEnabled = false
        menu.addItem(head)
        menu.addItem(.separator())
        menu.addItem(item("Open in Browser", #selector(openInBrowser), "o"))
        menu.addItem(item("Reload", #selector(reload), "r"))
        menu.addItem(.separator())

        let sizeItem = NSMenuItem(title: "Popover Size", action: nil, keyEquivalent: "")
        let sizes = NSMenu()
        let current = currentSizeKey()
        for s in PopoverSize.all {
            let i = item("\(s.title) (\(Int(s.size.width)) x \(Int(s.size.height)))", #selector(pickSize(_:)), "")
            i.representedObject = s.key
            i.state = s.key == current ? .on : .off
            sizes.addItem(i)
        }
        sizeItem.submenu = sizes
        menu.addItem(sizeItem)

        let login = item("Launch at Login", #selector(toggleLogin), "")
        login.state = LoginItem.isEnabled ? .on : .off
        if LoginItem.serviceStatus == .requiresApproval {
            login.toolTip = "Allow it in System Settings, General, Login Items"
        }
        menu.addItem(login)
        menu.addItem(.separator())
        menu.addItem(item("Quit Fleet Viewer Menu", #selector(NSApplication.terminate(_:)), "q", target: NSApp))

        statusItem.menu = menu
        statusItem.button?.performClick(nil)
    }

    func menuDidClose(_ menu: NSMenu) {
        // Detach so the next left click opens the popover again.
        statusItem.menu = nil
    }

    private func item(_ title: String, _ action: Selector, _ key: String, target: AnyObject? = nil) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
        i.target = target ?? self
        return i
    }

    @objc private func openInBrowser() {
        closePopover()
        NSWorkspace.shared.open(viewerURL)
    }

    @objc private func reload() {
        web.reload()
        refreshCounts()
    }

    @objc private func toggleLogin() {
        NSLog("FleetViewerMenu: %@", LoginItem.set(!LoginItem.isEnabled))
    }

    @objc private func pickSize(_ sender: NSMenuItem) {
        guard let key = sender.representedObject as? String else { return }
        UserDefaults.standard.set(key, forKey: "popoverSize")
        applySize()
    }

    private func currentSizeKey() -> String {
        let k = UserDefaults.standard.string(forKey: "popoverSize") ?? "medium"
        return PopoverSize.all.contains { $0.key == k } ? k : "medium"
    }

    private func applySize() {
        let key = currentSizeKey()
        var size = PopoverSize.all.first { $0.key == key }!.size
        // Never taller than the screen under the menu bar.
        if let screen = statusItem?.button?.window?.screen ?? NSScreen.main {
            size.height = min(size.height, screen.visibleFrame.height - 24)
            size.width = min(size.width, screen.visibleFrame.width - 24)
        }
        // The popover takes its size from the content's preferred size; without it,
        // Auto Layout gives a zero height.
        web.preferredContentSize = size
        popover.contentSize = size
    }

    // A hidden main menu, so Copy, Paste, Select All, Reload and Close work by keyboard.
    private func installMainMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(item("Reload", #selector(reload), "r"))
        appMenu.addItem(item("Close", #selector(closePopover), "w"))
        appMenu.addItem(item("Quit", #selector(NSApplication.terminate(_:)), "q", target: NSApp))
        appItem.submenu = appMenu
        main.addItem(appItem)

        let editItem = NSMenuItem()
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        main.addItem(editItem)
        NSApp.mainMenu = main
    }

    // MARK: count next to the icon

    private func refreshCounts() {
        let api = viewerURL.appendingPathComponent("api/fleet")
        var req = URLRequest(url: api)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        session.dataTask(with: req) { [weak self] data, response, _ in
            let ok = (response as? HTTPURLResponse)?.statusCode == 200
            let parsed = ok ? data.flatMap(FleetCounts.parse) : nil
            DispatchQueue.main.async { self?.show(parsed) }
        }.resume()
    }

    private func show(_ c: FleetCounts?) {
        guard let b = statusItem.button else { return }
        counts = c
        reachable = c != nil
        b.image = MenuIcon.make(needsYou: (c?.waiting ?? 0) > 0, dim: c == nil)
        guard let c else {
            b.attributedTitle = NSAttributedString(string: "")
            b.toolTip = "tmux fleet viewer is not running"
            return
        }
        b.toolTip = "tmux fleet: " + c.summary
        let font = NSFont.monospacedDigitSystemFont(ofSize: NSFont.systemFontSize - 1, weight: .medium)
        let title = NSMutableAttributedString()
        if c.working > 0 || c.waiting > 0 {
            title.append(NSAttributedString(string: " \(c.working)", attributes: [.font: font]))
        }
        if c.waiting > 0 {
            title.append(NSAttributedString(string: " \(c.waiting)", attributes: [.font: font, .foregroundColor: NSColor.systemOrange]))
        }
        b.attributedTitle = title
    }
}

enum Snapshot {
    static func write(view: NSView, to url: URL) {
        guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
        view.cacheDisplay(in: view.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(to: url)
    }

    static func write(image: NSImage, to url: URL) {
        var rect = NSRect(origin: .zero, size: image.size)
        guard let cg = image.cgImage(forProposedRect: &rect, context: nil, hints: nil) else {
            NSLog("FleetViewerMenu: snapshot: no bitmap")
            return
        }
        do {
            try NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:])?.write(to: url)
        } catch {
            NSLog("FleetViewerMenu: snapshot: %@", error.localizedDescription)
        }
    }
}

/// The menu bar glyph: the Radar logo as a template image (it follows the
/// menu bar color). A ring, a sweep wedge with its beam, two blips and the
/// center. When a session needs you, the lower blip grows. Same geometry as
/// the app icon's radar, on an 18 point square.
enum MenuIcon {
    private static func polar(_ r: CGFloat, _ deg: CGFloat) -> NSPoint {
        let a = deg * .pi / 180
        return NSPoint(x: 9 + r * cos(a), y: 9 + r * sin(a))
    }

    static func make(needsYou: Bool, dim: Bool) -> NSImage {
        // flipped: y grows downward, so angles match the SVG (clockwise on screen).
        let img = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { _ in
            let ink = NSColor.black.withAlphaComponent(dim ? 0.4 : 1)
            let center = NSPoint(x: 9, y: 9)

            let ring = NSBezierPath(ovalIn: NSRect(x: 9 - 7.25, y: 9 - 7.25, width: 14.5, height: 14.5))
            ring.lineWidth = 1.5
            ink.setStroke()
            ring.stroke()

            let wedge = NSBezierPath()
            wedge.move(to: center)
            wedge.appendArc(withCenter: center, radius: 7.25, startAngle: -95, endAngle: -30, clockwise: false)
            wedge.close()
            NSColor.black.withAlphaComponent(dim ? 0.15 : 0.35).setFill()
            wedge.fill()

            let beam = NSBezierPath()
            beam.move(to: center)
            beam.line(to: polar(7.25, -30))
            beam.lineWidth = 1.5
            beam.lineCapStyle = .round
            beam.stroke()

            ink.setFill()
            func dot(_ p: NSPoint, _ r: CGFloat) {
                NSBezierPath(ovalIn: NSRect(x: p.x - r, y: p.y - r, width: 2 * r, height: 2 * r)).fill()
            }
            dot(polar(4.3, 75), needsYou ? 2.2 : 1.6)
            dot(polar(4.3, 150), 1.3)
            dot(center, 1.2)
            return true
        }
        img.isTemplate = true
        img.accessibilityDescription = "tmux fleet viewer"
        return img
    }
}
