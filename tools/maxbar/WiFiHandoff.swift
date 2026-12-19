import Foundation

// Pure decision logic for leaving and returning to Wi-Fi. No scanning, probing or
// joining here, so every case can be tested without a radio.

/// The physical Wi-Fi link and the route internet traffic takes, read separately:
/// a VPN replaces the route (utun…) while the Wi-Fi link and its router stay the same.
struct WiFiPath: Equatable, Sendable {
    let associated: Bool
    let router: String?   // the Wi-Fi interface's own router, not the VPN's
    let route: String?    // interface the internet route uses (en0, utun6, …)

    var wifiAddresses: Set<String> = []
    var nextHop: String? = nil
    var channel: Int? = nil
    var vpnServiceActive = false

    // An enabled split-tunnel service need not own the route to a given IP.
    static func activeVPN(in listing: String, status: Int32 = 0) -> Bool? {
        guard status == 0, !listing.isEmpty else { return nil }
        return listing.split(separator: "\n").contains { row in
            let line = row.trimmingCharacters(in: .whitespaces)
            return ["* (Connected)", "* (Connecting)", "* (Disconnecting)"].contains { line.hasPrefix($0) }
        }
    }

    /// Recognize the usual iOS tethering subnet. Read from the Wi-Fi router, so a VPN
    /// running over the phone still counts as being on the phone.
    var isPhone: Bool { associated && router?.hasPrefix("172.20.10.") == true }

    // A named candidate might be the failed link itself. This does not apply
    // when leaving the phone or when there is no association to retry.
    var networkName: String? = nil  // local only; part of the path equality checks
    var canTrySavedWiFi: Bool {
        !associated || isPhone || networkName?.isEmpty == false
    }

    var viaTunnel: Bool {
        guard let route else { return false }
        return ["utun", "ipsec", "ppp", "tun", "tap"].contains { route.hasPrefix($0) }
    }

    func canVerifyTrial(source: String?) -> Bool {
        guard associated, !isPhone, let source, !source.isEmpty else { return false }
        return wifiAddresses.contains(source)
    }

    var protectedByTunnel: Bool { associated && (viaTunnel || vpnServiceActive) }

    func mayDial(on latest: WiFiPath?, online: Bool, replacingPhone: Bool = false) -> Bool {
        (!online || (replacingPhone && isPhone)) && !protectedByTunnel && self == latest
    }

    /// `summary`: `ipconfig getsummary <wifi>`. `route`: `route -n get <address>`.
    /// An SSID line (value redacted without Location access) appears only while associated.
    static func parse(summary: String, route: String) -> WiFiPath {
        func field(_ text: String, _ key: String) -> String? {
            for line in text.split(separator: "\n") {
                let t = line.trimmingCharacters(in: .whitespaces)
                if t.hasPrefix(key + " :") || t.hasPrefix(key + ":") {
                    let v = t.dropFirst(key.count).drop { $0 == " " || $0 == ":" }
                    return v.isEmpty ? nil : String(v)
                }
            }
            return nil
        }
        return WiFiPath(associated: field(summary, "SSID") != nil,
                        router: field(summary, "Router"),
                        route: field(route, "interface"), nextHop: field(route, "gateway"))
    }
}

/// Outage evidence belongs to one route. Never send probes outside a VPN.
/// When Wi-Fi stays associated, failures on a tunnel cannot establish that the
/// physical link failed. A confirmed lost link still permits ordinary failover.
struct OutageGate {
    private(set) var failures = 0
    private var path: WiFiPath?
    var due: Bool { failures >= (path?.associated == false ? 2 : 4) }

    mutating func observe(before: WiFiPath?, after: WiFiPath?, online: Bool) {
        defer { path = after }
        guard !online, let after, before == after, !after.protectedByTunnel else {
            failures = 0
            return
        }
        failures = path == after ? failures + 1 : 1
    }
}

func discoveryCount(_ count: Int, incomplete: Bool) -> String {
    "Saved networks found: \(count)" + (incomplete ? " (partial search)" : "")
}

/// Both permissions are required. A blocked search is not an empty scan.
func discoveryBlock(servicesEnabled: Bool, authorized: Bool) -> String? {
    guard servicesEnabled else { return "Location Services is off. Maxbar can’t read Wi-Fi names" }
    guard authorized else { return "Maxbar needs Location access to read Wi-Fi names" }
    return nil
}

