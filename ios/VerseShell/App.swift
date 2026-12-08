// Verse native shell.
//
// The app itself is the web app served by the relay on the office PC (see
// ../README.md); this shell only hosts it in a WKWebView. A native app that
// is playing in the foreground does not get the Dynamic Island's Now Playing
// activity, which a Home Screen web app always does.

import AVFoundation
import SafariServices
import UIKit
import WebKit

let appURL = URL(string: "https://wenyan-hp-z2-tower-g9-workstation-desktop-pc.taildce260.ts.net:8790/verse/")!

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Playback category: audio keeps going when locked or in the background
        // (with UIBackgroundModes audio) and ignores the silent switch.
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
        return true
    }

    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default", sessionRole: session.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

// iOS 27 refuses to launch an app without the scene lifecycle.
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        window = UIWindow(windowScene: scene)
        window?.rootViewController = ShellViewController()
        window?.makeKeyAndVisible()
    }
}

final class ShellViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private var webView: WKWebView!
    private let offline = OfflineView()
    private var statusStyle: UIStatusBarStyle = .default

    override var preferredStatusBarStyle: UIStatusBarStyle { statusStyle }

    override func loadView() {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsAirPlayForMediaPlayback = true
        config.limitsNavigationsToAppBoundDomains = true
        config.websiteDataStore = .default()
        config.applicationNameForUserAgent = "VerseShell/1.0"

        // Tell the page it runs in the shell (it then behaves as an installed app).
        let marker = WKUserScript(source: "window.__verseShell = true; document.documentElement.classList.add('shell');",
                                  injectionTime: .atDocumentStart, forMainFrameOnly: true)
        config.userContentController.addUserScript(marker)
        config.userContentController.add(self, name: "verse")

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground
        webView.scrollView.backgroundColor = .systemBackground
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false
        webView.isInspectable = true  // Safari > Develop, for debugging on the phone

        let root = UIView()
        root.backgroundColor = .systemBackground
        root.addSubview(webView)
        webView.translatesAutoresizingMaskIntoConstraints = false
        offline.translatesAutoresizingMaskIntoConstraints = false
        offline.isHidden = true
        offline.retry = { [weak self] in self?.load() }
        root.addSubview(offline)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: root.topAnchor),
            webView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            offline.topAnchor.constraint(equalTo: root.topAnchor),
            offline.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            offline.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            offline.trailingAnchor.constraint(equalTo: root.trailingAnchor),
        ])
        view = root
        load()
    }

    private func load() {
        offline.isHidden = true
        webView.load(URLRequest(url: appURL))
    }

    // MARK: Messages from the page

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        if let bar = body["statusBar"] as? String {
            statusStyle = bar == "light" ? .lightContent : bar == "dark" ? .darkContent : .default
            UIView.animate(withDuration: 0.25) { self.setNeedsStatusBarAppearanceUpdate() }
        }
    }

    // MARK: Navigation: the app stays in the web view, everything else opens in Safari

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if url.host == appURL.host || ["about", "blob", "data"].contains(url.scheme ?? "") || action.targetFrame?.isMainFrame == false {
            return decisionHandler(.allow)
        }
        openOutside(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { openOutside(url) }
        return nil
    }

    private func openOutside(_ url: URL) {
        guard ["http", "https"].contains(url.scheme ?? "") else {
            UIApplication.shared.open(url)
            return
        }
        // The GitHub sign-in page opens over the app; closing it returns here,
        // where the page is still waiting for the sign-in to complete.
        present(SFSafariViewController(url: url), animated: true)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        offline.isHidden = false
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }
}

/// Shown when the relay cannot be reached and nothing is cached yet.
final class OfflineView: UIView {
    var retry: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .systemBackground
        let title = UILabel()
        title.text = "Can’t reach Verse"
        title.font = .preferredFont(forTextStyle: .title2).bold()
        let body = UILabel()
        body.text = "Turn on Tailscale, then try again."
        body.textColor = .secondaryLabel
        body.numberOfLines = 0
        body.textAlignment = .center
        var cfg = UIButton.Configuration.filled()
        cfg.title = "Try Again"
        cfg.cornerStyle = .capsule
        cfg.baseBackgroundColor = UIColor(red: 0.98, green: 0.18, blue: 0.28, alpha: 1)
        let button = UIButton(configuration: cfg, primaryAction: UIAction { [weak self] _ in self?.retry?() })
        let stack = UIStackView(arrangedSubviews: [title, body, button])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor, constant: 32),
        ])
    }

    required init?(coder: NSCoder) { fatalError() }
}

private extension UIFont {
    func bold() -> UIFont {
        UIFont(descriptor: fontDescriptor.withSymbolicTraits(.traitBold) ?? fontDescriptor, size: 0)
    }
}
