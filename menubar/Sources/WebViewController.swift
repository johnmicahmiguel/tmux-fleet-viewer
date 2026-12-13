// The popover content: a web view of the viewer, plus a friendly message
// when the viewer does not answer. Links to other sites or ports open in the
// default browser, never inside the popover.

import AppKit
import WebKit

let pageBackground = NSColor(srgbRed: 0x0f / 255.0, green: 0x11 / 255.0, blue: 0x15 / 255.0, alpha: 1)

final class WebViewController: NSViewController, WKNavigationDelegate, WKUIDelegate {
    let url: URL
    private(set) var webView: WKWebView!
    private let overlay = NSView()
    private let detail = NSTextField(wrappingLabelWithString: "")
    private(set) var isLoaded = false

    init(url: URL) {
        self.url = url
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func loadView() {
        let root = NSView(frame: NSRect(origin: .zero, size: preferredContentSize == .zero ? NSSize(width: 480, height: 720) : preferredContentSize))
        root.wantsLayer = true
        root.layer?.backgroundColor = pageBackground.cgColor

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = false
        web.setValue(false, forKey: "drawsBackground") // no white flash before the dark page paints
        web.underPageBackgroundColor = pageBackground
        web.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(web)
        webView = web

        buildOverlay()
        overlay.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(overlay)

        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            web.topAnchor.constraint(equalTo: root.topAnchor),
            web.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            overlay.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            overlay.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            overlay.topAnchor.constraint(equalTo: root.topAnchor),
            overlay.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        ])
        view = root
    }

    private func buildOverlay() {
        overlay.wantsLayer = true
        overlay.layer?.backgroundColor = pageBackground.cgColor
        overlay.isHidden = true

        let icon = NSImageView(image: NSApp.applicationIconImage ?? NSImage())
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.widthAnchor.constraint(equalToConstant: 72).isActive = true
        icon.heightAnchor.constraint(equalToConstant: 72).isActive = true

        let title = NSTextField(labelWithString: "The viewer is not running")
        title.font = .systemFont(ofSize: 17, weight: .semibold)
        title.textColor = .white

        detail.font = .systemFont(ofSize: 13)
        detail.textColor = NSColor(srgbRed: 0.54, green: 0.58, blue: 0.64, alpha: 1)
        detail.alignment = .center
        detail.isSelectable = true
        detail.preferredMaxLayoutWidth = 360

        let retry = NSButton(title: "Try Again", target: self, action: #selector(reload))
        retry.bezelStyle = .rounded
        retry.keyEquivalent = "\r"
        let browser = NSButton(title: "Open in Browser", target: self, action: #selector(openInBrowser))
        browser.bezelStyle = .rounded
        let buttons = NSStackView(views: [browser, retry])
        buttons.spacing = 10

        let stack = NSStackView(views: [icon, title, detail, buttons])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 12
        stack.setCustomSpacing(18, after: detail)
        stack.translatesAutoresizingMaskIntoConstraints = false
        overlay.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: overlay.centerYAnchor),
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: overlay.leadingAnchor, constant: 32),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: overlay.trailingAnchor, constant: -32),
        ])
    }

    // MARK: loading

    func ensureLoaded() {
        if !isLoaded { reload() }
    }

    @objc func reload() {
        _ = view // make sure the views exist
        overlay.isHidden = true
        isLoaded = true
        webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8))
    }

    /// Drops the page, which closes its live stream, so the viewer does no work for a closed popover.
    func unload() {
        guard isLoaded else { return }
        isLoaded = false
        webView.stopLoading()
        webView.loadHTMLString("", baseURL: nil)
    }

    /// The page as shown, or the "not running" message when that is up.
    func snapshot(_ done: @escaping (NSImage?) -> Void) {
        if !overlay.isHidden {
            guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return done(nil) }
            view.cacheDisplay(in: view.bounds, to: rep)
            let img = NSImage(size: view.bounds.size)
            img.addRepresentation(rep)
            return done(img)
        }
        let config = WKSnapshotConfiguration()
        config.rect = webView.bounds
        config.afterScreenUpdates = false
        webView.takeSnapshot(with: config) { image, error in
            if let error { NSLog("FleetViewerMenu: snapshot: %@", error.localizedDescription) }
            done(image)
        }
    }

    @objc func openInBrowser() {
        NSWorkspace.shared.open(url)
    }

    private func showProblem(_ text: String) {
        detail.stringValue = text
        overlay.isHidden = false
    }

    private static let startHint =
        "Start it with:\nlaunchctl kickstart -k gui/$(id -u)/com.tmux-fleet-viewer\nor run scripts/install-launchagent.sh in the repo."

    // MARK: WKNavigationDelegate

    private func isViewer(_ u: URL?) -> Bool {
        guard let u else { return false }
        if u.scheme == "about" { return true }
        return u.scheme == url.scheme && u.host == url.host && (u.port ?? 0) == (url.port ?? 0)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if isViewer(action.request.url) {
            decisionHandler(.allow)
            return
        }
        if let u = action.request.url, ["http", "https", "mailto"].contains(u.scheme ?? "") {
            NSWorkspace.shared.open(u)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode >= 400 {
            decisionHandler(.cancel)
            showProblem("The viewer answered with HTTP \(http.statusCode) at \(url.absoluteString).")
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    private func failed(_ error: Error) {
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return }
        if e.domain == "WebKitErrorDomain" && e.code == 102 { return } // frame load interrupted (our own cancel)
        showProblem("Nothing answered at \(url.absoluteString).\n\n" + Self.startHint)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if isLoaded { reload() }
    }

    // MARK: WKUIDelegate

    // target="_blank" links (for example on the Ports tab) open in the browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let u = action.request.url, ["http", "https"].contains(u.scheme ?? "") {
            NSWorkspace.shared.open(u)
        }
        return nil
    }
}