/// Channel and signal strength are shared by unrelated networks. Only the
/// association itself can identify which network to hold back after an outage.
func currentWiFiName(onPhone: Bool, associatedName: String?) -> String? {
    guard !onPhone, let associatedName, !associatedName.isEmpty else { return nil }
    return associatedName
}

/// An anonymous access point is not evidence that a specific saved network is nearby.
struct WiFiDiscovery {
    private(set) var seen: Set<String>
    let unnamed: Int
    private var unnamedDirected = false
    /// Join targets by saved name: the strongest scanned result per saved name
    /// (index into the scan), or nothing when the name was only looked up.
    private(set) var targets: [String: ScanHit] = [:]
    var hasUnnamed: Bool { unnamed > 0 || unnamedDirected }
    func namesUnavailable(matches: [String]) -> Bool {
        matches.isEmpty && hasUnnamed
    }

    init(names: [String?]?, saved: [String] = [], scan: [ScanHit] = []) {
        // A scan-only caller (no names list) is read from the scan itself, so the two
        // inputs cannot disagree.
        let listed = names ?? scan.map { $0.name }
        let named = listed.compactMap { $0 }.filter { !$0.isEmpty }
        seen = Set(named)
        unnamed = listed.count - named.count
        for hit in scan where hit.name.map(saved.contains) == true { keep(hit, as: hit.name ?? "") }
    }

    /// A directed scan confirmed this network is the saved name it was asked for.
    /// A full-scan hit stands: its signal was measured against every network in range.
    /// Among directed hits the strongest is kept.
    mutating func remember(_ hit: ScanHit, as name: String) {
        if let kept = targets[name] { keep(hit, as: name, over: kept) }
        else { targets[name] = hit }
    }

    private mutating func keep(_ hit: ScanHit, as name: String) {
        guard let kept = targets[name] else { targets[name] = hit; return }
        keep(hit, as: name, over: kept)
    }

    private mutating func keep(_ hit: ScanHit, as name: String, over kept: ScanHit) {
        if hit.rssi > kept.rssi { targets[name] = hit }
    }

    mutating func recordDirected(_ name: String?, requested: String) -> Bool {
        guard let name, !name.isEmpty else { unnamedDirected = true; return false }
        guard name == requested else { return false }
        seen.insert(name)
        return true
    }
}

/// One network a scan returned, in the form the pure logic can compare. `index`
/// points at the scan result the join uses (CoreWLAN joins by the scanned object).
struct ScanHit: Equatable, Sendable {
    let name: String?
    let rssi: Int
    let index: Int
}

/// The saved list, never a broadcast name, determines what can be joined.
func rememberedMatches(saved: [String], seen: Set<String>, preferred: String? = nil) -> [String] {
    var matches = saved.filter { seen.contains($0) }
    if let preferred, let index = matches.firstIndex(of: preferred), index != 0 {
        let first = matches.remove(at: index)
        matches.insert(first, at: 0)
    }
    return matches
}


let kPollSeconds = 15.0                 // watchdog timer
let kHotspotLookbackChecks = 4          // on the phone: look for remembered Wi-Fi every ~60s
let kWiFiCooldownSeconds = 600.0        // a Wi-Fi with no internet sits out 10 min, doubling
let kWiFiCooldownMaxSeconds = 7200.0    // per repeat failure, capped at 2 h (car Wi-Fi etc.)
/// How long a saved network sits out after macOS refused to join it for now: at most
/// one look-back interval (poll * look-back count), so the next look finds the network
/// eligible instead of "cooling down". Pinned by a check against those two constants.
let kWiFiRefusedCooldownSeconds = 45.0
let kJoinRetryPauseSeconds = 4.0        // between tries of one join (phone or saved Wi-Fi)

/// CoreWLAN error codes a saved-network join may try again after.
/// networksetup prints them as "Error: <code> ... tmpErr".
enum CWJoinError: Int {
    /// The Wi-Fi daemon no longer holds the scan result it was handed. A fresh scan
    /// and another try fix it; resending the same object would not.
    case invalidParameter = -3900
    case timeout = -3905
}

/// The separator between the two answers when the direct route was refused and the
/// same try fell back to networksetup (joinWiFi in Maxbar.swift).
let kByNameAnswer = " | by name: "

/// The answer that decides what happens next: the last route's. After a direct
/// refusal the try went on by name, so that answer is the verdict; the direct one is
/// kept in the full text only for the log.
func joinVerdict(_ text: String) -> Substring {
    guard let range = text.range(of: kByNameAnswer, options: .backwards) else { return Substring(text) }
    return text[range.upperBound...]
}

