// Maxbar — menu-bar control for pmset disablesleep + auto-join iPhone hotspot
// + lock-on-lid + night mute + Claude and Codex routing switches.
// Pure AppKit (NSStatusItem) — no SwiftUI menu quirks. Build: ./build.sh
import AppKit
import ServiceManagement
import CoreGraphics
import UserNotifications
import CoreWLAN
import CoreLocation

let kLogPath = NSHomeDirectory() + "/Library/Logs/Maxbar.log"
let kPrefsAutoJoin = "autoJoin"
let kPrefsLockOnLid = "lockOnLid"
let kPrefsHotspotSSID = "hotspotSSID"
let kFastPollSeconds = 2.0
let kWiFiTrialSeconds = 45.0            // a newly joined Wi-Fi must show internet within this
let kDeadPhoneRedialChecks = 8          // on the phone with no internet: re-dial every ~2-4 min
let kFallbackReturnChecks = 2           // a phone Maxbar just dialed from a failing Wi-Fi: look for Wi-Fi again this soon
// kPollSeconds and kHotspotLookbackChecks live in WiFiHandoff.swift: the saved-network
// bench length is pinned against them in the checks.

/// The hotspot name is per-user configuration, never compiled in.
/// Set it in the menu ("Set hotspot name…"), or seed it on first launch with
/// `Maxbar --hotspot-ssid <name>` or the MAXBAR_HOTSPOT_SSID environment
/// variable; either is persisted to UserDefaults and wins only when nothing
/// is saved yet.
func seedHotspotNameFromEnvOrArgs() {
    guard UserDefaults.standard.object(forKey: kPrefsHotspotSSID) == nil else { return }
    var candidate = ""
    let args = CommandLine.arguments
    if let i = args.firstIndex(of: "--hotspot-ssid"), i + 1 < args.count {
        candidate = args[i + 1]
    } else if let e = ProcessInfo.processInfo.environment["MAXBAR_HOTSPOT_SSID"] {
        candidate = e
    }
    candidate = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
    if !candidate.isEmpty {
        UserDefaults.standard.set(candidate, forKey: kPrefsHotspotSSID)
    }
}

/// The saved Personal Hotspot name ("" = not set yet).
func hotspotName() -> String {
    (UserDefaults.standard.string(forKey: kPrefsHotspotSSID) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
}

/// Wi-Fi device (usually en0) detected instead of assumed, so the app works
/// on Macs where Wi-Fi is not en0.
let kWiFiDevice: String = {
    let (_, out) = run("/usr/sbin/networksetup", ["-listallhardwareports"], timeout: 10)
    let lines = out.split(separator: "\n").map(String.init)
    for (i, line) in lines.enumerated() where line.contains("Hardware Port: Wi-Fi") {
        for next in lines[(i + 1)...] {
            if next.hasPrefix("Device:"), let dev = next.split(separator: ":").last {
                let name = dev.trimmingCharacters(in: .whitespaces)
                if !name.isEmpty { return name }
            }
            if next.contains("Hardware Port:") { break }
        }
    }
    return "en0"
}()

func log(_ msg: String) {
    let line = ISO8601DateFormatter().string(from: Date()) + " " + msg + "\n"
    let data = Data(line.utf8)
    if let fh = FileHandle(forWritingAtPath: kLogPath) {
        fh.seekToEndOfFile(); fh.write(data); fh.closeFile()
    } else {
        try? data.write(to: URL(fileURLWithPath: kLogPath))
    }
}

/// Run a command, return (exitCode, stdout+stderr trimmed). Killed after `timeout`.
/// Output is drained BEFORE waiting for exit: a child that prints more than the
/// 64 KB pipe buffer otherwise blocks forever (this froze the whole app once).
func run(_ path: String, _ args: [String], timeout: TimeInterval = 20) -> (Int32, String) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: path)
    p.arguments = args
    let pipe = Pipe()
    p.standardOutput = pipe; p.standardError = pipe
    do { try p.run() } catch { return (-1, "launch failed: \(error)") }
    let pid = p.processIdentifier
    let killer = DispatchWorkItem { kill(pid, SIGKILL) }
    DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: killer)
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    killer.cancel()
    let out = String(data: data, encoding: .utf8) ?? ""
    return (p.terminationStatus, out.trimmingCharacters(in: .whitespacesAndNewlines))
}

/// Run blocking work off the main thread so the menu never freezes.
func offMain<T: Sendable>(_ work: @escaping @Sendable () -> T) async -> T {
    await Task.detached(priority: .utility) { work() }.value
}

func sleepDisabled() -> Bool? {
    // Real output line: " SleepDisabled\t\t1" — whitespace varies by macOS version.
    let (_, out) = run("/usr/bin/pmset", ["-g"])
    guard let line = out.split(separator: "\n").first(where: { $0.contains("SleepDisabled") })
    else { return nil }
    return line.hasSuffix("1")
}

/// Test switch to rehearse the screen-lock hiccup: makes both checks fail.
/// `defaults write com.maxpool.maxbar simulateProbeFailureUntil -date "$(date -u -v+60S '+%Y-%m-%d %H:%M:%S +0000')"`
/// It always expires (capped at 15 min from now) and the menu shows it while on.
func simulatedOutageActive() -> Bool {
    guard let until = UserDefaults.standard.object(forKey: "simulateProbeFailureUntil") as? Date else { return false }
    return Date() < until && until.timeIntervalSinceNow <= 900
}

/// The Mac actually reaches the internet. Having a Wi-Fi address is not enough:
/// a login-page network (airport, hotel) or a dead router still hands one out.
/// Two real web checks from two companies (Apple, then Google) — either passing
/// counts as online. One endpoint fails transiently (especially right after display
/// sleep at screen lock), which used to make the app dial the phone over healthy
/// Wi-Fi. Both are page fetches, not DNS lookups: a hotel login page answers DNS
/// but serves its own page, and must still read as offline.
/// They run together, 10 s each: on 2026-12-23 a loaded Mac took 1 to over 5 s to open any
/// connection, even to its own router, while pings took 5 to 50 ms. `slow` is that state: no
/// page from anyone, yet the internet answers a ping. Not online, but no proof of a lost Wi-Fi.
/// On 2026-12-26, at load 400 to 670, ordinary connections hung for minutes on end while the
/// same request tied to the Wi-Fi port went through in under a second. So while the Mac is on Wi-Fi with no tunnel, each page is asked for a second time
/// tied to that port, and either passing counts. It is the route the Mac already uses.
func internetProbe() -> (online: Bool, localAddress: String?, slow: Bool) {
    if simulatedOutageActive() { return (false, nil, false) }
    // Record the successful socket's source address, never force a route outside a VPN.
    let checks: [(String, String?)] = [("http://captive.apple.com/hotspot-detect.html", "Success"),
                                       ("http://connectivitycheck.gstatic.com/generate_204", nil)]
    let pages = race(probeWays(path: wifiPath(), wifiDevice: kWiFiDevice).flatMap { way in checks.map { url, body in
        { @Sendable in
            let discard = body == nil ? ["-o", "/dev/null"] : []   // a page run() cannot decode would hide the status
            let (code, out) = run("/usr/bin/curl", ["-s", "-m", "10"] + way + discard + ["-w", "\n%{http_code}\n%{local_ip}", url], timeout: 13)
            return WebCheck(exit: code, output: out, expecting: body)
        }
    } }, until: { $0.passed })
    if let good = pages.first(where: { $0.passed }) { return (true, good.localAddress, false) }
    // A page that is not the expected one (a login page) is an answer: that network is not slow.
    guard !pages.contains(where: { $0.answered }) else { return (false, nil, false) }
    let pings = race(["1.1.1.1", "8.8.8.8"].map { host in
        { @Sendable in run("/sbin/ping", ["-n", "-c", "1", "-t", "3", host], timeout: 5).0 == 0 }
    }, until: { $0 })
    return (false, nil, pings.contains(true))
}

func internetReachable() -> Bool { internetProbe().online }

/// Numeric IPv4 and IPv6 addresses owned by the physical Wi-Fi interface.
/// No DNS requests, and an unavailable address cannot certify a trial.
func wifiAddresses() -> Set<String> {
    var list: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&list) == 0, let first = list else { return [] }
    defer { freeifaddrs(first) }
    var result = Set<String>()
    var cursor = list
    while let item = cursor {
        let entry = item.pointee
        cursor = entry.ifa_next
        guard String(cString: entry.ifa_name) == kWiFiDevice, let address = entry.ifa_addr,
              [AF_INET, AF_INET6].contains(Int32(address.pointee.sa_family)) else { continue }
        var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        if getnameinfo(address, socklen_t(address.pointee.sa_len), &host, socklen_t(NI_MAXHOST), nil, 0, NI_NUMERICHOST) == 0 {
            result.insert(host.withUnsafeBufferPointer { String(cString: $0.baseAddress!) })
        }
    }
    return result
}

/// The Wi-Fi link and the internet route, read without sending any traffic.
/// nil when the Wi-Fi interface cannot be read.
func wifiPath() -> WiFiPath? {
    let (code, summary) = run("/usr/sbin/ipconfig", ["getsummary", kWiFiDevice], timeout: 5)
    guard code == 0, !summary.isEmpty else {
        // A powered-off radio can have no ipconfig summary. A read failure alone
        // must never be treated as a lost link.
        guard let iface = CWWiFiClient.shared().interface(), !iface.powerOn() else { return nil }
        return WiFiPath(associated: false, router: nil, route: nil)
    }
    // 1.1.1.1, not "default": a VPN often adds 0/1 + 128/1 and leaves the default alone.
    let (_, route) = run("/sbin/route", ["-n", "get", "1.1.1.1"], timeout: 5)
    var path = WiFiPath.parse(summary: summary, route: route)
    if path.associated {
        let iface = CWWiFiClient.shared().interface(withName: kWiFiDevice)
        path.channel = iface?.wlanChannel()?.channelNumber
        applyLinkNames(&path, associatedName: iface?.ssid())
        path.wifiAddresses = wifiAddresses()
        if path.viaTunnel { return path }
        let (status, services) = run("/usr/sbin/scutil", ["--nc", "list"], timeout: 5)
        guard let active = WiFiPath.activeVPN(in: services, status: status) else { return nil }
        path.vpnServiceActive = active
    }
    return path
}

/// Session is currently showing the lock screen.
func sessionLocked() -> Bool {
    guard let d = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    return (d["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue ?? false
}

/// The Mac is riding the iPhone hotspot, read from the Wi-Fi router (iOS tethers on
/// 172.20.10.x; the name is hidden without Location access). A VPN over the phone
/// still counts as the phone.
func onPhoneHotspot() -> Bool { wifiPath()?.isPhone == true }

func wifiRadioOn() -> Bool {
    let (_, out) = run("/usr/sbin/networksetup", ["-getairportpower", kWiFiDevice], timeout: 5)
    return out.contains(": On")
}

/// Remembered Wi-Fi networks, highest priority first (the Wi-Fi menu's order),
/// minus the phone hotspot. This list prints names even without Location permission.
func preferredWiFiNetworks() -> [String]? {
    let phone = hotspotName()
    let (status, out) = run("/usr/sbin/networksetup",
                            ["-listpreferredwirelessnetworks", kWiFiDevice], timeout: 8)
    guard status == 0, !out.isEmpty else { return nil }
    let names: [String] = out.split(separator: "\n").dropFirst().compactMap { line in
        let s = line.trimmingCharacters(in: .whitespaces)
        // "DIRECT-" is the Wi-Fi Direct prefix (printers, cars): device links, never internet.
        if s.isEmpty || s == phone || s.hasPrefix("DIRECT-") { return nil }
        return s
    }
    return rememberedMatches(saved: names, seen: Set(names),
                             preferred: UserDefaults.standard.string(forKey: "preferredWiFiSSID"))
}

struct WiFiSurvey: Sendable {
    let inRange: [String]
    let detail: String
    var problem: String? = nil
    var incomplete = false

    static func unavailable(_ reason: String) -> Self {
        Self(inRange: [], detail: "scan not attempted", problem: reason)
    }
}

let kSurveyBudgetSeconds = 25.0   // locked-screen scans measured ~70s for all 244 names (2026-11-10)

/// CoreWLAN requires Location access for names. Never prompt from a poll or diagnostic.
/// Use the same scanner for the menu, watchdog and CLI. Blocking: run off the main thread.
func surveyKnownWiFi(authorized: Bool) -> WiFiSurvey {
    if let reason = discoveryBlock(servicesEnabled: CLLocationManager.locationServicesEnabled(), authorized: authorized) {
        return .unavailable(reason)
    }
    guard let iface = CWWiFiClient.shared().interface(withName: kWiFiDevice), iface.powerOn() else {
        return .unavailable("Wi-Fi is unavailable")
    }
    guard let saved = preferredWiFiNetworks() else {
        return .unavailable("Couldn’t read saved Wi-Fi networks")
    }
    let scan = try? iface.scanForNetworks(withName: nil)
    var discovery = WiFiDiscovery(names: scan?.map { $0.ssid })
    // A visible match may itself be excluded, cooling down or our current link.
    // Look up the other saved names too; never discard a full-scan hit on timeout.
    var looked = 0, errors = 0, cutShort = false
    let deadline = ProcessInfo.processInfo.systemUptime + kSurveyBudgetSeconds
    for name in saved where !discovery.seen.contains(name) {
        if ProcessInfo.processInfo.systemUptime > deadline { cutShort = true; break }
        looked += 1
        guard let hits = try? iface.scanForNetworks(withName: name) else { errors += 1; continue }
        for hit in hits { _ = discovery.recordDirected(hit.ssid, requested: name) }
    }
    let inRange = rememberedMatches(saved: saved, seen: discovery.seen)
    let detail = "heard \(scan?.count ?? 0) network(s)\(scan == nil ? " (scan failed)" : ""), \(discovery.unnamed) unnamed; " +
        "looked up \(looked) of \(saved.count) saved by name, \(errors) errors\(cutShort ? " (cut at \(Int(kSurveyBudgetSeconds))s)" : "")"
    let incomplete = scan == nil || cutShort || errors > 0 || discovery.hasUnnamed
    var problem: String?
    if discovery.namesUnavailable(matches: inRange) { problem = "Some Wi-Fi names are unavailable. No saved match confirmed" }
    else if inRange.isEmpty && incomplete { problem = "Wi-Fi search incomplete. Try again" }
    return WiFiSurvey(inRange: inRange, detail: detail, problem: problem, incomplete: incomplete)
}

/// Join a remembered network. nil = joined. `route` names the path(s) actually taken,
/// for the log.
///
/// Two routes, neither proven on its own:
/// - `networksetup -setairportnetwork` by name: on macOS 27 it reports the Mac as not
///   associated even while connected, and every automatic saved-network join through
///   it failed from 2026-11-21 to 2026-12-19 (12 of 12, 11 of them -3900).
/// - CoreWLAN `associate(to:)` from Maxbar's own process, with the scanned network
///   object. Apple's header says WPA/WPA2 Personal needs the password, and Maxbar
///   passes none (reading it would put a keychain prompt in front of every switch).
///   Whether macOS supplies the saved one for a nil password is not yet measured.
///
/// So CoreWLAN goes first, and when it fails for any reason but a timeout the same
/// try goes on with networksetup, the route Maxbar used before; that answer decides
/// what happens next. Only a timeout (-3905) stands alone: the association may still
/// complete, and a second join would cut across it. The log names the route the last
/// try took and, when it fails, its answer(s). The network object comes from a scan for this name
/// taken right before the try (rescanWiFi: only an access point that offers the saved
/// network's security), and is used only while it still names it.
func joinWiFi(network: CWNetwork?, name ssid: String, route: inout String,
              gate: () -> JoinGate = { .go }) -> JoinAnswer {
    var direct: String?
    if let stopped = gate().stoppedAnswer(after: nil) { return stopped }
    if let network, network.ssid == ssid, let iface = CWWiFiClient.shared().interface(withName: kWiFiDevice) {
        do {
            try iface.associate(to: network, password: nil)
            route = "direct"
            return JoinAnswer(nil)
        } catch {
            let e = error as NSError
            direct = joinErrorText(e.code, e.localizedDescription)
            guard e.code != CWJoinError.timeout.rawValue else { route = "direct"; return JoinAnswer(direct) }
        }
    }
    // The direct try took a moment: read the user's choice again before the by-name route.
    // A stop here keeps the direct refusal: macOS already answered that try.
    if let direct, let stopped = gate().stoppedAnswer(after: direct) {
        route = "direct"
        return stopped
    }
    route = direct == nil ? "by name" : "direct, then by name"
    let (code, out) = run("/usr/sbin/networksetup", ["-setairportnetwork", kWiFiDevice, ssid], timeout: 40)
    if code == 0 && out.isEmpty { return JoinAnswer(nil) }
    let byName = out.isEmpty ? "join timed out (exit \(code))" : out
    // Keep both answers when both routes failed, so the log shows each.
    return JoinAnswer(direct.map { $0 + kByNameAnswer + byName } ?? byName)
}

/// A fresh scan for one saved network, taken right before each join try (the search's
/// own result is ~25 s old by then): the strongest access point with its name that also
/// offers its saved kind of security (accessPointMatchesSaved). nil when none does, or
/// when the saved security cannot be read; the try then goes on by name. An open twin
/// of a saved secured network is never returned.
func rescanWiFi(named ssid: String) -> CWNetwork? {
    guard let iface = CWWiFiClient.shared().interface(withName: kWiFiDevice) else { return nil }
    guard let saved = savedSecurity(of: ssid, profiles: savedProfiles()) else {
        log("Known Wi-Fi \(ssid): its saved security could not be read; not joining an access point directly")
        return nil
    }
    let offers: (CWNetwork) -> OfferedWiFiAuth = { network in offeredWiFiAuth { network.supportsSecurity(rawSecurity($0)) } }
    // A directed lookup can miss a usable access point the full scan hears (seen on this Mac):
    // when it finds none that offers the saved security, look in a full scan too.
    var scan = "directed"
    var hits = ((try? iface.scanForNetworks(withName: ssid)) ?? []).filter { $0.ssid == ssid }
    var matching = hits.filter { accessPointMatchesSaved(saved, offers: offers($0)) }
    if matching.isEmpty {
        let full = ((try? iface.scanForNetworks(withName: nil)) ?? []).filter { $0.ssid == ssid }
        let fullMatching = full.filter { accessPointMatchesSaved(saved, offers: offers($0)) }
        if !fullMatching.isEmpty || hits.isEmpty { scan = "full"; hits = full; matching = fullMatching }
    }
    guard !hits.isEmpty else { return nil }
    if matching.count < hits.count {
        log("Known Wi-Fi \(ssid): \(hits.count - matching.count) of \(hits.count) access point(s) with its name do not offer its saved security; not joining \(matching.isEmpty ? "any directly" : "those")")
    }
    if !matching.isEmpty { log("Known Wi-Fi \(ssid): access point found by the \(scan) scan; trying the direct route") }
    return matching.max { $0.rssiValue < $1.rssiValue }
}

/// CoreWLAN's security type as the plain value the pure mappings take. Exhaustive: a
/// type Apple adds fails the build here instead of silently reading as secured.
func securityKind(_ security: CWSecurity) -> WiFiSecurityKind {
    switch security {
    case .none: return .open
    case .WEP: return .wep
    case .wpaPersonal: return .wpaPersonal
    case .wpaPersonalMixed: return .wpaPersonalMixed
    case .wpa2Personal: return .wpa2Personal
    case .personal: return .personal
    case .dynamicWEP: return .dynamicWEP
    case .wpaEnterprise: return .wpaEnterprise
    case .wpaEnterpriseMixed: return .wpaEnterpriseMixed
    case .wpa2Enterprise: return .wpa2Enterprise
    case .enterprise: return .enterprise
    case .wpa3Personal: return .wpa3Personal
    case .wpa3Enterprise: return .wpa3Enterprise
    case .wpa3Transition: return .wpa3Transition
    case .OWE: return .owe
    case .oweTransition: return .oweTransition
    case .unknown: return .unknown
    @unknown default: return .unknown
    }
}

/// The inverse: CoreWLAN's type for a plain kind, for asking a scan result what it supports.
func rawSecurity(_ kind: WiFiSecurityKind) -> CWSecurity {
    switch kind {
    case .open: return .none
    case .wep: return .WEP
    case .wpaPersonal: return .wpaPersonal
    case .wpaPersonalMixed: return .wpaPersonalMixed
    case .wpa2Personal: return .wpa2Personal
    case .personal: return .personal
    case .dynamicWEP: return .dynamicWEP
    case .wpaEnterprise: return .wpaEnterprise
    case .wpaEnterpriseMixed: return .wpaEnterpriseMixed
    case .wpa2Enterprise: return .wpa2Enterprise
    case .enterprise: return .enterprise
    case .wpa3Personal: return .wpa3Personal
    case .wpa3Enterprise: return .wpa3Enterprise
    case .wpa3Transition: return .wpa3Transition
    case .owe: return .OWE
    case .oweTransition: return .oweTransition
    case .unknown: return .unknown
    }
}

/// The saved security of a network, read from every saved profile of that name (the
/// strictest wins: strictestSavedAuth). nil when the saved profiles cannot be read, or
/// there is none for the name.
func savedSecurity(of ssid: String, profiles: [CWNetworkProfile]?) -> SavedWiFiAuth? {
    guard let profiles else { return nil }
    return strictestSavedAuth(profiles.filter { $0.ssid == ssid }.map { savedWiFiAuth(securityKind($0.security)) })
}

/// The Wi-Fi interface's saved profile list. nil when it cannot be read.
func savedProfiles(_ iface: CWInterface? = CWWiFiClient.shared().interface(withName: kWiFiDevice)) -> [CWNetworkProfile]? {
    iface?.configuration()?.networkProfiles.array as? [CWNetworkProfile]
}

/// Whether the outage bench applies to the network the Mac is on (WiFiHandoff's
/// outageBenchApplies, with the saved profile and the link read here).
func outageBenchApplies(_ ssid: String, iface: CWInterface? = CWWiFiClient.shared().interface(withName: kWiFiDevice)) -> Bool {
    outageBenchApplies(saved: savedSecurity(of: ssid, profiles: savedProfiles(iface)),
                       linkSecurity: iface.map { securityKind($0.security()) } ?? .unknown)
}

/// The Mac is on the saved network `ssid` now: the link has that name AND uses a kind of
/// security the saved profile allows (currentLinkMatchesSaved). An open look-alike with
/// the name does not count. false when the saved security cannot be read.
func onSavedNetwork(_ ssid: String, iface: CWInterface? = CWWiFiClient.shared().interface(withName: kWiFiDevice)) -> Bool {
    guard let iface, iface.ssid() == ssid,
          let saved = savedSecurity(of: ssid, profiles: savedProfiles(iface)) else { return false }
    return currentLinkMatchesSaved(saved, linkSecurity: linkWiFiAuth(securityKind(iface.security())))
}

func setWifiRadio(_ on: Bool) {
    _ = run("/usr/sbin/networksetup", ["-setairportpower", kWiFiDevice, on ? "on" : "off"], timeout: 10)
}

// MARK: - Claude routing (~/.claude/settings.json env)

let kClaudeSettings = NSHomeDirectory() + "/.claude/settings.json"
var kPoolProxy: String {
    let configured = UserDefaults.standard.object(forKey: "claudeGatePort") as? Int
    let port = configured.flatMap { (1024...65535).contains($0) ? $0 : nil } ?? 3457
    return "http://127.0.0.1:\(port)"
}
let kPoolCA = NSHomeDirectory() + "/Library/Application Support/mkcert/rootCA.pem"

/// The gate's live route switch (`pool` or `direct`), the file `maxpool route` also sets.
/// Absent or unreadable reads as `pool`, as the gate itself reads it (rc-gate.js routeMode).
let kGateRouteFile: String = {
    if let explicit = ProcessInfo.processInfo.environment["RC_GATE_ROUTE_FILE"], !explicit.isEmpty { return explicit }
    return NSHomeDirectory() + "/.config/rc-gate-route"
}()

func gateRouteIsDirect() -> Bool {
    guard let data = FileManager.default.contents(atPath: kGateRouteFile),
          let text = String(data: data, encoding: .utf8) else { return false }
    return text.trimmingCharacters(in: .whitespacesAndNewlines) == "direct"
}

/// Pool = settings.json env carries the maxpool proxy AND the gate's route switch is not
/// `direct` (after `maxpool route direct` the gate sends everything to Anthropic, so the menu
/// must not say Pool). Direct otherwise. A missing settings.json is Direct (fresh install);
/// an unparseable one is nil. A click always writes both, so the two agree again.
func claudeRoutingIsPool() -> Bool? {
    guard FileManager.default.fileExists(atPath: kClaudeSettings) else { return false }
    guard let data = FileManager.default.contents(atPath: kClaudeSettings),
          let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return nil }
    let env = root["env"] as? [String: Any] ?? [:]
    return env["HTTPS_PROXY"] as? String == kPoolProxy && !gateRouteIsDirect()
}

/// What the menu tells the user after a Claude routing switch. claude-routing.py writes
/// the settings file and the rc-gate route switch (~/.config/rc-gate-route, the file
/// `maxpool route` also sets). The gate re-reads the switch on every request, so open chats
/// that already go through the gate move in both directions with no restart. Only a Claude
/// process started without HTTPS_PROXY cannot join the gate until it restarts (Pool).
func claudeRoutingNote(isPool: Bool?) -> String? {
    switch isPool {
    case .some(true):  return "Applies to open chats now. Restart Claude once if it was started without the proxy"
    case .some(false): return "Applies to open chats now"
    case .none:        return nil
    }
}

/// Read-modify-write via python so every other key keeps its order and formatting
/// (the file round-trips byte-exact through json indent=2, ensure_ascii=False).
/// Atomic: write a sibling temp file with the same mode, then rename over. The helper
/// also sets the gate's route switch and rolls it back if the settings write fails.
func setClaudeRouting(pool: Bool) -> String? {
    guard let helper = Bundle.main.path(forResource: "claude-routing", ofType: "py") else {
        return "Claude routing helper is missing"
    }
    let (code, out) = run("/usr/bin/python3",
                          [helper, kClaudeSettings, pool ? "pool" : "direct", kPoolProxy, kPoolCA],
                          timeout: 10)
    return code == 0 ? nil : (out.isEmpty ? "exit \(code)" : out)
}

/// Pool mode is only safe when this machine has the rc-gate proxy: its mkcert
/// root CA on disk AND something listening on the gate port. Otherwise flipping
/// to Pool would leave the Claude app unable to connect after its next restart.
/// Returns nil when ready, else a human-readable reason.
func poolPrerequisiteProblem() -> String? {
    guard FileManager.default.fileExists(atPath: kPoolCA) else {
        return "no mkcert root CA — set up tools/rc-gate first"
    }
    // Any HTTP answer (even an error status) means the gate is listening;
    // curl exit 7 = connection refused.
    let (code, _) = run("/usr/bin/curl", ["-s", "-o", "/dev/null", "-m", "2", kPoolProxy + "/"], timeout: 4)
    if code == 7 || code == 28 { return "pool proxy not running on \(kPoolProxy)" }
    return nil
}

func changeCodexRouting(_ action: String) -> (Int32, String) {
    guard let helper = Bundle.main.path(forResource: "codex-routing", ofType: "py") else {
        return (1, "Codex routing helper is missing")
    }
    return run("/usr/bin/python3", [helper, action], timeout: 25)
}

/// Lid is physically closed (clamshell sensor).
func lidClosed() -> Bool {
    let (_, out) = run("/usr/sbin/ioreg", ["-r", "-k", "AppleClamshellState", "-d", "4"], timeout: 5)
    return out.contains("\"AppleClamshellState\" = Yes")
}

/// An external monitor is active (lid closed on purpose to work on a big screen).
func externalDisplayActive() -> Bool {
    var ids = [CGDirectDisplayID](repeating: 0, count: 16)
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(16, &ids, &count) == .success else { return false }
    return ids.prefix(Int(count)).contains { CGDisplayIsBuiltin($0) == 0 }
}

/// Lock the session with the same call as Apple menu → Lock Screen.
/// Falls back to sleeping the display ("require password immediately" is set).
func lockSession() -> String? {
    typealias LockFn = @convention(c) () -> Int32
    if let h = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY),
       let sym = dlsym(h, "SACLockScreenImmediate") {
        _ = unsafeBitCast(sym, to: LockFn.self)()
        return "system lock"
    }
    let (code, out) = run("/usr/bin/pmset", ["displaysleepnow"], timeout: 5)
    if code != 0 { log("displaysleepnow failed (code \(code)): \(out.prefix(120))"); return nil }
    return "display sleep"
}