/// A saved-network join is worth another try when macOS answered "invalid
/// parameter" (each retry rescans and joins a fresh result) or networksetup could
/// not find the network in its cache. A timeout (-3905) is not retried: the
/// association may still be completing, and another join would cut across it.
/// Joins report errors as "Error: <code>  <message>" (joinErrorText); only the last
/// route's answer counts (joinVerdict).
func isTransientJoinError(_ text: String) -> Bool {
    let text = joinVerdict(text)
    if text.contains("Could not find network") { return true }
    guard let range = text.range(of: "Error: -") else { return false }
    let digits = text[range.upperBound...].prefix { $0.isNumber }
    return Int("-" + digits) == CWJoinError.invalidParameter.rawValue
}

/// The phone join's rule, as it has always been: only these two answers are retried.
func transientPhoneJoinError(_ text: String) -> Bool {
    text.contains("Could not find network") || text.contains("-3900")
}

/// One error text for both join routes, so the retry logic and the log read the same.
func joinErrorText(_ code: Int, _ message: String) -> String {
    "Error: \(code)  \(message)"
}

/// CoreWLAN answered that the association timed out (-3905), so the switch may still
/// complete and the join goes to the trial instead of being judged failed. Only a
/// direct answer can be this: a direct timeout never falls back to networksetup, and
/// networksetup killed at its own limit ("join timed out") keeps its old handling.
func timedOutJoin(_ text: String) -> Bool {
    let text = joinVerdict(text)
    guard let range = text.range(of: "Error: -") else { return false }
    let digits = text[range.upperBound...].prefix { $0.isNumber }
    return Int("-" + digits) == CWJoinError.timeout.rawValue
}

/// One join, tried again after a pause when macOS refused it for a transient reason.
/// `error` nil = joined; `tries` counts calls to `attempt`.
struct JoinOutcome: Equatable, Sendable {
    let error: String?
    let tries: Int
    var transient: Bool { error.map(isTransientJoinError) ?? false }
}

/// Why a join was not tried again. `.joined` means the Mac ended up on the target
/// by another route (macOS finishing a slow association, or its own auto-join).
enum JoinStop: Equatable, Sendable {
    case joined
    case notWanted          // cancelled, or the user's selection changed
    case movedAway          // the Mac is on a different associated link
    case linkUnreadable     // the link could not be read just now
}

/// `attempt` is called up to `attempts` times. After a transient refusal, and only
/// while more tries remain, `stillWanted` is asked before and after the pause: any
/// answer but nil stops the join, so a newer choice (a manual join, another network)
/// is never overridden and never waits out a pause first.
func joinRetryingTransient(attempts: Int = 3, attempt: () -> String?, pause: () -> Void,
                           stillWanted: () -> JoinStop?) -> (outcome: JoinOutcome, stop: JoinStop?) {
    var error: String?
    var tries = 0
    while tries < attempts {
        tries += 1
        error = attempt()
        guard let err = error, isTransientJoinError(err), tries < attempts else { break }
        if let stop = stillWanted() { return (JoinOutcome(error: err, tries: tries), stop) }
        pause()
        if let stop = stillWanted() { return (JoinOutcome(error: err, tries: tries), stop) }
    }
    return (JoinOutcome(error: error, tries: tries), nil)
}

extension WiFiPath {
    /// Whether a join started on this link may be tried again, given the link now.
    /// nil = carry on: same link, or no link (a failed join can drop it). Any other
    /// associated link is a newer choice. An unreadable link is its own answer and is
    /// never read as "moved".
    func retryStop(on latest: WiFiPath?) -> JoinStop? {
        guard let latest else { return .linkUnreadable }
        if self == latest || !latest.associated { return nil }
        return .movedAway
    }
}

/// How long a saved network sits out after it failed. Refused for now (transient
/// join error): at most one look-back interval, so the next look tries again. Joined
/// without internet, or refused for any other reason: 10 min. Either doubles per
/// repeat, capped at 2 h.
func benchSeconds(failures: Int, transientJoin: Bool) -> TimeInterval {
    let base = transientJoin ? kWiFiRefusedCooldownSeconds : kWiFiCooldownSeconds
    return min(base * pow(2, Double(max(failures, 1) - 1)), kWiFiCooldownMaxSeconds)
}

/// The pause length for the log, in the unit that reads right: minutes from two
/// minutes up, seconds below (a 45 s pause must not print as "0 min").
func benchDurationText(_ secs: TimeInterval) -> String {
    secs >= 120 ? "\(Int(secs / 60)) min" : "\(Int(secs)) s"
}