/// Menu-bar notification; falls back to the in-menu error line if the user
/// hasn't granted notification permission (we never steal focus).
func notify(_ title: String, _ body: String) {
    let content = UNMutableNotificationContent()
    content.title = title
    content.body = body
    content.sound = .default
    let request = UNNotificationRequest(identifier: "maxbar-\(UUID().uuidString)",
                                        content: content, trigger: nil)
    UNUserNotificationCenter.current().add(request)
}

/// Wake an idle iPhone hotspot over Bluetooth — the same private Sharing.framework
/// call the Wi-Fi menu's "Personal Hotspot" entry makes. An idle phone stops
/// accepting joins (networksetup: "Could not find network" / -3900 tmpErr); this
/// brings the hotspot up and hands back its live password, which can differ from
/// the one saved in the keychain. Blocking; call off the main thread.
/// The password is never logged.
enum WakeResult: Sendable {
    case awake(password: String?)
    case failed(String)
}

final class HotspotWaker: NSObject, @unchecked Sendable {
    private let ssid: String
    private let done = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var session: NSObject?
    private var fired = false
    private var result: WakeResult = .failed("phone not seen over Bluetooth")

    static func wake(ssid: String, timeout: TimeInterval = 15) -> WakeResult {
        guard dlopen("/System/Library/PrivateFrameworks/Sharing.framework/Versions/A/Sharing", RTLD_LAZY) != nil,
              let cls = NSClassFromString("SFRemoteHotspotSession") as? NSObject.Type,
              let proto = objc_getProtocol("SFRemoteHotspotClient")
        else { return .failed("Sharing.framework unavailable") }
        class_addProtocol(HotspotWaker.self, proto)
        let w = HotspotWaker(ssid: ssid)
        let s = cls.init()
        w.session = s
        s.setValue(w, forKey: "delegate")
        s.perform(NSSelectorFromString("startBrowsing"))
        _ = w.done.wait(timeout: .now() + timeout)
        s.perform(NSSelectorFromString("stopBrowsing"))
        w.lock.lock(); defer { w.lock.unlock() }
        if w.fired, case .failed("phone not seen over Bluetooth") = w.result { return .failed("phone didn't answer the wake") }
        return w.result
    }

    private init(ssid: String) {
        self.ssid = ssid
        super.init()
    }

    @objc(session:updatedFoundDevices:) func updated(_ s: Any, _ list: Any) {
        lock.lock()
        guard !fired, let session,
              let dev = (list as? [NSObject])?.first(where: { ($0.value(forKey: "deviceName") as? String) == ssid })
        else { lock.unlock(); return }
        fired = true
        lock.unlock()
        // Completion block is (ssid, password, error) — verified on macOS 26 / iPhone 17 Pro Max.
        typealias Enable = @convention(c) (NSObject, Selector, NSObject,
                                           @escaping @convention(block) (AnyObject?, AnyObject?, AnyObject?) -> Void) -> Void
        let sel = NSSelectorFromString("enableHotspotForDevice:withCompletionHandler:")
        guard let imp = session.method(for: sel) else { finish(.failed("enable call missing")); return }
        unsafeBitCast(imp, to: Enable.self)(session, sel, dev) { [self] _, password, error in
            if let e = error as? NSError {
                finish(.failed("wake error \(e.code): \(e.localizedDescription)"))
            } else {
                finish(.awake(password: password as? String))
            }
        }
    }

    private func finish(_ r: WakeResult) {
        lock.lock(); result = r; lock.unlock()
        done.signal()
    }
}

enum DialResult: Sendable {
    case joined
    case cancelled
    case radioRestored      // Wi-Fi was switched off; switched it on, dial next round
    case radioOff           // Wi-Fi is switched off and we were told to leave it
    case failed(String)
}

/// Whether the way back to the phone still holds on `latest`, the path read the caller also
/// judged the route by: no link, or the network Maxbar left the phone for, its name from that
/// read and its saved security checked fresh (returnToPhoneMayDial). An unreadable path never holds.
func returnLinkHolds(_ way: ReturnToPhone, latest: WiFiPath?) -> Bool {
    guard let latest else { return false }
    let onLeftFor = way.leftFor.map { latest.networkName == $0 && onSavedNetwork($0) } ?? false
    return returnToPhoneMayDial(associated: latest.associated, onLeftFor: onLeftFor)
}

func dialHotspot(ssid: String, restoreRadio: Bool, outagePath: WiFiPath? = nil,
                 replacingPhone: Bool = false, returnFor: ReturnToPhone? = nil) -> DialResult {
    let (_, power) = run("/usr/sbin/networksetup", ["-getairportpower", kWiFiDevice])
    guard !Task.isCancelled else { return .cancelled }
    if power.contains("Off") {
        guard restoreRadio else { return .radioOff }
        _ = run("/usr/sbin/networksetup", ["-setairportpower", kWiFiDevice, "on"])
        return .radioRestored
    }
    // An idle phone won't accept a plain join; wake it over Bluetooth first and
    // join with the password it hands back. Falls back to the saved password.
    var args = ["-setairportnetwork", kWiFiDevice, ssid]
    switch HotspotWaker.wake(ssid: ssid) {
    case .awake(let password):
        if let password, !password.isEmpty { args.append(password) }
        Thread.sleep(forTimeInterval: 3)    // let the phone's Wi-Fi come up
    case .failed(let why):
        log("Bluetooth wake of \(ssid) failed: \(why)")
    }
    // networksetup exits 0 even on failure; it prints text only when the join failed.
    // Right after a wake the phone's Wi-Fi can lag a few seconds: retry transient errors.
    var out = ""
    for attempt in 1...3 {
        // Waking a phone can take seconds. Never spend the old outage on a new path.
        if let outagePath {
            let online = replacingPhone || internetReachable()
            let latest = wifiPath()   // one read: the route and the way back are judged on the same link
            guard outagePath.mayDial(on: latest, online: online, replacingPhone: replacingPhone),
                  returnFor.map({ returnLinkHolds($0, latest: latest) }) ?? true,
                  !Task.isCancelled else { return .cancelled }
        }
        let (code, text) = run("/usr/sbin/networksetup", args, timeout: 40)
        out = text.isEmpty && code != 0 ? "join timed out (exit \(code))" : text
        if out.isEmpty { return .joined }
        guard transientPhoneJoinError(out), attempt < 3 else { break }
        Thread.sleep(forTimeInterval: kJoinRetryPauseSeconds)
    }
    return .failed(out)
}

@MainActor
final class MaxbarController: NSObject, NSMenuDelegate {
    private var statusItem: NSStatusItem!
    private var timer: Timer?
    private var fastTimer: Timer?

    private var awake = true            // pmset disablesleep == 1
    private var online = true           // internet reachable
    private var outage = OutageGate()    // failed checks that say the Wi-Fi itself is down
    private var outageLogged = false       // one "No internet" line per outage
    private var vpnOutageLogged = false
    private var joinAttempts = 0
    private var lastError: String?
    private var codexRoutingMode: String?
    private var codexRoutingBusy = false
    private var codexRoutingReadID: UUID?
    private var polling = false
    private var lidWasClosed = false
    private var checkingLid = false
    private var weKilledRadio = false   // we turned Wi-Fi off for lid-closed battery saving
    private var hotspotOutageLogged = false  // one "not re-dialing" line per hotspot outage
    private var hotspotOnlineChecks = 0      // polls on the phone with internet (Wi-Fi look-back pacing)
    // Just joined, or a join that timed out and may still complete: must show internet.
    // `fromTimeout` lets a timed-out join wait out its trial before it is judged;
    // `reached` is set once the Mac is first seen on the target, where its trial starts;
    // `began` fixes when it began, so polls that cannot judge it cannot stretch it for ever
    // while it has not reached the target (once reached, the next poll that can judges it).
    // `ownJoin`: Maxbar's own join answered success or timed out (a late success after a
    // refusal is not counted, since someone may have picked the network meanwhile).
    private var trialWiFi: (ssid: String, at: Date, fromPhone: Bool, fromTimeout: Bool, reached: Bool, began: Date, ownJoin: Bool)?
    private var renderedExclusions: [String]?               // list the exclusion submenu was built from
    private var addingExclusion = false                     // "Add network…" is loading names or showing its dialog
    private var benches = WiFiBenches()                     // saved Wi-Fi that failed: retry after, backing off per repeat
    private var handJoined = false          // "Join hotspot now" chose the phone: stay until the Mac leaves it
    private var offPhonePolls = 0           // consecutive polls off the phone (ends a hand-join)
    private var onHotspotNow = false          // last poll's reading, for the menu text
    private var returningToPhone: ReturnToPhone?   // left a working phone and lost the way: get back
    // Maxbar dialed the phone from a Wi-Fi that failed its checks: if the phone has no internet
    // either, look for Wi-Fi early. Once the Mac goes from a dead phone to a Wi-Fi, that phone
    // is not dialed for 10 minutes (phoneHeldOff).
    private var phoneFallback: String?      // the Wi-Fi Maxbar left; nil once a link works
    private var fallbackHold: PhoneHold?    // the Wi-Fi the Mac went to: the phone waits
    private var fallbackHoldLogged = false
    private var fallbackChoice = 0   // bumped by a user's choice: state taken before it does not survive it
    private var earlyReturnLooked = false   // the first look after the dial was made from the dead phone
    private var lastSearchJoined: String?   // the Wi-Fi the last search joined, for the caller
    // A closed lid weakens the Mac's Wi-Fi (the antennas sit in the display): the
    // office Wi-Fi drops and every search comes up empty (seen 2026-11-14). Anything
    // judged while the lid was closed is forgiven on open, and the open triggers an
    // immediate look for remembered Wi-Fi instead of waiting for the next ~60s round.
    private var benchedWhileLidClosed: Set<String> = []
    private var lookForWiFiNow = false
    // Created and retained on the main run loop. No coordinate or monitoring APIs.
    private let location = CLLocationManager()
    private var canReadWiFiNames: Bool { location.authorizationStatus == .authorizedAlways }
    private var checkingDiscovery = false
    private var discoveryProblem: String?
    /// The user's Personal Hotspot name (UserDefaults; set from the menu).
    /// Empty = auto-join and manual join are inert until a name is set.
    private var hotspot: String {
        get { UserDefaults.standard.string(forKey: kPrefsHotspotSSID) ?? "" }
        set { UserDefaults.standard.set(newValue, forKey: kPrefsHotspotSSID) }
    }

    private var autoJoin: Bool {
        get {
            UserDefaults.standard.object(forKey: kPrefsAutoJoin) == nil
                ? true
                : UserDefaults.standard.bool(forKey: kPrefsAutoJoin)
        }
        set { UserDefaults.standard.set(newValue, forKey: kPrefsAutoJoin) }
    }

    private var lockOnLid: Bool {
        get {
            UserDefaults.standard.object(forKey: kPrefsLockOnLid) == nil
                ? true
                : UserDefaults.standard.bool(forKey: kPrefsLockOnLid)
        }
        set { UserDefaults.standard.set(newValue, forKey: kPrefsLockOnLid) }
    }

    private var nightMuteOn: Bool {
        get { UserDefaults.standard.bool(forKey: kPrefsNightMute) }
        set { UserDefaults.standard.set(newValue, forKey: kPrefsNightMute) }
    }
    private var nightMute = NightMute(owed: Set(UserDefaults.standard.stringArray(forKey: kPrefsNightMuteOwed) ?? []))
    private var checkingNightMute = false
    private var nightMuteFailed = false
    private var unmutableOutputs: [String] = []   // names, for the menu only

    override init() {
        super.init()
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        menu.items = [
            stateItem, .separator(),
            toggleSleepItem, .separator(),
            setHotspotItem, autoJoinItem, joinNowItem, discoveryItem, excludedWiFiItem, wifiStatusItem, errorItem,
            .separator(),
            screenLockItem,
            .separator(),
            nightMuteItem, nightNoteItem, nightHoursItem,
            .separator(),
            claudeRoutingItem, claudeNoteItem,
            codexRoutingItem, codexNoteItem,
            .separator(),
            loginItem, quitItem,
        ].compactMap { $0 }
        // Without an explicit target the actions go up the responder chain and never reach us.
        for item in [toggleSleepItem, setHotspotItem, autoJoinItem, joinNowItem, discoveryItem, screenLockItem, nightMuteItem, nightHoursItem, claudeRoutingItem, codexRoutingItem, loginItem, quitItem] {
            item.target = self
        }
        statusItem.menu = menu
        awake = sleepDisabled() ?? true
        renderMenu()
        refreshCodexRouting()
        if simulatedOutageActive() { log("TEST: simulated outage is ON (expires by itself)") }
        log("Maxbar started (sleep \(awake ? "off" : "normal"), auto-join \(autoJoin ? "on" : "off"), hotspot \"\(hotspot)\")")
        // The system can deliver the reply on a background queue. This logger
        // must not inherit MaxbarController's main-actor isolation.
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { @Sendable granted, err in
            log("Notification permission: \(granted ? "granted" : "denied")\(err.map { " (\($0.localizedDescription))" } ?? "")")
        }

        timer = Timer.scheduledTimer(withTimeInterval: kPollSeconds, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.runChecks() }
        }
        // Lid watcher: with sleep off, closing the lid no longer triggers the system
        // lock (that lock rides on sleep). Check the lid every 2s and lock on close.
        fastTimer = Timer.scheduledTimer(withTimeInterval: kFastPollSeconds, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.checkLid() }
        }
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            log("Mac woke up")
            Task { @MainActor in await self?.checkNightMute() }
        }
        DistributedNotificationCenter.default().addObserver(
            forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in await self?.checkNightMute(locked: true) }
        }
        runChecks()
    }

    /// Two tasks, because poll() can wait minutes on a join.
    private func runChecks() {
        Task { await checkNightMute() }
        Task { await poll() }
    }

    // MARK: - Menu items

    private lazy var stateItem: NSMenuItem = {
        let i = NSMenuItem(title: "…", action: nil, keyEquivalent: "")
        i.isEnabled = false
        return i
    }()

    private lazy var toggleSleepItem = NSMenuItem(
        title: "Stay awake (sleepoff)", action: #selector(toggleSleep), keyEquivalent: "s")

    private lazy var setHotspotItem = NSMenuItem(
        title: "Set hotspot name…", action: #selector(setHotspot), keyEquivalent: "")

    private lazy var autoJoinItem = NSMenuItem(
        title: "Auto-join hotspot on Wi-Fi loss", action: #selector(toggleAutoJoin), keyEquivalent: "")

    private lazy var joinNowItem = NSMenuItem(
        title: "Join hotspot now", action: #selector(joinNow), keyEquivalent: "")

    private lazy var discoveryItem = NSMenuItem(
        title: "Set up Wi-Fi discovery…", action: #selector(checkDiscovery), keyEquivalent: "")

    private lazy var excludedWiFiItem = NSMenuItem(
        title: "Excluded Wi-Fi networks", action: nil, keyEquivalent: "")

    private lazy var wifiStatusItem: NSMenuItem = {
        let i = NSMenuItem(title: "Internet: …", action: nil, keyEquivalent: "")
        i.isEnabled = false
        return i
    }()

    private lazy var errorItem: NSMenuItem = {
        let i = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        i.isEnabled = false; i.isHidden = true
        return i
    }()

    private lazy var screenLockItem = NSMenuItem(
        title: "Lock when lid closes (while awake)", action: #selector(toggleScreenLock), keyEquivalent: "")

    private lazy var nightMuteItem = NSMenuItem(
        title: "Mute sound at night", action: #selector(toggleNightMute), keyEquivalent: "")

    private lazy var nightNoteItem: NSMenuItem = {
        let i = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        i.isEnabled = false; i.isHidden = true
        return i
    }()

    private lazy var nightHoursItem = NSMenuItem(
        title: "Set night hours…", action: #selector(setNightHours), keyEquivalent: "")

    private lazy var claudeRoutingItem = NSMenuItem(
        title: "Claude routing: …", action: #selector(toggleClaudeRouting), keyEquivalent: "")

    private lazy var claudeNoteItem: NSMenuItem = {
        let i = NSMenuItem(title: claudeRoutingNote(isPool: true) ?? "", action: nil, keyEquivalent: "")
        i.isEnabled = false
        return i
    }()

    private lazy var codexRoutingItem = NSMenuItem(
        title: "Codex routing: …", action: #selector(toggleCodexRouting), keyEquivalent: "")

    private lazy var codexNoteItem: NSMenuItem = {
        let item = NSMenuItem(title: "New chats use this now. Open chats keep their route", action: nil, keyEquivalent: "")
        item.isEnabled = false
        return item
    }()

    private lazy var loginItem = NSMenuItem(
        title: "Launch at Login", action: #selector(toggleLogin), keyEquivalent: "")

    private lazy var quitItem = NSMenuItem(
        title: "Quit Maxbar", action: #selector(quit), keyEquivalent: "q")

    // MARK: - Actions

    @objc private func toggleSleep() {
        // Exact sudoers match in /etc/sudoers.d/sleep-control: /usr/bin/pmset -a disablesleep 0|1
        // (see sudoers-example next to this file for the one-time setup).
        let value = awake ? "0" : "1"
        Task {
            let (code, out) = await offMain {
                run("/usr/bin/sudo", ["-n", "/usr/bin/pmset", "-a", "disablesleep", value])
            }
            if code != 0 {
                lastError = "pmset failed: \(out)"
                log("pmset toggle failed (code \(code)): \(out)")
            } else {
                log("Sleep toggled to \(value) via menu bar")
            }
            awake = await offMain { sleepDisabled() } ?? awake
            renderMenu()
        }
    }

    @objc private func setHotspot() {
        let alert = NSAlert()
        alert.messageText = "Personal Hotspot name"
        alert.informativeText = "Your iPhone's hotspot name (iPhone Settings → Personal Hotspot →\n" +
            "Allow Others to Join shows it). Same Apple Account and Bluetooth on are needed\n" +
            "for the wake-before-join. Clear the field to turn dialing off."
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        field.stringValue = hotspot
        alert.accessoryView = field
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        // A menu-bar-only app is never frontmost; without this the dialog opens
        // behind whatever window is active.
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        automaticDial?.cancel()
        hotspot = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        // The hotspot is dialed by its own path and cannot be excluded: drop a stale entry.
        var droppedExclusion = false
        if !hotspot.isEmpty, WiFiExclusionStore().remove(hotspot) {
            droppedExclusion = true
            log("Wi-Fi exclusion dropped: it is now the hotspot name")
        }
        outage = OutageGate()
        forgetPhoneFallback()
        lastError = nil
        log("Hotspot name set to \"\(hotspot)\"")
        renderMenu()
        if droppedExclusion {
            showInfo("Exclusion removed",
                     "\(displaySSID(hotspot)) is your hotspot now. Maxbar dials the hotspot on its own, " +
                     "so it can't be on the excluded list; the exclusion was removed.")
        }
    }

    /// A plain "FYI" dialog for outcomes that are neither errors nor worth a banner.
    private func showInfo(_ title: String, _ text: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        alert.alertStyle = .informational
        alert.addButton(withTitle: "OK")
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }

    /// Check from the actual menu app: a diagnostic launched by a terminal can have
    /// different access. Never reuse these results for a join or change the cooldowns.
    @objc private func checkDiscovery() {
        guard !checkingDiscovery else { return }
        checkingDiscovery = true
        renderMenu()
        Task {
            defer { checkingDiscovery = false; renderMenu() }
            let enabled = await offMain { CLLocationManager.locationServicesEnabled() }
            guard enabled else {
                showInfo("Location Services is off", "macOS requires Location Services to show Wi-Fi names. To use automatic return, turn it on in System Settings → Privacy & Security → Location Services, then choose Set up Wi-Fi discovery again")
                return
            }
            switch location.authorizationStatus {
            case .notDetermined:
                let alert = NSAlert()
                alert.messageText = "Allow Maxbar to find saved Wi-Fi?"
                alert.informativeText = "macOS requires Location access to show Wi-Fi names. Maxbar doesn’t request coordinates. After allowing access, choose Check Wi-Fi discovery to verify it without joining a network"
                alert.addButton(withTitle: "Request access")
                alert.addButton(withTitle: "Cancel")
                NSApp.activate(ignoringOtherApps: true)
                if alert.runModal() == .alertFirstButtonReturn {
                    location.requestWhenInUseAuthorization()
                }
            case .restricted:
                showInfo("Location access is restricted", "Maxbar can’t check for saved Wi-Fi on this Mac")
            case .denied:
                showInfo("Wi-Fi names are unavailable", "To use automatic return, allow Maxbar in System Settings → Privacy & Security → Location Services")
            case .authorizedAlways:
                let survey = await offMain { surveyKnownWiFi(authorized: true) }
                discoveryProblem = survey.problem
                let result = survey.problem ?? discoveryCount(survey.inRange.count, incomplete: survey.incomplete)
                log("Wi-Fi discovery check: \(result); \(survey.detail)")
                showInfo("Wi-Fi discovery", result)
            @unknown default:
                showInfo("Wi-Fi names are unavailable", "Check Location access in System Settings → Privacy & Security")
            }
        }
    }

    @objc private func toggleAutoJoin() {
        autoJoin.toggle()
        if !autoJoin { automaticDial?.cancel(); automaticWiFi?.cancel(); forgetPhoneFallback() }
        log("Auto-join \(autoJoin ? "enabled" : "disabled")")
        renderMenu()
    }

    private var automaticWiFi: Task<(join: (JoinOutcome, JoinStop?), route: String, onTarget: Bool)?, Never>?
    private var automaticDial: Task<DialResult, Never>?
    private var manualJoining = false
    private var manualAttempt = 0

    @objc private func joinNow() {
        guard !manualJoining else { return }
        let ssid = hotspot
        guard !ssid.isEmpty else {
            lastError = "set the hotspot name first (Set hotspot name…)"
            renderMenu()
            return
        }
        let pendingWiFi = automaticWiFi
        pendingWiFi?.cancel()
        let pending = automaticDial
        pending?.cancel()
        manualJoining = true
        forgetPhoneFallback()
        Task {
            // An association already submitted to macOS cannot be recalled. Let it
            // settle before issuing the manual request so the last choice wins.
            _ = await pendingWiFi?.value
            _ = await pending?.value
            defer { manualJoining = false; statusItem.button?.title = ""; renderMenu() }
            // The phone often stops accepting joins when idle; a single networksetup
            // call fails the moment the user taps it. A join can succeed up to
            // ~3 min later (user wakes the phone, taps Allow Others to Join).
            for attempt in 1...4 {
                manualAttempt = attempt
                switch await offMain({ dialHotspot(ssid: ssid, restoreRadio: true) }) {
                case .cancelled: return
                case .joined:
                    lastError = nil
                    offPhonePolls = 0
                    handJoined = true   // you chose the phone (owner 2026-11-10): no time limit
                    trialWiFi = nil
                    returningToPhone = nil
                    log("Manual join OK (attempt \(attempt))")
                    notify("Joined \(ssid)", "Hotspot connected")
                    return
                case .radioRestored:
                    lastError = "Wi-Fi was off — switched it on, retrying…"
                    log("Manual join: Wi-Fi was off, switched it on")
                case .radioOff:
                    lastError = "Wi-Fi is switched off"
                    log("Manual join aborted: Wi-Fi radio is off")
                    return
                case .failed(let why):
                    lastError = why
                    log("Manual join attempt \(attempt) failed: \(why.prefix(160))")
                }
                if attempt < 4 {
                    statusItem.button?.title = " ⏳"
                    try? await Task.sleep(for: .seconds(8))
                }
            }
            notify("Couldn't join \(ssid)",
                   "The phone isn't accepting. Wake the iPhone and keep Personal Hotspot on, then click Join again.")
            log("Manual join: gave up after 4 attempts — phone not broadcasting")
        }
    }

    @objc private func toggleLogin() {
        do {
            if SMAppService.mainApp.status == .enabled {
                try SMAppService.mainApp.unregister()
            } else {
                try SMAppService.mainApp.register()
            }
            log("Launch at login now \(SMAppService.mainApp.status == .enabled ? "on" : "off")")
        } catch {
            lastError = "login item failed: \(error.localizedDescription)"
            log("login item failed: \(error)")
        }
        renderMenu()
    }

    @objc private func toggleScreenLock() {
        lockOnLid.toggle()
        log("Lock on lid close \(lockOnLid ? "enabled" : "disabled")")
        renderMenu()
    }

    @objc private func toggleClaudeRouting() {
        guard let isPool = claudeRoutingIsPool() else {
            lastError = "can't read ~/.claude/settings.json"
            renderMenu()
            return
        }
        Task {
            // Switching back to Direct is always allowed; switching to Pool only
            // when the proxy is actually there (probe runs off the main thread).
            if !isPool, let why = await offMain({ poolPrerequisiteProblem() }) {
                lastError = "Pool not available: \(why)"
                log("Claude routing: refused Pool — \(why)")
                renderMenu()
                return
            }
            if let err = await offMain({ setClaudeRouting(pool: !isPool) }) {
                lastError = "Claude routing change failed: \(err.prefix(100))"
                log("Claude routing change failed: \(err)")
            } else {
                lastError = nil
                log("Claude routing set to \(isPool ? "Direct" : "Pool")")
            }
            renderMenu()
        }
    }

    private func refreshCodexRouting() {
        guard !codexRoutingBusy, codexRoutingReadID == nil else { return }
        let readID = UUID()
        codexRoutingReadID = readID
        Task {
            let (code, mode) = await offMain { changeCodexRouting("status") }
            guard codexRoutingReadID == readID else { return }
            codexRoutingReadID = nil
            codexRoutingMode = code == 0 ? mode : nil
            renderMenu()
        }
    }

    @objc private func toggleCodexRouting() {
        guard !codexRoutingBusy, let mode = codexRoutingMode else { return }
        let action = mode == "Pool" ? "direct" : "pool"
        codexRoutingReadID = nil
        codexRoutingBusy = true
        renderMenu()
        Task {
            let (code, result) = await offMain { changeCodexRouting(action) }
            if code == 0 {
                codexRoutingMode = result
                lastError = nil
                log("Codex routing set to \(result)")
            } else {
                lastError = "Codex routing: \(result.prefix(110))"
                log("Codex routing change failed: \(result)")
            }
            codexRoutingBusy = false
            renderMenu()
        }
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }

    // MARK: - Night mute

    @objc private func toggleNightMute() {
        nightMuteOn.toggle()
        log("Night mute \(nightMuteOn ? "enabled" : "disabled")")
        renderMenu()
        Task { await checkNightMute() }
    }

    @objc private func setNightHours() {
        let saved = NightHours(defaults: .standard)
        let calendar = Calendar.autoupdatingCurrent
        func picker(_ minute: Int) -> NSDatePicker {
            let p = NSDatePicker()
            p.datePickerStyle = .textFieldAndStepper
            p.datePickerElements = .hourMinute
            p.dateValue = nightTime(minute)
            return p
        }
        let from = picker(saved.from), until = picker(saved.until)
        let row = NSStackView(views: [NSTextField(labelWithString: "From"), from, NSTextField(labelWithString: "to"), until])
        row.frame = NSRect(origin: .zero, size: row.fittingSize)
        let alert = NSAlert()
        alert.messageText = "Night hours"
        alert.informativeText = "Maxbar mutes sound between these times, then turns it back on. " +
            "If you unmute at night, sound stays on until you lock the screen"
        alert.accessoryView = row
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Cancel")
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        guard let hours = NightHours(from: minuteOfDay(from.dateValue, calendar: calendar),
                                     until: minuteOfDay(until.dateValue, calendar: calendar)) else {
            showInfo("Night hours not saved", "Choose two different times")
            return
        }
        hours.save(to: .standard)
        log("Night mute hours set")
        renderMenu()
        Task { await checkNightMute() }
    }

    /// A fixed winter day, so that a clock change never moves or skips the time shown.
    private func nightTime(_ minute: Int) -> Date {
        let day = DateComponents(year: 2026, month: 1, day: 15, hour: minute / 60, minute: minute % 60)
        return Calendar.autoupdatingCurrent.date(from: day) ?? Date()
    }

    /// Runs every 15s, at launch, on wake, when the screen locks and after a menu change.
    /// Off or outside the hours it only restores what Maxbar muted.
    private func checkNightMute(locked: Bool = sessionLocked()) async {
        let on = nightMuteOn, night = on && NightHours(defaults: .standard).contains(Date())
        guard !checkingNightMute, on || nightMute != NightMute() else { return }
        checkingNightMute = true
        defer { checkingNightMute = false }
        let before = nightMute
        let (after, done, unmutable) = await offMain {
            var state = before
            let found = soundOutputs()
            let done = state.step(night: night, locked: locked, outputs: found.outputs, save: saveNightMuteOwed) {
                setSoundOutput($0, muted: $1)
            }
            return (state, done, found.unmutable)
        }
        nightMute = after
        if after.owed != before.owed { saveNightMuteOwed(after.owed) }
        if unmutable != unmutableOutputs { unmutableOutputs = unmutable; renderMenu() }
        if done.muted > 0 { log("Night mute: muted \(done.muted) output(s)") }
        if done.unmuted > 0 { log("Night mute: sound back on for \(done.unmuted) output(s)") }
        if done.failed > 0, !nightMuteFailed { log("Night mute: \(done.failed) output(s) did not change yet; checking again every 15s") }
        nightMuteFailed = done.failed > 0
    }

    // MARK: - State

    /// Lid watcher: every 2s.
    /// - Sleep off: closing the lid no longer triggers the system lock (that lock
    ///   rides on sleep) — lock it ourselves.
    /// - Sleep on + riding the phone hotspot: a closed lid sleeps the Mac, but
    ///   maintenance wakes keep re-associating to the hotspot all night, waking
    ///   the phone's hotspot too. Turn the radio off; restore it on lid open.
    func checkLid() async {
        guard !checkingLid else { return }
        checkingLid = true
        defer { checkingLid = false }

        let closed = await offMain { lidClosed() }
        let wasClosed = lidWasClosed
        defer { lidWasClosed = closed }

        if !closed, wasClosed {
            forgivePhoneFallback()
            if !benchedWhileLidClosed.isEmpty {
                for ssid in benchedWhileLidClosed { benches.clear(ssid) }
                log("Lid opened — giving \(benchedWhileLidClosed.sorted().joined(separator: ", ")) another chance")
                benchedWhileLidClosed = []
            }
            lookForWiFiNow = true
            // Let the radio re-hear the networks for a few seconds, then look.
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(5))
                await self?.poll()
            }
        }

        if closed, !lidWasClosed, lockOnLid, awake, !sessionLocked() {
            if externalDisplayActive() {
                log("Lid closed with external monitor — not locking")
            } else if let how = lockSession() {
                try? await Task.sleep(for: .seconds(1))
                log("Lid closed — locked via \(how), lock screen up: \(sessionLocked() ? "yes" : "NO")")
            }
            return
        }

        if closed, !awake {
            if !weKilledRadio, await offMain({ onPhoneHotspot() && wifiRadioOn() }) {
                await offMain { setWifiRadio(false) }
                weKilledRadio = true
                log("Lid closed (sleep-on) while on phone hotspot — Wi-Fi off to save both batteries")
            }
        } else if !closed, weKilledRadio {
            await offMain { setWifiRadio(true) }
            weKilledRadio = false
            log("Lid opened — Wi-Fi back on")
        }
    }

    /// A timed-out trial that never reached the target and could not be judged for longer
    /// than its deadline (polls discarded because the route changed, or held by a VPN) is
    /// retired: inconclusive, so the network is not benched and nothing is dialed. One that
    /// reached the target is judged by the next poll that can (timedOutTrialRetires).
    private func retireOvertimedTrial() {
        guard let trial = trialWiFi, trial.fromTimeout,
              timedOutTrialRetires(reached: trial.reached, sinceBegan: Date().timeIntervalSince(trial.began),
                                   trialSeconds: kWiFiTrialSeconds) else { return }
        log("\(trial.ssid): the timed-out join could not be judged in time; dropping it")
        trialWiFi = nil
    }

    /// Bench a Wi-Fi that failed, backing off per kind up to the cap (a car
    /// Wi-Fi with no uplink stays in range for hours); see WiFiBenches and benchSeconds.
    /// A pass resets it.
    private func bench(_ ssid: String, now: Date, why: String, kind: WiFiBenchKind = .failed, noInternet: Bool = false) {
        let secs = benches.bench(ssid, kind: kind, now: now, noInternet: noInternet)
        if lidWasClosed { benchedWhileLidClosed.insert(ssid) }
        let until = ISO8601DateFormatter().string(from: now.addingTimeInterval(secs))
        log("\(ssid) \(why) — \(benchDurationText(secs)) cooldown until \(until)\(lidWasClosed ? " (or until the lid opens)" : "")")
    }

    /// A choice that is the user's (a manual join, a new hotspot name, Auto-join off) ends
    /// any way back from the phone and any hold on it.
    private func forgetPhoneFallback() {
        fallbackChoice += 1
        phoneFallback = nil
        fallbackHold = nil
        fallbackHoldLogged = false
    }

    /// The lid opened: a phone or Wi-Fi judged with the lid closed (weak antennas) may be fine
    /// now. Drop the way back and the hold, and let the next look try that Wi-Fi at once.
    private func forgivePhoneFallback() {
        for name in (fallbackHold?.wifis ?? []).union(phoneFallback.map { [$0] } ?? []) { benches.clear(name) }
        forgetPhoneFallback()
    }

    /// Join the best remembered Wi-Fi in range, trying each candidate in order.
    /// true = joined; the join then gets a trial period before the watchdog trusts it.
    /// `deadPhone`: the Mac is on a phone with no internet. A Wi-Fi paused only for having no
    /// internet is tried again now; one macOS refused waits its refusal pause out. Every other
    /// check still applies. Sets `lastSearchJoined` to the Wi-Fi it joined.
    @discardableResult
    private func tryKnownWiFi(reason: String, fromPhone: Bool, benchCurrent: Bool = false, lookStarted: Date,
                              path: WiFiPath, deadPhone: Bool = false) async -> Bool {
        lastSearchJoined = nil
        let authorized = canReadWiFiNames
        let survey = await offMain { surveyKnownWiFi(authorized: authorized) }
        let recovered = fromPhone ? false : await offMain { internetReachable() }
        let latest = await offMain { wifiPath() }
        guard autoJoin, !manualJoining, !handJoined, latest == path, !recovered else {
            log("Wi-Fi search cancelled (\(reason)): path changed=\(latest != path), recovered=\(recovered), automatic=\(autoJoin && !manualJoining && !handJoined)")
            outage = OutageGate()
            return false
        }
        // A failed search for alternatives doesn't clear the current network's outage. Only the
        // saved network itself is benched (name and saved security), never a look-alike's name.
        if benchCurrent, let current = path.networkName, benches.benched(current, now: Date()) == nil,
           await offMain({ outageBenchApplies(current) }) {
            bench(current, now: Date(), why: "has no internet", noInternet: true)
        }
        discoveryProblem = survey.problem
        if let problem = survey.problem {
            log("Wi-Fi search (\(reason)) unavailable: \(problem); \(survey.detail)")
            return false
        }
        guard path.canTrySavedWiFi else {
            log("Wi-Fi search (\(reason)): current name unavailable; skipping possible retry of failed link")
            return false
        }
        let stored = WiFiExclusionStore().read()
        if stored.dropped > 0 { log("Wi-Fi exclusion list: \(stored.dropped) unreadable entr(ies) ignored") }
        let excluded = stored.names
        // From a phone with no internet, a Wi-Fi paused only for having no internet is worth
        // another try: the phone is no better. A pause for a join macOS refused still stands.
        let cooldown = benches.benchedNames(now: Date()).filter { !(deadPhone && benches.retryableFromDeadPhone($0, now: Date())) }
        let candidates = eligibleWiFiCandidates(
            inRange: uniqueInOrder(survey.inRange), current: path.networkName ?? path.phoneName,
            cooldown: cooldown, excluded: excluded)
        let heldBack = excludedInRange(inRange: survey.inRange, excluded: excluded)
        let benchedNow = benches.benchedNames(now: Date())
        let cooling = survey.inRange.filter { benchedNow.contains($0) }.count
        log("Wi-Fi search (\(reason)): \(survey.inRange.count) saved in range, \(cooling) cooling down, " +
            "\(heldBack.count) excluded, \(candidates.count) eligible; \(survey.detail)")
        for ssid in candidates {
            guard await offMain({ wifiPath() }) == path, canReadWiFiNames, autoJoin, !manualJoining, !handJoined else {
                log("Automatic Wi-Fi join cancelled: path or selection changed")
                outage = OutageGate()
                return false
            }
            // The list can change during the ~25s search: look again right before joining.
            if WiFiExclusionStore().contains(ssid) { log("Automatic Wi-Fi join of \(ssid) skipped: excluded meanwhile (nothing sent)"); continue }
            // Every try scans for the network again right before joining it, and the
            // user's exclusion is re-read after that scan, before anything is sent to macOS.
            // A network macOS already refused gets one try per look, not three.
            let attempts = joinTries(priorRefusals: benches.repeats(ssid, kind: .refused))
            let outageSearch = !fromPhone   // only leaving an online phone is intentional
            let join = Task.detached(priority: .utility) { () -> (join: (JoinOutcome, JoinStop?), route: String, onTarget: Bool)? in
                guard !Task.isCancelled else { return nil }
                var route = "none"   // the path the last try took, for the log
                func liveGate() -> JoinGate {
                    // Probe first: never spend a path snapshot taken before a blocking probe.
                    let recovered = outageSearch && internetReachable()
                    let latest = wifiPath()
                    let onTarget = onSavedNetwork(ssid)
                    let excluded = WiFiExclusionStore().contains(ssid)
                    return joinGate(cancelled: Task.isCancelled, excluded: excluded, recovered: recovered,
                                    onTarget: onTarget, linkStop: path.retryStop(on: latest))
                }
                var result = joinRetryingTransient(
                    attempts: attempts,
                    attempt: {
                        // The rescan takes a moment, so the user's choice is read AFTER it, and
                        // again before the by-name route: right before anything goes to macOS.
                        let network = rescanWiFi(named: ssid)
                        return joinWiFi(network: network, name: ssid, route: &route, gate: liveGate)
                    },
                    pause: { Thread.sleep(forTimeInterval: kJoinRetryPauseSeconds) },
                    stillWanted: {
                        if Task.isCancelled { return .notWanted }
                        if WiFiExclusionStore().contains(ssid) { return .notWanted }
                        if onSavedNetwork(ssid) { return .joined }
                        return path.retryStop(on: wifiPath())
                    })
                // A switch can finish after the last try answered: look once more before
                // judging the join failed.
                let onTargetAtEnd = result.outcome.error != nil && onSavedNetwork(ssid)
                if result.stop == nil, lateSuccessAfterFailure(error: result.outcome.error, onTarget: onTargetAtEnd) {
                    result.stop = .joined
                }
                return (result, route, onTargetAtEnd)
            }
            automaticWiFi = join
            let attempt = await join.value
            automaticWiFi = nil
            guard !join.isCancelled, !manualJoining, autoJoin, let (result, stop) = attempt?.join, let route = attempt?.route else {
                let sent = attempt.map { a -> String in
                    guard a.route != "none" else { return " (nothing sent)" }
                    return " (after \(a.route): \(a.join.0.error.map { String(joinAnswerForLog($0).prefix(400)) } ?? "joined"))"
                } ?? " (nothing sent)"
                log("Automatic Wi-Fi join of \(ssid) cancelled: Auto-join off or a newer selection\(sent)")
                outage = OutageGate()
                return false
            }
            // Checked first: a refusal whose switch went through anyway. The answer
            // still carries the refusal, so every later branch would misread it.
            if stop == .joined {
                let answer = result.error.map { ": \(String(joinAnswerForLog($0).prefix(400)))" } ?? ""
                lastSearchJoined = ssid
                log("Joined known Wi-Fi \(ssid) (\(reason)): the switch finished after \(result.tries) tr\(result.tries == 1 ? "y" : "ies") (last route \(route)\(answer))")
                benches.forgetRefusals(ssid)
                returningToPhone = nil   // this trial owns the way back now
                trialWiFi = (ssid, Date(), fromPhone, false, true, Date(), false)
                outage = OutageGate()
                hotspotOnlineChecks = 0
                lastError = nil
                return true
            }
            // The Mac was on the network before anything was sent (picked by hand, or macOS joined
            // it): not Maxbar's join, so no trial and no way back is owed.
            if stop == .alreadyOn {
                log("Automatic Wi-Fi join of \(ssid) not sent (\(reason)): the Mac is on it already")
                outage = OutageGate()
                return false
            }
            // An outage search: internet came back on the current link, so stay on it. A refusal
            // already received still sits out its pause.
            if stop == .recovered {
                let sent = result.error.map { " (after \(route): \(joinAnswerForLog($0).prefix(400)))" } ?? " (nothing sent)"
                log("Automatic Wi-Fi join of \(ssid) stopped (\(reason)): internet came back on the current link\(sent)")
                if let err = result.error {
                    let transient = isTransientJoinError(err)
                    bench(ssid, now: transient ? lookStarted : Date(), why: transient ? "was refused for now" : "didn't join",
                          kind: transient ? .refused : .failed)
                }
                outage = OutageGate()
                return false
            }
            // Excluded while the join was in progress (after a rescan, or between tries):
            // leave it alone, no bench. A task-level cancel is caught by the guard above.
            if stop == .notWanted {
                let sent = result.error.map { " (after \(route): \(joinAnswerForLog($0).prefix(400)))" } ?? ""
                log("Automatic Wi-Fi join of \(ssid) stopped: excluded meanwhile\(sent)")
                // A try was sent and failed: it can have knocked the Mac off the phone, so the
                // way back still applies (no bench: the user excluded the network).
                if fromPhone, result.error != nil { returningToPhone = ReturnToPhone(leftFor: nil) }   // from no link only
                continue
            }
            // Stopped before anything went to macOS: the link changed or could not be read
            // right after the rescan. Not a refusal; a later look decides afresh.
            if let stop, result.error == nil {
                let why = stop == .movedAway ? "the Wi-Fi link changed" : "the Wi-Fi link could not be read"
                log("Automatic Wi-Fi join of \(ssid) not sent (\(reason)): \(why)")
                if stop == .movedAway { returningToPhone = nil }   // a link someone picked: no way back is owed
                outage = OutageGate()
                return false
            }
            // A refusal that ended without another try (the Wi-Fi link changed, or the link
            // could not be read) still sits out the short pause.
            if result.error != nil, let stop {
                // .movedAway is any change of the link: another network, a new address, a VPN.
                let why = stop == .movedAway ? "the Wi-Fi link changed" : "the Wi-Fi link could not be read"
                log("Known Wi-Fi \(ssid) in range (\(reason)) but join (\(route)) stopped after \(result.tries) tr\(result.tries == 1 ? "y" : "ies"): \(why)\(result.error.map { " (\(joinAnswerForLog($0).prefix(400)))" } ?? "")")
                bench(ssid, now: result.transient ? lookStarted : Date(), why: result.transient ? "was refused for now" : "didn't join",
                      kind: result.transient ? .refused : .failed)
                // From no link only (any associated link drops it), so a route change on the phone
                // that then loses the link still gets the Mac back.
                if fromPhone { returningToPhone = ReturnToPhone(leftFor: nil) }
                outage = OutageGate()
                return false
            }
            if let err = result.error {
                // A timeout is neither a refusal nor a verdict: the switch may still be
                // completing. Hand it to the trial, which waits kWiFiTrialSeconds before
                // judging (trialDecision): a join that has not reached the Wi-Fi by then is
                // a refusal wherever the Mac is; one that reached it with no internet is
                // benched and the Mac goes back to the phone.
                if timedOutJoin(err) {
                    log("Known Wi-Fi \(ssid) in range (\(reason)): join (\(route)) timed out after \(result.tries) tr\(result.tries == 1 ? "y" : "ies") (\(String(joinAnswerForLog(err).prefix(400)))); checking the link over the trial period")
                    returningToPhone = nil   // this trial owns the way back now
                    // Already seen on the proven target at the last check: the trial is reached from now.
                    let reachedNow = attempt?.onTarget == true
                    if reachedNow { benches.forgetRefusals(ssid) }
                    trialWiFi = (ssid, Date(), fromPhone, true, reachedNow, Date(), true)
                    lastSearchJoined = ssid
                    outage = OutageGate()
                    hotspotOnlineChecks = 0
                    return true
                }
                log("Known Wi-Fi \(ssid) in range (\(reason)) but join (\(route)) failed after \(result.tries) tr\(result.tries == 1 ? "y" : "ies"): \(joinAnswerForLog(err).prefix(400))")
                bench(ssid, now: result.transient ? lookStarted : Date(), why: result.transient ? "was refused for now" : "didn't join",
                      kind: result.transient ? .refused : .failed)
                // A failed join can knock the Mac off the phone: make sure it gets back.
                // From no link only: a link that stayed in place, or one someone picked, owes nothing.
                if fromPhone { returningToPhone = ReturnToPhone(leftFor: nil) }
                continue
            }
            lastSearchJoined = ssid
            log("Joined known Wi-Fi \(ssid) (\(reason), \(route))")
            benches.forgetRefusals(ssid)
            returningToPhone = nil   // this trial owns the way back now
            trialWiFi = (ssid, Date(), fromPhone, false, true, Date(), true)
            outage = OutageGate()
            hotspotOnlineChecks = 0
            lastError = nil
            return true
        }
        return false
    }

    /// Watchdog dial of the phone. `onlyIfOffline`: every ordinary reason to dial is
    /// "no internet", so confirm it right before waking the phone. The one exception
    /// is getting off a stranger's iPhone, which has internet by definition.
    /// `returnFor`: the way back Maxbar owes after leaving the phone. The link is proven again on
    /// the same path read right before the dial and before each try (returnLinkHolds).
    private func dialPhone(onlyIfOffline: Bool = true, path: WiFiPath, returnFor: ReturnToPhone? = nil) async {
        let ssid = hotspot
        guard autoJoin, !manualJoining, !ssid.isEmpty else { return }
        let recovered = onlyIfOffline ? await offMain { internetReachable() } : false
        let latest = await offMain { wifiPath() }
        let returnHolds = await offMain { returnFor.map { returnLinkHolds($0, latest: latest) } ?? true }
        guard autoJoin, !manualJoining, ssid == hotspot, returnHolds,
              path.mayDial(on: latest, online: recovered, replacingPhone: !onlyIfOffline) else {
            log("Automatic phone join cancelled: path, connectivity or selection changed")
            outage = OutageGate()
            return
        }
        let restoreRadio = awake
        let task = Task.detached(priority: .utility) {
            dialHotspot(ssid: ssid, restoreRadio: restoreRadio, outagePath: path, replacingPhone: !onlyIfOffline, returnFor: returnFor)
        }
        automaticDial = task
        let outcome = await task.value
        automaticDial = nil
        guard !task.isCancelled else {
            if case .joined = outcome { log("Phone join was already submitted before cancellation") }
            else { log("Automatic phone join cancelled by a newer selection") }
            outage = OutageGate()
            return
        }
        switch outcome {
        case .cancelled:
            log("Automatic phone join cancelled after wake: path or connectivity changed")
            outage = OutageGate()
        case .joined:
            log("Joined \(ssid) after \(joinAttempts + 1) attempt(s)")
            joinAttempts = 0
            outage = OutageGate()       // give the new link time before re-dialing
            lastError = nil
        case .radioRestored:
            log("Wi-Fi radio was off — turned it back on")
            lastError = nil
        case .radioOff:
            lastError = "Wi-Fi is switched off"
        case .failed(let why):
            joinAttempts += 1
            if joinAttempts % 4 == 1 { log("Join attempt \(joinAttempts) failed: \(why.prefix(120))") }
            lastError = why
            // Every 8 failed tries, cycle the radio: airportd's scan can go stale
            // exactly when an idle iPhone hotspot half-wakes.
            if joinAttempts % 8 == 0, await offMain({
                wifiRadioOn() && wifiPath() == path && !internetReachable() && wifiPath() == path
            }), autoJoin, !manualJoining {
                log("Still unreachable after \(joinAttempts) tries — cycling Wi-Fi radio for a fresh scan")
                await offMain {
                    setWifiRadio(false)
                    Thread.sleep(forTimeInterval: 2)
                    setWifiRadio(true)
                }
            }
        }
    }

    /// Poll world state, drive the watchdog, refresh the icon.
    func poll() async {
        guard !polling else { return }
        polling = true
        defer { polling = false }

        let pollStarted = Date()   // dates a refusal found here, so its pause ends before the next look
        let prevAwake = awake
        let prevOnline = online
        // The path is read on both sides of the internet check: a check that spans a
        // VPN connecting or dropping says nothing about the path we end up on.
        let before = await offMain { wifiPath() }
        let (nowAwake, probe) = await offMain { (sleepDisabled(), internetProbe()) }
        awake = nowAwake ?? awake
        online = probe.online

        if prevAwake != awake { log("pmset state changed: \(awake ? "awake (sleepoff)" : "normal (sleepon)")") }
        if prevOnline != online { log(online ? "Internet back" : "Internet lost") }

        // Watchdog. Order of preference: the Wi-Fi we're on → any other remembered
        // Wi-Fi in range → the phone (last resort, stay-awake mode only). While on a
        // phone link — however it got there (the app, macOS's own auto-join, an app
        // restart) — a remembered Wi-Fi in range wins (owner 2026-11-10). Only a phone
        // you joined with "Join hotspot now" is left alone until the Mac leaves it.
        let after = await offMain { wifiPath() }
        outage.observe(before: before, after: after, online: online, slow: probe.slow)
        guard let path = after, before == path else {
            log("Wi-Fi or VPN route changed or unreadable during probe; discarding result")
            retireOvertimedTrial()
            if let trial = trialWiFi, trialClockMayRestart(fromTimeout: trial.fromTimeout, reached: trial.reached) { trialWiFi?.at = Date() }
            renderMenu()
            return
        }
        let onHotspot = path.isPhone
        onHotspotNow = onHotspot
        // A timed-out join is judged by the trial below (it may still complete, and a
        // refusal re-dials nothing), so only a join that went through ends here.
        if path.protectedByTunnel && online && onHotspot, let trial = trialWiFi, !trial.fromTimeout || trial.reached,
           trialOwnPhone(path, target: trial.ssid, hotspot: hotspot) {
            // Do not redial through a live VPN or let a bounced trial block later scans.
            bench(trial.ssid, now: Date(), why: "led to a phone hotspot")
            trialWiFi = nil
        }
        if path.protectedByTunnel && !online {
            if !vpnOutageLogged { log("Wi-Fi connected through tunnel; holding automatic failover") }
            vpnOutageLogged = true
            returningToPhone = nil
            retireOvertimedTrial()
            if let trial = trialWiFi, trialClockMayRestart(fromTimeout: trial.fromTimeout, reached: trial.reached) { trialWiFi?.at = Date() }
            renderMenu()
            return
        }
        if vpnOutageLogged { log("Tunnel hold ended; checking the current route afresh") }
        vpnOutageLogged = false
        if path.router != nil || !path.associated { offPhonePolls = onHotspot ? 0 : offPhonePolls + 1 }
        if offPhonePolls >= 2 { handJoined = false }
        // Another network was picked (by hand, or by macOS): nothing is owed. A link that
        // dropped, or has no address yet right after the dial, picks nothing.
        // Also once the Mac is back (the hold is set): a phone joined after that was picked by someone.
        if path.associated, path.router != nil, !onHotspot,
           path.networkName != phoneFallback || fallbackHold != nil { phoneFallback = nil }
        if onHotspot || online { returningToPhone = nil }
        // Back to the phone only from no link or the very Wi-Fi we left it for: on any other
        // network (picked by hand, or by macOS) the ordinary outage rules decide.
        if let way = returningToPhone {
            if !(await offMain { returnLinkHolds(way, latest: path) }) {
                log("Not returning to the phone: the Mac is on another network now")
                returningToPhone = nil
            }
        }
        let now = Date()
        benches.expire(now: now)
        var dialNow = false

        // Just switched to a Wi-Fi network: it must show internet within ~45s.
        if let trial = trialWiFi {
            if online && !onHotspot && !path.canVerifyTrial(source: probe.localAddress) {
                log("Wi-Fi trial ended: online, probe not verified on Wi-Fi")
                trialWiFi = nil
            } else {
                let target = trial.ssid
                let onTarget = path.networkName == target ? await offMain { onSavedNetwork(target) } : false
                let ownPhone = trialOwnPhone(path, target: target, hotspot: hotspot)
                let link = trialLink(fromTimeout: trial.fromTimeout, onPhone: ownPhone, associated: path.associated,
                                     currentName: path.networkName, target: target, onSavedNetwork: onTarget)
                let reached = trialReached(link: link)
                // A timed-out trial starts its internet trial when the Mac is first seen on the target.
                if trial.fromTimeout, reached, !trial.reached {
                    trialWiFi?.at = now; trialWiFi?.reached = true
                    benches.forgetRefusals(trial.ssid)   // the join went through: refusals start over, as for any join
                }
                let since = reached && !trial.reached ? 0 : now.timeIntervalSince(trial.at)
                switch trialDecision(link: link, online: online, elapsed: since, trialSeconds: kWiFiTrialSeconds,
                                     fromTimeout: trial.fromTimeout, reached: trial.reached || reached) {
                case .inconclusive:
                    // Another network answers: not a verdict on the target, nothing dialed. Another phone
                    // after a join that went through still benches the target (benchOnOtherPhone).
                    if benchOnOtherPhone(onPhoneSubnet: onHotspot, ownPhone: ownPhone, wentThrough: !trial.fromTimeout || trial.reached || reached) {
                        bench(trial.ssid, now: now, why: "did not hold (the Mac ended up on another phone hotspot)")
                    }
                    let seen = onHotspot ? "on another phone hotspot" : path.networkName == nil ? "on a network whose name cannot be read"
                        : path.networkName == target ? "on its name, but its saved security did not match" : "on another network"
                    log("\(trial.ssid): the join could not be judged (the Mac is \(seen), with internet); dropping it")
                    trialWiFi = nil
                case .leftTarget:
                    // The join went through, then the Mac sat on another network with no internet
                    // for the whole trial: the target did not hold. Bench it so the next look does
                    // not join it again at once; dial nothing over the network the Mac is on.
                    bench(trial.ssid, now: now, why: "did not hold (the Mac ended up on another network)")
                    trialWiFi = nil
                case .watching:
                    break
                case .passed:
                    log("\(trial.ssid): internet OK")
                    benches.clear(trial.ssid)
                    trialWiFi = nil
                case .refused:
                    // The timed-out join never reached the Wi-Fi: a refusal, so a short
                    // pause, dated from this poll's start so it ends before the next look.
                    // Still on the phone: nothing to re-dial. On another network (someone's
                    // choice, or macOS's): leave it. Dropped to no link after leaving a phone
                    // we came from: get back to it on the next poll.
                    log("\(trial.ssid): the timed-out join did not go through")
                    bench(trial.ssid, now: pollStarted, why: "was refused for now", kind: .refused)
                    trialWiFi = nil
                    if trial.fromPhone && !path.associated { returningToPhone = ReturnToPhone(leftFor: nil) }   // never over a network someone picked
                case .fellToPhone:
                    // A late observation may be a manual selection. Only a confirmed trial can
                    // replace a phone, and mayDial requires the same readable name after wake.
                    bench(trial.ssid, now: now, why: "led to a phone hotspot")
                    trialWiFi = nil
                    if autoJoin, trial.ownJoin { await dialPhone(onlyIfOffline: false, path: path) }
                    renderMenu()
                    return
                case .noInternet:
                    bench(trial.ssid, now: now, why: "has no internet", noInternet: true)
                    trialWiFi = nil
                    let fromNetwork = returnFromTrialNetwork(provenTarget: onTarget, ownJoin: trial.ownJoin)
                    if trial.fromPhone, returnToPhoneMayDial(associated: path.associated, onLeftFor: fromNetwork) {
                        // We left a working phone for it: go back, whatever the mode,
                        // and keep trying until we're on it (one dial can fail). Only from no
                        // link or the proven target: an unreadable link may be someone's choice.
                        returningToPhone = noInternetReturn(provenTarget: fromNetwork, ssid: trial.ssid)
                        if autoJoin, !manualJoining { await dialPhone(path: path, returnFor: returningToPhone) }
                        renderMenu()
                        return
                    }
                    dialNow = trial.ownJoin
                }
            }
        }

        if online {
            fallbackHold = nil; fallbackHoldLogged = false   // on the phone too: it works again
            phoneFallback = nil   // this link works: a later outage on it is judged afresh
            outageLogged = false
            joinAttempts = 0
            hotspotOutageLogged = false
            lastError = nil
            // Online over a saved Wi-Fi however the Mac got there (by hand, macOS's own
            // auto-join, or back on the network benched at an outage): it works, so its
            // backoff starts over and a later refusal is judged afresh. Only when the probe
            // went out over the Wi-Fi itself and the link is that very saved network
            // (benchMayReset): a look-alike with the name, or another network, must not
            // reset a saved network's backoff.
            if !onHotspot, let name = path.networkName,
               benchMayReset(onlineOverWiFi: path.canVerifyTrial(source: probe.localAddress), name: name,
                             isSavedNetwork: await offMain { onSavedNetwork(name) }, underTrial: trialWiFi != nil) {
                benches.clear(name)
            }
            // On the phone with internet: every ~60s look for Wi-Fi (not while a hand-join is fresh).
            if onHotspot, !handJoined, autoJoin, !manualJoining, trialWiFi == nil {
                hotspotOnlineChecks += 1
                if lookForWiFiNow || hotspotOnlineChecks % kHotspotLookbackChecks == 0 {
                    lookForWiFiNow = false
                    await tryKnownWiFi(reason: "leaving the phone", fromPhone: true, lookStarted: pollStarted, path: path)
                }
            } else {
                hotspotOnlineChecks = 0
            }
            if !onHotspot { lookForWiFiNow = false }
        } else if trialWiFi == nil {
            if !outageLogged {
                log("No internet — Wi-Fi link \(path.associated ? "connected" : "disconnected")\(onHotspot ? ", on phone" : "")\(probe.slow ? "; web pages time out but pings are answered" : "")")
                outageLogged = true
            }
            let due = dialNow || outage.due || (onHotspot && lookForWiFiNow)
            if onHotspot { lookForWiFiNow = false }
            if onHotspot {
                if !hotspotOutageLogged {
                    log("On phone hotspot with no internet — looking for Wi-Fi, re-dialing the phone every ~2 min")
                    hotspotOutageLogged = true
                }
                let deadPhone = phoneFallback != nil && deadPhoneRetry(path: path, hotspot: hotspot, handJoined: handJoined,
                                                                        autoJoin: autoJoin, manualJoining: manualJoining)
                // Maxbar dialed this phone from a Wi-Fi that failed its checks, and the phone has no
                // internet either: look for Wi-Fi once after two failed checks, then as on any
                // phone, from the fourth on. There a saved Wi-Fi paused only for having no internet is
                // tried again (the phone is no better). Not once this phone has worked: a short gap
                // must not swap it for a Wi-Fi known to be dead.
                let justLeft = deadPhone && !earlyReturnLooked
                if due || (justLeft && outage.failures >= kFallbackReturnChecks), autoJoin, !manualJoining {
                    earlyReturnLooked = earlyReturnLooked || justLeft
                    // Hand-joined: you chose the phone, so only re-dial it, never swap it for Wi-Fi.
                    let choice = fallbackChoice   // a choice made during the search stands
                    if !handJoined, await tryKnownWiFi(reason: "phone has no internet", fromPhone: false, lookStarted: pollStarted,
                                                       path: path, deadPhone: deadPhone) {
                        // Back on a Wi-Fi from a phone with no internet: that phone is not dialed
                        // for the next 10 minutes, unless internet returns.
                        if deadPhone, choice == fallbackChoice, let joined = lastSearchJoined {
                            fallbackHold = PhoneHold(wifi: joined, since: Date()); fallbackHoldLogged = false
                        }
                        renderMenu(); return
                    }
                    if awake, outage.failures > 0, outage.failures % kDeadPhoneRedialChecks == 0 { await dialPhone(path: path) }
                }
            } else if returningToPhone != nil, autoJoin, !manualJoining {
                await dialPhone(path: path, returnFor: returningToPhone)   // whatever the mode: we're the ones who left the phone
            } else if due, !manualJoining, autoJoin {
                // Back from a phone that had no internet: that phone is not dialed for 10 minutes.
                // Other saved Wi-Fi is still looked for, and the hold follows the Mac onto it.
                let nowDate = Date()
                let held = phoneHeldOff(fallbackHold, online: online, path: path, now: nowDate) ? fallbackHold : nil
                let returnedTo = fallbackHold?.wifis.first
                if let hold = fallbackHold, hold.until <= nowDate { fallbackHold = nil; fallbackHoldLogged = false }
                let searchChoice = fallbackChoice
                if await tryKnownWiFi(reason: "internet lost", fromPhone: false, benchCurrent: true, lookStarted: pollStarted, path: path) {
                    if held != nil, searchChoice == fallbackChoice, let joined = lastSearchJoined {
                        fallbackHold?.follow(to: joined)
                    }
                    renderMenu(); return
                }
                guard outage.failures > 0 else { renderMenu(); return }   // internet came back: stay put
                if let held, searchChoice == fallbackChoice {
                    if !fallbackHoldLogged {
                        log("Not dialing the phone: it had no internet when Maxbar left it; looking only for Wi-Fi until \(ISO8601DateFormatter().string(from: held.until))")
                        fallbackHoldLogged = true
                    }
                    outage = OutageGate()   // look again after a full wait, not on every poll
                    renderMenu(); return
                }
                guard awake else { renderMenu(); return }   // phone only in stay-awake mode
                // The Wi-Fi this outage paused may be tried again if the phone has no internet either.
                var left = path.associated ? nil : phoneFallback ?? returnedTo
                if let name = path.networkName, benches.benched(name, now: nowDate) != nil {
                    left = name
                }
                guard autoJoin, !manualJoining else { renderMenu(); return }   // changed during the search
                // Before the dial, whatever it answers: a join that timed out can still land on the
                // phone, and a lid opened or a name typed meanwhile acts on this record.
                phoneFallback = left; earlyReturnLooked = false
                await dialPhone(path: path)
            }
        }
        renderMenu()
    }

    private func renderMenu() {
        let ssid = hotspot
        statusItem.button?.image = NSImage(
            systemSymbolName: awake ? "cup.and.saucer.fill" : "zzz",
            accessibilityDescription: awake ? "Staying awake" : "Normal sleep")

        stateItem.title = awake ? "Staying awake — lid-safe" : "Normal sleep"
        toggleSleepItem.title = awake ? "Allow sleep (sleepon)" : "Stay awake (sleepoff)"
        setHotspotItem.title = ssid.isEmpty ? "Set hotspot name… (required for auto-join)" : "Set hotspot name… (\(ssid))"
        autoJoinItem.state = autoJoin ? .on : .off
        joinNowItem.isHidden = !autoJoin || ssid.isEmpty
        discoveryItem.isEnabled = !checkingDiscovery
        discoveryItem.title = checkingDiscovery ? "Checking Wi-Fi…" :
            (canReadWiFiNames ? "Check Wi-Fi discovery…" : "Set up Wi-Fi discovery…")
        wifiStatusItem.isHidden = !autoJoin
        if manualJoining {
            wifiStatusItem.title = "Joining \(ssid)… (attempt \(manualAttempt)/4)"
        } else if ssid.isEmpty {
            wifiStatusItem.title = "Hotspot name not set — use Set hotspot name…"
        } else if online && onHotspotNow && !handJoined && !canReadWiFiNames {
            wifiStatusItem.title = "On hotspot: set up Wi-Fi discovery to switch back"
        } else if online && onHotspotNow && !handJoined && discoveryProblem != nil {
            wifiStatusItem.title = "On hotspot: check Wi-Fi discovery"
        } else if online {
            wifiStatusItem.title = "Internet: connected"
        } else if vpnOutageLogged {
            wifiStatusItem.title = onHotspotNow ? "VPN active: staying on hotspot" : "VPN active: staying on Wi-Fi"
        } else if let trial = trialWiFi {
            wifiStatusItem.title = "Trying \(trial.ssid)…"
        } else if onHotspotNow {
            wifiStatusItem.title = "No internet on \(ssid)"
        } else if !outage.due {
            wifiStatusItem.title = "Internet: checking…"
        } else if !awake {
            wifiStatusItem.title = "No internet (phone only in stay-awake mode)"
        } else {
            wifiStatusItem.title = "No internet — dialing \(ssid) (attempt \(joinAttempts + 1))"
        }
        if simulatedOutageActive() { wifiStatusItem.title = "⚠ TEST: simulated outage on — " + wifiStatusItem.title }
        errorItem.isHidden = lastError == nil
        if let err = lastError { errorItem.title = "! \(err)" }
        screenLockItem.state = lockOnLid ? .on : .off
        let hours = NightHours(defaults: .standard)
        nightMuteItem.state = nightMuteOn ? .on : .off
        nightMuteItem.title = "Mute sound at night (" +
            [hours.from, hours.until].map { nightTime($0).formatted(date: .omitted, time: .shortened) }.joined(separator: " to ") + ")"
        nightNoteItem.isHidden = !nightMuteOn || unmutableOutputs.isEmpty
        nightNoteItem.title = "Can’t mute \(unmutableOutputs.joined(separator: ", "))"
        let claudeIsPool = claudeRoutingIsPool()
        switch claudeIsPool {
        case .some(true):  claudeRoutingItem.title = "Claude routing: Pool (click for Direct)"
        case .some(false): claudeRoutingItem.title = "Claude routing: Direct (click for Pool)"
        case .none:        claudeRoutingItem.title = "Claude routing: settings unreadable"
        }
        let claudeNote = claudeRoutingNote(isPool: claudeIsPool)
        claudeNoteItem.isHidden = claudeNote == nil
        if let claudeNote { claudeNoteItem.title = claudeNote }
        codexRoutingItem.isEnabled = codexRoutingMode != nil && !codexRoutingBusy
        switch codexRoutingMode {
        case "Pool":   codexRoutingItem.title = "Codex routing: Pool (click for Direct)"
        case "Direct": codexRoutingItem.title = "Codex routing: Direct (click for Pool)"
        default:       codexRoutingItem.title = codexRoutingReadID != nil ? "Checking Codex routing…" : "Codex routing unavailable"
        }
        loginItem.state = SMAppService.mainApp.status == .enabled ? .on : .off
        renderExcludedWiFiMenu()
    }

    private func renderExcludedWiFiMenu() {
        let names = WiFiExclusionStore().list()
        excludedWiFiItem.title = names.isEmpty ? "Excluded Wi-Fi networks" : "Excluded Wi-Fi networks (\(names.count))"
        // renderMenu runs on every poll; swapping the submenu then could reset it while
        // it is open, so only rebuild when the list actually changed.
        if excludedWiFiItem.submenu != nil, renderedExclusions == names { return }
        renderedExclusions = names
        let sub = NSMenu()
        let add = NSMenuItem(title: "Add network…", action: #selector(addExcludedWiFi), keyEquivalent: "")
        add.target = self
        sub.addItem(add)
        if names.isEmpty {
            let none = NSMenuItem(title: "None — Maxbar may pick any remembered network", action: nil, keyEquivalent: "")
            none.isEnabled = false
            sub.addItem(none)
        } else {
            sub.addItem(.separator())
            for name in names {
                let item = NSMenuItem(title: "Remove \(displaySSID(name))", action: #selector(removeExcludedWiFi(_:)), keyEquivalent: "")
                item.target = self
                item.representedObject = name
                sub.addItem(item)
            }
        }
        excludedWiFiItem.submenu = sub
    }

    @objc private func addExcludedWiFi() {
        guard !addingExclusion else { return }
        addingExclusion = true
        Task {
            // networksetup can take up to 8s: never on the main actor, or the menu bar freezes.
            let remembered = await offMain { preferredWiFiNetworks() }
            showAddExclusionDialog(remembered: remembered ?? [])
            addingExclusion = false
        }
    }

    private func showAddExclusionDialog(remembered: [String]) {
        let alert = NSAlert()
        alert.messageText = "Exclude a Wi-Fi network"
        alert.informativeText = "Maxbar will never join this network on its own (backup or switch-over). " +
            "Type the exact name, or pick one macOS remembers. It does not need to be in range. " +
            "Your Mac's own auto-join and the Wi-Fi menu are not changed."
        let box = NSComboBox(frame: NSRect(x: 0, y: 0, width: 280, height: 26))
        box.completes = true
        box.addItems(withObjectValues: remembered)
        alert.accessoryView = box
        alert.addButton(withTitle: "Exclude")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = box
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let store = WiFiExclusionStore()
        let unreadable = store.read().dropped
        if unreadable > 0 { log("Wi-Fi exclusion list: \(unreadable) unreadable entr(ies) discarded on save") }
        switch store.add(box.stringValue, hotspot: hotspot) {
        case .added: lastError = nil; log("Wi-Fi exclusion added (\(store.list().count) total)")
        case .alreadyExcluded(let name):
            log("Wi-Fi exclusion already present; nothing to add")
            lastError = nil
            showInfo("Already excluded", "\(displaySSID(name)) is already on the excluded list.")
        case .listFull: lastError = "Excluded list is full (\(kMaxExcludedNetworks) networks) — remove one first"
        case .isHotspot: lastError = "That is your hotspot — it can't be excluded"
        case .invalid: lastError = "Not a valid Wi-Fi name"
        }
        renderMenu()
    }

    @objc private func removeExcludedWiFi(_ sender: NSMenuItem) {
        guard let name = sender.representedObject as? String else { return }
        if WiFiExclusionStore().remove(name) { log("Wi-Fi exclusion removed (\(WiFiExclusionStore().list().count) left)") }
        renderMenu()
    }

    // MARK: - NSMenuDelegate — show fresh sleep state every time the menu opens

    func menuNeedsUpdate(_ menu: NSMenu) {
        awake = sleepDisabled() ?? awake
        refreshCodexRouting()
        renderMenu()
    }
}

@main
enum MaxbarApp {
    static func main() {
        seedHotspotNameFromEnvOrArgs()
        // Setup hook: `Maxbar --register-login` turns on "Launch at Login" and runs normally.
        if CommandLine.arguments.contains("--register-login") {
            do { try SMAppService.mainApp.register(); log("Launch at login enabled via setup flag") }
            catch { log("Launch at login flag failed: \(error.localizedDescription)") }
        }
        // Diagnostic: `Maxbar --survey` prints what the Wi-Fi survey sees and exits.
        if CommandLine.arguments.contains("--survey") {
            let t0 = Date()
            let authorized = CLLocationManager().authorizationStatus == .authorizedAlways
            let s = surveyKnownWiFi(authorized: authorized)
            if let problem = s.problem { print("discovery unavailable: \(problem)") }
            else { print("in range (best first): \(s.inRange)") }
            print("search: \(s.detail)")
            print("on now: \(wifiPath()?.networkName ?? "unknown")")
            print(String(format: "took %.1fs", Date().timeIntervalSince(t0)))
            return
        }
        // Diagnostic: `Maxbar --join-phone` wakes the phone over Bluetooth and joins
        // your hotspot with the same code the watchdog uses (a test of switch-back from the phone).
        if CommandLine.arguments.contains("--join-phone") {
            // Off the main thread with the main run loop alive, as in the running app
            // (the Bluetooth wake may deliver its callback on the main queue).
            let ssid = hotspotName()
            guard !ssid.isEmpty else { print("no hotspot name set"); return }
            DispatchQueue.global().async {
                switch dialHotspot(ssid: ssid, restoreRadio: false) {
                case .cancelled: print("cancelled")
                case .joined: print("joined \(ssid)")
                case .failed(let why): print("failed: \(why)")
                case .radioOff: print("Wi-Fi radio is off")
                case .radioRestored: print("Wi-Fi radio was off")
                }
                exit(0)
            }
            RunLoop.main.run()
            return
        }
        let app = NSApplication.shared
        let controller = MaxbarController()   // strong ref for the app lifetime
        app.run()
        _ = controller
    }
}
